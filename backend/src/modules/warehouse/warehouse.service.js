const { Op } = require('sequelize');
const { prioritizeLegacyLots, getWholePackageAvailable } = require('./consumptionPackageAllocator');
const { getActiveEquivalentMaterialIdsByName } = require('../materials/materialEquivalence');
const { sequelize, Inventory, Material, Lote, User, Ranking, MaterialUnit, MaterialConsumption } = require('../../database/models');
const { throwHttpError, canViewCosts, getUserAreaId, isAdmin } = require('../../shared/security/accessRules');
const inventoryDomainService = require('./inventoryDomain.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINANCIAL_FIELD = /cost|price|currency|financial|valuation|costo|precio|dinero|^value$|_value$/i;

const stripFinancialFields = (value, activePath = new WeakSet()) => {
  if (!value || typeof value !== 'object' || value instanceof Date || Buffer.isBuffer(value)) return value;
  if (activePath.has(value)) return null;

  activePath.add(value);
  let source = value;
  let sourceAdded = false;
  try {
    if (!Array.isArray(value) && typeof value.toJSON === 'function') {
      source = value.toJSON();
      if (source && typeof source === 'object' && source !== value) {
        if (activePath.has(source)) return null;
        activePath.add(source);
        sourceAdded = true;
      }
    }
    if (Array.isArray(source)) return source.map((child) => stripFinancialFields(child, activePath));
    if (!source || typeof source !== 'object') return source;
    return Object.fromEntries(Object.entries(source)
      .filter(([key]) => !FINANCIAL_FIELD.test(key))
      .map(([key, child]) => [key, stripFinancialFields(child, activePath)]));
  } finally {
    if (sourceAdded) activePath.delete(source);
    activePath.delete(value);
  }
};

const hideCostsUnlessAuthorized = (value, currentUser) => (
  canViewCosts(currentUser) ? value : stripFinancialFields(value)
);

const getAreaInventoryScope = (currentUser) => {
  const isGlobalAdmin = isAdmin(currentUser);
  const areaId = getUserAreaId(currentUser);
  if (!isGlobalAdmin && !areaId) {
    throwHttpError('El usuario no tiene un área asignada para ver el inventario de área.', 403);
  }
  return isGlobalAdmin ? {} : { area_id: areaId };
};

const parseUuidList = (raw) => String(raw || '')
  .split(',')
  .map(v => v.trim())
  .filter(v => UUID_REGEX.test(v));

const parseIntList = (raw) => String(raw || '')
  .split(',')
  .map(v => parseInt(v.trim(), 10))
  .filter(v => Number.isInteger(v) && v > 0);

/**
 * Construye condiciones sobre material_id a partir de filtros de catálogo
 * (etiquetas, familias, ranking). Los valores se sanitizan antes de usarse en subqueries.
 */
const applyMaterialCatalogFilters = (where, query = {}) => {
  const conditions = [];

  if (query.tag) {
    const tags = parseUuidList(query.tag);
    conditions.push(tags.length
      ? { [Op.in]: sequelize.literal(`(SELECT mt.material_id FROM material_tags mt JOIN tags t ON mt.tag_id = t.id WHERE t.uuid IN (${tags.map(t => `'${t}'`).join(',')}))`) }
      : { [Op.eq]: -1 });
  }

  if (query.family) {
    const families = parseUuidList(query.family);
    conditions.push(families.length
      ? { [Op.in]: sequelize.literal(`(SELECT m.id FROM materials m JOIN material_families f ON m.family_id = f.id WHERE f.uuid IN (${families.map(f => `'${f}'`).join(',')}))`) }
      : { [Op.eq]: -1 });
  }

  if (query.ranking) {
    const rankings = parseIntList(query.ranking);
    conditions.push(rankings.length
      ? { [Op.in]: sequelize.literal(`(SELECT m.id FROM materials m WHERE m.ranking_id IN (${rankings.join(',')}))`) }
      : { [Op.eq]: -1 });
  }

  if (!conditions.length) return;
  if (where.material_id !== undefined) conditions.unshift({ [Op.eq]: where.material_id });
  where.material_id = { [Op.and]: conditions };
};

const getInventory = async (query = {}, currentUser) => {
  const { material_id } = query;
  const requestedMaterialIds = parseIntList(query.material_ids);
  const allowCosts = canViewCosts(currentUser);
  const limit = Math.min(Number(query.limit) || 100, 1000);
  const offset = Math.max(0, Number(query.offset) || 0);
  // Lot balances are the stock that FIFO can actually fulfill. Reading the
  // aggregate Inventory snapshot here can show stock that the ODC service
  // cannot pick (or hide stock while its asynchronous reconciliation catches up).
  const conditions = ["m.is_active = true", "m.deleted_at IS NULL"];
  const replacements = {};

  if (material_id) {
    conditions.push('m.id = :materialId');
    replacements.materialId = material_id;
  }
  if (query.material_ids) {
    if (!requestedMaterialIds.length) conditions.push('1 = 0');
    else {
      conditions.push('m.id IN (:materialIds)');
      replacements.materialIds = requestedMaterialIds;
    }
  }

  // Targeted formula lookups must return the requested catalog rows even when
  // their own code has zero stock. That lets the backend attach stock held by
  // an equivalent same-name material code instead of dropping the formula's
  // canonical row before equivalence is resolved.
  if (!requestedMaterialIds.length) conditions.push('COALESCE(l.amount, 0) > 0');

  const tags = parseUuidList(query.tag);
  if (query.tag) {
    if (!tags.length) conditions.push('1 = 0');
    else conditions.push(`m.id IN (SELECT mt.material_id FROM material_tags mt JOIN tags t ON t.id = mt.tag_id WHERE t.uuid IN (${tags.map((_, index) => `:tag${index}`).join(', ')}))`);
    tags.forEach((tag, index) => { replacements[`tag${index}`] = tag; });
  }

  const families = parseUuidList(query.family);
  if (query.family) {
    if (!families.length) conditions.push('1 = 0');
    else conditions.push(`m.family_id IN (SELECT f.id FROM material_families f WHERE f.uuid IN (${families.map((_, index) => `:family${index}`).join(', ')}))`);
    families.forEach((family, index) => { replacements[`family${index}`] = family; });
  }

  const rankings = parseIntList(query.ranking);
  if (query.ranking) {
    if (!rankings.length) conditions.push('1 = 0');
    else conditions.push(`m.ranking_id IN (${rankings.map((_, index) => `:ranking${index}`).join(', ')})`);
    rankings.forEach((ranking, index) => { replacements[`ranking${index}`] = ranking; });
  }

  if (query.search) {
    conditions.push(`(
      m.name ILIKE :search OR m.internal_code ILIKE :search OR COALESCE(m.description, '') ILIKE :search
      OR m.id IN (SELECT l.material_id FROM lotes l LEFT JOIN qr_codes q ON l.qr_id = q.id WHERE l.folio ILIKE :search OR q.qr_code ILIKE :search)
    )`);
    replacements.search = `%${String(query.search).trim()}%`;
  }

  const fromAndWhere = `
    FROM materials m
    LEFT JOIN (
      SELECT material_id, SUM(available_amount) AS amount, MAX(updated_at) AS updated_at
      FROM lotes
      WHERE is_active = true AND available_amount > 0
      GROUP BY material_id
    ) l ON l.material_id = m.id
    WHERE ${conditions.join(' AND ')}
  `;
  const [rows] = await sequelize.query(`
    SELECT m.id AS material_id,
      COALESCE(l.amount, 0) AS warehouse_amount,
      0::numeric AS silo_stock_kg,
      COALESCE(l.amount, 0) AS amount,
      COALESCE((SELECT SUM(l.available_amount * l.unit_cost) FROM lotes l WHERE l.material_id = m.id AND l.is_active = true), 0) AS warehouse_value,
      0::numeric AS silo_value,
      COALESCE((SELECT SUM(l.available_amount * l.unit_cost) FROM lotes l WHERE l.material_id = m.id AND l.is_active = true), 0) AS total_value,
      l.updated_at AS updated_at
    ${fromAndWhere}
    ORDER BY l.updated_at DESC NULLS LAST, m.id
  `, { replacements });

  const materialIds = rows.map((row) => Number(row.material_id));
  const materialRows = materialIds.length ? await Material.findAll({
    where: { id: { [Op.in]: materialIds } },
    attributes: ['id', 'internal_code', 'name', 'description', 'base_unit_id'],
    include: [
      { model: Ranking, as: 'ranking', attributes: ['name', 'nomenclature'] },
      { model: MaterialUnit, as: 'base_unit', attributes: ['id', 'code'] }
    ]
  }) : [];
  const materialById = new Map(materialRows.map((material) => [Number(material.id), material]));
  const fifoPackagesByMaterial = new Map();
  if (String(query.include_fifo_packages || '').toLowerCase() === 'true' && materialIds.length > 0) {
    const fifoLots = await Lote.findAll({
      where: {
        material_id: { [Op.in]: materialIds },
        is_active: true,
        available_amount: { [Op.gt]: 0 },
      },
      attributes: ['id', 'material_id', 'available_amount', 'presentation_quantity', 'presentation_unit', 'created_at'],
      order: [['created_at', 'ASC'], ['id', 'ASC']],
      raw: true,
    });
    for (const lot of prioritizeLegacyLots(fifoLots)) {
      const materialId = Number(lot.material_id);
      const rows = fifoPackagesByMaterial.get(materialId) || [];
      rows.push({
        available_quantity: Number(lot.available_amount) || 0,
        presentation_quantity: lot.presentation_quantity == null ? null : Number(lot.presentation_quantity),
        presentation_unit: lot.presentation_unit || null,
        fifo_created_at: lot.created_at || null,
      });
      fifoPackagesByMaterial.set(materialId, rows);
    }
  }

  // ODC from a formula must see the full stock behind duplicate catalog rows
  // that share the same normalized material name. Keep inventory rows
  // separate for audit, while exposing the canonical group availability for
  // planning; the reservation service still allocates the actual FIFO lots.
  const equivalentInventoryById = new Map();
  if (requestedMaterialIds.length) {
    const equivalentGroups = new Map();
    for (const material of materialRows) {
      const materialId = Number(material.id);
      const equivalentIds = await getActiveEquivalentMaterialIdsByName(material);
      equivalentGroups.set(materialId, equivalentIds);
    }
    const allEquivalentIds = [...new Set([...equivalentGroups.values()].flat())];
    const equivalentLots = allEquivalentIds.length ? await Lote.findAll({
      where: { material_id: { [Op.in]: allEquivalentIds }, is_active: true, available_amount: { [Op.gt]: 0 } },
      attributes: ['id', 'material_id', 'available_amount', 'presentation_quantity', 'presentation_unit', 'created_at'],
      order: [['created_at', 'ASC'], ['id', 'ASC']],
      raw: true,
    }) : [];
    for (const [materialId, equivalentIds] of equivalentGroups) {
      const groupIdSet = new Set(equivalentIds.map(Number));
      const fifoLots = prioritizeLegacyLots(equivalentLots.filter((lot) => groupIdSet.has(Number(lot.material_id))));
      equivalentInventoryById.set(materialId, {
        equivalent_material_ids: equivalentIds,
        equivalent_available_amount: Number(fifoLots.reduce((sum, lot) => sum + Number(lot.available_amount || 0), 0).toFixed(3)),
        equivalent_fifo_packages: fifoLots.map((lot) => ({
          available_quantity: Number(lot.available_amount) || 0,
          presentation_quantity: lot.presentation_quantity == null ? null : Number(lot.presentation_quantity),
          presentation_unit: lot.presentation_unit || null,
          fifo_created_at: lot.created_at || null,
        })),
        equivalent_package_available_amount: getWholePackageAvailable(fifoLots),
      });
    }
  }

  const items = rows.map((row) => ({
      inventory_source: 'WAREHOUSE',
      material_id: Number(row.material_id),
      warehouse_amount: Number(row.warehouse_amount || 0),
      amount: Number(row.amount || 0),
      fifo_packages: fifoPackagesByMaterial.get(Number(row.material_id)) || [],
      ...(equivalentInventoryById.get(Number(row.material_id)) || {}),
      warehouse_value: allowCosts ? Number(row.warehouse_value || 0) : null,
      total_value: allowCosts ? Number(row.total_value || 0) : null,
      updated_at: row.updated_at,
      material: materialById.get(Number(row.material_id)) || null
    }));

  const { Silo, Tag, MaterialFamily } = require('../../database/models');
  const silos = await Silo.findAll({
    where: { is_active: true, current_stock_kg: { [Op.gt]: 0 } },
    include: [
      { model: Material, as: 'material', required: false, include: [{ model: MaterialFamily, as: 'family', attributes: ['uuid'], required: false }] },
      { model: Tag, as: 'materialTag', attributes: ['id', 'uuid', 'name'], required: false }
    ]
  });
  const requestedTags = parseUuidList(query.tag);
  const tagIds = requestedTags.length
    ? new Set((await Tag.findAll({ where: { uuid: { [Op.in]: requestedTags } }, attributes: ['id'] })).map((tag) => Number(tag.id)))
    : null;
  for (const siloModel of silos) {
    const silo = siloModel.toJSON ? siloModel.toJSON() : siloModel;
    if (material_id && Number(silo.material_id) !== Number(material_id)) continue;
    if (query.material_ids && (!requestedMaterialIds.length || !requestedMaterialIds.includes(Number(silo.material_id)))) continue;
    if (query.tag && (!tagIds || !tagIds.has(Number(silo.material_tag_id)))) continue;
    if (query.family && (!families.length || !silo.material || !families.includes(String(silo.material.family?.uuid || '')))) continue;
    if (query.ranking && (!rankings.length || !rankings.includes(Number(silo.material?.ranking_id)))) continue;
    if (query.search) {
      const searchTerm = String(query.search).trim().toLocaleLowerCase();
      const searchable = [silo.code, silo.name, silo.current_lot_number, silo.material?.name, silo.material?.internal_code].filter(Boolean).join(' ').toLocaleLowerCase();
      if (!searchable.includes(searchTerm)) continue;
    }

    const siloStockKg = Number(silo.current_stock_kg || 0);
    const siloValue = Number((siloStockKg * Number(silo.unit_cost || 0)).toFixed(2));
    items.push({
      inventory_source: 'SILO',
      material_id: silo.material_id || null,
      silo_id: silo.id,
      silo_stock_kg: siloStockKg,
      warehouse_amount: 0,
      amount: siloStockKg,
      warehouse_value: allowCosts ? 0 : null,
      silo_value: allowCosts ? siloValue : null,
      total_value: allowCosts ? siloValue : null,
      updated_at: silo.updated_at || silo.updatedAt || null,
      silo: { id: silo.id, code: silo.code, name: silo.name, current_lot_number: silo.current_lot_number },
      material: {
        name: `Polipropileno a granel · ${silo.name}`,
        internal_code: silo.code,
        description: `Existencia bajo custodia de Almacén, consumida directamente desde el silo ${silo.code}.`,
        ranking: { name: 'Silos de PP', nomenclature: 'SILO' },
        base_unit: { code: 'KG' }
      }
    });
  }

  items.sort((a, b) => new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime());
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    limit,
    offset,
  };
};

