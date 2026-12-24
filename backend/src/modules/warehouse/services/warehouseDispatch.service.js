'use strict';

const { Op } = require('sequelize');
const { prioritizeLegacyLots, getWholePackageAvailable } = require('../consumptionPackageAllocator');
const { getActiveEquivalentMaterialIdsByName } = require('../../materials/materialEquivalence');
const { sequelize, Inventory, Material, Lote, User, Ranking, MaterialUnit, MaterialConsumption } = require('../../../database/models');
const { throwHttpError, canViewCosts, getUserAreaId, isAdmin } = require('../../../shared/security/accessRules');
const inventoryDomainService = require('../inventoryDomain.service');
const { hideCostsUnlessAuthorized, getAreaInventoryScope, applyMaterialCatalogFilters } = require('./warehouse.helpers');

const disposeLotes = async (payload, currentUser) => {
  if ((!payload.material_id || !payload.lote_ids) && (!payload.items || payload.items.length === 0)) {
    throwHttpError('Faltan datos obligatorios para la baja', 400);
  }
  if (!payload.tipo_baja_id) {
    throwHttpError('Falta el tipo de baja', 400);
  }

  return await sequelize.transaction(async (t) => {
    const result = await inventoryDomainService.disposeLotes({
      ...payload,
      user_id: currentUser.id
    }, t);

    // Obtener Tipo de Baja
    const { InventoryMovement, TraceabilityEvent, TipoBaja, Inventory } = require('../../../database/models');
    
    let motivoName = 'Desconocido';
    let movementType = 'DISPOSE';
    const tipoBaja = await TipoBaja.findByPk(payload.tipo_baja_id);
    
    if (tipoBaja) {
      motivoName = tipoBaja.name;
      const lowerName = motivoName.toLowerCase();
      if (lowerName.includes('devoluci')) {
        movementType = 'DEVOLUCION';
      } else if (lowerName.includes('merma')) {
        movementType = 'MERMA';
      } else if (
        lowerName.includes('scrap') ||
        lowerName.includes('dañ') ||
        lowerName.includes('caduc') ||
        lowerName.includes('contamin') ||
        tipoBaja.id === 1 || // Material dañado
        tipoBaja.id === 3 || // Caducidad
        tipoBaja.id === 4    // Contaminación
      ) {
        movementType = 'SCRAP';
      } else {
        movementType = 'DISPOSE';
      }
    }
    
    const foliosAfectados = result.lotes ? result.lotes.map(l => l.folio).filter(Boolean).join(', ') : '';

    // Crear un movimiento por cada material descontado
    for (const [matId, qty] of Object.entries(result.materialDiscounts || {})) {
      const inventory = await Inventory.findOne({ where: { material_id: matId }, transaction: t });
      if (inventory) {
        const matCost = Number(result.materialCosts?.[matId] || 0);
        const unitCostAvg = qty > 0 ? (matCost / qty) : 0;
        await InventoryMovement.create({
          inventory_id: inventory.id,
          type: movementType,
          quantity_change: -qty,
          unit_cost: unitCostAvg,
          total_cost: matCost,
          performed_by: currentUser.id,
          notes: `Baja Global. Facturas afectadas: ${foliosAfectados}. Motivo: ${motivoName}. Notas: ${payload.notes || ''}`
        }, { transaction: t });
      }
    }

    // Registrar Evento de Trazabilidad por cada Lote y actualizar QR status si aplica
    if (result.lotes && result.lotes.length > 0) {
      const { QrCode, TraceabilityEvent } = require('../../../database/models');
      for (const lote of result.lotes) {
        if (lote.qr_id) {
          const qty = result.disposedQuantities?.[lote.id] || 'N/A';
          const isTotal = !lote.is_active;
          
          if (isTotal) {
            await QrCode.update({ status: 'DISPOSED', is_active: false }, { where: { id: lote.qr_id }, transaction: t });
          }

          await TraceabilityEvent.create({
            qr_code_id: lote.qr_id,
            event_type: 'DISPOSE',
            entity_type: 'LOTE',
            entity_id: lote.id.toString(),
            performed_by: currentUser.id,
            notes: `Baja ${isTotal ? 'TOTAL' : 'PARCIAL'} de ${qty} unidades. Motivo: ${motivoName}. Notas: ${payload.notes || ''}`,
            metadata: { tipo_baja_id: payload.tipo_baja_id, quantity: qty, isTotal }
          }, { transaction: t });
        }
      }
    }

    const { notifyAdminsIfNonAdmin } = require('../../notifications/notification.service');
    await notifyAdminsIfNonAdmin(
      currentUser,
      'Baja de Inventario Crítica',
      `Se registró una baja de inventario. Motivo: ${motivoName}. Folios afectados: ${foliosAfectados}.`,
      t
    );

    return result;
  });
};

