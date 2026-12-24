'use strict';

const { sequelize, ProcessFormula, ProcessFormulaItem, ProcessPreparation, ProcessPreparationInput, WipInventory, QrCode, QrBatch, TraceabilityEvent, TraceabilityMovement, TraceabilityLink, Lote, Area, TraceableItem, Material } = require('../../../database/models');
const { allocateBalancedSiloConsumption } = require('../services/siloConsumptionAllocator');
const { planFifoConsumption, EPSILON_KG } = require('../services/siloFifoLedger');
const { getClientFormulaKind, isClientFormulaAllowedOnMachine, selectLeastLoadedMachine } = require('../services/formulaMachinePolicy');
const { fetchQueueOutputSnapshots, persistQueueOutputSnapshot } = require('../services/queueOutputSnapshot.service');
const { getFormulaOutputColorLabel, validateRequestedOutputColor } = require('../services/formulaColorRules');
const { samePreparedQueueBatch, selectNextQueueForBatch, normalizeColor } = require('../services/queueBatchRules');
const { splitQuantityEqually } = require('../services/splitQuantityEqually');
const { getEligibleWipMaterialIds } = require('../services/mixWipEligibility');
const { resolvePtiIngressMeasurement, assertSingleRackForUnknownStandard, resolvePtiRackWeights } = require('../rules/ptiIngressMeasurements');
const { getMachinePtiIngressDestination } = require('../services/ptiDestinationRules');
const { calculateMeasuredRackNetMaterialKg, calculateSpoolNetWeightKg, normalizeRackTransfers, resolvePtiWeightProfile, splitSpoolsByDestination } = require('../rules/ptiWeightProfile');
const { getExtrusionShiftWindow, getShiftDateForInstant, getShiftCodeForInstant, calculateShiftBalance, allocateVarianceByInput, addOperationalScrapInput, calculatePtiOutputEstimate, hasQualifyingShiftActivity } = require('../services/shiftBalance');
const { decryptQrData } = require('../../../shared/utils/crypto.utils');
const { canViewCosts } = require('../../../shared/security/accessRules');
const { getWholePackageAvailable, prioritizeLegacyLots } = require('../../warehouse/consumptionPackageAllocator');
const { getActiveEquivalentMaterialIdsByName } = require('../../materials/materialEquivalence');
const { Op } = sequelize.Sequelize;

const domainError = (message, statusCode = 400, code, details) => Object.assign(new Error(message), {
  name: 'DomainError',
  statusCode,
  ...(code ? { code } : {}),
  ...(details ? { details } : {}),
});

const findLatestOpenExtrusionShiftSession = async ({ include } = {}) => {
  const { ExtrusionShiftSession } = require('../../../database/models');
  const query = { where: { status: 'ABIERTO' } };
  if (include) query.include = include;
  query.order = [['opened_at', 'DESC']];
  return ExtrusionShiftSession.findOne(query);
};

const normalizeMixContainerQrCode = (value) => {
  const scannedValue = String(value || '').trim();
  if (!scannedValue) throw domainError('Escanea o captura un código QR de contenedor.', 400, 'MIX_CONTAINER_QR_REQUIRED');
  if (!/^AGY:/i.test(scannedValue)) return scannedValue.toUpperCase();

  try {
    return decryptQrData(`AGY:${scannedValue.slice(4)}`).trim().toUpperCase();
  } catch {
    // Transitional labels from the previous QR issuer use
    // AGY:V2:<nonce>:<signature>:<printed-code>. The printed code is only a
    // lookup candidate; it must still resolve to an active, unused DB row.
    const parts = scannedValue.split(':');
    const legacyPrintedCode = parts.length === 5
      && parts[0].toUpperCase() === 'AGY'
      && parts[1].toUpperCase() === 'V2'
      && /^[A-Za-z0-9_-]{8,64}$/.test(parts[2])
      && /^[A-Za-z0-9_-]{8,64}$/.test(parts[3])
      && /^[A-Za-z0-9][A-Za-z0-9._-]{4,119}$/.test(parts[4])
      ? parts[4].trim()
      : null;
    if (legacyPrintedCode) return legacyPrintedCode.toUpperCase();
    throw domainError('El QR no corresponde a un formato compatible. Escanea la etiqueta original o captura el código impreso del lote.', 400, 'MIX_CONTAINER_QR_INVALID_ENVELOPE');
  }
};

const mixContainerQrLookupWhere = (codes) => ({
  [Op.or]: codes.map((code) => sequelize.where(sequelize.fn('UPPER', sequelize.col('qr_code')), code.toUpperCase())),
});

const getPausedDraftReservations = async ({ qrIds, materialIds, excludePreparationId, areaId, transaction } = {}) => {
  if (!Number.isInteger(Number(areaId)) || Number(areaId) <= 0) {
    throw Object.assign(new Error('Se requiere el ID del área para consultar reservas de WIP.'), { statusCode: 409 });
  }
  const drafts = await ProcessPreparation.findAll({
    where: { status: 'BORRADOR_PAUSADO', from_area_id: Number(areaId) },
    attributes: ['id', 'metadata'],
    transaction,
  });
  const qrFilter = qrIds ? new Set(qrIds.map(Number)) : null;
  const materialFilter = materialIds ? new Set(materialIds.map(Number)) : null;
  return drafts
    .filter((draft) => Number(draft.id) !== Number(excludePreparationId || 0) && draft.metadata?.kind === 'EXTRUSION_MIX_DRAFT')
    .flatMap((draft) => (draft.metadata?.mix_draft?.reservations || []).map((reservation) => ({
      preparation_id: Number(draft.id),
      source_qr_code_id: Number(reservation.source_qr_code_id),
      material_id: Number(reservation.material_id),
      quantity: Number(reservation.quantity || 0),
    })))
    .filter((reservation) => reservation.quantity > 0
      && (!qrFilter || qrFilter.has(reservation.source_qr_code_id))
      && (!materialFilter || materialFilter.has(reservation.material_id)));
};

const isPpFormulaIngredient = (ingredient) => {
  const name = String(ingredient?.material?.name || ingredient?.material_name || '').trim().toUpperCase();
  const code = String(ingredient?.material?.internal_code || ingredient?.material_code || '').trim().toUpperCase();
  return name.startsWith('POLIPROPILENO') || name === 'PP' || name.startsWith('PP ') || code.startsWith('MP-PP');
};

const isFormulaEquivalenceTag = (tag) => String(tag?.name || '').trim().toUpperCase().startsWith('EQ-');

const EXTRUSION_COLOR_NAMES = [
  'amarillo', 'azul', 'blanco', 'naranja', 'negro', 'verde', 'rojo',
  'morado', 'natural', 'gris', 'cafe', 'beige', 'rosa', 'violeta',
];

const getNamedExtrusionColors = (value) => {
  const normalized = String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\bblanca\b/g, 'blanco')
    .replace(/\bamarilla\b/g, 'amarillo')
    .replace(/\bnegra\b/g, 'negro')
    .replace(/\broja\b/g, 'rojo')
    .replace(/\bmorada\b/g, 'morado');
  return EXTRUSION_COLOR_NAMES.filter((color) => new RegExp(`(^|[^a-z])${color}([^a-z]|$)`).test(normalized));
};

const validateFormulaColorDescription = (name, description) => {
  const colors = [...new Set([...getNamedExtrusionColors(name), ...getNamedExtrusionColors(description)])];
  if (colors.length > 1) {
    throw Object.assign(new Error(`La fórmula solo puede describir un color. Se detectaron: ${colors.join(', ')}.`), { statusCode: 400 });
  }
};

const validatePtiSingleColor = (name, color) => {
  const colors = getNamedExtrusionColors(color);
  if (colors.length !== 1) {
    throw Object.assign(new Error('Cada PTI debe tener exactamente un color en el campo Color.'), { statusCode: 400 });
  }
  const nameColors = getNamedExtrusionColors(name);
  if (nameColors.length > 1) {
    throw Object.assign(new Error(`El nombre del PTI incluye varios colores (${nameColors.join(', ')}). Registra una ficha PTI por color.`), { statusCode: 400 });
  }
  if (nameColors.length === 1 && nameColors[0] !== colors[0]) {
    throw Object.assign(new Error(`El nombre del PTI indica ${nameColors[0]}, pero el campo Color indica ${colors[0]}. Deben coincidir.`), { statusCode: 400 });
  }
};

const getActiveMaterialIdsForTag = async (tagId, transaction = null) => {
  if (!tagId) return [];
  const { MaterialTag, Material } = require('../../../database/models');
  const assignments = await MaterialTag.findAll({
    where: { tag_id: Number(tagId) },
    attributes: ['material_id'],
    transaction,
  });
  const assignedIds = [...new Set(assignments.map((assignment) => Number(assignment.material_id)))];
  if (!assignedIds.length) return [];
  const activeMaterials = await Material.findAll({
    where: { id: { [Op.in]: assignedIds }, is_active: true },
    attributes: ['id'],
    transaction,
  });
  return activeMaterials.map((material) => Number(material.id));
};