const getAreaInventory = async (query = {}, currentUser) => {
  const { WipInventory, QrCode } = require('../../database/models');
  
  const where = {
    amount: { [Op.gt]: 0 },
    ...getAreaInventoryScope(currentUser),
  };

  const limit = Math.min(Number(query.limit) || 100, 300);
  const offset = Number(query.offset) || 0;

  applyMaterialCatalogFilters(where, query);

  const result = await WipInventory.findAndCountAll({
    where,
    include: [
      {
        model: Material,
        as: 'material',
        attributes: ['id', 'internal_code', 'name', 'description'],
        include: [
          { model: Ranking, as: 'ranking', attributes: ['name', 'nomenclature'] },
          { model: MaterialUnit, as: 'base_unit', attributes: ['code'] }
        ]
      },
      {
        model: Lote,
        as: 'lote',
        attributes: canViewCosts(currentUser)
          ? ['id', 'folio', 'is_active', 'unit_cost']
          : ['id', 'folio', 'is_active']
      },
      {
        model: QrCode,
        as: 'qr_code',
        attributes: ['id', 'qr_code', 'status']
      }
    ],
    order: [['updated_at', 'DESC']],
    limit,
    offset,
  });

  return {
    items: result.rows,
    total: result.count,
    limit,
    offset,
  };
};