const requestDisposeLotes = async (payload, currentUser) => {
  if ((!payload.material_id || !payload.lote_ids) && (!payload.items || payload.items.length === 0)) {
    throwHttpError('Faltan datos obligatorios para solicitar la baja', 400);
  }
  if (!payload.tipo_baja_id) {
    throwHttpError('Falta el tipo de baja', 400);
  }

  return await sequelize.transaction(async (t) => {
    return await inventoryDomainService.requestDisposeLotes(payload, currentUser, t);
  });
};

const getWasteRequest = async (requestId, currentUser) => {
  return await inventoryDomainService.getWasteRequest(requestId, currentUser);
};

const resolveWasteRequest = async (requestId, status, currentUser) => {
  if (!['APPROVED', 'REJECTED'].includes(status)) {
    throwHttpError('Estado inválido para resolución', 400);
  }

  return await sequelize.transaction(async (t) => {
    return await inventoryDomainService.resolveWasteRequest(requestId, status, currentUser, t);
  });
};


const getNextConsumptionOrderNumber = async (models = null) => {
  const { MaterialConsumption: MaterialConsumptionModel } = models || require('../../../database/models');
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const prefix = `VAL-MNL-${year}${month}-`;

  const count = await MaterialConsumptionModel.count({
    where: {
      order_number: { [Op.like]: `${prefix}%` }
    }
  });

  return `${prefix}${String(count + 1).padStart(3, '0')}`;
};

const consumeMaterials = async (payload, currentUser) => {
  if (!payload.items || !payload.items.length) {
    throwHttpError('No hay materiales para consumir.', 400);
  }

  return await sequelize.transaction(async (t) => {
    const result = await inventoryDomainService.consumeMaterials({
      ...payload,
      user_id: currentUser.id
    }, t);

    // Registrar Eventos de Trazabilidad y Movimientos
    const { InventoryMovement, TraceabilityEvent } = require('../../../database/models');
    
    // Un movimiento por cada item consumido
    for (const item of result.items) {
      // Find the inventory to get inventory_id
      const inventory = await Inventory.findOne({ where: { material_id: item.material_id }, transaction: t });
      
      if (inventory) {
        await InventoryMovement.create({
          inventory_id: inventory.id,
          type: 'CONSUMPTION',
          quantity_change: -item.quantity,
          performed_by: currentUser.id,
          notes: `Consumo de ${item.quantity}. Lote afectado: ${item.lote_id}. Orden: ${payload.order_number || 'N/A'}`
        }, { transaction: t });
      }

      if (item.qr_id) {
        await TraceabilityEvent.create({
          qr_code_id: item.qr_id,
          event_type: 'CONSUMO',
          entity_type: 'LOTE',
          entity_id: item.lote_id.toString(),
          performed_by: currentUser.id,
          notes: `Consumo de ${item.quantity}. Orden: ${payload.order_number || 'N/A'}`,
          metadata: { order_number: payload.order_number, quantity: item.quantity, consumption_id: result.consumption.id }
        }, { transaction: t });
      }
    }

    // Check for low stock and notify admin_alm
    const { Material, Notification, User, Role } = require('../../../database/models');
    
    // Group consumed items by material_id to check totals once per material
    const materialIds = [...new Set(result.items.map(i => i.material_id))];
    
    for (const matId of materialIds) {
      const inventory = await Inventory.findOne({
        where: { material_id: matId },
        attributes: [[sequelize.fn('SUM', sequelize.col('amount')), 'total_amount']],
        include: [{ model: Material, as: 'material', attributes: ['name', 'minimum_stock', 'reorder_point', 'internal_code'] }],
        group: ['material_id', 'material.id'],
        transaction: t
      });

      if (inventory) {
        const total = parseFloat(inventory.getDataValue('total_amount') || 0);
        const minStock = parseFloat(inventory.material?.minimum_stock || 0);
        const reorderPoint = parseFloat(inventory.material?.reorder_point || 0);
        
        let alertType = null;
        if (minStock > 0 && total <= minStock) {
          alertType = 'CRÍTICO';
        } else if (reorderPoint > 0 && total <= reorderPoint) {
          alertType = 'ALERTA';
        }

        if (alertType) {
          // Find users with admin_alm role
          const admins = await User.findAll({
            include: [{ model: Role, as: 'role', where: { code: 'ADMIN_ALM' }, attributes: [] }],
            transaction: t
          });

          for (const admin of admins) {
            await Notification.create({
              recipient_id: admin.id,
              sender_id: currentUser.id,
              type: 'LOW_STOCK',
              title: `Stock ${alertType}: ${inventory.material.internal_code}`,
              message: `El material ${inventory.material.name} ha bajado a ${total} unidades.`,
              is_read: false
            }, { transaction: t });
          }
        }
      }
    }

    return result;
  });
};


module.exports = {
  disposeLotes,
  requestDisposeLotes,
  getWasteRequest,
  resolveWasteRequest,
  getNextConsumptionOrderNumber,
  consumeMaterials,
};
