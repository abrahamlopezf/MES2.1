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


class ExtrusionOutputService {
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

    const { PtiRack, QrCode, Material, Formula, FormulaIngredient, ExtruderQueue, Extruder, Lote, ProcessPreparation, ExtrusionProductionEntry, ExtrusionScrapLog, Area, PtiProduct } = require('../../../database/models');
    const consumptionService = require('../services/consumption.service');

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
      const { validatePtiDestination } = require('../services/ptiDestinationRules');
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
        const { ExtrusionScrapLog } = require('../../../database/models');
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

  async createPtiRack({ virgin_qr_code, max_capacity = 100, unit_price = 0, unit_weight_kg = null, userId, userAreaName }) {
    const { PtiRack, QrCode, Area, TraceableItem, TraceabilityEvent } = require('../../../database/models');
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
    const { PtiRack, PtiProduct, AuditLog } = require('../../../database/models');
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
    const { PtiRack, Material } = require('../../../database/models');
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
    const { PtiRack, Material, PtiProduct, Formula } = require('../../../database/models');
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

  async adjustProductionEntry({ production_entry_id, pieces, net_weight_kg, correction_reason, shift_session_id, userId }) {
    const correctedPieces = Number(pieces);
    const correctedWeight = Number(net_weight_kg);
    if (!Number.isInteger(correctedPieces) || correctedPieces <= 0 || !Number.isFinite(correctedWeight) || correctedWeight <= 0 || !correction_reason?.trim()) {
      throw Object.assign(new Error('Piezas y peso deben ser mayores a cero y el ajuste requiere motivo.'), { statusCode: 400 });
    }
    const { ExtrusionProductionEntry, ExtrusionProductionAdjustment, ProcessPreparation, ExtruderQueue } = require('../../../database/models');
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

}

const methods = {};
for (const key of Object.getOwnPropertyNames(ExtrusionOutputService.prototype)) {
  if (key !== 'constructor') methods[key] = ExtrusionOutputService.prototype[key];
}

module.exports = methods;