const getMaterialLotes = async (material_id, currentUser) => {
  if (!material_id) {
    throwHttpError('Falta el material_id', 400);
  }

  const { User, Location, Material, MaterialUnit, QrCode } = require('../../database/models');
  const lotes = await Lote.findAll({
    where: { material_id },
    include: [
      { model: User, as: 'user', attributes: ['id', 'first_name', 'last_name'] },
      { model: Location, as: 'location', attributes: ['id', 'name', 'code'] },
      { model: QrCode, as: 'qr_code', attributes: ['id', 'qr_code', 'uuid'] },
      { 
        model: Material, 
        as: 'material', 
        attributes: ['id', 'name'],
        include: [{ model: MaterialUnit, as: 'base_unit', attributes: ['code'] }]
      }
    ],
    order: [['date_received', 'DESC']]
  });

  return hideCostsUnlessAuthorized(lotes, currentUser);
};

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
    const { InventoryMovement, TraceabilityEvent, TipoBaja, Inventory } = require('../../database/models');
    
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
      const { QrCode, TraceabilityEvent } = require('../../database/models');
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

    const { notifyAdminsIfNonAdmin } = require('../notifications/notification.service');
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

const getLoteDetails = async (id, currentUser) => {
  const { Material, User, Location, QrCode, TraceabilityEvent } = require('../../database/models');
  
  const lote = await Lote.findByPk(id, {
    include: [
      { model: Material, as: 'material', attributes: ['id', 'internal_code', 'name'] },
      { model: User, as: 'user', attributes: ['id', 'first_name', 'last_name'] },
      { model: Location, as: 'location', attributes: ['id', 'name', 'code'] },
      { model: QrCode, as: 'qr_code', attributes: ['id', 'qr_code'] }
    ]
  });

  if (!lote) {
    throwHttpError('Lote no encontrado', 404);
  }

  // Get traceability events associated with this lote's QR
  let events = [];
  if (lote.qr_id) {
    events = await TraceabilityEvent.findAll({
      where: { qr_code_id: lote.qr_id },
      order: [['created_at', 'ASC']],
      include: [
        { model: User, as: 'user', attributes: ['id', 'first_name', 'last_name'] }
      ]
    });
  }

  // Get consumption events associated with this lote
  const { MaterialConsumptionItem, MaterialConsumption } = require('../../database/models');
  const consumptions = await MaterialConsumption.findAll({
    include: [
      { 
        model: MaterialConsumptionItem, 
        as: 'items', 
        where: { lote_id: id },
        required: true
      },
      { model: User, as: 'user', attributes: ['id', 'first_name', 'last_name'] }
    ],
    order: [['created_at', 'ASC']]
  });

  return hideCostsUnlessAuthorized({
    lote,
    events,
    consumptions
  }, currentUser);
};
const getNextConsumptionOrderNumber = async () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const prefix = `VAL-MNL-${year}${month}-`;

  const count = await MaterialConsumption.count({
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
    const { InventoryMovement, TraceabilityEvent } = require('../../database/models');
    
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
    const { Material, Notification, User, Role } = require('../../database/models');
    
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

const changeLocation = async (payload, currentUser) => {
  const idsToProcess = payload.lote_ids ? payload.lote_ids : (payload.lote_id ? [payload.lote_id] : []);
  if (idsToProcess.length === 0 || !payload.new_location_id) {
    throwHttpError('Faltan datos para el cambio de localidad.', 400);
  }

  return await sequelize.transaction(async (t) => {
    const { Location, TraceabilityEvent, User, Role, Notification, Material } = require('../../database/models');
    
    // Obtener localidades anteriores para el log
    const lotesActuales = await Lote.findAll({ where: { id: idsToProcess }, include: [{ model: Material, as: 'material' }], transaction: t });
    const oldLocationsMap = {};
    let materialName = 'Desconocido';
    lotesActuales.forEach(l => {
      oldLocationsMap[l.id] = l.location_id;
      if (l.material && l.material.name) materialName = l.material.name;
    });

    const result = await inventoryDomainService.changeLocation(payload, t);

    const newLocation = await Location.findByPk(payload.new_location_id, { transaction: t });
    const locationStr = newLocation ? `${newLocation.name} (${newLocation.code})` : `ID ${payload.new_location_id}`;

    // Crear eventos de trazabilidad
    for (const lote of result.lotes) {
      if (lote.qr_id) {
        await TraceabilityEvent.create({
          qr_code_id: lote.qr_id,
          event_type: 'CAMBIO_LOCALIDAD',
          entity_type: 'LOTE',
          entity_id: lote.id.toString(),
          performed_by: currentUser.id,
          notes: `Localidad actualizada a: ${locationStr}`,
          metadata: { old_location_id: oldLocationsMap[lote.id], new_location_id: payload.new_location_id }
        }, { transaction: t });
      }
    }

    // Crear notificación para admin_alm
    const adminAlms = await User.findAll({
      include: [{ model: Role, as: 'role', where: { code: 'ADMIN_ALM' } }],
      transaction: t
    });

    if (adminAlms.length > 0) {
      const message = `${result.lotes.length} lote(s) del material "${materialName}" fueron movidos a la localidad ${locationStr}.`;
      const notifications = adminAlms.map(admin => ({
        recipient_id: admin.id,
        type: 'SYSTEM_INFO',
        title: 'Cambio de Localidad',
        message: message,
      }));
      await Notification.bulkCreate(notifications, { transaction: t });
    }

    return result;
  });
};

const getDashboardMetrics = async (user) => {
  const { sequelize, Inventory, Material, InventoryMovement, Lote } = require('../../database/models');
  const allowCosts = canViewCosts(user);

  // Financieros
  const [invValueResult] = await sequelize.query(`
    SELECT SUM(available_amount * unit_cost) as total_value 
    FROM lotes 
    WHERE is_active = true
  `);
  const inventoryValue = parseFloat(invValueResult[0]?.total_value || 0);

  const [silosValResult] = await sequelize.query(`
    SELECT COALESCE(SUM(current_stock_kg * unit_cost), 0) as silos_value,
           COALESCE(SUM(current_stock_kg), 0) as silos_stock
    FROM silos 
    WHERE is_active = true
  `);
  const silosValue = parseFloat(silosValResult[0]?.silos_value || 0);
  const silosStockKg = parseFloat(silosValResult[0]?.silos_stock || 0);
  const totalInventoryValue = Number((inventoryValue + silosValue).toFixed(2));
  const [stockMaterialCountResult] = await sequelize.query(`
    SELECT COUNT(DISTINCT material_id) AS count
    FROM (
      SELECT material_id FROM lotes WHERE is_active = true AND available_amount > 0
      UNION
      SELECT material_id FROM silos WHERE is_active = true AND current_stock_kg > 0 AND material_id IS NOT NULL
    ) active_stock
  `);
  const materialsWithStockCount = Number(stockMaterialCountResult[0]?.count || 0);

  const [lossBreakdownResult] = await sequelize.query(`
    SELECT 
      SUM(CASE WHEN type = 'MERMA' THEN COALESCE(NULLIF(total_cost, 0), ABS(quantity_change) * COALESCE(unit_cost, 0)) ELSE 0 END) as merma_loss,
      SUM(CASE WHEN type = 'SCRAP' THEN COALESCE(NULLIF(total_cost, 0), ABS(quantity_change) * COALESCE(unit_cost, 0)) ELSE 0 END) as scrap_loss,
      SUM(CASE WHEN type IN ('BAJA', 'DISPOSE') THEN COALESCE(NULLIF(total_cost, 0), ABS(quantity_change) * COALESCE(unit_cost, 0)) ELSE 0 END) as baja_loss,
      SUM(CASE WHEN type = 'MERMA' THEN ABS(quantity_change) ELSE 0 END) as merma_qty,
      SUM(CASE WHEN type = 'SCRAP' THEN ABS(quantity_change) ELSE 0 END) as scrap_qty,
      SUM(CASE WHEN type IN ('BAJA', 'DISPOSE') THEN ABS(quantity_change) ELSE 0 END) as baja_qty
    FROM inventory_movements 
    WHERE type IN ('MERMA', 'SCRAP', 'BAJA', 'DISPOSE')
  `);
  const mermaLoss = parseFloat(lossBreakdownResult[0]?.merma_loss || 0);
  const scrapLoss = parseFloat(lossBreakdownResult[0]?.scrap_loss || 0);
  const bajaLoss = parseFloat(lossBreakdownResult[0]?.baja_loss || 0);
  const lossValue = mermaLoss + scrapLoss + bajaLoss;

  const mermaQty = parseFloat(lossBreakdownResult[0]?.merma_qty || 0);
  const scrapQty = parseFloat(lossBreakdownResult[0]?.scrap_qty || 0);
  const bajaQty = parseFloat(lossBreakdownResult[0]?.baja_qty || 0);
  const totalLossQty = mermaQty + scrapQty + bajaQty;

  // 1. Total Entradas (Número de lotes recibidos reales)
  const entradasCount = await Lote.count();

  // 2. Bajas y Consumos (Número de transacciones)
  const bajasCount = await InventoryMovement.count({
    where: {
      type: {
        [sequelize.Sequelize.Op.in]: ['BAJA', 'DISPOSE', 'CONSUMPTION']
      }
    }
  });

  // 3. Merma / Scrap (Kilos totales)
  const mermaResult = await InventoryMovement.sum('quantity_change', {
    where: {
      type: {
        [sequelize.Sequelize.Op.in]: ['MERMA', 'SCRAP']
      }
    }
  });
  const mermaKg = Math.abs(parseFloat(mermaResult || 0));

  // 4. Materiales con Stock Bajo
  const inventoryItems = await Inventory.findAll({
    attributes: [
      'material_id',
      [sequelize.fn('SUM', sequelize.col('amount')), 'total_amount']
    ],
    include: [
      {
        model: Material,
        as: 'material',
        attributes: ['minimum_stock', 'reorder_point'],
      }
    ],
    group: ['material_id', 'material.id']
  });

  let stockBajoCount = 0;
  for (const item of inventoryItems) {
    const total = parseFloat(item.getDataValue('total_amount') || 0);
    const minStock = parseFloat(item.material?.minimum_stock || 0);
    const reorderPoint = parseFloat(item.material?.reorder_point || 0);
    // Rojo (<= minimo) o Amarillo (<= reorder)
    if ((minStock > 0 && total <= minStock) || (reorderPoint > 0 && total <= reorderPoint)) {
      stockBajoCount++;
    }
  }

  // Gráficas adaptativas: Combinando fechas de Lotes (Entradas) y Movimientos (Salidas)
  // Generamos un chartData con los últimos 7 días con datos agrupados por día
  const [chartDataResult] = await sequelize.query(`
    WITH RECURSIVE dates AS (
      SELECT CURRENT_DATE - INTERVAL '6 days' AS date
      UNION ALL
      SELECT date + INTERVAL '1 day'
      FROM dates
      WHERE date < CURRENT_DATE
    ),
    entradas AS (
      SELECT DATE(date_received) as date, COUNT(*) as count 
      FROM lotes 
      WHERE date_received >= CURRENT_DATE - INTERVAL '6 days'
      GROUP BY DATE(date_received)
    ),
    bajas AS (
      SELECT DATE(created_at) as date, COUNT(*) as count 
      FROM inventory_movements 
      WHERE created_at >= CURRENT_DATE - INTERVAL '6 days' 
        AND type IN ('BAJA', 'DISPOSE', 'MERMA', 'SCRAP')
      GROUP BY DATE(created_at)
    )
    SELECT 
      to_char(d.date, 'DY') as date_label,
      COALESCE(e.count, 0) as entradas,
      COALESCE(b.count, 0) as bajas
    FROM dates d
    LEFT JOIN entradas e ON d.date = e.date
    LEFT JOIN bajas b ON d.date = b.date
    ORDER BY d.date ASC
  `);

  // Transform labels like 'mon' to 'Lun'
  const dayMap = { 'mon': 'Lun', 'tue': 'Mar', 'wed': 'Mié', 'thu': 'Jue', 'fri': 'Vie', 'sat': 'Sáb', 'sun': 'Dom' };
  const chartData = chartDataResult.map(row => ({
    date: dayMap[row.date_label?.toLowerCase().trim()] || row.date_label,
    entradas: parseInt(row.entradas, 10),
    bajas: parseInt(row.bajas, 10)
  }));

  // Consumos Data
  const [mermaDataResult] = await sequelize.query(`
    WITH RECURSIVE dates AS (
      SELECT CURRENT_DATE - INTERVAL '6 days' AS date
      UNION ALL
      SELECT date + INTERVAL '1 day'
      FROM dates
      WHERE date < CURRENT_DATE
    ),
    consumos AS (
      SELECT DATE(created_at) as date, SUM(ABS(quantity_change)) as total 
      FROM inventory_movements 
      WHERE created_at >= CURRENT_DATE - INTERVAL '6 days' 
        AND type IN ('CONSUMPTION', 'MERMA', 'SCRAP')
      GROUP BY DATE(created_at)
    )
    SELECT 
      to_char(d.date, 'DY') as date_label,
      COALESCE(c.total, 0) as consumos
    FROM dates d
    LEFT JOIN consumos c ON d.date = c.date
    ORDER BY d.date ASC
  `);

  const mermaData = mermaDataResult.map(row => ({
    date: dayMap[row.date_label?.toLowerCase().trim()] || row.date_label,
    merma: parseFloat(row.consumos)
  }));

  const [pieDataResult] = await sequelize.query(allowCosts ? `
    SELECT r.name, SUM(stock_value.value) as value
    FROM (
      SELECT m.ranking_id, SUM(l.available_amount * l.unit_cost) as value
      FROM lotes l JOIN materials m ON l.material_id = m.id
      WHERE l.is_active = true
      GROUP BY m.ranking_id
      UNION ALL
      SELECT m.ranking_id, SUM(s.current_stock_kg * s.unit_cost) as value
      FROM silos s JOIN materials m ON s.material_id = m.id
      WHERE s.is_active = true
      GROUP BY m.ranking_id
    ) stock_value
    JOIN rankings r ON stock_value.ranking_id = r.id
    GROUP BY r.name
  ` : `
    SELECT r.name, COUNT(DISTINCT stock_material.material_id) as value
    FROM (
      SELECT l.material_id FROM lotes l WHERE l.is_active = true AND l.available_amount > 0
      UNION
      SELECT s.material_id FROM silos s WHERE s.is_active = true AND s.current_stock_kg > 0 AND s.material_id IS NOT NULL
    ) stock_material
    JOIN materials m ON stock_material.material_id = m.id
    JOIN rankings r ON m.ranking_id = r.id
    GROUP BY r.name
  `);
  
  const pieData = pieDataResult.map(r => ({
    name: r.name,
    value: parseFloat(r.value || 0)
  })).filter(r => r.value > 0);

  return {
    totalEntradas: entradasCount || 0,
    bajasRegistradas: bajasCount || 0, // Number of transactions for bajas/consumptions
    materialesStockBajo: stockBajoCount,
    mermaRegistrada: Math.abs(mermaKg || 0),
    financial: {
      inventoryValue: allowCosts ? totalInventoryValue : null,
      totalInventoryValue: allowCosts ? totalInventoryValue : null,
      warehouseInventoryValue: allowCosts ? inventoryValue : null,
      silosValue: allowCosts ? silosValue : null,
      silosStockKg,
      lossValue: allowCosts ? lossValue : null,
      mermaLoss: allowCosts ? mermaLoss : null,
      scrapLoss: allowCosts ? scrapLoss : null,
      bajaLoss: allowCosts ? bajaLoss : null,
      mermaQty,
      scrapQty,
      bajaQty,
      totalLossQty
    },
    materialsWithStockCount,
    chartData,
    mermaData,
    pieData
  };
};

const manualEntry = async (payload, currentUser) => {
  if (!payload.material_id || !payload.entries || !Array.isArray(payload.entries) || payload.entries.length === 0) {
    throwHttpError('Faltan datos obligatorios para el ingreso manual (material y al menos una entrada).', 400);
  }

  const invoiceCurrencies = payload.entries.map((entry) => String(entry.currency || payload.currency || 'MXN').toUpperCase());
  if (invoiceCurrencies.some((currency) => !['MXN', 'USD'].includes(currency))) {
    throwHttpError('Moneda no soportada. Selecciona MXN o USD en cada factura.', 400);
  }
  for (const entry of payload.entries) {
    if (entry.presentation_quantity == null || entry.presentation_quantity === '') continue;
    const presentationQuantity = Number(entry.presentation_quantity);
    if (!Number.isFinite(presentationQuantity) || presentationQuantity <= 0 || !String(entry.presentation_unit || '').trim()) {
      throwHttpError('La presentación por empaque debe tener una cantidad positiva y su unidad.', 400);
    }
  }
  const exchangeRateService = require('./exchangeRate.service');
  const invoiceDates = payload.entries.map((entry) => String(entry.invoice_date || exchangeRateService.localDate()));
  const uniqueInvoiceDates = [...new Set(invoiceDates)];
  const exchangeRatesByDate = Object.fromEntries(await Promise.all(uniqueInvoiceDates.map(async (date) => [
    date,
    await exchangeRateService.getUsdMxnRate(date),
  ])));
  const rateForEntry = (entry) => exchangeRatesByDate[String(entry.invoice_date || exchangeRateService.localDate())];
  const mxnUnitCostFor = (entry) => {
    const rawCost = Number(entry.unit_cost);
    const currency = String(entry.currency || payload.currency || 'MXN').toUpperCase();
    return Number((currency === 'USD' ? rawCost * rateForEntry(entry).rate : rawCost).toFixed(4));
  };
  const usdUnitCostFor = (entry) => {
    const rawCost = Number(entry.unit_cost);
    const currency = String(entry.currency || payload.currency || 'MXN').toUpperCase();
    return Number((currency === 'USD' ? rawCost : rawCost / rateForEntry(entry).rate).toFixed(6));
  };

  return await sequelize.transaction(async (t) => {
    const { InventoryMovement, Lote, Inventory, QrBatch, QrCode, TraceabilityEvent, Area, Supplier, Material, Silo, SiloReceiptLot } = require('../../database/models');
    
    // Validar material
    const material = await Material.findByPk(payload.material_id, { transaction: t });
    if (!material) {
      throwHttpError('El material especificado no existe.', 404);
    }

    const matName = (material.name || '').toUpperCase();
    const matCode = (material.code || material.internal_code || '').toUpperCase();
    const materialTags = await material.getTags({ attributes: ['id', 'name'], transaction: t });
    const hasPolypropyleneTag = materialTags.some(({ name }) => {
      const normalizedName = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
      return normalizedName === 'PP' || normalizedName.includes('POLIPROPILENO');
    });
    const configuredSiloTags = await Silo.findAll({
      attributes: ['material_tag_id'],
      where: { is_active: true, material_tag_id: { [Op.not]: null } },
      transaction: t,
    });
    const siloTagIds = new Set(configuredSiloTags.map((silo) => Number(silo.material_tag_id)));
    const matchesSiloTag = materialTags.some((tag) => siloTagIds.has(Number(tag.id)));
    const isPp = matchesSiloTag || hasPolypropyleneTag || matName.includes('POLIPROPILENO') || matName.includes('PP ') || matCode.startsWith('MP-PP') || matCode.includes('PP-');
    const destination = String(payload.inventory_destination || (isPp ? 'SILO' : 'PISO')).trim().toUpperCase();
    if (!['SILO', 'PISO'].includes(destination) || (!isPp && destination === 'SILO')) {
      throwHttpError('Selecciona un destino válido para la recepción del material.', 400);
    }
    const isSiloReceipt = isPp && destination === 'SILO';

    if (isSiloReceipt && payload.entries.some((entry) => entry.presentation_quantity != null && entry.presentation_quantity !== '')) {
      throwHttpError('La presentación por empaque solo aplica a materiales recibidos en piso; el ingreso a silo es a granel.', 400);
    }
    if (!isSiloReceipt) {
      for (const entry of payload.entries) {
        const presentation = Number(entry.presentation_quantity) || 0;
        const quantity = Number(entry.quantity) || 0;
        if (!Number.isFinite(presentation) || presentation <= 0 || !String(entry.presentation_unit || '').trim()) {
          throwHttpError('La presentación por empaque es obligatoria para cada recepción en piso. Captura una cantidad positiva y su unidad.', 400);
        }
        if (presentation > 0) {
          const packageCount = quantity / presentation;
          if (Math.abs(packageCount - Math.round(packageCount)) > 0.0005) {
            throwHttpError(`La cantidad de factura (${quantity}) debe corresponder a empaques completos de ${presentation} ${entry.presentation_unit || 'unidades'}.`, 400);
          }
        }
      }
    }

    // Las recepciones de piso, incluido PP empacado, necesitan localidad y QR/lote.
    if (!isSiloReceipt && !payload.location_id) {
      throwHttpError('La localidad es obligatoria para el ingreso de este material.', 400);
    }

    // 0. Cache for auto-created suppliers during this transaction
    const createdCatalogs = [];
    const supplierCache = new Map();
    const now = new Date();

    let qrBatch = null;
    let createdQrs = [];
    let targetSilo = null;

    if (isSiloReceipt) {
      // PP recibido a granel entra al silo elegido sin crear QR de costal.
      if (payload.silo_id) {
        targetSilo = await Silo.findByPk(payload.silo_id, { transaction: t, lock: t.LOCK.UPDATE });
      }
      const matchingTagIds = materialTags.map((tag) => Number(tag.id)).filter((id) => siloTagIds.has(id));
      if (!targetSilo && matchingTagIds.length) {
        targetSilo = await Silo.findOne({
          where: { material_tag_id: { [Op.in]: matchingTagIds }, is_active: true },
          transaction: t,
          lock: t.LOCK.UPDATE
        });
      }
      if (!targetSilo) {
        throwHttpError(`El material ${material.name} no tiene una etiqueta vinculada a un silo activo. Asigna la etiqueta compatible en el catálogo de materiales.`, 400);
      }
      if (!targetSilo.is_active) {
        throwHttpError('El silo seleccionado está inactivo.', 400);
      }
      if (!targetSilo.material_tag_id || !matchingTagIds.includes(Number(targetSilo.material_tag_id))) {
        throwHttpError(`El material no tiene la etiqueta requerida por el silo ${targetSilo.code}.`, 400);
      }
    } else {
      // 1. Generate QR Batch and Codes ONLY for other materials (non-PP)
      const batchCode = `QRB-MAN-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${now.toISOString().slice(11, 19).replace(/:/g, '')}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
      const areaALM = await Area.findOne({ where: { code: 'ALM' }, transaction: t });
      const assignedAreaId = areaALM ? areaALM.id : null;

      qrBatch = await QrBatch.create({
        batch_code: batchCode,
        quantity: payload.entries.length,
        assigned_area_id: assignedAreaId,
        status: 'ASSIGNED',
        notes: 'Generado desde Ingreso Manual',
        created_by: currentUser.id,
      }, { transaction: t });

      const crypto = require('crypto');
      const seqResult = await sequelize.query(
        `SELECT nextval('qr_code_serial_seq') as serial FROM generate_series(1, :qty);`,
        {
          replacements: { qty: payload.entries.length },
          type: sequelize.QueryTypes.SELECT,
          transaction: t,
        }
      );
      const serials = seqResult.map(r => Number(r.serial));

      const qrRows = [];
      for (let i = 0; i < payload.entries.length; i++) {
        const serial = serials[i];
        qrRows.push({
          uuid: crypto.randomUUID(),
          serial,
          qr_code: `LOT-${String(serial).padStart(9, '0')}`,
          batch_id: qrBatch.id,
          assigned_area_id: assignedAreaId,
          status: 'IN_USE',
          created_by: currentUser.id,
          is_active: true,
          created_at: now,
          updated_at: now,
        });
      }

      createdQrs = await QrCode.bulkCreate(qrRows, { transaction: t, returning: true });

      const eventRows = createdQrs.map(qr => ({
        uuid: crypto.randomUUID(),
        qr_code_id: qr.id,
        event_type: 'ASSIGNED',
        to_status: 'IN_USE',
        to_area_id: assignedAreaId,
        performed_by: currentUser.id,
        notes: 'QR asignado a lote en Ingreso Manual.',
        metadata: { batch_code: batchCode },
        created_at: now,
        updated_at: now,
      }));
      await TraceabilityEvent.bulkCreate(eventRows, { transaction: t });
    }

    let totalQuantity = 0;
    const loteData = [];
    
    for (let i = 0; i < payload.entries.length; i++) {
      const entry = payload.entries[i];
      const generatedFolio = entry.folio ? entry.folio : `S/N-${Date.now()}-${i}`;
      
      if (!entry.quantity || Number(entry.quantity) <= 0) {
        throwHttpError(`La entrada con folio "${generatedFolio}" tiene cantidad menor o igual a 0.`, 400);
      }
      if (entry.unit_cost === undefined || entry.unit_cost === null || Number(entry.unit_cost) < 0) {
        throwHttpError(`La entrada con folio "${generatedFolio}" requiere un costo unitario válido.`, 400);
      }
      
      const q = Number(entry.quantity);
      totalQuantity += q;

      // Resolver o crear proveedor al vuelo
      let finalSupplierId = null;
      const rawSup = String(entry.supplier_id || '').trim();
      const isNewSup = rawSup.startsWith('NEW:') || Boolean(entry.new_supplier_name);
      const supName = isNewSup
        ? (entry.new_supplier_name || rawSup.replace('NEW:', '')).trim().toUpperCase()
        : null;

      if (isNewSup && supName) {
        if (supplierCache.has(supName)) {
          finalSupplierId = supplierCache.get(supName);
        } else {
          let supplier = await Supplier.findOne({
            where: { name: supName },
            paranoid: false,
            transaction: t
          });

          if (supplier) {
            if (supplier.deleted_at) {
              await supplier.restore({ transaction: t });
              await supplier.update({ is_active: true }, { transaction: t });
            }
          } else {
            const sanitize = (str) => (str || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
            const rz = sanitize(supName).substring(0, 3).padEnd(3, 'X');
            const baseCode = `PROV-${rz}-XX`;
            let finalCode = baseCode;
            let counter = 1;
            while (await Supplier.findOne({ where: { code: finalCode }, paranoid: false, transaction: t })) {
              counter++;
              finalCode = `${baseCode}-${counter}`;
            }

            supplier = await Supplier.create({
              code: finalCode,
              name: supName,
              is_active: true,
              created_by: currentUser.id
            }, { transaction: t });

            createdCatalogs.push({
              type: 'supplier',
              catalog: 'Proveedores',
              entity: 'Proveedores',
              name: supplier.name,
              code: supplier.code,
              uuid: supplier.uuid,
              path: '/materials/suppliers'
            });
          }
          finalSupplierId = supplier.id;
          supplierCache.set(supName, supplier.id);
        }
      } else if (entry.supplier_id) {
        if (/^\d+$/.test(String(entry.supplier_id))) {
          finalSupplierId = parseInt(String(entry.supplier_id), 10);
        } else {
          const supplier = await Supplier.findOne({
            where: { uuid: entry.supplier_id },
            transaction: t
          });
          if (supplier) finalSupplierId = supplier.id;
        }
      }

      const invoiceUnitCost = Number(entry.unit_cost);
      const invoiceCurrency = String(entry.currency || payload.currency || 'MXN').toUpperCase();
      const exchange = rateForEntry(entry);
      const mxnUnitCost = mxnUnitCostFor(entry);
      const usdUnitCost = usdUnitCostFor(entry);
      const invoiceDate = String(entry.invoice_date || exchange.requestedDate);
      loteData.push({
        material_id: payload.material_id,
        user_id: currentUser.id,
        qr_id: isSiloReceipt ? null : createdQrs[i]?.id || null,
        location_id: payload.location_id,
        folio: generatedFolio,
        initial_amount: q,
        available_amount: q,
        presentation_quantity: entry.presentation_quantity == null || entry.presentation_quantity === '' ? null : Number(entry.presentation_quantity),
        presentation_unit: entry.presentation_quantity == null || entry.presentation_quantity === '' ? null : String(entry.presentation_unit).trim(),
        notes: payload.notes || (isSiloReceipt ? `Ingreso a Silo (${targetSilo ? targetSilo.code : 'Silo PP'}) sin QR` : 'Ingreso manual'),
        is_active: true,
        supplier_id: finalSupplierId,
        unit_cost: mxnUnitCost,
        total_cost: mxnUnitCost * q,
        invoice_currency: invoiceCurrency,
        invoice_unit_cost: invoiceUnitCost,
        invoice_unit_cost_mxn: mxnUnitCost,
        invoice_unit_cost_usd: usdUnitCost,
        invoice_date: invoiceDate,
        invoice_exchange_rate: exchange.rate,
        invoice_exchange_rate_date: exchange.date,
        invoice_exchange_rate_source: exchange.source
      });
    }

    // 1. Bulk create lotes
    console.time('Lote.bulkCreate');
    const createdLotes = isSiloReceipt ? [] : await Lote.bulkCreate(loteData, { transaction: t, returning: true });
    console.timeEnd('Lote.bulkCreate');

    // 2. Upsert Inventory
    console.time('Inventory.findOne');
    let inventory = isSiloReceipt ? null : await Inventory.findOne({
      where: { material_id: payload.material_id },
      transaction: t
    });
    console.timeEnd('Inventory.findOne');

    console.time('Inventory.save');
    if (!isSiloReceipt && inventory) {
      inventory.amount = Number(inventory.amount) + totalQuantity;
      await inventory.save({ transaction: t });
    } else if (!isSiloReceipt) {
      inventory = await Inventory.create({
        material_id: payload.material_id,
        amount: totalQuantity
      }, { transaction: t });
    }
    console.timeEnd('Inventory.save');

    // 2.1 Si es Polipropileno, depositar directamente en el Silo destino
    if (isSiloReceipt && targetSilo) {
      const stockBefore = Number(targetSilo.current_stock_kg || 0);
      const capacity = Number(targetSilo.capacity_kg || 0);
      if (capacity > 0 && stockBefore + totalQuantity > capacity) {
        throwHttpError(`Capacidad excedida en ${targetSilo.code}: disponible ${Math.max(0, capacity - stockBefore)} kg, recibidos ${totalQuantity} kg.`, 400);
      }
      const existingCost = Number(targetSilo.unit_cost || 0);
      const receivedValue = payload.entries.reduce((sum, entry) => sum + Number(entry.quantity) * mxnUnitCostFor(entry), 0);
      const totalValue = stockBefore * existingCost + receivedValue;
      targetSilo.current_stock_kg = Number((stockBefore + totalQuantity).toFixed(3));
      if (totalValue > 0 && stockBefore + totalQuantity > 0) {
        targetSilo.unit_cost = Number((totalValue / (stockBefore + totalQuantity)).toFixed(6));
      }
      const folios = payload.entries.map((entry) => String(entry.folio || '').trim()).filter(Boolean);
      if (folios.length) targetSilo.current_lot_number = [...new Set(folios)].join(', ').slice(0, 100);
      await targetSilo.save({ transaction: t });
      // PP ingresado a silo no incrementa el inventario general: el saldo
      // operativo vive en silos.current_stock_kg. Conservamos, aun así, cada
      // factura en el kardex de Almacén usando una fila de inventario puente
      // en cero para satisfacer la relación histórica de inventory_movements.
      let siloInventory = await Inventory.findOne({
        where: { material_id: payload.material_id },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!siloInventory) {
        siloInventory = await Inventory.create({
          material_id: payload.material_id,
          amount: 0,
        }, { transaction: t });
      }
      const { AuditLog } = require('../../database/models');
      const siloReceiptAudit = await AuditLog.create({
        action: 'SILO_MANUAL_RECEIPT',
        entity_type: 'SILO',
        entity_id: String(targetSilo.id),
        module: 'EXTRUSION_SILOS',
        user_id: currentUser.id,
        description: `Ingreso manual sin QR de ${totalQuantity} kg de ${material.name} al silo ${targetSilo.code}.`,
        before_data: { current_stock_kg: stockBefore, unit_cost: existingCost },
        after_data: { current_stock_kg: Number(targetSilo.current_stock_kg), unit_cost: Number(targetSilo.unit_cost) },
        metadata: { material_id: material.id, polypropylene_tagged: hasPolypropyleneTag, entries: payload.entries.map((entry, index) => {
          const exchange = rateForEntry(entry);
          const invoiceCurrency = String(entry.currency || payload.currency || 'MXN').toUpperCase();
          return { folio: entry.folio, supplier_id: loteData[index]?.supplier_id || null, invoice_date: entry.invoice_date || exchange.requestedDate, quantity: Number(entry.quantity), invoice_unit_cost: Number(entry.unit_cost), invoice_unit_cost_mxn: mxnUnitCostFor(entry), invoice_unit_cost_usd: usdUnitCostFor(entry), currency: invoiceCurrency, exchange_rate_mxn_per_usd: exchange.rate, exchange_rate_date: exchange.date, exchange_rate_source: exchange.source, lot_type: entry.lot_type || null };
        }) },
      }, { transaction: t });

      const { buildSiloReceiptMovementRows } = require('./siloReceiptMovement');
      const siloMovements = buildSiloReceiptMovementRows({
        entries: payload.entries,
        inventoryId: siloInventory.id,
        userId: currentUser.id,
        siloId: targetSilo.id,
        siloCode: targetSilo.code,
        auditLogId: siloReceiptAudit.id,
        unitCostFor: mxnUnitCostFor,
      });
      // Persist the relational silo key separately from its human-readable code.
      const persistedSiloMovements = await InventoryMovement.bulkCreate(siloMovements.map((movement) => ({
        ...movement,
        silo_id: targetSilo.id,
      })), { transaction: t, returning: true });
      const receiptMovementByReference = new Map(
        persistedSiloMovements.map((movement) => [String(movement.source_reference), movement]),
      );
      const receiptLots = await SiloReceiptLot.bulkCreate(payload.entries.map((entry, index) => {
        const sourceReference = `${String(entry.folio || 'S-R').slice(0, 105)}#${index + 1}`;
        const movement = receiptMovementByReference.get(sourceReference);
        if (!movement) throwHttpError(`No se pudo vincular la factura ${entry.folio || 'S/R'} con su capa FIFO.`, 409);
        const exchange = rateForEntry(entry);
        const invoiceDate = String(entry.invoice_date || exchange.requestedDate);
        return {
          silo_id: targetSilo.id,
          inventory_id: siloInventory.id,
          material_id: material.id,
          supplier_id: loteData[index]?.supplier_id || null,
          source_inventory_movement_id: movement.id,
          source_audit_log_id: siloReceiptAudit.id,
          source_reference: sourceReference,
          invoice_folio: String(entry.folio || 'S/R').slice(0, 120),
          invoice_date: invoiceDate,
          received_at: now,
          lot_kind: 'INVOICE',
          quantity_received_kg: Number(entry.quantity),
          remaining_quantity_kg: Number(entry.quantity),
          presentation_quantity: entry.presentation_quantity == null || entry.presentation_quantity === '' ? null : Number(entry.presentation_quantity),
          presentation_unit: entry.presentation_quantity == null || entry.presentation_quantity === '' ? null : String(entry.presentation_unit).trim(),
          invoice_currency: String(entry.currency || payload.currency || 'MXN').toUpperCase(),
          invoice_unit_cost: Number(entry.unit_cost),
          unit_cost_mxn: mxnUnitCostFor(entry),
          unit_cost_usd: usdUnitCostFor(entry),
          exchange_rate_mxn_per_usd: exchange.rate,
          exchange_rate_date: exchange.date,
          exchange_rate_source: exchange.source,
          notes: entry.lot_type ? `Tipo de lote: ${entry.lot_type}` : null,
        };
      }), { transaction: t });
      const receiptLotByMovementId = new Map(receiptLots.map((lot) => [Number(lot.source_inventory_movement_id), lot]));
      for (const movement of persistedSiloMovements) {
        const receiptLot = receiptLotByMovementId.get(Number(movement.id));
        if (!receiptLot) throwHttpError(`No se pudo confirmar la capa FIFO del movimiento ${movement.id}.`, 409);
        movement.source_silo_receipt_lot_id = receiptLot.id;
        await movement.save({ transaction: t });
      }
    }

    // 3. Bulk create movements
    console.time('Movement.bulkCreate');
    const movementData = isSiloReceipt ? [] : payload.entries.map((entry) => ({
      inventory_id: inventory.id,
      type: isSiloReceipt ? 'ENTRY' : 'MANUAL_ENTRY',
      quantity_change: Number(entry.quantity),
      unit_cost: mxnUnitCostFor(entry),
      total_cost: mxnUnitCostFor(entry) * Number(entry.quantity),
      performed_by: currentUser.id,
      notes: isSiloReceipt
        ? `Ingreso directo a Silo (${targetSilo ? targetSilo.code : 'Silo PP'}) - Folio: ${entry.folio || 'S/N'}. Consumo directo Mezcladora (Excepción sin QR).`
        : (payload.notes || 'Ingreso manual al sistema (Lote virtual)')
    }));
    
    const createdMovements = movementData.length
      ? await InventoryMovement.bulkCreate(movementData, { transaction: t, returning: true })
      : [];
    console.timeEnd('Movement.bulkCreate');

    // 4. Build results
    const results = [];
    for (let i = 0; i < createdLotes.length; i++) {
      results.push({
        lote: createdLotes[i].toJSON(),
        inventory: inventory.toJSON(),
        movement: createdMovements[i].toJSON()
      });
    }

    const { notifyAdminsIfNonAdmin } = require('../notifications/notification.service');
    await notifyAdminsIfNonAdmin(
      currentUser,
      isSiloReceipt ? 'Ingreso PP a Silos (Sin QR)' : 'Ingreso Manual Crítico',
      `Se registró un ingreso de ${totalQuantity} kg del material ${material.name}. Destino: ${isSiloReceipt ? (targetSilo ? targetSilo.name : 'Silos PP') : 'Piso de Almacén'}. Folios: ${payload.entries.map(e => e.folio).join(', ')}.`,
      t
    );

    return { 
      results, 
      qrBatchId: isSiloReceipt ? null : qrBatch?.id || null,
      is_silo: isSiloReceipt,
      inventory_destination: isSiloReceipt ? 'SILO' : 'PISO',
      invoice_currency: new Set(invoiceCurrencies).size > 1 ? 'MIXED' : invoiceCurrencies[0],
      exchange_rates_by_invoice_date: exchangeRatesByDate,
      silo_code: targetSilo?.code || null,
      silo_name: targetSilo?.name || null,
      total_quantity: totalQuantity,
      created_catalogs: createdCatalogs 
    };
  });
};
const getMermaScrapReport = async (currentUser) => {
  const { sequelize } = require('../../database/models');

  const [movements] = await sequelize.query(`
    SELECT 
      im.type,
      i.material_id,
      m.internal_code,
      m.name as material_name,
      SUM(ABS(im.quantity_change)) as total_quantity,
      SUM(COALESCE(NULLIF(im.total_cost, 0), ABS(im.quantity_change) * COALESCE(im.unit_cost, 0))) as total_cost
    FROM inventory_movements im
    JOIN inventories i ON im.inventory_id = i.id
    JOIN materials m ON i.material_id = m.id
    WHERE im.type IN ('MERMA', 'SCRAP', 'DISPOSE', 'BAJA')
    GROUP BY im.type, i.material_id, m.internal_code, m.name
  `);

  const materialsMap = {};
  
  movements.forEach(row => {
    const matId = row.material_id;
    if (!materialsMap[matId]) {
      materialsMap[matId] = {
        material_id: matId,
        internal_code: row.internal_code,
        name: row.material_name,
        merma: 0,
        merma_cost: 0,
        scrap: 0,
        scrap_cost: 0,
        baja: 0,
        baja_cost: 0,
        total_loss_qty: 0,
        total_loss_cost: 0
      };
    }
    const qty = parseFloat(row.total_quantity || 0);
    const cost = parseFloat(row.total_cost || 0);

    if (row.type === 'MERMA') {
      materialsMap[matId].merma += qty;
      materialsMap[matId].merma_cost += cost;
    } else if (row.type === 'SCRAP') {
      materialsMap[matId].scrap += qty;
      materialsMap[matId].scrap_cost += cost;
    } else {
      materialsMap[matId].baja += qty;
      materialsMap[matId].baja_cost += cost;
    }
    materialsMap[matId].total_loss_qty += qty;
    materialsMap[matId].total_loss_cost += cost;
  });

  const materialsList = Object.values(materialsMap);

  return hideCostsUnlessAuthorized(materialsList, currentUser);
};

