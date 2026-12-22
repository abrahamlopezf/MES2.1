const { sequelize, ProcessFormula, ProcessFormulaItem, ProcessPreparation, ProcessPreparationInput, WipInventory, QrCode, QrBatch, TraceabilityEvent, TraceabilityMovement, TraceabilityLink, Lote, Area, TraceableItem, Material } = require('../../database/models');
const { allocateBalancedSiloConsumption } = require('./services/siloConsumptionAllocator');
const { planFifoConsumption, EPSILON_KG } = require('./services/siloFifoLedger');
const { getClientFormulaKind, isClientFormulaAllowedOnMachine, selectLeastLoadedMachine } = require('./services/formulaMachinePolicy');
const { fetchQueueOutputSnapshots, persistQueueOutputSnapshot } = require('./services/queueOutputSnapshot.service');
const { getFormulaOutputColorLabel, validateRequestedOutputColor } = require('./services/formulaColorRules');
const { samePreparedQueueBatch, selectNextQueueForBatch, normalizeColor } = require('./services/queueBatchRules');
const { splitQuantityEqually } = require('./services/splitQuantityEqually');
const { getEligibleWipMaterialIds } = require('./services/mixWipEligibility');
const { resolvePtiIngressMeasurement, assertSingleRackForUnknownStandard, resolvePtiRackWeights } = require('./rules/ptiIngressMeasurements');
const { getMachinePtiIngressDestination } = require('./services/ptiDestinationRules');
const { calculateMeasuredRackNetMaterialKg, calculateSpoolNetWeightKg, normalizeRackTransfers, resolvePtiWeightProfile, splitSpoolsByDestination } = require('./rules/ptiWeightProfile');
const { getExtrusionShiftWindow, getShiftDateForInstant, getShiftCodeForInstant, calculateShiftBalance, allocateVarianceByInput, addOperationalScrapInput, calculatePtiOutputEstimate, hasQualifyingShiftActivity } = require('./services/shiftBalance');
const { decryptQrData } = require('../../shared/utils/crypto.utils');
const { canViewCosts } = require('../../shared/security/accessRules');
const { getWholePackageAvailable, prioritizeLegacyLots } = require('../warehouse/consumptionPackageAllocator');
const { getActiveEquivalentMaterialIdsByName } = require('../materials/materialEquivalence');
const { Op } = sequelize.Sequelize;

const domainError = (message, statusCode = 400, code, details) => Object.assign(new Error(message), {
  name: 'DomainError',
  statusCode,
  ...(code ? { code } : {}),
  ...(details ? { details } : {}),
});

const findLatestOpenExtrusionShiftSession = async ({ include } = {}) => {
  const { ExtrusionShiftSession } = require('../../database/models');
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
  const { MaterialTag, Material } = require('../../database/models');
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
  const { ConsumptionOrderItem, ConsumptionOrder, TraceabilityMovement, TraceabilityLink, User, Area, QrCode } = require('../../database/models');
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

class ExtrusionService {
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
    const { Inventory, InventoryMovement, Lote: Lot } = require('../../database/models');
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
      const { Formula, FormulaIngredient } = require('../../database/models');
      let formula = await Formula.findByPk(formula_id, {
        include: [{
          model: FormulaIngredient,
          as: 'ingredients',
          include: [{ model: Material, as: 'material' }, { model: require('../../database/models').Tag, as: 'equivalenceTag' }],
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
        const { PtiProduct } = require('../../database/models');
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
      const { PtiProduct } = require('../../database/models');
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
        const { Extruder, ExtruderQueue } = require('../../database/models');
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
        const { Extruder, ExtruderFormula } = require('../../database/models');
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
          await assertFormulaAllowedOnExtruder(formula, machineId, require('../../database/models'), transaction);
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
      const { Silo, Inventory, InventoryMovement, SiloReceiptLot } = require('../../database/models');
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
        const { ExtruderQueue } = require('../../database/models');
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
    const { Area, Formula, FormulaIngredient, Material, WipInventory, QrCode, Lote, ProcessPreparationInput, ProcessFormula, ProcessFormulaItem } = require('../../database/models');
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
          include: [{ model: Material, as: 'material' }, { model: require('../../database/models').Tag, as: 'equivalenceTag' }]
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

    const { Area, QrCode, WipInventory, Material, Lote, Location } = require('../../database/models');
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
      const { Formula, FormulaIngredient, Extruder } = require('../../database/models');
      const formula = await Formula.findByPk(formula_id, {
        include: [{ model: FormulaIngredient, as: 'ingredients', include: [{ model: Material, as: 'material' }, { model: require('../../database/models').Tag, as: 'equivalenceTag' }] }],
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
        await assertFormulaAllowedOnExtruder(formula, Number(extruder_id), require('../../database/models'), transaction);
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
    const { Formula } = require('../../database/models');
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
    const { Formula, ProcessFormula } = require('../../database/models');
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
    const { Area, Formula, ProcessFormula } = require('../../database/models');
    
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
    const { ProcessPreparation, Formula, ProcessFormula, TraceableItem, QrCode, Area } = require('../../database/models');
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
    const { ProcessPreparation, Formula, ProcessFormula, TraceableItem, QrCode, ExtruderQueue, TraceabilityEvent } = require('../../database/models');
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
  async switchQueuePriority({ extruder_id, target_queue_id, queue_id, scanned_qr, prioritize_formula_id, purge_percentage, purge_weight_kg, remnant_weight_kg, scrap_items = [], shift_code, shift_session_id, notes, remaining_mix_disposition, userId }) {
    const targetId = Number(target_queue_id || queue_id);
    if (!targetId) {
      const error = new Error('ID de la mezcla en cola a priorizar es obligatorio.');
      error.statusCode = 400;
      throw error;
    }

    const { ExtruderQueue, Formula, FormulaIngredient, Material, ExtrusionScrapLog, ExtrusionTransition, Extruder, PtiProduct, Lote, ProcessPreparation } = require('../../database/models');

    return await sequelize.transaction(async (t) => {
      // 1. Encontrar la mezcla que se quiere priorizar
      const targetQueue = await ExtruderQueue.findByPk(targetId, {
        transaction: t,
        lock: t.LOCK.UPDATE
      });

      if (!targetQueue) {
        const error = new Error(`Elemento de cola #${targetId} no encontrado.`);
        error.statusCode = 404;
        throw error;
      }
      const targetWasActive = targetQueue.status === 'ACTIVA';
      const targetPreviousStatus = targetQueue.status;
      if (!shift_session_id) throw Object.assign(new Error('Se requiere un turno operativo abierto para priorizar una mezcla.'), { statusCode: 409 });
      targetQueue.shift_session_id = Number(shift_session_id);
      if (!['EN_ESPERA', 'PAUSADA', 'ACTIVA'].includes(targetQueue.status)) {
        const error = new Error(`No se puede activar una mezcla en estado ${targetQueue.status}.`);
        error.statusCode = 409;
        throw error;
      }
      this.validatePausedQueueScan(targetQueue, scanned_qr);

      const formula = await Formula.findByPk(targetQueue.formula_id, {
        include: [
          { model: FormulaIngredient, as: 'ingredients', include: [{ model: Material, as: 'material' }] },
          { model: PtiProduct, as: 'ptiProducts', attributes: ['id', 'code', 'name', 'color', 'formula_id', 'is_active'] },
        ],
        transaction: t
      });

      const machineId = Number(extruder_id || targetQueue.extruder_id);
      const targetExtruder = await Extruder.findByPk(machineId, { transaction: t });
      if (!targetExtruder || !targetExtruder.is_active) {
        const error = new Error(`Máquina ID ${machineId} no válida o inactiva en el piso de producción.`);
        error.statusCode = 400;
        throw error;
      }
      if (Number(targetQueue.extruder_id) !== machineId) {
        const error = new Error('La mezcla seleccionada pertenece a otra extrusora.');
        error.statusCode = 400;
        throw error;
      }

      // In group mode the selected QR must be the first waiting container for
      // that formula. This keeps the transition and scrap tied to the real
      // front container while the remaining formula entries move as a block.
      let formulaGroupWaiting = [];
      if (prioritize_formula_id != null) {
        const formulaId = Number(prioritize_formula_id);
        if (!Number.isInteger(formulaId) || formulaId !== Number(targetQueue.formula_id) || targetQueue.status !== 'EN_ESPERA') {
          const error = new Error('La fórmula seleccionada ya no coincide con el primer contenedor en espera. Actualiza la cola e inténtalo de nuevo.');
          error.statusCode = 409;
          throw error;
        }

        const allWaiting = await ExtruderQueue.findAll({
          where: { extruder_id: machineId, status: 'EN_ESPERA' },
          order: [['priority', 'DESC'], ['created_at', 'ASC'], ['id', 'ASC']],
          transaction: t,
          lock: t.LOCK.UPDATE
        });
        const snapshots = await fetchQueueOutputSnapshots(sequelize, allWaiting.map((entry) => entry.id), t);
        for (const entry of allWaiting) {
          const snapshot = snapshots.get(Number(entry.id));
          if (snapshot) Object.assign(entry, snapshot);
        }
        const targetSnapshot = snapshots.get(Number(targetQueue.id));
        if (targetSnapshot) Object.assign(targetQueue, targetSnapshot);
        formulaGroupWaiting = allWaiting.filter((entry) => samePreparedQueueBatch(entry, targetQueue));
        if (!formulaGroupWaiting.length) formulaGroupWaiting = [targetQueue];
        if (!formulaGroupWaiting.length || Number(formulaGroupWaiting[0].id) !== Number(targetQueue.id)) {
          const error = new Error('La cola de esta fórmula cambió. Actualiza la vista antes de priorizar el grupo.');
          error.statusCode = 409;
          throw error;
        }
      }

      // Validar reglas del catálogo incluso si existen matrices de compatibilidad antiguas.
      await assertFormulaAllowedOnExtruder(formula, machineId, require('../../database/models'), t, { existingQueueId: targetQueue.id });

      // 3. Buscar si hay una mezcla actualmente ACTIVA en esa extrusora
      const currentActive = await ExtruderQueue.findOne({
        where: {
          extruder_id: machineId,
          shift_session_id: Number(shift_session_id) || null,
          status: 'ACTIVA'
        },
        transaction: t,
        lock: t.LOCK.UPDATE
      });

      const queueOutputSnapshots = await fetchQueueOutputSnapshots(sequelize, [currentActive?.id, targetQueue.id], t);
      if (currentActive && queueOutputSnapshots.has(Number(currentActive.id))) {
        Object.assign(currentActive, queueOutputSnapshots.get(Number(currentActive.id)));
      }
      if (queueOutputSnapshots.has(Number(targetQueue.id))) {
        Object.assign(targetQueue, queueOutputSnapshots.get(Number(targetQueue.id)));
      }

      if (currentActive && currentActive.id !== targetQueue.id && samePreparedQueueBatch(currentActive, targetQueue)) {
        throw Object.assign(new Error('Este contenedor pertenece a la mezcla dividida que ya está activa; el sistema continuará con él automáticamente.'), { statusCode: 409 });
      }

      let transition = null;
      let displacedContainerDisposition = null;
      const scrapLogs = [];
      const releasedWipTraceableIds = [];

      // 4. Una transición puede registrarse sin pesar merma en ese momento.
      // El pesaje clasificado se concilia al cierre del turno.
      if (currentActive && currentActive.id !== targetQueue.id) {
        if (purge_percentage == null) {
          throw Object.assign(new Error('Confirma el porcentaje de purgante antes de interrumpir la mezcla activa.'), { statusCode: 400 });
        }
        const purgePercentage = purge_percentage == null ? null : Number(purge_percentage);
        if (purgePercentage !== null && (!Number.isFinite(purgePercentage) || purgePercentage < 0 || purgePercentage > 100)) {
          throw Object.assign(new Error('El porcentaje de purgante debe estar entre 0 y 100.'), { statusCode: 400 });
        }
        const previousFormula = await Formula.findByPk(currentActive.formula_id, {
          include: [{ model: PtiProduct, as: 'ptiProducts', attributes: ['id', 'code', 'name', 'color', 'formula_id', 'is_active'] }],
          transaction: t,
        });
        const [previousPreparation, targetPreparation] = await Promise.all([
          currentActive.process_preparation_id
            ? ProcessPreparation.findByPk(currentActive.process_preparation_id, { transaction: t, lock: t.LOCK.UPDATE })
            : null,
          targetQueue.process_preparation_id
            ? ProcessPreparation.findByPk(targetQueue.process_preparation_id, { transaction: t, lock: t.LOCK.UPDATE })
            : null,
        ]);
        const previousContainerTraceable = await this.getPreparedMixTraceableItem(currentActive.consumption_order_qr_id, t, true);
        const priorBatchQueues = currentActive.process_preparation_id
          ? await ExtruderQueue.findAll({
            where: { process_preparation_id: currentActive.process_preparation_id, extruder_id: machineId, status: ['ACTIVA', 'EN_ESPERA', 'PAUSADA'] },
            transaction: t,
            lock: t.LOCK.UPDATE,
          })
          : [currentActive];
        const expectedRemainingKg = previousContainerTraceable?.quantity_current != null
          ? Number(previousContainerTraceable.quantity_current)
          : priorBatchQueues.length === 1 ? Number(previousPreparation?.remaining_quantity_kg || 0) : 0;
        const { validateTransitionWeighings } = require('./services/shiftPolicy');
        const weighing = validateTransitionWeighings({ purgeWeightKg: purge_weight_kg, expectedRemnantKg: expectedRemainingKg, remnantWeightKg: remnant_weight_kg });
        if (weighing.error) throw Object.assign(new Error(weighing.error), { statusCode: 400 });
        const measuredRemnantKg = weighing.remnantWeightKg;
        const displacedRemainingKg = Number(measuredRemnantKg || 0);
        const disposition = String(remaining_mix_disposition || '').trim().toUpperCase();
        displacedContainerDisposition = displacedRemainingKg > 0.001 ? disposition : null;
        if (displacedRemainingKg > 0.001 && !['WIP', 'SCRAP_ESPECIAL'].includes(disposition)) {
          throw Object.assign(new Error(`La mezcla activa conserva ${displacedRemainingKg.toFixed(3)} kg. Indica si se guardará en WIP o se registrará como scrap especial.`), { statusCode: 400 });
        }

        const measuredPurgeKg = weighing.purgeWeightKg;
        const transitionNotes = [
          notes,
          purgePercentage == null ? null : `Purgante utilizado: ${purgePercentage}%.`,
          `Purgante pesado: ${measuredPurgeKg.toFixed(3)} kg.`,
          expectedRemainingKg > 0.001 ? `Remanente pesado: ${displacedRemainingKg.toFixed(3)} kg (saldo digital previo: ${expectedRemainingKg.toFixed(3)} kg).` : null,
          displacedRemainingKg > 0.001 ? `Saldo desplazado ${displacedRemainingKg.toFixed(3)} kg: ${disposition === 'WIP' ? 'liberado al WIP para encolarlo posteriormente' : 'registrado como scrap especial'}.` : null,
        ].filter(Boolean).join(' | ') || null;
        transition = await ExtrusionTransition.create({
          extruder_id: machineId,
          from_queue_id: currentActive.id,
          to_queue_id: targetQueue.id,
          from_mixture_qr: currentActive.consumption_order_qr_id,
          to_mixture_qr: targetQueue.consumption_order_qr_id,
          shift_code: shift_code || 'TURNO_1',
          shift_session_id: Number(shift_session_id),
          purge_weight_kg: measuredPurgeKg,
          purge_weighed_by: userId || null,
          purge_weighed_at: new Date(),
          remnant_weight_kg: expectedRemainingKg > 0.001 ? displacedRemainingKg : null,
          remnant_weighed_by: expectedRemainingKg > 0.001 ? (userId || null) : null,
          remnant_weighed_at: expectedRemainingKg > 0.001 ? new Date() : null,
          started_by: userId || null,
          notes: transitionNotes,
        }, { transaction: t });

        // El peso físico sustituye el saldo del contenedor liberado. Ajustar la
        // preparación por la diferencia evita dejar kilos fantasma en el WIP.
        if (expectedRemainingKg > displacedRemainingKg && previousPreparation?.remaining_quantity_kg != null) {
          previousPreparation.remaining_quantity_kg = Math.max(0, Number((Number(previousPreparation.remaining_quantity_kg) - (expectedRemainingKg - displacedRemainingKg)).toFixed(3)));
          await previousPreparation.save({ transaction: t });
        }

        for (const batchQueue of priorBatchQueues) {
          if (Number(batchQueue.id) === Number(currentActive.id) && expectedRemainingKg > 0.001 && displacedRemainingKg <= 0.001) {
            batchQueue.status = 'COMPLETADA';
            batchQueue.notes = [batchQueue.notes, 'Contenedor cerrado: pesaje confirmó remanente de 0 kg.'].filter(Boolean).join(' | ');
            if (previousContainerTraceable) {
              previousContainerTraceable.quantity_current = 0;
              previousContainerTraceable.status = 'CONSUMIDO';
              previousContainerTraceable.updated_by = userId || null;
              await previousContainerTraceable.save({ transaction: t });
            }
          } else if (displacedRemainingKg > 0.001 && disposition === 'WIP') {
            batchQueue.status = 'CANCELADA';
            batchQueue.notes = [batchQueue.notes, 'Lote de mezcla liberado a WIP al priorizar otra mezcla; se puede reencolar por QR.'].filter(Boolean).join(' | ');
            await batchQueue.save({ transaction: t });
            const trackedContainer = Number(batchQueue.id) === Number(currentActive.id)
              ? previousContainerTraceable
              : await this.getPreparedMixTraceableItem(batchQueue.consumption_order_qr_id, t, true);
            if (Number(batchQueue.id) === Number(currentActive.id) && trackedContainer) {
              trackedContainer.quantity_current = displacedRemainingKg;
              if (displacedRemainingKg <= 0.001) trackedContainer.status = 'CONSUMIDO';
              await trackedContainer.save({ transaction: t });
            }
            if (trackedContainer && Number(trackedContainer.quantity_current) > 0.001) {
              const releasedKg = Number(trackedContainer.quantity_current);
              const previousTraceableStatus = trackedContainer.status;
              trackedContainer.status = 'DISPONIBLE';
              trackedContainer.updated_by = userId || null;
              await trackedContainer.save({ transaction: t });
              releasedWipTraceableIds.push(Number(trackedContainer.id));
              await TraceabilityEvent.create({
                qr_code_id: trackedContainer.qr_code_id,
                event_type: 'LIBERACION_A_WIP',
                entity_type: 'ExtruderQueue',
                entity_id: String(batchQueue.id),
                from_status: previousTraceableStatus,
                to_status: 'DISPONIBLE',
                performed_by: userId || null,
                notes: 'Mezcla liberada a WIP para encolarse después por QR.',
                metadata: { quantity_kg: releasedKg, process_preparation_id: currentActive.process_preparation_id || null },
              }, { transaction: t });
            }
          } else if (displacedRemainingKg > 0.001 && Number(batchQueue.id) === Number(currentActive.id) && disposition === 'SCRAP_ESPECIAL') {
            batchQueue.status = 'COMPLETADA';
            batchQueue.notes = [batchQueue.notes, 'Saldo del contenedor registrado como scrap especial al cambiar de mezcla.'].filter(Boolean).join(' | ');
          } else if (batchQueue.status !== 'PAUSADA') {
            batchQueue.status = 'PAUSADA';
          }
          await batchQueue.save({ transaction: t });
        }

        if (displacedRemainingKg > 0.001 && disposition === 'SCRAP_ESPECIAL') {
          const previousCost = Number(previousPreparation?.transformed_cost_per_kg);
          const scrap = await ExtrusionScrapLog.create({
            extruder_id: machineId,
            transition_id: transition.id,
            from_mixture_qr_id: currentActive.consumption_order_qr_id,
            to_mixture_qr_id: null,
            scrap_weight_kg: displacedRemainingKg,
            estimated_weight_kg: displacedRemainingKg,
            actual_weight_kg: displacedRemainingKg,
            reason: 'SCRAP_ESPECIAL_POR_CAMBIO_DE_MEZCLA',
            category: 'SCRAP_ESPECIAL',
            color: currentActive.output_pti_color || null,
            shift_code: shift_code || 'TURNO_1',
            shift_session_id: Number(shift_session_id) || currentActive.shift_session_id || null,
            mixture_consumption_applied: true,
            actual_weight_method: 'PESAJE_DIRECTO',
            valuation_unit_cost: Number.isFinite(previousCost) && previousCost > 0 ? previousCost : null,
            valuation_total_cost: Number.isFinite(previousCost) && previousCost > 0 ? Number((displacedRemainingKg * previousCost).toFixed(4)) : null,
            valuation_status: Number.isFinite(previousCost) && previousCost > 0 ? 'VALUADO' : 'PENDIENTE_COSTO',
            weighed_by: userId || null,
            weighed_at: new Date(),
            notes: `El supervisor decidió disponer como scrap especial el remanente pesado (${displacedRemainingKg.toFixed(3)} kg); saldo digital previo ${expectedRemainingKg.toFixed(3)} kg.`,
            logged_by: userId || null,
          }, { transaction: t });
          const debits = await this.getScrapMixtureDebits(scrap, displacedRemainingKg, t);
          await this.applyPreparationDebitDelta([], debits, t);
          if (previousContainerTraceable) {
            previousContainerTraceable.quantity_current = 0;
            previousContainerTraceable.status = 'CONSUMIDO';
            previousContainerTraceable.updated_by = userId || null;
            await previousContainerTraceable.save({ transaction: t });
          }
          scrapLogs.push(scrap);
        }
        const formulaColors = (formulaRecord) => [...new Set((formulaRecord?.ptiProducts || []).filter((pti) => pti.is_active && pti.color).map((pti) => String(pti.color).trim()).filter(Boolean))];
        const previousColors = currentActive.output_pti_color
          ? [String(currentActive.output_pti_color).trim()]
          : formulaColors(previousFormula);
        const nextColors = targetQueue.output_pti_color
          ? [String(targetQueue.output_pti_color).trim()]
          : formulaColors(formula);

        // La estimación del purgante toma el saldo del contenedor entrante; una
        // preparación dividida comparte saldo global, no debe multiplicar el estimado.
        // El valor real sigue pendiente hasta el pesaje de merma al cierre de turno.
        const targetContainerTraceable = await this.getPreparedMixTraceableItem(targetQueue.consumption_order_qr_id, t, true);
        const newMixBalanceKg = Number(targetContainerTraceable?.quantity_current ?? targetPreparation?.remaining_quantity_kg ?? 0);
        const estimatedPurgeKg = purgePercentage == null
          ? 0
          : Number((newMixBalanceKg * purgePercentage / 100).toFixed(3));
        const transitionScrapItems = [...scrap_items];
        if (estimatedPurgeKg > 0) {
          transitionScrapItems.push({
            category: 'MEZCLA_NUEVA',
            estimated_weight_kg: estimatedPurgeKg,
            color: nextColors.join(', ') || null,
            reason: 'PURGA_TRANSICION_ESTIMADA',
            notes: `Estimación automática: saldo de mezcla nueva (${newMixBalanceKg.toFixed(3)} kg) × ${purgePercentage}%. Se confirmará al pesar merma por color al cierre del turno.`,
          });
        }

        for (const item of transitionScrapItems) {
          const estimatedWeight = Number(item.estimated_weight_kg ?? item.scrap_weight_kg ?? item.actual_weight_kg);
          const actualWeight = item.actual_weight_kg == null ? null : Number(item.actual_weight_kg);
          if (!['MEZCLA_ANTERIOR', 'MEZCLA_NUEVA', 'MEZCLA_MIXTA', 'MATERIAL_PURGA', 'SCRAP_ESPECIAL'].includes(item.category)) {
            throw Object.assign(new Error('Selecciona un origen válido para cada componente de merma de transición.'), { statusCode: 400 });
          }
          if ((!Number.isFinite(estimatedWeight) || estimatedWeight <= 0) && (!Number.isFinite(actualWeight) || actualWeight <= 0)) {
            const error = new Error('Cada componente de scrap requiere un peso estimado o real mayor a cero.');
            error.statusCode = 400;
            throw error;
          }
          const fromShare = item.from_mix_share == null ? null : Number(item.from_mix_share);
          const toShare = item.to_mix_share == null ? null : Number(item.to_mix_share);
          if ((fromShare !== null && (fromShare < 0 || fromShare > 100)) || (toShare !== null && (toShare < 0 || toShare > 100))) {
            const error = new Error('La proporción de cada mezcla debe estar entre 0 y 100%.');
            error.statusCode = 400;
            throw error;
          }
          if (item.category === 'MEZCLA_MIXTA' && (fromShare === null || toShare === null || fromShare <= 0 || toShare <= 0 || Math.abs(fromShare + toShare - 100) > 0.01)) {
            const error = new Error('Indica una proporción estimada mayor a cero para ambas mezclas; deben sumar 100%.');
            error.statusCode = 400;
            throw error;
          }
          let purgeLote = null;
          if (item.category === 'MATERIAL_PURGA') {
            if (!item.source_material_id || !item.source_lote_id) {
              throw Object.assign(new Error('La merma de material de purga requiere seleccionar el material y su lote.'), { statusCode: 400 });
            }
            purgeLote = await Lote.findOne({
              where: { id: item.source_lote_id, material_id: item.source_material_id, is_active: true, is_frozen: false },
              transaction: t,
              lock: t.LOCK.UPDATE,
            });
            if (!purgeLote) throw Object.assign(new Error('El lote de material de purga no existe, está inactivo o pertenece a otro material.'), { statusCode: 409 });
          }

          const previousMixCostPerKg = Number(previousPreparation?.transformed_cost_per_kg);
          const nextMixCostPerKg = Number(targetPreparation?.transformed_cost_per_kg);
          let scrapUnitCost = null;
          if (item.category === 'MATERIAL_PURGA') {
            scrapUnitCost = purgeLote?.unit_cost == null ? null : Number(purgeLote.unit_cost);
          } else if (['MEZCLA_ANTERIOR', 'SCRAP_ESPECIAL'].includes(item.category) && Number.isFinite(previousMixCostPerKg) && previousMixCostPerKg > 0) {
            scrapUnitCost = previousMixCostPerKg;
          } else if (item.category === 'MEZCLA_NUEVA' && Number.isFinite(nextMixCostPerKg) && nextMixCostPerKg > 0) {
            scrapUnitCost = nextMixCostPerKg;
          } else if (item.category === 'MEZCLA_MIXTA'
            && Number.isFinite(previousMixCostPerKg) && previousMixCostPerKg > 0
            && Number.isFinite(nextMixCostPerKg) && nextMixCostPerKg > 0) {
            scrapUnitCost = Number(((previousMixCostPerKg * fromShare + nextMixCostPerKg * toShare) / 100).toFixed(6));
          }
          const weighedScrapKg = actualWeight ?? estimatedWeight;
          const scrapValuationStatus = actualWeight == null
            ? (scrapUnitCost == null ? 'PENDIENTE_COSTO' : 'PENDIENTE_PESAJE')
            : (scrapUnitCost == null ? 'PENDIENTE_COSTO' : 'VALUADO');

          const log = await ExtrusionScrapLog.create({
            extruder_id: machineId,
            transition_id: transition.id,
            from_mixture_qr_id: currentActive.consumption_order_qr_id,
            to_mixture_qr_id: targetQueue.consumption_order_qr_id,
            scrap_weight_kg: actualWeight ?? estimatedWeight,
            estimated_weight_kg: Number.isFinite(estimatedWeight) ? estimatedWeight : null,
            actual_weight_kg: actualWeight,
            reason: item.reason || item.category || 'PURGA_TRANSICION',
            category: item.category || 'MEZCLA_MIXTA',
            color: item.color || (item.category === 'MEZCLA_ANTERIOR'
              ? (previousColors.join(', ') || null)
              : item.category === 'MEZCLA_NUEVA'
                ? (nextColors.join(', ') || null)
                : item.category === 'MEZCLA_MIXTA'
                  ? `Anterior: ${previousColors.join(', ') || 'color no definido'} → Nueva: ${nextColors.join(', ') || 'color no definido'}`
                  : null),
            source_material_id: item.source_material_id || null,
            source_lote_id: item.source_lote_id || null,
            from_mix_share: fromShare,
            to_mix_share: toShare,
            shift_code: shift_code || 'TURNO_1',
            shift_session_id: Number(shift_session_id) || currentActive.shift_session_id || null,
            actual_weight_method: actualWeight == null ? 'ESTIMADO_POR_EVENTO' : 'PESAJE_DIRECTO',
            valuation_unit_cost: scrapUnitCost,
            valuation_total_cost: scrapUnitCost == null ? null : Number((weighedScrapKg * scrapUnitCost).toFixed(4)),
            valuation_status: scrapValuationStatus,
            weighed_by: actualWeight === null ? null : (userId || null),
            weighed_at: actualWeight === null ? null : new Date(),
            notes: item.notes || notes || null,
            logged_by: userId || null,
          }, { transaction: t });
          const estimatedDebits = await this.getScrapMixtureDebits(log, actualWeight ?? estimatedWeight, t);
          await this.applyPreparationDebitDelta([], estimatedDebits, t);
          log.mixture_consumption_applied = estimatedDebits.length > 0;
          await log.save({ transaction: t });
          if (item.category === 'MATERIAL_PURGA') {
            await this.reconcilePurgeMaterialStock({
              loteId: purgeLote.id,
              quantityDelta: actualWeight ?? estimatedWeight,
              userId,
              transaction: t,
              reason: `Purga en transición ${transition.id}`,
            });
          }
          scrapLogs.push(log);
        }
      } else if (currentActive?.id === targetQueue.id) {
        return { message: 'La mezcla ya está activa.', active_queue: currentActive, paused_queue: null, transition: null, scrap_logged: [] };
      } else {
        targetQueue.status = 'ACTIVA';
      }

      // Transition scrap debits can touch a released QR later in this method.
      // Restore WIP status after those debits while preserving the final balance.
      const { TraceableItem } = require('../../database/models');
      for (const traceableId of releasedWipTraceableIds) {
        const released = await TraceableItem.findByPk(traceableId, { transaction: t, lock: t.LOCK.UPDATE });
        if (released && Number(released.quantity_current) > 0.001) {
          released.status = 'DISPONIBLE';
          released.updated_by = userId || null;
          await released.save({ transaction: t });
        }
      }

      // 5. Iniciar la nueva mezcla con la más alta prioridad
      const maxPriority = (await ExtruderQueue.max('priority', { where: { extruder_id: machineId }, transaction: t })) || 0;
      targetQueue.status = 'ACTIVA';
      targetQueue.shift_session_id = Number(shift_session_id);
      targetQueue.priority = Number(maxPriority) + (formulaGroupWaiting.length || 1);
      await targetQueue.save({ transaction: t });
      if (!targetWasActive) await this.recordExtrusionQueueLoadEvent(targetQueue, t, userId, 'ACTIVACION_MANUAL', targetPreviousStatus);

      if (targetQueue.status === 'ACTIVA' && targetQueue.process_preparation_id) {
        const pausedSiblings = await ExtruderQueue.findAll({
          where: { process_preparation_id: targetQueue.process_preparation_id, extruder_id: machineId, status: 'PAUSADA' },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        for (const sibling of pausedSiblings) {
          if (Number(sibling.id) === Number(targetQueue.id)) continue;
          sibling.status = 'EN_ESPERA';
          sibling.shift_session_id = Number(shift_session_id);
          await sibling.save({ transaction: t });
        }
      }

      if (formulaGroupWaiting.length > 1) {
        // Keep the group's existing order immediately behind its new active
        // front. Other formulas' priorities and all sibling statuses/QRs stay
        // unchanged; only the selected formula block is reprioritized.
        for (let index = 1; index < formulaGroupWaiting.length; index += 1) {
          const sibling = formulaGroupWaiting[index];
          sibling.priority = Number(targetQueue.priority) - index;
          await sibling.save({ transaction: t });
        }
      }

      return {
        message: 'Mezcla activada y priorizada con éxito.',
        active_queue: targetQueue,
        paused_queue: currentActive && currentActive.id !== targetQueue.id ? currentActive : null,
        displaced_container_disposition: displacedContainerDisposition,
        transition,
        scrap_logged: scrapLogs,
      };
    });
  }

  /**
   * Valida el escaneo del QR del Rack y de la mezcla/PTI e ingresa material con Backflushing.
   * Puntos 5, 6, 7: Soporta ingreso directo por piezas o cálculo por peso de báscula y valorización.
   */
  async getPreparedMixTraceableItem(mixtureQr, transaction, lock = false) {
    if (!mixtureQr) return null;
    const { QrCode, TraceableItem } = require('../../database/models');
    const qr = await QrCode.findOne({ where: { qr_code: mixtureQr }, transaction });
    if (!qr) return null;
    return TraceableItem.findOne({
      where: { qr_code_id: qr.id, item_type: 'PREPARED_MIX' },
      transaction,
      ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
    });
  }

  async recordExtrusionQueueLoadEvent(queue, transaction, userId, source, previousStatus = 'EN_ESPERA') {
    if (!queue || !Number(userId)) return null;
    const { QrCode, TraceabilityEvent } = require('../../database/models');
    const qr = await QrCode.findOne({ where: { qr_code: queue.consumption_order_qr_id }, transaction });
    if (!qr) return null;
    return TraceabilityEvent.create({
      qr_code_id: qr.id,
      event_type: 'MEZCLA_CARGADA_EXTRUSORA',
      entity_type: 'ExtruderQueue',
      entity_id: String(queue.id),
      from_status: previousStatus || 'EN_ESPERA',
      to_status: 'ACTIVA',
      performed_by: Number(userId),
      notes: source === 'AVANCE_AUTOMATICO'
        ? 'Mezcla activada automáticamente al concluir el contenedor anterior.'
        : 'Mezcla activada en la extrusora.',
      metadata: {
        queue_id: Number(queue.id),
        extruder_id: Number(queue.extruder_id),
        shift_session_id: Number(queue.shift_session_id) || null,
        process_preparation_id: Number(queue.process_preparation_id) || null,
        mixture_qr: queue.consumption_order_qr_id,
        formula_id: Number(queue.formula_id) || null,
        loaded_kg_snapshot: Number(queue.mixture_balance_initial_kg || 0),
        source,
      },
    }, { transaction });
  }

  async completeQueueIfDepleted(queue, preparation, containerTraceable, transaction, userId) {
    if (!queue || queue.status === 'COMPLETADA') return { completed: false, reason: 'ALREADY_COMPLETED' };
    if (!containerTraceable && preparation?.id) {
      const { ExtruderQueue } = require('../../database/models');
      const siblings = await ExtruderQueue.count({ where: { process_preparation_id: preparation.id }, transaction });
      if (siblings > 1) return { completed: false, reason: 'PREPARATION_HAS_OTHER_CONTAINERS' };
    }
    const remainingKg = containerTraceable
      ? Number(containerTraceable.quantity_current)
      : preparation?.remaining_quantity_kg == null ? null : Number(preparation.remaining_quantity_kg);
    if (remainingKg == null || remainingKg > 0.001) return { completed: false, reason: 'MIX_REMAINS' };

    const { Op } = require('sequelize');
    const { ExtrusionScrapLog } = require('../../database/models');
    const pendingScrap = await ExtrusionScrapLog.count({
      where: {
        actual_weight_kg: null,
        [Op.or]: [
          { from_mixture_qr_id: queue.consumption_order_qr_id },
          { to_mixture_qr_id: queue.consumption_order_qr_id },
        ],
      },
      transaction,
    });
    if (pendingScrap > 0) return { completed: false, reason: 'SCRAP_WEIGHING_PENDING' };

    queue.status = 'COMPLETADA';
    await queue.save({ transaction });
    if (containerTraceable && containerTraceable.status !== 'FINALIZADO') {
      containerTraceable.status = 'FINALIZADO';
      await containerTraceable.save({ transaction });
    }

    const { ExtruderQueue } = require('../../database/models');
    const anotherActiveQueue = await ExtruderQueue.findOne({
      where: { extruder_id: queue.extruder_id, status: 'ACTIVA' },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    let nextQueue = null;
    if (!anotherActiveQueue) {
      const waiting = await ExtruderQueue.findAll({
        where: { extruder_id: queue.extruder_id, status: 'EN_ESPERA' },
        order: [['priority', 'DESC'], ['created_at', 'ASC'], ['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const snapshots = await fetchQueueOutputSnapshots(sequelize, waiting.map((candidate) => candidate.id), transaction);
      for (const candidate of waiting) {
        const snapshot = snapshots.get(Number(candidate.id));
        if (snapshot) Object.assign(candidate, snapshot);
      }
      nextQueue = preparation?.id ? selectNextQueueForBatch(waiting, queue) : null;
      if (nextQueue) {
        nextQueue.status = 'ACTIVA';
        await nextQueue.save({ transaction });
        await this.recordExtrusionQueueLoadEvent(nextQueue, transaction, userId, 'AVANCE_AUTOMATICO');
      }
    }

    return { completed: true, completed_queue: queue, next_queue: nextQueue };
  }

  async scanRackPti({
    rack_qr,
    extruder_id,
    pti_material_id,
    quantity,
    weight_kg,
    unit_weight_kg,
    unit_price,
    mixture_qr,
    scrap_weight_kg = 0,
    estimated_scrap_weight_kg,
    scrap_reason = 'DESPERDICIO_OPERATIVO',
    scrap_category = 'OPERATIVA',
    scrap_color,
    shift_code,
    new_rack_qr_codes = [],
    notes,
    userId,
    shift_session_id
  }) {
    let pieces = Number(quantity);
    const scaleWeight = Number(weight_kg);

    const ptiId = Number(pti_material_id);
    if (!ptiId) {
      const error = new Error('ID de tipo de PTI es obligatorio.');
      error.statusCode = 400;
      throw error;
    }

    const { PtiRack, QrCode, Material, Formula, FormulaIngredient, ExtruderQueue, Extruder, Lote, ProcessPreparation, ExtrusionProductionEntry, ExtrusionScrapLog, Area, PtiProduct } = require('../../database/models');
    const consumptionService = require('./services/consumption.service');

    return await sequelize.transaction(async (t) => {
      // El operador selecciona la extrusora, no necesita volver a escanear el
      // QR del contenedor. La cola activa en BD es la fuente de verdad.
      if (extruder_id != null && Number.isInteger(Number(extruder_id)) && Number(extruder_id) > 0) {
        const activeForExtruder = await ExtruderQueue.findAll({
          where: { extruder_id: Number(extruder_id), status: 'ACTIVA' },
          order: [['id', 'ASC']],
          transaction: t,
          lock: { level: t.LOCK.UPDATE, of: ExtruderQueue },
        });
        if (activeForExtruder.length === 0) {
          throw Object.assign(new Error(`La Extrusora ${extruder_id} no tiene un contenedor activo. Selecciona una extrusora en producción.`), { statusCode: 409 });
        }
        if (activeForExtruder.length > 1) {
          throw Object.assign(new Error(`La Extrusora ${extruder_id} tiene más de un contenedor marcado como activo. Corrige la cola antes de registrar PTI.`), { statusCode: 409 });
        }
        mixture_qr = activeForExtruder[0].consumption_order_qr_id;
      }
      if (!mixture_qr) {
        const error = new Error('Selecciona la extrusora con una mezcla activa para atribuir la producción.');
        error.statusCode = 400;
        throw error;
      }

      const queueItem = await ExtruderQueue.findOne({
        where: { consumption_order_qr_id: mixture_qr },
        include: [{ model: Formula, as: 'formula', include: [{ model: FormulaIngredient, as: 'ingredients', include: [{ model: Material, as: 'material' }] }] }],
        transaction: t,
        // Lock only the queue row; the optional Formula LEFT JOIN is nullable.
        lock: { level: t.LOCK.UPDATE, of: ExtruderQueue },
      });
      if (!queueItem) {
        const error = new Error(`El QR de mezcla ${mixture_qr} no está asociado a una corrida de Extrusión.`);
        error.statusCode = 404;
        throw error;
      }
      if (extruder_id != null && Number(queueItem.extruder_id) !== Number(extruder_id)) {
        throw Object.assign(new Error('El contenedor activo no corresponde a la extrusora seleccionada.'), { statusCode: 409 });
      }
      if (!shift_session_id || (queueItem.shift_session_id && Number(queueItem.shift_session_id) !== Number(shift_session_id))) {
        throw Object.assign(new Error('La mezcla no pertenece al turno operativo activo.'), { statusCode: 409 });
      }
      queueItem.shift_session_id = Number(shift_session_id);
      await queueItem.save({ transaction: t });
      const queueOutputSnapshots = await fetchQueueOutputSnapshots(sequelize, [queueItem.id], t);
      if (queueOutputSnapshots.has(Number(queueItem.id))) {
        Object.assign(queueItem, queueOutputSnapshots.get(Number(queueItem.id)));
      }
      if (queueItem.status !== 'ACTIVA') {
        const error = new Error(`La mezcla ${mixture_qr} no está activa; no se puede registrar producción con una mezcla en estado ${queueItem.status}.`);
        error.statusCode = 409;
        throw error;
      }
      const effectiveExtruderId = Number(queueItem.extruder_id);
      const extruderMachine = await Extruder.findByPk(effectiveExtruderId, { transaction: t });
      const machineCodeNumber = String(extruderMachine?.code || '').match(/(\d+)$/)?.[1];
      const effectiveExtruderNumber = Number(machineCodeNumber || effectiveExtruderId);

      // El QR identifica y conserva la trazabilidad del rack, pero el operador
      // no necesita escanearlo: si no se envía rack_qr, la asignación es automática.
      let rack = rack_qr ? await PtiRack.findOne({
        where: { qr_code: String(rack_qr).trim() },
        transaction: t,
        lock: t.LOCK.UPDATE
      }) : null;
      const autoCreatedRacks = [];
      const extrusionAreaForRack = await Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, transaction: t });
      if (!extrusionAreaForRack) throw domainError('No existe el área EXTRUSION para asignar QR a los racks nuevos.', 409);
      const suppliedRackQrCodes = Array.isArray(new_rack_qr_codes)
        ? new_rack_qr_codes.map((code) => String(code || '').trim().toUpperCase()).filter(Boolean)
        : [];
      if (new Set(suppliedRackQrCodes).size !== suppliedRackQrCodes.length) {
        throw domainError('Cada rack nuevo debe identificarse con un QR virgen diferente.', 400, 'PTI_RACK_QR_DUPLICATE');
      }
      const virginRackQrRows = suppliedRackQrCodes.length
        ? await QrCode.findAll({ where: { qr_code: { [sequelize.Sequelize.Op.in]: suppliedRackQrCodes } }, transaction: t, lock: t.LOCK.UPDATE })
        : [];
      const virginRackQrByCode = new Map(virginRackQrRows.map((qr) => [String(qr.qr_code).trim().toUpperCase(), qr]));
      const claimedRackQrCodes = new Set();
      const claimVirginRackQr = async (qrCode, rackCode) => {
        const qr = virginRackQrByCode.get(qrCode);
        const virginStatuses = new Set(['GENERATED', 'AVAILABLE', 'UNASSIGNED', 'ASSIGNED']);
        if (!qr || !qr.is_active || !virginStatuses.has(String(qr.status || '').toUpperCase())) {
          throw domainError(`El QR ${qrCode} no está disponible como QR virgen. No se creó el rack.`, 409, 'PTI_RACK_QR_NOT_VIRGIN');
        }
        if (qr.assigned_area_id && Number(qr.assigned_area_id) !== Number(extrusionAreaForRack.id)) {
          throw domainError(`El QR ${qrCode} está asignado a otra área y no puede identificar un rack de Extrusión.`, 409, 'PTI_RACK_QR_WRONG_AREA');
        }
        const [existingRack, existingTrace] = await Promise.all([
          PtiRack.findOne({ where: { qr_code: qrCode }, transaction: t, attributes: ['id'] }),
          TraceableItem.findOne({ where: { qr_code_id: qr.id }, transaction: t, attributes: ['id'] }),
        ]);
        if (existingRack || existingTrace) throw domainError(`El QR ${qrCode} ya tiene rack o historial asociado y no puede reutilizarse.`, 409, 'PTI_RACK_QR_ALREADY_BOUND');
        if (await PtiRack.findOne({ where: { rack_code: rackCode }, transaction: t, attributes: ['id'] })) {
          throw domainError(`El identificador ${rackCode} ya existe. Escanea otro QR virgen.`, 409, 'PTI_RACK_CODE_COLLISION');
        }
        const previousStatus = qr.status;
        const previousAreaId = qr.assigned_area_id || null;
        await qr.update({ purpose: 'PTI_RACK', assigned_area_id: Number(extrusionAreaForRack.id), status: 'IN_USE' }, { transaction: t });
        claimedRackQrCodes.add(qrCode);
        return { qr, previousStatus, previousAreaId };
      };
      const recordRackQrClaim = async ({ qr, previousStatus, previousAreaId }, rackRecord, qrCode) => {
        await TraceabilityEvent.create({
          qr_code_id: qr.id,
          event_type: 'ASIGNACION_QR_RACK_PTI',
          entity_type: 'PtiRack',
          entity_id: String(rackRecord.id),
          from_status: previousStatus,
          to_status: 'IN_USE',
          from_area_id: previousAreaId,
          to_area_id: Number(extrusionAreaForRack.id),
          performed_by: userId || null,
          notes: `QR virgen asignado al rack ${rackRecord.rack_code} durante el ingreso de producción.`,
          metadata: { rack_code: rackRecord.rack_code, qr_code: qrCode, auto_created_for_pti_ingress: true },
        }, { transaction: t });
      };
      if (rack_qr && !rack) {
        throw Object.assign(new Error(`No se encontró el rack indicado '${rack_qr}'. Actualiza la lista de racks e inténtalo de nuevo.`), { statusCode: 404 });
      }
      if (rack?.custody_shift_session_id && Number(rack.custody_shift_session_id) !== Number(shift_session_id)) {
        throw Object.assign(new Error(`El rack ${rack.rack_code} permanece en custodia hasta cerrar el turno que lo produjo.`), { statusCode: 409, code: 'PTI_RACK_SHIFT_LOCKED' });
      }

      // Punto 5: Cálculo automático de piezas por peso en báscula si se ingresó peso
      let rackUnitWeight = 0;
      if (pieces > 0 && !Number.isInteger(pieces)) {
        const error = new Error('La cantidad de bobinas debe ser un número entero.');
        error.statusCode = 400;
        throw error;
      }

      let currentQty = Number(rack?.current_quantity || 0);
      let maxCap = Number(rack?.max_capacity || 100);

      const ptiProduct = await PtiProduct.findByPk(ptiId, {
        include: [{
          model: Formula,
          as: 'formula',
          include: [{ model: FormulaIngredient, as: 'ingredients', include: [{ model: Material, as: 'material' }] }]
        }],
        transaction: t
      });
      const effectiveMaterialId = ptiProduct?.material_id ? Number(ptiProduct.material_id) : null;
      if (!ptiProduct || !ptiProduct.is_active) {
        const error = new Error('El PTI seleccionado no existe o está inactivo.');
        error.statusCode = 400;
        throw error;
      }
      const netCatalogWeight = Number(ptiProduct.net_unit_weight_kg);
      const catalogUnitWeight = Number.isFinite(netCatalogWeight) && netCatalogWeight > 0 ? netCatalogWeight : null;
      // El catálogo sigue siendo la única fuente del estándar. Si falta, el
      // ingreso requiere pesaje real y conteo físico; no deriva uno del otro.
      rackUnitWeight = catalogUnitWeight || 0;
      const linkedFormulaId = Number(ptiProduct.formula_id || 0);
      if (!queueItem.output_pti_product_id) {
        const linkedOutputProducts = await PtiProduct.findAll({
          where: { formula_id: Number(queueItem.formula_id), is_active: true },
          attributes: ['id', 'color'],
          transaction: t,
        });
        const outputColor = String(queueItem.output_pti_color || '').trim().toUpperCase();
        const colorMatches = outputColor
          ? linkedOutputProducts.filter((product) => String(product.color || '').trim().toUpperCase() === outputColor)
          : [];
        const resolvedOutputProducts = outputColor ? colorMatches : linkedOutputProducts;
        if (resolvedOutputProducts.length !== 1) {
          throw Object.assign(new Error('La mezcla no identifica un único PTI de salida. Vincula un PTI único a la fórmula o corrige la salida de la mezcla antes de registrar.'), { statusCode: 409, code: 'EXTRUSION_OUTPUT_PTI_AMBIGUOUS' });
        }
        if (Number(resolvedOutputProducts[0].id) !== Number(ptiProduct.id)) {
          throw Object.assign(new Error('El PTI solicitado no coincide con el único PTI enlazado a la fórmula activa.'), { statusCode: 409, code: 'EXTRUSION_OUTPUT_PTI_MISMATCH' });
        }
      }
      const { validatePtiDestination } = require('./services/ptiDestinationRules');
      const resolvedDestinationRoute = validatePtiDestination({
        extruderNumber: effectiveExtruderNumber,
        telaresSubareaCode: extruderMachine?.telares_subarea_code,
      });
      const ingressMeasurement = resolvePtiIngressMeasurement({
        quantity: pieces,
        scaleWeightKg: scaleWeight,
        standardUnitWeightKg: catalogUnitWeight,
      });
      pieces = ingressMeasurement.pieces;
      rackUnitWeight = ingressMeasurement.standardUnitWeightKg || 0;
      const racksWithRegisteredQr = async (rackCandidates) => {
        if (!rackCandidates.length) return [];
        const qrCodes = [...new Set(rackCandidates.map((candidate) => String(candidate.qr_code || '').trim()).filter(Boolean))];
        if (!qrCodes.length) return [];
        const registeredQrRows = await QrCode.findAll({
          where: { qr_code: { [sequelize.Sequelize.Op.in]: qrCodes } },
          attributes: ['qr_code'],
          transaction: t,
        });
        const registeredQrCodes = new Set(registeredQrRows.map((row) => String(row.qr_code || '').trim().toUpperCase()));
        return rackCandidates.filter((candidate) => registeredQrCodes.has(String(candidate.qr_code || '').trim().toUpperCase()));
      };
      if (rack && !(await racksWithRegisteredQr([rack])).length) {
        throw Object.assign(new Error(`El Rack ${rack.rack_code} no tiene un QR registrado y trazable. Selecciona otro rack o corrige su identificación antes de ingresar PTI.`), { statusCode: 409, code: 'PTI_RACK_QR_MISSING' });
      }
      if (!rack) {
        const candidates = await PtiRack.findAll({
          where: {
            custody_shift_session_id: { [sequelize.Sequelize.Op.or]: [null, Number(shift_session_id)] },
            [sequelize.Sequelize.Op.or]: [
              { current_quantity: { [sequelize.Sequelize.Op.lte]: 0 } },
              { current_pti_product_id: ptiProduct.id, destination_subarea_id: null, destination_route: resolvedDestinationRoute },
            ],
          },
          order: [['current_quantity', 'DESC'], ['id', 'ASC']],
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        const traceableCandidates = await racksWithRegisteredQr(candidates);
        rack = traceableCandidates.find((candidate) => Number(candidate.current_quantity || 0) < Number(candidate.max_capacity || 100)) || null;
        if (!rack) {
          const newRackCapacity = 100;
          const initialNewRackCount = Math.ceil(pieces / newRackCapacity);
          if (suppliedRackQrCodes.length < initialNewRackCount) {
            throw domainError(`No hay racks compatibles disponibles. Escanea ${initialNewRackCount} QR virgen(es) para crear los racks que reciban esta producción.`, 409, 'PTI_RACK_VIRGIN_QR_REQUIRED', { required_count: initialNewRackCount });
          }
          const qrCode = suppliedRackQrCodes[0];
          const virginQr = virginRackQrByCode.get(qrCode);
          const code = `RACK-EXT-${String(virginQr?.serial || '').slice(-12)}`.toUpperCase();
          const claim = await claimVirginRackQr(qrCode, code);
          rack = await PtiRack.create({ rack_code: code, qr_code: qrCode, max_capacity: newRackCapacity, current_quantity: 0, unit_price: Number(unit_price) || Number(ptiProduct.unit_price) || 0, unit_weight_kg: catalogUnitWeight, location_name: 'Piso Extrusión', status: 'VACIO' }, { transaction: t });
          await recordRackQrClaim(claim, rack, qrCode);
          autoCreatedRacks.push(rack);
        }
        currentQty = Number(rack.current_quantity || 0);
        maxCap = Number(rack.max_capacity || 100);
      }
      const expectedPtiId = Number(queueItem.output_pti_product_id || 0);
      if (expectedPtiId > 0
        ? expectedPtiId !== Number(ptiProduct.id)
        : linkedFormulaId !== Number(queueItem.formula_id)) {
        throw Object.assign(new Error(`El PTI ${ptiProduct.code} (${ptiProduct.color || 'color no definido'}) no está enlazado a la fórmula ${queueItem.formula?.name || queueItem.formula_id}. Selecciona un PTI compatible en el catálogo.`), { statusCode: 409 });
      }
      // 2. Validar el producto y destino del rack elegido. Si no alcanza su
      // capacidad, el sobrante se distribuirá en racks compatibles.
      if (currentQty > 0) {
        if (!rack.current_pti_product_id) {
          throw Object.assign(new Error(`El Rack ${rack.rack_code} contiene PTI registrado antes del control exacto de color. Termina o vacía ese rack antes de mezclar una fórmula/color nuevo.`), { statusCode: 409 });
        }
        if (Number(rack.current_pti_product_id) !== Number(ptiProduct.id)) {
          throw Object.assign(new Error(`El Rack ${rack.rack_code} está condicionado al PTI ${rack.current_pti_product_id}; el PTI ${ptiProduct.code} es otro producto/color. Usa un rack vacío.`), { statusCode: 409 });
        }
        if (rack.destination_route !== resolvedDestinationRoute) {
          throw Object.assign(new Error(`El Rack ${rack.rack_code} ya contiene PTI con destino ${rack.destination_route || 'sin ruta registrada'}. Vacíalo antes de asignar otra ruta.`), { statusCode: 409, code: 'PTI_RACK_DESTINATION_MISMATCH' });
        }
      }

      // Telares resuelve la subárea con el PTI; el rack guarda la ruta
      // autorizada seleccionada en el catálogo para impedir desvíos.
      const destinationSubareaId = null;
      if (rack.current_quantity > 0 && Number(rack.destination_subarea_id || 0) !== Number(destinationSubareaId || 0)) {
        const error = new Error(`El Rack ${rack.rack_code} ya está asignado a otro destino de Telares; usa un rack distinto para evitar mezclar rutas.`);
        error.statusCode = 409;
        throw error;
      }
      const rackAllocations = [];
      let remainingPieces = pieces;
      const allocateRackCapacity = (candidateRack) => {
        if (remainingPieces <= 0) return;
        const capacity = Number(candidateRack.max_capacity || 100);
        const occupied = Number(candidateRack.current_quantity || 0);
        const available = Math.max(0, capacity - occupied);
        if (available <= 0) return;
        const allocatedPieces = Math.min(remainingPieces, available);
        rackAllocations.push({ rack: candidateRack, pieces: allocatedPieces });
        remainingPieces -= allocatedPieces;
      };

      if (ingressMeasurement.standardUnitWeightKg == null && pieces > Math.max(0, maxCap - currentQty)) {
        assertSingleRackForUnknownStandard(null, 0);
      }
      allocateRackCapacity(rack);
      const compatibleRackCandidates = await PtiRack.findAll({
        where: {
          id: { [sequelize.Sequelize.Op.ne]: rack.id },
          custody_shift_session_id: { [sequelize.Sequelize.Op.or]: [null, Number(shift_session_id)] },
          [sequelize.Sequelize.Op.or]: [
            { current_quantity: { [sequelize.Sequelize.Op.lte]: 0 } },
            {
              current_pti_product_id: ptiProduct.id,
              destination_subarea_id: destinationSubareaId,
              ...(resolvedDestinationRoute ? { destination_route: resolvedDestinationRoute } : {}),
            },
          ],
        },
        order: [['id', 'ASC']],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const compatibleRacks = await racksWithRegisteredQr(compatibleRackCandidates);
      for (const compatibleRack of compatibleRacks) allocateRackCapacity(compatibleRack);
      assertSingleRackForUnknownStandard(ingressMeasurement.standardUnitWeightKg, rackAllocations.length);

      const autoCapacity = maxCap > 0 ? maxCap : 100;
      const requiredNewRackCount = Math.ceil(remainingPieces / autoCapacity);
      const additionalRackQrCodes = suppliedRackQrCodes.filter((code) => !claimedRackQrCodes.has(code));
      if (additionalRackQrCodes.length < requiredNewRackCount) {
        const totalRequired = claimedRackQrCodes.size + requiredNewRackCount;
        throw domainError(`La producción necesita ${totalRequired} QR virgen(es) para los racks nuevos. Escanea los faltantes antes de confirmar.`, 409, 'PTI_RACK_VIRGIN_QR_REQUIRED', { required_count: totalRequired });
      }
      let autoRackIndex = 0;
      while (remainingPieces > 0) {
        const qrCode = additionalRackQrCodes[autoRackIndex++];
        const virginQr = virginRackQrByCode.get(qrCode);
        const rackCode = `RACK-EXT-${String(virginQr.serial).slice(-12)}`.toUpperCase();
        const claim = await claimVirginRackQr(qrCode, rackCode);
        const createdRack = await PtiRack.create({
          rack_code: rackCode,
          qr_code: qrCode,
          max_capacity: autoCapacity,
          current_quantity: 0,
          unit_price: Number(unit_price) || Number(ptiProduct.unit_price) || 0,
          unit_weight_kg: rackUnitWeight,
          location_name: rack.location_name || 'Piso Extrusión',
          status: 'VACIO',
        }, { transaction: t });
        await recordRackQrClaim(claim, createdRack, qrCode);
        autoCreatedRacks.push(createdRack);
        allocateRackCapacity(createdRack);
      }
      if (!rackAllocations.length || remainingPieces !== 0) {
        throw Object.assign(new Error('No fue posible distribuir toda la producción entre racks.'), { statusCode: 409 });
      }

      // 5. Backflushing y Fórmula
      let formula = null;

      if (ptiProduct) {
        if (!formula && ptiProduct.formula) {
          formula = ptiProduct.formula;
        }
      }

      formula = queueItem.formula || formula;
      // El silo se consume en la preparación de mezcla. La extrusora solo recibe
      // el contenedor trazable y nunca consulta ni descuenta inventario de silo.

      const preparation = queueItem.process_preparation_id
        ? await ProcessPreparation.findByPk(queueItem.process_preparation_id, { transaction: t, lock: t.LOCK.UPDATE })
        : null;
      if (queueItem.process_preparation_id && !preparation) {
        const error = new Error('La corrida apunta a una preparación inexistente.');
        error.statusCode = 409;
        throw error;
      }

      const netWeightKg = ingressMeasurement.netWeightKg;
      const weightSource = ingressMeasurement.weightSource;
      const scrapKg = Math.max(0, Number(scrap_weight_kg) || Number(estimated_scrap_weight_kg) || 0);
      const consumedMixtureKg = netWeightKg + scrapKg;
      const containerTraceable = await this.getPreparedMixTraceableItem(mixture_qr, t, true);
      const containerRemainingKg = containerTraceable ? Number(containerTraceable.quantity_current) : null;
      if (preparation?.remaining_quantity_kg != null && Number(preparation.remaining_quantity_kg) < consumedMixtureKg) {
        const error = new Error(`Mezcla insuficiente. Saldo ${Number(preparation.remaining_quantity_kg).toFixed(3)} kg; producción y merma solicitan ${consumedMixtureKg.toFixed(3)} kg.`);
        error.statusCode = 409;
        throw error;
      }
      if (containerRemainingKg != null && containerRemainingKg + 0.001 < consumedMixtureKg) {
        throw Object.assign(new Error(`El contenedor ${mixture_qr} tiene ${containerRemainingKg.toFixed(3)} kg; no alcanza para registrar ${consumedMixtureKg.toFixed(3)} kg entre PTI y merma.`), { statusCode: 409 });
      }

      // Descuento de materiales vía Backflushing
      let backflushingResult = null;
      let siloDeductionResult = null;

      if (preparation?.remaining_quantity_kg != null) {
        preparation.remaining_quantity_kg = Number((Number(preparation.remaining_quantity_kg) - consumedMixtureKg).toFixed(3));
        await preparation.save({ transaction: t });
        backflushingResult = {
          mode: 'MEZCLA_TRANSFORMADA',
          produced_pieces: pieces,
          actual_or_estimated_output_kg: netWeightKg,
          weight_source: weightSource,
          remaining_mixture_kg: Number(preparation.remaining_quantity_kg),
        };
      } else if (formula) {
        // Corridas anteriores a la trazabilidad por preparación: estimar sin volver a descontar MP/Silo.
        backflushingResult = consumptionService.calculateBackflushing({
          formula,
          pieces,
          scrapWeightKg: 0,
          isSiloMode: false,
        });
        backflushingResult.legacy_estimate_only = true;
      }
      if (containerTraceable && containerRemainingKg != null) {
        containerTraceable.quantity_current = Math.max(0, Number((containerRemainingKg - consumedMixtureKg).toFixed(3)));
        containerTraceable.status = containerTraceable.quantity_current <= 0.001 ? 'CONSUMIDO' : 'EN_PROCESO';
        containerTraceable.updated_by = userId || null;
        await containerTraceable.save({ transaction: t });
      }

      const mixtureCostPerKg = preparation?.transformed_cost_per_kg == null
        ? null
        : Number(preparation.transformed_cost_per_kg);
      const transformedCostIndex = Number(ptiProduct.transformed_cost_index || 1);
      const ptiTransformedCostPerKg = mixtureCostPerKg == null
        ? null
        : Number((mixtureCostPerKg * transformedCostIndex).toFixed(6));
      const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION' }, transaction: t });
      if (!extrusionArea) {
        throw Object.assign(new Error('No existe el área EXTRUSION para registrar la trazabilidad del PTI.'), { statusCode: 409 });
      }
      const productionEntries = [];
      const rackResults = [];
      const allocationWeightsRemaining = { net: netWeightKg, scrap: scrapKg };
      let mixtureBalanceCursorKg = containerRemainingKg ?? (preparation?.remaining_quantity_kg != null ? Number(preparation.remaining_quantity_kg) + consumedMixtureKg : null);
      // Congela el mismo estándar unitario que usa este ingreso para estimar
      // el peso PTI (catálogo/rack), evitando crear merma teórica artificial
      // cuando el rendimiento configurado de la fórmula difiere del PTI.
      const standardUnitWeightKg = rackUnitWeight > 0 ? Number(rackUnitWeight.toFixed(6)) : null;
      for (let index = 0; index < rackAllocations.length; index += 1) {
        const allocation = rackAllocations[index];
        const allocationRack = allocation.rack;
        const allocationIsLast = index === rackAllocations.length - 1;
        const allocationNetWeightKg = allocationIsLast
          ? Math.max(0, Number(allocationWeightsRemaining.net.toFixed(3)))
          : Math.min(
            Math.max(0, allocationWeightsRemaining.net),
            Math.max(0, Number((netWeightKg * allocation.pieces / pieces).toFixed(3))),
          );
        allocationWeightsRemaining.net = Number((allocationWeightsRemaining.net - allocationNetWeightKg).toFixed(3));
        const allocationScrapKg = allocationIsLast
          ? Math.max(0, Number(allocationWeightsRemaining.scrap.toFixed(3)))
          : Math.min(
            Math.max(0, allocationWeightsRemaining.scrap),
            Math.max(0, Number((scrapKg * allocation.pieces / pieces).toFixed(3))),
          );
        allocationWeightsRemaining.scrap = Number((allocationWeightsRemaining.scrap - allocationScrapKg).toFixed(3));
        const entryMixtureConsumedKg = Number((allocationNetWeightKg + allocationScrapKg).toFixed(3));
        const entryBalanceBeforeKg = mixtureBalanceCursorKg == null ? null : Number(mixtureBalanceCursorKg.toFixed(3));
        const entryBalanceAfterKg = mixtureBalanceCursorKg == null ? null : Math.max(0, Number((mixtureBalanceCursorKg - entryMixtureConsumedKg).toFixed(3)));
        if (mixtureBalanceCursorKg != null) mixtureBalanceCursorKg = entryBalanceAfterKg;

        const rackCurrentQty = Number(allocationRack.current_quantity || 0);
        const rackPreviousUnitWeight = ingressMeasurement.standardUnitWeightKg == null ? 0 : Number(allocationRack.unit_weight_kg || 0);
        if (rackCurrentQty > 0 && Number(allocationRack.current_pti_product_id) !== Number(ptiProduct.id)) {
          throw Object.assign(new Error(`El Rack ${allocationRack.rack_code} dejó de ser compatible con ${ptiProduct.code}. No se registró la producción.`), { statusCode: 409 });
        }
        if (rackCurrentQty > 0 && Number(allocationRack.destination_subarea_id || 0) !== Number(destinationSubareaId || 0)) {
          throw Object.assign(new Error(`El Rack ${allocationRack.rack_code} tiene un destino de Telares incompatible. No se registró la producción.`), { statusCode: 409 });
        }
        if (rackCurrentQty > 0 && resolvedDestinationRoute && allocationRack.destination_route !== resolvedDestinationRoute) {
          throw Object.assign(new Error(`El Rack ${allocationRack.rack_code} está condicionado a la ruta ${allocationRack.destination_route || 'sin ruta registrada'}. No se registró la producción.`), { statusCode: 409, code: 'PTI_RACK_DESTINATION_MISMATCH' });
        }
        allocationRack.current_pti_type_id = effectiveMaterialId;
        allocationRack.current_pti_product_id = ptiProduct.id;
        allocationRack.destination_subarea_id = destinationSubareaId;
        allocationRack.destination_route = resolvedDestinationRoute;
        allocationRack.custody_shift_session_id = Number(shift_session_id);
        allocationRack.current_quantity = rackCurrentQty + allocation.pieces;
        allocationRack.unit_weight_kg = ingressMeasurement.standardUnitWeightKg;

        const productionEntry = await ExtrusionProductionEntry.create({
          process_preparation_id: preparation?.id || null,
          queue_id: queueItem.id,
          shift_session_id: Number(shift_session_id),
          extruder_id: effectiveExtruderId,
          destination_subarea_id: destinationSubareaId,
          destination_route: resolvedDestinationRoute,
          mixture_qr,
          rack_id: allocationRack.id,
          pti_product_id: ptiProduct.id,
          pti_color_snapshot: ptiProduct.color || null,
          pieces: allocation.pieces,
          net_weight_kg: allocationNetWeightKg,
          mixture_consumed_kg: entryMixtureConsumedKg,
          standard_unit_weight_kg: standardUnitWeightKg,
          mixture_balance_before_kg: entryBalanceBeforeKg,
          mixture_balance_after_kg: entryBalanceAfterKg,
          weight_source: weightSource,
          mixture_cost_per_kg: mixtureCostPerKg,
          transformed_cost_index_snapshot: transformedCostIndex,
          pti_transformed_cost_per_kg: ptiTransformedCostPerKg,
          production_value: ptiTransformedCostPerKg == null ? null : Number((allocationNetWeightKg * ptiTransformedCostPerKg).toFixed(4)),
          recorded_by: userId || null,
          notes: notes || null,
        }, { transaction: t });
        productionEntries.push(productionEntry);

        let rackQr = await QrCode.findOne({ where: { qr_code: allocationRack.qr_code }, transaction: t, lock: t.LOCK.UPDATE });
        if (!rackQr) {
          throw Object.assign(new Error(`El Rack ${allocationRack.rack_code} no tiene un QR virgen asignado. Corrige su identificación antes de registrar PTI.`), { statusCode: 409, code: 'PTI_RACK_QR_MISSING' });
        }
        const rackTraceable = await TraceableItem.findOne({ where: { qr_code_id: rackQr.id }, transaction: t, lock: t.LOCK.UPDATE });
        const previousRackKg = rackTraceable ? Number(rackTraceable.quantity_current) : 0;
        const newRackKg = Number((previousRackKg + allocationNetWeightKg).toFixed(3));
        let updatedRackTraceable = rackTraceable;
        if (!updatedRackTraceable) {
          updatedRackTraceable = await TraceableItem.create({
            qr_code_id: rackQr.id,
            item_type: 'INTERMEDIATE_PRODUCT',
            material_id: effectiveMaterialId,
            product_name: ptiProduct.name,
            origin_area_id: extrusionArea.id,
            current_area_id: extrusionArea.id,
            quantity_initial: allocationNetWeightKg,
            quantity_current: allocationNetWeightKg,
            unit: 'KG',
            status: 'DISPONIBLE',
            reference_folio: preparation?.folio || mixture_qr,
            created_by: userId || null,
            metadata: { rack_code: allocationRack.rack_code, pti_product_id: ptiProduct.id, pti_code: ptiProduct.code, color: ptiProduct.color || null, destination_route: resolvedDestinationRoute, piece_count_source: ingressMeasurement.pieceCountSource },
          }, { transaction: t });
        } else {
          updatedRackTraceable.quantity_initial = Number((Number(updatedRackTraceable.quantity_initial) + allocationNetWeightKg).toFixed(3));
          updatedRackTraceable.quantity_current = newRackKg;
          updatedRackTraceable.status = 'DISPONIBLE';
          updatedRackTraceable.material_id = effectiveMaterialId;
          updatedRackTraceable.product_name = ptiProduct.name;
          updatedRackTraceable.updated_by = userId || null;
          updatedRackTraceable.metadata = {
            ...(updatedRackTraceable.metadata || {}),
            rack_code: allocationRack.rack_code,
            pti_product_id: ptiProduct.id,
            pti_code: ptiProduct.code,
            color: ptiProduct.color || null,
            destination_route: resolvedDestinationRoute,
            piece_count_source: ingressMeasurement.pieceCountSource,
            last_production_entry_id: productionEntry.id,
          };
          await updatedRackTraceable.save({ transaction: t });
        }
        if (containerTraceable) {
          await TraceabilityLink.create({
            parent_traceable_item_id: containerTraceable.id,
            child_traceable_item_id: updatedRackTraceable.id,
            parent_qr_code_id: containerTraceable.qr_code_id,
            child_qr_code_id: rackQr.id,
            link_type: 'TRANSFORMACION',
            quantity_used: Number((allocationNetWeightKg + allocationScrapKg).toFixed(3)),
            quantity_generated: allocationNetWeightKg,
            scrap_quantity: allocationScrapKg,
            unit: 'KG',
            process_area_id: extrusionArea.id,
            notes: `Salida PTI ${ptiProduct.code} (${allocationNetWeightKg.toFixed(3)} kg) al rack ${allocationRack.rack_code}; merma asociada ${allocationScrapKg.toFixed(3)} kg.`,
          metadata: { production_entry_id: productionEntry.id, process_preparation_id: preparation?.id || null, extruder_id: effectiveExtruderId, pti_product_id: ptiProduct.id, color: ptiProduct.color || null, destination_route: resolvedDestinationRoute, weight_source: weightSource },
            created_by: userId || null,
          }, { transaction: t });
        }
        await TraceabilityMovement.create({
          traceable_item_id: updatedRackTraceable.id,
          qr_code_id: rackQr.id,
          movement_type: 'GENERACION_INTERMEDIA',
          from_area_id: extrusionArea.id,
          to_area_id: extrusionArea.id,
          quantity: allocationNetWeightKg,
          unit: 'KG',
          balance_after: newRackKg,
          reference_folio: preparation?.folio || mixture_qr,
          performed_by: userId || null,
          notes: `Producción de ${allocation.pieces} bobina(s) de ${ptiProduct.code} en ${allocationRack.rack_code}.`,
          metadata: { production_entry_id: productionEntry.id, scrap_weight_kg: allocationScrapKg, mixture_qr },
        }, { transaction: t });
        await TraceabilityEvent.create({
          qr_code_id: rackQr.id,
          event_type: 'PRODUCCION_EXTRUSION',
          entity_type: 'ExtrusionProductionEntry',
          entity_id: String(productionEntry.id),
          from_status: rackQr.status,
          to_status: 'IN_WIP',
          performed_by: userId || null,
          notes: `Ingreso de ${allocation.pieces} bobina(s) ${ptiProduct.code} al rack ${allocationRack.rack_code}.`,
          metadata: { production_entry_id: productionEntry.id, mixture_qr, net_weight_kg: allocationNetWeightKg, scrap_weight_kg: allocationScrapKg, pti_product_id: ptiProduct.id, color: ptiProduct.color || null },
        }, { transaction: t });

        let calculatedPtiPrice = Number(unit_price) || Number(ptiProduct.unit_price) || Number(allocationRack.unit_price) || 0;
        if (calculatedPtiPrice <= 0 && preparation?.transformed_value_snapshot != null) {
          const expectedPieces = Number(formula?.expected_yield_pieces || 0);
          if (expectedPieces > 0) calculatedPtiPrice = Number((Number(preparation.transformed_value_snapshot) / expectedPieces).toFixed(2));
        }
        if (calculatedPtiPrice > 0) allocationRack.unit_price = calculatedPtiPrice;

        if (ptiTransformedCostPerKg != null) {
          const previousKg = rackCurrentQty > 0 && rackPreviousUnitWeight > 0 ? rackCurrentQty * rackPreviousUnitWeight : 0;
          const previousValue = previousKg > 0 && allocationRack.unit_cost_per_kg != null
            ? previousKg * Number(allocationRack.unit_cost_per_kg)
            : null;
          if (rackCurrentQty === 0) allocationRack.unit_cost_per_kg = ptiTransformedCostPerKg;
          else if (previousValue != null && previousKg + allocationNetWeightKg > 0) {
            allocationRack.unit_cost_per_kg = Number(((previousValue + allocationNetWeightKg * ptiTransformedCostPerKg) / (previousKg + allocationNetWeightKg)).toFixed(6));
          }
        }
        await allocationRack.save({ transaction: t });
        rackResults.push({
          id: allocationRack.id,
          rack_code: allocationRack.rack_code,
          qr_code: allocationRack.qr_code,
          pieces_added: allocation.pieces,
          current_quantity: Number(allocationRack.current_quantity),
          max_capacity: Number(allocationRack.max_capacity),
          status: allocationRack.status,
          current_pti_type_id: allocationRack.current_pti_type_id,
          unit_price: Number(allocationRack.unit_price || 0),
          unit_weight_kg: allocationRack.unit_weight_kg == null ? null : Number(allocationRack.unit_weight_kg),
          unit_cost_per_kg: allocationRack.unit_cost_per_kg == null ? null : Number(allocationRack.unit_cost_per_kg),
          total_value: allocationRack.unit_cost_per_kg != null && Number(allocationRack.unit_weight_kg || 0) > 0
            ? Number((Number(allocationRack.current_quantity) * Number(allocationRack.unit_weight_kg) * Number(allocationRack.unit_cost_per_kg)).toFixed(2))
            : Number((Number(allocationRack.current_quantity) * Number(allocationRack.unit_price || 0)).toFixed(2)),
        });
      }
      const productionEntry = productionEntries[0] || null;

      let scrapLog = null;
      if (scrapKg > 0) {
        const { ExtrusionScrapLog } = require('../../database/models');
        scrapLog = await ExtrusionScrapLog.create({
          extruder_id: effectiveExtruderId,
          shift_session_id: Number(shift_session_id),
            source_production_entry_id: productionEntry?.id || null,
            from_mixture_qr_id: mixture_qr,
          to_mixture_qr_id: null,
            scrap_weight_kg: scrapKg,
            estimated_weight_kg: estimated_scrap_weight_kg == null ? null : scrapKg,
            actual_weight_kg: estimated_scrap_weight_kg == null ? scrapKg : null,
            reason: scrap_reason || 'DESPERDICIO_OPERATIVO',
            category: scrap_category,
            color: scrap_color || null,
            shift_code: shift_code || 'TURNO_1',
            valuation_unit_cost: mixtureCostPerKg,
            valuation_total_cost: mixtureCostPerKg == null ? null : Number((scrapKg * mixtureCostPerKg).toFixed(4)),
            valuation_status: mixtureCostPerKg == null ? 'PENDIENTE_COSTO' : (estimated_scrap_weight_kg == null ? 'VALUADO' : 'PENDIENTE_PESAJE'),
            mixture_consumption_applied: Boolean(preparation || containerTraceable),
            actual_weight_method: estimated_scrap_weight_kg == null ? 'PESAJE_DIRECTO' : 'ESTIMADO_POR_EVENTO',
            weighed_by: estimated_scrap_weight_kg == null ? (userId || null) : null,
            weighed_at: estimated_scrap_weight_kg == null ? new Date() : null,
            notes: notes || null,
            logged_by: userId || null
        }, { transaction: t });
      }

      const queueCompletion = await this.completeQueueIfDepleted(queueItem, preparation, containerTraceable, t, userId);
      const rackAllocationSummary = rackResults.map((item) => `${item.pieces_added} pzas en ${item.rack_code}`).join(', ');
      const createdRackResults = autoCreatedRacks
        .map((createdRack) => rackResults.find((item) => Number(item.id) === Number(createdRack.id)))
        .filter(Boolean);
      const scaleSummary = scaleWeight > 0
        ? ingressMeasurement.standardUnitWeightKg == null
          ? ' (Báscula: ' + scaleWeight + ' kg medidos; conteo físico: ' + pieces + '; sin conversión estimada).'
          : ' (Báscula: ' + scaleWeight + ' kg @ ' + rackUnitWeight + ' kg/pza).'
        : '';

      return {
        message: 'Ingreso registrado: ' + pieces + ' piezas distribuidas entre ' + rackAllocationSummary + '.'
          + (createdRackResults.length ? ' Se generaron ' + createdRackResults.length + ' rack(s) y sus QR.' : '')
          + scaleSummary
          + (scrapKg > 0 ? ' Merma: ' + scrapKg + ' kg.' : '')
          + (siloDeductionResult ? ' Silo ' + siloDeductionResult.silo_code + ': -' + siloDeductionResult.deducted_kg + ' kg.' : ''),
        rack: rackResults[0],
        racks: rackResults,
        created_racks: createdRackResults,
        backflushing: backflushingResult,
        silo_deduction: siloDeductionResult,
        production_entry: productionEntry,
        production_entries: productionEntries,
        scrap_logged: scrapLog,
        queue_completion: queueCompletion,
          destination_subarea: destinationSubareaId ? { id: destinationSubareaId, name: 'TELARES' } : null,
        destination_route: resolvedDestinationRoute,
      };
    });
  }

  /**
   * Obtiene las colas de las extrusoras dinámicamente desde el catálogo de extruders.
   */
  async getExtruderQueues({ actor, activeShiftSession } = {}) {
    const { Extruder, Silo, ExtruderQueue, Formula, FormulaIngredient, Material, ProcessPreparation, QrCode, TraceableItem, PtiProduct } = require('../../database/models');
    const models = require('../../database/models');
    const {
      evaluateQueueSwitchCapability,
      evaluateQueueTransferCapability,
    } = require('./rules/queueSwitchCapability');

    const queues = await ExtruderQueue.findAll({
      include: [
        {
          model: Formula,
          as: 'formula',
          include: [
            { model: FormulaIngredient, as: 'ingredients', include: [{ model: Material, as: 'material' }] },
            { model: PtiProduct, as: 'ptiProducts', attributes: ['id', 'code', 'name', 'color', 'formula_id', 'is_active'] },
          ]
        },
        { model: ProcessPreparation, as: 'preparation', attributes: ['id', 'total_quantity', 'remaining_quantity_kg'] },
      ],
      order: [
        ['extruder_id', 'ASC'],
        ['priority', 'DESC'],
        // Sequelize puede convertir `created_at` al alias virtual `createdAt`
        // al combinar asociaciones. Ordena por la columna física de la tabla.
        [sequelize.literal('"ExtruderQueue"."created_at"'), 'ASC'],
        ['id', 'ASC']
      ]
    });

    const queueOutputSnapshots = await fetchQueueOutputSnapshots(sequelize, queues.map((queue) => queue.id));
    for (const queue of queues) {
      const outputSnapshot = queueOutputSnapshots.get(Number(queue.id));
      if (outputSnapshot) Object.assign(queue, outputSnapshot);
    }

    const extruders = await Extruder.findAll({ where: { is_active: true }, order: [['id', 'ASC']] });

    const qrRows = queues.length ? await QrCode.findAll({ where: { qr_code: [...new Set(queues.map((queue) => queue.consumption_order_qr_id))] }, attributes: ['id', 'qr_code'] }) : [];
    const queueIds = queues.map((queue) => Number(queue.id));
    const transferEvents = queueIds.length ? await TraceabilityEvent.findAll({
      where: { entity_type: 'ExtruderQueue', entity_id: { [Op.in]: queueIds.map(String) }, event_type: 'TRASLADO_MEZCLA_EXTRUSORA' },
      attributes: ['entity_id', 'metadata', 'performed_by', 'createdAt'],
      order: [['createdAt', 'DESC']],
    }) : [];
    const latestTransferByQueue = new Map();
    for (const event of transferEvents) {
      const queueId = Number(event.entity_id);
      if (!latestTransferByQueue.has(queueId)) latestTransferByQueue.set(queueId, event);
    }
    const traceables = qrRows.length ? await TraceableItem.findAll({ where: { qr_code_id: qrRows.map((qr) => qr.id), item_type: 'PREPARED_MIX' }, attributes: ['qr_code_id', 'quantity_initial', 'quantity_current'] }) : [];
    const traceableByQr = new Map(traceables.map((item) => [Number(item.qr_code_id), item]));
    const qrIdByCode = new Map(qrRows.map((qr) => [qr.qr_code, Number(qr.id)]));
    const queueCapabilities = async (queue, machine, activeQueue, balanceKg) => {
      const sameBatchAsActive = Boolean(activeQueue && samePreparedQueueBatch(queue, activeQueue));
      const base = {
        actor,
        shiftSession: activeShiftSession,
        shiftExpired: activeShiftSession?.is_expired,
        queue,
        machineActive: machine?.is_active === true,
        samePreparedBatchAsActive: sameBatchAsActive,
      };
      const nonFormulaGate = evaluateQueueSwitchCapability({ ...base, formulaCompatible: true });
      let switchCapability = nonFormulaGate;
      if (nonFormulaGate.actionContract.verified) {
        let formulaCompatible = false;
        try {
          if (queue.formula) {
            await assertFormulaAllowedOnExtruder(queue.formula, Number(machine.id), models, null, { existingQueueId: queue.id });
            formulaCompatible = true;
          }
        } catch {
          // The action is omitted unless the same compatibility check used by
          // switchQueuePriority succeeds for this exact queue and machine.
        }
        switchCapability = evaluateQueueSwitchCapability({ ...base, formulaCompatible });
      }

      const transferBase = {
        actor,
        shiftSession: activeShiftSession,
        shiftExpired: activeShiftSession?.is_expired,
        queue,
        machineActive: machine?.is_active === true && machine?.status === 'ACTIVE',
        positiveBalance: Number.isFinite(Number(balanceKg)) && Number(balanceKg) > 0.001,
      };
      const transferPrerequisites = evaluateQueueTransferCapability({
        ...transferBase,
        queueUnloaded: true,
        eligibleDestination: true,
      });
      let transferCapability = transferPrerequisites;
      if (transferPrerequisites.actionContract.verified) {
        const outputCount = await models.ExtrusionProductionEntry.count({
          where: { queue_id: Number(queue.id), voided_at: null },
        });
        const priorLoadEvent = await TraceabilityEvent.findOne({
          where: {
            entity_type: 'ExtruderQueue',
            entity_id: String(queue.id),
            event_type: 'MEZCLA_CARGADA_EXTRUSORA',
          },
          attributes: ['id'],
        });
        const queueUnloaded = outputCount === 0 && !priorLoadEvent;
        let eligibleDestination = false;
        if (queueUnloaded && queue.formula) {
          for (const destination of extruders) {
            if (Number(destination.id) === Number(machine.id) || destination.is_active !== true || destination.status !== 'ACTIVE') continue;
            try {
              await assertFormulaAllowedOnExtruder(queue.formula, Number(destination.id), models);
              eligibleDestination = true;
              break;
            } catch {
              // The action is available only if at least one live destination
              // passes the same formula/machine contract as the POST service.
            }
          }
        }
        transferCapability = evaluateQueueTransferCapability({
          ...transferBase,
          queueUnloaded,
          eligibleDestination,
        });
      }

      return { switchCapability, transferCapability };
    };

    const queueView = async (queue, machine, activeQueue) => {
      const item = queue.toJSON();
      const outputSnapshot = queueOutputSnapshots.get(Number(queue.id));
      if (outputSnapshot) {
        item.output_pti_product_id = outputSnapshot.output_pti_product_id;
        item.output_pti_color = outputSnapshot.output_pti_color;
      }
      const tracked = traceableByQr.get(qrIdByCode.get(queue.consumption_order_qr_id));
      item.container_remaining_quantity_kg = tracked ? Number(tracked.quantity_current) : null;
      const transfer = latestTransferByQueue.get(Number(queue.id));
      item.last_transfer = transfer ? {
        from_extruder_id: Number(transfer.metadata?.from_extruder_id),
        from_extruder_name: transfer.metadata?.from_extruder_name || null,
        to_extruder_id: Number(transfer.metadata?.to_extruder_id),
        to_extruder_name: transfer.metadata?.to_extruder_name || null,
        transferred_at: transfer.createdAt,
        transferred_by: Number(transfer.performed_by),
      } : null;
      const { switchCapability, transferCapability } = await queueCapabilities(
        queue,
        machine,
        activeQueue,
        item.container_remaining_quantity_kg,
      );
      item.allowed_actions = [...switchCapability.allowed_actions, ...transferCapability.allowed_actions];
      item.actionContract = switchCapability.actionContract;
      item.transferActionContract = transferCapability.actionContract;
      return item;
    };

    return Promise.all(extruders.map(async ext => {
      const machineQueues = queues.filter(q => q.extruder_id === ext.id);
      const active = machineQueues.find(q => q.status === 'ACTIVA') || null;
      const paused = machineQueues.filter(q => q.status === 'PAUSADA');
      const waiting = machineQueues.filter(q => q.status === 'EN_ESPERA');
      const sameOutputVariant = (queue, reference) => {
        if (Number(queue.formula_id) !== Number(reference.formula_id)) return false;
        const queuePtiId = Number(queue.output_pti_product_id || queue.formula?.ptiProducts?.[0]?.id || 0);
        const referencePtiId = Number(reference.output_pti_product_id || reference.formula?.ptiProducts?.[0]?.id || 0);
        return !queuePtiId || !referencePtiId || queuePtiId === referencePtiId;
      };
      const sameFormulaBatches = active
        ? machineQueues.filter((queue) => sameOutputVariant(queue, active) && ['ACTIVA', 'EN_ESPERA', 'PAUSADA'].includes(queue.status))
        : [];
      const seenPreparations = new Set();
      const trackedPreparations = new Set(sameFormulaBatches
        .filter((queue) => traceableByQr.has(qrIdByCode.get(queue.consumption_order_qr_id)))
        .map((queue) => Number(queue.process_preparation_id))
        .filter(Boolean));
      const groupedQuantityKg = sameFormulaBatches.reduce((sum, queue) => {
        const tracked = traceableByQr.get(qrIdByCode.get(queue.consumption_order_qr_id));
        if (tracked) return sum + Number(tracked.quantity_current || 0);
        const prepId = queue.process_preparation_id;
        if (prepId && trackedPreparations.has(Number(prepId))) return sum;
        if (prepId && seenPreparations.has(Number(prepId))) return sum;
        if (prepId) seenPreparations.add(Number(prepId));
        return sum + Number(queue.preparation?.remaining_quantity_kg ?? queue.preparation?.total_quantity ?? queue.formula?.batch_size_kg ?? 0);
      }, 0);
      const batchCount = new Set(sameFormulaBatches.map((queue) => queue.process_preparation_id || `queue-${queue.id}`)).size;

      const [activeView, pausedViews, waitingViews] = await Promise.all([
        active ? queueView(active, ext, active) : null,
        Promise.all(paused.map((queue) => queueView(queue, ext, active))),
        Promise.all(waiting.map((queue) => queueView(queue, ext, active))),
      ]);

      return {
        machine: {
          id: ext.id,
          code: ext.code,
          name: ext.name,
          type: ext.type,
          status: ext.status,
          is_dynamic_member: Boolean(ext.is_dynamic_member),
          pti_ingress_destination: getMachinePtiIngressDestination(ext),
        },
        active: activeView,
        active_formula_group: active ? {
          formula_id: active.formula_id,
          output_pti_product_id: active.output_pti_product_id || active.formula?.ptiProducts?.[0]?.id || null,
          output_pti_color: active.output_pti_color || active.formula?.ptiProducts?.[0]?.color || null,
          formula_name: active.formula?.name || null,
          batch_count: batchCount,
          quantity_kg: Number(groupedQuantityKg.toFixed(3)),
          mixture_qrs: sameFormulaBatches.map((queue) => queue.consumption_order_qr_id),
        } : null,
        paused: pausedViews,
        waiting: waitingViews,
        // Historical/completed rows are kept in this table, but they are not
        // assigned to the machine's operational queue and must not inflate the
        // count shown in the production board.
        total_in_queue: (active ? 1 : 0) + paused.length + waiting.length
      };
    }));
  }

  async transferQueuedMixContainer({ queue_id, from_extruder_id, to_extruder_id, scanned_mixture_qr, notes, shift_session_id, userId }) {
    const queueId = Number(queue_id);
    const sourceMachineId = Number(from_extruder_id);
    const targetMachineId = Number(to_extruder_id);
    if (!Number.isInteger(queueId) || queueId <= 0 || !Number.isInteger(sourceMachineId) || sourceMachineId <= 0 || !Number.isInteger(targetMachineId) || targetMachineId <= 0) {
      throw domainError('Selecciona el contenedor y las extrusoras de origen y destino.', 400, 'MIX_TRANSFER_SELECTION_REQUIRED');
    }
    if (sourceMachineId === targetMachineId) throw domainError('La extrusora de destino debe ser distinta a la de origen.', 400, 'MIX_TRANSFER_SAME_EXTRUDER');
    if (!shift_session_id) throw domainError('Se requiere un turno operativo abierto para transferir el contenedor.', 409, 'EXTRUSION_SHIFT_REQUIRED');
    if (!userId) throw domainError('No se pudo identificar al usuario responsable del traslado.', 401, 'MIX_TRANSFER_USER_REQUIRED');

    const scannedQr = normalizeMixContainerQrCode(scanned_mixture_qr);
    const { Extruder, ExtruderQueue, Formula, ProcessFormula, QrCode, TraceableItem, ExtrusionProductionEntry } = require('../../database/models');
    return sequelize.transaction(async (transaction) => {
      const queue = await ExtruderQueue.findByPk(queueId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!queue) throw domainError('El contenedor no existe en la cola de Extrusión.', 404, 'MIX_TRANSFER_QUEUE_NOT_FOUND');
      if (Number(queue.extruder_id) !== sourceMachineId) throw domainError('La cola cambió de extrusora. Actualiza el tablero antes de transferir.', 409, 'MIX_TRANSFER_STALE_SOURCE');
      if (queue.status !== 'EN_ESPERA') throw domainError('Solo se puede transferir un contenedor en espera que todavía no se haya cargado a una extrusora.', 409, 'MIX_TRANSFER_CONTAINER_ALREADY_LOADED');
      const originalQr = String(queue.consumption_order_qr_id || '').trim().toUpperCase();
      if (!originalQr || scannedQr !== originalQr) throw domainError('El QR escaneado no corresponde al contenedor seleccionado.', 400, 'MIX_TRANSFER_QR_MISMATCH');

      // A Sequelize transaction holds one PostgreSQL connection; keep these
      // reads sequential so locking order stays deterministic and no parallel
      // queries race on that connection.
      const lockedMachines = new Map();
      for (const machineId of [sourceMachineId, targetMachineId].sort((left, right) => left - right)) {
        lockedMachines.set(machineId, await Extruder.findByPk(machineId, { transaction, lock: transaction.LOCK.UPDATE }));
      }
      const sourceMachine = lockedMachines.get(sourceMachineId);
      const targetMachine = lockedMachines.get(targetMachineId);
      const qr = await QrCode.findOne({ where: { qr_code: originalQr }, transaction, lock: transaction.LOCK.UPDATE });
      const existingOutputCount = await ExtrusionProductionEntry.count({ where: { queue_id: queue.id, voided_at: null }, transaction });
      const priorLoadEvent = await TraceabilityEvent.findOne({
        where: { entity_type: 'ExtruderQueue', entity_id: String(queue.id), event_type: 'MEZCLA_CARGADA_EXTRUSORA' },
        attributes: ['id'],
        transaction,
      });
      if (!sourceMachine || !sourceMachine.is_active || sourceMachine.status !== 'ACTIVE') throw domainError('La extrusora de origen ya no está activa.', 409, 'MIX_TRANSFER_SOURCE_INACTIVE');
      if (!targetMachine || !targetMachine.is_active || targetMachine.status !== 'ACTIVE') throw domainError('La extrusora de destino no está activa.', 409, 'MIX_TRANSFER_TARGET_INACTIVE');
      if (existingOutputCount > 0 || priorLoadEvent) throw domainError('Este contenedor ya fue cargado a una extrusora y no puede cambiar de máquina. Registra una transición o el cierre de su remanente.', 409, 'MIX_TRANSFER_HAS_OUTPUT');
      if (!qr) throw domainError('No se encontró el QR original del contenedor.', 404, 'MIX_TRANSFER_QR_NOT_FOUND');

      const traceable = await TraceableItem.findOne({ where: { qr_code_id: qr.id, item_type: 'PREPARED_MIX' }, transaction, lock: transaction.LOCK.UPDATE });
      if (!traceable) throw domainError('El QR no está vinculado a una mezcla preparada; no se cambió su custodia.', 409, 'MIX_TRANSFER_TRACEABILITY_MISSING');
      const remainingKg = Number(traceable.quantity_current || 0);
      if (!Number.isFinite(remainingKg) || remainingKg <= 0.001) throw domainError('El contenedor no tiene saldo disponible para transferir.', 409, 'MIX_TRANSFER_NO_BALANCE');

      const formula = await Formula.findByPk(queue.formula_id, { transaction }) || await ProcessFormula.findByPk(queue.formula_id, { transaction });
      if (!formula) throw domainError('No se encontró la fórmula original del contenedor. No se cambió su custodia.', 409, 'MIX_TRANSFER_FORMULA_MISSING');
      await assertFormulaAllowedOnExtruder(formula, targetMachineId, require('../../database/models'), transaction);

      const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, attributes: ['id'], transaction });
      if (!extrusionArea) throw domainError('No existe el área activa de Extrusión para registrar el traslado.', 409);
      const previousStatus = queue.status;
      queue.extruder_id = targetMachineId;
      await queue.save({ transaction });

      await TraceabilityEvent.create({
        qr_code_id: qr.id,
        event_type: 'TRASLADO_MEZCLA_EXTRUSORA',
        entity_type: 'ExtruderQueue',
        entity_id: String(queue.id),
        from_status: previousStatus,
        to_status: previousStatus,
        from_area_id: extrusionArea.id,
        to_area_id: extrusionArea.id,
        performed_by: Number(userId),
        notes: String(notes || '').trim() || `Contenedor trasladado de ${sourceMachine.name} a ${targetMachine.name}.`,
        metadata: {
          queue_id: Number(queue.id),
          preparation_id: queue.process_preparation_id || null,
          mixture_qr: originalQr,
          formula_id: Number(queue.formula_id),
          from_extruder_id: Number(sourceMachine.id),
          from_extruder_code: sourceMachine.code || null,
          from_extruder_name: sourceMachine.name,
          to_extruder_id: Number(targetMachine.id),
          to_extruder_code: targetMachine.code || null,
          to_extruder_name: targetMachine.name,
          balance_kg_at_transfer: Number(remainingKg.toFixed(3)),
          transfer_shift_session_id: Number(shift_session_id),
        },
      }, { transaction });

      return {
        queue_id: Number(queue.id),
        mixture_qr: originalQr,
        formula_id: Number(queue.formula_id),
        from_extruder: { id: Number(sourceMachine.id), code: sourceMachine.code, name: sourceMachine.name },
        to_extruder: { id: Number(targetMachine.id), code: targetMachine.code, name: targetMachine.name },
        balance_kg: Number(remainingKg.toFixed(3)),
        transfer_shift_session_id: Number(shift_session_id),
      };
    });
  }

  async getPurgeMaterialCatalog() {
    const { Material } = require('../../database/models');
    return Material.findAll({ where: { is_active: true }, attributes: ['id', 'name'], order: [['name', 'ASC']] });
  }

  async getPurgeMaterialLots(materialId) {
    const { Material, Lote } = require('../../database/models');
    const material = await Material.findByPk(Number(materialId), { attributes: ['id'] });
    if (!material) throw Object.assign(new Error('Material de purga no encontrado.'), { statusCode: 404 });
    return Lote.findAll({
      where: { material_id: material.id, is_active: true, is_frozen: false },
      attributes: ['id', 'folio', 'available_amount', 'unit_cost', 'is_active'],
      order: [['date_received', 'DESC']],
    }).then((lots) => lots.filter((lot) => Number(lot.available_amount) > 0));
  }

  /**
   * Encola una mezcla ya preparada en una extrusora compatible.
   */
  async enqueueMix({ extruder_id, consumption_order_qr_id, formula_id, priority = 1, notes, shift_session_id = null, transaction = null }) {
    const machineId = Number(extruder_id);
    const { Extruder, ExtruderFormula, ExtruderQueue, Formula, FormulaIngredient, Material, ProcessPreparation, QrCode, TraceableItem, PtiProduct } = require('../../database/models');

    const extruder = await Extruder.findByPk(machineId, { transaction });

    if (!extruder && ![1, 2, 3, 4, 5, 6].includes(machineId)) {
      const error = new Error('Máquina no válida.');
      error.statusCode = 400;
      throw error;
    }

    const formula = await Formula.findByPk(formula_id, {
      include: [{ model: FormulaIngredient, as: 'ingredients', include: [{ model: Material, as: 'material' }] }],
      transaction,
    });

    if (!formula) {
      const error = new Error('Fórmula especificada no encontrada.');
      error.statusCode = 404;
      throw error;
    }

    const existingQueue = await ExtruderQueue.findOne({
      where: { consumption_order_qr_id, status: { [sequelize.Sequelize.Op.notIn]: ['COMPLETADA', 'CANCELADA'] } },
      transaction,
    });
    if (existingQueue) {
      throw Object.assign(new Error(`El contenedor ${consumption_order_qr_id} ya está en la cola ${existingQueue.id}.`), { statusCode: 409 });
    }
    if (!shift_session_id) throw Object.assign(new Error('Se requiere un turno operativo abierto para encolar mezclas.'), { statusCode: 409 });

    // A prepared mix QR is the production container identity. Preserve its
    // preparation link so transition scrap, consumption, FIFO history, and
    // queue depletion all reconcile against the same batch.
    const sourceQr = await QrCode.findOne({ where: { qr_code: consumption_order_qr_id }, attributes: ['id'], transaction });
    const preparedContainer = sourceQr && await TraceableItem.findOne({
      where: { qr_code_id: sourceQr.id, item_type: 'PREPARED_MIX' },
      transaction,
    });
    const preparation = sourceQr && (await ProcessPreparation.findOne({
      where: { destination_qr_code_id: sourceQr.id },
      order: [['id', 'DESC']],
      transaction,
    }) || (preparedContainer?.reference_folio
      ? await ProcessPreparation.findOne({ where: { folio: preparedContainer.reference_folio }, transaction })
      : null));
    if (preparation && Number(preparation.formula_id) !== Number(formula.id)) {
      throw Object.assign(new Error(`El QR ${consumption_order_qr_id} pertenece a una mezcla de otra fórmula.`), { statusCode: 409 });
    }

    await assertFormulaAllowedOnExtruder(formula, machineId, require('../../database/models'), transaction);

    const preservedPtiId = Number(preparedContainer?.metadata?.output_pti_product_id || 0);
    let outputPti = preservedPtiId ? await PtiProduct.findByPk(preservedPtiId, { attributes: ['id', 'color'], transaction }) : null;
    const preparedColor = preparedContainer?.metadata?.output_pti_color || preparation?.formula_snapshot?.output_color || null;
    if (!outputPti && preparedColor) {
      const formulaProducts = await PtiProduct.findAll({ where: { formula_id: formula.id }, attributes: ['id', 'color'], transaction });
      outputPti = formulaProducts.find((product) => normalizeColor(product.color) === normalizeColor(preparedColor)) || null;
    }
    if (!outputPti) {
      outputPti = await PtiProduct.findOne({
        where: { formula_id: formula.id, is_active: true },
        attributes: ['id', 'color'],
        transaction,
      });
    }

    const newQueue = await ExtruderQueue.create({
      extruder_id: machineId,
      consumption_order_qr_id,
      formula_id,
      process_preparation_id: preparation?.id || null,
      mixture_balance_initial_kg: Math.max(0, Number(preparedContainer?.quantity_current ?? preparation?.remaining_quantity_kg ?? preparation?.total_quantity ?? 0)),
      shift_session_id: Number(shift_session_id) || preparation?.shift_session_id || null,
      priority: Number(priority) || 1,
      status: 'EN_ESPERA',
      // Legacy column retained for schema compatibility. Silos feed the mixer,
      // and every queue item represents a complete prepared mixture.
      is_silo_kit: false,
      notes
    }, { transaction });

    if (preparedContainer && Number(preparedContainer.quantity_current) > 0.001) {
      preparedContainer.status = 'EN_PROCESO';
      await preparedContainer.save({ transaction });
    }
    await persistQueueOutputSnapshot(sequelize, newQueue.id, outputPti, transaction, preparedColor || preparation?.formula_snapshot?.output_color);

    return newQueue;
  }

  /**
   * Registra un rack de PTI vinculando un QR virgen ya generado para Extrusión.
   * Puntos 6 y 7: Soporta precio unitario y peso unitario por pieza.
   */
  async createPtiRack({ virgin_qr_code, max_capacity = 100, unit_price = 0, unit_weight_kg = null, userId, userAreaName }) {
    const { PtiRack, QrCode, Area, TraceableItem, TraceabilityEvent } = require('../../database/models');
    const qrCode = String(virgin_qr_code || '').trim().toUpperCase();
    if (!qrCode) throw domainError('Debes escanear un QR virgen para identificar el rack.', 400, 'PTI_RACK_VIRGIN_QR_REQUIRED');

    return sequelize.transaction(async (transaction) => {
      const area = await Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, transaction });
      if (!area) throw domainError('No existe el área activa EXTRUSION.', 409);
      const qr = await QrCode.findOne({ where: { qr_code: qrCode }, transaction, lock: transaction.LOCK.UPDATE });
      const virginStatuses = new Set(['GENERATED', 'AVAILABLE', 'UNASSIGNED', 'ASSIGNED']);
      if (!qr || !qr.is_active || !virginStatuses.has(String(qr.status || '').toUpperCase())) {
        throw domainError('El QR escaneado no es virgen o ya está en uso. Escanea uno disponible del lote de Extrusión.', 409, 'PTI_RACK_QR_NOT_VIRGIN');
      }
      if (qr.assigned_area_id && Number(qr.assigned_area_id) !== Number(area.id)) {
        throw domainError('El QR pertenece a otra área; no se asignó al rack.', 409, 'PTI_RACK_QR_WRONG_AREA');
      }
      const [existingRack, trace] = await Promise.all([
        PtiRack.findOne({ where: { qr_code: qrCode }, transaction }),
        TraceableItem.findOne({ where: { qr_code_id: qr.id }, transaction, attributes: ['id'] }),
      ]);
      if (existingRack || trace) throw domainError('Este QR ya tiene un rack o historial asociado y no puede reutilizarse.', 409, 'PTI_RACK_QR_ALREADY_BOUND');

      const previousStatus = qr.status;
      const previousAreaId = qr.assigned_area_id || null;
      const rackCode = `RACK-EXT-${String(qr.serial).slice(-12)}`.toUpperCase();
      if (await PtiRack.findOne({ where: { rack_code: rackCode }, transaction })) {
        throw domainError(`El identificador ${rackCode} ya existe. Escanea otro QR virgen.`, 409, 'PTI_RACK_CODE_COLLISION');
      }
      await qr.update({ purpose: 'PTI_RACK', assigned_area_id: Number(area.id), status: 'IN_USE' }, { transaction });
      const rack = await PtiRack.create({
        rack_code: rackCode,
        qr_code: qrCode,
        max_capacity: Number(max_capacity) || 100,
        current_quantity: 0,
        unit_price: Number(unit_price) || 0,
        unit_weight_kg: unit_weight_kg == null || unit_weight_kg === '' ? null : Number(unit_weight_kg),
        status: 'VACIO',
        location_name: String(userAreaName || 'Extrusión').trim(),
      }, { transaction });
      await TraceabilityEvent.create({
        qr_code_id: qr.id,
        event_type: 'ASIGNACION_QR_RACK_PTI',
        entity_type: 'PtiRack',
        entity_id: String(rack.id),
        from_status: previousStatus,
        to_status: 'IN_USE',
        from_area_id: previousAreaId,
        to_area_id: Number(area.id),
        performed_by: userId || null,
        notes: `QR virgen asignado al rack ${rack.rack_code}.`,
        metadata: { rack_code: rack.rack_code, qr_code: qrCode },
      }, { transaction });
      return rack;
    });
  }

  /**
   * Registra el peso bruto medido del rack y su tara; el perfil PTI determina
   * el neto estimado y la operación conserva las mediciones como evidencia.
   */
  async weighPtiRack(rackId, { gross_weight_kg, rack_tare_weight_kg, userId }) {
    const { PtiRack, PtiProduct, AuditLog } = require('../../database/models');
    return sequelize.transaction(async (transaction) => {
      const rack = await PtiRack.findByPk(Number(rackId), {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!rack) throw Object.assign(new Error('Rack no encontrado.'), { statusCode: 404 });
      if (Number(rack.current_quantity || 0) <= 0 || !rack.current_pti_product_id) {
        throw domainError('El rack debe contener carretes de un PTI antes de pesarse.', 409, 'PTI_RACK_NOT_READY_TO_WEIGH');
      }

      const pti = await PtiProduct.findByPk(rack.current_pti_product_id, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!pti) throw domainError('El PTI asignado al rack ya no existe.', 409, 'PTI_RACK_PRODUCT_MISSING');
      const profile = resolvePtiWeightProfile({
        unitWeightKg: pti.unit_weight_kg,
        emptySpoolWeightKg: pti.empty_spool_weight_kg,
        unitWeightIncludesSpoolTare: pti.unit_weight_includes_spool_tare,
      });
      const gross = Number(gross_weight_kg);
      const rackTare = Number(rack_tare_weight_kg);
      const quantity = Number(rack.current_quantity);
      if (!Number.isFinite(gross) || gross <= 0 || !Number.isFinite(rackTare) || rackTare < 0) {
        throw domainError('Captura un peso bruto medido y una tara de rack válidos.', 400, 'PTI_RACK_WEIGHING_INVALID');
      }
      const materialNet = calculateMeasuredRackNetMaterialKg({
        grossWeightKg: gross,
        rackTareWeightKg: rackTare,
        spools: quantity,
        emptySpoolWeightKg: profile.emptySpoolWeightKg,
      });
      const expectedNet = profile.configured
        ? calculateSpoolNetWeightKg({ spools: quantity, profile })
        : null;
      const before = {
        tare_weight_kg: rack.tare_weight_kg,
        weighed_gross_weight_kg: rack.weighed_gross_weight_kg,
        weighed_material_net_weight_kg: rack.weighed_material_net_weight_kg,
        weighed_quantity_spools: rack.weighed_quantity_spools,
        weighed_at: rack.weighed_at,
      };
      const weighedAt = new Date();
      await rack.update({
        tare_weight_kg: rackTare,
        weighed_gross_weight_kg: gross,
        weighed_material_net_weight_kg: materialNet,
        weighed_quantity_spools: quantity,
        weighed_at: weighedAt,
        weighed_by: userId || null,
      }, { transaction });
      await AuditLog.create({
        user_id: userId || null,
        action: 'WEIGH',
        entity_type: 'PtiRack',
        entity_id: String(rack.id),
        module: 'EXTRUSION',
        description: `Pesaje registrado para rack ${rack.rack_code}.`,
        before_data: before,
        after_data: {
          tare_weight_kg: rackTare,
          weighed_gross_weight_kg: gross,
          weighed_material_net_weight_kg: materialNet,
          weighed_quantity_spools: quantity,
          weighed_at: weighedAt,
        },
        metadata: {
          pti_product_id: pti.id,
          catalog_unit_weight_kg: profile.averageUnitWeightKg,
          unit_weight_includes_spool_tare: profile.unitWeightIncludesSpoolTare,
          empty_spool_weight_kg: profile.emptySpoolWeightKg,
          standard_net_weight_kg: expectedNet,
          measured_variance_kg: expectedNet == null ? null : Number((materialNet - expectedNet).toFixed(3)),
        },
      }, { transaction });
      return {
        rack_id: rack.id,
        rack_code: rack.rack_code,
        quantity_spools: quantity,
        gross_weight_kg: gross,
        rack_tare_weight_kg: rackTare,
        material_net_weight_kg: materialNet,
        weight_source: 'BASCULA',
        standard_net_weight_kg: expectedNet,
        measured_variance_kg: expectedNet == null ? null : Number((materialNet - expectedNet).toFixed(3)),
        weighed_at: weighedAt,
        weighed_by: userId || null,
      };
    });
  }

  async updatePtiRackPrice(rackId, { unit_price, unit_weight_kg }) {
    const { PtiRack, Material } = require('../../database/models');
    const rack = await PtiRack.findByPk(rackId, {
      include: [{ model: Material, as: 'currentPtiType' }]
    });
    if (!rack) {
      const error = new Error('Rack no encontrado');
      error.statusCode = 404;
      throw error;
    }
    if (unit_price !== undefined) rack.unit_price = Number(unit_price) || 0;
    if (unit_weight_kg !== undefined) {
      const weight = unit_weight_kg == null || unit_weight_kg === '' ? null : Number(unit_weight_kg);
      if (weight !== null && (!Number.isFinite(weight) || weight <= 0)) throw Object.assign(new Error('El peso unitario debe ser mayor a cero o quedar vacío.'), { statusCode: 400 });
      rack.unit_weight_kg = weight;
    }
    await rack.save();
    return rack;
  }

  /**
   * Obtiene todos los Racks de PTI con sus estados actuales y valorización total.
   */
  async getPtiRacks(activeShiftSessionId = null) {
    const { PtiRack, Material, PtiProduct, Formula } = require('../../database/models');
    const racks = await PtiRack.findAll({
      include: [
        { model: Material, as: 'currentPtiType' },
        {
          model: PtiProduct,
          as: 'currentPtiProduct',
          include: [{ model: Formula, as: 'formula', attributes: ['id', 'code', 'name', 'cost_index'] }]
        }
      ],
      order: [['rack_code', 'ASC']]
    });

    return racks.map((r) => {
      const plain = r.toJSON();
      const custodyShiftId = plain.custody_shift_session_id == null ? null : Number(plain.custody_shift_session_id);
      plain.custody_shift_session_id = custodyShiftId;
      plain.available_for_active_shift = activeShiftSessionId != null && (custodyShiftId == null || custodyShiftId === Number(activeShiftSessionId));
      plain.locked_until_shift_close = custodyShiftId != null && custodyShiftId !== Number(activeShiftSessionId || 0);
      const qty = Number(plain.current_quantity || 0);
      const price = Number(plain.unit_price || plain.currentPtiProduct?.unit_price || 0);
      plain.unit_price = price;
      let profile = null;
      try {
        if (plain.currentPtiProduct) profile = resolvePtiWeightProfile({
          unitWeightKg: plain.currentPtiProduct.unit_weight_kg,
          emptySpoolWeightKg: plain.currentPtiProduct.empty_spool_weight_kg,
          unitWeightIncludesSpoolTare: plain.currentPtiProduct.unit_weight_includes_spool_tare,
        });
      } catch {
        profile = null;
      }
      const weighingMatchesBalance = plain.weighed_at != null
        && Number(plain.weighed_quantity_spools) === qty;
      const measuredNetWeight = weighingMatchesBalance
        ? Number(plain.weighed_material_net_weight_kg)
        : null;
      const estimatedNetWeight = profile?.configured
        ? Number((qty * profile.netUnitWeightKg).toFixed(3))
        : null;
      plain.unit_weight_kg = profile?.averageUnitWeightKg ?? null;
      plain.net_unit_weight_kg = profile?.netUnitWeightKg ?? null;
      const unitCostPerKg = Number(plain.unit_cost_per_kg || 0);
      const transformedCostValue = unitCostPerKg > 0 && profile?.configured
        ? qty * profile.netUnitWeightKg * unitCostPerKg
        : null;
      plain.tare_weight_kg = plain.tare_weight_kg == null ? null : Number(plain.tare_weight_kg);
      plain.net_weight_kg = measuredNetWeight ?? estimatedNetWeight;
      plain.gross_weight_kg = weighingMatchesBalance ? Number(plain.weighed_gross_weight_kg) : null;
      plain.weight_source = weighingMatchesBalance ? 'BASCULA' : profile?.configured ? 'ESTIMADO' : null;
      plain.weighing_matches_balance = weighingMatchesBalance;
      plain.weighing_required = qty > 0 && !weighingMatchesBalance;
      plain.estimated_net_weight_kg = estimatedNetWeight;
      plain.container_type = plain.container_type || 'CARRITO';
      plain.total_value = Number((transformedCostValue ?? qty * price).toFixed(2));
      plain.transformed_cost_value = transformedCostValue == null ? null : Number(transformedCostValue.toFixed(2));
      plain.pti_product_name = plain.currentPtiProduct?.name || plain.currentPtiType?.name || (plain.current_pti_type_id ? `PTI #${plain.current_pti_type_id}` : 'Libre');
      return plain;
    });
  }

  async getPtiRacksForCurrentShift() {
    const activeShift = await findLatestOpenExtrusionShiftSession();
    return this.getPtiRacks(activeShift && !activeShift.handoff_ready_at ? activeShift.id : null);
  }

  /**
   * Punto 4: Divide una mezcla (de 500kg u otra cantidad) en 2 o más contenedores con QRs hijos.
   * Cada contenedor hijo conserva trazabilidad de la mezcla padre y su proporción de materiales.
   */
  async splitMixtureContainers({ parent_mixture_qr, containers, notes, userId }) {
    if (!parent_mixture_qr || !Array.isArray(containers) || containers.length < 2) {
      const error = new Error('Debes proporcionar el código QR de la mezcla padre y al menos 2 contenedores.');
      error.statusCode = 400;
      throw error;
    }

    const { QrCode, QrBatch, ProcessPreparation, ProcessPreparationInput, TraceabilityEvent } = require('../../database/models');

    return await sequelize.transaction(async (t) => {
      let qrBatch = await QrBatch.findOne({ transaction: t });
      if (!qrBatch) {
        qrBatch = await QrBatch.create({
          code: `BATCH-${Date.now()}`,
          batch_type: 'PROCESS',
          prefix: 'PRC',
          start_serial: 1,
          end_serial: 10000,
          quantity: 10000,
          status: 'ACTIVE',
          created_by: userId || 1
        }, { transaction: t });
      }

      let prep = await ProcessPreparation.findOne({
        where: { folio: parent_mixture_qr },
        include: [{ model: ProcessPreparationInput, as: 'inputs', required: false }],
        transaction: t
      });

      const parentTotalWeight = prep ? Number(prep.total_quantity) : 500.00;
      const splitResults = [];
      const now = new Date();

      for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        const containerNum = c.container_number || (i + 1);
        const childQr = `${parent_mixture_qr}-C${containerNum}`;
        const containerWeight = Number(c.weight_kg) || Number((parentTotalWeight / containers.length).toFixed(2));

        // Crear QR para el contenedor hijo
        const [qrRecord] = await QrCode.findOrCreate({
          where: { qr_code: childQr },
          defaults: {
            serial: Math.floor(Date.now() / 1000) * 100 + containerNum,
            batch_id: qrBatch.id,
            created_by: userId || 1,
            status: 'ASSIGNED',
            purpose: 'MIXTURE_CONTAINER',
            is_active: true
          },
          transaction: t
        });

        // Registrar evento de trazabilidad genealógica
        await TraceabilityEvent.create({
          qr_code_id: qrRecord.id,
          event_type: 'SPLIT_CONTAINER',
          entity_type: 'PROCESS_PREPARATION',
          entity_id: prep ? prep.id.toString() : '500KG-BATCH',
          performed_by: userId || 1,
          notes: notes || `Sub-contenedor ${containerNum}/${containers.length} generado con ${containerWeight} kg de mezcla (Total lote padre: ${parentTotalWeight} kg).`,
          metadata: {
            parent_mixture_qr,
            container_number: containerNum,
            container_weight_kg: containerWeight,
            total_parent_weight_kg: parentTotalWeight,
            split_at: now
          }
        }, { transaction: t });

        splitResults.push({
          container_number: containerNum,
          qr_code: childQr,
          container_weight_kg: containerWeight,
          total_batch_weight_kg: parentTotalWeight,
          parent_mixture_qr
        });
      }

      return {
        message: `Mezcla ${parent_mixture_qr} dividida exitosamente en ${containers.length} sub-contenedores con QR identificador y trazabilidad completa.`,
        parent_mixture_qr,
        total_batch_weight_kg: parentTotalWeight,
        containers: splitResults
      };
    });
  }

  /**
   * Puntos 2 y 2.1: Registro de cambio espontáneo de fórmula/mezcla en extrusora.
   * Registra merma de transición y bobinas salientes del lote anterior y nuevo.
   */
  async recordMixtureTransition({
    extruder_id,
    from_mixture_qr,
    to_mixture_qr,
    transition_scrap_kg,
    scrap_items = [],
    last_pti_quantity = 0,
    first_pti_quantity = 0,
    purge_weight_kg,
    remnant_weight_kg,
    reason = 'CAMBIO_DE_FORMULA',
    notes,
    userId,
    shift_session_id
  }) {
    const { ExtruderQueue } = require('../../database/models');
    const machineId = Number(extruder_id);
    const [previousQueue, nextQueue] = await Promise.all([
      ExtruderQueue.findOne({ where: { extruder_id: machineId, consumption_order_qr_id: from_mixture_qr } }),
      ExtruderQueue.findOne({ where: { extruder_id: machineId, consumption_order_qr_id: to_mixture_qr } }),
    ]);
    if (!previousQueue || !nextQueue) {
      const error = new Error('Los QR de mezcla anterior y nueva deben pertenecer a la cola de la extrusora indicada.');
      error.statusCode = 404;
      throw error;
    }
    if (previousQueue.status !== 'ACTIVA') {
      const error = new Error('La mezcla anterior no está activa; no se puede registrar esta transición.');
      error.statusCode = 409;
      throw error;
    }
    if (!Array.isArray(scrap_items) || scrap_items.length === 0) {
      throw Object.assign(new Error('La transición requiere sus componentes de merma clasificados y, para mezcla combinada, su proporción estimada.'), { statusCode: 400 });
    }
    const transitionItems = scrap_items.map((item) => ({
      ...item,
      estimated_weight_kg: item.estimated_weight_kg ?? (scrap_items.length === 1 ? transition_scrap_kg : undefined),
    }));
    const result = await this.switchQueuePriority({
      extruder_id: machineId,
      target_queue_id: nextQueue.id,
      shift_session_id,
      purge_weight_kg,
      remnant_weight_kg,
      scrap_items: transitionItems,
      notes: notes || `${reason}. Bobinas lote previo: ${last_pti_quantity}; bobinas lote nuevo: ${first_pti_quantity}.`,
      userId,
    });
    return {
      ...result,
      message: `Transición de mezcla registrada en Extrusora ${machineId}.`,
      from_mixture_qr,
      to_mixture_qr,
      last_pti_quantity: Number(last_pti_quantity),
      first_pti_quantity: Number(first_pti_quantity),
    };
  }

  /**
   * Puntos 3 y 3.2: Calcula la valorización total del proceso de producción en Extrusión.
   * Incluye mezclas en cola, mezclas activas (en proceso) y PTI generado en racks.
   */
  async getExtrusionValuation({ cost_index = 1.15 } = {}) {
    const { ExtruderQueue, Formula, FormulaIngredient, Material, PtiRack, PtiProduct, Lote, ProcessPreparation, Silo } = require('../../database/models');
    const factor = Number(cost_index) || 1.15;
    const consumptionService = require('./services/consumption.service');

    const queues = await ExtruderQueue.findAll({
      where: { status: ['EN_ESPERA', 'ACTIVA'] },
      include: [{
        model: Formula,
        as: 'formula',
        include: [{
          model: FormulaIngredient,
          as: 'ingredients',
          include: [{ model: Material, as: 'material' }]
        }]
      }, { model: ProcessPreparation, as: 'preparation', required: false }]
    });

    const estimateFormulaCost = async (formula) => {
      if (!formula || !formula.ingredients?.length) return null;
      let rawCost = 0;
      for (const ing of formula.ingredients) {
        // Aun en registros heredados, el contenedor representa mezcla completa:
        // el PP del silo ya se incorporó en el mezclador y su costo cuenta aquí.
        const qty = Number(ing.quantity || 0);
        const lastLote = await Lote.findOne({
          where: { material_id: ing.material_id },
          // Queue valuation uses only these fields; avoid loading unrelated lot data.
          attributes: ['material_id', 'unit_cost', 'created_at'],
          order: [['created_at', 'DESC']]
        });
        const unitCost = lastLote && Number(lastLote.unit_cost) > 0 ? Number(lastLote.unit_cost) : null;
        if (unitCost == null) return null;
        rawCost += qty * unitCost;
      }
      return Number((rawCost * factor).toFixed(2));
    };

    let queuedValue = 0;
    let activeValue = 0;
    const queuedItems = [];
    const activeItems = [];
    const seenPreparations = new Set();
    let pendingMixValuations = 0;

    for (const q of queues) {
      const isSilo = Boolean(q.is_silo_kit);
      let val = null;
      if (q.preparation) {
        if (seenPreparations.has(q.preparation.id)) continue;
        seenPreparations.add(q.preparation.id);
        const remainingKg = Number(q.preparation.remaining_quantity_kg || 0);
        const transformedCostPerKg = q.preparation.transformed_cost_per_kg == null
          ? null
          : Number(q.preparation.transformed_cost_per_kg);
        val = transformedCostPerKg == null ? null : Number((remainingKg * transformedCostPerKg).toFixed(2));
      } else {
        val = await estimateFormulaCost(q.formula);
      }
      if (val == null) pendingMixValuations += 1;
      if (q.status === 'EN_ESPERA') {
        if (val != null) queuedValue += val;
        queuedItems.push({ id: q.id, extruder_id: q.extruder_id, qr: q.consumption_order_qr_id, value: val, valuation_pending: val == null, is_silo_kit: isSilo });
      } else if (q.status === 'ACTIVA') {
        if (val != null) activeValue += val;
        activeItems.push({ id: q.id, extruder_id: q.extruder_id, qr: q.consumption_order_qr_id, value: val, valuation_pending: val == null, is_silo_kit: isSilo });
      }
    }

    const racks = await PtiRack.findAll({
      include: [
        { model: Material, as: 'currentPtiType' },
        { model: PtiProduct, as: 'currentPtiProduct' },
      ]
    });

    let ptiRacksValue = 0;
    const racksData = racks.map(r => {
      const qty = Number(r.current_quantity || 0);
      const unitPrice = Number(r.unit_price || r.currentPtiProduct?.unit_price || 0);
      const unitWeight = Number(r.unit_weight_kg || r.currentPtiProduct?.unit_weight_kg || 0);
      const unitCostPerKg = Number(r.unit_cost_per_kg || 0);
      const hasTransformedCost = unitCostPerKg > 0 && unitWeight > 0;
      const totalVal = Number((hasTransformedCost ? qty * unitWeight * unitCostPerKg : qty * unitPrice).toFixed(2));
      ptiRacksValue += totalVal;
      return {
        id: r.id,
        rack_code: r.rack_code,
        current_quantity: qty,
        unit_price: unitPrice,
        unit_weight_kg: unitWeight > 0 ? unitWeight : null,
        unit_cost_per_kg: unitCostPerKg > 0 ? unitCostPerKg : null,
        total_value: totalVal,
        valuation_source: hasTransformedCost ? 'COSTO_TRANSFORMADO' : (unitPrice > 0 ? 'PRECIO_UNITARIO_HISTORICO' : 'SIN_VALOR_CONFIGURADO'),
        pti_type: r.currentPtiType?.name || 'Libre'
      };
    });

    // Auditoría de Silos
    const silos = await Silo.findAll({ where: { is_active: true } });
    let totalSilosStockKg = 0;
    let totalSilosValue = 0;
    const silosData = silos.map(s => {
      const stock = Number(s.current_stock_kg || 0);
      const val = Number((stock * Number(s.unit_cost || 0)).toFixed(2));
      totalSilosStockKg += stock;
      totalSilosValue += val;
      return {
        id: s.id,
        code: s.code,
        name: s.name,
        current_stock_kg: stock,
        current_lot_type: s.current_lot_type,
        current_lot_number: s.current_lot_number,
        unit_cost: Number(s.unit_cost),
        value: val
      };
    });

    const totalExtrusionWipValue = Number((queuedValue + activeValue + ptiRacksValue).toFixed(2));

    return {
      cost_index: factor,
      queued_mixes_value: Number(queuedValue.toFixed(2)),
      active_mixes_value: Number(activeValue.toFixed(2)),
      pti_racks_value: Number(ptiRacksValue.toFixed(2)),
      total_extrusion_wip_value: totalExtrusionWipValue,
      queued_items_count: queuedItems.length,
      active_items_count: activeItems.length,
      pending_mix_valuations_count: pendingMixValuations,
      racks_count: racks.length,
      racks: racksData,
      silos_valuation: {
        total_stock_kg: Number(totalSilosStockKg.toFixed(2)),
        total_value: Number(totalSilosValue.toFixed(2)),
        silos: silosData
      }
    };
  }

  /**
   * Calcula el costo de materiales, valor transformado con cost_index y precio sugerido por PTI.
   * Regla de Oro #2 y #6: El backend calcula todos los montos e indicadores; el frontend solo visualiza.
   */
  async calculateFormulaCosts(formula) {
    const { Lote } = require('../../database/models');
    let rawMaterialsCost = 0;
    let hasCompleteLotCosts = true;
    const plain = formula.toJSON ? formula.toJSON() : formula;

    if (plain.ingredients && Array.isArray(plain.ingredients)) {
      for (const ing of plain.ingredients) {
        const qty = Number(ing.quantity || 0);
        const lastLote = await Lote.findOne({
          where: { material_id: ing.material_id },
          // Formula listing only needs these fields. Selecting every Lote attribute
          // couples this read endpoint to unrelated package/invoice schema migrations.
          attributes: ['material_id', 'unit_cost', 'created_at'],
          order: [['created_at', 'DESC']]
        });
        const unitCost = lastLote && Number(lastLote.unit_cost) > 0 ? Number(lastLote.unit_cost) : null;
        if (unitCost == null) {
          hasCompleteLotCosts = false;
          continue;
        }
        rawMaterialsCost += qty * unitCost;
      }
    } else {
      hasCompleteLotCosts = false;
    }

    const costIndex = Number(plain.cost_index) > 0 ? Number(plain.cost_index) : null;
    const completeRawCost = hasCompleteLotCosts ? Number(rawMaterialsCost.toFixed(2)) : null;
    const transformedMixtureValue = completeRawCost == null || costIndex == null
      ? null
      : Number((completeRawCost * costIndex).toFixed(2));
    const expectedPieces = Number(plain.expected_yield_pieces) || 0;
    const suggestedPtiUnitPrice = transformedMixtureValue != null && expectedPieces > 0
      ? Number((transformedMixtureValue / expectedPieces).toFixed(2))
      : null;

    return {
      ...plain,
      cost_index: costIndex,
      raw_materials_cost: completeRawCost,
      transformed_mixture_value: transformedMixtureValue,
      suggested_pti_unit_price: suggestedPtiUnitPrice
    };
  }

  /**
   * Obtiene las fórmulas de extrusión con ingredientes, catálogo de PTIs asociados
   * y valor transformado calculado con su índice de multiplicación.
   */
  async getExtrusionFormulas(query = {}) {
    const { Formula, FormulaIngredient, Material, PtiProduct, Tag } = require('../../database/models');
    const where = {};
    if (query.is_active !== 'ALL' && query.is_active !== undefined) {
      where.is_active = query.is_active === 'true' || query.is_active === true;
    } else if (query.is_active === undefined) {
      where.is_active = true;
    }

    const formulas = await Formula.findAll({
      where,
      include: [
        {
          model: FormulaIngredient,
          as: 'ingredients',
          include: [{ model: Material, as: 'material' }, { model: Tag, as: 'equivalenceTag' }]
        },
        {
          model: PtiProduct,
          as: 'ptiProducts'
        }
      ],
      order: [['name', 'ASC']]
    });

    const enriched = [];
    for (const f of formulas) {
      enriched.push({
        ...await this.calculateFormulaCosts(f),
        output_color: getFormulaOutputColorLabel(f),
      });
    }
    return enriched;
  }

  /**
   * Registra merma / scrap operativo directamente para una extrusora o mezcla.
   * Regla de Oro: El backend calcula el balance y almacena el pesaje con trazabilidad.
   */
  async registerOperationalScrap({
    extruder_id,
    mixture_qr_id,
    scrap_weight_kg,
    estimated_weight_kg,
    actual_weight_kg,
    reason = 'DESPERDICIO_OPERATIVO',
    category = 'OPERATIVA',
    color,
    shift_code,
    shift_session_id,
    source_material_id,
    source_lote_id,
    notes,
    userId,
  }) {
    const measured = actual_weight_kg == null ? (estimated_weight_kg == null ? scrap_weight_kg : null) : actual_weight_kg;
    const estimate = estimated_weight_kg == null ? (scrap_weight_kg == null ? null : scrap_weight_kg) : estimated_weight_kg;
    const effectiveWeight = Number(measured ?? estimate);
    if (!Number.isFinite(effectiveWeight) || effectiveWeight <= 0) {
      const error = new Error('Captura un peso estimado o real mayor a 0 kg.');
      error.statusCode = 400;
      throw error;
    }

    const { Extruder, ExtrusionScrapLog, ExtruderQueue, ProcessPreparation, Lote } = require('../../database/models');
    const machineId = Number(extruder_id);
    const log = await sequelize.transaction(async (transaction) => {
      const machine = await Extruder.findByPk(machineId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!machine || !machine.is_active) {
        const error = new Error(`Máquina ID ${machineId} no válida o inactiva.`);
        error.statusCode = 400;
        throw error;
      }

      let mixQr = category === 'MATERIAL_PURGA' ? null : mixture_qr_id;
      if (!mixQr && category !== 'MATERIAL_PURGA') {
        const active = await ExtruderQueue.findOne({ where: { extruder_id: machineId, status: 'ACTIVA' }, transaction, lock: transaction.LOCK.UPDATE });
        mixQr = active?.consumption_order_qr_id;
      }
      if (!mixQr && category !== 'MATERIAL_PURGA') {
        const error = new Error('Indica la mezcla de origen del scrap o selecciona una mezcla activa.');
        error.statusCode = 400;
        throw error;
      }

      const queue = mixQr && category !== 'MATERIAL_PURGA' && await ExtruderQueue.findOne({ where: { extruder_id: machineId, consumption_order_qr_id: mixQr }, transaction });
      const prep = queue?.process_preparation_id
        ? await ProcessPreparation.findByPk(queue.process_preparation_id, { transaction, lock: transaction.LOCK.UPDATE })
        : null;
      const containerTraceable = queue ? await this.getPreparedMixTraceableItem(mixQr, transaction, true) : null;
      if (prep?.remaining_quantity_kg != null && Number(prep.remaining_quantity_kg) < effectiveWeight) {
        const error = new Error(`La merma excede el saldo de mezcla disponible (${Number(prep.remaining_quantity_kg).toFixed(3)} kg).`);
        error.statusCode = 409;
        throw error;
      }
      if (containerTraceable && Number(containerTraceable.quantity_current) + 0.001 < effectiveWeight) {
        throw Object.assign(new Error(`La merma excede el saldo del contenedor ${mixQr} (${Number(containerTraceable.quantity_current).toFixed(3)} kg).`), { statusCode: 409 });
      }

      let unitCost = null;
      let costStatus = 'PENDIENTE_COSTO';
      let purgeLote = null;
      if (category === 'MATERIAL_PURGA') {
        if (!source_lote_id || !source_material_id) throw Object.assign(new Error('La purga requiere material y lote de origen.'), { statusCode: 400 });
        purgeLote = await Lote.findOne({
          where: { id: source_lote_id, material_id: source_material_id, is_active: true, is_frozen: false },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (!purgeLote) throw Object.assign(new Error('El lote de purga no existe, está inactivo o pertenece a otro material.'), { statusCode: 409 });
        if (purgeLote.unit_cost != null && Number(purgeLote.unit_cost) >= 0) {
          unitCost = Number(purgeLote.unit_cost);
          costStatus = measured == null ? 'PENDIENTE_PESAJE' : 'VALUADO';
        }
      } else if (prep?.transformed_cost_per_kg != null) {
        unitCost = Number(prep.transformed_cost_per_kg);
        costStatus = measured == null ? 'PENDIENTE_PESAJE' : 'VALUADO';
      }

      const scrapLog = await ExtrusionScrapLog.create({
        extruder_id: machineId,
        from_mixture_qr_id: mixQr || 'MATERIAL_PURGA',
        to_mixture_qr_id: null,
        scrap_weight_kg: effectiveWeight,
        estimated_weight_kg: estimate == null ? null : Number(estimate),
        actual_weight_kg: measured == null ? null : Number(measured),
        reason,
        category,
        color: color || null,
        shift_code: shift_code || 'TURNO_1',
        source_material_id: source_material_id || null,
        source_lote_id: source_lote_id || null,
        actual_weight_method: measured == null ? 'ESTIMADO_POR_EVENTO' : 'PESAJE_DIRECTO',
        valuation_unit_cost: unitCost,
        valuation_total_cost: unitCost == null ? null : Number((effectiveWeight * unitCost).toFixed(4)),
        valuation_status: costStatus,
        mixture_consumption_applied: Boolean(prep || containerTraceable),
        weighed_by: measured == null ? null : (userId || null),
        weighed_at: measured == null ? null : new Date(),
        notes: notes || null,
        logged_by: userId || null,
      }, { transaction });

      if (prep) {
        prep.remaining_quantity_kg = Math.max(0, Number((Number(prep.remaining_quantity_kg) - effectiveWeight).toFixed(3)));
        await prep.save({ transaction });
      }
      if (containerTraceable) {
        containerTraceable.quantity_current = Math.max(0, Number((Number(containerTraceable.quantity_current) - effectiveWeight).toFixed(3)));
        containerTraceable.status = containerTraceable.quantity_current <= 0.001 ? 'CONSUMIDO' : 'EN_PROCESO';
        containerTraceable.updated_by = userId || null;
        await containerTraceable.save({ transaction });
      }
      if (category === 'MATERIAL_PURGA') {
        await this.reconcilePurgeMaterialStock({
          loteId: purgeLote.id,
          quantityDelta: effectiveWeight,
          userId,
          transaction,
          reason: `Merma de purga extrusión (${scrapLog.id})`,
        });
      }
      const queueCompletion = await this.completeQueueIfDepleted(queue, prep, containerTraceable, transaction, userId);
      return { scrap_log: scrapLog, queue_completion: queueCompletion };
    });

    const balance = log.scrap_log.from_mixture_qr_id === 'MATERIAL_PURGA' ? null : await this.getMassBalance(log.scrap_log.from_mixture_qr_id);
    return {
      message: `Merma de ${effectiveWeight} kg registrada correctamente.`,
      scrap_log: log.scrap_log,
      mass_balance: balance,
      queue_completion: log.queue_completion,
    };
  }

  async adjustScrapWeight({ scrap_log_id, actual_weight_kg, correction_reason, shift_session_id, userId }) {
    const actual = Number(actual_weight_kg);
    if (!Number.isFinite(actual) || actual <= 0 || !correction_reason?.trim()) {
      const error = new Error('El peso real debe ser mayor a cero y requiere motivo de ajuste.');
      error.statusCode = 400;
      throw error;
    }
    const { ExtrusionScrapLog, ExtrusionScrapAdjustment, ExtruderQueue, ProcessPreparation, Lote } = require('../../database/models');
    const log = await sequelize.transaction(async (transaction) => {
      const scrap = await ExtrusionScrapLog.findByPk(scrap_log_id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!scrap) {
        const error = new Error('Registro de scrap no encontrado.');
        error.statusCode = 404;
        throw error;
      }
      if (!shift_session_id || Number(scrap.shift_session_id) !== Number(shift_session_id)) {
        throw Object.assign(new Error('Solo se puede ajustar scrap generado durante el turno operativo abierto. Los cierres anteriores quedan inmutables.'), { statusCode: 409 });
      }
      const previous = Number(scrap.actual_weight_kg ?? scrap.estimated_weight_kg ?? scrap.scrap_weight_kg);
      await ExtrusionScrapAdjustment.create({
        scrap_log_id: scrap.id,
        previous_weight_kg: previous,
        corrected_weight_kg: actual,
        correction_reason: correction_reason.trim(),
        corrected_by: userId || null,
      }, { transaction });

      const oldDebits = scrap.mixture_consumption_applied
        ? await this.getScrapMixtureDebits(scrap, previous, transaction)
        : [];
      const newDebits = await this.getScrapMixtureDebits(scrap, actual, transaction);
      await this.applyPreparationDebitDelta(oldDebits, newDebits, transaction);
      if (scrap.category === 'MATERIAL_PURGA' && scrap.source_lote_id) {
        await this.reconcilePurgeMaterialStock({
          loteId: scrap.source_lote_id,
          quantityDelta: actual - previous,
          userId,
          transaction,
          reason: `Ajuste de pesaje de purga (${scrap.id})`,
        });
      }

      scrap.actual_weight_kg = actual;
      scrap.scrap_weight_kg = actual;
      scrap.weighed_by = userId || null;
      scrap.weighed_at = new Date();
      scrap.mixture_consumption_applied = newDebits.length > 0;
      scrap.valuation_status = 'PENDIENTE_COSTO';
      await this.valueScrapLog(scrap, transaction, actual);
      await scrap.save({ transaction });
      return scrap;
    });
    const balance = log.from_mixture_qr_id === 'MATERIAL_PURGA' ? null : await this.getMassBalance(log.from_mixture_qr_id);
    return { scrap_log: log, mass_balance: balance };
  }

  async getScrapMixtureDebits(scrap, weightKg, transaction) {
    if (scrap.category === 'MATERIAL_PURGA') return [];
    const { ExtruderQueue } = require('../../database/models');
    const fromQueue = await ExtruderQueue.findOne({ where: { consumption_order_qr_id: scrap.from_mixture_qr_id }, transaction });
    const toQueue = scrap.to_mixture_qr_id
      ? await ExtruderQueue.findOne({ where: { consumption_order_qr_id: scrap.to_mixture_qr_id }, transaction })
      : null;
    const hasTransition = Boolean(toQueue);
    if (!hasTransition) return fromQueue ? [{ preparationId: fromQueue.process_preparation_id, mixtureQr: fromQueue.consumption_order_qr_id, quantity: Number(weightKg) }] : [];

    let fromShare = scrap.from_mix_share == null ? null : Number(scrap.from_mix_share);
    let toShare = scrap.to_mix_share == null ? null : Number(scrap.to_mix_share);
    if (['MEZCLA_ANTERIOR', 'SCRAP_ESPECIAL'].includes(scrap.category)) { fromShare = 100; toShare = 0; }
    if (scrap.category === 'MEZCLA_NUEVA') { fromShare = 0; toShare = 100; }
    if (fromShare == null || toShare == null || Math.abs(fromShare + toShare - 100) > 0.01) return [];
    return [
      { preparationId: fromQueue?.process_preparation_id, mixtureQr: fromQueue?.consumption_order_qr_id, quantity: Number((weightKg * fromShare / 100).toFixed(3)) },
      { preparationId: toQueue?.process_preparation_id, mixtureQr: toQueue?.consumption_order_qr_id, quantity: Number((weightKg * toShare / 100).toFixed(3)) },
    ].filter((item) => item.mixtureQr && item.quantity > 0);
  }

  async applyPreparationDebitDelta(previousDebits, nextDebits, transaction) {
    const deltaByPreparation = new Map();
    const deltaByQr = new Map();
    for (const debit of previousDebits) {
      if (debit.preparationId) deltaByPreparation.set(debit.preparationId, (deltaByPreparation.get(debit.preparationId) || 0) + debit.quantity);
      if (debit.mixtureQr) deltaByQr.set(debit.mixtureQr, (deltaByQr.get(debit.mixtureQr) || 0) + debit.quantity);
    }
    for (const debit of nextDebits) {
      if (debit.preparationId) deltaByPreparation.set(debit.preparationId, (deltaByPreparation.get(debit.preparationId) || 0) - debit.quantity);
      if (debit.mixtureQr) deltaByQr.set(debit.mixtureQr, (deltaByQr.get(debit.mixtureQr) || 0) - debit.quantity);
    }
    const { ProcessPreparation } = require('../../database/models');
    for (const [preparationId, addBackKg] of deltaByPreparation) {
      const prep = await ProcessPreparation.findByPk(preparationId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!prep || prep.remaining_quantity_kg == null) continue;
      const nextBalance = Number((Number(prep.remaining_quantity_kg) + addBackKg).toFixed(3));
      // Keep the ledger non-negative; any measured overrun remains visible as a mass-balance variance.
      prep.remaining_quantity_kg = Math.max(0, nextBalance);
      await prep.save({ transaction });
    }
    for (const [mixtureQr, deltaKg] of deltaByQr) {
      const traceable = await this.getPreparedMixTraceableItem(mixtureQr, transaction, true);
      if (!traceable) continue;
      const nextBalance = Number((Number(traceable.quantity_current) + deltaKg).toFixed(3));
      traceable.quantity_current = Math.max(0, nextBalance);
      traceable.status = traceable.quantity_current <= 0.001 ? 'CONSUMIDO' : 'EN_PROCESO';
      await traceable.save({ transaction });
    }
  }

  async valueScrapLog(scrap, transaction, weightKg) {
    const { ExtruderQueue, ProcessPreparation, Lote } = require('../../database/models');
    let unitCost = null;
    if (scrap.category === 'MATERIAL_PURGA') {
      const lote = scrap.source_lote_id ? await Lote.findByPk(scrap.source_lote_id, { transaction }) : null;
      if (lote && Number(lote.unit_cost) >= 0) unitCost = Number(lote.unit_cost);
    } else if (scrap.to_mixture_qr_id) {
      const debits = await this.getScrapMixtureDebits(scrap, 100, transaction);
      if (debits.length) {
        const queueIds = [scrap.from_mixture_qr_id, scrap.to_mixture_qr_id];
        const queues = await ExtruderQueue.findAll({ where: { consumption_order_qr_id: queueIds }, transaction });
        const prepIds = queues.map((queue) => queue.process_preparation_id).filter(Boolean);
        const preps = await ProcessPreparation.findAll({ where: { id: prepIds }, transaction });
        const fromShare = Number(scrap.from_mix_share);
        const toShare = Number(scrap.to_mix_share);
        const fromPrep = queues.find((queue) => queue.consumption_order_qr_id === scrap.from_mixture_qr_id)?.process_preparation_id;
        const toPrep = queues.find((queue) => queue.consumption_order_qr_id === scrap.to_mixture_qr_id)?.process_preparation_id;
        const fromCost = Number(preps.find((prep) => prep.id === fromPrep)?.transformed_cost_per_kg);
        const toCost = Number(preps.find((prep) => prep.id === toPrep)?.transformed_cost_per_kg);
        if (Number.isFinite(fromCost) && Number.isFinite(toCost) && Number.isFinite(fromShare) && Number.isFinite(toShare) && Math.abs(fromShare + toShare - 100) < 0.01) {
          unitCost = (fromCost * fromShare + toCost * toShare) / 100;
        } else if (['MEZCLA_ANTERIOR', 'SCRAP_ESPECIAL'].includes(scrap.category) && Number.isFinite(fromCost)) unitCost = fromCost;
        else if (scrap.category === 'MEZCLA_NUEVA' && Number.isFinite(toCost)) unitCost = toCost;
      }
    } else {
      const queue = await ExtruderQueue.findOne({ where: { consumption_order_qr_id: scrap.from_mixture_qr_id }, transaction });
      const prep = queue?.process_preparation_id ? await ProcessPreparation.findByPk(queue.process_preparation_id, { transaction }) : null;
      if (prep?.transformed_cost_per_kg != null) unitCost = Number(prep.transformed_cost_per_kg);
    }
    scrap.valuation_unit_cost = unitCost;
    scrap.valuation_total_cost = unitCost == null ? null : Number((Number(weightKg) * unitCost).toFixed(4));
    scrap.valuation_status = unitCost == null ? 'PENDIENTE_COSTO' : 'VALUADO';
  }

  async getExtrusionShiftActivity({ shift_date, shift_code, extruder_id, shift_session_id }, options = {}) {
    const transaction = options.transaction;
    const transactionOptions = transaction ? { transaction } : {};
    const { Extruder, ExtruderQueue, Formula, ExtrusionProductionEntry, ExtrusionTransition, ExtrusionShiftMixtureHandoff, ProcessPreparation, ExtrusionShiftSession, TraceabilityEvent } = require('../../database/models');
    let shiftSession = null;
    if (shift_session_id) {
      shiftSession = await ExtrusionShiftSession.findByPk(Number(shift_session_id), { ...transactionOptions });
      if (!shiftSession) throw Object.assign(new Error('La sesión de turno seleccionada ya no existe.'), { statusCode: 404 });
      if (shiftSession && (String(shiftSession.shift_date).slice(0, 10) !== String(shift_date).slice(0, 10)
        || String(shiftSession.shift_code) !== String(shift_code))) {
        throw Object.assign(new Error('La sesión de turno no coincide con la fecha y turno seleccionados.'), { statusCode: 400 });
      }
    }
    if (!shiftSession && shift_date && shift_code) {
      // Si hubo sesiones duplicadas durante pruebas/reintentos, el cierre debe
      // consultar la sesión abierta actual; si no hay una, usa la más reciente.
      shiftSession = await ExtrusionShiftSession.findOne({
        where: { shift_date, shift_code, closed_at: null },
        order: [['opened_at', 'DESC'], ['id', 'DESC']],
        ...transactionOptions,
      }) || await ExtrusionShiftSession.findOne({
        where: { shift_date, shift_code },
        order: [['opened_at', 'DESC'], ['id', 'DESC']],
        ...transactionOptions,
      });
    }
    const schedule = shiftSession ? null : await this.getExtrusionShiftSchedule({ includeNextCode: false });
    const { start, end } = shiftSession
      ? { start: shiftSession.opened_at, end: shiftSession.closed_at || new Date() }
      : getExtrusionShiftWindow(shift_date, shift_code, schedule);
    const machineFilter = extruder_id ? { extruder_id: Number(extruder_id) } : {};
    const transferEvents = await TraceabilityEvent.findAll({
      where: {
        entity_type: 'ExtruderQueue',
        event_type: 'TRASLADO_MEZCLA_EXTRUSORA',
        created_at: { [Op.gte]: start, [Op.lt]: end },
      },
      attributes: ['entity_id', 'metadata', 'performed_by', 'createdAt', 'notes'],
      order: [['createdAt', 'ASC']],
      ...transactionOptions,
    });
    const mixtureTransfers = transferEvents
      .filter((event) => !extruder_id
        || Number(event.metadata?.from_extruder_id) === Number(extruder_id)
        || Number(event.metadata?.to_extruder_id) === Number(extruder_id))
      .map((event) => ({
        queue_id: Number(event.entity_id),
        mixture_qr: event.metadata?.mixture_qr || null,
        formula_id: Number(event.metadata?.formula_id) || null,
        preparation_id: Number(event.metadata?.preparation_id) || null,
        from_extruder_id: Number(event.metadata?.from_extruder_id),
        from_extruder_name: event.metadata?.from_extruder_name || null,
        to_extruder_id: Number(event.metadata?.to_extruder_id),
        to_extruder_name: event.metadata?.to_extruder_name || null,
        balance_kg: Number(event.metadata?.balance_kg_at_transfer || 0),
        transfer_shift_session_id: Number(event.metadata?.transfer_shift_session_id) || null,
        transferred_at: event.createdAt,
        transferred_by: Number(event.performed_by),
        notes: event.notes || null,
      }));
    const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION' }, attributes: ['id'], ...transactionOptions });
    const preparationShiftScope = shiftSession
      ? { [Op.or]: [{ prepared_at: { [Op.gte]: start, [Op.lt]: end } }, { shift_session_id: shiftSession.id }] }
      : { prepared_at: { [Op.gte]: start, [Op.lt]: end } };
    const preparations = extrusionArea ? await ProcessPreparation.findAll({
      // Session linkage is authoritative when timestamps predate session.opened_at
      // (e.g. a prepared batch attached during recovery or handoff).
      where: { to_area_id: extrusionArea.id, ...preparationShiftScope },
      attributes: ['id', 'folio', 'formula_id', 'prepared_at', 'shift_session_id', 'to_area_id', 'total_quantity', 'status'],
      ...transactionOptions,
    }) : [];
    const preparedIds = preparations.map((row) => Number(row.id));
    const incomingHandoffs = shiftSession ? await ExtrusionShiftMixtureHandoff.findAll({ where: { to_shift_session_id: shiftSession.id }, attributes: ['queue_id', 'mixture_qr', 'remaining_balance_kg'], ...transactionOptions }) : [];
    const incomingQueueIds = new Set(incomingHandoffs.map((row) => Number(row.queue_id)));
    const queueActivityConditions = [{ created_at: { [Op.gte]: start, [Op.lt]: end } }];
    if (shiftSession) queueActivityConditions.push({ shift_session_id: shiftSession.id });
    // Una cola recibida en relevo conserva el session_id de origen hasta que
    // el supervisor entrante la confirma; incluirla por el vínculo de entrega.
    if (incomingQueueIds.size) queueActivityConditions.push({ id: { [Op.in]: [...incomingQueueIds] } });
    if (preparedIds.length) queueActivityConditions.push({ process_preparation_id: { [Op.in]: preparedIds } });
    // Una transacción Sequelize ocupa una sola conexión PostgreSQL; lanzar
    // consultas concurrentes sobre ella produce client.query deprecations y
    // no ejecuta trabajo realmente paralelo. Mantener el orden evita carreras.
    const productionShiftScope = shiftSession
      ? { [Op.or]: [{ recorded_at: { [Op.gte]: start, [Op.lt]: end } }, { shift_session_id: shiftSession.id }] }
      : { recorded_at: { [Op.gte]: start, [Op.lt]: end } };
    const production = await ExtrusionProductionEntry.findAll({
        where: { ...machineFilter, voided_at: null, ...productionShiftScope },
      attributes: ['id', 'extruder_id', 'queue_id', 'process_preparation_id', 'mixture_qr', 'pieces', 'net_weight_kg', 'standard_unit_weight_kg', 'weight_source', 'recorded_at', 'voided_at'],
        ...transactionOptions,
      });
    const queues = await ExtruderQueue.findAll({
        where: { ...machineFilter, [Op.or]: queueActivityConditions },
      attributes: ['id', 'extruder_id', 'formula_id', 'status', 'process_preparation_id', 'consumption_order_qr_id', 'shift_session_id', 'mixture_balance_initial_kg', 'created_at'],
      include: [
        { model: Formula, as: 'formula', attributes: ['id', 'name', 'code'], required: false },
        { model: ProcessPreparation, as: 'preparation', attributes: ['id', 'total_quantity', 'remaining_quantity_kg'], required: false },
      ],
        ...transactionOptions,
      });
    // El snapshot inicial identifica lo que se preparó; no representa el saldo
    // actual después de consumos de PTI. El saldo por contenedor/QR vive en
    // TraceableItem y debe ser la fuente para conciliación y relevo.
    const queueQrCodes = [...new Set(queues.map((row) => String(row.consumption_order_qr_id || '').trim()).filter(Boolean))];
    const queueQrRows = queueQrCodes.length
      ? await QrCode.findAll({ where: { qr_code: { [Op.in]: queueQrCodes } }, attributes: ['id', 'qr_code'], ...transactionOptions })
      : [];
    const queueTraceables = queueQrRows.length
      ? await TraceableItem.findAll({
        where: { qr_code_id: { [Op.in]: queueQrRows.map((row) => row.id) }, item_type: 'PREPARED_MIX' },
        attributes: ['qr_code_id', 'quantity_current'],
        ...transactionOptions,
      })
      : [];
    const qrCodeById = new Map(queueQrRows.map((row) => [Number(row.id), String(row.qr_code).trim()]));
    const remainingMixByQr = new Map(queueTraceables.map((row) => [
      qrCodeById.get(Number(row.qr_code_id)),
      Math.max(0, Number(row.quantity_current) || 0),
    ]).filter(([code]) => code));
    const transitions = await ExtrusionTransition.findAll({
      where: shiftSession
        ? { ...machineFilter, [Op.or]: [{ shift_session_id: shiftSession.id }, { shift_session_id: null, started_at: { [Op.gte]: start, [Op.lt]: end } }] }
        : { ...machineFilter, started_at: { [Op.gte]: start, [Op.lt]: end } },
        attributes: ['id', 'extruder_id', 'from_queue_id', 'to_queue_id', 'started_at', 'purge_weight_kg', 'remnant_weight_kg'],
        ...transactionOptions,
      });
    const { PtiProduct } = require('../../database/models');
    const productionWithPti = production.length ? await ExtrusionProductionEntry.findAll({
      where: { id: production.map((row) => row.id) },
      attributes: ['id', 'extruder_id', 'pti_product_id', 'pieces', 'net_weight_kg', 'standard_unit_weight_kg'],
      include: [{ model: PtiProduct, as: 'ptiProduct', attributes: ['id', 'code', 'name'], required: false }],
      ...transactionOptions,
    }) : [];
    const { filterQualifyingShiftQueues } = require('./services/shiftPolicy');
    // Recibir un remanente solo acredita custodia; el filtro evita contarlo
    // como mezcla preparada/consumida en el turno entrante.
    const qualifyingQueues = filterQualifyingShiftQueues({
      queues,
      shiftSessionId: shiftSession?.id,
      start,
      end,
      preparedIds,
      incomingQueueIds: [...incomingQueueIds],
    });
    const incomingQueues = queues.filter((row) => incomingQueueIds.has(Number(row.id)));
    const incomingHandoffByQueue = new Map(incomingHandoffs.map((row) => [Number(row.queue_id), row]));
    // Una preparación puede existir sin que se haya asignado a una extrusora
    // (o sin cola en registros históricos). Debe aparecer en el reporte como
    // pendiente de asignación, en vez de desaparecer por depender de la cola.
    const preparationsWithQueue = new Set(qualifyingQueues.map((row) => Number(row.process_preparation_id)).filter(Boolean));
    const unassignedPreparations = preparations.filter((row) =>
      String(row.status || '').toUpperCase() === 'PREPARADA'
      && !preparationsWithQueue.has(Number(row.id))
    );
    const queueIds = queues.map((row) => Number(row.id));
    const queueLoadEvents = queueIds.length ? await TraceabilityEvent.findAll({
      where: {
        entity_type: 'ExtruderQueue',
        entity_id: { [Op.in]: queueIds.map(String) },
        event_type: 'MEZCLA_CARGADA_EXTRUSORA',
        created_at: { [Op.gte]: start, [Op.lt]: end },
      },
      attributes: ['entity_id', 'metadata', 'created_at'],
      order: [['created_at', 'ASC']],
      ...transactionOptions,
    }) : [];
    const loadEventByQueue = new Map();
    for (const event of queueLoadEvents) {
      const id = Number(event.entity_id);
      if (!loadEventByQueue.has(id)) loadEventByQueue.set(id, event);
    }
    const loadedQueueIds = new Set([
      ...queueLoadEvents.map((event) => Number(event.entity_id)),
      ...production.map((row) => Number(row.queue_id)).filter(Boolean),
      ...transitions.map((row) => Number(row.to_queue_id)).filter(Boolean),
    ]);
    // Para el turno que sigue abierto, mostrar también el contenedor actualmente
    // cargado aunque aún no se haya registrado su primer PTI.
    if (shiftSession && !shiftSession.closed_at) {
      queues.filter((row) => Number(row.shift_session_id) === Number(shiftSession.id) && row.status === 'ACTIVA')
        .forEach((row) => loadedQueueIds.add(Number(row.id)));
    }
    const machineIds = new Set([
      ...production.map((row) => Number(row.extruder_id)),
      ...qualifyingQueues.map((row) => Number(row.extruder_id)),
      ...transitions.map((row) => Number(row.extruder_id)),
      ...mixtureTransfers.flatMap((row) => [Number(row.from_extruder_id), Number(row.to_extruder_id)]),
    ]);
    if (extruder_id && machineIds.size === 0) machineIds.add(Number(extruder_id));
    const machines = machineIds.size
      ? await Extruder.findAll({ where: { id: { [Op.in]: [...machineIds] } }, attributes: ['id', 'name', 'code', 'is_active'], ...transactionOptions })
      : [];
    const usedExtruders = machines.map((machine) => {
      const id = Number(machine.id);
      const productionEntries = production.filter((row) => Number(row.extruder_id) === id);
      const machineProduction = productionWithPti.filter((row) => Number(row.extruder_id) === id);
      const ptiMap = new Map();
      for (const entry of machineProduction) {
        const productId = Number(entry.pti_product_id);
        const current = ptiMap.get(productId) || {
          pti_product_id: productId,
          code: entry.ptiProduct?.code || null,
          name: entry.ptiProduct?.name || null,
          pieces: 0,
          weight_kg: 0,
        };
        current.pieces += Number(entry.pieces || 0);
        current.weight_kg += Number(entry.net_weight_kg || 0);
        ptiMap.set(productId, current);
      }
      const preparedMixes = qualifyingQueues.filter((row) => Number(row.extruder_id) === id);
      const machineIncomingQueues = incomingQueues.filter((row) => Number(row.extruder_id) === id);
      const machineTransitions = transitions.filter((row) => Number(row.extruder_id) === id);
      const machineTransfersIn = mixtureTransfers.filter((row) => Number(row.to_extruder_id) === id);
      const machineTransfersOut = mixtureTransfers.filter((row) => Number(row.from_extruder_id) === id);
      const queueQuantity = (row) => Number(row.mixture_balance_initial_kg ?? row.preparation?.total_quantity ?? 0);
      const queueRemainingKg = (row) => {
        const qr = String(row.consumption_order_qr_id || '').trim();
        if (remainingMixByQr.has(qr)) return remainingMixByQr.get(qr);
        const handoff = incomingHandoffByQueue.get(Number(row.id));
        if (handoff?.remaining_balance_kg != null) return Math.max(0, Number(handoff.remaining_balance_kg) || 0);
        return Math.max(0, queueQuantity(row));
      };
      const preparedMixKg = preparedMixes.reduce((sum, row) => sum + queueQuantity(row), 0);
      const loadedMixes = preparedMixes.filter((row) => loadedQueueIds.has(Number(row.id)));
      const preparedBatchIds = new Set(preparedMixes.map((row) => row.process_preparation_id ? `prep-${row.process_preparation_id}` : `queue-${row.id}`));
      const loadedBatchIds = new Set(loadedMixes.map((row) => row.process_preparation_id ? `prep-${row.process_preparation_id}` : `queue-${row.id}`));
      const loadedMixKgPendingCount = shiftSession?.closed_at
        ? loadedMixes.filter((row) => !loadEventByQueue.has(Number(row.id))).length
        : 0;
      return {
        id,
        name: machine.name,
        code: machine.code,
        is_active: machine.is_active,
        production_entries: productionEntries.length,
        good_pti_kg: Number(productionEntries.reduce((sum, row) => {
          const standard = Number(row.standard_unit_weight_kg);
          const pieces = Number(row.pieces || 0);
          if (String(row.weight_source || '').toUpperCase() === 'BASCULA') return sum + Number(row.net_weight_kg || 0);
          return sum + (row.standard_unit_weight_kg != null && Number.isFinite(standard) && standard > 0
            ? pieces * standard
            : Number(row.net_weight_kg || 0));
        }, 0).toFixed(3)),
        mixture_transfer_in_kg: Number(machineTransfersIn.reduce((sum, row) => sum + Number(row.balance_kg || 0), 0).toFixed(3)),
        mixture_transfer_in_containers: machineTransfersIn.length,
        mixture_transfer_out_kg: Number(machineTransfersOut.reduce((sum, row) => sum + Number(row.balance_kg || 0), 0).toFixed(3)),
        mixture_transfer_out_containers: machineTransfersOut.length,
        mixture_transfers: [...machineTransfersIn, ...machineTransfersOut],
        good_pti_pieces: machineProduction.reduce((sum, row) => sum + Number(row.pieces || 0), 0),
        prepared_mix_kg: Number(preparedMixKg.toFixed(3)),
        prepared_mixes: preparedBatchIds.size,
        prepared_containers: preparedMixes.length,
        incoming_mix_kg: Number(machineIncomingQueues.reduce((sum, row) => {
          return sum + queueRemainingKg(row);
        }, 0).toFixed(3)),
        incoming_containers: machineIncomingQueues.length,
        loaded_mixes: loadedBatchIds.size,
        loaded_containers: loadedMixes.length,
        loaded_mix_kg_pending_count: loadedMixKgPendingCount,
        loaded_mix_kg: Number(loadedMixes.reduce((sum, row) => {
          const loadEvent = loadEventByQueue.get(Number(row.id));
          if (loadEvent?.metadata?.loaded_kg_snapshot != null) return sum + Number(loadEvent.metadata.loaded_kg_snapshot);
          if (shiftSession && !shiftSession.closed_at) return sum + queueQuantity(row);
          return sum;
        }, 0).toFixed(3)),
        queued_mixes: preparedMixes.filter((row) => String(row.status || '').toUpperCase() === 'EN_ESPERA').length,
        produced_by_pti: [...ptiMap.values()].map((row) => ({ ...row, weight_kg: Number(row.weight_kg.toFixed(3)) })),
        mixtures: [
          ...machineIncomingQueues.map((row) => {
            const handoff = incomingHandoffByQueue.get(Number(row.id));
            return {
              queue_id: Number(row.id),
              mixture_qr: row.consumption_order_qr_id || null,
              formula_id: row.formula_id || null,
              formula_name: row.formula?.name || null,
              formula_code: row.formula?.code || null,
              status: 'RECIBIDA_EN_RELEVO',
              prepared_at: row.created_at || null,
              // A ProcessPreparation can represent several divided containers,
              // so its remaining_quantity_kg is the batch total. A handoff is
              // recorded per queue/QR and is the authoritative container balance.
              quantity_kg: queueRemainingKg(row),
            };
          }),
          ...preparedMixes.map((row) => ({
          queue_id: Number(row.id),
          mixture_qr: row.consumption_order_qr_id || null,
          formula_id: row.formula_id || null,
          formula_name: row.formula?.name || null,
          formula_code: row.formula?.code || null,
          status: row.status || null,
          prepared_at: row.created_at || null,
          quantity_kg: queueRemainingKg(row),
          })),
        ],
        transitions: machineTransitions.length,
        activity_count: productionEntries.length + preparedMixes.length + machineTransitions.length + machineTransfersIn.length + machineTransfersOut.length,
        has_qualifying_activity: hasQualifyingShiftActivity({ productionEntries: productionEntries.length, preparedMixes: preparedMixes.length, transitions: machineTransitions.length }),
      };
    }).filter((machine) => machine.activity_count > 0);
    if (unassignedPreparations.length) {
      usedExtruders.push({
        id: 'sin-asignar',
        name: 'Sin extrusora asignada',
        code: null,
        is_active: null,
        production_entries: 0,
        good_pti_kg: 0,
        good_pti_pieces: 0,
        prepared_mix_kg: Number(unassignedPreparations.reduce((sum, row) => sum + Number(row.total_quantity || 0), 0).toFixed(3)),
        prepared_mixes: unassignedPreparations.length,
        prepared_containers: unassignedPreparations.length,
        loaded_mixes: 0,
        loaded_containers: 0,
        loaded_mix_kg_pending_count: 0,
        loaded_mix_kg: 0,
        queued_mixes: 0,
        produced_by_pti: [],
        mixtures: unassignedPreparations.map((row) => ({
          queue_id: null,
          preparation_id: Number(row.id),
          mixture_qr: row.folio || null,
          formula_id: row.formula_id || null,
          formula_name: null,
          formula_code: null,
          status: 'PREPARADA_SIN_EXTRUSORA',
          prepared_at: row.prepared_at || null,
          quantity_kg: Number(row.total_quantity || 0),
        })),
        transitions: 0,
        activity_count: unassignedPreparations.length,
        has_qualifying_activity: true,
      });
    }
    return { shift_date, shift_code, starts_at: start, ends_at: end, shift_session_id: shiftSession?.id || null, used_extruders: usedExtruders, mixture_transfers: mixtureTransfers };
  }

  async getExtrusionShiftReport({ from_date, to_date } = {}) {
    const { ExtrusionShiftSession, ExtrusionShiftClosure, ExtrusionShiftMixtureHandoff, ProcessPreparation, Area, User, Extruder, Formula } = require('../../database/models');
    const isValidDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))
      && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
      && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
    if (!isValidDate(from_date) || !isValidDate(to_date) || String(from_date) > String(to_date)) {
      throw Object.assign(new Error('Indica un periodo válido para consultar el reporte.'), { statusCode: 400 });
    }
    const sessions = await ExtrusionShiftSession.findAll({
      where: { shift_date: { [Op.between]: [String(from_date), String(to_date)] } },
      include: [{ model: User, as: 'supervisor', attributes: ['id', 'username', 'first_name', 'last_name'], required: false }],
      order: [['shift_date', 'ASC'], ['shift_code', 'ASC']],
    });
    // El reporte debe incluir preparaciones históricas creadas antes de activar
    // el registro obligatorio de turnos. Si dependemos únicamente de
    // ExtrusionShiftSession, esas mezclas no aparecen aunque sí estén en WIP.
    const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION' }, attributes: ['id'] });
    const schedule = await this.getExtrusionShiftSchedule({ includeNextCode: false });
    const reportStart = getExtrusionShiftWindow(String(from_date), schedule.shifts[0].code, schedule).start;
    const reportEnd = getExtrusionShiftWindow(String(to_date), schedule.shifts[schedule.shifts.length - 1].code, schedule).end;
    const periodPreparations = extrusionArea ? await ProcessPreparation.findAll({
      where: {
        to_area_id: extrusionArea.id,
        status: 'PREPARADA',
        prepared_at: { [Op.gte]: reportStart, [Op.lt]: reportEnd },
      },
      attributes: ['id', 'prepared_at'],
      order: [['prepared_at', 'ASC']],
    }) : [];
    const sessionKeys = new Set(sessions.map((session) => `${String(session.shift_date).slice(0, 10)}:${session.shift_code}`));
    const syntheticShiftKeys = new Set();
    for (const preparation of periodPreparations) {
      const shiftDate = getShiftDateForInstant(preparation.prepared_at, schedule);
      if (shiftDate < String(from_date) || shiftDate > String(to_date)) continue;
      const shiftCode = getShiftCodeForInstant(preparation.prepared_at, schedule);
      const key = `${shiftDate}:${shiftCode}`;
      if (!sessionKeys.has(key)) syntheticShiftKeys.add(key);
    }
    const sessionIds = sessions.map((session) => Number(session.id));
    const handoffs = sessionIds.length ? await ExtrusionShiftMixtureHandoff.findAll({
      where: { [Op.or]: [{ from_shift_session_id: { [Op.in]: sessionIds } }, { to_shift_session_id: { [Op.in]: sessionIds } }] },
      include: [
        { model: Extruder, as: 'extruder', attributes: ['id', 'name', 'code'], required: false },
        { model: Formula, as: 'formula', attributes: ['id', 'name', 'code'], required: false },
      ],
      order: [['balance_captured_at', 'ASC']],
    }) : [];
    const closures = await ExtrusionShiftClosure.findAll({
      where: { shift_date: { [Op.between]: [String(from_date), String(to_date)] } },
      order: [['shift_date', 'ASC'], ['shift_code', 'ASC'], ['extruder_id', 'ASC']],
    });
    const closuresByShift = new Map();
    for (const closure of closures) {
      const key = `${closure.shift_date}:${closure.shift_code}`;
      const rows = closuresByShift.get(key) || [];
      rows.push(closure);
      closuresByShift.set(key, rows);
    }
    const activitiesBySession = new Map();
    // Consultas acotadas para que un reporte anual no tarde un turno completo,
    // sin saturar el pool de conexiones con cientos de consultas simultáneas.
    for (let index = 0; index < sessions.length; index += 4) {
      const batch = sessions.slice(index, index + 4);
      const batchActivities = await Promise.all(batch.map((session) => this.getExtrusionShiftActivity({
        shift_date: String(session.shift_date).slice(0, 10),
        shift_code: session.shift_code,
      })));
      batch.forEach((session, batchIndex) => activitiesBySession.set(Number(session.id), batchActivities[batchIndex]));
    }
    const syntheticShifts = [];
    for (const key of syntheticShiftKeys) {
      const [shift_date, shift_code] = key.split(':');
      const activity = await this.getExtrusionShiftActivity({ shift_date, shift_code });
      if (!activity.used_extruders.length) continue;
      syntheticShifts.push({
        id: `historico-${key}`,
        shift_date,
        shift_code,
        status: 'SIN_SESION',
        opened_at: activity.starts_at,
        closed_at: activity.ends_at,
        supervisor: null,
        activity,
      });
    }
    const shifts = [];
    const shiftOrder = new Map(schedule.shifts.map((shift, index) => [shift.code, index]));
    for (const session of [...sessions, ...syntheticShifts].sort((a, b) =>
      String(a.shift_date).localeCompare(String(b.shift_date)) || (shiftOrder.get(a.shift_code) ?? 999) - (shiftOrder.get(b.shift_code) ?? 999))) {
      const activity = session.activity || activitiesBySession.get(Number(session.id));
      const shiftClosures = closuresByShift.get(`${String(session.shift_date).slice(0, 10)}:${session.shift_code}`) || [];
      const handoffDetail = (row) => ({
        extruder_id: Number(row.extruder_id),
        extruder_name: row.extruder?.name || row.extruder?.code || `Extrusora ${row.extruder_id}`,
        mixture_qr: row.mixture_qr,
        formula_code: row.formula?.code || null,
        formula_name: row.formula?.name || null,
        color: row.pti_color || null,
        remaining_balance_kg: Number(row.remaining_balance_kg || 0),
        status: row.status,
        captured_at: row.balance_captured_at,
        accepted_at: row.accepted_at || null,
        notes: row.notes || null,
      });
      const incomingHandoffs = session.id && typeof session.id === 'number' ? handoffs.filter((row) => Number(row.to_shift_session_id) === Number(session.id)).map(handoffDetail) : [];
      const outgoingHandoffs = session.id && typeof session.id === 'number' ? handoffs.filter((row) => Number(row.from_shift_session_id) === Number(session.id)).map(handoffDetail) : [];
      const closureByMachine = new Map(shiftClosures.map((row) => [Number(row.extruder_id), row]));
      const machines = activity.used_extruders.map((machine) => {
        const closure = closureByMachine.get(Number(machine.id));
        return {
          ...machine,
          closure: closure ? {
            status: closure.status,
            estimated_scrap_kg: Number(closure.estimated_scrap_kg || 0),
            actual_scrap_kg: Number(closure.actual_scrap_kg || 0),
            variance_kg: Number(closure.variance_kg || 0),
            mass_balance_snapshot: closure.mass_balance_snapshot || null,
            closed_at: closure.closed_at,
          } : null,
        };
      });
      const totals = machines.reduce((result, machine) => {
        result.mixes_prepared += Number(machine.prepared_mixes || 0);
        result.mixes_loaded += Number(machine.loaded_mixes || 0);
        result.containers_loaded += Number(machine.loaded_containers || 0);
        result.mix_prepared_kg += Number(machine.prepared_mix_kg || 0);
        result.mix_loaded_kg += Number(machine.loaded_mix_kg || 0);
        result.loaded_mix_kg_pending_count += Number(machine.loaded_mix_kg_pending_count || 0);
        result.pti_entries += Number(machine.production_entries || 0);
        result.pti_pieces += Number(machine.good_pti_pieces || 0);
        result.pti_weight_kg += Number(machine.good_pti_kg || 0);
        result.estimated_scrap_kg += Number(machine.closure?.estimated_scrap_kg || 0);
        result.actual_scrap_kg += Number(machine.closure?.actual_scrap_kg || 0);
        result.variance_kg += Number(machine.closure?.variance_kg || 0);
        return result;
      }, { mixes_prepared: 0, mixes_loaded: 0, containers_loaded: 0, mix_prepared_kg: 0, mix_loaded_kg: 0, loaded_mix_kg_pending_count: 0, pti_entries: 0, pti_pieces: 0, pti_weight_kg: 0, estimated_scrap_kg: 0, actual_scrap_kg: 0, variance_kg: 0 });
      const supervisor = session.supervisor;
      shifts.push({
        id: session.id,
        shift_date: String(session.shift_date).slice(0, 10),
        shift_code: session.shift_code,
        status: session.status,
        opened_at: session.opened_at,
        closed_at: session.closed_at,
        supervisor: supervisor ? [supervisor.first_name, supervisor.last_name].filter(Boolean).join(' ') || supervisor.username : session.supervisor || null,
        mixture_handoffs_in: incomingHandoffs,
        mixture_handoffs_out: outgoingHandoffs,
        mixture_transfers: activity.mixture_transfers || [],
        machines,
        totals: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, Number(Number(value).toFixed(3))])),
      });
    }
    const totals = shifts.reduce((result, shift) => {
      for (const key of Object.keys(result)) result[key] += Number(shift.totals[key] || 0);
      return result;
    }, { mixes_prepared: 0, mixes_loaded: 0, containers_loaded: 0, mix_prepared_kg: 0, mix_loaded_kg: 0, loaded_mix_kg_pending_count: 0, pti_entries: 0, pti_pieces: 0, pti_weight_kg: 0, estimated_scrap_kg: 0, actual_scrap_kg: 0, variance_kg: 0 });
    return {
      period: { from_date: String(from_date), to_date: String(to_date) },
      generated_at: new Date().toISOString(),
      shifts,
      totals: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, Number(Number(value).toFixed(3))])),
    };
  }

  async getExtrusionShiftSchedule({ includeNextCode = true } = {}) {
    const { SystemSetting, ExtrusionShiftSession, ExtrusionShiftClosure } = require('../../database/models');
    const { normalizeShiftSchedule } = require('./services/shiftPolicy');
    const setting = await SystemSetting.findByPk('extrusion.shift_schedule', {
      attributes: ['key', 'value', 'updated_by', 'updatedAt'],
    });
    const pendingSetting = await SystemSetting.findByPk('extrusion.shift_schedule_pending', {
      attributes: ['key', 'value'],
    });
    let schedule;
    if (!setting) {
      schedule = normalizeShiftSchedule().schedule;
    } else {
      let stored;
      try { stored = JSON.parse(setting.value); }
      catch { throw Object.assign(new Error('La programación de turnos guardada no se puede leer. Solicita a administración corregirla.'), { statusCode: 500 }); }
      const normalized = normalizeShiftSchedule(stored);
      if (normalized.error) throw Object.assign(new Error('La programación de turnos guardada es inválida. Solicita a administración corregirla.'), { statusCode: 500 });
      schedule = normalized.schedule;
    }
    let pendingSchedule = null;
    if (pendingSetting) {
      let storedPending;
      try { storedPending = JSON.parse(pendingSetting.value); }
      catch { throw Object.assign(new Error('La programación pendiente de turnos no se puede leer. Solicita a administración corregirla.'), { statusCode: 500 }); }
      const normalizedPending = normalizeShiftSchedule(storedPending);
      if (normalizedPending.error) throw Object.assign(new Error('La programación pendiente de turnos es inválida. Solicita a administración corregirla.'), { statusCode: 500 });
      pendingSchedule = normalizedPending.schedule;
    }
    const response = {
      ...schedule,
      pending_schedule: pendingSchedule,
      configured: Boolean(setting),
      updated_at: setting?.updatedAt || null,
      updated_by: setting?.updated_by || null,
    };
    if (includeNextCode) {
      const [sessions, closures, activeSession] = await Promise.all([
        ExtrusionShiftSession.findAll({ attributes: ['shift_code'], group: ['shift_code'], raw: true }),
        ExtrusionShiftClosure.findAll({ attributes: ['shift_code'], group: ['shift_code'], raw: true }),
        ExtrusionShiftSession.findOne({ where: { status: 'ABIERTO' }, attributes: ['id', 'shift_code'] }),
      ]);
      const historicalCodes = [...sessions, ...closures].map((row) => String(row.shift_code || '').toUpperCase());
      const configuredCodes = [...schedule.shifts, ...(pendingSchedule?.shifts || [])].map((shift) => shift.code);
      const maxUsed = [...configuredCodes, ...historicalCodes]
        .reduce((max, code) => Math.max(max, Number(/^TURNO_(\d+)$/.exec(code)?.[1] || 0)), 0);
      response.next_code = `TURNO_${maxUsed + 1}`;
      response.active_session_open = Boolean(activeSession);
      response.active_shift_code = activeSession?.shift_code || null;
    }
    return response;
  }

  async updateExtrusionShiftSchedule({ shifts = [], operating_days, userId } = {}) {
    const { SystemSetting, ExtrusionShiftSession, ExtrusionShiftClosure } = require('../../database/models');
    const { normalizeShiftSchedule } = require('./services/shiftPolicy');
    if (!Array.isArray(shifts)) throw Object.assign(new Error('La programación de turnos debe enviarse como una lista.'), { statusCode: 400 });
    const current = await this.getExtrusionShiftSchedule();
    const [sessions, closures] = await Promise.all([
      ExtrusionShiftSession.findAll({ attributes: ['shift_code'], raw: true }),
      ExtrusionShiftClosure.findAll({ attributes: ['shift_code'], raw: true }),
    ]);
    const historicalCodes = new Set([...sessions, ...closures].map((row) => String(row.shift_code || '').toUpperCase()));
    const effectiveSchedule = current.pending_schedule || current;
    const currentCodes = new Set([...current.shifts, ...(current.pending_schedule?.shifts || [])].map((shift) => shift.code));
    const usedCodes = new Set([...historicalCodes, ...currentCodes]);
    let nextNumber = Number(/^TURNO_(\d+)$/.exec(current.next_code || '')?.[1] || 1);
    const normalizedInput = shifts.map((shift) => {
      let code = String(shift.code || '').trim().toUpperCase();
      if (!code || code === 'NEW') {
        while (usedCodes.has(`TURNO_${nextNumber}`)) nextNumber += 1;
        code = `TURNO_${nextNumber++}`;
      } else if (!currentCodes.has(code) && historicalCodes.has(code)) {
        throw Object.assign(new Error(`El código ${code} ya existe en registros anteriores y no puede reutilizarse. Agrega un turno nuevo.`), { statusCode: 409 });
      }
      usedCodes.add(code);
      return { ...shift, code };
    });
    const normalized = normalizeShiftSchedule({ shifts: normalizedInput, operating_days: operating_days ?? effectiveSchedule.operating_days });
    if (normalized.error) throw Object.assign(new Error(normalized.error), { statusCode: 400 });
    const activeCode = String(current.active_shift_code || '').toUpperCase();
    if (activeCode && !normalized.schedule.shifts.some((shift) => shift.code === activeCode)) {
      throw Object.assign(new Error(`La programación pendiente debe conservar ${activeCode.replace('_', ' ')}, porque pertenece al turno que sigue activo.`), { statusCode: 409 });
    }
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SELECT pg_advisory_xact_lock(hashtext('traceflow:extrusion:shift-entry'))", { transaction });
      const activeSession = await ExtrusionShiftSession.findOne({
        where: { status: 'ABIERTO' }, attributes: ['id', 'shift_code'], transaction, lock: transaction.LOCK.UPDATE,
      });
      const activeCodeInTransaction = String(activeSession?.shift_code || '').toUpperCase();
      if (activeCodeInTransaction && !normalized.schedule.shifts.some((shift) => shift.code === activeCodeInTransaction)) {
        throw Object.assign(new Error(`La programación pendiente debe conservar ${activeCodeInTransaction.replace('_', ' ')}, porque pertenece al turno que sigue activo.`), { statusCode: 409 });
      }
      const settingKey = activeSession ? 'extrusion.shift_schedule_pending' : 'extrusion.shift_schedule';
      let setting = await SystemSetting.findByPk(settingKey, { transaction, lock: transaction.LOCK.UPDATE });
      if (setting) {
        setting.value = JSON.stringify(normalized.schedule);
        setting.updated_by = Number(userId) || null;
        await setting.save({ transaction });
      } else {
        await SystemSetting.create({
          key: settingKey,
          value: JSON.stringify(normalized.schedule),
          updated_by: Number(userId) || null,
        }, { transaction });
      }
      if (!activeSession) {
        const pending = await SystemSetting.findByPk('extrusion.shift_schedule_pending', { transaction, lock: transaction.LOCK.UPDATE });
        if (pending) await pending.destroy({ transaction });
      }
    });
    return this.getExtrusionShiftSchedule();
  }

  async getExtrusionShiftEntryState({ user, now = new Date() } = {}) {
    const role = String(user?.role?.code || user?.role?.name || user?.role || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_|_$/g, '');
    const todayParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now).reduce((parts, part) => ({ ...parts, [part.type]: part.value }), {});
    const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
    const { ExtrusionShiftSession, User } = require('../../database/models');
    const { isExtrusionShiftExpired, getShiftDurationMs, getShiftEntrySuggestion, getShiftHandoffSuggestion } = require('./services/shiftPolicy');
    let schedule = await this.getExtrusionShiftSchedule({ includeNextCode: false });
    if (!['SUPERVISOR_EXTRUSION', 'SUPERVISOR_DE_EXTRUSION'].includes(role)) {
      const session = await this.getActiveExtrusionShiftSession();
      // Monitoring roles also need the current schedule to resolve the public
      // shift label and hours. The immutable shift_code may be TURNO_4 when a
      // prior TURNO_3 exists historically, even though this is the third
      // configured shift; never make the UI infer a human-facing ordinal from
      // that internal identifier.
      return { session, auto_started: false, suggested_shift: null, schedule };
    }
    const state = await sequelize.transaction(async (transaction) => {
      // Serialize first-entry requests from two tabs/devices. The unique indexes
      // remain the final guard, while this lock makes the common path idempotent.
      await sequelize.query("SELECT pg_advisory_xact_lock(hashtext('traceflow:extrusion:shift-entry'))", { transaction });
      // This branch only projects the active session. The advisory lock above
      // protects the no-session/auto-start decision; a row lock here would
      // require table-wide UPDATE, which the least-privilege runtime must not have.
      const openSession = await ExtrusionShiftSession.findOne({
        where: { status: 'ABIERTO' },
        order: [['opened_at', 'DESC']],
        transaction,
      });
      if (openSession) {
        const handoffScheduleSetting = openSession.handoff_ready_at
          ? await require('../../database/models').SystemSetting.findByPk('extrusion.shift_schedule_pending', {
            // Schedule writers share the shift-entry advisory lock above.
            // This projection must not require UPDATE on system_settings.
            attributes: ['key', 'value'], transaction,
          })
          : null;
        let handoffSchedule = schedule;
        if (handoffScheduleSetting) {
          const { normalizeShiftSchedule } = require('./services/shiftPolicy');
          let pendingValue;
          try { pendingValue = JSON.parse(handoffScheduleSetting.value); }
          catch { throw Object.assign(new Error('La programación pendiente de turnos no se puede leer.'), { statusCode: 500 }); }
          const normalizedPending = normalizeShiftSchedule(pendingValue);
          if (normalizedPending.error) throw Object.assign(new Error('La programación pendiente de turnos es inválida.'), { statusCode: 500 });
          handoffSchedule = normalizedPending.schedule;
        }
        const suggested = openSession.handoff_ready_at
          ? getShiftHandoffSuggestion({ today, session: openSession, schedule: handoffSchedule, now })
          : null;
        return { session: openSession, auto_started: false, suggested_shift: suggested, handoff_schedule: openSession.handoff_ready_at ? handoffSchedule : null };
      }

      const pendingScheduleSetting = await require('../../database/models').SystemSetting.findByPk('extrusion.shift_schedule_pending', {
        // The shared shift-entry advisory lock already serializes schedule
        // writers and first-entry readers. Keep this lookup read-only: the
        // runtime intentionally has no UPDATE privilege on system_settings.
        attributes: ['key', 'value'], transaction,
      });
      if (pendingScheduleSetting) {
        const { normalizeShiftSchedule } = require('./services/shiftPolicy');
        let pendingValue;
        try { pendingValue = JSON.parse(pendingScheduleSetting.value); }
        catch { throw Object.assign(new Error('La programación pendiente de turnos no se puede leer.'), { statusCode: 500 }); }
        const normalizedPending = normalizeShiftSchedule(pendingValue);
        if (normalizedPending.error) throw Object.assign(new Error('La programación pendiente de turnos es inválida.'), { statusCode: 500 });
        schedule = normalizedPending.schedule;
      }

      const history = await ExtrusionShiftSession.findAll({
        attributes: ['shift_date', 'shift_code'],
        where: { shift_date: { [require('sequelize').Op.lte]: today } },
        order: [['shift_date', 'DESC'], ['shift_code', 'DESC']],
        transaction,
      });
      const suggestion = getShiftEntrySuggestion({ today, sessions: history, schedule, now });
      if (!suggestion.auto_start) return { session: null, auto_started: false, suggested_shift: suggestion };

      // After a gap, open the shift matching the configured Mexico City clock slot.
      // Same-day handoffs still require explicit receipt by the next supervisor.
      const session = await ExtrusionShiftSession.create({
        shift_date: suggestion.shift_date,
        shift_code: suggestion.shift_code,
        supervisor_id: Number(user.id),
        opened_at: now,
        status: 'ABIERTO',
      }, { transaction, fields: ['shift_date', 'shift_code', 'supervisor_id', 'opened_at', 'status', 'createdAt', 'updatedAt'] });
      if (pendingScheduleSetting) {
        const activeSetting = await require('../../database/models').SystemSetting.findByPk('extrusion.shift_schedule', { transaction, lock: transaction.LOCK.UPDATE });
        if (activeSetting) {
          activeSetting.value = JSON.stringify(schedule);
          activeSetting.updated_by = Number(user.id) || null;
          await activeSetting.save({ transaction });
        } else {
          await require('../../database/models').SystemSetting.create({ key: 'extrusion.shift_schedule', value: JSON.stringify(schedule), updated_by: Number(user.id) || null }, { transaction });
        }
        await pendingScheduleSetting.destroy({ transaction });
      }
      return { session, auto_started: true, suggested_shift: suggestion, schedule };
    });
    const session = state.session ? {
      ...state.session.toJSON(),
      supervisor: await User.findByPk(state.session.supervisor_id, { attributes: ['id', 'username', 'first_name', 'last_name'], raw: true }),
      is_expired: isExtrusionShiftExpired(state.session.opened_at, now, getShiftDurationMs(schedule, state.session.shift_code)),
      summary: await this.getExtrusionShiftSessionSummary(state.session),
    } : null;
    return { ...state, session, schedule: state.schedule || schedule };
  }

  async getActiveExtrusionShiftSession() {
    const { isExtrusionShiftExpired, getShiftDurationMs } = require('./services/shiftPolicy');
    const { ExtrusionShiftSession, User } = require('../../database/models');
    const schedule = await this.getExtrusionShiftSchedule({ includeNextCode: false });
    const session = await ExtrusionShiftSession.findOne({
      where: { status: 'ABIERTO' },
      include: [{ model: User, as: 'supervisor', attributes: ['id', 'username', 'first_name', 'last_name'] }],
      order: [['opened_at', 'DESC']],
    });
    if (!session) return null;
    return { ...session.toJSON(), schedule, is_expired: isExtrusionShiftExpired(session.opened_at, new Date(), getShiftDurationMs(schedule, session.shift_code)), summary: await this.getExtrusionShiftSessionSummary(session) };
  }

  async getExtrusionActiveMixesForShift(session, options = {}) {
    const transactionOptions = options.transaction ? { transaction: options.transaction } : {};
    const { getShiftQueueHandoffMode } = require('./services/shiftPolicy');
    const { ExtruderQueue, ProcessPreparation, Extruder, Formula } = require('../../database/models');
    const queues = await ExtruderQueue.findAll({
      where: { shift_session_id: session.id, status: ['ACTIVA', 'EN_ESPERA'] },
      attributes: ['id', 'extruder_id', 'formula_id', 'status', 'process_preparation_id', 'consumption_order_qr_id', 'output_pti_color'],
      ...transactionOptions,
    });
    const output = [];
    for (const queue of queues) {
      const tracked = await this.getPreparedMixTraceableItem(queue.consumption_order_qr_id, options.transaction || null);
      const preparation = queue.process_preparation_id ? await ProcessPreparation.findByPk(queue.process_preparation_id, {
        attributes: ['id', 'total_quantity', 'remaining_quantity_kg'],
        ...transactionOptions,
      }) : null;
      const extruder = await Extruder.findByPk(queue.extruder_id, { attributes: ['id', 'name', 'code'], ...transactionOptions });
      const formula = queue.formula_id ? await Formula.findByPk(queue.formula_id, { attributes: ['id', 'code', 'name'], ...transactionOptions }) : null;
      output.push({
        queue_id: Number(queue.id),
        extruder_id: Number(queue.extruder_id),
        extruder_name: extruder?.name || extruder?.code || `Extrusora ${queue.extruder_id}`,
        mixture_qr: queue.consumption_order_qr_id,
        formula_id: queue.formula_id || null,
        formula_code: formula?.code || null,
        formula_name: formula?.name || null,
        // Older queues may predate the output-color snapshot. In that case
        // derive the display value from the immutable formula identity so the
        // shift handoff does not incorrectly show "Sin color".
        color: queue.output_pti_color || getFormulaOutputColorLabel(formula) || null,
        queue_status: queue.status,
        handoff_mode: getShiftQueueHandoffMode(queue.status),
        process_preparation_id: queue.process_preparation_id || null,
        expected_remaining_kg: Number(tracked?.quantity_current ?? preparation?.remaining_quantity_kg ?? 0),
        max_transferable_kg: Number(tracked?.quantity_initial ?? tracked?.quantity_current ?? preparation?.total_quantity ?? preparation?.remaining_quantity_kg ?? 0),
      });
    }
    return output;
  }

  async getExtrusionShiftSessionSummary(session, options = {}) {
    const { ExtruderQueue, ExtrusionProductionEntry, ExtrusionScrapLog, ExtrusionTransition, ExtrusionShiftMixtureHandoff, ProcessPreparation, ProcessPreparationInput, PtiProduct, Extruder, Formula } = require('../../database/models');
    const transaction = options.transaction;
    const common = transaction ? { transaction } : {};
    const since = session.opened_at;
    const until = session.closed_at || new Date();
    const preparations = await ProcessPreparation.findAll({
      where: { shift_session_id: session.id },
      attributes: ['id', 'shift_session_id', 'total_quantity'],
      // Material exposes its immutable identifier as `internal_code`; it has no
      // `code` column. Alias it for the session summary response contract.
      include: [{ model: ProcessPreparationInput, as: 'inputs', attributes: ['id', 'preparation_id', 'material_id', 'source_silo_id', 'source_lote_id', 'source_qr_code_id', 'quantity', 'unit'], required: false, include: [{ model: Material, as: 'material', attributes: ['id', ['internal_code', 'code'], 'name'] }] }],
      ...common,
    });
    const queueRows = await ExtruderQueue.findAll({ where: { shift_session_id: session.id }, attributes: ['id'], ...common });
    const production = await ExtrusionProductionEntry.findAll({
      where: { shift_session_id: session.id, voided_at: null },
      attributes: ['id', 'shift_session_id', 'voided_at', 'pti_product_id', 'pieces', 'net_weight_kg', 'mixture_consumed_kg'],
      include: [{ model: PtiProduct, as: 'ptiProduct', attributes: ['id', 'code', 'name'] }],
      ...common,
    });
    const scrap = await ExtrusionScrapLog.findAll({
      where: { shift_session_id: session.id },
      attributes: ['id', 'shift_session_id', 'category', 'estimated_weight_kg', 'scrap_weight_kg', 'actual_weight_kg'],
      ...common,
    });
    const transitions = await ExtrusionTransition.findAll({ where: { shift_session_id: session.id }, attributes: ['id', 'extruder_id', 'from_mixture_qr', 'to_mixture_qr', 'purge_weight_kg', 'remnant_weight_kg', 'purge_weighed_at', 'remnant_weighed_at'], ...common });
    const handoffs = await ExtrusionShiftMixtureHandoff.findAll({
      where: { [Op.or]: [{ from_shift_session_id: session.id }, { to_shift_session_id: session.id }] },
      include: [
        { model: Extruder, as: 'extruder', attributes: ['id', 'name', 'code'], required: false },
        { model: Formula, as: 'formula', attributes: ['id', 'name', 'code'], required: false },
      ],
      ...common,
    });
    const producedByPti = new Map();
    for (const entry of production) {
      const key = entry.pti_product_id;
      const row = producedByPti.get(key) || { pti_product_id: key, code: entry.ptiProduct?.code || null, name: entry.ptiProduct?.name || null, pieces: 0, weight_kg: 0 };
      row.pieces += Number(entry.pieces || 0);
      row.weight_kg += Number(entry.net_weight_kg || 0);
      producedByPti.set(key, row);
    }
    const consumedByMaterial = new Map();
    for (const prep of preparations) for (const input of (prep.inputs || [])) {
      const key = `${input.material_id}:${input.source_silo_id || ''}:${input.source_lote_id || ''}:${input.source_qr_code_id || ''}`;
      const row = consumedByMaterial.get(key) || {
        material_id: input.material_id,
        code: input.material?.code || null,
        name: input.material?.name || null,
        source_silo_id: input.source_silo_id || null,
        source_lote_id: input.source_lote_id || null,
        source_qr_code_id: input.source_qr_code_id || null,
        quantity: 0,
        unit: input.unit || null,
      };
      row.quantity += Number(input.quantity || input.consumed_quantity || 0);
      consumedByMaterial.set(key, row);
    }
    const activity = await this.getExtrusionShiftActivity({ shift_date: session.shift_date, shift_code: session.shift_code }, transaction ? { transaction } : {});
    const activeMixesToTransfer = await this.getExtrusionActiveMixesForShift(session, options);
    const usedMachines = activity.used_extruders.filter((machine) => machine.has_qualifying_activity);
    const closures = usedMachines.length ? await require('../../database/models').ExtrusionShiftClosure.findAll({
      where: { shift_date: session.shift_date, shift_code: session.shift_code, extruder_id: usedMachines.map((machine) => machine.id), status: 'CERRADO' },
      attributes: ['extruder_id', 'shift_date', 'shift_code', 'status', 'mass_balance_snapshot'],
      ...common,
    }) : [];
    const closedMachineIds = new Set(closures.map((closure) => Number(closure.extruder_id)));
    return {
      prepared_mixes: preparations.length,
      prepared_mix_kg: Number(preparations.reduce((sum, prep) => sum + Number(prep.total_quantity || 0), 0).toFixed(3)),
      queued_mixes: queueRows.length,
      production_entries: production.length,
      mixture_consumed_kg: Number(production.reduce((sum, row) => sum + Number(row.mixture_consumed_kg || 0), 0).toFixed(3)),
      produced_by_pti: [...producedByPti.values()].map((row) => ({ ...row, weight_kg: Number(row.weight_kg.toFixed(3)) })),
      consumed_by_material: [...consumedByMaterial.values()].map((row) => ({ ...row, quantity: Number(row.quantity.toFixed(3)) })),
      scrap_records: scrap.length,
      estimated_scrap_kg: Number(scrap.filter((row) => String(row.category || '').toUpperCase() !== 'MATERIAL_PURGA').reduce((sum, row) => sum + Number(row.estimated_weight_kg || row.scrap_weight_kg || 0), 0).toFixed(3)),
      weighed_scrap_kg: Number(scrap.filter((row) => String(row.category || '').toUpperCase() !== 'MATERIAL_PURGA').reduce((sum, row) => sum + Number(row.actual_weight_kg || 0), 0).toFixed(3)),
      weighed_purge_kg: Number(transitions.reduce((sum, row) => sum + Number(row.purge_weight_kg || 0), 0).toFixed(3)),
      weighed_remnant_kg: Number(transitions.reduce((sum, row) => sum + Number(row.remnant_weight_kg || 0), 0).toFixed(3)),
      weighed_transitions: transitions.map((row) => ({ ...row.toJSON(), purge_weight_kg: row.purge_weight_kg == null ? null : Number(row.purge_weight_kg), remnant_weight_kg: row.remnant_weight_kg == null ? null : Number(row.remnant_weight_kg) })),
      mixture_handoffs_out: handoffs.filter((row) => Number(row.from_shift_session_id) === Number(session.id)).map((row) => ({ ...row.toJSON(), extruder_name: row.extruder?.name || row.extruder?.code || null, formula_code: row.formula?.code || null, formula_name: row.formula?.name || null, remaining_balance_kg: Number(row.remaining_balance_kg) })),
      mixture_handoffs_in: handoffs.filter((row) => Number(row.to_shift_session_id) === Number(session.id)).map((row) => ({ ...row.toJSON(), extruder_name: row.extruder?.name || row.extruder?.code || null, formula_code: row.formula?.code || null, formula_name: row.formula?.name || null, remaining_balance_kg: Number(row.remaining_balance_kg) })),
      mixture_handoff_out_kg: Number(handoffs.filter((row) => Number(row.from_shift_session_id) === Number(session.id)).reduce((sum, row) => sum + Number(row.remaining_balance_kg || 0), 0).toFixed(3)),
      mixture_handoff_in_kg: Number(handoffs.filter((row) => Number(row.to_shift_session_id) === Number(session.id)).reduce((sum, row) => sum + Number(row.remaining_balance_kg || 0), 0).toFixed(3)),
      mass_balance_by_extruder: closures.filter((closure) => closure.mass_balance_snapshot).map((closure) => ({ extruder_id: Number(closure.extruder_id), ...closure.mass_balance_snapshot })),
      active_mixes_to_transfer: activeMixesToTransfer,
      racks_in_custody: await require('../../database/models').PtiRack.count({ col: 'custody_shift_session_id', where: { custody_shift_session_id: session.id }, ...common }),
      pending_extruder_closures: usedMachines.filter((machine) => !closedMachineIds.has(Number(machine.id))).map((machine) => machine.name || machine.code),
      opened_at: since,
      closed_at: until,
    };
  }

  async openExtrusionShiftSession({ shift_date, shift_code, confirm_carryover = false, confirm_active_mixture = false, user }) {
    const { validateExtrusionShift, normalizeShiftSchedule, getScheduleShifts, getShiftHandoffSuggestion, getShiftEntrySuggestion, isShiftStartReached } = require('./services/shiftPolicy');
    const role = String(user?.role?.code || user?.role?.name || user?.role || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (!['SUPERVISOR_EXTRUSION', 'SUPERVISOR_DE_EXTRUSION'].includes(role)) throw Object.assign(new Error('Solo un Supervisor de Extrusión puede iniciar y quedar como responsable del turno.'), { statusCode: 403 });
    const currentSchedule = await this.getExtrusionShiftSchedule({ includeNextCode: false });
    const { ExtrusionShiftSession } = require('../../database/models');
    const now = new Date();
    const todayParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now).reduce((parts, part) => ({ ...parts, [part.type]: part.value }), {});
    const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
    const duplicate = await ExtrusionShiftSession.findOne({ where: { shift_date, shift_code: String(shift_code).trim() } });
    if (duplicate) throw Object.assign(new Error('Ya existe un registro operativo para esa fecha y turno. Verifica fecha/turno o solicita una corrección administrativa.'), { statusCode: 409 });
    const { ExtrusionShiftClosure } = require('../../database/models');
    if (await ExtrusionShiftClosure.count({ col: 'id', where: { shift_date, shift_code: String(shift_code).trim() } })) {
      throw Object.assign(new Error('Ese turno ya tiene conciliaciones históricas de merma. No puede volver a abrirse con el mismo código y fecha.'), { statusCode: 409 });
    }
    return sequelize.transaction(async (transaction) => {
      const { ExtruderQueue, ExtrusionShiftMixtureHandoff, TraceabilityEvent, QrCode, PtiRack, SystemSetting } = require('../../database/models');
      // Serialize handoff starts with automatic first-entry requests. Check
      // uniqueness inside the lock so concurrent supervisors receive a clear
      // conflict instead of a database unique-index 500.
      await sequelize.query("SELECT pg_advisory_xact_lock(hashtext('traceflow:extrusion:shift-entry'))", { transaction });
      const requestedDate = String(shift_date).slice(0, 10);
      const requestedCode = String(shift_code).trim().toUpperCase();
      const duplicateInTransaction = await ExtrusionShiftSession.findOne({
        where: { shift_date: requestedDate, shift_code: requestedCode },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (duplicateInTransaction) throw Object.assign(new Error('Ya existe un registro operativo para esa fecha y turno.'), { statusCode: 409, code: 'EXTRUSION_SHIFT_ALREADY_EXISTS' });
      if (await ExtrusionShiftClosure.count({ col: 'id', where: { shift_date: requestedDate, shift_code: requestedCode }, transaction })) {
        throw Object.assign(new Error('Ese turno ya tiene conciliaciones históricas de merma. No puede volver a abrirse con el mismo código y fecha.'), { statusCode: 409 });
      }
      const existing = await ExtrusionShiftSession.findOne({ where: { status: 'ABIERTO' }, transaction, lock: transaction.LOCK.UPDATE });
      const pendingSetting = await SystemSetting.findByPk('extrusion.shift_schedule_pending', {
        // Schedule writers already hold the same shift-entry advisory lock.
        attributes: ['key', 'value'], transaction,
      });
      let schedule = currentSchedule;
      if (pendingSetting && (!existing || existing.handoff_ready_at)) {
        let storedPending;
        try { storedPending = JSON.parse(pendingSetting.value); }
        catch { throw Object.assign(new Error('La programación pendiente de turnos no se puede leer.'), { statusCode: 500 }); }
        const normalizedPending = normalizeShiftSchedule(storedPending);
        if (normalizedPending.error) throw Object.assign(new Error('La programación pendiente de turnos es inválida.'), { statusCode: 500 });
        schedule = normalizedPending.schedule;
      }
      const shiftError = validateExtrusionShift({ shiftDate: shift_date, shiftCode: shift_code, schedule });
      if (shiftError) throw Object.assign(new Error(shiftError), { statusCode: 400 });
      if (existing) {
        const expected = getShiftHandoffSuggestion({ today, session: existing, schedule, now });
        if (expected?.shift_date > today) {
          throw Object.assign(new Error(`La siguiente fecha operativa es ${expected.shift_date}. El turno aún no puede iniciarse.`), { statusCode: 409, code: 'EXTRUSION_SHIFT_NOT_OPEN_YET' });
        }
        if (expected && (requestedDate !== expected.shift_date || requestedCode !== expected.shift_code)) {
          throw Object.assign(new Error(`El relevo debe iniciar ${expected.shift_code.replace('_', ' ')} del ${expected.shift_date}.`), { statusCode: 409, code: 'EXTRUSION_SHIFT_SEQUENCE_INVALID' });
        }
        if (expected && !isShiftStartReached({ shiftDate: requestedDate, shiftCode: requestedCode, schedule, now })) {
          const requestedShift = getScheduleShifts(schedule).find((shift) => shift.code === requestedCode);
          throw Object.assign(new Error(`El turno podrá recibirse a partir de las ${requestedShift?.start_time || 'hora programada'} CDMX.`), { statusCode: 409, code: 'EXTRUSION_SHIFT_NOT_OPEN_YET' });
        }
      } else {
        const { Op } = require('sequelize');
        const history = await ExtrusionShiftSession.findAll({
          attributes: ['shift_date', 'shift_code'],
          where: { shift_date: { [Op.lte]: today } },
          order: [['shift_date', 'DESC'], ['shift_code', 'DESC']],
          transaction,
        });
        const expected = getShiftEntrySuggestion({ today, sessions: history, schedule, now });
        if (expected.shift_date > today) {
          throw Object.assign(new Error(`La siguiente fecha operativa es ${expected.shift_date}. El turno aún no puede iniciarse.`), { statusCode: 409, code: 'EXTRUSION_SHIFT_NOT_OPEN_YET' });
        }
        if (requestedDate !== expected.shift_date || requestedCode !== expected.shift_code) {
          throw Object.assign(new Error(`El siguiente turno esperado es ${expected.shift_code.replace('_', ' ')} del ${expected.shift_date}.`), { statusCode: 409, code: 'EXTRUSION_SHIFT_SEQUENCE_INVALID' });
        }
        if (!isShiftStartReached({ shiftDate: requestedDate, shiftCode: requestedCode, schedule, now })) {
          const requestedShift = getScheduleShifts(schedule).find((shift) => shift.code === requestedCode);
          throw Object.assign(new Error(`El turno podrá iniciarse a partir de las ${requestedShift?.start_time || 'hora programada'} CDMX.`), { statusCode: 409, code: 'EXTRUSION_SHIFT_NOT_OPEN_YET' });
        }
      }
      const orderedShifts = getScheduleShifts(schedule);
      const requestedShiftIndex = orderedShifts.findIndex((shift) => shift.code === requestedCode);
      if (requestedShiftIndex > 0) {
        const previousShift = await ExtrusionShiftSession.findOne({ where: { shift_date, shift_code: orderedShifts[requestedShiftIndex - 1].code }, transaction, lock: transaction.LOCK.UPDATE });
        if (previousShift && Number(previousShift.supervisor_id) === Number(user.id)) {
          throw Object.assign(new Error('El relevo debe recibirlo un supervisor distinto al responsable del turno anterior.'), { statusCode: 403, code: 'EXTRUSION_SHIFT_SUPERVISOR_MUST_CHANGE' });
        }
      }
      if (existing && (!existing.handoff_ready_at || !confirm_carryover)) {
        throw Object.assign(new Error(`El turno ${existing.shift_code} sigue abierto. El supervisor saliente debe dejarlo listo y tú debes confirmar la recepción.`), { statusCode: 409, code: 'EXTRUSION_HANDOFF_CONFIRMATION_REQUIRED' });
      }
      if (existing && Number(existing.supervisor_id) === Number(user.id)) {
        throw Object.assign(new Error('El supervisor entrante debe ser distinto al responsable del turno que entrega.'), { statusCode: 403 });
      }
      const pausedQueues = existing ? await ExtruderQueue.findAll({
        where: { shift_session_id: existing.id, status: 'PAUSADA' },
        attributes: ['consumption_order_qr_id', 'process_preparation_id'],
        transaction, lock: transaction.LOCK.UPDATE,
      }) : [];
      for (const queue of pausedQueues) {
        const tracked = await this.getPreparedMixTraceableItem(queue.consumption_order_qr_id, transaction, true);
        const preparation = !tracked && queue.process_preparation_id ? await require('../../database/models').ProcessPreparation.findByPk(queue.process_preparation_id, {
          attributes: ['id', 'remaining_quantity_kg'], transaction, lock: transaction.LOCK.UPDATE,
        }) : null;
        const remainingKg = Number(tracked?.quantity_current ?? preparation?.remaining_quantity_kg ?? 0);
        if (remainingKg > 0.001) {
          throw Object.assign(new Error(`La mezcla pausada ${queue.consumption_order_qr_id} conserva ${remainingKg.toFixed(3)} kg. Pésala y define si va a WIP o scrap antes de transferir el turno.`), { statusCode: 409, code: 'EXTRUSION_PAUSED_REMNANT_REQUIRES_DISPOSITION' });
        }
      }
      const currentQueues = existing ? await ExtruderQueue.findAll({
        where: { shift_session_id: existing.id, status: ['ACTIVA', 'EN_ESPERA'] },
        attributes: ['id', 'extruder_id', 'status', 'process_preparation_id', 'consumption_order_qr_id', 'formula_id', 'output_pti_color', 'shift_session_id', 'mixture_balance_initial_kg', 'notes'],
        transaction, lock: transaction.LOCK.UPDATE,
      }) : [];
      if (currentQueues.some((queue) => queue.status === 'ACTIVA') && !confirm_active_mixture) {
        throw Object.assign(new Error('Confirma que la mezcla activa seguirá en la extrusora y pasará al siguiente turno sin pesarse ni detener la máquina.'), { statusCode: 409, code: 'EXTRUSION_ACTIVE_MIXTURE_CONFIRMATION_REQUIRED' });
      }
      const handoffBalances = [];
      for (const queue of currentQueues) {
        const tracked = await this.getPreparedMixTraceableItem(queue.consumption_order_qr_id, transaction, true);
        // The locked traceable item is authoritative when present. Only lock
        // the preparation for the legacy fallback that actually uses it.
        const preparation = !tracked && queue.process_preparation_id ? await require('../../database/models').ProcessPreparation.findByPk(queue.process_preparation_id, {
          attributes: ['id', 'total_quantity', 'remaining_quantity_kg'], transaction, lock: transaction.LOCK.UPDATE,
        }) : null;
        const balance = Number(tracked?.quantity_current ?? preparation?.remaining_quantity_kg ?? 0);
        handoffBalances.push({ queue, tracked, preparation, balance });
      }
      if (pendingSetting && (!existing || existing.handoff_ready_at)) {
        const activeSetting = await SystemSetting.findByPk('extrusion.shift_schedule', {
          attributes: ['key', 'value', 'updated_by', 'updatedAt'], transaction, lock: transaction.LOCK.UPDATE,
        });
        if (activeSetting) {
          activeSetting.value = JSON.stringify(schedule);
          activeSetting.updated_by = Number(user.id) || null;
          await activeSetting.save({ transaction });
        } else {
          await SystemSetting.create({ key: 'extrusion.shift_schedule', value: JSON.stringify(schedule), updated_by: Number(user.id) || null }, { transaction });
        }
        await pendingSetting.destroy({ transaction });
      }
      if (existing) {
        existing.status = 'CERRADO';
        existing.closed_at = now;
        existing.closed_by = Number(user.id);
        await existing.save({ transaction });
        await PtiRack.update({ custody_shift_session_id: null }, { where: { custody_shift_session_id: existing.id }, transaction });
      }
      const session = await ExtrusionShiftSession.create(
        { shift_date, shift_code: String(shift_code).trim(), supervisor_id: Number(user.id), opened_at: now, status: 'ABIERTO' },
        { transaction, fields: ['shift_date', 'shift_code', 'supervisor_id', 'opened_at', 'status', 'createdAt', 'updatedAt'] },
      );
      const outgoingSnapshot = existing ? await this.getExtrusionShiftSessionSummary(existing, { transaction }) : null;
      const outgoingHandoffs = [];
      for (const item of handoffBalances) {
        const { queue, balance } = item;
        const handoff = await ExtrusionShiftMixtureHandoff.create({
          from_shift_session_id: existing.id,
          to_shift_session_id: session.id,
          extruder_id: queue.extruder_id,
          queue_id: queue.id,
          process_preparation_id: queue.process_preparation_id || null,
          mixture_qr: queue.consumption_order_qr_id,
          formula_id: queue.formula_id || null,
          pti_color: queue.output_pti_color || null,
          remaining_balance_kg: balance,
          status: balance > 0.001 ? 'RECIBIDO' : 'SIN_REMANENTE',
          balance_captured_by: Number(user.id),
          balance_captured_at: now,
          accepted_by: Number(user.id),
          accepted_at: now,
          notes: 'Traspaso digital aceptado por el siguiente supervisor; saldo preservado sin escanear QR, detener la extrusora ni pesar la mezcla activa.',
        }, { transaction });
        outgoingHandoffs.push(handoff);
        queue.shift_session_id = session.id;
        queue.mixture_balance_initial_kg = balance;
        queue.notes = [queue.notes, `Continuidad de turno: saldo digital ${balance.toFixed(3)} kg recibido sin escaneo QR, detención ni pesaje de la mezcla activa.`].filter(Boolean).join(' | ');
        await queue.save({ transaction });
        if (item.tracked) {
          item.tracked.updated_by = Number(user.id);
          await item.tracked.save({ transaction });
        }
        const qr = await QrCode.findOne({ where: { qr_code: queue.consumption_order_qr_id }, transaction, lock: transaction.LOCK.UPDATE });
        if (qr) await TraceabilityEvent.create({
          qr_code_id: qr.id,
          event_type: 'TRASPASO_TURNO_MEZCLA_RECIBIDO',
          entity_type: 'ExtrusionShiftMixtureHandoff',
          entity_id: String(handoff.id),
          from_status: 'ACTIVA',
          to_status: 'ACTIVA',
          performed_by: Number(user.id),
          notes: `Supervisor entrante confirmó la recepción del saldo digital ${balance.toFixed(3)} kg para ${queue.consumption_order_qr_id}. La cola siguió activa sin escaneo QR ni pesaje.`,
          metadata: { handoff_id: handoff.id, from_shift_session_id: existing.id, to_shift_session_id: session.id, digital_balance_kg: balance, queue_remained_active: true },
        }, { transaction });
      }
      if (existing) {
        outgoingSnapshot.mixture_handoffs_out = outgoingHandoffs.map((row) => ({ ...row.toJSON(), remaining_balance_kg: Number(row.remaining_balance_kg) }));
        outgoingSnapshot.mixture_handoff_out_kg = Number(outgoingHandoffs.reduce((sum, row) => sum + Number(row.remaining_balance_kg || 0), 0).toFixed(3));
        existing.closing_snapshot = outgoingSnapshot;
        await existing.save({ transaction });
      }
      return session;
    });
  }

  async closeExtrusionShiftSession({ sessionId, user }) {
    const role = String(user?.role?.code || user?.role?.name || user?.role || '').toUpperCase();
    const { ExtrusionShiftSession, ExtrusionShiftClosure } = require('../../database/models');
    return sequelize.transaction(async (transaction) => {
      const session = await ExtrusionShiftSession.findByPk(sessionId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!session || session.status !== 'ABIERTO') throw Object.assign(new Error('No hay un turno operativo abierto para cerrar.'), { statusCode: 409 });
      const executive = ['SUPERADMIN', 'ADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN_EXT', 'ADMIN_EXTRUSION'].includes(role);
      if (!executive && Number(session.supervisor_id) !== Number(user.id)) throw Object.assign(new Error('Solo el supervisor responsable puede cerrar este turno.'), { statusCode: 403 });
      const activity = await this.getExtrusionShiftActivity({ shift_date: session.shift_date, shift_code: session.shift_code }, { transaction });
      const used = activity.used_extruders.filter((machine) => machine.has_qualifying_activity);
      for (const machine of used) {
        const closure = await ExtrusionShiftClosure.findOne({
          where: { extruder_id: machine.id, shift_date: session.shift_date, shift_code: session.shift_code, status: 'CERRADO' },
          attributes: ['id'], transaction,
        });
        if (!closure) throw Object.assign(new Error(`Falta conciliar merma y scrap de ${machine.name || machine.code} antes de cerrar el turno general.`), { statusCode: 409 });
      }
      const { ExtruderQueue } = require('../../database/models');
      const pausedQueues = await ExtruderQueue.findAll({
        where: { shift_session_id: session.id, status: 'PAUSADA' },
        attributes: ['consumption_order_qr_id', 'process_preparation_id'],
        transaction, lock: transaction.LOCK.UPDATE,
      });
      for (const queue of pausedQueues) {
        const tracked = await this.getPreparedMixTraceableItem(queue.consumption_order_qr_id, transaction, true);
        const preparation = !tracked && queue.process_preparation_id ? await require('../../database/models').ProcessPreparation.findByPk(queue.process_preparation_id, {
          attributes: ['id', 'remaining_quantity_kg'], transaction, lock: transaction.LOCK.UPDATE,
        }) : null;
        const remainingKg = Number(tracked?.quantity_current ?? preparation?.remaining_quantity_kg ?? 0);
        if (remainingKg > 0.001) {
          throw Object.assign(new Error(`La mezcla pausada ${queue.consumption_order_qr_id} conserva ${remainingKg.toFixed(3)} kg. Pésala y define si va a WIP o scrap antes de cerrar el turno.`), { statusCode: 409, code: 'EXTRUSION_PAUSED_REMNANT_REQUIRES_DISPOSITION' });
        }
      }
      const liveQueues = await ExtruderQueue.findAll({
        where: { shift_session_id: session.id, status: ['ACTIVA', 'EN_ESPERA'] },
        attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE,
      });
      if (liveQueues.length) {
        // El turno queda abierto mientras corre la máquina: la aceptación del
        // supervisor entrante hará el cambio de propietario en una transacción.
        session.handoff_ready_at = new Date();
        session.handoff_ready_by = Number(user.id);
        await session.save({ transaction });
        return { ...session.toJSON(), handoff_ready: true, active_mixes_to_transfer: await this.getExtrusionActiveMixesForShift(session, { transaction }) };
      }
      const snapshot = await this.getExtrusionShiftSessionSummary(session, { transaction });
      session.status = 'CERRADO';
      session.closed_at = new Date();
      session.closed_by = Number(user.id);
      session.closing_snapshot = snapshot;
      await session.save({ transaction });
      // Al cerrar turno, los racks vuelven a estar disponibles para el siguiente turno.
      await require('../../database/models').PtiRack.update({ custody_shift_session_id: null }, { where: { custody_shift_session_id: session.id }, transaction });
      return session;
    });
  }

  async closeExtrusionShift({ extruder_id, shift_date, shift_code, shift_session_id, actual_scrap_weight_kg, actual_total_weight_kg, actual_pti_weight_kg, grouped_weighings, weighings, notes, userId }) {
    const bulkWeightInput = actual_scrap_weight_kg ?? actual_total_weight_kg;
    const bulkMode = bulkWeightInput !== undefined && bulkWeightInput !== null;
    const bulkWeight = bulkMode ? Number(bulkWeightInput) : null;
    const groupedMode = Array.isArray(grouped_weighings) && grouped_weighings.length > 0;
    if (!extruder_id || !shift_date || !shift_code || (bulkMode && groupedMode) || (!bulkMode && !groupedMode && !Array.isArray(weighings)) || (bulkMode && (!Number.isFinite(bulkWeight) || bulkWeight < 0))) {
      const error = new Error('Extrusora, fecha, turno y peso total real de merma (mayor o igual a cero) son obligatorios.');
      error.statusCode = 400;
      throw error;
    }
    if (groupedMode && grouped_weighings.some((item) => !item?.category || !Number.isFinite(Number(item.actual_weight_kg)) || Number(item.actual_weight_kg) < 0)) {
      throw Object.assign(new Error('Cada grupo de scrap requiere categoría y un peso real mayor o igual a cero.'), { statusCode: 400 });
    }
    const { Op } = require('sequelize');
    const { Extruder, ExtruderQueue, ExtrusionScrapLog, ExtrusionShiftClosure, ExtrusionTransition, ExtrusionProductionEntry, ExtrusionShiftSession } = require('../../database/models');
    const machineId = Number(extruder_id);
    return sequelize.transaction(async (transaction) => {
      await sequelize.query(
        'SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))',
        { replacements: { key: `traceflow-extrusion-shift-close:${machineId}:${shift_date}:${shift_code}` }, transaction },
      );
      // Extruder is catalog state; the advisory lock serializes this closure
      // key without requiring UPDATE access to the machine catalog row.
      const machine = await Extruder.findByPk(machineId, { transaction });
      if (!machine) throw Object.assign(new Error('Extrusora no encontrada.'), { statusCode: 404 });
      const activeSession = await ExtrusionShiftSession.findOne({ where: { shift_date, shift_code, status: 'ABIERTO' }, transaction, lock: transaction.LOCK.UPDATE });
      const schedule = activeSession ? null : await this.getExtrusionShiftSchedule({ includeNextCode: false });
      const { start, end } = activeSession ? { start: activeSession.opened_at, end: new Date() } : getExtrusionShiftWindow(shift_date, shift_code, schedule);
      const resolvedSessionId = Number(shift_session_id) || Number(activeSession?.id) || null;
      // El vínculo al turno prevalece sobre la hora de captura. Puede haber
      // registros asociados al turno unos segundos antes de opened_at (o
      // durante una recuperación); la misma regla se usa en actividad y cierre.
      const shiftRecordScope = resolvedSessionId
        ? { [Op.or]: [{ created_at: { [Op.gte]: start, [Op.lt]: end } }, { shift_session_id: resolvedSessionId }] }
        : { created_at: { [Op.gte]: start, [Op.lt]: end } };
      const existingClosure = await ExtrusionShiftClosure.findOne({ where: { extruder_id: machineId, shift_date, shift_code }, attributes: ['id'], transaction });
      if (existingClosure) throw Object.assign(new Error('Este turno ya fue conciliado y cerrado.'), { statusCode: 409 });
      const logs = await ExtrusionScrapLog.findAll({
        where: { extruder_id: machineId, shift_code, ...shiftRecordScope },
        attributes: [
          'id', 'extruder_id', 'shift_session_id', 'from_mixture_qr_id', 'to_mixture_qr_id',
          'scrap_weight_kg', 'transition_id', 'source_production_entry_id', 'category',
          'estimated_weight_kg', 'actual_weight_kg', 'valuation_unit_cost', 'valuation_total_cost',
          'valuation_status', 'source_lote_id', 'from_mix_share', 'to_mix_share',
          'mixture_consumption_applied', 'actual_weight_method', 'shift_closure_id',
          'weighed_by', 'weighed_at', 'updated_at',
        ],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const estimatedWeightByLogId = new Map(logs.map((log) => [
        Number(log.id),
        Math.max(0, Number(log.estimated_weight_kg ?? log.actual_weight_kg ?? log.scrap_weight_kg) || 0),
      ]));
      const activity = await this.getExtrusionShiftActivity({ shift_date, shift_code, extruder_id: machineId }, { transaction });
      const machineActivity = activity.used_extruders.find((item) => item.id === machineId);
      if (!machineActivity?.has_qualifying_activity) {
        throw Object.assign(new Error('No se puede registrar merma: esta extrusora no tiene preparaciones, producción ni registros de PTI en el turno seleccionado.'), { statusCode: 409 });
      }
      const productionEntries = await ExtrusionProductionEntry.findAll({
        where: {
          extruder_id: machineId,
          voided_at: null,
          ...(resolvedSessionId
            ? { [Op.or]: [{ recorded_at: { [Op.gte]: start, [Op.lt]: end } }, { shift_session_id: resolvedSessionId }] }
            : { recorded_at: { [Op.gte]: start, [Op.lt]: end } }),
        },
        attributes: ['mixture_qr', 'pieces', 'net_weight_kg', 'mixture_consumed_kg', 'standard_unit_weight_kg', 'weight_source', 'recorded_at'],
        transaction,
      });
      if (logs.some((log) => log.shift_closure_id)) throw Object.assign(new Error('Este turno ya tiene una conciliación cerrada.'), { statusCode: 409 });
      let weighingById = new Map();
      if (bulkMode) {
        const estimate = (log) => Math.max(0, Number(log.estimated_weight_kg ?? log.actual_weight_kg ?? log.scrap_weight_kg) || 0);
        const estimateTotal = logs.reduce((sum, log) => sum + estimate(log), 0);
        let allocated = 0;
        logs.forEach((log, index) => {
          const amount = index === logs.length - 1
            ? Number((bulkWeight - allocated).toFixed(3))
            : estimateTotal > 0 ? Math.floor((bulkWeight * estimate(log) / estimateTotal) * 1000) / 1000 : 0;
          allocated += amount;
          weighingById.set(Number(log.id), { actual_weight_kg: amount, correction_reason: 'Conciliación proporcional del pesaje agregado por extrusora y turno' });
        });
        if (!logs.length && bulkWeight > 0) {
          const { ExtrusionScrapLog: ScrapLog } = require('../../database/models');
          const unassigned = await ScrapLog.create({
            extruder_id: machineId, from_mixture_qr_id: 'MERMA_NO_ATRIBUIDA', to_mixture_qr_id: null,
            shift_session_id: Number(shift_session_id) || activeSession?.id || null,
            scrap_weight_kg: bulkWeight, estimated_weight_kg: 0, actual_weight_kg: bulkWeight,
            reason: 'MERMA_NO_ATRIBUIDA', category: 'MERMA_NO_ATRIBUIDA', shift_code,
            actual_weight_method: 'PESAJE_AGREGADO_NO_ATRIBUIDO', mixture_consumption_applied: false,
            valuation_status: 'PENDIENTE_COSTO', weighed_by: userId || null, weighed_at: new Date(), logged_by: userId || null,
            notes: 'Peso total de cierre sin eventos estimados asociados; requiere clasificación posterior.',
          }, { transaction });
          logs.push(unassigned);
          weighingById.set(Number(unassigned.id), { actual_weight_kg: bulkWeight });
        }
      } else if (groupedMode) {
        const getGroupKey = (item) => JSON.stringify([
          String(item.category || 'SIN_CATEGORIA').trim().toUpperCase(),
          String(item.color || '').trim().toUpperCase(),
          String(item.category).trim().toUpperCase() === 'MATERIAL_PURGA' ? (Number(item.source_lote_id) || null) : null,
        ]);
        const groupedLogs = new Map();
        for (const log of logs) {
          const key = getGroupKey(log);
          if (!groupedLogs.has(key)) groupedLogs.set(key, []);
          groupedLogs.get(key).push(log);
        }
        const submittedGroups = new Map();
        for (const item of grouped_weighings) {
          const key = getGroupKey(item);
          if (submittedGroups.has(key)) throw Object.assign(new Error('Hay grupos de pesaje duplicados; combina sus pesos antes de cerrar.'), { statusCode: 400 });
          submittedGroups.set(key, item);
        }
        const extraColorGroups = [...submittedGroups.entries()].filter(([key, item]) => !groupedLogs.has(key));
        if (extraColorGroups.some(([, item]) => String(item.category).trim().toUpperCase() !== 'MERMA_COLOR')) {
          throw Object.assign(new Error('Los grupos adicionales del cierre deben clasificarse como merma por color.'), { statusCode: 400 });
        }
        if ([...groupedLogs.keys()].some((key) => !submittedGroups.has(key))) {
          throw Object.assign(new Error('El pesaje debe incluir todos los grupos de scrap registrados, separados por categoría y color.'), { statusCode: 400 });
        }
        if (extraColorGroups.length) {
          // El cierre permite capturar la merma real por color aunque la
          // transición ya no solicite estimaciones anticipadas.
          const { ExtrusionScrapLog: ScrapLog } = require('../../database/models');
          for (const [, item] of extraColorGroups) {
            const weight = Number(item.actual_weight_kg);
            if (weight <= 0) continue;
            const created = await ScrapLog.create({
              extruder_id: machineId,
              shift_session_id: Number(shift_session_id) || activeSession?.id || null,
              from_mixture_qr_id: 'MERMA_CIERRE_TURNO',
              to_mixture_qr_id: null,
              scrap_weight_kg: weight,
              estimated_weight_kg: 0,
              actual_weight_kg: weight,
              reason: 'MERMA_CIERRE_TURNO',
              category: String(item.category || 'MERMA_COLOR').trim().toUpperCase(),
              color: String(item.color || '').trim(),
              shift_code,
              actual_weight_method: 'PESAJE_CIERRE_TURNO_COLOR',
              mixture_consumption_applied: false,
              valuation_status: 'PENDIENTE_COSTO',
              weighed_by: userId || null,
              weighed_at: new Date(),
              logged_by: userId || null,
              notes: 'Peso real clasificado por color al cierre de turno; no atribuido a una mezcla específica.',
            }, { transaction });
            logs.push(created);
            weighingById.set(Number(created.id), { actual_weight_kg: weight });
          }
        }
        for (const [key, groupLogs] of groupedLogs) {
          const actualGroupWeight = Number(submittedGroups.get(key).actual_weight_kg);
          const estimate = (log) => Math.max(0, Number(log.estimated_weight_kg ?? log.actual_weight_kg ?? log.scrap_weight_kg) || 0);
          const estimateTotal = groupLogs.reduce((sum, log) => sum + estimate(log), 0);
          let allocated = 0;
          groupLogs.forEach((log, index) => {
            const amount = index === groupLogs.length - 1
              ? Number((actualGroupWeight - allocated).toFixed(3))
              : estimateTotal > 0
                ? Math.floor((actualGroupWeight * estimate(log) / estimateTotal) * 1000) / 1000
                : Number((actualGroupWeight / groupLogs.length).toFixed(3));
            allocated += amount;
            weighingById.set(Number(log.id), { actual_weight_kg: amount, correction_reason: 'Conciliación del pesaje agregado por categoría y color' });
          });
        }
      } else {
        weighingById = new Map(weighings.map((item) => [Number(item.scrap_log_id), item]));
        const missingWeights = logs.filter((log) => !Number.isFinite(Number(weighingById.get(log.id)?.actual_weight_kg)) || Number(weighingById.get(log.id)?.actual_weight_kg) <= 0);
        if (missingWeights.length) throw Object.assign(new Error(`Falta el pesaje real de ${missingWeights.length} registro(s) de scrap del turno.`), { statusCode: 400 });
      }

      let estimatedTotal = 0;
      let actualTotal = 0;
      let estimatedCost = 0;
      let actualCost = 0;
      for (const scrap of logs) {
        const entry = weighingById.get(scrap.id);
        const previousWeight = Number(scrap.estimated_weight_kg ?? scrap.actual_weight_kg ?? scrap.scrap_weight_kg);
        const actualWeight = Number(entry.actual_weight_kg);
        if (entry.correction_reason?.trim() && Math.abs(previousWeight - actualWeight) > 0.0005) {
          const { ExtrusionScrapAdjustment } = require('../../database/models');
          await ExtrusionScrapAdjustment.create({
            scrap_log_id: scrap.id,
            previous_weight_kg: previousWeight,
            corrected_weight_kg: actualWeight,
            correction_reason: entry.correction_reason.trim(),
            corrected_by: userId || null,
          }, { transaction });
        }
        const oldDebits = scrap.mixture_consumption_applied
          ? await this.getScrapMixtureDebits(scrap, previousWeight, transaction)
          : [];
        const newDebits = await this.getScrapMixtureDebits(scrap, actualWeight, transaction);
        await this.applyPreparationDebitDelta(oldDebits, newDebits, transaction);
        if (scrap.category === 'MATERIAL_PURGA' && scrap.source_lote_id) {
          await this.reconcilePurgeMaterialStock({
            loteId: scrap.source_lote_id,
            quantityDelta: actualWeight - previousWeight,
            userId,
            transaction,
            reason: `Conciliación de pesaje de purga (${scrap.id})`,
          });
        }

        scrap.actual_weight_kg = actualWeight;
        scrap.scrap_weight_kg = actualWeight;
        scrap.weighed_by = userId || null;
        scrap.weighed_at = new Date();
        scrap.actual_weight_method = bulkMode ? (scrap.category === 'MERMA_NO_ATRIBUIDA' ? 'PESAJE_AGREGADO_NO_ATRIBUIDO' : 'PESAJE_AGREGADO_PROPORCIONAL') : 'PESAJE_DIRECTO';
        scrap.mixture_consumption_applied = scrap.mixture_consumption_applied || newDebits.length > 0;
        await this.valueScrapLog(scrap, transaction, actualWeight);
        await scrap.save({ transaction });

        const isPurgeInput = String(scrap.category || '').toUpperCase() === 'MATERIAL_PURGA';
        // El purgante es una entrada consumida para limpiar el husillo; su
        // pesada concilia inventario, pero no es merma de salida de la máquina.
        if (!isPurgeInput) {
          estimatedTotal += Number(scrap.estimated_weight_kg ?? previousWeight);
          actualTotal += actualWeight;
          estimatedCost += Number(scrap.valuation_unit_cost || 0) * Number(scrap.estimated_weight_kg ?? previousWeight);
          actualCost += Number(scrap.valuation_total_cost || 0);
        }
      }

      const estimateOf = (log) => estimatedWeightByLogId.get(Number(log.id))
        ?? Math.max(0, Number(log.estimated_weight_kg ?? log.actual_weight_kg ?? log.scrap_weight_kg) || 0);
      const mixtureScrapLogs = logs.filter((log) => !['MATERIAL_PURGA', 'MERMA_COLOR', 'MERMA_NO_ATRIBUIDA', 'MERMA_CIERRE_TURNO'].includes(String(log.category || '').toUpperCase()));
      const purgeLogs = logs.filter((log) => String(log.category || '').toUpperCase() === 'MATERIAL_PURGA');
      const transitionsForBalance = await ExtrusionTransition.findAll({
        where: {
          extruder_id: machineId,
          shift_code,
          ...(resolvedSessionId
            ? { [Op.or]: [{ started_at: { [Op.gte]: start, [Op.lt]: end } }, { shift_session_id: resolvedSessionId }] }
            : { started_at: { [Op.gte]: start, [Op.lt]: end } }),
        },
        attributes: ['id', 'purge_weight_kg'], transaction,
      });
      // La medición explícita de la transición es la fuente principal.
      // MATERIAL_PURGA queda como respaldo para registros anteriores.
      const measuredTransitionPurge = transitionsForBalance.reduce((sum, row) => sum + Number(row.purge_weight_kg || 0), 0);
      const purgeKg = measuredTransitionPurge > 0
        ? measuredTransitionPurge
        : purgeLogs.reduce((sum, log) => sum + Number(log.actual_weight_kg ?? estimateOf(log)), 0);
      const entriesByQr = new Map();
      for (const entry of productionEntries) {
        const rows = entriesByQr.get(entry.mixture_qr) || [];
        rows.push(entry);
        entriesByQr.set(entry.mixture_qr, rows);
      }
      const mixtureInputByQr = new Map();
      const goodOutputByQr = new Map();
      let missingSnapshots = 0;
      for (const [qr, entries] of entriesByQr) {
        const consumed = entries.reduce((sum, entry) => {
          if (entry.mixture_consumed_kg != null) return sum + Number(entry.mixture_consumed_kg);
          missingSnapshots += 1;
          return sum + Number(entry.net_weight_kg || 0);
        }, 0);
        const good = entries.reduce((sum, entry) => sum + (
          String(entry.weight_source || '').toUpperCase() === 'BASCULA'
            ? Number(entry.net_weight_kg || 0)
            : entry.standard_unit_weight_kg != null
            ? Number(entry.pieces || 0) * Number(entry.standard_unit_weight_kg)
            : Number(entry.net_weight_kg || 0)
        ), 0);
        mixtureInputByQr.set(qr, consumed);
        goodOutputByQr.set(qr, good);
      }
      for (const log of mixtureScrapLogs) {
        // En el ingreso inline de PTI, mixture_consumed_kg ya incluye esta
        // merma. El vínculo impide sumar de nuevo el mismo peso al balance.
        if (log.source_production_entry_id) continue;
        const amount = estimateOf(log);
        const category = String(log.category || '').toUpperCase();
        if (log.transition_id) {
          const allocations = category === 'MEZCLA_NUEVA'
            ? [[log.to_mixture_qr_id, amount]]
            : category === 'MEZCLA_MIXTA'
              ? [[log.from_mixture_qr_id, amount * Number(log.from_mix_share || 0) / 100], [log.to_mixture_qr_id, amount * Number(log.to_mix_share || 0) / 100]]
              : [[log.from_mixture_qr_id, amount]];
          for (const [qr, kg] of allocations) if (qr) {
            mixtureInputByQr.set(qr, (mixtureInputByQr.get(qr) || 0) + kg);
          }
        } else if (log.from_mixture_qr_id) {
          // La merma operativa se consume aparte del material registrado al
          // ingresar PTI a rack; sumarla también cuando existen snapshots
          // mantiene el balance físico sin duplicar MERMA_COLOR (excluida arriba).
          addOperationalScrapInput(mixtureInputByQr, log, amount);
        }
      }
      const mixtureInputKg = [...mixtureInputByQr.values()].reduce((sum, kg) => sum + kg, 0);
      const goodOutputKg = [...goodOutputByQr.values()].reduce((sum, kg) => sum + kg, 0);
      const mixtureScrapKg = Math.max(0, mixtureInputKg - goodOutputKg);
      const balanceSession = activeSession || (shift_session_id ? await ExtrusionShiftSession.findByPk(shift_session_id, { transaction }) : null);
      let openingMixtureKg = 0;
      let loadedMixtureKg = 0;
      let closingRemnantKg = 0;
      let balanceBasis = 'LEGACY_CONSUMPTION_SNAPSHOTS';
      if (balanceSession) {
        const { ExtrusionShiftMixtureHandoff } = require('../../database/models');
        const [queueRows, incomingHandoffs] = await Promise.all([
          ExtruderQueue.findAll({
            where: { extruder_id: machineId, shift_session_id: balanceSession.id },
            attributes: ['id', 'consumption_order_qr_id', 'mixture_balance_initial_kg', 'process_preparation_id'],
            transaction,
            lock: transaction.LOCK.UPDATE,
          }),
          ExtrusionShiftMixtureHandoff.findAll({ where: { to_shift_session_id: balanceSession.id, extruder_id: machineId }, attributes: ['queue_id', 'mixture_qr', 'remaining_balance_kg'], transaction }),
        ]);
        const handoffQueueIds = new Set(incomingHandoffs.map((row) => Number(row.queue_id)));
        openingMixtureKg = incomingHandoffs.reduce((sum, row) => sum + Number(row.remaining_balance_kg || 0), 0);
        const uniqueQrSnapshots = new Map();
        const remnantByQr = new Map();
        const missingSnapshotQrs = new Set();
        const handoffQrs = new Set(incomingHandoffs.map((row) => String(row.mixture_qr || '')));
        for (const queue of queueRows) {
          const qr = String(queue.consumption_order_qr_id || '');
          if (!qr) continue;
          const hasInitialSnapshot = queue.mixture_balance_initial_kg != null && Number.isFinite(Number(queue.mixture_balance_initial_kg));
          const initial = hasInitialSnapshot ? Number(queue.mixture_balance_initial_kg) : null;
          const prior = uniqueQrSnapshots.get(qr) || 0;
          // Reencolar un mismo QR de WIP no representa una segunda carga.
          if (!handoffQueueIds.has(Number(queue.id)) && initial != null) uniqueQrSnapshots.set(qr, Math.max(prior, initial));
          else if (!handoffQueueIds.has(Number(queue.id))) missingSnapshotQrs.add(qr);
          const tracked = await this.getPreparedMixTraceableItem(qr, transaction, true);
          const prep = !tracked && queue.process_preparation_id
            ? await require('../../database/models').ProcessPreparation.findByPk(queue.process_preparation_id, {
              attributes: ['id', 'remaining_quantity_kg'], transaction,
            })
            : null;
          const remaining = Math.max(0, Number(tracked?.quantity_current ?? prep?.remaining_quantity_kg ?? 0));
          // En caso de duplicidad por reencolado, cuenta el saldo físico una vez.
          remnantByQr.set(qr, Math.max(remnantByQr.get(qr) || 0, remaining));
        }
        closingRemnantKg = [...remnantByQr.values()].reduce((sum, kg) => sum + kg, 0);
        loadedMixtureKg = [...uniqueQrSnapshots.values()].reduce((sum, kg) => sum + kg, 0);
        for (const qr of missingSnapshotQrs) {
          if (handoffQrs.has(qr) || uniqueQrSnapshots.has(qr)) continue;
          // Compatibilidad con colas anteriores a la fotografía de saldo:
          // consumo registrado + saldo vivo reconstruyen su carga inicial.
          loadedMixtureKg += Number(mixtureInputByQr.get(qr) || 0) + Number(remnantByQr.get(qr) || 0);
        }
        if (!queueRows.length) loadedMixtureKg = Math.max(0, mixtureInputKg + closingRemnantKg - openingMixtureKg);
        balanceBasis = missingSnapshotQrs.size === 0
          ? 'QUEUE_AND_HANDOFF_SNAPSHOTS'
          : 'PARTIAL_LEGACY_QUEUE_SNAPSHOTS';
      }
      const massBalance = calculateShiftBalance({
        goodOutputKg, mixtureInputKg, openingMixtureKg,
        loadedMixtureKg: balanceSession ? loadedMixtureKg : mixtureInputKg,
        closingRemnantKg, mixtureScrapKg, purgeKg, actualScrapKg: actualTotal,
      });
      const transferRows = (activity.mixture_transfers || []).filter((row) =>
        Number(row.from_extruder_id) === machineId || Number(row.to_extruder_id) === machineId);
      const transferInKg = Number(transferRows
        .filter((row) => Number(row.to_extruder_id) === machineId)
        .reduce((sum, row) => sum + Number(row.balance_kg || 0), 0).toFixed(3));
      const transferOutKg = Number(transferRows
        .filter((row) => Number(row.from_extruder_id) === machineId)
        .reduce((sum, row) => sum + Number(row.balance_kg || 0), 0).toFixed(3));
      // Keep inter-extruder transfers explicit in the closure snapshot. They
      // are custody movements, not consumption/scrap; destination queue balance
      // snapshots already account for material once it is processed there.
      massBalance.mixture_transfer_in_kg = transferInKg;
      massBalance.mixture_transfer_out_kg = transferOutKg;
      massBalance.mixture_transfer_in_containers = transferRows.filter((row) => Number(row.to_extruder_id) === machineId).length;
      massBalance.mixture_transfer_out_containers = transferRows.filter((row) => Number(row.from_extruder_id) === machineId).length;
      massBalance.mixture_transfer_ids = transferRows.map((row) => ({
        queue_id: Number(row.queue_id),
        mixture_qr: row.mixture_qr,
        from_extruder_id: Number(row.from_extruder_id),
        to_extruder_id: Number(row.to_extruder_id),
        balance_kg: Number(row.balance_kg || 0),
        transferred_at: row.transferred_at,
        transferred_by: Number(row.transferred_by),
      }));
      const actualPtiWeightProvided = actual_pti_weight_kg !== undefined && actual_pti_weight_kg !== null && String(actual_pti_weight_kg).trim() !== '';
      const actualPtiWeight = actualPtiWeightProvided ? Number(actual_pti_weight_kg) : null;
      if (actualPtiWeightProvided && (!Number.isFinite(actualPtiWeight) || actualPtiWeight < 0)) {
        throw Object.assign(new Error('El peso real de PTI debe ser un valor válido mayor o igual a cero.'), { statusCode: 400 });
      }
      if (actualPtiWeightProvided) {
        massBalance.actual_good_output_kg = Number(actualPtiWeight.toFixed(3));
        massBalance.pti_weight_variance_kg = Number((actualPtiWeight - massBalance.good_output_kg).toFixed(3));
        massBalance.pti_weight_source = 'PESAJE_REAL_CIERRE_TURNO';
        massBalance.theoretical_scrap_kg = Number(Math.max(0, massBalance.consumed_mixture_kg - actualPtiWeight).toFixed(3));
        massBalance.variance_kg = Number((massBalance.actual_scrap_kg - massBalance.theoretical_scrap_kg).toFixed(3));
      } else {
        massBalance.actual_good_output_kg = null;
        massBalance.pti_weight_variance_kg = null;
        massBalance.pti_weight_source = 'ESTIMADO_DESDE_REGISTROS_PTI';
      }
      // La purga forma parte de Kg_In y de la varianza, pero no es un QR de
      // mezcla. La varianza se prorratea entre mezclas reales por su entrada.
      const varianceInputByQr = new Map(mixtureInputByQr);
      const varianceAllocation = allocateVarianceByInput(
        [...varianceInputByQr].map(([mixture_qr, input_kg]) => ({ mixture_qr, input_kg })),
        massBalance.variance_kg,
      );
      const balanceNote = [
        notes?.trim(),
        `Balance de turno (kg): saldo inicial recibido ${massBalance.opening_mixture_kg}; mezclas cargadas ${massBalance.loaded_mixture_kg}; mezcla disponible ${massBalance.mixture_input_kg}; purgante medido ${massBalance.purge_input_kg}; entradas totales ${massBalance.total_input_kg}; remanente digital al cierre ${massBalance.closing_remnant_kg}; consumo neto ${massBalance.consumed_input_kg}; PTI registrado ${massBalance.good_output_kg}; PTI teórico según entradas-remanente-scrap pesado ${massBalance.theoretical_good_output_kg}; merma teórica según balance ${massBalance.theoretical_scrap_kg}; merma real pesada ${massBalance.actual_scrap_kg}; varianza de merma (real - teórica) ${massBalance.variance_kg}.`,
        `Base de saldos: ${balanceBasis}. El remanente de mezcla activa es digital si no hubo pesaje físico.`,
        `Asignación de varianza por entrada de mezcla: ${varianceAllocation.map((row) => `${row.mixture_qr} ${row.variance_kg >= 0 ? '+' : ''}${row.variance_kg.toFixed(3)} kg (${row.input_kg.toFixed(3)} kg de entrada)`).join('; ') || 'sin mezclas atribuibles'}.`,
        `Origen: ${missingSnapshots ? `${missingSnapshots} registro(s) legado(s) sin fotografía de consumo; se tomó net_weight_kg como entrada y salida útil para esos registros.` : 'se utilizaron las fotografías de consumo capturadas al ingresar PTI a racks.'} La salida útil usa el peso neto de báscula cuando weight_source=BASCULA; los demás registros usan piezas × peso estándar PTI.`,
        `Traspasos internos durante el turno: ${transferInKg.toFixed(3)} kg recibidos en ${massBalance.mixture_transfer_in_containers} contenedor(es) y ${transferOutKg.toFixed(3)} kg enviados en ${massBalance.mixture_transfer_out_containers} contenedor(es). Son movimientos de custodia; no se suman como consumo ni scrap.`,
      ].filter(Boolean).join('\n');

      const closure = await ExtrusionShiftClosure.create({
        extruder_id: machineId,
        shift_date,
        shift_code,
        status: 'CERRADO',
        estimated_scrap_kg: massBalance.theoretical_scrap_kg,
        actual_scrap_kg: Number(actualTotal.toFixed(3)),
        variance_kg: massBalance.variance_kg,
        mass_balance_snapshot: { ...massBalance, basis: balanceBasis, remnant_is_physical: false, formula_version: 'SHIFT_MASS_BALANCE_V2' },
        estimated_scrap_cost: Number(estimatedCost.toFixed(4)),
        actual_scrap_cost: Number(actualCost.toFixed(4)),
        variance_cost: Number((actualCost - estimatedCost).toFixed(4)),
        closed_by: userId || null,
        closed_at: new Date(),
        notes: balanceNote,
      }, {
        transaction,
        returning: ['id'],
        fields: [
          'extruder_id', 'shift_date', 'shift_code', 'status', 'estimated_scrap_kg', 'actual_scrap_kg',
          'variance_kg', 'mass_balance_snapshot', 'estimated_scrap_cost', 'actual_scrap_cost',
          'variance_cost', 'closed_by', 'closed_at', 'notes', 'createdAt', 'updatedAt',
        ],
      });

      if (logs.length) await ExtrusionScrapLog.update({ shift_closure_id: closure.id }, { where: { id: logs.map((log) => log.id) }, transaction });

      const transitionIds = [...new Set(logs.map((log) => log.transition_id).filter(Boolean))];
      for (const transitionId of transitionIds) {
        const remaining = await ExtrusionScrapLog.count({
          where: { transition_id: transitionId, actual_weight_kg: null },
          transaction,
        });
        if (remaining === 0) {
          await ExtrusionTransition.update({ status: 'CERRADA', closed_at: new Date(), closed_by: userId || null }, { where: { id: transitionId }, transaction });
        }
      }
      // Cerrar también transiciones sin estimaciones de merma asociadas: su
      // pesaje real quedó registrado por color en el cierre del turno.
      const unclosedTransitions = await ExtrusionTransition.findAll({
        where: { extruder_id: machineId, shift_code, status: 'ABIERTA', started_at: { [Op.gte]: start, [Op.lt]: end } },
        attributes: ['id', 'status', 'closed_at', 'closed_by'],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      for (const transition of unclosedTransitions) {
        transition.status = 'CERRADA';
        transition.closed_at = new Date();
        transition.closed_by = userId || null;
        await transition.save({ transaction });
      }
      const affectedQrs = [...new Set(logs.flatMap((log) => [log.from_mixture_qr_id, log.to_mixture_qr_id]).filter((qr) => qr && !['MATERIAL_PURGA', 'MERMA_NO_ATRIBUIDA', 'MERMA_CIERRE_TURNO'].includes(qr)))];
      for (const qr of affectedQrs) {
        const queue = await ExtruderQueue.findOne({ where: { consumption_order_qr_id: qr }, transaction, lock: transaction.LOCK.UPDATE });
        if (!queue) continue;
        const { ProcessPreparation } = require('../../database/models');
        const prep = queue.process_preparation_id ? await ProcessPreparation.findByPk(queue.process_preparation_id, { transaction, lock: transaction.LOCK.UPDATE }) : null;
        const tracked = await this.getPreparedMixTraceableItem(qr, transaction, true);
        await this.completeQueueIfDepleted(queue, prep, tracked, transaction, userId);
      }
      return closure;
    });
  }

  async adjustProductionEntry({ production_entry_id, pieces, net_weight_kg, correction_reason, shift_session_id, userId }) {
    const correctedPieces = Number(pieces);
    const correctedWeight = Number(net_weight_kg);
    if (!Number.isInteger(correctedPieces) || correctedPieces <= 0 || !Number.isFinite(correctedWeight) || correctedWeight <= 0 || !correction_reason?.trim()) {
      throw Object.assign(new Error('Piezas y peso deben ser mayores a cero y el ajuste requiere motivo.'), { statusCode: 400 });
    }
    const { ExtrusionProductionEntry, ExtrusionProductionAdjustment, ProcessPreparation, ExtruderQueue } = require('../../database/models');
    const { Op } = require('sequelize');
    return sequelize.transaction(async (transaction) => {
      const entry = await ExtrusionProductionEntry.findByPk(production_entry_id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!entry || entry.voided_at) throw Object.assign(new Error('Registro de producción inexistente o anulado.'), { statusCode: 404 });
      if (!shift_session_id || Number(entry.shift_session_id) !== Number(shift_session_id)) {
        throw Object.assign(new Error('Solo se puede corregir producción del turno operativo abierto. Los cierres anteriores quedan inmutables.'), { statusCode: 409 });
      }
      const previousPieces = Number(entry.pieces);
      const previousWeight = Number(entry.net_weight_kg);
      if (entry.process_preparation_id) {
        const prep = await ProcessPreparation.findByPk(entry.process_preparation_id, { transaction, lock: transaction.LOCK.UPDATE });
        if (prep?.remaining_quantity_kg != null) {
          const updatedRemaining = Number((Number(prep.remaining_quantity_kg) + previousWeight - correctedWeight).toFixed(3));
          prep.remaining_quantity_kg = Math.max(0, updatedRemaining);
          await prep.save({ transaction });
        }
      }
      const tracked = await this.getPreparedMixTraceableItem(entry.mixture_qr, transaction, true);
      if (tracked) {
        const correctedBalance = Number((Number(tracked.quantity_current) + previousWeight - correctedWeight).toFixed(3));
        tracked.quantity_current = Math.max(0, correctedBalance);
        tracked.status = tracked.quantity_current <= 0.001 ? 'CONSUMIDO' : 'EN_PROCESO';
        await tracked.save({ transaction });
      }
      await ExtrusionProductionAdjustment.create({
        production_entry_id: entry.id,
        previous_pieces: previousPieces,
        corrected_pieces: correctedPieces,
        previous_weight_kg: previousWeight,
        corrected_weight_kg: correctedWeight,
        correction_reason: correction_reason.trim(),
        corrected_by: userId || null,
      }, { transaction });
      entry.pieces = correctedPieces;
      entry.net_weight_kg = correctedWeight;
      const consumptionDeltaKg = correctedWeight - previousWeight;
      if (entry.mixture_consumed_kg != null) entry.mixture_consumed_kg = Math.max(0, Number((Number(entry.mixture_consumed_kg) + consumptionDeltaKg).toFixed(3)));
      // El estándar PTI es una fotografía del catálogo/rack al producir. Una
      // corrección de báscula cambia el peso real, no la especificación.
      if (entry.mixture_balance_before_kg != null && entry.mixture_consumed_kg != null) {
        entry.mixture_balance_after_kg = Math.max(0, Number((Number(entry.mixture_balance_before_kg) - Number(entry.mixture_consumed_kg)).toFixed(3)));
      }
      if (Math.abs(consumptionDeltaKg) > 0.0005 && entry.mixture_qr) {
        const laterEntries = await ExtrusionProductionEntry.findAll({
          where: { mixture_qr: entry.mixture_qr, extruder_id: entry.extruder_id, id: { [Op.gt]: entry.id } },
          order: [['id', 'ASC']],
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        for (const later of laterEntries) {
          if (later.mixture_balance_before_kg != null) later.mixture_balance_before_kg = Math.max(0, Number((Number(later.mixture_balance_before_kg) - consumptionDeltaKg).toFixed(3)));
          if (later.mixture_balance_after_kg != null) later.mixture_balance_after_kg = Math.max(0, Number((Number(later.mixture_balance_after_kg) - consumptionDeltaKg).toFixed(3)));
          await later.save({ transaction });
        }
      }
      const productionCostPerKg = entry.pti_transformed_cost_per_kg ?? entry.mixture_cost_per_kg;
      if (productionCostPerKg != null) entry.production_value = Number((correctedWeight * Number(productionCostPerKg)).toFixed(4));
      await entry.save({ transaction });
      const queue = entry.queue_id ? await ExtruderQueue.findByPk(entry.queue_id, { transaction, lock: transaction.LOCK.UPDATE }) : null;
      if (queue) {
        const prep = entry.process_preparation_id ? await ProcessPreparation.findByPk(entry.process_preparation_id, { transaction, lock: transaction.LOCK.UPDATE }) : null;
        if (queue.status === 'COMPLETADA' && Number(tracked?.quantity_current || 0) > 0.001) {
          queue.status = 'PAUSADA';
          await queue.save({ transaction });
        }
        await this.completeQueueIfDepleted(queue, prep, tracked, transaction, userId);
      }
      return entry;
    });
  }

  async getExtrusionWip({ includeFinancials = false } = {}) {
    const { WipInventory, Material, Lote, QrCode, Location, Area, ProcessPreparation, ProcessFormula, Formula, TraceableItem, ExtruderQueue } = require('../../database/models');
    const area = await Area.findOne({ where: { code: 'EXTRUSION' } });
    if (!area) return { area_id: null, total_kg: 0, items: [], mixtures: [] };
    const items = await WipInventory.findAll({
      where: { area_id: area.id },
      include: [
        { model: Material, as: 'material', attributes: ['id', 'name', 'internal_code'] },
        {
          model: Lote,
          as: 'lote',
          attributes: includeFinancials
            ? ['id', 'folio', 'unit_cost', 'date_received', 'location_id', 'user_id']
            : ['id', 'folio', 'date_received', 'location_id', 'user_id'],
          include: [
            { model: Location, as: 'location', attributes: ['id', 'code', 'name'] },
          ],
        },
        { model: QrCode, as: 'qr_code', attributes: ['id', 'uuid', 'qr_code', 'status', 'is_active'] },
      ],
      order: [['updated_at', 'DESC']],
    });
    const wipQrContext = await getWipQrContext(items.map((item) => item.qr_code?.id));
    const data = items.map((item) => ({
      id: item.id,
      material_id: item.material_id,
      material: item.material,
      lote_id: item.lote_id,
      lote: item.lote,
      qr_uuid: item.qr_code?.uuid || null,
      qr_code: item.qr_code?.qr_code || null,
      qr_code_status: item.qr_code?.status || null,
      has_scannable_qr: Boolean(
        item.qr_code?.is_active
        && item.qr_code.status !== 'CONSUMED'
        && String(item.qr_code.qr_code || '').toUpperCase().includes('-SN')
      ),
      amount_kg: Number(item.amount || 0),
      wip_created_at: item.created_at,
      entered_wip_at: wipQrContext.get(Number(item.qr_code?.id))?.receipt?.at || item.created_at,
      entered_wip_by: wipQrContext.get(Number(item.qr_code?.id))?.receipt?.by || null,
      ingress_date_source: wipQrContext.get(Number(item.qr_code?.id))?.receipt ? 'TRACEABILITY_MOVEMENT' : 'WIP_RECORD',
      consumption_order: wipQrContext.get(Number(item.qr_code?.id))?.order || null,
      source: {
        lot_folio: item.lote?.folio || null,
        lot_received_at: item.lote?.date_received || null,
        warehouse_location: item.lote?.location ? {
          id: item.lote.location.id,
          code: item.lote.location.code,
          name: item.lote.location.name,
        } : null,
        parent_qr_code: wipQrContext.get(Number(item.qr_code?.id))?.sourceQrCode || null,
      },
      ...(includeFinancials ? {
        unit_cost: item.lote?.unit_cost == null ? null : Number(item.lote.unit_cost),
        value: item.lote?.unit_cost == null ? null : Number((Number(item.amount) * Number(item.lote.unit_cost)).toFixed(4)),
      } : {}),
      updated_at: item.updated_at,
    }));
    const preparations = await ProcessPreparation.findAll({
      where: { to_area_id: area.id },
      attributes: [
        'id', 'folio', 'formula_id', 'prepared_at', 'to_area_id', 'total_quantity',
        'status', 'remaining_quantity_kg',
        ...(includeFinancials ? ['transformed_cost_per_kg'] : []),
      ],
      include: [{ model: ProcessFormula, as: 'formula', attributes: ['id', 'name'] }],
      order: [['prepared_at', 'DESC']],
    });
    const mixtures = [];
    for (const prep of preparations) {
      if (prep.status === 'SOLICITADA') continue;
      const remainingKg = Number(prep.remaining_quantity_kg ?? prep.total_quantity ?? 0);
      if (remainingKg <= 0) continue;
      // Formula is the current extrusion catalog. Prefer it over the legacy
      // ProcessFormula association, whose integer IDs can overlap.
      const formula = await Formula.findByPk(prep.formula_id, { attributes: ['id', 'name', 'code'] }) || prep.formula;
      const containers = await TraceableItem.findAll({
        where: { item_type: 'PREPARED_MIX', reference_folio: prep.folio },
        include: [{ model: QrCode, as: 'qr_code', attributes: ['qr_code', 'status', 'is_active'] }],
        order: [['id', 'ASC']],
      });
      const queueRows = await ExtruderQueue.findAll({
        where: { process_preparation_id: prep.id },
        attributes: ['status'],
      });
      const queueStatuses = [...new Set(queueRows.map((queue) => queue.status))];
      const mixtureStatus = queueStatuses.includes('ACTIVA')
        ? 'ACTIVA'
        : queueStatuses.includes('PAUSADA')
          ? 'PAUSADA'
          : queueStatuses.includes('EN_ESPERA')
            ? 'EN_ESPERA'
            : queueStatuses.includes('CANCELADA') && remainingKg > 0.001
              ? 'DISPONIBLE_WIP'
            : queueStatuses.length > 0 && queueStatuses.every((status) => ['COMPLETADA', 'CANCELADA'].includes(status))
              ? queueStatuses.every((status) => status === 'CANCELADA') ? 'CANCELADA' : 'COMPLETADA'
              : prep.status;
      mixtures.push({
        id: prep.id,
        folio: prep.folio,
        formula: formula?.name || null,
        status: mixtureStatus,
        preparation_status: prep.status,
        queue_statuses: queueStatuses,
        quantity_kg: Number(prep.total_quantity || 0),
        remaining_kg: remainingKg,
        qr_codes: containers
          .filter((container) => Number(container.quantity_current || 0) > 0.0005)
          .map((container) => ({
          qr_code: container.qr_code?.qr_code || null,
          remaining_kg: Number(container.quantity_current || 0),
          status: container.status,
          })),
        ...(includeFinancials ? {
          transformed_cost_per_kg: prep.transformed_cost_per_kg == null ? null : Number(prep.transformed_cost_per_kg),
          remaining_value: prep.transformed_cost_per_kg == null ? null : Number((remainingKg * Number(prep.transformed_cost_per_kg)).toFixed(4)),
        } : {}),
        prepared_at: prep.prepared_at,
      });
    }
    return {
      area_id: area.id,
      total_kg: Number(data.reduce((sum, item) => sum + item.amount_kg, 0).toFixed(3)),
      items: data,
      mixtures,
      mixtures_total_kg: Number(mixtures.reduce((sum, item) => sum + item.remaining_kg, 0).toFixed(3)),
      ...(includeFinancials ? {
        mixtures_total_value: Number(mixtures.reduce((sum, item) => sum + Number(item.remaining_value || 0), 0).toFixed(4)),
      } : {}),
    };
  }

  async scrapWipMixture({ preparationId, userId, shift_session_id }) {
    const { ProcessPreparation, ExtruderQueue, TraceableItem, ExtrusionScrapLog } = require('../../database/models');
    const prepId = Number(preparationId);
    if (!Number.isInteger(prepId) || prepId <= 0) {
      throw Object.assign(new Error('La preparación de mezcla no es válida.'), { statusCode: 400 });
    }

    return sequelize.transaction(async (transaction) => {
      const preparation = await ProcessPreparation.findByPk(prepId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!preparation) throw Object.assign(new Error('No se encontró la preparación de mezcla.'), { statusCode: 404 });
      if (!shift_session_id) throw Object.assign(new Error('Se requiere un turno operativo abierto para registrar este scrap.'), { statusCode: 409 });

      const queueRows = await ExtruderQueue.findAll({
        where: { process_preparation_id: preparation.id },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const activeQueueStatuses = new Set(['ACTIVA', 'EN_ESPERA', 'PAUSADA']);
      if (!queueRows.some((queue) => queue.status === 'CANCELADA') || queueRows.some((queue) => activeQueueStatuses.has(queue.status))) {
        throw Object.assign(new Error('Solo se pueden enviar a scrap mezclas liberadas y disponibles en WIP.'), { statusCode: 409 });
      }

      const containers = await TraceableItem.findAll({
        where: { item_type: 'PREPARED_MIX', reference_folio: preparation.folio },
        include: [{ model: QrCode, as: 'qr_code', attributes: ['id', 'qr_code'] }],
        order: [['id', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const positiveContainers = containers.filter((container) => Number(container.quantity_current || 0) > 0.001);
      const totalKg = Number(positiveContainers.reduce((sum, container) => sum + Number(container.quantity_current || 0), 0).toFixed(3));
      const preparationBalance = Number(preparation.remaining_quantity_kg ?? totalKg);
      if (totalKg <= 0.001 || Math.abs(totalKg - preparationBalance) > 0.01) {
        throw Object.assign(new Error('El saldo de la preparación no coincide con sus contenedores. Actualiza el WIP y vuelve a intentarlo.'), { statusCode: 409 });
      }

      const queuesByQr = new Map(queueRows.map((queue) => [String(queue.consumption_order_qr_id), queue]));
      const containersWithQueue = positiveContainers.map((container) => {
        const qr = container.qr_code?.qr_code;
        const queue = qr ? queuesByQr.get(String(qr)) : null;
        if (!queue || queue.status !== 'CANCELADA' || !queue.extruder_id) {
          throw Object.assign(new Error('Uno o más contenedores todavía no están liberados del todo. Actualiza el WIP y vuelve a intentarlo.'), { statusCode: 409 });
        }
        return { container, queue, kg: Number(container.quantity_current) };
      });

      const costPerKg = Number(preparation.transformed_cost_per_kg);
      const costIsKnown = Number.isFinite(costPerKg) && costPerKg > 0;
      const logs = [];
      for (const { container, queue, kg } of containersWithQueue) {
        const log = await ExtrusionScrapLog.create({
          extruder_id: queue.extruder_id,
          shift_session_id: Number(shift_session_id),
          from_mixture_qr_id: container.qr_code.qr_code,
          to_mixture_qr_id: null,
          source_qr_code_id: container.qr_code.id,
          scrap_weight_kg: kg,
          estimated_weight_kg: kg,
          actual_weight_kg: null,
          reason: 'DESCARTE_RESTANTE_MEZCLA_WIP',
          category: 'SCRAP_ESPECIAL',
          shift_code: null,
          mixture_consumption_applied: true,
          actual_weight_method: 'SALDO_CONTENEDOR_ESTIMADO',
          valuation_unit_cost: costIsKnown ? costPerKg : null,
          valuation_total_cost: costIsKnown ? Number((kg * costPerKg).toFixed(4)) : null,
          valuation_status: costIsKnown ? 'PENDIENTE_PESAJE' : 'PENDIENTE_COSTO',
          notes: `Saldo de mezcla descartado desde WIP por decisión del usuario. Peso estimado: ${kg.toFixed(3)} kg; pendiente de conciliación.`,
          logged_by: userId || null,
        }, { transaction });
        logs.push(log);

        container.quantity_current = 0;
        container.status = 'CONSUMIDO';
        container.updated_by = userId || null;
        await container.save({ transaction });

        queue.notes = [queue.notes, `Saldo de ${kg.toFixed(3)} kg enviado a scrap desde WIP (registro ${log.id}).`].filter(Boolean).join(' | ');
        await queue.save({ transaction });
      }

      preparation.remaining_quantity_kg = 0;
      await preparation.save({ transaction });
      return { preparation_id: preparation.id, folio: preparation.folio, discarded_kg: totalKg, scrap_logs: logs };
    });
  }

  async getWipQrLabelsForPdf(uuids = []) {
    const { Area, WipInventory, Material, QrCode } = require('../../database/models');
    const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, attributes: ['id'] });
    if (!extrusionArea) throw Object.assign(new Error('No existe un área activa con código EXTRUSION para descargar sus QR WIP.'), { statusCode: 409 });
    if (!Array.isArray(uuids)) {
      throw Object.assign(new Error('La selección de QR debe enviarse como una lista.'), { statusCode: 400 });
    }
    const cleanUuids = [...new Set((uuids || []).map((value) => String(value || '').trim()).filter(Boolean))];
    if (!cleanUuids.length || cleanUuids.length > 100) {
      throw Object.assign(new Error('Selecciona entre 1 y 100 QR para generar el PDF.'), { statusCode: 400 });
    }
    const { Op } = sequelize.Sequelize;
    const rows = await WipInventory.findAll({
      where: { area_id: Number(extrusionArea.id), amount: { [Op.gt]: 0 } },
      include: [
        { model: Material, as: 'material', attributes: ['id', 'name', 'internal_code'], required: true },
        {
          model: QrCode,
          as: 'qr_code',
          attributes: ['uuid', 'qr_code', 'purpose', 'status', 'is_active'],
          where: {
            uuid: { [Op.in]: cleanUuids },
            purpose: 'WIP_PROCESS_INPUT',
            status: { [Op.notIn]: ['CONSUMED', 'CANCELADO'] },
            is_active: true,
          },
          required: true,
        },
      ],
      order: [['id', 'ASC']],
    });
    if (rows.length !== cleanUuids.length) {
      throw Object.assign(new Error('Uno o más QR seleccionados ya no están activos en el WIP de Extrusión.'), { statusCode: 409 });
    }
    return rows.map((row) => ({
      qr_uuid: row.qr_code.uuid,
      qr_code: row.qr_code.qr_code,
      material_name: row.material.name,
      material_code: row.material.internal_code,
      quantity_kg: Number(row.amount),
    }));
  }

  /**
   * Calcula el Balance de Masa exacto de una mezcla en Extrusión.
   * Entrada (kg) = Producto Útil (kg) + Merma/Scrap (kg) + Diferencia no cuantificada.
   * Golden Rule #2 y #6: El frontend NUNCA calcula indicadores ni balances; el backend entrega el DTO.
   */
  async getMassBalance(mixture_qr_id) {
    const { Op } = require('sequelize');
    const { ExtrusionScrapLog, ProcessPreparation, ExtruderQueue, ExtrusionProductionEntry, Formula, QrCode, TraceableItem } = require('../../database/models');
    const baseQueue = await ExtruderQueue.findOne({
      where: { consumption_order_qr_id: mixture_qr_id },
      attributes: ['id', 'consumption_order_qr_id', 'process_preparation_id', 'formula_id'],
      include: [{
        model: Formula,
        as: 'formula',
        attributes: ['id', 'name', 'batch_size_kg', 'expected_yield_pieces', 'expected_yield_kg'],
      }],
    });
    const prep = baseQueue?.process_preparation_id
      ? await ProcessPreparation.findByPk(baseQueue.process_preparation_id, { attributes: [
        'id', 'folio', 'total_quantity', 'remaining_quantity_kg', 'formula_snapshot',
        'transformed_cost_per_kg', 'transformed_value_snapshot', 'cost_valuation_status',
      ] })
      : await ProcessPreparation.findOne({
        where: { folio: mixture_qr_id },
        attributes: [
          'id', 'folio', 'total_quantity', 'remaining_quantity_kg', 'formula_snapshot',
          'transformed_cost_per_kg', 'transformed_value_snapshot', 'cost_valuation_status',
        ],
      });
    const qrRecord = await QrCode.findOne({ where: { qr_code: mixture_qr_id }, attributes: ['id'] });
    const container = qrRecord ? await TraceableItem.findOne({
      where: { qr_code_id: qrRecord.id, item_type: 'PREPARED_MIX' },
      attributes: ['id', 'qr_code_id', 'item_type', 'quantity_initial', 'quantity_current'],
    }) : null;
    const containerScoped = Boolean(container && baseQueue);
    const relatedQueues = prep
      ? await ExtruderQueue.findAll({
        where: { process_preparation_id: prep.id },
        attributes: ['consumption_order_qr_id'],
      })
      : (baseQueue ? [baseQueue] : []);
    const relatedQrs = containerScoped ? [mixture_qr_id] : relatedQueues.map((queue) => queue.consumption_order_qr_id);
    if (!relatedQrs.includes(mixture_qr_id)) relatedQrs.push(mixture_qr_id);

    const initialBatchKg = Number(container?.quantity_initial || prep?.total_quantity || baseQueue?.formula?.batch_size_kg || 500);
    const formulaName = prep?.formula_snapshot?.name || baseQueue?.formula?.name || 'Fórmula Extrusión Estándar';
    const productionEntries = await ExtrusionProductionEntry.findAll({
      where: {
        voided_at: null,
        ...(containerScoped ? { queue_id: baseQueue.id } : prep ? { process_preparation_id: prep.id } : { mixture_qr: mixture_qr_id }),
      },
      attributes: [
        'id', 'queue_id', 'process_preparation_id', 'mixture_qr', 'pieces', 'net_weight_kg',
        'production_value', 'pti_color_snapshot', 'rack_id', 'recorded_at', 'voided_at',
      ],
      order: [['recorded_at', 'ASC']],
    });
    const outputKg = productionEntries.reduce((sum, entry) => sum + Number(entry.net_weight_kg || 0), 0);
    const outputPieces = productionEntries.reduce((sum, entry) => sum + Number(entry.pieces || 0), 0);
    const scrapLogs = await ExtrusionScrapLog.findAll({
      where: {
        [Op.or]: [
          { from_mixture_qr_id: { [Op.in]: relatedQrs } },
          { to_mixture_qr_id: { [Op.in]: relatedQrs } },
        ],
      },
      attributes: [
        'id', 'from_mixture_qr_id', 'to_mixture_qr_id', 'category', 'estimated_weight_kg',
        'actual_weight_kg', 'scrap_weight_kg', 'valuation_total_cost', 'color', 'reason',
        'actual_weight_method', 'created_at',
      ],
      order: [['created_at', 'DESC']],
    });
    const mixtureScrapLogs = scrapLogs.filter((log) => log.category !== 'MATERIAL_PURGA');
    const purgeMaterialLogs = scrapLogs.filter((log) => log.category === 'MATERIAL_PURGA');
    const estimatedScrapKg = mixtureScrapLogs.reduce((sum, log) => sum + Number(log.estimated_weight_kg ?? log.actual_weight_kg ?? log.scrap_weight_kg ?? 0), 0);
    const actualScrapKg = mixtureScrapLogs.reduce((sum, log) => sum + Number(log.actual_weight_kg ?? (log.estimated_weight_kg == null ? log.scrap_weight_kg : 0) ?? 0), 0);
    const hasPendingWeights = scrapLogs.some((log) => log.actual_weight_kg == null && log.estimated_weight_kg != null);
    const balanceScrapKg = hasPendingWeights ? estimatedScrapKg : actualScrapKg;
    const remainingKg = containerScoped
      ? Number(container.quantity_current)
      : prep?.remaining_quantity_kg == null
      ? Math.max(0, initialBatchKg - outputKg - balanceScrapKg)
      : Number(prep.remaining_quantity_kg);
    const varianceKg = Number((initialBatchKg - outputKg - balanceScrapKg - remainingKg).toFixed(3));
    const scrapPercentage = initialBatchKg > 0 ? Number(((balanceScrapKg / initialBatchKg) * 100).toFixed(2)) : 0;
    const transformedCostPerKg = prep?.transformed_cost_per_kg == null ? null : Number(prep.transformed_cost_per_kg);
    const scrapCost = mixtureScrapLogs.reduce((sum, log) => sum + Number(log.valuation_total_cost || 0), 0);
    const purgeMaterialScrapKg = purgeMaterialLogs.reduce((sum, log) => sum + Number(log.actual_weight_kg ?? log.estimated_weight_kg ?? log.scrap_weight_kg ?? 0), 0);
    const purgeMaterialScrapCost = purgeMaterialLogs.reduce((sum, log) => sum + Number(log.valuation_total_cost || 0), 0);
    const outputCost = transformedCostPerKg == null ? null : Number((outputKg * transformedCostPerKg).toFixed(4));
    const ptiOutputCost = productionEntries.some((entry) => entry.production_value != null)
      ? Number(productionEntries.reduce((sum, entry) => sum + Number(entry.production_value || 0), 0).toFixed(4))
      : null;
    const formulaBatchKg = Number(baseQueue?.formula?.batch_size_kg || initialBatchKg || 500);
    const batchScale = formulaBatchKg > 0 ? initialBatchKg / formulaBatchKg : 1;
    const expectedUsefulKg = Math.max(0, initialBatchKg - estimatedScrapKg);
    const expectedYieldPieces = baseQueue?.formula?.expected_yield_pieces == null
      ? null
      : Math.round(Number(baseQueue.formula.expected_yield_pieces) * batchScale);
    const expectedYieldKg = baseQueue?.formula?.expected_yield_kg == null
      ? expectedUsefulKg
      : Number((Number(baseQueue.formula.expected_yield_kg) * batchScale).toFixed(3));

    let status = 'DENTRO_DE_BALANCE';
    if (Math.abs(varianceKg) > Math.max(1, initialBatchKg * 0.01)) status = 'REVISAR_DIFERENCIA';
    if (hasPendingWeights) status = 'PENDIENTE_PESAJE';
    if (prep?.cost_valuation_status !== 'VALUADO' && prep) status = `${status}_COSTO_PENDIENTE`;
    return {
      mixture_qr: mixture_qr_id,
      related_mixture_qrs: relatedQrs,
      preparation_id: prep?.id || null,
      folio: prep?.folio || null,
      formula_name: formulaName,
      output_color: prep?.formula_snapshot?.output_color || null,
      color_masterbatch_materials: prep?.formula_snapshot?.color_masterbatch_materials || [],
      batch_size_kg: initialBatchKg,
      mixture_cost_per_kg: transformedCostPerKg,
      transformed_mixture_value: prep?.transformed_value_snapshot == null ? null : Number(prep.transformed_value_snapshot),
      good_output_kg: Number(outputKg.toFixed(3)),
      good_output_pieces: outputPieces,
      estimated_useful_kg: Number(expectedUsefulKg.toFixed(3)),
      estimated_yield_percentage: initialBatchKg > 0 ? Number(((expectedUsefulKg / initialBatchKg) * 100).toFixed(2)) : 0,
      expected_output_kg: expectedYieldKg,
      expected_output_pieces: expectedYieldPieces,
      output_piece_variance: expectedYieldPieces == null ? null : outputPieces - expectedYieldPieces,
      estimated_scrap_kg: Number(estimatedScrapKg.toFixed(3)),
      actual_scrap_kg: Number(actualScrapKg.toFixed(3)),
      total_scrap_kg: Number(balanceScrapKg.toFixed(3)),
      scrap_cost: Number(scrapCost.toFixed(4)),
      purge_material_scrap_kg: Number(purgeMaterialScrapKg.toFixed(3)),
      purge_material_scrap_cost: Number(purgeMaterialScrapCost.toFixed(4)),
      total_scrap_cost: Number((scrapCost + purgeMaterialScrapCost).toFixed(4)),
      good_output_cost: outputCost,
      pti_output_cost: ptiOutputCost,
      remaining_mixture_kg: Number(remainingKg.toFixed(3)),
      unexplained_variance_kg: varianceKg,
      scrap_percentage: scrapPercentage,
      scrap_status: status,
      scrap_by_category_and_color: scrapLogs.reduce((groups, log) => {
        const key = `${log.category || 'OPERATIVA'}|${log.color || 'SIN_COLOR'}`;
        groups[key] = Number(((groups[key] || 0) + Number(log.actual_weight_kg ?? log.estimated_weight_kg ?? log.scrap_weight_kg ?? 0)).toFixed(3));
        return groups;
      }, {}),
      scrap_records_count: scrapLogs.length,
      scrap_details: scrapLogs,
      production_entries: productionEntries,
      scrap_logs: scrapLogs,
    };
  }

  async getExtrusionDashboardMetrics() {
    const { ExtrusionProductionEntry, ExtrusionShiftClosure, ExtrusionScrapLog } = require('../../database/models');
    const now = new Date();
    const dateFormatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const getLocalDate = (value) => {
      const parts = dateFormatter.formatToParts(new Date(value)).reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
      return `${parts.year}-${parts.month}-${parts.day}`;
    };
    const today = getLocalDate(now);
    const firstDate = new Date(`${today}T00:00:00.000Z`);
    firstDate.setUTCDate(firstDate.getUTCDate() - 6);
    const fromDate = firstDate.toISOString().slice(0, 10);
    const startsAt = new Date(`${fromDate}T00:00:00-06:00`);
    const dates = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(firstDate);
      date.setUTCDate(date.getUTCDate() + index);
      return date.toISOString().slice(0, 10);
    });
    const daily = new Map(dates.map((date) => [date, {
      date,
      pti_output_kg: 0,
      pti_weighed_kg: 0,
      pti_estimated_kg: 0,
      pti_entries: 0,
      estimated_scrap_kg: 0,
      actual_scrap_kg: 0,
      closed_shifts: 0,
    }]));
    const [entries, closures, pendingScrapWeights] = await Promise.all([
      ExtrusionProductionEntry.findAll({
        where: { recorded_at: { [Op.gte]: startsAt, [Op.lte]: now }, voided_at: null },
        attributes: ['recorded_at', 'net_weight_kg', 'weight_source'],
        order: [['recorded_at', 'ASC']],
      }),
      ExtrusionShiftClosure.findAll({
        where: { shift_date: { [Op.between]: [fromDate, today] } },
        attributes: ['shift_date', 'estimated_scrap_kg', 'actual_scrap_kg', 'status'],
        order: [['shift_date', 'ASC']],
      }),
      ExtrusionScrapLog.count({
        where: { created_at: { [Op.gte]: startsAt, [Op.lte]: now }, actual_weight_kg: null },
      }),
    ]);

    for (const entry of entries) {
      const date = getLocalDate(entry.recorded_at);
      const day = daily.get(date);
      if (!day) continue;
      const netWeight = Number(entry.net_weight_kg || 0);
      day.pti_output_kg += netWeight;
      if (String(entry.weight_source).toUpperCase() === 'BASCULA') day.pti_weighed_kg += netWeight;
      else day.pti_estimated_kg += netWeight;
      day.pti_entries += 1;
    }
    for (const closure of closures) {
      const day = daily.get(String(closure.shift_date));
      if (!day) continue;
      day.estimated_scrap_kg += Number(closure.estimated_scrap_kg || 0);
      day.actual_scrap_kg += Number(closure.actual_scrap_kg || 0);
      if (String(closure.status).toUpperCase() === 'CERRADO') day.closed_shifts += 1;
    }

    return {
      refreshed_at: now.toISOString(),
      period: { from_date: fromDate, to_date: today, days: 7 },
      pending_scrap_weights: Number(pendingScrapWeights || 0),
      daily: [...daily.values()].map((day) => ({
        ...day,
        pti_output_kg: Number(day.pti_output_kg.toFixed(3)),
        pti_weighed_kg: Number(day.pti_weighed_kg.toFixed(3)),
        pti_estimated_kg: Number(day.pti_estimated_kg.toFixed(3)),
        estimated_scrap_kg: Number(day.estimated_scrap_kg.toFixed(3)),
        actual_scrap_kg: Number(day.actual_scrap_kg.toFixed(3)),
      })),
    };
  }

  /**
   * Obtiene el historial de registros de merma/scrap en Extrusión.
   */
  async getScrapLogs(query = {}, options = {}) {
    const { ExtrusionScrapLog, ExtrusionTransition, ExtruderQueue, Formula, PtiProduct, User, QrCode, TraceableItem, ExtrusionProductionEntry } = require('../../database/models');
    const { Op } = require('sequelize');
    const transactionOption = options.transaction ? { transaction: options.transaction } : {};
    const where = {};
    if (query.extruder_id) where.extruder_id = Number(query.extruder_id);
    if (query.mixture_qr) where[Op.or] = [{ from_mixture_qr_id: query.mixture_qr }, { to_mixture_qr_id: query.mixture_qr }];
    if (query.shift_code) where.shift_code = query.shift_code;
    if (query.pending_weighing === 'true') where.actual_weight_kg = null;
    if (query.shift_date) {
      if (query.shift_code) {
        const schedule = await this.getExtrusionShiftSchedule({ includeNextCode: false });
        const { start, end } = getExtrusionShiftWindow(query.shift_date, query.shift_code, schedule);
        where.created_at = { [Op.gte]: start, [Op.lt]: end };
      } else {
        const start = new Date(`${query.shift_date}T00:00:00-06:00`);
        if (!Number.isNaN(start.getTime())) where.created_at = { [Op.gte]: start, [Op.lt]: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
      }
    }

    const logs = await ExtrusionScrapLog.findAll({
      where,
      attributes: [
        'id', 'extruder_id', 'from_mixture_qr_id', 'to_mixture_qr_id', 'scrap_weight_kg',
        'transition_id', 'category', 'color', 'estimated_weight_kg', 'actual_weight_kg',
        'source_lote_id', 'from_mix_share', 'to_mix_share', 'shift_code',
        'mixture_consumption_applied', 'actual_weight_method', 'shift_closure_id',
        'weighed_by', 'weighed_at', 'reason', 'notes', 'logged_by', 'created_at', 'updated_at',
      ],
      include: [
        { model: User, as: 'operator', attributes: ['id', 'username', 'first_name', 'last_name'] },
        {
          model: ExtrusionTransition,
          as: 'transition',
          attributes: ['id', 'from_queue_id', 'to_queue_id', 'from_mixture_qr', 'to_mixture_qr', 'shift_code', 'started_at', 'closed_at', 'status', 'notes'],
          required: false,
          include: [
            {
              model: ExtruderQueue,
              as: 'fromQueue',
              attributes: ['id', 'formula_id', 'consumption_order_qr_id'],
              required: false,
              include: [{ model: Formula, as: 'formula', attributes: ['id', 'code', 'name'], include: [{ model: PtiProduct, as: 'ptiProducts', attributes: ['id', 'code', 'name', 'color'] }] }],
            },
            {
              model: ExtruderQueue,
              as: 'toQueue',
              attributes: ['id', 'formula_id', 'consumption_order_qr_id'],
              required: false,
              include: [{ model: Formula, as: 'formula', attributes: ['id', 'code', 'name'], include: [{ model: PtiProduct, as: 'ptiProducts', attributes: ['id', 'code', 'name', 'color'] }] }],
            },
          ],
        },
      ],
      order: [['created_at', 'DESC']],
      limit: Math.min(Number(query.limit) || 50, 200),
      ...transactionOption,
    });

    // Calcula balance por QR de mezcla y conserva cada mezcla por separado.
    // Las fechas de primera/última entrada delimitan el PTI útil que participó.
    const plainLogs = logs.map((log) => log.get({ plain: true }));
    const transitionQueueIds = plainLogs.flatMap((log) => [log.transition?.from_queue_id, log.transition?.to_queue_id]).filter(Boolean);
    const queueSnapshots = await fetchQueueOutputSnapshots(sequelize, transitionQueueIds, options.transaction || null);
    for (const log of plainLogs) {
      for (const queue of [log.transition?.fromQueue, log.transition?.toQueue]) {
        const snapshot = queue && queueSnapshots.get(Number(queue.id));
        if (snapshot) Object.assign(queue, snapshot);
      }
    }
    const mixtureQrs = [...new Set(plainLogs.flatMap((log) => [log.from_mixture_qr_id, log.to_mixture_qr_id]).filter(Boolean))];
    if (!mixtureQrs.length) return plainLogs;

    const qrRows = await QrCode.findAll({ where: { qr_code: { [Op.in]: mixtureQrs } }, attributes: ['id', 'qr_code'], ...transactionOption });
    const qrByCode = new Map(qrRows.map((qr) => [qr.qr_code, Number(qr.id)]));
    const qrIds = [...qrByCode.values()];
    const [traceables, entries] = await Promise.all([
      qrIds.length ? TraceableItem.findAll({
        where: { qr_code_id: { [Op.in]: qrIds }, item_type: 'PREPARED_MIX' },
        attributes: ['qr_code_id', 'quantity_initial', 'quantity_current'],
        ...transactionOption,
      }) : [],
      ExtrusionProductionEntry.findAll({
        where: { mixture_qr: { [Op.in]: mixtureQrs }, voided_at: null },
        attributes: ['id', 'mixture_qr', 'pieces', 'net_weight_kg', 'standard_unit_weight_kg', 'weight_source', 'recorded_at'],
        order: [['recorded_at', 'ASC'], ['id', 'ASC']],
        ...transactionOption,
      }),
    ]);
    const traceableByQrId = new Map(traceables.map((item) => [Number(item.qr_code_id), item]));
    const entriesByQr = new Map();
    for (const entry of entries) {
      const list = entriesByQr.get(entry.mixture_qr) || [];
      list.push(entry);
      entriesByQr.set(entry.mixture_qr, list);
    }
    const calculateMixBalance = (qr) => {
      if (!qr) return null;
      const tracked = traceableByQrId.get(qrByCode.get(qr));
      const mixEntries = entriesByQr.get(qr) || [];
      if (!tracked && !mixEntries.length) return { qr, consumed_kg: null, useful_pti_kg: 0, scrap_balance_kg: null, first_pti_at: null, last_pti_at: null, pti_entry_count: 0 };
      const initial = tracked?.quantity_initial == null ? null : Number(tracked.quantity_initial);
      const remaining = tracked?.quantity_current == null ? null : Number(tracked.quantity_current);
      const consumed = initial == null || remaining == null ? null : Math.max(0, Number((initial - remaining).toFixed(3)));
      const ptiEstimate = calculatePtiOutputEstimate(mixEntries, consumed);
      const usefulPti = ptiEstimate.useful_pti_kg;
      const massBalanceVariance = consumed == null ? null : Number((consumed - usefulPti).toFixed(3));
      return {
        qr,
        initial_kg: initial,
        remaining_kg: remaining,
        consumed_kg: consumed,
        useful_pti_kg: usefulPti,
        observed_pieces: ptiEstimate.observed_pieces,
        average_standard_unit_weight_kg: ptiEstimate.average_standard_unit_weight_kg,
        estimated_pieces_from_consumed_kg: ptiEstimate.estimated_pieces_from_consumed_kg,
        pti_weight_basis: mixEntries.some((entry) => entry.standard_unit_weight_kg != null)
          ? 'PIEZAS_X_PESO_ESTANDAR_GUARDADO; NET_WEIGHT_PARA_REGISTROS_SIN_PESO_ESTANDAR'
          : 'PESO_NETO_REGISTRADO; SIN_PESO_ESTANDAR',
        scrap_balance_kg: massBalanceVariance == null ? null : Math.max(0, massBalanceVariance),
        mass_balance_variance_kg: massBalanceVariance,
        first_pti_at: mixEntries[0]?.recorded_at || null,
        last_pti_at: mixEntries.at(-1)?.recorded_at || null,
        pti_entry_count: mixEntries.length,
        weight_sources: [...new Set(mixEntries.map((entry) => entry.weight_source).filter(Boolean))],
      };
    };

    return plainLogs.map((log) => ({
      ...log,
      calculation: {
        rule: 'MEZCLA_CONSUMIDA_MENOS_PTI_UTIL',
        from_mix: calculateMixBalance(log.from_mixture_qr_id),
        to_mix: calculateMixBalance(log.to_mixture_qr_id),
      },
    }));
  }

  /**
   * Obtiene una fórmula de extrusión por ID con sus costos calculados y PTIs asociados.
   */
  async getFormulaDetailsById(id) {
    const { Formula, FormulaIngredient, Material, PtiProduct, Tag } = require('../../database/models');
    const formula = await Formula.findByPk(id, {
      include: [
        {
          model: FormulaIngredient,
          as: 'ingredients',
          include: [{ model: Material, as: 'material' }, { model: Tag, as: 'equivalenceTag' }]
        },
        {
          model: PtiProduct,
          as: 'ptiProducts'
        }
      ]
    });
    if (!formula) {
      const error = new Error(`Fórmula de extrusión con ID ${id} no encontrada.`);
      error.statusCode = 404;
      throw error;
    }
    return await this.calculateFormulaCosts(formula);
  }

  async createFormula(payload) {
    const { Formula, Extruder, sequelize } = require('../../database/models');
    const code = String(payload.code || '').trim().toUpperCase();
    const name = String(payload.name || '').trim();
    const assignmentMode = String(payload.extruder_assignment_mode || 'DYNAMIC').trim().toUpperCase();
    const description = payload.description ? String(payload.description).trim() : '';
    const batchSize = Number(payload.batch_size_kg ?? 500);
    const yieldPieces = Number(payload.expected_yield_pieces ?? 5000);
    const yieldKg = Number(payload.expected_yield_kg ?? 490);
    const costIndex = Number(payload.cost_index ?? 1.15);

    if (!/^F-EXT-CUSTOM-[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(code)) {
      throw Object.assign(new Error('El código debe iniciar con F-EXT-CUSTOM- y contener solo letras, números y guiones.'), { statusCode: 400 });
    }
    if (!name) throw Object.assign(new Error('El nombre de la fórmula es obligatorio.'), { statusCode: 400 });
    validateFormulaColorDescription(name, description);
    if (!['DYNAMIC', 'FIXED'].includes(assignmentMode)) {
      throw Object.assign(new Error('Selecciona una asignación dinámica o fija.'), { statusCode: 400 });
    }
    if (!Number.isFinite(batchSize) || batchSize <= 0 || !Number.isFinite(yieldPieces) || yieldPieces <= 0
      || !Number.isFinite(yieldKg) || yieldKg < 0 || !Number.isFinite(costIndex) || costIndex < 0) {
      throw Object.assign(new Error('Revisa el tamaño de lote, rendimiento e índice de multiplicación.'), { statusCode: 400 });
    }

    const t = await sequelize.transaction();
    try {
      if (await Formula.findOne({ where: { code }, transaction: t })) {
        throw Object.assign(new Error(`Ya existe una fórmula con el código ${code}.`), { statusCode: 409 });
      }

      let allowedExtruders = [];
      if (assignmentMode === 'FIXED') {
        const requestedIds = [...new Set((Array.isArray(payload.allowed_extruders) ? payload.allowed_extruders : []).map(Number))];
        if (!requestedIds.length || requestedIds.some((id) => !Number.isInteger(id) || id <= 0)) {
          throw Object.assign(new Error('Selecciona al menos una extrusora para una fórmula fija.'), { statusCode: 400 });
        }
        const machines = await Extruder.findAll({
          where: { id: requestedIds, is_active: true, status: 'ACTIVE' },
          attributes: ['id', 'code', 'machine_number'],
          transaction: t,
        });
        if (machines.length !== requestedIds.length || machines.some((machine) => Number(machine.machine_number) === 1 || machine.code === 'EXT-LIQ')) {
          throw Object.assign(new Error('Una o más extrusoras seleccionadas no están disponibles para asignación fija.'), { statusCode: 409 });
        }
        allowedExtruders = requestedIds;
      }

      const formula = await Formula.create({
        code,
        name,
        description: description || null,
        batch_size_kg: batchSize,
        cost_index: costIndex,
        expected_yield_pieces: yieldPieces,
        expected_yield_kg: yieldKg,
        allowed_extruders: allowedExtruders,
        restricted_extruders: [],
        extruder_assignment_mode: assignmentMode,
        is_active: false,
      }, { transaction: t });

      await t.commit();
      return await this.getFormulaDetailsById(formula.id);
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }

  /**
   * Edita una fórmula de extrusión existente (nombre, descripción, cost_index, ingredientes, etc.)
   * Permite ajustar materiales, cantidades, composición y el índice de multiplicación para dar el valor transformado a la mezcla.
   */
  async updateFormula(id, payload) {
    const { Formula, FormulaIngredient, Material, Tag, Extruder, ExtruderQueue, sequelize } = require('../../database/models');
    const formula = await Formula.findByPk(id);
    if (!formula) {
      const error = new Error(`Fórmula con ID ${id} no encontrada.`);
      error.statusCode = 404;
      throw error;
    }

    const t = await sequelize.transaction();
    try {
      if (payload.name !== undefined) {
        if (!payload.name || !String(payload.name).trim()) {
          const error = new Error('El nombre de la fórmula no puede estar vacío.');
          error.statusCode = 400;
          throw error;
        }
        formula.name = String(payload.name).trim();
      }

      if (payload.description !== undefined) {
        formula.description = payload.description == null ? null : String(payload.description).trim();
      }

      validateFormulaColorDescription(formula.name, formula.description);

      if (payload.cost_index !== undefined) {
        const idx = Number(payload.cost_index);
        if (isNaN(idx) || idx < 0) {
          const error = new Error('El índice de multiplicación (cost_index) debe ser un número mayor o igual a 0.');
          error.statusCode = 400;
          throw error;
        }
        formula.cost_index = idx;
      }

      if (payload.batch_size_kg !== undefined) {
        const bs = Number(payload.batch_size_kg);
        if (isNaN(bs) || bs <= 0) {
          const error = new Error('El tamaño de lote (batch_size_kg) debe ser mayor a 0.');
          error.statusCode = 400;
          throw error;
        }
        formula.batch_size_kg = bs;
      }

      if (payload.expected_yield_pieces !== undefined) {
        const pieces = Number(payload.expected_yield_pieces);
        if (isNaN(pieces) || pieces < 0) {
          const error = new Error('El rendimiento esperado en piezas debe ser mayor o igual a 0.');
          error.statusCode = 400;
          throw error;
        }
        formula.expected_yield_pieces = pieces;
      }

      if (payload.expected_yield_kg !== undefined) {
        formula.expected_yield_kg = Number(payload.expected_yield_kg);
      }

      if (payload.is_active !== undefined) {
        const nextIsActive = Boolean(payload.is_active);
        if (nextIsActive && !formula.is_active && String(formula.code || '').startsWith('F-EXT-CUSTOM-')) {
          const ingredientCount = await FormulaIngredient.count({ where: { formula_id: formula.id }, transaction: t });
          if (ingredientCount === 0) {
            throw Object.assign(new Error('Agrega al menos un ingrediente desde la ficha técnica antes de activar esta fórmula.'), { statusCode: 409 });
          }
        }
        formula.is_active = nextIsActive;
      }

      const formulaKind = getClientFormulaKind(formula);
      if (formulaKind && (payload.extruder_assignment_mode !== undefined || payload.allowed_extruders !== undefined)) {
        const isExtruderOneFormula = formulaKind === 'EXTRUDER_1';
        const requestedMode = isExtruderOneFormula
          ? 'EXTRUDER_1'
          : String(payload.extruder_assignment_mode || formula.extruder_assignment_mode || 'DYNAMIC').trim().toUpperCase();
        if (!['EXTRUDER_1', 'DYNAMIC', 'FIXED'].includes(requestedMode)
          || (isExtruderOneFormula && requestedMode !== 'EXTRUDER_1')
          || (!isExtruderOneFormula && requestedMode === 'EXTRUDER_1')) {
          throw Object.assign(new Error('Modo de asignación no válido para esta fórmula.'), { statusCode: 400 });
        }

        let requestedExtruderIds = [];
        if (requestedMode === 'EXTRUDER_1') {
          const machineOne = await Extruder.findOne({ where: { machine_number: 1, is_active: true }, attributes: ['id'], transaction: t });
          requestedExtruderIds = machineOne ? [Number(machineOne.id)] : [];
          if (!requestedExtruderIds.length) {
            throw Object.assign(new Error('La Extrusora 1 no está registrada; no se puede guardar su fórmula exclusiva.'), { statusCode: 409 });
          }
        } else if (requestedMode === 'FIXED') {
          const rawIds = payload.allowed_extruders !== undefined ? payload.allowed_extruders : formula.allowed_extruders;
          if (!Array.isArray(rawIds)) {
            throw Object.assign(new Error('Selecciona al menos una extrusora para una fórmula fija.'), { statusCode: 400 });
          }
          requestedExtruderIds = [...new Set(rawIds.map(Number))];
          if (requestedExtruderIds.some((machineId) => !Number.isInteger(machineId) || machineId <= 0)) {
            throw Object.assign(new Error('La selección contiene una extrusora no válida.'), { statusCode: 400 });
          }
          const selectedMachines = await Extruder.findAll({
            where: { id: requestedExtruderIds, is_active: true, status: 'ACTIVE' },
            attributes: ['id', 'code', 'machine_number'],
            transaction: t,
          });
          if (selectedMachines.length !== requestedExtruderIds.length
            || selectedMachines.some((machine) => Number(machine.machine_number) === 1 || machine.code === 'EXT-LIQ')) {
            throw Object.assign(new Error('Una o más extrusoras ya no están disponibles para asignación fija.'), { statusCode: 409 });
          }
          if (!requestedExtruderIds.length) {
            throw Object.assign(new Error('Selecciona al menos una extrusora para una fórmula fija.'), { statusCode: 400 });
          }
        }

        const nextAllowed = requestedMode === 'DYNAMIC' ? [] : requestedExtruderIds;
        const currentAllowed = (formula.allowed_extruders || []).map(Number).sort((a, b) => a - b);
        const nextAllowedSorted = [...nextAllowed].sort((a, b) => a - b);
        const assignmentChanged = requestedMode !== formula.extruder_assignment_mode
          || currentAllowed.length !== nextAllowedSorted.length
          || currentAllowed.some((machineId, index) => machineId !== nextAllowedSorted[index]);
        if (assignmentChanged) {
          const pendingQueueCount = await ExtruderQueue.count({
            where: { formula_id: formula.id, status: ['ACTIVA', 'EN_ESPERA', 'PAUSADA'] },
            transaction: t,
          });
          if (pendingQueueCount > 0) {
            throw Object.assign(new Error('No se puede cambiar la asignación mientras haya mezclas activas, en espera o pausadas para esta fórmula.'), { statusCode: 409 });
          }
        }
        formula.extruder_assignment_mode = requestedMode;
        formula.allowed_extruders = nextAllowed;
        formula.restricted_extruders = [];
      }

      if (payload.ingredients && Array.isArray(payload.ingredients)) {
        if (payload.ingredients.length === 0) {
          const error = new Error('La fórmula debe contener al menos un ingrediente.');
          error.statusCode = 400;
          throw error;
        }

        // Eliminar ingredientes previos de esta fórmula
        await FormulaIngredient.destroy({
          where: { formula_id: formula.id },
          transaction: t
        });

        const batchSize = Number(formula.batch_size_kg) || 500;
        let totalQuantity = 0;
        let totalPercentage = 0;

        const newIngredients = [];
        const equivalentMaterialSets = [];
        for (const item of payload.ingredients) {
          const materialId = Number(item.material_id);
          if (!materialId) {
            const error = new Error('Cada ingrediente debe tener un material válido asignado.');
            error.statusCode = 400;
            throw error;
          }

          const material = await Material.findByPk(materialId, { transaction: t });
          if (!material) {
            const error = new Error(`El material con ID ${materialId} no existe en el catálogo.`);
            error.statusCode = 400;
            throw error;
          }

          const equivalenceTagId = item.equivalence_tag_id == null || item.equivalence_tag_id === ''
            ? null
            : Number(item.equivalence_tag_id);
          const eligibleMaterialIds = new Set([materialId]);
          if (equivalenceTagId !== null) {
            if (!Number.isInteger(equivalenceTagId) || equivalenceTagId <= 0) {
              throw Object.assign(new Error(`La etiqueta de equivalencia para ${material.name} no es válida.`), { statusCode: 400 });
            }
            if (isPpFormulaIngredient({ material })) {
              throw Object.assign(new Error('El Polipropileno usa las etiquetas de compatibilidad de silos; no configures equivalencias de fórmula para PP.'), { statusCode: 400 });
            }
            const tag = await Tag.findByPk(equivalenceTagId, { transaction: t });
            if (!tag || !tag.is_active) {
              throw Object.assign(new Error(`La etiqueta de equivalencia seleccionada para ${material.name} no existe o está inactiva.`), { statusCode: 400 });
            }
            if (!isFormulaEquivalenceTag(tag)) {
              throw Object.assign(new Error(`La etiqueta ${tag.name} es de uso general y no puede usarse como equivalencia de fórmula. Crea una etiqueta dedicada con prefijo EQ-.`), { statusCode: 400 });
            }
            const activeTaggedMaterialIds = await getActiveMaterialIdsForTag(equivalenceTagId, t);
            activeTaggedMaterialIds.forEach((candidateId) => eligibleMaterialIds.add(candidateId));
            if (!eligibleMaterialIds.has(materialId)) {
              throw Object.assign(new Error(`Agrega la etiqueta "${tag.name}" al material base ${material.internal_code || material.name} en el catálogo antes de enlazarla a la fórmula.`), { statusCode: 400 });
            }
          }
          equivalentMaterialSets.push({ materialName: material.name, materialIds: eligibleMaterialIds });

          const qty = Number(item.quantity !== undefined ? item.quantity : item.weight_kg);
          if (!Number.isFinite(qty) || qty <= 0) {
            const error = new Error(`La cantidad para '${material.name}' debe ser mayor a cero.`);
            error.statusCode = 400;
            throw error;
          }
          totalQuantity += qty;

          let pct = item.percentage !== undefined ? Number(item.percentage) : 0;
          if (isNaN(pct) || pct <= 0) {
            pct = batchSize > 0 ? (qty / batchSize) * 100 : 0;
          }
          totalPercentage += pct;

          newIngredients.push({
            formula_id: formula.id,
            material_id: materialId,
            equivalence_tag_id: equivalenceTagId,
            quantity: Number(qty.toFixed(2)),
            percentage: Number(pct.toFixed(2)),
            unit: item.unit || 'KG',
            is_restricted_on_machine_4: false,
            restricted_machine_ids: []
          });
        }

        for (let i = 0; i < equivalentMaterialSets.length; i += 1) {
          for (let j = i + 1; j < equivalentMaterialSets.length; j += 1) {
            const overlap = [...equivalentMaterialSets[i].materialIds].some((materialId) => equivalentMaterialSets[j].materialIds.has(materialId));
            if (overlap) {
              throw Object.assign(new Error(`Las equivalencias de "${equivalentMaterialSets[i].materialName}" y "${equivalentMaterialSets[j].materialName}" se traslapan. Cada material solo puede cubrir un ingrediente de la fórmula.`), { statusCode: 409 });
            }
          }
        }

        if (getClientFormulaKind(formula) && Math.abs(totalQuantity - batchSize) > 0.05) {
          throw Object.assign(new Error(`La fórmula debe sumar ${batchSize.toFixed(2)} kg. Total capturado: ${totalQuantity.toFixed(2)} kg.`), { statusCode: 400 });
        }
        if (getClientFormulaKind(formula) && Math.abs(totalPercentage - 100) > 0.1) {
          throw Object.assign(new Error(`La composición porcentual debe sumar 100%. Total capturado: ${totalPercentage.toFixed(2)}%.`), { statusCode: 400 });
        }

        // Sincronizar restricciones de extrusora 4 en la fórmula
        const { Extruder } = require('../../database/models');
        const activeExtruders = await Extruder.findAll({ where: { is_active: true } });
        const allExtruderIds = activeExtruders.map(e => e.id);
        let allowed = Array.isArray(formula.allowed_extruders) ? [...formula.allowed_extruders] : allExtruderIds;
        let restricted = Array.isArray(formula.restricted_extruders) ? [...formula.restricted_extruders] : [];
        const hasMachine4Restriction = !getClientFormulaKind(formula) &&
          (formula.ingredients || []).some(ing => ing.is_restricted_on_machine_4 || (ing.material?.name || '').toUpperCase().includes('POLIPROPILENO (B)'));

        const clientFormulaKind = getClientFormulaKind(formula);
        if (clientFormulaKind === 'EXTRUDER_1') {
          allowed = activeExtruders.filter((extruder) => Number(extruder.machine_number) === 1).map((extruder) => Number(extruder.id));
          restricted = [];
        } else if (clientFormulaKind === 'DYNAMIC') {
          allowed = [];
          restricted = [];
        } else if (clientFormulaKind === 'FIXED') {
          allowed = (formula.allowed_extruders || []).map(Number);
          restricted = [];
        } else if (hasMachine4Restriction) {
          allowed = allowed.filter(id => Number(id) !== 4);
          if (!restricted.includes(4)) restricted.push(4);
        } else {
          if (!allowed.includes(4)) allowed.push(4);
          restricted = restricted.filter(id => Number(id) !== 4);
        }
        formula.allowed_extruders = allowed;
        formula.restricted_extruders = restricted;

        await FormulaIngredient.bulkCreate(newIngredients, { transaction: t });
      }

      await formula.save({ transaction: t });
      await t.commit();
      return await this.getFormulaDetailsById(formula.id);
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }

  // ==========================================
  // CATÁLOGO DE PRODUCTOS TERMINADOS INTERMEDIOS (PTI)
  // Carretes / Bobinas salientes enlazados a fórmulas
  // ==========================================

  /**
   * Obtiene la lista de PTIs registrados con su fórmula y material asociado.
   */
  async getPtiProducts(query = {}) {
    const { PtiProduct, Formula, Material } = require('../../database/models');
    const { Op } = require('sequelize');
    const where = {};

    if (query.is_active !== undefined && query.is_active !== 'ALL') {
      where.is_active = query.is_active === 'true' || query.is_active === true;
    }
    if (query.formula_id) {
      where.formula_id = Number(query.formula_id);
    }
    if (query.search) {
      const term = `%${query.search.trim()}%`;
      where[Op.or] = [
        { code: { [Op.iLike]: term } },
        { name: { [Op.iLike]: term } },
        { specifications: { [Op.iLike]: term } },
        { color: { [Op.iLike]: term } },
        { tape_type: { [Op.iLike]: term } },
        { denier: { [Op.eq]: Number(query.search) || -1 } },
      ];
    }

    return await PtiProduct.findAll({
      where,
      include: [
        {
          model: Formula,
          as: 'formula',
          attributes: ['id', 'code', 'name', 'cost_index', 'batch_size_kg', 'expected_yield_pieces']
        },
        {
          model: Material,
          as: 'material',
          attributes: ['id', 'internal_code', 'name']
        }
      ],
      order: [['code', 'ASC']]
    });
  }

  /**
   * Obtiene un PTI por su ID.
   */
  async getPtiProductById(id) {
    const { PtiProduct, Formula, Material } = require('../../database/models');
    const pti = await PtiProduct.findByPk(id, {
      include: [
        {
          model: Formula,
          as: 'formula',
          attributes: ['id', 'code', 'name', 'cost_index', 'batch_size_kg', 'expected_yield_pieces']
        },
        {
          model: Material,
          as: 'material',
          attributes: ['id', 'internal_code', 'name']
        }
      ]
    });
    if (!pti) {
      const error = new Error(`Producto PTI con ID ${id} no encontrado.`);
      error.statusCode = 404;
      throw error;
    }
    return pti;
  }

  /**
   * Crea un nuevo producto PTI (carrete/bobina) enlazado a su fórmula de extrusión.
   */
  async createPtiProduct(payload, userId = null) {
    const { PtiProduct, Formula, Extruder, PtiRack, AuditLog } = require('../../database/models');
    const {
      code, name, specifications, unit_weight_kg, empty_spool_weight_kg,
      unit_weight_includes_spool_tare, unit_price, formula_id, material_id, is_active,
      extrusion_machine_number, extrusion_machine_id, tape_type, color, denier, tape_count, tape_count_tolerance = 10,
      tape_width_mm, transformed_cost_index = 1,
    } = payload;

    if (!name || !name.trim()) {
      const error = new Error('El nombre del producto PTI (carrete/bobina) es obligatorio.');
      error.statusCode = 400;
      throw error;
    }

    const numericProfile = {
      extrusion_machine_number: Number(extrusion_machine_number),
      denier: Number(denier),
      tape_count: Number(tape_count),
      tape_count_tolerance: Number(tape_count_tolerance),
      tape_width_mm: Number(tape_width_mm),
      transformed_cost_index: Number(transformed_cost_index),
    };
    if (!Number.isInteger(numericProfile.extrusion_machine_number) || numericProfile.extrusion_machine_number <= 0
      || !String(tape_type || '').trim() || !String(color || '').trim()
      || !Number.isInteger(numericProfile.denier) || numericProfile.denier <= 0
      || !Number.isInteger(numericProfile.tape_count) || numericProfile.tape_count <= 0
      || !Number.isInteger(numericProfile.tape_count_tolerance) || numericProfile.tape_count_tolerance < 0
      || !Number.isFinite(numericProfile.tape_width_mm) || numericProfile.tape_width_mm <= 0
      || !Number.isFinite(numericProfile.transformed_cost_index) || numericProfile.transformed_cost_index <= 0) {
      throw Object.assign(new Error('Completa extrusora, tipo, color, denier, número de cintas, tolerancia, ancho e índice de costo con valores válidos.'), { statusCode: 400 });
    }
    validatePtiSingleColor(name, color);

    const machine = extrusion_machine_id
      ? await Extruder.findOne({ where: { id: Number(extrusion_machine_id), is_active: true } })
      : await Extruder.findOne({ where: { machine_number: numericProfile.extrusion_machine_number, is_active: true } });
    if (!machine || Number(machine.machine_number) !== numericProfile.extrusion_machine_number) {
      throw Object.assign(new Error('La extrusora seleccionada ya no está activa o no coincide con el número de máquina del PTI.'), { statusCode: 400 });
    }

    const formula = formula_id ? await Formula.findByPk(formula_id) : null;
    if (formula_id && !formula) {
      const error = new Error(`La fórmula seleccionada con ID ${formula_id} no existe.`);
      error.statusCode = 404;
      throw error;
    }
    if (formula) {
      const formulaAllowed = isClientFormulaAllowedOnMachine(formula, machine);
      if (formulaAllowed === false) {
        throw Object.assign(new Error(`La fórmula ${formula.code} no está autorizada para ${machine.name}.`), { statusCode: 409 });
      }
    }
    if (formula) {
      const alreadyLinked = await PtiProduct.findOne({ where: { formula_id: formula.id } });
      if (alreadyLinked) {
        const error = new Error(`La fórmula '${formula.name}' ya tiene enlazado el PTI ${alreadyLinked.code}.`);
        error.statusCode = 409;
        throw error;
      }
    }

    let ptiCode = code ? code.trim().toUpperCase() : null;
    if (!ptiCode) {
      ptiCode = `PTI-${formula?.code || 'EXT'}-${Date.now().toString().slice(-4)}`;
    }

    const existing = await PtiProduct.findOne({ where: { code: ptiCode } });
    if (existing) {
      const error = new Error(`Ya existe un producto PTI registrado con el código '${ptiCode}'.`);
      error.statusCode = 400;
      throw error;
    }

    const profile = resolvePtiWeightProfile({
      unitWeightKg: unit_weight_kg == null || unit_weight_kg === '' ? null : Number(unit_weight_kg),
      emptySpoolWeightKg: empty_spool_weight_kg == null || empty_spool_weight_kg === '' ? null : Number(empty_spool_weight_kg),
      unitWeightIncludesSpoolTare: unit_weight_includes_spool_tare == null || unit_weight_includes_spool_tare === ''
        ? null
        : unit_weight_includes_spool_tare,
    });
    if (unit_weight_includes_spool_tare != null && unit_weight_includes_spool_tare !== ''
      && typeof unit_weight_includes_spool_tare !== 'boolean') {
      throw domainError('Indica si el peso promedio incluye la tara del carrete.', 400, 'PTI_WEIGHT_BASIS_INVALID');
    }
    const price = Number(unit_price);
    if (unit_price !== undefined && (!Number.isFinite(price) || price < 0)) throw Object.assign(new Error('El precio unitario debe ser igual o mayor a cero.'), { statusCode: 400 });

    let pti;
    try {
      pti = await sequelize.transaction(async (transaction) => {
        const created = await PtiProduct.create({
        code: ptiCode,
        name: name.trim(),
        specifications: specifications ? specifications.trim() : null,
        unit_weight_kg: profile.averageUnitWeightKg,
        empty_spool_weight_kg: profile.emptySpoolWeightKg,
        unit_weight_includes_spool_tare: profile.unitWeightIncludesSpoolTare,
        unit_price: !isNaN(price) && price >= 0 ? price : 0.00,
        extrusion_machine_number: numericProfile.extrusion_machine_number,
        extrusion_machine_id: machine.id,
        telares_subarea_code: machine.telares_subarea_code || 'NO_APLICA',
        tape_type: String(tape_type).trim(),
        color: String(color).trim(),
        denier: numericProfile.denier,
        tape_count: numericProfile.tape_count,
        tape_count_tolerance: numericProfile.tape_count_tolerance,
        tape_width_mm: numericProfile.tape_width_mm,
        transformed_cost_index: numericProfile.transformed_cost_index,
        formula_id: formula ? Number(formula_id) : null,
        material_id: material_id ? Number(material_id) : null,
        is_active: is_active !== undefined ? Boolean(is_active) : true
        }, { transaction });
        await AuditLog.create({
          user_id: userId || null,
          action: 'CREATE',
          entity_type: 'PtiProduct',
          entity_id: String(created.id),
          module: 'EXTRUSION',
          description: `PTI ${created.code} creado con perfil de peso.`,
          before_data: null,
          after_data: {
            unit_weight_kg: profile.averageUnitWeightKg,
            empty_spool_weight_kg: profile.emptySpoolWeightKg,
            unit_weight_includes_spool_tare: profile.unitWeightIncludesSpoolTare,
          },
          metadata: { weight_source: 'CATALOG_PROFILE' },
        }, { transaction });
        return created;
      });
    } catch (error) {
      throw normalizePtiFormulaUniqueError(error);
    }

    return await this.getPtiProductById(pti.id);
  }

  /**
   * Actualiza un producto PTI existente (nombre, código, especificaciones, peso unitario, precio unitario, fórmula, estado).
   */
  async updatePtiProduct(id, payload, userId = null) {
    const { PtiProduct, Formula, Extruder, PtiRack, AuditLog, sequelize } = require('../../database/models');
    const updatedId = await sequelize.transaction(async (transaction) => {
    const pti = await PtiProduct.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!pti) {
      const error = new Error(`Producto PTI con ID ${id} no encontrado.`);
      error.statusCode = 404;
      throw error;
    }
    const previousWeightProfile = {
      unit_weight_kg: pti.unit_weight_kg == null ? null : Number(pti.unit_weight_kg),
      empty_spool_weight_kg: pti.empty_spool_weight_kg == null ? null : Number(pti.empty_spool_weight_kg),
      unit_weight_includes_spool_tare: pti.unit_weight_includes_spool_tare ?? null,
    };

    if (payload.name !== undefined) {
      if (!payload.name || !payload.name.trim()) {
        const error = new Error('El nombre del producto PTI no puede estar vacío.');
        error.statusCode = 400;
        throw error;
      }
      pti.name = payload.name.trim();
    }

    if (payload.code !== undefined && payload.code.trim()) {
      const newCode = payload.code.trim().toUpperCase();
      if (newCode !== pti.code) {
        const existing = await PtiProduct.findOne({ where: { code: newCode }, transaction });
        if (existing && existing.id !== pti.id) {
          const error = new Error(`El código '${newCode}' ya está en uso por otro producto PTI.`);
          error.statusCode = 400;
          throw error;
        }
        pti.code = newCode;
      }
    }

    if (payload.specifications !== undefined) {
      pti.specifications = payload.specifications ? payload.specifications.trim() : null;
    }

    const profileNumberFields = ['extrusion_machine_number', 'denier', 'tape_count', 'tape_count_tolerance', 'tape_width_mm', 'transformed_cost_index'];
    for (const field of profileNumberFields) {
      if (payload[field] === undefined) continue;
      const value = Number(payload[field]);
      const isInteger = field !== 'tape_width_mm' && field !== 'transformed_cost_index';
      const isPositive = field !== 'tape_count_tolerance';
      if (!Number.isFinite(value) || (isInteger && !Number.isInteger(value)) || (isPositive ? value <= 0 : value < 0)) {
        throw Object.assign(new Error(`El valor de ${field} no es válido.`), { statusCode: 400 });
      }
      pti[field] = value;
    }
    for (const field of ['tape_type', 'color']) {
      if (payload[field] === undefined) continue;
      const value = payload[field] == null ? '' : String(payload[field]).trim();
      if (!value) throw Object.assign(new Error(`${field === 'color' ? 'El color' : 'El tipo de cinta'} no puede quedar vacío.`), { statusCode: 400 });
      pti[field] = value;
    }

    if (payload.extrusion_machine_id !== undefined || payload.extrusion_machine_number !== undefined) {
      const machine = payload.extrusion_machine_id
        ? await Extruder.findOne({ where: { id: Number(payload.extrusion_machine_id), is_active: true }, transaction })
        : await Extruder.findOne({ where: { machine_number: Number(payload.extrusion_machine_number), is_active: true }, transaction });
      if (!machine || Number(machine.machine_number) !== Number(payload.extrusion_machine_number ?? machine.machine_number)) {
        throw Object.assign(new Error('La extrusora seleccionada ya no está activa o no coincide con el perfil del PTI.'), { statusCode: 400 });
      }
      if (pti.formula_id) {
        const assignedFormula = await Formula.findByPk(pti.formula_id, { transaction });
        if (assignedFormula && isClientFormulaAllowedOnMachine(assignedFormula, machine) === false) {
          throw Object.assign(new Error(`La fórmula ${assignedFormula.code} no está autorizada para ${machine.name}.`), { statusCode: 409 });
        }
      }
      if (Number(pti.extrusion_machine_id || 0) !== Number(machine.id)) {
        const occupiedRack = await PtiRack.findOne({
          where: { current_pti_product_id: pti.id, current_quantity: { [Op.gt]: 0 } },
          attributes: ['id', 'rack_code'],
          transaction,
        });
        if (occupiedRack) {
          throw Object.assign(new Error(`No se puede cambiar la máquina del PTI mientras el rack ${occupiedRack.rack_code} tenga bobinas. Vacía el rack primero.`), { statusCode: 409 });
        }
      }
      pti.extrusion_machine_id = machine.id;
      pti.extrusion_machine_number = Number(machine.machine_number);
      pti.telares_subarea_code = machine.telares_subarea_code || 'NO_APLICA';
    }

    if (payload.color !== undefined || payload.name !== undefined) {
      validatePtiSingleColor(pti.name, pti.color);
    }

    if (payload.formula_id !== undefined) {
      const fId = payload.formula_id === null || payload.formula_id === '' ? null : Number(payload.formula_id);
      const formula = fId === null ? null : await Formula.findByPk(fId, { transaction });
      if (fId !== null && !formula) {
        const error = new Error(`La fórmula con ID ${fId} no existe.`);
        error.statusCode = 404;
        throw error;
      }
      if (formula) {
        const assignedMachine = await Extruder.findByPk(pti.extrusion_machine_id, { transaction });
        const formulaAllowed = isClientFormulaAllowedOnMachine(formula, assignedMachine);
        if (formulaAllowed === false) {
          throw Object.assign(new Error(`La fórmula ${formula.code} no está autorizada para la máquina asignada a este PTI.`), { statusCode: 409 });
        }
      }
      const linkedPti = fId === null ? null : await PtiProduct.findOne({ where: { formula_id: fId }, transaction });
      if (linkedPti && linkedPti.id !== pti.id) {
        const error = new Error(`La fórmula '${formula.name}' ya tiene enlazado el PTI ${linkedPti.code}.`);
        error.statusCode = 409;
        throw error;
      }
      pti.formula_id = fId;
    }

    const weightProfileFields = ['unit_weight_kg', 'empty_spool_weight_kg', 'unit_weight_includes_spool_tare'];
    const weightProfileRequested = weightProfileFields.some((field) => payload[field] !== undefined);
    if (weightProfileRequested) {
      const unitWeightRaw = payload.unit_weight_kg === undefined ? pti.unit_weight_kg : payload.unit_weight_kg;
      const emptySpoolRaw = payload.empty_spool_weight_kg === undefined ? pti.empty_spool_weight_kg : payload.empty_spool_weight_kg;
      const includesTareRaw = payload.unit_weight_includes_spool_tare === undefined
        ? pti.unit_weight_includes_spool_tare
        : payload.unit_weight_includes_spool_tare;
      const includesTare = includesTareRaw == null || includesTareRaw === '' ? null : includesTareRaw;
      if (includesTare !== null && typeof includesTare !== 'boolean') {
        throw domainError('Indica si el peso promedio incluye la tara del carrete.', 400, 'PTI_WEIGHT_BASIS_INVALID');
      }
      const profile = resolvePtiWeightProfile({
        unitWeightKg: unitWeightRaw == null || unitWeightRaw === '' ? null : Number(unitWeightRaw),
        emptySpoolWeightKg: emptySpoolRaw == null || emptySpoolRaw === '' ? null : Number(emptySpoolRaw),
        unitWeightIncludesSpoolTare: includesTare,
      });
      pti.unit_weight_kg = profile.averageUnitWeightKg;
      pti.empty_spool_weight_kg = profile.emptySpoolWeightKg;
      pti.unit_weight_includes_spool_tare = profile.unitWeightIncludesSpoolTare;
    }

    if (payload.unit_price !== undefined) {
      const p = Number(payload.unit_price);
      if (isNaN(p) || p < 0) {
        const error = new Error('El precio unitario debe ser mayor o igual a 0.');
        error.statusCode = 400;
        throw error;
      }
      pti.unit_price = p;
    }

    if (payload.material_id !== undefined) {
      pti.material_id = payload.material_id ? Number(payload.material_id) : null;
    }

    if (payload.is_active !== undefined) {
      pti.is_active = Boolean(payload.is_active);
    }

    try {
      await pti.save({ transaction });
    } catch (error) {
      throw normalizePtiFormulaUniqueError(error);
    }
    const currentWeightProfile = {
      unit_weight_kg: pti.unit_weight_kg == null ? null : Number(pti.unit_weight_kg),
      empty_spool_weight_kg: pti.empty_spool_weight_kg == null ? null : Number(pti.empty_spool_weight_kg),
      unit_weight_includes_spool_tare: pti.unit_weight_includes_spool_tare ?? null,
    };
    if (weightProfileRequested && JSON.stringify(previousWeightProfile) !== JSON.stringify(currentWeightProfile)) {
      await AuditLog.create({
        user_id: userId || null,
        action: 'UPDATE',
        entity_type: 'PtiProduct',
        entity_id: String(pti.id),
        module: 'EXTRUSION',
        description: `Perfil de peso del PTI ${pti.code} actualizado.`,
        before_data: previousWeightProfile,
        after_data: currentWeightProfile,
        metadata: { weight_profile_changed: true },
      }, { transaction });
    }
    return pti.id;
    });
    return this.getPtiProductById(updatedId);
  }

  /**
   * Elimina un producto PTI (o valida si tiene inventario en Racks activos).
   */
  async deletePtiProduct(id) {
    const { PtiProduct, PtiRack } = require('../../database/models');
    const { Op } = require('sequelize');
    const pti = await PtiProduct.findByPk(id);
    if (!pti) {
      const error = new Error(`Producto PTI con ID ${id} no encontrado.`);
      error.statusCode = 404;
      throw error;
    }

    const activeRack = await PtiRack.findOne({
      where: {
        current_pti_type_id: { [Op.in]: [pti.id, pti.material_id].filter(Boolean) },
        current_quantity: { [Op.gt]: 0 },
      }
    });
    if (activeRack) {
      const error = new Error(`No se puede eliminar el PTI '${pti.code}' porque el Rack ${activeRack.rack_code} tiene inventario activo.`);
      error.statusCode = 400;
      throw error;
    }

    await pti.destroy();
    return {
      message: `Producto PTI '${pti.code}' eliminado exitosamente.`,
      deleted_id: id
    };
  }

  /**
   * Catálogo de extrusoras y compatibilidad de fórmulas.
   */
  async getMachines() {
    const { Extruder, Formula, ExtruderFormula, ExtruderQueue, PtiProduct } = require('../../database/models');
    const extruders = await Extruder.findAll({
      where: { is_active: true },
      include: [
        {
          model: Formula,
          as: 'allowedFormulas',
          attributes: ['id', 'code', 'name'],
          through: { attributes: [], where: { is_allowed: true } }
        },
        {
          model: PtiProduct,
          as: 'ptiProducts',
          attributes: ['id', 'code', 'name', 'is_active'],
        }
      ],
      order: [['id', 'ASC']]
    });

    const queues = await ExtruderQueue.findAll({
      where: { status: ['ACTIVA', 'EN_ESPERA', 'PAUSADA'] }
    });
    const compatibilityRows = await ExtruderFormula.findAll({ attributes: ['extruder_id', 'formula_id', 'is_allowed'] });
    const configuredMachineIds = new Set(compatibilityRows.map((row) => Number(row.extruder_id)));

    return extruders.map(ext => {
      const activeCount = queues.filter(q => q.extruder_id === ext.id).length;
      return {
        id: ext.id,
        code: ext.code,
        machine_number: ext.machine_number == null ? null : Number(ext.machine_number),
        name: ext.name,
        type: ext.type,
        status: ext.status,
        is_active: Boolean(ext.is_active),
        notes: ext.notes,
        is_dynamic_member: Boolean(ext.is_dynamic_member),
        telares_subarea_code: ext.telares_subarea_code || 'NO_APLICA',
        ptiProducts: ext.ptiProducts || [],
        allowedFormulas: ext.allowedFormulas || [],
        compatible_formulas: ext.allowedFormulas || [],
        has_formula_matrix: configuredMachineIds.has(Number(ext.id)),
        active_orders_count: activeCount,
      };
    });
  }

  async createMachine(payload = {}) {
    const { Extruder } = require('../../database/models');
    const code = String(payload.code || '').trim().toUpperCase();
    const name = String(payload.name || '').trim();
    const codeNumber = /^EXT-(\d{1,3})$/.exec(code);
    const explicitMachineNumber = payload.machine_number === '' || payload.machine_number == null ? codeNumber?.[1] : payload.machine_number;
    const machineNumber = Number(explicitMachineNumber);
    const telaresSubareaCode = String(payload.telares_subarea_code || 'TELARES_ROLLO').trim().toUpperCase();
    if (!code || !name) {
      throw Object.assign(new Error('El código y el nombre de la extrusora son obligatorios.'), { statusCode: 400 });
    }
    if (!/^[A-Z0-9][A-Z0-9_-]{1,49}$/.test(code)) {
      throw Object.assign(new Error('El código debe contener de 2 a 50 caracteres: letras, números, guion o guion bajo.'), { statusCode: 400 });
    }
    if (!Number.isInteger(machineNumber) || machineNumber <= 0) {
      throw Object.assign(new Error('Indica el número físico de la extrusora (por ejemplo, código EXT-06).'), { statusCode: 400 });
    }
    if (!['TELARES_BANDA', 'TELARES_ROLLO', 'NO_APLICA'].includes(telaresSubareaCode)) {
      throw Object.assign(new Error('Selecciona Telares Banda, Telares Rollo o No aplica como destino del PTI.'), { statusCode: 400 });
    }
    const isDynamicMember = Boolean(payload.is_dynamic_member);
    if (machineNumber === 1 && isDynamicMember) {
      throw Object.assign(new Error('La Extrusora 1 es exclusiva y no puede agregarse al grupo dinámico.'), { statusCode: 400 });
    }
    try {
      return await Extruder.create({
        code,
        machine_number: machineNumber,
        telares_subarea_code: telaresSubareaCode,
        name,
        type: String(payload.type || 'STANDARD').trim() || 'STANDARD',
        status: 'ACTIVE',
        is_active: true,
        is_dynamic_member: isDynamicMember,
        notes: payload.notes ? String(payload.notes).trim() : null,
      });
    } catch (error) {
      if (error.name === 'SequelizeUniqueConstraintError') {
        throw Object.assign(new Error(`Ya existe una extrusora con el código o número ${code}/${machineNumber}.`), { statusCode: 409 });
      }
      throw error;
    }
  }

  async updateMachine(extruderId, payload) {
    const { Extruder, ExtruderQueue } = require('../../database/models');
    const machine = await Extruder.findByPk(extruderId);
    if (!machine) {
      const error = new Error(`Extrusora #${extruderId} no encontrada.`);
      error.statusCode = 404;
      throw error;
    }
    if (payload.name !== undefined) {
      const name = String(payload.name).trim();
      if (!name) {
        const error = new Error('El nombre de la extrusora es obligatorio.');
        error.statusCode = 400;
        throw error;
      }
      machine.name = name;
    }
    if (payload.type !== undefined) machine.type = String(payload.type).trim() || 'STANDARD';
    if (payload.telares_subarea_code !== undefined) {
      const destination = String(payload.telares_subarea_code || '').trim().toUpperCase();
      if (!['TELARES_BANDA', 'TELARES_ROLLO', 'NO_APLICA'].includes(destination)) {
        throw Object.assign(new Error('Destino de Telares no válido.'), { statusCode: 400 });
      }
      if (destination !== machine.telares_subarea_code) {
        const { PtiProduct, PtiRack } = require('../../database/models');
        const pendingQueues = await ExtruderQueue.count({ where: { extruder_id: machine.id, status: ['ACTIVA', 'EN_ESPERA', 'PAUSADA'] } });
        const ptiIds = await PtiProduct.findAll({ where: { extrusion_machine_id: machine.id }, attributes: ['id'] });
        const occupiedRack = ptiIds.length ? await PtiRack.findOne({ where: { current_pti_product_id: { [Op.in]: ptiIds.map((pti) => pti.id) }, current_quantity: { [Op.gt]: 0 } } }) : null;
        if (pendingQueues || occupiedRack) {
          throw Object.assign(new Error('No se puede cambiar el destino a Telares mientras haya mezclas en cola o PTI con existencia en racks. Cierra esas operaciones primero.'), { statusCode: 409 });
        }
      }
      machine.telares_subarea_code = destination;
      const { PtiProduct } = require('../../database/models');
      await PtiProduct.update({ telares_subarea_code: destination }, { where: { extrusion_machine_id: machine.id } });
    }
    if (payload.status !== undefined) {
      const status = String(payload.status).trim().toUpperCase();
      if (!['ACTIVE', 'MAINTENANCE'].includes(status)) {
        throw Object.assign(new Error('Estado no válido. Usa ACTIVE o MAINTENANCE.'), { statusCode: 400 });
      }
      machine.status = status;
    }
    if (payload.notes !== undefined) machine.notes = payload.notes ? String(payload.notes).trim() : null;
    if (payload.is_active !== undefined) machine.is_active = Boolean(payload.is_active);
    if (payload.is_dynamic_member !== undefined) {
      const isDynamicMember = Boolean(payload.is_dynamic_member);
      if (Number(machine.machine_number) === 1 && isDynamicMember) {
        throw Object.assign(new Error('La Extrusora 1 es exclusiva y no puede agregarse al grupo dinámico.'), { statusCode: 400 });
      }
      if (Boolean(machine.is_dynamic_member) !== isDynamicMember) {
        const pendingQueues = await ExtruderQueue.count({
          where: { extruder_id: machine.id, status: ['ACTIVA', 'EN_ESPERA', 'PAUSADA'] },
        });
        if (pendingQueues > 0) {
          throw Object.assign(new Error('No se puede cambiar la pertenencia al grupo dinámico mientras tenga mezclas activas, en espera o pausadas.'), { statusCode: 409 });
        }
      }
      machine.is_dynamic_member = isDynamicMember;
    }
    await machine.save();
    return machine;
  }

  async updateMachineFormulaCompatibility(extruderId, formulaIds = []) {
    const { sequelize, Extruder, ExtruderFormula, Formula } = require('../../database/models');
    const machine = await Extruder.findByPk(extruderId);
    if (!machine) {
      const error = new Error(`Extrusora #${extruderId} no encontrada.`);
      error.statusCode = 404;
      throw error;
    }
    if (!Array.isArray(formulaIds)) {
      const error = new Error('La lista de fórmulas compatibles no es válida.');
      error.statusCode = 400;
      throw error;
    }
    const normalizedIds = [...new Set(formulaIds.map(Number))];
    if (normalizedIds.some((id) => !Number.isInteger(id) || id <= 0)) {
      const error = new Error('La lista contiene una fórmula no válida.');
      error.statusCode = 400;
      throw error;
    }
    const transaction = await sequelize.transaction();
    try {
      const allFormulas = await Formula.findAll({ attributes: ['id'], transaction });
      const allFormulaIds = allFormulas.map((formula) => Number(formula.id));
      if (normalizedIds.some((id) => !allFormulaIds.includes(id))) {
        const error = new Error('Una o más fórmulas seleccionadas no existen.');
        error.statusCode = 400;
        throw error;
      }
      await ExtruderFormula.destroy({ where: { extruder_id: machine.id }, transaction });
      if (allFormulaIds.length) {
        await ExtruderFormula.bulkCreate(allFormulaIds.map((formula_id) => ({
          extruder_id: machine.id,
          formula_id,
          is_allowed: normalizedIds.includes(formula_id),
        })), { transaction });
      }
      await transaction.commit();
      return this.getMachines();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  /**
   * Obtiene todos los Silos con su stock, lote, material y alertas de reorden.
   */
  async getSilos(currentUser, purpose = null) {
    const allowCosts = canViewCosts(currentUser);
    const { Silo, Material, Tag, SiloReceiptLot } = require('../../database/models');
    const where = { is_active: true };
    if (String(purpose || '').toUpperCase() === 'EXTRUSION') where.is_extrusion_feed = true;
    const silos = await Silo.findAll({
      where,
      include: [
        { model: Material, as: 'material' },
        { model: Tag, as: 'materialTag', attributes: ['id', 'uuid', 'name', 'color'] },
      ],
      order: [['id', 'ASC']]
    });

    const siloIds = silos.map((silo) => Number(silo.id));
    const fifoLots = siloIds.length
      ? await SiloReceiptLot.findAll({
        attributes: ['id', 'silo_id', 'invoice_folio', 'invoice_date', 'received_at', 'lot_kind',
          'material_id', 'quantity_received_kg', 'remaining_quantity_kg', 'invoice_currency',
          ...(allowCosts ? ['invoice_unit_cost', 'unit_cost_mxn', 'unit_cost_usd', 'exchange_rate_mxn_per_usd'] : [])],
        where: { silo_id: { [Op.in]: siloIds }, remaining_quantity_kg: { [Op.gt]: 0 } },
        order: [['received_at', 'ASC'], ['invoice_date', 'ASC'], ['id', 'ASC']],
      })
      : [];
    const fifoLotsBySilo = new Map();
    for (const lot of fifoLots) {
      const rows = fifoLotsBySilo.get(Number(lot.silo_id)) || [];
      rows.push(lot);
      fifoLotsBySilo.set(Number(lot.silo_id), rows);
    }

    return silos.map(s => {
      const plain = s.toJSON ? s.toJSON() : { ...s };
      const { unit_cost: rawUnitCost, material: rawMaterial, ...publicSilo } = plain;
      const safeMaterial = rawMaterial && typeof rawMaterial === 'object'
        ? Object.fromEntries(Object.entries(rawMaterial).filter(([key]) => allowCosts || !/cost|price|currency|valuation|costo|precio|dinero/i.test(key)))
        : rawMaterial;
      const currentStock = Number(plain.current_stock_kg) || 0;
      const maxCap = Number(plain.capacity_kg) || 40000;
      const minCap = Number(plain.min_capacity_kg) || 5000;
      const alertStock = plain.alert_stock_kg === null || plain.alert_stock_kg === undefined
        ? minCap
        : Number(plain.alert_stock_kg);
      const fillPct = Math.min(100, Math.round((currentStock / (maxCap || 1)) * 100));
      const isCritical = currentStock <= minCap;
      const isWarning = !isCritical && currentStock <= alertStock;
      const unitCost = allowCosts ? Number(rawUnitCost) || 0 : 0;
      const totalInvestment = Number((currentStock * unitCost).toFixed(2));
      const receiptLayers = (fifoLotsBySilo.get(Number(plain.id)) || []).map((lot) => ({
        id: Number(lot.id),
        invoice_folio: lot.invoice_folio,
        invoice_date: lot.invoice_date,
        received_at: lot.received_at,
        lot_kind: lot.lot_kind,
        material_id: Number(lot.material_id),
        quantity_received_kg: Number(lot.quantity_received_kg),
        remaining_quantity_kg: Number(lot.remaining_quantity_kg),
        invoice_currency: lot.invoice_currency,
        ...(allowCosts ? {
          invoice_unit_cost: lot.invoice_unit_cost === null ? null : Number(lot.invoice_unit_cost),
          unit_cost_mxn: Number(lot.unit_cost_mxn),
          unit_cost_usd: lot.unit_cost_usd === null ? null : Number(lot.unit_cost_usd),
          exchange_rate_mxn_per_usd: lot.exchange_rate_mxn_per_usd === null ? null : Number(lot.exchange_rate_mxn_per_usd),
        } : {}),
      }));

      return {
        ...publicSilo,
        material: safeMaterial,
        current_stock_kg: currentStock,
        capacity_kg: maxCap,
        min_capacity_kg: minCap,
        alert_stock_kg: alertStock,
        fill_percentage: fillPct,
        is_critical_reorder: isCritical,
        is_stock_alert: isWarning,
        status_alert: isCritical ? 'CRITICO_REORDEN' : isWarning ? 'ALERTA_STOCK' : 'NORMAL',
        fifo_layers: receiptLayers,
        ...(allowCosts ? { unit_cost: unitCost, total_investment: totalInvestment } : {})
      };
    });
  }

  /**
   * Crea un nuevo Silo en Almacén / Extrusión con asignación de material y capacidades.
   */
  async createSilo(payload) {
    const { code, name, material_tag_id, capacity_kg, min_capacity_kg, alert_stock_kg } = payload;
    const invalid = (message) => { const error = new Error(message); error.statusCode = 400; return error; };
    if (!String(code || '').trim() || !String(name || '').trim()) throw invalid('Código y nombre del silo son obligatorios.');
    const capacity = Number(capacity_kg);
    const minimum = Number(min_capacity_kg);
    const alert = Number(alert_stock_kg);
    if (!Number.isFinite(capacity) || capacity <= 0) throw invalid('La capacidad máxima debe ser mayor que cero.');
    if (!Number.isFinite(minimum) || minimum < 0 || minimum > capacity) throw invalid('El stock mínimo debe estar entre cero y la capacidad máxima.');
    if (!Number.isFinite(alert) || alert < minimum || alert > capacity) throw invalid('El stock de alerta debe ser igual o mayor al mínimo y no exceder la capacidad máxima.');
    if (!Number.isInteger(Number(material_tag_id)) || Number(material_tag_id) <= 0) throw invalid('Selecciona la etiqueta de material que permitirá ingresar al silo.');

    const { Silo, Material, Tag } = require('../../database/models');
    const isExtrusionFeed = Boolean(payload.is_extrusion_feed);
    if (isExtrusionFeed && await Silo.count({ where: { is_active: true, is_extrusion_feed: true } }) >= 2) {
      throw Object.assign(new Error('La mezcladora admite exactamente dos silos de alimentación. Desmarca uno antes de habilitar otro.'), { statusCode: 409 });
    }
    const existing = await Silo.findOne({ where: { code: code.trim().toUpperCase() } });
    if (existing) {
      const err = new Error(`El código de Silo '${code}' ya se encuentra registrado.`);
      err.statusCode = 400;
      throw err;
    }

    const materialTag = await Tag.findByPk(Number(material_tag_id));
    if (!materialTag || !materialTag.is_active || materialTag.deleted_at) throw invalid('La etiqueta seleccionada no existe o está inactiva.');

    const silo = await Silo.create({
      code: code.trim().toUpperCase(),
      name: name.trim(),
      material_tag_id: materialTag.id,
      is_extrusion_feed: isExtrusionFeed,
      capacity_kg: capacity,
      min_capacity_kg: minimum,
      alert_stock_kg: alert,
      current_stock_kg: 0,
      current_lot_number: null,
      current_lot_type: null,
      unit_cost: 0,
      is_active: true
    });

    return await Silo.findByPk(silo.id, {
      include: [{ model: Material, as: 'material' }, { model: Tag, as: 'materialTag' }]
    });
  }

  /**
   * Edita un Silo existente (material asignado, capacidades mín/máx, lote, costo).
   */
  async updateSilo(id, payload) {
    const { Silo, Material, Tag } = require('../../database/models');
    const invalid = (message) => { const error = new Error(message); error.statusCode = 400; return error; };
    const silo = await Silo.findByPk(id);
    if (!silo) {
      const err = new Error(`Silo #${id} no encontrado.`);
      err.statusCode = 404;
      throw err;
    }
    const wasActive = Boolean(silo.is_active);
    const previousMaterialTagId = silo.material_tag_id;

    if (payload.code) silo.code = payload.code.trim().toUpperCase();
    if (payload.name) silo.name = payload.name.trim();
    if (payload.capacity_kg !== undefined) silo.capacity_kg = Number(payload.capacity_kg);
    if (payload.min_capacity_kg !== undefined) silo.min_capacity_kg = Number(payload.min_capacity_kg);
    if (payload.alert_stock_kg !== undefined) silo.alert_stock_kg = Number(payload.alert_stock_kg);
    if (payload.material_tag_id !== undefined) silo.material_tag_id = payload.material_tag_id ? Number(payload.material_tag_id) : null;
    if (payload.is_active !== undefined) silo.is_active = Boolean(payload.is_active);
    if (payload.is_extrusion_feed !== undefined) silo.is_extrusion_feed = Boolean(payload.is_extrusion_feed);

    if (silo.is_active && !wasActive) {
      const activeCount = await Silo.count({ where: { is_active: true, is_extrusion_feed: true } });
      if (silo.is_extrusion_feed && activeCount >= 2) throw Object.assign(invalid('La mezcladora admite exactamente dos silos de alimentación. Desmarca uno antes de habilitar otro.'), { statusCode: 409 });
    }
    if (silo.is_active && silo.is_extrusion_feed && payload.is_extrusion_feed === true && wasActive) {
      const otherFeedSilos = await Silo.count({
        where: { is_active: true, is_extrusion_feed: true, id: { [Op.ne]: silo.id } },
      });
      if (otherFeedSilos >= 2) throw Object.assign(invalid('La mezcladora admite exactamente dos silos de alimentación. Desmarca uno antes de habilitar otro.'), { statusCode: 409 });
    }

    if (!Number.isFinite(Number(silo.capacity_kg)) || Number(silo.capacity_kg) <= 0) throw invalid('La capacidad máxima debe ser mayor que cero.');
    if (!Number.isFinite(Number(silo.min_capacity_kg)) || Number(silo.min_capacity_kg) < 0 || Number(silo.min_capacity_kg) > Number(silo.capacity_kg)) throw invalid('El stock mínimo debe estar entre cero y la capacidad máxima.');
    if (!Number.isFinite(Number(silo.alert_stock_kg)) || Number(silo.alert_stock_kg) < Number(silo.min_capacity_kg) || Number(silo.alert_stock_kg) > Number(silo.capacity_kg)) throw invalid('El stock de alerta debe ser igual o mayor al mínimo y no exceder la capacidad máxima.');
    if (!silo.material_tag_id) throw invalid('Selecciona la etiqueta de material que permitirá ingresar al silo.');
    const materialTag = await Tag.findByPk(silo.material_tag_id);
    if (!materialTag || !materialTag.is_active || materialTag.deleted_at) throw invalid('La etiqueta seleccionada no existe o está inactiva.');
    if (Number(silo.capacity_kg) < Number(silo.current_stock_kg)) throw invalid('La capacidad máxima no puede quedar por debajo del stock actual.');
    if (Number(silo.current_stock_kg) > 0 && payload.material_tag_id !== undefined && Number(silo.material_tag_id) !== Number(previousMaterialTagId)) {
      throw invalid('No se puede cambiar la etiqueta permitida mientras el silo tenga existencias. Vacíalo mediante movimientos antes de cambiarla.');
    }

    // NOTA OPERATIVA: current_stock_kg, current_lot_number y unit_cost NO son editables desde la
    // actualización de metadatos del silo para evitar descuadres. Se gobiernan por ingresos y consumos.

    await silo.save();

    return await Silo.findByPk(silo.id, {
      include: [{ model: Material, as: 'material' }, { model: Tag, as: 'materialTag' }]
    });
  }

  /**
   * Desactiva / Elimina lógicamente un Silo.
   */
  async deleteSilo(id) {
    const { Silo, Material, Tag } = require('../../database/models');
    const silo = await Silo.findByPk(id);
    if (!silo) {
      const err = new Error(`Silo #${id} no encontrado.`);
      err.statusCode = 404;
      throw err;
    }

    silo.is_active = false;
    await silo.save();
    return { success: true, message: `Silo ${silo.name} desactivado correctamente.` };
  }

  /**
   * Ingreso de PP mediante factura que suma kilos directamente al Silo sin generar QRs.
   * No genera QR por costal; conserva recepción, costo y factura en el Kardex FIFO de Almacén.
   */
  async receiveSiloInvoiceEntry(payload, userId = 1) {
    const { folio, silo_id, quantity_kg, unit_cost, supplier_id, lot_number, notes } = payload;

    if (!folio || !folio.trim()) {
      const err = new Error('El folio de la factura es obligatorio para registrar el ingreso al Silo.');
      err.statusCode = 400;
      throw err;
    }

    const qty = Number(quantity_kg);
    if (isNaN(qty) || qty <= 0) {
      const err = new Error('La cantidad de kilos a ingresar debe ser mayor a cero.');
      err.statusCode = 400;
      throw err;
    }

    const { Silo, Material, Tag, Supplier, Inventory, InventoryMovement, SiloReceiptLot, AuditLog } = require('../../database/models');

    return await sequelize.transaction(async (t) => {
      const silo = await Silo.findByPk(silo_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!silo) {
        const err = new Error(`Silo #${silo_id} no encontrado.`);
        err.statusCode = 404;
        throw err;
      }
      if (!silo.is_active) {
        throw Object.assign(new Error(`El Silo ${silo.code} está inactivo y no puede recibir material.`), { statusCode: 400 });
      }

      const allowedTag = await Tag.findByPk(silo.material_tag_id, { transaction: t });
      if (!allowedTag || !allowedTag.is_active) {
        throw Object.assign(new Error(`El Silo ${silo.code} no tiene una etiqueta activa configurada.`), { statusCode: 400 });
      }
      const receivedMaterialId = Number(payload.material_id || 0);
      let material = receivedMaterialId ? await Material.findByPk(receivedMaterialId, { transaction: t }) : null;
      if (!material && silo.material_tag_id && typeof allowedTag.getMaterials === 'function') {
        const taggedMaterials = await allowedTag.getMaterials({ where: { is_active: true }, limit: 1, transaction: t });
        material = taggedMaterials?.[0] || null;
      }
      if (!material) {
        throw Object.assign(new Error('Selecciona el material de polipropileno recibido.'), { statusCode: 400 });
      }
      const supplierId = Number(supplier_id);
      const supplier = Number.isInteger(supplierId) && supplierId > 0
        ? await Supplier.findByPk(supplierId, { transaction: t })
        : null;
      if (!supplier || !supplier.is_active) {
        throw Object.assign(new Error('Selecciona un proveedor activo del catálogo.'), { statusCode: 400 });
      }
      if (material && receivedMaterialId) {
        const materialTags = await material.getTags({ attributes: ['id', 'name'], transaction: t });
        if (!materialTags.some((tag) => Number(tag.id) === Number(silo.material_tag_id))) {
          throw Object.assign(new Error(`El material no tiene la etiqueta "${allowedTag?.name || 'configurada en el silo'}" requerida para ingresar a ${silo.code}.`), { statusCode: 400 });
        }
      }
      const initialStock = Number(silo.current_stock_kg);
      const maxCap = Number(silo.capacity_kg);
      const finalStock = Number((initialStock + qty).toFixed(3));

      if (finalStock > maxCap) {
        const err = new Error(`Capacidad excedida: El Silo ${silo.name} tiene capacidad máxima de ${maxCap} kg. Stock actual: ${initialStock} kg, intentando sumar ${qty} kg.`);
        err.statusCode = 400;
        throw err;
      }

      const incomingUnitCost = unit_cost == null || unit_cost === '' ? null : Number(unit_cost);
      if (incomingUnitCost !== null && (!Number.isFinite(incomingUnitCost) || incomingUnitCost <= 0)) {
        throw Object.assign(new Error('El costo unitario debe ser un número mayor a cero.'), { statusCode: 400 });
      }
      const currency = String(payload.currency || 'MXN').toUpperCase();
      if (!['MXN', 'USD'].includes(currency)) {
        throw Object.assign(new Error('La moneda de la factura debe ser MXN o USD.'), { statusCode: 400 });
      }
      if (incomingUnitCost === null) {
        throw Object.assign(new Error('El costo unitario de la factura es obligatorio.'), { statusCode: 400 });
      }
      const exchangeRateService = require('../warehouse/exchangeRate.service');
      const invoiceDate = String(payload.invoice_date || exchangeRateService.localDate());
      const exchange = await exchangeRateService.getUsdMxnRate(invoiceDate);
      const unitCostMxn = Number((currency === 'USD' ? incomingUnitCost * exchange.rate : incomingUnitCost).toFixed(6));
      const unitCostUsd = Number((currency === 'USD' ? incomingUnitCost : incomingUnitCost / exchange.rate).toFixed(6));
      if (unitCostMxn !== null && finalStock > 0) {
        const oldCost = Number(silo.unit_cost || 0);
        silo.unit_cost = Number(((initialStock * oldCost + qty * unitCostMxn) / finalStock).toFixed(6));
      }
      silo.current_stock_kg = finalStock;
      if (lot_number) {
        const lotNumbers = [...new Set([...(initialStock > 0 ? String(silo.current_lot_number || '').split(',').map((value) => value.trim()).filter(Boolean) : []), lot_number.trim()])];
        silo.current_lot_number = lotNumbers.join(', ').slice(0, 100);
      }
      await silo.save({ transaction: t });

      const siloReceiptAudit = await AuditLog.create({
        action: 'SILO_INVOICE_RECEPTION',
        entity_type: 'SILO',
        entity_id: silo.id.toString(),
        module: 'EXTRUSION_SILOS',
        user_id: userId,
        description: `Ingreso directo por Factura ${folio}: ${qty} kg de PP en Silo ${silo.code}.`,
        before_data: { current_stock_kg: initialStock },
        after_data: { current_stock_kg: finalStock, current_lot_number: silo.current_lot_number, material_id: material?.id || null, material_tag_id: allowedTag.id },
        metadata: {
          folio,
          supplier_id: supplier.id,
          supplier_name: supplier.name,
          material_id: material?.id || null,
          material_name: material?.name || allowedTag.name,
          material_tag_id: allowedTag.id,
          material_tag_name: allowedTag.name,
          matches_silo_material_tag: true,
          quantity_kg: qty,
          invoice_date: invoiceDate,
          invoice_currency: currency,
          invoice_unit_cost: incomingUnitCost,
          invoice_unit_cost_mxn: unitCostMxn,
          invoice_unit_cost_usd: unitCostUsd,
          exchange_rate_mxn_per_usd: exchange.rate,
          exchange_rate_date: exchange.date,
          exchange_rate_source: exchange.source,
          unit_cost_mxn_per_kg: unitCostMxn,
          unit_cost_usd_per_kg: unitCostUsd,
          converted_total_mxn: Number((qty * unitCostMxn).toFixed(2)),
          silo_average_unit_cost_mxn: silo.unit_cost,
        }
      }, { transaction: t });

      const [receiptInventory] = await Inventory.findOrCreate({
        where: { material_id: material.id },
        defaults: { material_id: material.id, amount: 0 },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const sourceReference = `${String(folio).slice(0, 105)}#1`;
      const receiptMovement = await InventoryMovement.create({
        inventory_id: receiptInventory.id,
        type: 'SILO_ENTRY',
        quantity_change: qty,
        performed_by: userId || 1,
        notes: `Recepción de PP en custodia de Almacén; factura ${folio}; silo ${silo.code}.`,
        unit_cost: unitCostMxn,
        total_cost: Number((qty * unitCostMxn).toFixed(6)),
        silo_id: silo.id,
        source_audit_log_id: siloReceiptAudit.id,
        source_reference: sourceReference,
      }, { transaction: t });
      const receiptLot = await SiloReceiptLot.create({
        silo_id: silo.id,
        inventory_id: receiptInventory.id,
        material_id: material.id,
        supplier_id: supplier.id,
        source_inventory_movement_id: receiptMovement.id,
        source_audit_log_id: siloReceiptAudit.id,
        source_reference: sourceReference,
        invoice_folio: String(folio).slice(0, 120),
        invoice_date: invoiceDate,
        received_at: new Date(),
        lot_kind: 'INVOICE',
        quantity_received_kg: qty,
        remaining_quantity_kg: qty,
        invoice_currency: currency,
        invoice_unit_cost: incomingUnitCost,
        unit_cost_mxn: unitCostMxn,
        unit_cost_usd: unitCostUsd,
        exchange_rate_mxn_per_usd: exchange.rate,
        exchange_rate_date: exchange.date,
        exchange_rate_source: exchange.source,
        notes: notes || lot_number || null,
      }, { transaction: t });
      receiptMovement.source_silo_receipt_lot_id = receiptLot.id;
      await receiptMovement.save({ transaction: t });

      return {
        message: `Ingreso de ${qty} kg de Polipropileno registrado exitosamente en Silo ${silo.code} (Factura: ${folio}).`,
        silo: {
          id: silo.id,
          code: silo.code,
          name: silo.name,
          initial_stock_kg: initialStock,
          added_kg: qty,
          current_stock_kg: finalStock,
          current_lot_number: silo.current_lot_number,
          current_lot_type: null,
          unit_cost: Number(silo.unit_cost),
          invoice_currency: currency,
          invoice_unit_cost: incomingUnitCost,
          invoice_date: invoiceDate,
          invoice_unit_cost_mxn: unitCostMxn,
          invoice_unit_cost_usd: unitCostUsd,
          exchange_rate_mxn_per_usd: exchange.rate,
          exchange_rate_date: exchange.date,
          unit_cost_mxn_per_kg: unitCostMxn,
          converted_total_mxn: Number((qty * unitCostMxn).toFixed(2)),
          fifo_receipt_lot_id: receiptLot.id,
        }
      };
    });
  }
}

module.exports = new ExtrusionService();


