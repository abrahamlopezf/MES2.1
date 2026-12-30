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


class ExtrusionShiftService {
  async getExtrusionShiftActivity({ shift_date, shift_code, extruder_id, shift_session_id }, options = {}) {
    const transaction = options.transaction;
    const transactionOptions = transaction ? { transaction } : {};
    const { Extruder, ExtruderQueue, Formula, ExtrusionProductionEntry, ExtrusionTransition, ExtrusionShiftMixtureHandoff, ProcessPreparation, ExtrusionShiftSession, TraceabilityEvent } = require('../../../database/models');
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
    const { PtiProduct } = require('../../../database/models');
    const productionWithPti = production.length ? await ExtrusionProductionEntry.findAll({
      where: { id: production.map((row) => row.id) },
      attributes: ['id', 'extruder_id', 'pti_product_id', 'pieces', 'net_weight_kg', 'standard_unit_weight_kg'],
      include: [{ model: PtiProduct, as: 'ptiProduct', attributes: ['id', 'code', 'name'], required: false }],
      ...transactionOptions,
    }) : [];
    const { filterQualifyingShiftQueues } = require('../services/shiftPolicy');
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
    const { ExtrusionShiftSession, ExtrusionShiftClosure, ExtrusionShiftMixtureHandoff, ProcessPreparation, Area, User, Extruder, Formula } = require('../../../database/models');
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
    const { SystemSetting, ExtrusionShiftSession, ExtrusionShiftClosure } = require('../../../database/models');
    const { normalizeShiftSchedule } = require('../services/shiftPolicy');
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
    const { SystemSetting, ExtrusionShiftSession, ExtrusionShiftClosure } = require('../../../database/models');
    const { normalizeShiftSchedule } = require('../services/shiftPolicy');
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
    const { ExtrusionShiftSession, User } = require('../../../database/models');
    const { isExtrusionShiftExpired, getShiftDurationMs, getShiftEntrySuggestion, getShiftHandoffSuggestion } = require('../services/shiftPolicy');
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
          ? await require('../../../database/models').SystemSetting.findByPk('extrusion.shift_schedule_pending', {
            // Schedule writers share the shift-entry advisory lock above.
            // This projection must not require UPDATE on system_settings.
            attributes: ['key', 'value'], transaction,
          })
          : null;
        let handoffSchedule = schedule;
        if (handoffScheduleSetting) {
          const { normalizeShiftSchedule } = require('../services/shiftPolicy');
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

      const pendingScheduleSetting = await require('../../../database/models').SystemSetting.findByPk('extrusion.shift_schedule_pending', {
        // The shared shift-entry advisory lock already serializes schedule
        // writers and first-entry readers. Keep this lookup read-only: the
        // runtime intentionally has no UPDATE privilege on system_settings.
        attributes: ['key', 'value'], transaction,
      });
      if (pendingScheduleSetting) {
        const { normalizeShiftSchedule } = require('../services/shiftPolicy');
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
        const activeSetting = await require('../../../database/models').SystemSetting.findByPk('extrusion.shift_schedule', { transaction, lock: transaction.LOCK.UPDATE });
        if (activeSetting) {
          activeSetting.value = JSON.stringify(schedule);
          activeSetting.updated_by = Number(user.id) || null;
          await activeSetting.save({ transaction });
        } else {
          await require('../../../database/models').SystemSetting.create({ key: 'extrusion.shift_schedule', value: JSON.stringify(schedule), updated_by: Number(user.id) || null }, { transaction });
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
    const { isExtrusionShiftExpired, getShiftDurationMs } = require('../services/shiftPolicy');
    const { ExtrusionShiftSession, User } = require('../../../database/models');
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
    const { getShiftQueueHandoffMode } = require('../services/shiftPolicy');
    const { ExtruderQueue, ProcessPreparation, Extruder, Formula } = require('../../../database/models');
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
    const { ExtruderQueue, ExtrusionProductionEntry, ExtrusionScrapLog, ExtrusionTransition, ExtrusionShiftMixtureHandoff, ProcessPreparation, ProcessPreparationInput, PtiProduct, Extruder, Formula } = require('../../../database/models');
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
    const closures = usedMachines.length ? await require('../../../database/models').ExtrusionShiftClosure.findAll({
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
      racks_in_custody: await require('../../../database/models').PtiRack.count({ col: 'custody_shift_session_id', where: { custody_shift_session_id: session.id }, ...common }),
      pending_extruder_closures: usedMachines.filter((machine) => !closedMachineIds.has(Number(machine.id))).map((machine) => machine.name || machine.code),
      opened_at: since,
      closed_at: until,
    };
  }

  async openExtrusionShiftSession({ shift_date, shift_code, confirm_carryover = false, confirm_active_mixture = false, user }) {
    const { validateExtrusionShift, normalizeShiftSchedule, getScheduleShifts, getShiftHandoffSuggestion, getShiftEntrySuggestion, isShiftStartReached } = require('../services/shiftPolicy');
    const role = String(user?.role?.code || user?.role?.name || user?.role || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (!['SUPERVISOR_EXTRUSION', 'SUPERVISOR_DE_EXTRUSION'].includes(role)) throw Object.assign(new Error('Solo un Supervisor de Extrusión puede iniciar y quedar como responsable del turno.'), { statusCode: 403 });
    const currentSchedule = await this.getExtrusionShiftSchedule({ includeNextCode: false });
    const { ExtrusionShiftSession } = require('../../../database/models');
    const now = new Date();
    const todayParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now).reduce((parts, part) => ({ ...parts, [part.type]: part.value }), {});
    const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
    const duplicate = await ExtrusionShiftSession.findOne({ where: { shift_date, shift_code: String(shift_code).trim() } });
    if (duplicate) throw Object.assign(new Error('Ya existe un registro operativo para esa fecha y turno. Verifica fecha/turno o solicita una corrección administrativa.'), { statusCode: 409 });
    const { ExtrusionShiftClosure } = require('../../../database/models');
    if (await ExtrusionShiftClosure.count({ col: 'id', where: { shift_date, shift_code: String(shift_code).trim() } })) {
      throw Object.assign(new Error('Ese turno ya tiene conciliaciones históricas de merma. No puede volver a abrirse con el mismo código y fecha.'), { statusCode: 409 });
    }
    return sequelize.transaction(async (transaction) => {
      const { ExtruderQueue, ExtrusionShiftMixtureHandoff, TraceabilityEvent, QrCode, PtiRack, SystemSetting } = require('../../../database/models');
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
        const preparation = !tracked && queue.process_preparation_id ? await require('../../../database/models').ProcessPreparation.findByPk(queue.process_preparation_id, {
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
        const preparation = !tracked && queue.process_preparation_id ? await require('../../../database/models').ProcessPreparation.findByPk(queue.process_preparation_id, {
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
    const { ExtrusionShiftSession, ExtrusionShiftClosure } = require('../../../database/models');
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
      const { ExtruderQueue } = require('../../../database/models');
      const pausedQueues = await ExtruderQueue.findAll({
        where: { shift_session_id: session.id, status: 'PAUSADA' },
        attributes: ['consumption_order_qr_id', 'process_preparation_id'],
        transaction, lock: transaction.LOCK.UPDATE,
      });
      for (const queue of pausedQueues) {
        const tracked = await this.getPreparedMixTraceableItem(queue.consumption_order_qr_id, transaction, true);
        const preparation = !tracked && queue.process_preparation_id ? await require('../../../database/models').ProcessPreparation.findByPk(queue.process_preparation_id, {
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
      await require('../../../database/models').PtiRack.update({ custody_shift_session_id: null }, { where: { custody_shift_session_id: session.id }, transaction });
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
    const { Extruder, ExtruderQueue, ExtrusionScrapLog, ExtrusionShiftClosure, ExtrusionTransition, ExtrusionProductionEntry, ExtrusionShiftSession } = require('../../../database/models');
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
          const { ExtrusionScrapLog: ScrapLog } = require('../../../database/models');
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
          const { ExtrusionScrapLog: ScrapLog } = require('../../../database/models');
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
          const { ExtrusionScrapAdjustment } = require('../../../database/models');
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
        const { ExtrusionShiftMixtureHandoff } = require('../../../database/models');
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
            ? await require('../../../database/models').ProcessPreparation.findByPk(queue.process_preparation_id, {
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
        const { ProcessPreparation } = require('../../../database/models');
        const prep = queue.process_preparation_id ? await ProcessPreparation.findByPk(queue.process_preparation_id, { transaction, lock: transaction.LOCK.UPDATE }) : null;
        const tracked = await this.getPreparedMixTraceableItem(qr, transaction, true);
        await this.completeQueueIfDepleted(queue, prep, tracked, transaction, userId);
      }
      return closure;
    });
  }

}

const methods = {};
for (const key of Object.getOwnPropertyNames(ExtrusionShiftService.prototype)) {
  if (key !== 'constructor') methods[key] = ExtrusionShiftService.prototype[key];
}

module.exports = methods;