const getMermaScrapDetails = async (material_id, currentUser) => {
  const { InventoryMovement, Inventory, User } = require('../../database/models');
  const { Op } = require('sequelize');

  const inventory = await Inventory.findOne({
    where: { material_id },
    attributes: ['id']
  });

  if (!inventory) return [];

  const movements = await InventoryMovement.findAll({
    where: {
      inventory_id: inventory.id,
      type: { [Op.in]: ['MERMA', 'SCRAP', 'DISPOSE', 'BAJA'] }
    },
    order: [['created_at', 'DESC']],
    raw: true
  });

  const userIds = [...new Set(movements.map(m => m.performed_by).filter(Boolean))];
  const users = await User.findAll({
    where: { id: { [Op.in]: userIds } },
    attributes: ['id', 'first_name', 'last_name'],
    raw: true
  });
  
  const userMap = {};
  users.forEach(u => userMap[u.id] = u);

  const result = movements.map(m => {
    const qty = Math.abs(Number(m.quantity_change || 0));
    const unitCost = Number(m.unit_cost || 0);
    const totalCost = Number(m.total_cost || (qty * unitCost));
    return {
      ...m,
      calculated_cost: totalCost,
      user: userMap[m.performed_by] || null
    };
  });

  return hideCostsUnlessAuthorized(result, currentUser);
};