const getWipQrContext = async (qrIds = []) => {
  const ids = [...new Set(qrIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return new Map();
  const { ConsumptionOrderItem, ConsumptionOrder, TraceabilityMovement, TraceabilityLink, User, Area, QrCode } = require('../../../database/models');
  const { Op } = sequelize.Sequelize;
  const [orderItems, receiptMovements, sourceLinks] = await Promise.all([
    ConsumptionOrderItem.findAll({
      where: { child_qr_id: { [Op.in]: ids } },
      include: [{
        model: ConsumptionOrder,
        as: 'order',
        attributes: ['id', 'order_number', 'requesting_area_id', 'requested_by', 'resolved_by', 'created_at', 'resolved_at'],
        include: [
          { model: User, as: 'requester', attributes: ['id', 'username', 'first_name', 'last_name'] },
          { model: User, as: 'resolver', attributes: ['id', 'username', 'first_name', 'last_name'] },
          { model: Area, as: 'requesting_area', attributes: ['id', 'name'] },
        ],
      }],
      order: [['created_at', 'DESC']],
    }),
    TraceabilityMovement.findAll({
      where: { qr_code_id: { [Op.in]: ids }, movement_type: 'RECEPCION_AREA' },
      include: [{ model: User, as: 'performer', attributes: ['id', 'username', 'first_name', 'last_name'] }],
      order: [['created_at', 'ASC']],
    }),
    TraceabilityLink.findAll({
      where: { child_qr_code_id: { [Op.in]: ids } },
      include: [{ model: QrCode, as: 'parent_qr_code', attributes: ['id', 'qr_code'] }],
      order: [['created_at', 'ASC']],
    }),
  ]);
  const context = new Map(ids.map((id) => [id, { order: null, receipt: null, sourceQrCode: null }]));
  const person = (user) => user ? {
    id: user.id,
    username: user.username || null,
    name: [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || 'Usuario',
  } : null;
  for (const item of orderItems) {
    const entry = context.get(Number(item.child_qr_id));
    if (entry && !entry.order && item.order) {
      entry.order = {
        number: item.order.order_number,
        requested_at: item.order.created_at,
        resolved_at: item.order.resolved_at,
        requested_quantity: Number(item.requested_quantity || 0),
        fulfilled_quantity: Number(item.fulfilled_quantity || 0),
        requested_by: person(item.order.requester),
        fulfilled_by: person(item.order.resolver),
        requesting_area: item.order.requesting_area?.name || null,
      };
    }
  }
  for (const movement of receiptMovements) {
    const entry = context.get(Number(movement.qr_code_id));
    // Relabeling/demo fixtures are not the original receipt into WIP.
    if (entry && !entry.receipt && !movement.metadata?.local_test_child_qr) {
      entry.receipt = { at: movement.createdAt, by: person(movement.performer) };
    }
  }
  for (const link of sourceLinks) {
    const entry = context.get(Number(link.child_qr_code_id));
    if (entry && !entry.sourceQrCode) entry.sourceQrCode = link.parent_qr_code?.qr_code || null;
  }
  return context;
};

const normalizePtiFormulaUniqueError = (error) => {
  const constraint = error?.constraint || error?.original?.constraint || error?.parent?.constraint;
  const fields = Object.keys(error?.fields || {});
  if (error?.name === 'SequelizeUniqueConstraintError'
    && (constraint === 'uq_pti_products_formula_id' || fields.includes('formula_id'))) {
    return Object.assign(new Error('Esta fórmula ya tiene un PTI enlazado. Cada fórmula solo puede tener un PTI.'), { statusCode: 409 });
  }
  return error;
};

const assertFormulaAllowedOnExtruder = async (formula, machineId, models, transaction = null, { existingQueueId = null } = {}) => {
  const formulaKind = getClientFormulaKind(formula);
  if (formulaKind) {
    const machine = await models.Extruder.findByPk(machineId, { transaction });
    const isEligible = isClientFormulaAllowedOnMachine(formula, machine);
    if (!isEligible && existingQueueId) {
      const grandfatheredQueue = await models.ExtruderQueue.findOne({
        where: {
          id: Number(existingQueueId),
          extruder_id: Number(machineId),
          formula_id: Number(formula.id),
          status: ['ACTIVA', 'EN_ESPERA', 'PAUSADA'],
        },
        attributes: ['id'],
        transaction,
      });
      if (grandfatheredQueue) return;
    }
    if (!isEligible) {
      const target = formulaKind === 'EXTRUDER_1'
        ? 'la Extrusora 1'
        : formulaKind === 'FIXED'
          ? 'una extrusora activa enlazada a esta fórmula'
          : 'una extrusora activa que pertenezca al grupo dinámico';
      throw Object.assign(new Error(`La fórmula '${formula.name}' solo puede usarse en ${target}.`), { statusCode: 400 });
    }
    return;
  }
  const { ExtruderFormula } = models;
  const matrixCount = await ExtruderFormula.count({ where: { extruder_id: machineId }, transaction });
  if (matrixCount > 0) {
    const allowed = await ExtruderFormula.findOne({ where: { extruder_id: machineId, formula_id: formula.id, is_allowed: true }, transaction });
    if (!allowed) throw Object.assign(new Error(`Matriz de Compatibilidad: la fórmula '${formula.name}' no está autorizada para la Extrusora ${machineId}.`), { statusCode: 400 });
    return;
  }
  if ((formula.restricted_extruders || []).includes(Number(machineId)) || ((formula.allowed_extruders || []).length > 0 && !formula.allowed_extruders.includes(Number(machineId)))) {
    throw Object.assign(new Error(`La fórmula '${formula.name}' no está autorizada para la Extrusora ${machineId}.`), { statusCode: 400 });
  }
};


class ExtrusionMixtureService {
  validatePausedQueueScan(targetQueue, scannedQr) {
    if (targetQueue?.status !== 'PAUSADA') return true;
    const expected = String(targetQueue.consumption_order_qr_id || '').trim().toUpperCase();
    const scanned = String(scannedQr || '').trim().toUpperCase();
    if (!expected || scanned !== expected) {
      throw Object.assign(new Error('Para reanudar una mezcla pausada debes escanear el QR original del contenedor.'), { statusCode: 400 });
    }
    return true;
  }

  async reconcilePurgeMaterialStock({ loteId, quantityDelta, userId, transaction, reason }) {
    const delta = Number(quantityDelta);
    if (!Number.isFinite(delta) || Math.abs(delta) < 0.0005) return;
    const { Inventory, InventoryMovement, Lote: Lot } = require('../../../database/models');
    const lote = await Lot.findByPk(loteId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!lote || !lote.is_active || lote.is_frozen) {
      throw Object.assign(new Error('El lote de purga ya no está disponible para ajustar existencias.'), { statusCode: 409 });
    }
    const inventory = await Inventory.findOne({ where: { material_id: lote.material_id }, transaction, lock: transaction.LOCK.UPDATE });
    if (!inventory) throw Object.assign(new Error('No existe inventario de Almacén para el material de purga.'), { statusCode: 409 });
    const lotBalance = Number(lote.available_amount || 0);
    const inventoryBalance = Number(inventory.amount || 0);
    if (delta > 0 && (lotBalance + 0.0005 < delta || inventoryBalance + 0.0005 < delta)) {
      throw Object.assign(new Error(`Existencia insuficiente para purga. Lote: ${lotBalance.toFixed(3)} kg; Almacén: ${inventoryBalance.toFixed(3)} kg; requerido: ${delta.toFixed(3)} kg.`), { statusCode: 409 });
    }
    if (delta < 0 && (lotBalance - delta > Number(lote.initial_amount) + 0.0005)) {
      throw Object.assign(new Error('El ajuste de pesaje devolvería al lote más material del que tenía registrado inicialmente.'), { statusCode: 409 });
    }
    if (!userId) throw Object.assign(new Error('Se requiere un usuario autenticado para registrar el movimiento de material de purga.'), { statusCode: 401 });
    const signed = Number((-delta).toFixed(3));
    lote.available_amount = Number((lotBalance - delta).toFixed(3));
    inventory.amount = Number((inventoryBalance - delta).toFixed(3));
    await lote.save({ transaction });
    await inventory.save({ transaction });
    await InventoryMovement.create({
      inventory_id: inventory.id,
      type: delta > 0 ? 'CONSUMPTION' : 'DEVOLUCION',
      quantity_change: signed,
      performed_by: userId,
      notes: `${reason || 'Purga de extrusión'}; lote ${lote.folio}; ${Math.abs(delta).toFixed(3)} kg ${delta > 0 ? 'consumidos' : 'devueltos'}.`,
      unit_cost: lote.unit_cost == null ? null : Number(lote.unit_cost),
      total_cost: lote.unit_cost == null ? null : Number((Math.abs(delta) * Number(lote.unit_cost)).toFixed(4)),
    }, { transaction });
  }

  async validateMixContainerQrCode(scannedQrCode) {
    const code = normalizeMixContainerQrCode(scannedQrCode);
    const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, attributes: ['id'] });
    if (!extrusionArea) throw domainError('No existe un área activa de Extrusión para validar el QR.', 409, 'EXTRUSION_AREA_MISSING');

    const matches = await QrCode.findAll({
      where: mixContainerQrLookupWhere([code]),
      attributes: ['id', 'qr_code', 'status', 'is_active', 'assigned_area_id'],
      limit: 2,
    });
    if (!matches.length) throw domainError(`El código ${code} no existe en los lotes de QR. Genera y usa un QR del sistema asignado a Extrusión.`, 404, 'MIX_CONTAINER_QR_NOT_FOUND');
    if (matches.length > 1) throw domainError(`El código ${code} coincide con más de un QR por diferencias de mayúsculas/minúsculas. Solicita corregir el lote.`, 409, 'MIX_CONTAINER_QR_AMBIGUOUS');

    const qr = matches[0];
    const virginStatuses = new Set(['GENERATED', 'AVAILABLE', 'UNASSIGNED', 'ASSIGNED']);
    if (!qr.is_active) throw domainError(`El QR ${qr.qr_code} está desactivado y no se puede asignar.`, 409, 'MIX_CONTAINER_QR_INACTIVE');
    if (!virginStatuses.has(String(qr.status || '').toUpperCase())) {
      throw domainError(`El QR ${qr.qr_code} ya está en estado ${qr.status || 'desconocido'} y no está disponible.`, 409, 'MIX_CONTAINER_QR_NOT_VIRGIN');
    }
    if (qr.assigned_area_id && Number(qr.assigned_area_id) !== Number(extrusionArea.id)) {
      throw domainError(`El QR ${qr.qr_code} está asignado a otra área y no puede usarse en Extrusión.`, 409, 'MIX_CONTAINER_QR_WRONG_AREA');
    }
    const priorTrace = await TraceableItem.findOne({ where: { qr_code_id: qr.id }, attributes: ['id'] });
    if (priorTrace) throw domainError(`El QR ${qr.qr_code} ya tiene trazabilidad y no se puede reutilizar.`, 409, 'MIX_CONTAINER_QR_ALREADY_TRACED');
    return { qr_code: qr.qr_code, status: qr.status, is_active: qr.is_active, available: true };
  }

  async mixFormula(payload, userId) {
    return sequelize.transaction(async (transaction) => {
      const { formula_id, output_color, preparation_id, container_qr_codes = [], container_count = 1, extruder_id, silo_id, silo_inputs = [], inputs, area_id, notes, shift_session_id, mix_approval } = payload;
      const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, transaction });
      if (!extrusionArea) throw Object.assign(new Error('No existe un área activa con código EXTRUSION para preparar la mezcla.'), { statusCode: 409 });
      const effectiveAreaId = Number(extrusionArea.id);

      // 1. Validar Fórmula (soporta tanto Formula oficial como ProcessFormula)
      const { Formula, FormulaIngredient } = require('../../../database/models');
      let formula = await Formula.findByPk(formula_id, {
        include: [{
          model: FormulaIngredient,
          as: 'ingredients',
          include: [{ model: Material, as: 'material' }, { model: require('../../../database/models').Tag, as: 'equivalenceTag' }],
        }],
        transaction
      });
      const isOfficialExtrusionFormula = Boolean(formula);
      if (!formula) {
        formula = await ProcessFormula.findByPk(formula_id, { transaction });
      }
      if (!formula || (formula.is_active !== undefined && !formula.is_active)) {
        throw new Error('Fórmula no válida o inactiva.');
      }
      const formulaOutputColor = validateRequestedOutputColor(formula, output_color);
      let formulaOutputPti = null;
      if (isOfficialExtrusionFormula) {
        const { PtiProduct } = require('../../../database/models');
        const colorProducts = await PtiProduct.findAll({
          where: { formula_id: formula.id, is_active: true },
          attributes: ['id', 'color'],
          transaction,
        });
        formulaOutputPti = colorProducts.find((product) => normalizeColor(product.color) === normalizeColor(formulaOutputColor)) || null;
        if (!formulaOutputPti) {
          throw Object.assign(new Error(`No hay un PTI activo enlazado al color ${formulaOutputColor} para esta fórmula.`), { statusCode: 409 });
        }
      }

      const eligibleMaterialIdsByIngredient = new Map();
      if (isOfficialExtrusionFormula) {
        for (const ingredient of formula.ingredients || []) {
          // PP a granel conserva su control de silo por fórmula, pero los
          // costales de almacén se consolidan por nombre igual que el resto
          // de materiales para exigir primero su ODC y consumirlos desde WIP.
          const materialIds = new Set(await getActiveEquivalentMaterialIdsByName(ingredient.material, transaction));
          materialIds.add(Number(ingredient.material_id));
          if (ingredient.equivalence_tag_id) {
            if (!ingredient.equivalenceTag || !ingredient.equivalenceTag.is_active) {
              throw Object.assign(new Error(`La etiqueta de equivalencia del ingrediente ${ingredient.material?.name || ingredient.material_id} está inactiva o ya no existe. Actualiza la fórmula antes de preparar mezclas.`), { statusCode: 409 });
            }
            if (!isFormulaEquivalenceTag(ingredient.equivalenceTag)) {
              throw Object.assign(new Error(`La etiqueta ${ingredient.equivalenceTag.name} no está designada para equivalencias de fórmula. Usa una etiqueta dedicada con prefijo EQ-.`), { statusCode: 409 });
            }
            if (isPpFormulaIngredient(ingredient)) {
              throw Object.assign(new Error(`El Polipropileno ${ingredient.material?.name || ''} no admite equivalencias por etiqueta; su compatibilidad se controla con las etiquetas de los silos.`), { statusCode: 409 });
            }
            const activeTaggedMaterialIds = await getActiveMaterialIdsForTag(ingredient.equivalence_tag_id, transaction);
            activeTaggedMaterialIds.forEach((materialId) => materialIds.add(materialId));
            if (!materialIds.has(Number(ingredient.material_id))) {
              throw Object.assign(new Error(`El material base ${ingredient.material?.internal_code || ingredient.material_id} no tiene la etiqueta de equivalencia ${ingredient.equivalenceTag?.name || ingredient.equivalence_tag_id}.`), { statusCode: 409 });
            }
          }
          eligibleMaterialIdsByIngredient.set(Number(ingredient.id), materialIds);
        }
        const ingredientOwners = new Map();
        for (const [ingredientId, materialIds] of eligibleMaterialIdsByIngredient) {
          for (const candidateId of materialIds) {
            const previousOwner = ingredientOwners.get(candidateId);
            if (previousOwner && previousOwner !== ingredientId) {
              throw Object.assign(new Error(`Configuración ambigua: el material ID ${candidateId} puede cubrir más de un ingrediente de esta fórmula. Separa las etiquetas de equivalencia.`), { statusCode: 409 });
            }
            ingredientOwners.set(candidateId, ingredientId);
          }
        }
      }

      // No se prepara mezcla si la fórmula todavía no tiene PTI de salida.
      const { PtiProduct } = require('../../../database/models');
      const linkedPti = isOfficialExtrusionFormula && await PtiProduct.findOne({
        where: {
          is_active: true,
          formula_id: formula.id,
        },
        transaction,
      });
      if (!linkedPti) {
        const error = new Error('No se puede preparar la mezcla: registra y enlaza primero un PTI activo a esta fórmula.');
        error.statusCode = 400;
        throw error;
      }

      // 2. Validar restricciones de Extrusora si se especificó
      let machineId = extruder_id ? Number(extruder_id) : null;
      let extruder = null;
      let isSiloMode = false;

      const formulaKind = getClientFormulaKind(formula);
      if (formulaKind && !machineId) {
        const { Extruder, ExtruderQueue } = require('../../../database/models');
        const eligibleMachines = formulaKind === 'EXTRUDER_1'
          ? await Extruder.findAll({ where: { machine_number: 1, is_active: true, status: 'ACTIVE' }, transaction })
          : formulaKind === 'FIXED'
            ? await Extruder.findAll({ where: { id: (formula.allowed_extruders || []).map(Number), is_active: true, status: 'ACTIVE' }, transaction })
            : await Extruder.findAll({ where: { is_active: true, status: 'ACTIVE', is_dynamic_member: true }, transaction });
        if (!eligibleMachines.length) {
          throw Object.assign(new Error(formulaKind === 'EXTRUDER_1'
            ? 'La Extrusora 1 no está registrada y activa.'
            : 'No hay extrusoras activas en el grupo dinámico para asignar esta fórmula.'), { statusCode: 400 });
        }
        const queues = await ExtruderQueue.findAll({
          where: { extruder_id: eligibleMachines.map((machine) => machine.id), status: ['ACTIVA', 'EN_ESPERA', 'PAUSADA'] },
          attributes: ['extruder_id'],
          transaction,
        });
        const selectedMachine = selectLeastLoadedMachine(eligibleMachines, queues);
        machineId = selectedMachine ? Number(selectedMachine.id) : null;
      }

      if (machineId) {
        const { Extruder, ExtruderFormula } = require('../../../database/models');
        extruder = await Extruder.findByPk(machineId, {
          transaction
        });

        if (!extruder || !extruder.is_active || extruder.status !== 'ACTIVE') {
          const error = new Error('Máquina no válida.');
          error.statusCode = 400;
          throw error;
        }

        // Matriz de compatibilidad relacional
        if (getClientFormulaKind(formula)) {
          await assertFormulaAllowedOnExtruder(formula, machineId, require('../../../database/models'), transaction);
        } else {
        const matrixCount = await ExtruderFormula.count({ where: { extruder_id: machineId }, transaction });
        if (matrixCount > 0) {
          const isAllowedInMatrix = await ExtruderFormula.findOne({
            where: { extruder_id: machineId, formula_id: formula.id, is_allowed: true },
            transaction
          });
          if (!isAllowedInMatrix) {
            const error = new Error(`Matriz de Compatibilidad: La fórmula '${formula.name}' no está autorizada para la Extrusora ${machineId}. Intento bloqueado.`);
            error.statusCode = 400;
            throw error;
          }
        } else {
          // Fallback a allowed_extruders si aún no se pobló la matriz para esta máquina
          if (formula.restricted_extruders && formula.restricted_extruders.includes(machineId)) {
            const error = new Error(`Restricción de Máquina: La Extrusora ${machineId} tiene estrictamente prohibido procesar la fórmula '${formula.name}'. Intento bloqueado.`);
            error.statusCode = 400;
            throw error;
          }
          if (formula.allowed_extruders && formula.allowed_extruders.length > 0 && !formula.allowed_extruders.includes(machineId)) {
            const error = new Error(`Restricción de Máquina: La Extrusora ${machineId} no está autorizada para la fórmula '${formula.name}'. Máquinas permitidas: [${formula.allowed_extruders.join(', ')}]. Intento bloqueado.`);
            error.statusCode = 400;
            throw error;
          }
        }
        }
      }

      // El silo abastece al mezclador. Su selección es independiente de la
      // extrusora que recibirá después los contenedores preparados.
      // Material is imported at module scope and is also used above while
      // loading formula ingredients. Redeclaring it here would shadow that
      // binding for the whole transaction callback and trigger a TDZ error.
      const { Silo, Inventory, InventoryMovement, SiloReceiptLot } = require('../../../database/models');
      const ppIngredients = (formula.ingredients || []).filter(ing => {
        const matName = (ing.material?.name || ing.material_name || '').trim().toUpperCase();
        const matCode = (ing.material?.internal_code || ing.material_code || '').trim().toUpperCase();
        return matName.startsWith('POLIPROPILENO') || matName === 'PP' || matName.startsWith('PP ') || matCode.startsWith('MP-PP');
      });
      // El usuario no selecciona silo por tipo de PP: ambos silos alimentan la mezcla.
      const siloAssignments = [];
      const siloMaterialIds = new Set(ppIngredients.flatMap((item) => [
        ...(eligibleMaterialIdsByIngredient.get(Number(item.id)) || []),
        Number(item.material_id),
      ]));
      isSiloMode = ppIngredients.length > 0;
      if ((silo_id || siloAssignments.length) && ppIngredients.length === 0) {
        throw Object.assign(new Error('No se puede seleccionar un silo para una fórmula que no contiene polipropileno.'), { statusCode: 400 });
      }

      // 3. Generar Nomenclatura de Contenedor(es) - Asignados automáticamente por el sistema
      const count = container_count == null || container_count === '' ? 1 : Number(container_count);
      if (!Number.isInteger(count) || count < 1 || count > 10) {
        throw Object.assign(new Error('La cantidad de contenedores debe ser un entero entre 1 y 10.'), { statusCode: 400 });
      }
      const requestedContainerCodes = Array.isArray(container_qr_codes) ? container_qr_codes : [];
      const containerCodes = requestedContainerCodes.map(normalizeMixContainerQrCode);
      if (containerCodes.length !== count || containerCodes.some((code) => !code)) {
        throw domainError(`Escanea ${count} QR virgen${count === 1 ? '' : 'es'} de contenedor antes de registrar la mezcla.`, 400, 'MIX_CONTAINER_QR_COUNT_MISMATCH');
      }
      if (new Set(containerCodes).size !== containerCodes.length) {
        throw domainError('Cada contenedor debe usar un QR distinto.', 400, 'MIX_CONTAINER_QR_DUPLICATE');
      }
      const virginContainerQrs = await QrCode.findAll({
        where: mixContainerQrLookupWhere(containerCodes),
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const matchesByNormalizedCode = new Map();
      for (const qr of virginContainerQrs) {
        const normalizedCode = String(qr.qr_code).trim().toUpperCase();
        matchesByNormalizedCode.set(normalizedCode, (matchesByNormalizedCode.get(normalizedCode) || 0) + 1);
      }
      for (const [code, matchCount] of matchesByNormalizedCode) {
        if (matchCount > 1) throw domainError(`El código ${code} coincide con varios QR por diferencias de mayúsculas/minúsculas. Solicita corregir el lote.`, 409, 'MIX_CONTAINER_QR_AMBIGUOUS');
      }
      const virginQrByCode = new Map(virginContainerQrs.map((qr) => [String(qr.qr_code).trim().toUpperCase(), qr]));
      const virginStatuses = new Set(['GENERATED', 'AVAILABLE', 'UNASSIGNED', 'ASSIGNED']);
      for (const code of containerCodes) {
        const qr = virginQrByCode.get(code);
        if (!qr) throw domainError(`El código ${code} no existe en los lotes de QR. Verifica que escaneaste la etiqueta de contenedor correcta.`, 404, 'MIX_CONTAINER_QR_NOT_FOUND');
        if (!qr.is_active) throw domainError(`El QR ${code} está desactivado y no se puede asignar.`, 409, 'MIX_CONTAINER_QR_INACTIVE');
        if (!virginStatuses.has(String(qr.status || '').toUpperCase())) {
          throw domainError(`El QR ${code} ya está en estado ${qr.status || 'desconocido'} y no está disponible. Solo cambia de estado al confirmar una mezcla; utiliza otro QR virgen.`, 409, 'MIX_CONTAINER_QR_NOT_VIRGIN');
        }
        if (qr.assigned_area_id && Number(qr.assigned_area_id) !== effectiveAreaId) {
          throw domainError(`El QR ${code} está asignado a otra área y no puede usarse en Extrusión.`, 409, 'MIX_CONTAINER_QR_WRONG_AREA');
        }
        const priorTrace = await TraceableItem.findOne({ where: { qr_code_id: qr.id }, transaction, attributes: ['id'] });
        if (priorTrace) throw domainError(`El QR ${code} ya tiene trazabilidad y no puede reutilizarse.`, 409, 'MIX_CONTAINER_QR_ALREADY_TRACED');
      }
      const destQr = virginQrByCode.get(containerCodes[0]);

      // 4. Generar Folio y Preparación
      let totalQuantity = 0;
      let preparation;

      if (preparation_id) {
        preparation = await ProcessPreparation.findByPk(preparation_id, { transaction, lock: transaction.LOCK.UPDATE });
        if (!preparation) throw new Error('Ticket de preparación no encontrado');
        if (preparation.status === 'PREPARADA') throw Object.assign(new Error(`La preparación ${preparation.folio} ya fue registrada; evita crear otra mezcla con el mismo avance.`), { statusCode: 409 });
        if (preparation.status === 'BORRADOR_PAUSADO' && preparation.metadata?.kind !== 'EXTRUSION_MIX_DRAFT') throw Object.assign(new Error('El borrador de mezcla no tiene un estado válido para reanudarse.'), { statusCode: 409 });
        
        preparation.destination_qr_code_id = destQr.id;
        preparation.status = 'PREPARADA';
        preparation.prepared_by = userId;
        preparation.prepared_at = new Date();
        preparation.shift_session_id = Number(shift_session_id) || preparation.shift_session_id || null;
        if (notes) preparation.notes = notes;
        preparation.is_silo_kit = false;
        if (mix_approval) {
          preparation.metadata = {
            ...(preparation.metadata || {}),
            temporary_admin_approval: {
              approver_user_id: mix_approval.approver_user_id,
              approver_username: mix_approval.approver_username,
              approver_role_code: mix_approval.approver_role_code,
              approved_at: mix_approval.approved_at,
              approval_id: mix_approval.approval_id,
              actor_user_id: Number(userId),
              operation: 'EXTRUSION_MIX_PREPARATION',
              temporary: true,
            },
          };
        }
        await preparation.save({ transaction });
      } else {
        const folio = `MIX-EXT-${Date.now()}`;
        preparation = await ProcessPreparation.create({
          folio,
          shift_session_id: Number(shift_session_id) || null,
          formula_id,
          from_area_id: effectiveAreaId,
          to_area_id: effectiveAreaId,
          destination_qr_code_id: destQr.id,
          total_quantity: 0,
          unit: 'KG',
          status: 'PREPARADA',
          is_silo_kit: false,
          notes: isSiloMode ? `${notes || ''} [PP primero desde WIP; el faltante se abastece desde silos]`.trim() : notes,
          prepared_by: userId,
          prepared_at: new Date(),
          metadata: mix_approval ? {
            temporary_admin_approval: {
              approver_user_id: mix_approval.approver_user_id,
              approver_username: mix_approval.approver_username,
              approver_role_code: mix_approval.approver_role_code,
              approved_at: mix_approval.approved_at,
              approval_id: mix_approval.approval_id,
              actor_user_id: Number(userId),
              operation: 'EXTRUSION_MIX_PREPARATION',
              temporary: true,
            },
          } : undefined,
        }, { transaction });
      }

      // A paused preparation may already contain physically dosed WIP inputs.
      // Include those balances in this run and only debit any additional delta
      // submitted by the client, so resuming cannot consume the same QR twice.
      const previouslyConsumedInputs = preparation_id
        ? await ProcessPreparationInput.findAll({ where: { preparation_id: preparation.id }, transaction, lock: transaction.LOCK.UPDATE })
        : [];
      const consumedBySourceQr = new Map();
      for (const previousInput of previouslyConsumedInputs) {
        const sourceQrId = Number(previousInput.source_qr_code_id || 0);
        if (!sourceQrId) continue;
        consumedBySourceQr.set(sourceQrId, Number(((consumedBySourceQr.get(sourceQrId) || 0) + Number(previousInput.quantity || 0)).toFixed(3)));
        totalQuantity += Number(previousInput.quantity || 0);
      }

      const siloPpConsumedByIngredient = new Map();
      // 5. Consumir primero el PP trazable en WIP. Solo el faltante se toma
      // de las capas FIFO de los silos.
      if (isSiloMode) {
        const batchSize = Number(formula.batch_size_kg) || 500.00;
        const requirements = ppIngredients.map((ingredient) => {
          const qty = Number(ingredient.quantity);
          const perBatch = Number.isFinite(qty) && qty > 0
            ? qty
            : (batchSize * (Number(ingredient.percentage) || 95)) / 100;
          return { ingredient, requiredKg: Number(perBatch.toFixed(3)) };
        });
        const requestedPpWipByMaterial = new Map();
        for (const input of inputs || []) {
          // Determinar el material por la relación QR -> WIP en servidor.
          // El cliente puede enviar material_id como ayuda, pero no es fuente de verdad.
          const sourceQr = await QrCode.findOne({ where: { qr_code: input.qr_code }, attributes: ['id'], transaction });
          const wipItem = sourceQr && await WipInventory.findOne({
            where: { qr_code_id: sourceQr.id, area_id: effectiveAreaId },
            attributes: ['material_id'],
            transaction,
          });
          const materialId = Number(wipItem?.material_id);
          if (!siloMaterialIds.has(materialId)) continue;
          const quantity = Number(input.quantity);
          if (!Number.isFinite(quantity) || quantity <= 0) {
            throw Object.assign(new Error('La cantidad de PP tomada del WIP debe ser mayor que cero.'), { statusCode: 400 });
          }
          requestedPpWipByMaterial.set(materialId, Number(((requestedPpWipByMaterial.get(materialId) || 0) + quantity).toFixed(3)));
        }

        const priorPpWipByMaterial = new Map();
        const priorPpSiloByIngredient = new Map();
        for (const previousInput of previouslyConsumedInputs) {
          if (previousInput.source_silo_id && previousInput.formula_item_id) {
            const ingredientId = Number(previousInput.formula_item_id);
            priorPpSiloByIngredient.set(ingredientId, Number(((priorPpSiloByIngredient.get(ingredientId) || 0) + Number(previousInput.quantity || 0)).toFixed(3)));
          }
          if (!previousInput.source_qr_code_id) continue;
          const materialId = Number(previousInput.material_id);
          if (!siloMaterialIds.has(materialId)) continue;
          priorPpWipByMaterial.set(materialId, Number(((priorPpWipByMaterial.get(materialId) || 0) + Number(previousInput.quantity || 0)).toFixed(3)));
        }

        const requirementsWithSiloRemainder = [];
        let totalSiloPpKg = 0;
        for (const { ingredient, requiredKg } of requirements) {
          const materialId = Number(ingredient.material_id);
          const eligibleMaterialIds = [...(eligibleMaterialIdsByIngredient.get(Number(ingredient.id)) || new Set([materialId]))];
          const requestedWipKg = Number(eligibleMaterialIds.reduce((sum, candidateId) => sum + Number(requestedPpWipByMaterial.get(Number(candidateId)) || 0), 0).toFixed(3));
          const previouslyConsumedSiloKg = Number(priorPpSiloByIngredient.get(Number(ingredient.id)) || 0);
          if (previouslyConsumedSiloKg > requiredKg + 0.05) {
            throw Object.assign(new Error(`La preparación ya consumió ${previouslyConsumedSiloKg.toFixed(2)} kg de PP desde silo, por encima de los ${requiredKg.toFixed(2)} kg de receta.`), { statusCode: 409 });
          }
          const remainingPpDemandKg = Number(Math.max(0, requiredKg - previouslyConsumedSiloKg).toFixed(3));
          if (requestedWipKg > remainingPpDemandKg + 0.05) {
            throw Object.assign(new Error(`El PP de WIP para ${ingredient.material?.name || 'la fórmula'} excede los ${requiredKg.toFixed(2)} kg requeridos.`), { statusCode: 409 });
          }

          const fifoWipRows = await WipInventory.findAll({
            where: { material_id: { [Op.in]: eligibleMaterialIds }, area_id: effectiveAreaId, amount: { [Op.gt]: 0 } },
            include: [{
              model: QrCode,
              as: 'qr_code',
              required: true,
              where: { is_active: true, status: { [Op.ne]: 'CONSUMED' }, qr_code: { [Op.like]: '%-SN%' } },
              attributes: ['id', 'qr_code'],
            }],
            order: [['created_at', 'ASC'], ['id', 'ASC']],
            transaction,
            lock: { level: transaction.LOCK.UPDATE, of: WipInventory },
          });
          const reservations = fifoWipRows.length
            ? await getPausedDraftReservations({ qrIds: fifoWipRows.map((row) => Number(row.qr_code_id)), excludePreparationId: preparation_id, areaId: effectiveAreaId, transaction })
            : [];
          const reservedByQr = new Map();
          for (const reservation of reservations) {
            const qrId = Number(reservation.source_qr_code_id);
            reservedByQr.set(qrId, Number(((reservedByQr.get(qrId) || 0) + Number(reservation.quantity || 0)).toFixed(3)));
          }
          const scannableQrWipKg = Number(fifoWipRows.reduce((sum, row) => sum + Number(row.amount || 0), 0).toFixed(3));
          const freeQrWipKg = Number(fifoWipRows.reduce((sum, row) => (
            sum + Math.max(0, Number(row.amount || 0) - Number(reservedByQr.get(Number(row.qr_code_id)) || 0))
          ), 0).toFixed(3));
          const previouslyConsumedKg = Number(eligibleMaterialIds.reduce((sum, candidateId) => sum + Number(priorPpWipByMaterial.get(Number(candidateId)) || 0), 0).toFixed(3));
          const availableWipForThisMix = Number((freeQrWipKg + previouslyConsumedKg).toFixed(3));
          const requiredWipKg = Math.min(remainingPpDemandKg, availableWipForThisMix);
          if (Math.abs(requestedWipKg - requiredWipKg) > 0.05) {
            throw Object.assign(new Error(`Prioridad de PP: registra primero ${requiredWipKg.toFixed(2)} kg disponibles en WIP para ${ingredient.material?.name || 'PP'}; se capturaron ${requestedWipKg.toFixed(2)} kg. El resto se abastece desde silo.`), { statusCode: 409 });
          }

          const physicalWipKg = Number(await WipInventory.sum('amount', {
            where: { material_id: { [Op.in]: eligibleMaterialIds }, area_id: effectiveAreaId },
            transaction,
          }) || 0);
          if (physicalWipKg > scannableQrWipKg + previouslyConsumedKg + 0.05) {
            throw Object.assign(new Error(`Hay ${Number((physicalWipKg - scannableQrWipKg - previouslyConsumedKg).toFixed(2))} kg de ${ingredient.material?.name || 'PP'} en WIP sin QR hijo activo. Corrige la trazabilidad antes de preparar la mezcla.`), { statusCode: 409 });
          }

          const floorLots = await Lote.findAll({
            where: { material_id: { [Op.in]: eligibleMaterialIds }, is_active: true, available_amount: { [Op.gt]: 0 } },
            attributes: ['available_amount', 'presentation_quantity', 'presentation_unit'],
            order: [['created_at', 'ASC'], ['id', 'ASC']],
            raw: true,
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          const completeFloorPackageKg = getWholePackageAvailable(floorLots);
          const missingWipKg = Number(Math.max(0, remainingPpDemandKg - requestedWipKg).toFixed(3));
          if (missingWipKg > 0.05 && previouslyConsumedSiloKg <= 0.05 && completeFloorPackageKg > 0.05) {
            throw Object.assign(new Error(`Hay ${completeFloorPackageKg.toFixed(2)} kg de PP en empaques completos en Almacén. Solicita primero su traslado a WIP mediante una ODC; el silo solo cubrirá lo que falte después.`), { statusCode: 409 });
          }
          const siloRequiredKg = missingWipKg;
          totalSiloPpKg = Number((totalSiloPpKg + siloRequiredKg).toFixed(3));
          siloPpConsumedByIngredient.set(Number(ingredient.id), siloRequiredKg);
          requirementsWithSiloRemainder.push({ ingredient, requiredKg: siloRequiredKg });
        }

        const activeSilos = totalSiloPpKg > EPSILON_KG ? await Silo.findAll({
          where: { is_active: true, is_extrusion_feed: true },
          order: [['code', 'ASC'], ['id', 'ASC']],
          transaction,
          lock: transaction.LOCK.UPDATE,
        }) : [];
        if (totalSiloPpKg > EPSILON_KG && activeSilos.length !== 2) {
          throw Object.assign(new Error(`Se requieren exactamente 2 silos activos para repartir los ${totalSiloPpKg.toFixed(2)} kg de PP faltantes. Silos activos: ${activeSilos.length}.`), { statusCode: 409 });
        }
        const siloPlan = totalSiloPpKg > EPSILON_KG ? allocateBalancedSiloConsumption(totalSiloPpKg, activeSilos) : [];
        const remainingBySilo = siloPlan.map((entry) => entry.quantityKg);
        const warehouseInventoryByMaterial = new Map();
        const fifoLotsBySilo = new Map();
        for (const silo of activeSilos) {
          const fifoLots = await SiloReceiptLot.findAll({
            where: { silo_id: silo.id, remaining_quantity_kg: { [Op.gt]: 0 } },
            order: [['received_at', 'ASC'], ['invoice_date', 'ASC'], ['id', 'ASC']],
            transaction,
            lock: { level: transaction.LOCK.UPDATE, of: SiloReceiptLot },
          });
          const fifoBalance = fifoLots.reduce((sum, lot) => sum + Number(lot.remaining_quantity_kg || 0), 0);
          const siloBalance = Number(silo.current_stock_kg || 0);
          if (Math.abs(fifoBalance - siloBalance) > 0.001) {
            throw Object.assign(new Error(`El saldo FIFO de ${silo.code} (${fifoBalance.toFixed(3)} kg) no concilia con el saldo operativo (${siloBalance.toFixed(3)} kg). Se bloqueó la mezcla para proteger facturas y costos.`), { statusCode: 409 });
          }
          fifoLotsBySilo.set(Number(silo.id), fifoLots);
        }

        for (const { ingredient, requiredKg } of requirementsWithSiloRemainder) {
          let remaining = requiredKg;
          for (let i = 0; i < activeSilos.length && remaining > 0.0005; i += 1) {
            const targetSilo = activeSilos[i];
            const deductedKg = Number(Math.min(remaining, remainingBySilo[i]).toFixed(3));
            if (deductedKg <= 0) continue;
            const fifoPlan = planFifoConsumption(deductedKg, fifoLotsBySilo.get(Number(targetSilo.id)) || []);
            for (const allocation of fifoPlan) {
              const { lot, quantityKg, balanceBeforeKg, balanceAfterKg } = allocation;
              const consumedMaterialId = Number(lot.material_id);
              let warehouseInventory = lot.inventory_id ? null : warehouseInventoryByMaterial.get(consumedMaterialId);
              if (!warehouseInventory && lot.inventory_id) {
                warehouseInventory = await Inventory.findByPk(lot.inventory_id, { transaction, lock: transaction.LOCK.UPDATE });
              }
              if (!warehouseInventory) {
                [warehouseInventory] = await Inventory.findOrCreate({
                  where: { material_id: consumedMaterialId },
                  defaults: { material_id: consumedMaterialId, amount: 0 },
                  transaction,
                });
              }
              warehouseInventoryByMaterial.set(consumedMaterialId, warehouseInventory);

              lot.remaining_quantity_kg = balanceAfterKg;
              await lot.save({ transaction });
              targetSilo.current_stock_kg = Math.max(0, Number((Number(targetSilo.current_stock_kg) - quantityKg).toFixed(3)));
              await targetSilo.save({ transaction });

              const siloUnitCost = Number(lot.unit_cost_mxn || 0);
              const extendedCost = Number((quantityKg * siloUnitCost).toFixed(6));
              const preparationInput = await ProcessPreparationInput.create({
                preparation_id: preparation.id,
                formula_item_id: ingredient.id,
                source_traceable_item_id: null,
                source_qr_code_id: null,
                material_id: consumedMaterialId,
                quantity: quantityKg,
                unit: 'KG',
                balance_before: balanceBeforeKg,
                balance_after: balanceAfterKg,
                source_silo_id: targetSilo.id,
                source_silo_receipt_lot_id: lot.id,
                source_lot_number: lot.invoice_folio,
                unit_cost_snapshot: siloUnitCost,
                extended_cost_snapshot: extendedCost,
                notes: `Consumo FIFO de PP desde ${targetSilo.code}; factura ${lot.invoice_folio}; recibido ${new Date(lot.received_at).toISOString()}; ingrediente de receta: ${ingredient.material?.name || 'PP'}.`
              }, { transaction });
              await InventoryMovement.create({
                inventory_id: warehouseInventory.id,
                type: 'CONSUMPTION',
                quantity_change: -quantityKg,
                performed_by: userId || 1,
                notes: `Consumo FIFO de PP; factura ${lot.invoice_folio}; silo ${targetSilo.code}; preparación ${preparation.folio}; fórmula ${formula.code || formula.name}.`,
                unit_cost: siloUnitCost,
                total_cost: extendedCost,
                area_id: effectiveAreaId,
                cost_treatment: 'WIP_TRANSFER',
                silo_id: targetSilo.id,
                source_silo_receipt_lot_id: lot.id,
                process_preparation_id: preparation.id,
                process_preparation_input_id: preparationInput.id,
              }, { transaction });
              totalQuantity += quantityKg;
            }
            remaining = Number((remaining - deductedKg).toFixed(3));
            remainingBySilo[i] = Number((remainingBySilo[i] - deductedKg).toFixed(3));
          }
          if (remaining > EPSILON_KG) throw Object.assign(new Error('No fue posible distribuir todo el consumo de PP entre ambos silos.'), { statusCode: 409 });
        }

        // Keep the silo's displayed valuation aligned with the invoice layers
        // that remain after this atomic FIFO draw.
        for (const silo of activeSilos) {
          const remainingLots = fifoLotsBySilo.get(Number(silo.id)) || [];
          const remainingKg = remainingLots.reduce((sum, lot) => sum + Number(lot.remaining_quantity_kg || 0), 0);
          const remainingValue = remainingLots.reduce((sum, lot) => (
            sum + Number(lot.remaining_quantity_kg || 0) * Number(lot.unit_cost_mxn || 0)
          ), 0);
          silo.current_stock_kg = Number(remainingKg.toFixed(3));
          silo.unit_cost = remainingKg > EPSILON_KG ? Number((remainingValue / remainingKg).toFixed(6)) : 0;
          await silo.save({ transaction });
        }
      }

      // 6. Procesar Entradas Restantes de Aditivos con QR Hijo (-SN)
      const folio = preparation.folio;
      let primaryMaterialId = formula.target_intermediate_material_id || (formula.ingredients && formula.ingredients[0]?.material_id);
      const consumedNonPpByMaterial = new Map();
      for (const previousInput of previouslyConsumedInputs) {
        const matchedIngredient = isOfficialExtrusionFormula
          ? formula.ingredients.find((ingredient) => eligibleMaterialIdsByIngredient.get(Number(ingredient.id))?.has(Number(previousInput.material_id)))
          : null;
        const key = matchedIngredient ? Number(matchedIngredient.id) : Number(previousInput.material_id);
        consumedNonPpByMaterial.set(key, Number(((consumedNonPpByMaterial.get(key) || 0) + Number(previousInput.quantity || 0)).toFixed(3)));
      }
      for (const input of (inputs || [])) {
        const sourceQr = await QrCode.findOne({ where: { qr_code: input.qr_code }, transaction });
        if (!sourceQr) throw new Error(`QR ${input.qr_code} no encontrado.`);

        const alreadyConsumed = Number(consumedBySourceQr.get(Number(sourceQr.id)) || 0);
        const requestedQuantity = Number(input.quantity);
        if (requestedQuantity + 0.001 < alreadyConsumed) {
          throw Object.assign(new Error(`La preparación ya consumió ${alreadyConsumed.toFixed(3)} kg del QR ${input.qr_code}; no se puede reducir esa cantidad al reanudar.`), { statusCode: 409 });
        }
        const quantityToConsume = Number(Math.max(0, requestedQuantity - alreadyConsumed).toFixed(3));
        if (quantityToConsume <= 0.001) continue;

        const wipItem = await WipInventory.findOne({
          where: { qr_code_id: sourceQr.id, area_id: effectiveAreaId },
          include: [{ model: Lote, as: 'lote', attributes: ['id', 'folio', 'unit_cost'] }],
          transaction,
          // Lock only the WIP row. PostgreSQL cannot apply FOR UPDATE to the
          // nullable side of the optional Lote LEFT JOIN above.
          lock: { level: transaction.LOCK.UPDATE, of: WipInventory }
        });

        if (!wipItem) {
          throw new Error(`El material con QR ${input.qr_code} no se encuentra en el WIP de Extrusión.`);
        }

        const consumedMaterialId = Number(wipItem.material_id);
        if (isOfficialExtrusionFormula) {
          const recipeIngredient = formula.ingredients.find((ingredient) =>
            eligibleMaterialIdsByIngredient.get(Number(ingredient.id))?.has(consumedMaterialId)
          );
          if (!recipeIngredient) {
            throw Object.assign(new Error(`El material del QR ${input.qr_code} no pertenece a la fórmula seleccionada.`), { statusCode: 400 });
          }
        }

        if (!primaryMaterialId && wipItem.material_id) {
          primaryMaterialId = wipItem.material_id;
        }

        if (Number(wipItem.amount) < quantityToConsume) {
          throw new Error(`Cantidad insuficiente en el QR ${input.qr_code}. Disponible: ${wipItem.amount}; falta consumir ${quantityToConsume.toFixed(3)} kg.`);
        }
        const activeReservations = await getPausedDraftReservations({ qrIds: [sourceQr.id], excludePreparationId: preparation_id, areaId: effectiveAreaId, transaction });
        const reservedByOtherPreparations = Number(activeReservations
          .filter((reservation) => Number(reservation.preparation_id) !== Number(preparation_id || 0))
          .reduce((sum, reservation) => sum + Number(reservation.quantity || 0), 0).toFixed(3));
        if (Number(wipItem.amount) - reservedByOtherPreparations + 0.001 < quantityToConsume) {
          throw Object.assign(new Error(`El QR ${input.qr_code} tiene ${Math.max(0, Number(wipItem.amount) - reservedByOtherPreparations).toFixed(3)} kg libres; ${reservedByOtherPreparations.toFixed(3)} kg están reservados por otra preparación pausada.`), { statusCode: 409 });
        }

        // Descontar
        const balanceBefore = Number(wipItem.amount);
        const consumedQuantity = quantityToConsume;
        const matchedRecipeIngredient = isOfficialExtrusionFormula
          ? formula.ingredients.find((ingredient) => eligibleMaterialIdsByIngredient.get(Number(ingredient.id))?.has(consumedMaterialId))
          : null;
        const consumedIngredientKey = matchedRecipeIngredient ? Number(matchedRecipeIngredient.id) : consumedMaterialId;
        consumedNonPpByMaterial.set(
          consumedIngredientKey,
          Number(((consumedNonPpByMaterial.get(consumedIngredientKey) || 0) + consumedQuantity).toFixed(3)),
        );
        const newAmount = Number((balanceBefore - consumedQuantity).toFixed(3));
        wipItem.amount = newAmount;
        await wipItem.save({ transaction });

        totalQuantity += consumedQuantity;

        // Asegurar existencia de TraceableItem para el QR origen
        let sourceTraceable = await TraceableItem.findOne({
          where: { qr_code_id: sourceQr.id },
          transaction,
          lock: { level: transaction.LOCK.UPDATE, of: TraceableItem }
        });

        if (!sourceTraceable) {
          sourceTraceable = await TraceableItem.create({
            qr_code_id: sourceQr.id,
            item_type: 'RAW_MATERIAL_LOT',
            material_id: wipItem.material_id,
            current_area_id: effectiveAreaId,
            quantity_initial: balanceBefore,
            quantity_current: balanceBefore,
            unit: 'KG',
            status: 'DISPONIBLE'
          }, { transaction });
        }
        let traceableBalance = Number(sourceTraceable.quantity_current);
        if (Math.abs(traceableBalance - balanceBefore) > 0.001) {
          const difference = Number(Math.abs(traceableBalance - balanceBefore).toFixed(3));
          const previousTraceableBalance = traceableBalance;
          traceableBalance = balanceBefore;
          sourceTraceable.quantity_current = balanceBefore;
          sourceTraceable.status = balanceBefore <= 0.001 ? 'CONSUMIDO' : 'DISPONIBLE';
          sourceTraceable.updated_by = userId || null;
          await sourceTraceable.save({ transaction });
          await TraceabilityMovement.create({
            traceable_item_id: sourceTraceable.id,
            qr_code_id: sourceQr.id,
            movement_type: previousTraceableBalance > balanceBefore ? 'AJUSTE_SALIDA' : 'AJUSTE_ENTRADA',
            quantity: difference,
            unit: 'KG',
            balance_after: balanceBefore,
            reference_folio: folio,
            performed_by: userId || null,
            notes: `Conciliación trazable contra saldo WIP antes de preparar ${folio}.`,
            metadata: {
              reason: 'CONCILIACION_WIP_ANTES_DE_MEZCLA',
              wip_balance_kg: balanceBefore,
              previous_traceable_balance_kg: previousTraceableBalance,
              reconciled_difference_kg: difference,
            },
          }, { transaction });
        }
        if (traceableBalance + 0.001 < consumedQuantity) {
          throw Object.assign(new Error(`El QR ${input.qr_code} tiene ${traceableBalance.toFixed(3)} kg trazables, menos que los ${consumedQuantity.toFixed(3)} kg disponibles en WIP.`), { statusCode: 409 });
        }
        const traceableAfter = Number((traceableBalance - consumedQuantity).toFixed(3));
        sourceTraceable.quantity_current = traceableAfter;
        sourceTraceable.status = traceableAfter <= 0.001 ? 'CONSUMIDO' : 'DISPONIBLE';
        sourceTraceable.updated_by = userId || null;
        await sourceTraceable.save({ transaction });

        // Crear registro en ProcessPreparationInput
        await ProcessPreparationInput.create({
          preparation_id: preparation.id,
          source_traceable_item_id: sourceTraceable.id,
          source_qr_code_id: sourceQr.id,
          material_id: wipItem.material_id,
          quantity: consumedQuantity,
          unit: 'KG',
          balance_before: balanceBefore,
          balance_after: newAmount,
          source_lote_id: wipItem.lote_id,
          source_lot_number: wipItem.lote?.folio || null,
          unit_cost_snapshot: wipItem.lote?.unit_cost == null ? null : Number(wipItem.lote.unit_cost),
          extended_cost_snapshot: wipItem.lote?.unit_cost == null
            ? null
            : Number((consumedQuantity * Number(wipItem.lote.unit_cost)).toFixed(4)),
        }, { transaction });

        // Trazabilidad Consumo
        const isDepleted = newAmount === 0;
        if (isDepleted) {
          await sourceQr.update({ status: 'CONSUMED', is_active: false }, { transaction });
        }

        await TraceabilityEvent.create({
          qr_code_id: sourceQr.id,
          event_type: 'CONSUMO_MEZCLA',
          entity_type: 'ProcessPreparation',
          entity_id: preparation.id.toString(),
          from_status: isDepleted ? 'IN_WIP' : 'IN_WIP',
          to_status: isDepleted ? 'CONSUMED' : 'IN_WIP',
          performed_by: userId,
          notes: `Consumido para la mezcla ${folio}`,
          metadata: { preparation_id: preparation.id, consumed_amount: input.quantity, remaining: newAmount }
        }, { transaction });

        await TraceabilityMovement.create({
          traceable_item_id: sourceTraceable.id,
          qr_code_id: sourceQr.id,
          movement_type: 'CONSUMO_PROCESO',
          quantity: consumedQuantity,
          unit: 'KG',
          balance_after: traceableAfter,
          reference_folio: folio,
          performed_by: userId || null,
          notes: `Consumo trazable para mezcla ${folio}. WIP restante: ${newAmount} kg.`,
          metadata: { preparation_id: preparation.id, wip_balance_after: newAmount },
        }, { transaction });
      }

      if (isOfficialExtrusionFormula) {
        const expectedByMaterial = new Map();
        for (const ingredient of formula.ingredients || []) {
          const ingredientKey = Number(ingredient.id);
          expectedByMaterial.set(
            ingredientKey,
            Number(((expectedByMaterial.get(ingredientKey) || 0) + Number(ingredient.quantity || 0)).toFixed(3)),
          );
        }
        const materialIds = new Set([...expectedByMaterial.keys(), ...consumedNonPpByMaterial.keys()]);
        for (const materialId of materialIds) {
          const expectedKg = Number(expectedByMaterial.get(materialId) || 0);
          const consumedKg = Number(((consumedNonPpByMaterial.get(materialId) || 0) + (siloPpConsumedByIngredient.get(materialId) || 0)).toFixed(3));
          if (Math.abs(consumedKg - expectedKg) <= 0.05) continue;
          const ingredient = (formula.ingredients || []).find((item) => Number(item.id) === materialId);
          const materialName = ingredient?.material?.name || `ingrediente #${materialId}`;
          const remainingKg = Math.max(0, Number((expectedKg - consumedKg).toFixed(2)));
          const detail = consumedKg > expectedKg
            ? `excede por ${(consumedKg - expectedKg).toFixed(2)} kg`
            : `faltan ${remainingKg.toFixed(2)} kg`;
          throw Object.assign(
            new Error(`Dosificación incompleta para ${materialName}: se requieren ${expectedKg.toFixed(2)} kg y se capturaron ${consumedKg.toFixed(2)} kg (${detail}).`),
            { statusCode: 409 },
          );
        }
      }

      const expectedBatchKg = Number(formula.batch_size_kg) || 500;
      if (isOfficialExtrusionFormula && Math.abs(totalQuantity - expectedBatchKg) > 0.05) {
        const expectedPerContainer = Number((expectedBatchKg / count).toFixed(2));
        throw Object.assign(
          new Error(`La dosificación debe completar un lote total de ${expectedBatchKg.toFixed(2)} kg, dividido en ${count} contenedor(es) de aproximadamente ${expectedPerContainer.toFixed(2)} kg; se capturaron ${totalQuantity.toFixed(2)} kg. Ajusta el PP del silo y los aditivos antes de registrar.`),
          { statusCode: 409 }
        );
      }

      // Costear la mezcla con el lote real de cada material consumido.
      const preparationInputs = await ProcessPreparationInput.findAll({
        where: { preparation_id: preparation.id },
        transaction
      });
      const sourceSilos = await Silo.findAll({
        where: { id: preparationInputs.filter((item) => item.source_silo_id).map((item) => item.source_silo_id) },
        transaction,
      });
      const sourceSiloById = new Map(sourceSilos.map((silo) => [Number(silo.id), silo]));
      const hasCompleteInputCosts = preparationInputs.length > 0 && preparationInputs.every(
        (item) => item.extended_cost_snapshot !== null && item.extended_cost_snapshot !== undefined
      );
      const materialCostSnapshot = hasCompleteInputCosts
        ? Number(preparationInputs.reduce((sum, item) => sum + Number(item.extended_cost_snapshot), 0).toFixed(4))
        : null;
      const costIndexSnapshot = Number(formula.cost_index) > 0 ? Number(formula.cost_index) : 1.15;
      const transformedValueSnapshot = materialCostSnapshot === null
        ? null
        : Number((materialCostSnapshot * costIndexSnapshot).toFixed(4));
      const transformedCostPerKg = transformedValueSnapshot === null || totalQuantity <= 0
        ? null
        : Number((transformedValueSnapshot / totalQuantity).toFixed(6));
      const formulaSnapshot = {
        id: formula.id,
        code: formula.code || null,
        name: formula.name,
        output_color: formulaOutputColor,
        batch_size_kg: Number(formula.batch_size_kg) || 500,
        cost_index: costIndexSnapshot,
        expected_yield_pieces: Number(formula.expected_yield_pieces) || null,
        ingredients: (formula.ingredients || []).map((ingredient) => ({
          material_id: ingredient.material_id,
          material_name: ingredient.material?.name || null,
          equivalence_tag_id: ingredient.equivalence_tag_id || null,
          equivalence_tag_name: ingredient.equivalenceTag?.name || null,
          quantity: Number(ingredient.quantity) || 0,
          percentage: Number(ingredient.percentage) || 0,
          unit: ingredient.unit || 'KG',
        })),
        color_masterbatch_materials: (formula.ingredients || [])
          .filter((ingredient) => String(ingredient.material?.name || '').toUpperCase().includes('MASTERBATCH'))
          .map((ingredient) => ({
            material_id: ingredient.material_id,
            material_name: ingredient.material?.name || null,
            quantity: Number(ingredient.quantity) || 0,
            unit: ingredient.unit || 'KG',
          })),
      };
      preparation.cost_index_snapshot = costIndexSnapshot;
      preparation.material_cost_snapshot = materialCostSnapshot;
      preparation.transformed_value_snapshot = transformedValueSnapshot;
      preparation.transformed_cost_per_kg = transformedCostPerKg;
      preparation.cost_valuation_status = transformedCostPerKg === null ? 'PENDIENTE' : 'VALUADO';
      preparation.formula_snapshot = formulaSnapshot;
      preparation.remaining_quantity_kg = totalQuantity;

      // 6. Dividir Cantidad Total entre los N Contenedores y Crear TraceableItems + QRs
      const containerWeights = splitQuantityEqually(totalQuantity, count, 3);
      const createdContainers = [];
      for (let i = 0; i < containerCodes.length; i++) {
        const cCode = containerCodes[i];
        const cWeight = containerWeights[i];

        const cQr = virginQrByCode.get(cCode);
        const qrPreviousStatus = cQr.status;
        await cQr.update({
          purpose: 'MIXTURE_CONTAINER',
          status: 'EN_USO',
          assigned_area_id: preparation.to_area_id,
        }, { transaction });

        const cTraceable = await TraceableItem.create({
          qr_code_id: cQr.id,
          item_type: 'PREPARED_MIX',
          origin_area_id: preparation.to_area_id,
          current_area_id: preparation.to_area_id,
          quantity_initial: cWeight,
          quantity_current: cWeight,
          unit: 'KG',
          status: 'DISPONIBLE',
          reference_folio: folio,
          created_by: userId,
          metadata: {
            container_number: i + 1,
            total_containers: count,
            extruder_id: machineId || null,
            preparation_id: preparation.id,
            output_pti_product_id: formulaOutputPti?.id || null,
            output_pti_color: formulaOutputColor || null,
            transformed_cost_per_kg: transformedCostPerKg,
            cost_valuation_status: preparation.cost_valuation_status,
          }
        }, { transaction });

        await TraceabilityEvent.create({
          qr_code_id: cQr.id,
          event_type: 'GENERACION_MEZCLA',
          entity_type: 'ProcessPreparation',
          entity_id: preparation.id.toString(),
          from_status: qrPreviousStatus,
          to_status: 'EN_USO',
          performed_by: userId,
          notes: `Contenedor ${i + 1}/${count} (${cWeight} kg) generado para mezcla ${folio}. Fórmula: ${formula.name}${sourceSilos.length ? `; PP abastecido desde ${sourceSilos.map((silo) => `${silo.code} (${silo.current_lot_number || 'sin referencia'})`).join(', ')}` : ''}`,
          metadata: {
            preparation_id: preparation.id,
            total_quantity: totalQuantity,
            container_weight: cWeight,
            container_number: i + 1,
            silo_inputs: preparationInputs
              .filter((item) => item.source_silo_id)
              .map((item) => ({
                source_silo_id: item.source_silo_id,
                source_silo_code: sourceSiloById.get(Number(item.source_silo_id))?.code || null,
                material_id: item.material_id,
                quantity_kg: Number((Number(item.quantity) * cWeight / totalQuantity).toFixed(3)),
                lot_or_invoice_references: item.source_lot_number || null,
                unit_cost_snapshot: item.unit_cost_snapshot == null ? null : Number(item.unit_cost_snapshot),
                extended_cost_snapshot: item.extended_cost_snapshot == null
                  ? null
                  : Number((Number(item.extended_cost_snapshot) * cWeight / totalQuantity).toFixed(4)),
                no_qr_reason: 'Recepción directa al silo, conforme al proceso sin QR de costales.',
              })),
          }
        }, { transaction });

        createdContainers.push({
          container_number: i + 1,
          total_containers: count,
          qr_code: cCode,
          qr_id: cQr.id,
          traceable_item_id: cTraceable.id,
          capacity_kg: cWeight,
          formula_name: formula.name,
          formula_code: formula.code || '',
          folio,
          extruder_id: machineId || null,
          created_at: new Date()
        });
      }

      // Conectar cada QR de materia prima con cada contenedor generado para
      // que la consulta de trazabilidad recorra la genealogía completa.
      for (const inputRecord of preparationInputs) {
        if (!inputRecord.source_traceable_item_id || !inputRecord.source_qr_code_id) continue;
        let allocatedSoFarKg = 0;
        for (const container of createdContainers) {
          const allocatedInputKg = container.container_number === count
            ? Number((Number(inputRecord.quantity) - allocatedSoFarKg).toFixed(3))
            : Number((Number(inputRecord.quantity) * Number(container.capacity_kg) / totalQuantity).toFixed(3));
          allocatedSoFarKg = Number((allocatedSoFarKg + allocatedInputKg).toFixed(3));
          await TraceabilityLink.create({
            parent_traceable_item_id: inputRecord.source_traceable_item_id,
            child_traceable_item_id: container.traceable_item_id,
            parent_qr_code_id: inputRecord.source_qr_code_id,
            child_qr_code_id: container.qr_id,
            link_type: 'PREPARACION_FORMULA',
            quantity_used: allocatedInputKg,
            quantity_generated: container.capacity_kg,
            unit: 'KG',
            process_area_id: effectiveAreaId,
            reference_folio: folio,
            notes: `Materia prima asignada proporcionalmente al contenedor ${container.container_number}/${count}.`,
            metadata: { preparation_id: preparation.id, source_material_id: inputRecord.material_id, source_lote_id: inputRecord.source_lote_id || null },
            created_by: userId || null,
          }, { transaction });
        }
      }

      preparation.total_quantity = totalQuantity;
      preparation.destination_traceable_item_id = createdContainers[0]?.traceable_item_id || null;
      await preparation.save({ transaction });

      // 7. Crear el Lote correspondiente a la Mezcla
      if (!primaryMaterialId) {
        const anyMat = await Material.findOne({ where: { is_active: true }, transaction });
        primaryMaterialId = anyMat ? anyMat.id : null;
      }

      const lote = await Lote.create({
        material_id: primaryMaterialId,
        folio,
        user_id: userId,
        qr_id: destQr.id,
        location_id: null,
        initial_amount: totalQuantity,
        available_amount: totalQuantity,
        unit_cost: transformedCostPerKg,
        total_cost: transformedValueSnapshot,
        notes: `Lote de Mezcla generado en Extrusión (${count} contenedor(es))`,
        is_active: true
      }, { transaction });

      // 8. Encolar en Extrusora si se especificó (al final de la cola, status 'EN_ESPERA', priority 1)
      if (machineId) {
        const { ExtruderQueue } = require('../../../database/models');
        for (const c of createdContainers) {
          const queueItem = await ExtruderQueue.create({
            extruder_id: machineId,
            shift_session_id: Number(shift_session_id) || null,
            consumption_order_qr_id: c.qr_code,
            formula_id: formula.id,
            process_preparation_id: preparation.id,
            mixture_balance_initial_kg: Number(c.capacity_kg || 0),
            priority: 1, // Al final de la cola (en orden)
            status: 'EN_ESPERA',
            is_silo_kit: false,
            notes: notes
              ? `${notes} (Contenedor ${c.container_number}/${count} - ${c.capacity_kg} kg)`
              : `Contenedor ${c.container_number}/${count} - Mezcla ${folio} (${c.capacity_kg} kg)`
          }, { transaction });
          if (formulaOutputPti) await persistQueueOutputSnapshot(sequelize, queueItem.id, formulaOutputPti, transaction, formulaOutputColor);
          c.queue_id = queueItem.id;
        }
      }

      const prepJson = preparation.toJSON ? preparation.toJSON() : { ...preparation };
      return {
        ...prepJson,
        containers: createdContainers,
        extruder_id: machineId || null,
        total_quantity: totalQuantity
      };
    });
  }

  async getFormulas() {
    return this.getExtrusionFormulas();
  }

  async getFormulaDetails(id, preparationId = null) {
    const { Area, Formula, FormulaIngredient, Material, WipInventory, QrCode, Lote, ProcessPreparationInput, ProcessFormula, ProcessFormulaItem } = require('../../../database/models');
    const { Op } = require('sequelize');
    const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, attributes: ['id'] });
    if (!extrusionArea) throw Object.assign(new Error('No existe un área activa con código EXTRUSION para consultar su WIP.'), { statusCode: 409 });
    const extrusionAreaId = Number(extrusionArea.id);

    // 1. Buscar en el catálogo oficial de Fórmulas de Extrusión (500kg)
    let formula = await Formula.findByPk(id, {
      include: [
        {
          model: FormulaIngredient,
          as: 'ingredients',
          include: [{ model: Material, as: 'material' }, { model: require('../../../database/models').Tag, as: 'equivalenceTag' }]
        }
      ]
    });

    // Búsqueda por código si se pasa un string o código
    if (!formula && (typeof id === 'string' && isNaN(Number(id)))) {
      formula = await Formula.findOne({
        where: { code: id },
        include: [
          {
            model: FormulaIngredient,
            as: 'ingredients',
            include: [{ model: Material, as: 'material' }]
          }
        ]
      });
    }

    if (formula) {
      const detailedItems = [];
      const ingredients = formula.ingredients || [];

      for (const ing of ingredients) {
        const mat = ing.material;
        const eligibleMaterialIds = new Set(await getActiveEquivalentMaterialIdsByName(mat));
        eligibleMaterialIds.add(Number(ing.material_id));
        if (ing.equivalence_tag_id && ing.equivalenceTag?.is_active) {
          const activeTaggedMaterialIds = await getActiveMaterialIdsForTag(ing.equivalence_tag_id);
          activeTaggedMaterialIds.forEach((materialId) => eligibleMaterialIds.add(materialId));
        }
        const eligibleMaterials = await Material.findAll({
          where: { id: { [Op.in]: [...eligibleMaterialIds] }, is_active: true },
          attributes: ['id', 'name', 'internal_code'],
        });
        const warehouseLots = await Lote.findAll({
          where: { material_id: { [Op.in]: eligibleMaterials.map((candidate) => Number(candidate.id)) }, is_active: true, available_amount: { [Op.gt]: 0 } },
          attributes: ['id', 'material_id', 'available_amount', 'presentation_quantity', 'presentation_unit'],
          order: [['created_at', 'ASC'], ['id', 'ASC']],
          raw: true,
        });
        const warehouseLotsByMaterial = new Map();
        for (const lot of warehouseLots) {
          const materialId = Number(lot.material_id);
          const materialLots = warehouseLotsByMaterial.get(materialId) || [];
          materialLots.push(lot);
          warehouseLotsByMaterial.set(materialId, materialLots);
        }
        const eligibleMaterialStock = eligibleMaterials.map((candidate) => {
          const materialLots = warehouseLotsByMaterial.get(Number(candidate.id)) || [];
          return {
            material_id: Number(candidate.id),
            name: candidate.name,
            code: candidate.internal_code || null,
            warehouse_available_kg: Number(materialLots.reduce((sum, lot) => sum + Number(lot.available_amount || 0), 0).toFixed(3)),
            warehouse_package_available_kg: getWholePackageAvailable(materialLots),
            warehouse_fifo_packages: prioritizeLegacyLots(materialLots).map((lot) => ({
              available_quantity: Number(lot.available_amount) || 0,
              presentation_quantity: lot.presentation_quantity == null ? null : Number(lot.presentation_quantity),
              presentation_unit: lot.presentation_unit || null,
            })),
          };
        });
        const physicalWipSum = (await WipInventory.sum('amount', {
          where: {
            material_id: { [Op.in]: [...eligibleMaterialIds] },
            area_id: extrusionAreaId
          }
        })) || 0;
        const materialReservations = await getPausedDraftReservations({ materialIds: [...eligibleMaterialIds], excludePreparationId: preparationId, areaId: extrusionAreaId });
        const reservedMaterialSum = Number(materialReservations.reduce((sum, row) => sum + row.quantity, 0).toFixed(3));
        const reqQty = Number(ing.quantity || 0);
        const physicalWip = Number(Math.max(0, Number(physicalWipSum) - reservedMaterialSum).toFixed(3));
        const previouslyConsumedWip = preparationId
          ? Number(await ProcessPreparationInput.sum('quantity', {
            where: { preparation_id: Number(preparationId), material_id: { [Op.in]: [...eligibleMaterialIds] }, source_qr_code_id: { [Op.ne]: null } },
          }) || 0)
          : 0;
        const previouslyConsumedSilo = preparationId
          ? Number(await ProcessPreparationInput.sum('quantity', {
            where: { preparation_id: Number(preparationId), material_id: Number(ing.material_id), source_silo_id: { [Op.ne]: null } },
          }) || 0)
          : 0;

        // Obtener todos los sacos hijos (-SN) activos con existencias en Área 2 ordenados por FIFO
        const fifoWipList = await WipInventory.findAll({
          where: {
            material_id: { [Op.in]: [...eligibleMaterialIds] },
            area_id: extrusionAreaId,
            amount: { [Op.gt]: 0 }
          },
          include: [{
            model: QrCode,
            as: 'qr_code',
            required: true,
            where: {
              is_active: true,
              status: { [Op.ne]: 'CONSUMED' },
              qr_code: { [Op.like]: '%-SN%' }
            },
            attributes: ['id', 'qr_code']
          }, {
            model: Material,
            as: 'material',
            attributes: ['id', 'name', 'internal_code'],
          }],
          order: [['created_at', 'ASC']]
        });
        const fifoContextByQr = await getWipQrContext(fifoWipList.map((row) => Number(row.qr_code_id)));
        const reservationRows = fifoWipList.length ? await getPausedDraftReservations({ qrIds: fifoWipList.map((row) => Number(row.qr_code_id)), excludePreparationId: preparationId, areaId: extrusionAreaId }) : [];
        const reservedByQr = new Map();
        for (const reservation of reservationRows) {
          const qrId = Number(reservation.source_qr_code_id);
          reservedByQr.set(qrId, Number(((reservedByQr.get(qrId) || 0) + Number(reservation.quantity || 0)).toFixed(3)));
        }

        const fifoQrs = [];
        let accumulatedKg = 0;
        let sacksNeededCount = 0;
        let reachedRequirement = false;

        for (const itemWip of fifoWipList) {
          const sackQty = Number(Math.max(0, Number(itemWip.amount || 0) - Number(reservedByQr.get(Number(itemWip.qr_code_id)) || 0)).toFixed(3));
          if (sackQty <= 0.001) continue;
          accumulatedKg = Number((accumulatedKg + sackQty).toFixed(3));
          if (!reachedRequirement) {
            sacksNeededCount++;
            if (accumulatedKg >= reqQty) {
              reachedRequirement = true;
            }
          }
          fifoQrs.push({
            qr_code: itemWip.qr_code?.qr_code,
            material_id: Number(itemWip.material_id),
            material_name: itemWip.material?.name || mat?.name || null,
            material_code: itemWip.material?.internal_code || null,
            amount: sackQty,
            accumulated_kg: accumulatedKg,
            is_priority: fifoQrs.length === 0,
            covers_remaining: accumulatedKg >= reqQty,
            source_type: fifoContextByQr.get(Number(itemWip.qr_code_id))?.order ? 'ODC' : 'WIP',
            source_order_number: fifoContextByQr.get(Number(itemWip.qr_code_id))?.order?.number || null,
            entered_wip_at: fifoContextByQr.get(Number(itemWip.qr_code_id))?.receipt?.at || itemWip.created_at
          });
        }

        const nextFifoWip = fifoQrs.length ? fifoWipList.find((row) => row.qr_code?.qr_code === fifoQrs[0].qr_code) : null;
        const scannableWip = Number(Number(accumulatedKg).toFixed(3));
        const unscannableWip = Number(Math.max(0, physicalWip - scannableWip).toFixed(3));

        detailedItems.push({
          id: ing.id,
          formula_id: formula.id,
          material_id: ing.material_id,
          material_name: mat ? mat.name : 'Desconocido',
          material_code: mat ? (mat.internal_code || mat.material_code) : '',
          equivalence_tag_id: ing.equivalence_tag_id || null,
          equivalenceTag: ing.equivalenceTag ? { id: ing.equivalenceTag.id, name: ing.equivalenceTag.name } : null,
          allowed_material_ids: [...eligibleMaterialIds],
          eligible_materials: eligibleMaterialStock,
          required_quantity: reqQty,
          percentage: Number(ing.percentage || 0),
          is_restricted: Boolean(ing.is_restricted_on_machine_4),
          // A recipe is ready only when its stock is backed by active child QRs
          // that the operator can actually scan and consume.
          available_wip_kg: scannableWip,
          previously_consumed_wip_kg: Number(previouslyConsumedWip.toFixed(3)),
          previously_consumed_silo_kg: Number(previouslyConsumedSilo.toFixed(3)),
          physical_wip_kg: physicalWip,
          unscannable_wip_kg: unscannableWip,
          is_sufficient: scannableWip >= reqQty,
          suggested_fifo_qr: nextFifoWip?.qr_code?.qr_code || null,
          suggested_fifo_amount: fifoQrs[0]?.amount ?? null,
          fifo_qrs: fifoQrs,
          fifo_sacks_needed: sacksNeededCount || (fifoQrs.length > 0 ? 1 : 0),
          fifo_total_available_kg: accumulatedKg
        });
      }

      const allSufficient = detailedItems.length > 0 && detailedItems.every(i => i.is_sufficient);

      return {
        ...formula.toJSON(),
        items: detailedItems,
        all_materials_available: allSufficient
      };
    }

    // 2. Fallback a ProcessFormula para retrocompatibilidad
    const legacyFormula = await ProcessFormula.findByPk(id);
    if (!legacyFormula) throw new Error('Fórmula no encontrada.');

    const items = await ProcessFormulaItem.findAll({
      where: { formula_id: id },
      order: [['sort_order', 'ASC']]
    });

    const detailedItems = [];
    for (const item of items) {
      const mat = await Material.findByPk(item.material_id);
      const eligibleMaterialIds = new Set(await getActiveEquivalentMaterialIdsByName(mat));
      eligibleMaterialIds.add(Number(item.material_id));
      const physicalWipSum = (await WipInventory.sum('amount', {
        where: {
          material_id: { [Op.in]: [...eligibleMaterialIds] },
          area_id: extrusionAreaId
        }
      })) || 0;

      const reqQty = Number(item.quantity || 0);
      const reservationRows = await getPausedDraftReservations({ materialIds: [...eligibleMaterialIds], excludePreparationId: preparationId, areaId: extrusionAreaId });
      const reservedMaterialSum = Number(reservationRows.reduce((sum, row) => sum + Number(row.quantity || 0), 0).toFixed(3));
      const physicalWip = Number(Math.max(0, Number(physicalWipSum) - reservedMaterialSum).toFixed(3));

      const fifoWipList = await WipInventory.findAll({
        where: {
          material_id: { [Op.in]: [...eligibleMaterialIds] },
          area_id: extrusionAreaId,
          amount: { [Op.gt]: 0 }
        },
        include: [{
          model: QrCode,
          as: 'qr_code',
          required: true,
          where: {
            is_active: true,
            status: { [Op.ne]: 'CONSUMED' },
            qr_code: { [Op.like]: '%-SN%' }
          },
          attributes: ['id', 'qr_code']
        }],
        order: [['created_at', 'ASC']]
      });
      const fifoContextByQr = await getWipQrContext(fifoWipList.map((row) => Number(row.qr_code_id)));

      const fifoQrs = [];
      const reservedByQr = new Map();
      for (const row of reservationRows) {
        const qrId = Number(row.source_qr_code_id);
        reservedByQr.set(qrId, Number(((reservedByQr.get(qrId) || 0) + Number(row.quantity || 0)).toFixed(3)));
      }
      let accumulatedKg = 0;
      let sacksNeededCount = 0;
      let reachedRequirement = false;

      for (const itemWip of fifoWipList) {
        const sackQty = Number(Math.max(0, Number(itemWip.amount || 0) - Number(reservedByQr.get(Number(itemWip.qr_code_id)) || 0)).toFixed(3));
        if (sackQty <= 0.001) continue;
        accumulatedKg = Number((accumulatedKg + sackQty).toFixed(3));
        if (!reachedRequirement) {
          sacksNeededCount++;
          if (accumulatedKg >= reqQty) {
            reachedRequirement = true;
          }
        }
        fifoQrs.push({
          qr_code: itemWip.qr_code?.qr_code,
          material_id: Number(itemWip.material_id),
          amount: sackQty,
          accumulated_kg: accumulatedKg,
          is_priority: fifoQrs.length === 0,
          covers_remaining: accumulatedKg >= reqQty,
          source_type: fifoContextByQr.get(Number(itemWip.qr_code_id))?.order ? 'ODC' : 'WIP',
          source_order_number: fifoContextByQr.get(Number(itemWip.qr_code_id))?.order?.number || null,
          entered_wip_at: fifoContextByQr.get(Number(itemWip.qr_code_id))?.receipt?.at || itemWip.created_at
        });
      }

      const nextFifoWip = fifoQrs.length ? fifoWipList.find((row) => row.qr_code?.qr_code === fifoQrs[0].qr_code) : null;
      const scannableWip = Number(Number(accumulatedKg).toFixed(3));
      const unscannableWip = Number(Math.max(0, physicalWip - scannableWip).toFixed(3));

      detailedItems.push({
        ...item.toJSON(),
        material_name: mat ? mat.name : 'Desconocido',
        material_code: mat ? mat.internal_code : '',
        allowed_material_ids: [...eligibleMaterialIds],
        required_quantity: reqQty,
        available_wip_kg: scannableWip,
        physical_wip_kg: physicalWip,
        unscannable_wip_kg: unscannableWip,
        is_sufficient: scannableWip >= reqQty,
        suggested_fifo_qr: nextFifoWip?.qr_code?.qr_code || null,
        suggested_fifo_amount: fifoQrs[0]?.amount ?? null,
        fifo_qrs: fifoQrs,
        fifo_sacks_needed: sacksNeededCount || (fifoQrs.length > 0 ? 1 : 0),
        fifo_total_available_kg: accumulatedKg
      });
    }

    const allSufficient = detailedItems.length > 0 && detailedItems.every(i => i.is_sufficient);

    return {
      ...legacyFormula.toJSON(),
      items: detailedItems,
      all_materials_available: allSufficient
    };
  }

  async getWipChildQr(qrCode, preparationId = null) {
    const scannedValue = String(qrCode || '').trim();
    let decodedValue = scannedValue;
    if (/^AGY:/i.test(scannedValue)) {
      try {
        decodedValue = decryptQrData(`AGY:${scannedValue.slice(4)}`);
      } catch {
        const error = new Error('El QR del sistema está dañado o no se pudo descifrar. Imprime una etiqueta nueva o captura el código hijo manualmente.');
        error.statusCode = 400;
        throw error;
      }
    }
    const cleanQr = decodedValue.trim().toUpperCase();
    if (!cleanQr) throw new Error('Código QR requerido.');

    if (!cleanQr.includes('-SN')) {
      const error = new Error('Código rechazado: Solo se admiten QRs Hijos (-SN) surtidos hacia el WIP de Extrusión.');
      error.statusCode = 400;
      throw error;
    }

    const { Area, QrCode, WipInventory, Material, Lote, Location } = require('../../../database/models');
    const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, attributes: ['id'] });
    if (!extrusionArea) throw Object.assign(new Error('No existe un área activa con código EXTRUSION para validar el WIP.'), { statusCode: 409 });
    const extrusionAreaId = Number(extrusionArea.id);
    const qr = await QrCode.findOne({ where: { qr_code: cleanQr } });
    if (!qr) {
      const error = new Error(`El código QR '${cleanQr}' no existe en el sistema.`);
      error.statusCode = 404;
      throw error;
    }

    if (qr.status === 'CONSUMED' || !qr.is_active) {
      const error = new Error(`El QR Hijo '${cleanQr}' ya fue consumido en su totalidad en una preparación anterior (Stock disponible: 0 kg).`);
      error.statusCode = 400;
      throw error;
    }

    const wip = await WipInventory.findOne({
      where: { qr_code_id: qr.id, area_id: extrusionAreaId },
      include: [
        { model: Material, as: 'material' },
        {
          model: Lote,
          as: 'lote',
          attributes: ['id', 'folio', 'date_received', 'location_id'],
          include: [{ model: Location, as: 'location', attributes: ['id', 'code', 'name'] }],
        },
      ],
    });

    if (!wip || Number(wip.amount) <= 0) {
      const wipOtherArea = await WipInventory.findOne({ where: { qr_code_id: qr.id } });
      if (wipOtherArea && Number(wipOtherArea.area_id) !== extrusionAreaId) {
        const error = new Error(`El QR Hijo '${cleanQr}' no ha sido surtido al WIP de Extrusión (se encuentra registrado en otra área).`);
        error.statusCode = 400;
        throw error;
      }
      const error = new Error(`El QR Hijo '${cleanQr}' no tiene existencias disponibles en el WIP de Extrusión (Stock: 0 kg).`);
      error.statusCode = 400;
      throw error;
    }

    const reservations = await getPausedDraftReservations({ qrIds: [qr.id], areaId: extrusionAreaId });
    const reservedKg = Number(reservations.filter((row) => Number(row.preparation_id) !== Number(preparationId || 0)).reduce((sum, row) => sum + Number(row.quantity || 0), 0).toFixed(3));
    const ownReservedKg = Number(reservations.filter((row) => Number(preparationId) > 0 && Number(row.preparation_id) === Number(preparationId)).reduce((sum, row) => sum + Number(row.quantity || 0), 0).toFixed(3));
    const freeKg = Number(Math.max(0, Number(wip.amount) - reservedKg).toFixed(3));
    if (freeKg <= 0.001) {
      const error = new Error(`El QR Hijo '${cleanQr}' está reservado por una preparación pausada; continúa esa preparación para liberar o consumir el saldo.`);
      error.statusCode = 409;
      throw error;
    }
    const context = (await getWipQrContext([qr.id])).get(Number(qr.id));
    return {
      qr_code: qr.qr_code,
      qr_id: qr.id,
      material_id: wip.material_id,
      material_name: wip.material ? wip.material.name : 'Material',
      material_code: wip.material ? wip.material.internal_code : '',
      available_amount: freeKg,
      physical_amount: Number(wip.amount),
      reserved_amount: Number(reservedKg.toFixed(3)),
      reserved_for_this_preparation: ownReservedKg,
      unit: 'KG',
      entered_wip_at: context?.receipt?.at || wip.created_at,
      entered_wip_by: context?.receipt?.by || null,
      ingress_date_source: context?.receipt ? 'TRACEABILITY_MOVEMENT' : 'WIP_RECORD',
      consumption_order: context?.order || null,
      source: {
        lot_folio: wip.lote?.folio || null,
        lot_received_at: wip.lote?.date_received || null,
        warehouse_location: wip.lote?.location ? {
          id: wip.lote.location.id,
          code: wip.lote.location.code,
          name: wip.lote.location.name,
        } : null,
        parent_qr_code: context?.sourceQrCode || null,
      },
    };
  }

  async saveMixDraft(payload, userId) {
    const { formula_id, output_color, container_count = 1, extruder_id, inputs = [], notes, area_id, shift_session_id, preparation_id, confirm_inputs_consumed = false } = payload;
    return sequelize.transaction(async (transaction) => {
      const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, transaction });
      if (!extrusionArea) throw Object.assign(new Error('No existe un área activa con código EXTRUSION para guardar la preparación.'), { statusCode: 409 });
      const effectiveAreaId = Number(extrusionArea.id);
      const { Formula, FormulaIngredient, Extruder } = require('../../../database/models');
      const formula = await Formula.findByPk(formula_id, {
        include: [{ model: FormulaIngredient, as: 'ingredients', include: [{ model: Material, as: 'material' }, { model: require('../../../database/models').Tag, as: 'equivalenceTag' }] }],
        transaction,
      });
      if (!formula || !formula.is_active) throw Object.assign(new Error('Selecciona una fórmula activa para guardar la preparación.'), { statusCode: 400 });
      validateRequestedOutputColor(formula, output_color);
      if (!Number.isInteger(Number(container_count)) || Number(container_count) < 1 || Number(container_count) > 10) {
        throw Object.assign(new Error('La cantidad de contenedores debe ser un entero entre 1 y 10.'), { statusCode: 400 });
      }
      if (extruder_id) {
        const machine = await Extruder.findByPk(Number(extruder_id), { transaction });
        if (!machine || !machine.is_active || machine.status !== 'ACTIVE') throw Object.assign(new Error('La extrusora seleccionada ya no está activa.'), { statusCode: 409 });
        await assertFormulaAllowedOnExtruder(formula, Number(extruder_id), require('../../../database/models'), transaction);
      }

      let preparation = null;
      if (preparation_id) {
        preparation = await ProcessPreparation.findByPk(Number(preparation_id), { transaction, lock: transaction.LOCK.UPDATE });
        if (!preparation || preparation.status !== 'BORRADOR_PAUSADO' || Number(preparation.from_area_id) !== effectiveAreaId) {
          throw Object.assign(new Error('La preparación pausada ya no está disponible para editar.'), { statusCode: 409 });
        }
        if (Number(preparation.formula_id) !== Number(formula_id)) throw Object.assign(new Error('La fórmula no coincide con el borrador pausado.'), { statusCode: 409 });
      } else {
        const folio = `MIX-DRAFT-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
        preparation = await ProcessPreparation.create({
          folio,
          shift_session_id: Number(shift_session_id) || null,
          formula_id: Number(formula_id),
          from_area_id: effectiveAreaId,
          to_area_id: effectiveAreaId,
          destination_qr_code_id: null,
          total_quantity: 0,
          unit: 'KG',
          status: 'BORRADOR_PAUSADO',
          notes: notes || null,
          metadata: { kind: 'EXTRUSION_MIX_DRAFT' },
          prepared_by: userId || null,
          prepared_at: new Date(),
        }, { transaction });
      }

      const eligibleMaterialIdsByIngredient = new Map();
      for (const ingredient of formula.ingredients || []) {
        const equivalentMaterialIds = await getActiveEquivalentMaterialIdsByName(ingredient.material, transaction);
        const eligibleIds = getEligibleWipMaterialIds({ ingredient, equivalentMaterialIds });
        if (ingredient.equivalence_tag_id) {
          if (!ingredient.equivalenceTag?.is_active || !isFormulaEquivalenceTag(ingredient.equivalenceTag)) {
            throw Object.assign(new Error(`La equivalencia del ingrediente ${ingredient.material?.name || ingredient.id} no está activa o no es válida.`), { statusCode: 409 });
          }
          for (const id of await getActiveMaterialIdsForTag(ingredient.equivalence_tag_id, transaction)) eligibleIds.add(Number(id));
        }
        eligibleMaterialIdsByIngredient.set(Number(ingredient.id), eligibleIds);
      }

      const existingInputs = await ProcessPreparationInput.findAll({ where: { preparation_id: preparation.id }, transaction, lock: transaction.LOCK.UPDATE });
      const existingByQrId = new Map();
      for (const existing of existingInputs) {
        if (!existing.source_qr_code_id) continue;
        existingByQrId.set(Number(existing.source_qr_code_id), Number(((existingByQrId.get(Number(existing.source_qr_code_id)) || 0) + Number(existing.quantity || 0)).toFixed(3)));
      }

      let draftReservations = Array.isArray(preparation.metadata?.mix_draft?.reservations)
        ? preparation.metadata.mix_draft.reservations.map((reservation) => ({ ...reservation, source_qr_code_id: Number(reservation.source_qr_code_id), material_id: Number(reservation.material_id), quantity: Number(reservation.quantity || 0) }))
        : [];
      const normalizedInputs = [];
      for (const input of inputs) {
        const qrCode = String(input.qr_code || '').trim();
        const requestedQty = Number(input.quantity);
        if (!qrCode || !Number.isFinite(requestedQty) || requestedQty <= 0) throw Object.assign(new Error('Cada insumo pausado debe tener QR y cantidad mayor a cero.'), { statusCode: 400 });
        if (normalizedInputs.some((item) => item.qr_code.trim().toUpperCase() === qrCode.toUpperCase())) throw Object.assign(new Error(`El QR ${qrCode} está repetido en el borrador; consolida sus cantidades en una sola línea.`), { statusCode: 400 });
        const qr = await QrCode.findOne({ where: { qr_code: qrCode }, transaction, lock: transaction.LOCK.UPDATE });
        if (!qr) throw Object.assign(new Error(`No se encontró el QR ${qrCode}.`), { statusCode: 404 });
        const priorQty = Number(existingByQrId.get(Number(qr.id)) || 0);
        if (requestedQty + 0.001 < priorQty) throw Object.assign(new Error(`El QR ${qrCode} ya tiene ${priorQty.toFixed(3)} kg confirmados como usados y no se puede reducir.`), { statusCode: 409 });
        const wip = await WipInventory.findOne({ where: { qr_code_id: qr.id, area_id: effectiveAreaId }, include: [{ model: Lote, as: 'lote', attributes: ['id', 'folio', 'unit_cost'] }], transaction, lock: { level: transaction.LOCK.UPDATE, of: WipInventory } });
        if (!wip) throw Object.assign(new Error(`El QR ${qrCode} ya no está en el WIP de Extrusión.`), { statusCode: 409 });
        const ingredient = (formula.ingredients || []).find((item) => eligibleMaterialIdsByIngredient.get(Number(item.id))?.has(Number(wip.material_id)));
        if (!ingredient) throw Object.assign(new Error(`El QR ${qrCode} no corresponde a un material WIP permitido de esta fórmula.`), { statusCode: 400 });
        const desiredForIngredient = normalizedInputs.reduce((sum, row) => {
          const rowIngredient = (formula.ingredients || []).find((candidate) => eligibleMaterialIdsByIngredient.get(Number(candidate.id))?.has(Number(row.material_id)));
          return sum + (Number(rowIngredient?.id) === Number(ingredient.id) ? Number(row.quantity) : 0);
        }, requestedQty);
        if (desiredForIngredient > Number(ingredient.quantity || 0) + 0.05) {
          throw Object.assign(new Error(`La cantidad confirmada para ${ingredient.material?.name || 'el ingrediente'} supera lo requerido por la fórmula (${Number(ingredient.quantity || 0).toFixed(2)} kg).`), { statusCode: 409 });
        }
        const delta = Number(Math.max(0, requestedQty - priorQty).toFixed(3));
        const outstandingToReserve = Number(Math.max(0, requestedQty - priorQty).toFixed(3));
        const reservationsForQr = await getPausedDraftReservations({ qrIds: [qr.id], excludePreparationId: preparation.id, areaId: effectiveAreaId, transaction });
        const reservedByOtherPreparations = Number(reservationsForQr
          .filter((reservation) => Number(reservation.preparation_id) !== Number(preparation.id))
          .reduce((sum, reservation) => sum + Number(reservation.quantity || 0), 0).toFixed(3));
        const freeWipKg = Math.max(0, Number((Number(wip.amount) - reservedByOtherPreparations).toFixed(3)));
        const amountNeededNow = confirm_inputs_consumed ? delta : outstandingToReserve;
        if (freeWipKg + 0.001 < amountNeededNow) {
          throw Object.assign(new Error(`El QR ${qrCode} tiene ${freeWipKg.toFixed(3)} kg libres; ${reservedByOtherPreparations.toFixed(3)} kg están reservados por otra preparación pausada.`), { statusCode: 409 });
        }
        if (confirm_inputs_consumed && delta > 0.001) {
          if (freeWipKg + 0.001 < delta) throw Object.assign(new Error(`El QR ${qrCode} solo tiene ${freeWipKg.toFixed(3)} kg disponibles fuera de otras reservas; se intentan confirmar ${delta.toFixed(3)} kg.`), { statusCode: 409 });
          const before = Number(wip.amount);
          const after = Number((before - delta).toFixed(3));
          wip.amount = after;
          await wip.save({ transaction });
          let traceable = await TraceableItem.findOne({ where: { qr_code_id: qr.id }, transaction, lock: transaction.LOCK.UPDATE });
          if (!traceable) {
            traceable = await TraceableItem.create({ qr_code_id: qr.id, item_type: 'RAW_MATERIAL_LOT', material_id: wip.material_id, current_area_id: effectiveAreaId, quantity_initial: before, quantity_current: before, unit: 'KG', status: 'DISPONIBLE' }, { transaction });
          }
          let traceBefore = Number(traceable.quantity_current || 0);
          if (Math.abs(traceBefore - before) > 0.001) {
            const previousTraceBalance = traceBefore;
            const difference = Number(Math.abs(previousTraceBalance - before).toFixed(3));
            traceable.quantity_current = before;
            traceable.status = before <= 0.001 ? 'CONSUMIDO' : 'DISPONIBLE';
            traceable.updated_by = userId || null;
            await traceable.save({ transaction });
            await TraceabilityMovement.create({
              traceable_item_id: traceable.id,
              qr_code_id: qr.id,
              movement_type: previousTraceBalance > before ? 'AJUSTE_SALIDA' : 'AJUSTE_ENTRADA',
              quantity: difference,
              unit: 'KG',
              balance_after: before,
              reference_folio: preparation.folio,
              performed_by: userId || null,
              notes: `Conciliación de trazabilidad contra WIP al pausar ${preparation.folio}.`,
              metadata: { paused_draft: true, wip_balance_kg: before, prior_trace_balance_kg: previousTraceBalance },
            }, { transaction });
            traceBefore = before;
          }
          if (traceBefore + 0.001 < delta) throw Object.assign(new Error(`La trazabilidad del QR ${qrCode} tiene menos saldo que el WIP; no se guardó la pausa.`), { statusCode: 409 });
          const traceAfter = Number((traceBefore - delta).toFixed(3));
          traceable.quantity_current = traceAfter;
          traceable.status = traceAfter <= 0.001 ? 'CONSUMIDO' : 'DISPONIBLE';
          traceable.updated_by = userId || null;
          await traceable.save({ transaction });
          await ProcessPreparationInput.create({
            preparation_id: preparation.id,
            source_traceable_item_id: traceable.id,
            source_qr_code_id: qr.id,
            material_id: wip.material_id,
            quantity: delta,
            unit: 'KG',
            balance_before: before,
            balance_after: after,
            source_lote_id: wip.lote_id || null,
            source_lot_number: wip.lote?.folio || null,
            unit_cost_snapshot: wip.lote?.unit_cost == null ? null : Number(wip.lote.unit_cost),
            extended_cost_snapshot: wip.lote?.unit_cost == null ? null : Number((delta * Number(wip.lote.unit_cost)).toFixed(4)),
            notes: `Dosificación parcial confirmada al pausar ${preparation.folio}.`,
          }, { transaction });
          await TraceabilityEvent.create({ qr_code_id: qr.id, event_type: 'CONSUMO_MEZCLA', entity_type: 'ProcessPreparation', entity_id: String(preparation.id), performed_by: userId || null, notes: `Consumo parcial confirmado para preparación pausada ${preparation.folio}.`, metadata: { preparation_id: preparation.id, consumed_amount: delta, remaining: after, paused_draft: true } }, { transaction });
          await TraceabilityMovement.create({ traceable_item_id: traceable.id, qr_code_id: qr.id, movement_type: 'CONSUMO_PROCESO', quantity: delta, unit: 'KG', balance_after: traceAfter, reference_folio: preparation.folio, performed_by: userId || null, notes: `Consumo parcial confirmado al pausar la mezcla. WIP restante: ${after} kg.`, metadata: { preparation_id: preparation.id, paused_draft: true } }, { transaction });
          if (after <= 0.001) await qr.update({ status: 'CONSUMED', is_active: false }, { transaction });
        }
        const targetReservationQty = confirm_inputs_consumed ? 0 : outstandingToReserve;
        const ownReservation = draftReservations.find((reservation) => Number(reservation.source_qr_code_id) === Number(qr.id));
        if (targetReservationQty > 0.001) {
          if (ownReservation) ownReservation.quantity = targetReservationQty;
          else draftReservations.push({ source_qr_code_id: Number(qr.id), material_id: Number(wip.material_id), quantity: targetReservationQty });
        } else if (ownReservation) {
          draftReservations = draftReservations.filter((reservation) => Number(reservation.source_qr_code_id) !== Number(qr.id));
        }
        normalizedInputs.push({
          qr_code: qrCode,
          quantity: requestedQty,
          material_id: Number(wip.material_id),
          material_name: input.material_name || ingredient.material?.name || '',
          material_code: input.material_code || ingredient.material?.internal_code || '',
        });
      }

      for (const existing of existingInputs) {
        const qr = existing.source_qr_code_id ? await QrCode.findByPk(existing.source_qr_code_id, { transaction }) : null;
        const retainedQty = normalizedInputs.find((item) => item.qr_code.trim().toUpperCase() === String(qr?.qr_code || '').trim().toUpperCase())?.quantity || 0;
        const consumedQty = Number(existingByQrId.get(Number(existing.source_qr_code_id)) || 0);
        if (retainedQty + 0.001 < consumedQty) throw Object.assign(new Error(`El borrador debe conservar el QR ${qr?.qr_code || ''} y sus ${consumedQty.toFixed(3)} kg ya consumidos.`), { statusCode: 409 });
      }

      const retainedQrIds = [];
      for (const input of normalizedInputs) {
        const qr = await QrCode.findOne({ where: { qr_code: input.qr_code }, attributes: ['id'], transaction });
        if (qr) retainedQrIds.push(Number(qr.id));
      }
      draftReservations = draftReservations.filter((reservation) => retainedQrIds.includes(Number(reservation.source_qr_code_id)));

      const metadata = preparation.metadata || {};
      preparation.metadata = {
        ...metadata,
        kind: 'EXTRUSION_MIX_DRAFT',
        mix_draft: {
          formula_id: Number(formula_id),
          output_color: output_color || null,
          container_count: Number(container_count),
          extruder_id: extruder_id ? Number(extruder_id) : null,
          inputs: normalizedInputs,
          reservations: confirm_inputs_consumed ? [] : draftReservations,
          notes: notes || null,
          updated_at: new Date().toISOString(),
          inputs_consumed_through: confirm_inputs_consumed ? new Date().toISOString() : (metadata.mix_draft?.inputs_consumed_through || null),
        },
      };
      preparation.shift_session_id = Number(shift_session_id) || preparation.shift_session_id || null;
      preparation.notes = notes || preparation.notes;
      await preparation.save({ transaction });
      return { id: preparation.id, folio: preparation.folio, status: preparation.status, metadata: preparation.metadata };
    });
  }

  async getPausedMixDrafts(areaId) {
    const where = { status: 'BORRADOR_PAUSADO' };
    const extrusionArea = areaId ? null : await Area.findOne({ where: { code: 'EXTRUSION' } });
    const expectedAreaId = Number(areaId || extrusionArea?.id);
    if (!Number.isInteger(expectedAreaId) || expectedAreaId <= 0) throw Object.assign(new Error('No existe el área Extrusión para consultar preparaciones pausadas.'), { statusCode: 409 });
    where.from_area_id = expectedAreaId;
    const drafts = await ProcessPreparation.findAll({ where, order: [['updated_at', 'DESC']], limit: 50 });
    const { Formula } = require('../../../database/models');
    return Promise.all(drafts.filter((draft) => draft.metadata?.kind === 'EXTRUSION_MIX_DRAFT').map(async (draft) => {
      const formula = await Formula.findByPk(draft.formula_id, { attributes: ['name', 'code'] });
      const consumedRows = await ProcessPreparationInput.findAll({ where: { preparation_id: draft.id }, include: [{ model: QrCode, as: 'sourceQrCode', attributes: ['qr_code'], required: false }] });
      const reservationRows = draft.metadata?.mix_draft?.reservations || [];
      const reservedInputs = await Promise.all(reservationRows.map(async (row) => ({ qr_code: (await QrCode.findByPk(row.source_qr_code_id, { attributes: ['qr_code'] }))?.qr_code, quantity: Number(row.quantity), material_id: Number(row.material_id) })));
      return {
        ...draft.toJSON(),
        formula_name: formula?.name || 'Fórmula',
        formula_code: formula?.code || '',
        consumed_inputs: consumedRows.map((row) => ({ qr_code: row.sourceQrCode?.qr_code, quantity: Number(row.quantity), material_id: Number(row.material_id) })),
        reserved_inputs: reservedInputs,
        reserved_quantity: Number(reservationRows.reduce((sum, row) => sum + Number(row.quantity || 0), 0).toFixed(3)),
      };
    }));
  }

  async discardMixDraft(draftId, areaId, userId) {
    return sequelize.transaction(async (transaction) => {
      const extrusionArea = areaId ? null : await Area.findOne({ where: { code: 'EXTRUSION' }, transaction });
      const expectedAreaId = Number(areaId || extrusionArea?.id);
      if (!Number.isInteger(expectedAreaId) || expectedAreaId <= 0) throw Object.assign(new Error('No existe el área Extrusión para descartar la preparación pausada.'), { statusCode: 409 });
      const draft = await ProcessPreparation.findByPk(Number(draftId), { transaction, lock: transaction.LOCK.UPDATE });
      if (!draft || draft.status !== 'BORRADOR_PAUSADO' || draft.metadata?.kind !== 'EXTRUSION_MIX_DRAFT' || Number(draft.from_area_id) !== expectedAreaId) {
        throw Object.assign(new Error('La preparación pausada no existe o no pertenece a Extrusión.'), { statusCode: 404 });
      }
      const consumedCount = await ProcessPreparationInput.count({ where: { preparation_id: draft.id }, transaction });
      if (consumedCount > 0) throw Object.assign(new Error('No se puede reiniciar: ya hay insumos confirmados y descontados. Continúa esta preparación para conservar la trazabilidad.'), { statusCode: 409 });
      draft.status = 'CANCELADA';
      draft.notes = [draft.notes, `Borrador descartado por usuario ${userId || 'autenticado'}; sin consumos confirmados.`].filter(Boolean).join(' | ');
      await draft.save({ transaction });
      return { id: draft.id, folio: draft.folio, status: draft.status };
    });
  }

  async createMixRequest(payload, userId) {
    const { formula_id, to_area_id, quantity, notes, shift_session_id } = payload;
    
    // validate formula (support both Formula and ProcessFormula)
    const { Formula, ProcessFormula } = require('../../../database/models');
    let formula = await Formula.findByPk(formula_id);
    if (!formula) {
      formula = await ProcessFormula.findByPk(formula_id);
    }
    if (!formula) throw new Error('Fórmula no encontrada');

    // Create a ProcessPreparation record as a "Ticket" (Status: SOLICITADA)
    const folio = `MIX-REQ-${Date.now().toString().slice(-6)}`;
    
    const preparation = await ProcessPreparation.create({
      folio,
      shift_session_id: Number(shift_session_id) || null,
      formula_id,
      from_area_id: 1, // Central Mixing Area ID - Adjust according to seed
      to_area_id,      // The extruder requesting it
      destination_qr_code_id: null, // No QR yet
      total_quantity: quantity || 500,
      unit: (formula.base_unit_id === 1 || formula.unit === 'KG') ? 'Kg' : 'Kg',
      status: 'SOLICITADA',
      notes: notes || `Mezcla solicitada por Extrusora`,
      prepared_by: userId,
      prepared_at: new Date()
    });

    return preparation;
  }

  async getMixRequests(status = 'SOLICITADA') {
    // We should ideally join with Area and ProcessFormula to return names
    const preparations = await ProcessPreparation.findAll({
      where: { status },
      // This endpoint powers the dashboard ticket count and the hidden ticket
      // list. Project only its public fields so the least-privilege runtime
      // does not need broad SELECT on process_preparations.
      attributes: ['id', 'folio', 'formula_id', 'to_area_id', 'total_quantity', 'status', 'notes', 'prepared_at', 'createdAt'],
      order: [['created_at', 'ASC']]
    });

    // Populate formula name manually if relationships aren't loaded in index.js
    const { Area, Formula, ProcessFormula } = require('../../../database/models');
    
    const detailed = [];
    for (const prep of preparations) {
      let form = await Formula.findByPk(prep.formula_id, { attributes: ['id', 'name'] });
      if (!form) {
        form = await ProcessFormula.findByPk(prep.formula_id, { attributes: ['id', 'name'] });
      }
      const area = await Area.findByPk(prep.to_area_id, { attributes: ['id', 'name'] });
      
      detailed.push({
        ...prep.toJSON(),
        formula_name: form ? form.name : 'Unknown Formula',
        extruder_name: area ? area.name : 'Unknown Extruder'
      });
    }

    return detailed;
  }

  /**
   * Obtiene el historial de mezclas preparadas recientemente con sus contenedores asociados
   */
  async getPreparedMixHistory(params = 100) {
    const { ProcessPreparation, Formula, ProcessFormula, TraceableItem, QrCode, Area } = require('../../../database/models');
    const { Op } = require('sequelize');

    let limit = 100;
    let formulaId = null;
    let startDate = null;
    let endDate = null;
    let sortOrder = 'ASC'; // Predeterminada de las más antiguas a las más recientes

    if (typeof params === 'object' && params !== null) {
      limit = Number(params.limit) || 100;
      formulaId = params.formula_id || null;
      startDate = params.startDate || null;
      endDate = params.endDate || null;
      if (params.sort && ['ASC', 'DESC'].includes(params.sort.toUpperCase())) {
        sortOrder = params.sort.toUpperCase();
      }
    } else if (typeof params === 'number') {
      limit = params;
    }

    const where = { status: ['PREPARADA', 'BORRADOR_PAUSADO'] };

    if (formulaId && formulaId !== 'ALL') {
      where.formula_id = formulaId;
    }

    if (startDate || endDate) {
      where.prepared_at = {};
      if (startDate) {
        where.prepared_at[Op.gte] = new Date(startDate);
      }
      if (endDate) {
        const end = new Date(endDate);
        if (endDate.length === 10) {
          end.setHours(23, 59, 59, 999);
        }
        where.prepared_at[Op.lte] = end;
      }
    }

    const preparations = await ProcessPreparation.findAll({
      where,
      attributes: ['id', 'folio', 'formula_id', 'to_area_id', 'destination_qr_code_id', 'total_quantity', 'status', 'notes', 'metadata', 'prepared_at', 'createdAt'],
      order: [['prepared_at', sortOrder], ['id', sortOrder]],
      limit: Math.min(500, Math.max(1, limit))
    });

    const result = [];
    for (const prep of preparations) {
      let formula = await Formula.findByPk(prep.formula_id, { attributes: ['id', 'name', 'code'] });
      if (!formula) {
        formula = await ProcessFormula.findByPk(prep.formula_id, { attributes: ['id', 'name', 'code'] });
      }

      const area = prep.to_area_id ? await Area.findByPk(prep.to_area_id) : null;

      // Buscar los TraceableItems asociados a este folio de preparación
      const isPausedDraft = prep.status === 'BORRADOR_PAUSADO' && prep.metadata?.kind === 'EXTRUSION_MIX_DRAFT';
      const traceableItems = isPausedDraft ? [] : await TraceableItem.findAll({
        where: { item_type: 'PREPARED_MIX', reference_folio: prep.folio },
        attributes: ['id', 'qr_code_id', 'item_type', 'reference_folio', 'quantity_initial', 'metadata'],
        include: [{ model: QrCode, as: 'qr_code', attributes: ['qr_code'] }],
        order: [['id', 'ASC']]
      });

      let containers = [];
      if (traceableItems.length > 0) {
        containers = traceableItems.map((item, idx) => ({
          container_number: item.metadata?.container_number || (idx + 1),
          total_containers: item.metadata?.total_containers || traceableItems.length,
          qr_code: item.qr_code?.qr_code || `CONT-${prep.folio}-${idx + 1}`,
          capacity_kg: Number(item.quantity_initial || (prep.total_quantity / traceableItems.length)),
          formula_name: formula ? formula.name : 'Fórmula Extrusión',
          formula_code: formula ? (formula.code || '') : '',
          folio: prep.folio,
          extruder_id: item.metadata?.extruder_id || (prep.to_area_id === 2 ? null : prep.to_area_id)
        }));
      } else if (!isPausedDraft) {
        let destQr = null;
        if (prep.destination_qr_code_id) {
          destQr = await QrCode.findByPk(prep.destination_qr_code_id);
        }
        containers = [{
          container_number: 1,
          total_containers: 1,
          qr_code: destQr ? destQr.qr_code : `CONT-${prep.folio}`,
          capacity_kg: Number(prep.total_quantity || 500),
          formula_name: formula ? formula.name : 'Fórmula Extrusión',
          formula_code: formula ? (formula.code || '') : '',
          folio: prep.folio,
          extruder_id: prep.to_area_id === 2 ? null : prep.to_area_id
        }];
      }

      const assignedExtruderId = containers[0]?.extruder_id || prep.metadata?.mix_draft?.extruder_id || (prep.to_area_id !== 2 ? prep.to_area_id : null);
      const draftInputs = isPausedDraft ? (prep.metadata?.mix_draft?.inputs || []) : [];
      const consumedDraftInputs = isPausedDraft ? await ProcessPreparationInput.findAll({ where: { preparation_id: prep.id }, attributes: ['quantity'] }) : [];
      const reservedDraftInputs = isPausedDraft ? (prep.metadata?.mix_draft?.reservations || []) : [];

      result.push({
        id: prep.id,
        folio: prep.folio,
        formula_id: prep.formula_id,
        formula_name: formula ? formula.name : 'Fórmula Extrusión',
        formula_code: formula ? (formula.code || '') : '',
        total_quantity: isPausedDraft ? 0 : Number(prep.total_quantity || 500),
        status: prep.status,
        extruder_id: assignedExtruderId,
        extruder_name: assignedExtruderId ? `Extrusora ${assignedExtruderId}` : (area ? area.name : 'Piso Extrusión'),
        prepared_at: prep.prepared_at || prep.createdAt,
        notes: prep.notes,
        container_count: isPausedDraft ? Number(prep.metadata?.mix_draft?.container_count || 0) : containers.length,
        containers,
        metadata: isPausedDraft ? prep.metadata : undefined,
        draft_input_count: draftInputs.length,
        draft_consumed_quantity: Number(consumedDraftInputs.reduce((sum, row) => sum + Number(row.quantity || 0), 0).toFixed(3)),
        draft_reserved_quantity: Number(reservedDraftInputs.reduce((sum, row) => sum + Number(row.quantity || 0), 0).toFixed(3)),
      });
    }

    return result;
  }

  /**
   * Recupera la información completa de contenedores de una mezcla a partir de un código QR o Folio
   */
  async getMixContainersByQrOrFolio(identifier) {
    const { ProcessPreparation, Formula, ProcessFormula, TraceableItem, QrCode, ExtruderQueue, TraceabilityEvent } = require('../../../database/models');
    const clean = (identifier || '').trim().toUpperCase();

    if (!clean) {
      throw new Error('Debe proporcionar un código QR o Folio para recuperar los datos.');
    }

    // 1. Buscar si coincide con el QR directo de un TraceableItem
    let qr = await QrCode.findOne({ where: { qr_code: clean }, attributes: ['id', 'qr_code'] });
    let traceable = null;
    if (qr) {
      traceable = await TraceableItem.findOne({
        where: { qr_code_id: qr.id, item_type: 'PREPARED_MIX' },
        attributes: ['id', 'qr_code_id', 'item_type', 'reference_folio', 'quantity_initial', 'quantity_current', 'metadata'],
      });
    }

    let folio = traceable?.reference_folio || clean;

    // 2. Buscar ProcessPreparation por Folio
    const preparationAttributes = ['id', 'folio', 'formula_id', 'to_area_id', 'destination_qr_code_id', 'total_quantity', 'remaining_quantity_kg', 'status', 'notes', 'metadata', 'prepared_at', 'createdAt'];
    let prep = await ProcessPreparation.findOne({ where: { folio }, attributes: preparationAttributes });
    if (!prep && traceable?.metadata?.preparation_id) {
      prep = await ProcessPreparation.findByPk(traceable.metadata.preparation_id, { attributes: preparationAttributes });
    }

    // 3. Si no existe prep, buscar si existe en ExtruderQueue
    if (!prep && !traceable) {
      const queueItem = await ExtruderQueue.findOne({
        where: { consumption_order_qr_id: clean },
        attributes: ['id', 'consumption_order_qr_id', 'extruder_id', 'formula_id', 'status'],
        include: [{ model: Formula, as: 'formula', attributes: ['id', 'name', 'code'] }]
      });

      if (queueItem) {
        return {
          folio: `MIX-${clean}`,
          formula_name: queueItem.formula?.name || 'Fórmula Extrusión',
          formula_code: queueItem.formula?.code || '',
          total_quantity: 500,
          extruder_id: queueItem.extruder_id,
          containers: [{
            container_number: 1,
            total_containers: 1,
            qr_code: queueItem.consumption_order_qr_id,
            capacity_kg: 500,
            formula_name: queueItem.formula?.name || '',
            formula_code: queueItem.formula?.code || '',
            folio: `MIX-${clean}`,
            extruder_id: queueItem.extruder_id
          }]
        };
      }
      throw new Error(`No se encontró registro de mezcla o contenedor con identificador '${identifier}'.`);
    }

    const targetFolio = prep ? prep.folio : folio;
    let formula = null;
    if (prep) {
      formula = await Formula.findByPk(prep.formula_id, { attributes: ['id', 'name', 'code'] });
      if (!formula) formula = await ProcessFormula.findByPk(prep.formula_id, { attributes: ['id', 'name', 'code'] });
    }

    // 4. Obtener todos los contenedores pertenecientes a la mezcla
    const allContainers = await TraceableItem.findAll({
      where: { item_type: 'PREPARED_MIX', reference_folio: targetFolio },
      attributes: ['id', 'qr_code_id', 'item_type', 'reference_folio', 'quantity_initial', 'metadata'],
      include: [{ model: QrCode, as: 'qr_code', attributes: ['qr_code'] }],
      order: [['id', 'ASC']]
    });

    const containerCodes = allContainers.map((item) => item.qr_code?.qr_code).filter(Boolean);
    const queueRows = containerCodes.length ? await ExtruderQueue.findAll({
      where: { consumption_order_qr_id: { [Op.in]: containerCodes } },
      attributes: ['id', 'consumption_order_qr_id', 'extruder_id', 'status', 'created_at'],
      order: [['created_at', 'DESC'], ['id', 'DESC']],
    }) : [];
    const currentQueueByQr = new Map();
    for (const row of queueRows) {
      const key = String(row.consumption_order_qr_id || '').trim().toUpperCase();
      const existing = currentQueueByQr.get(key);
      if (!existing) currentQueueByQr.set(key, row);
    }
    const transferEvents = queueRows.length ? await TraceabilityEvent.findAll({
      where: {
        entity_type: 'ExtruderQueue',
        entity_id: { [Op.in]: [...new Set(queueRows.map((row) => String(row.id)))] },
        event_type: 'TRASLADO_MEZCLA_EXTRUSORA',
      },
      attributes: ['entity_id', 'metadata', 'performed_by', 'createdAt', 'notes'],
      order: [['createdAt', 'ASC']],
    }) : [];
    const transferHistoryByQueue = new Map();
    for (const event of transferEvents) {
      const key = Number(event.entity_id);
      const history = transferHistoryByQueue.get(key) || [];
      history.push({
        from_extruder_id: Number(event.metadata?.from_extruder_id),
        from_extruder_name: event.metadata?.from_extruder_name || null,
        to_extruder_id: Number(event.metadata?.to_extruder_id),
        to_extruder_name: event.metadata?.to_extruder_name || null,
        balance_kg: Number(event.metadata?.balance_kg_at_transfer || 0),
        transferred_at: event.createdAt,
        transferred_by: Number(event.performed_by),
        notes: event.notes || null,
      });
      transferHistoryByQueue.set(key, history);
    }
    const transferHistoryByQr = new Map();
    for (const row of queueRows) {
      const qrKey = String(row.consumption_order_qr_id || '').trim().toUpperCase();
      const history = transferHistoryByQr.get(qrKey) || [];
      history.push(...(transferHistoryByQueue.get(Number(row.id)) || []));
      transferHistoryByQr.set(qrKey, history);
    }
    for (const history of transferHistoryByQr.values()) history.sort((left, right) => new Date(left.transferred_at).getTime() - new Date(right.transferred_at).getTime());

    const containers = allContainers.map((item, idx) => ({
      container_number: item.metadata?.container_number || (idx + 1),
      total_containers: item.metadata?.total_containers || allContainers.length,
      qr_code: item.qr_code?.qr_code || `CONT-${targetFolio}-${idx + 1}`,
      capacity_kg: Number(item.quantity_initial || ((prep?.total_quantity || 500) / allContainers.length)),
      formula_name: formula ? formula.name : 'Fórmula Extrusión',
      formula_code: formula ? (formula.code || '') : '',
      folio: targetFolio,
      extruder_id: currentQueueByQr.get(String(item.qr_code?.qr_code || '').trim().toUpperCase())?.extruder_id
        || item.metadata?.extruder_id
        || (prep?.to_area_id !== 2 ? prep?.to_area_id : null),
      queue_id: currentQueueByQr.get(String(item.qr_code?.qr_code || '').trim().toUpperCase())?.id || null,
      queue_status: currentQueueByQr.get(String(item.qr_code?.qr_code || '').trim().toUpperCase())?.status || null,
      transfer_history: transferHistoryByQr.get(String(item.qr_code?.qr_code || '').trim().toUpperCase()) || [],
    }));

    return {
      folio: targetFolio,
      formula_name: formula ? formula.name : 'Fórmula Extrusión',
      formula_code: formula ? (formula.code || '') : '',
      total_quantity: Number(prep?.total_quantity || containers.reduce((acc, c) => acc + c.capacity_kg, 0) || 500),
      extruder_id: containers[0]?.extruder_id || (prep?.to_area_id !== 2 ? prep?.to_area_id : null),
      containers: containers.length > 0 ? containers : [{
        container_number: 1,
        total_containers: 1,
        qr_code: clean,
        capacity_kg: Number(prep?.total_quantity || 500),
        formula_name: formula ? formula.name : 'Fórmula Extrusión',
        formula_code: formula ? (formula.code || '') : '',
        folio: targetFolio,
        extruder_id: prep?.to_area_id !== 2 ? prep?.to_area_id : null
      }]
    };
  }

  // ==========================================
  // PISO DE EXTRUSIÓN & CONTROL DE COLAS (FASE 2)
  // ==========================================

  /**
   * Cambia la prioridad de una mezcla, pausando la activa y registrando merma de purga.
   */
}

const methods = {};
for (const key of Object.getOwnPropertyNames(ExtrusionMixtureService.prototype)) {
  if (key !== 'constructor') methods[key] = ExtrusionMixtureService.prototype[key];
}

module.exports = methods;