const getLowStockReport = async () => {
  const { sequelize, Inventory, Material, MaterialFamily, MaterialCode, MaterialType, MaterialBrand, InventoryMovement } = require('../../database/models');
  const { Op } = require('sequelize');

  const inventoryItems = await Inventory.findAll({
    attributes: [
      'material_id',
      [sequelize.fn('SUM', sequelize.col('amount')), 'total_amount']
    ],
    include: [
      {
        model: Material,
        as: 'material',
        attributes: ['id', 'name', 'minimum_stock', 'reorder_point', 'internal_code'],
        include: [
          { model: MaterialFamily, as: 'family', attributes: ['name'] },
          { model: MaterialCode, as: 'material_code', attributes: ['code'] },
          { model: MaterialType, as: 'type', attributes: ['name'] },
          { model: MaterialBrand, as: 'brand', attributes: ['name'] },
        ]
      }
    ],
    group: [
      'material_id', 
      'material.id', 
      'material->family.id', 
      'material->material_code.id',
      'material->type.id',
      'material->brand.id'
    ]
  });

  const lowStockItems = [];

  for (const item of inventoryItems) {
    const total = parseFloat(item.getDataValue('total_amount') || 0);
    const minStock = parseFloat(item.material?.minimum_stock || 0);
    const reorderPoint = parseFloat(item.material?.reorder_point || 0);
    
    // Check if it's yellow or red alert
    if ((minStock > 0 && total <= minStock) || (reorderPoint > 0 && total <= reorderPoint)) {
      // It is in low stock, calculate weekly consumption
      const materialId = item.material.id;
      
      const lastWeekDate = new Date();
      lastWeekDate.setDate(lastWeekDate.getDate() - 7);

      // Find all consumption in the last 7 days for this material's inventories
      const [consumptionResult] = await sequelize.query(`
        SELECT SUM(ABS(im.quantity_change)) as total_consumed
        FROM inventory_movements im
        INNER JOIN inventories i ON im.inventory_id = i.id
        WHERE i.material_id = :materialId
          AND im.type = 'CONSUMPTION'
          AND im.created_at >= :lastWeek
      `, {
        replacements: { materialId, lastWeek: lastWeekDate }
      });

      const weeklyConsumption = parseFloat(consumptionResult[0]?.total_consumed || 0);
      
      // Calculate amount to buy: (Weekly * 4 weeks) - current stock
      // If result is negative or less than minimum package, recommend at least enough to reach minimum_stock or 0 if they don't want any
      let toBuy = (weeklyConsumption * 4) - total;
      
      // If consumption is very low but it's under minimum stock, suggest buying at least enough to reach reorder point
      if (toBuy <= 0) {
        toBuy = Math.max(0, reorderPoint - total, minStock - total);
      }

      lowStockItems.push({
        material_id: materialId,
        familia_articulo: `${item.material.family?.name || ''} - ${item.material.material_code?.code || item.material.internal_code || ''}`,
        descripcion: item.material.name,
        tipo: item.material.type?.name || 'N/A',
        marca: item.material.brand?.name || 'N/A',
        stock_actual: total,
        estado: (minStock > 0 && total <= minStock) ? 'Rojo (Crítico)' : 'Amarillo (Alerta)',
        cantidad_a_comprar: Math.ceil(toBuy)
      });
    }
  }

  return lowStockItems;
};

module.exports = {
  getInventory,
  getMaterialLotes,
  disposeLotes,
  getNextConsumptionOrderNumber,
  consumeMaterials,
  changeLocation,
  getLoteDetails,
  getDashboardMetrics,
  getAreaInventory,
  getAreaInventoryScope,
  hideCostsUnlessAuthorized,
  getLowStockReport,
  manualEntry,
  getMermaScrapReport,
  getMermaScrapDetails,
  requestDisposeLotes,
  getWasteRequest,
  resolveWasteRequest
};
