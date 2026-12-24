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


class ExtrusionQueueService {
  async switchQueuePriority({ extruder_id, target_queue_id, queue_id, scanned_qr, prioritize_formula_id, purge_percentage, purge_weight_kg, remnant_weight_kg, scrap_items = [], shift_code, shift_session_id, notes, remaining_mix_disposition, userId }) {
    const targetId = Number(target_queue_id || queue_id);
    if (!targetId) {
      const error = new Error('ID de la mezcla en cola a priorizar es obligatorio.');
      error.statusCode = 400;
      throw error;
    }

    const { ExtruderQueue, Formula, FormulaIngredient, Material, ExtrusionScrapLog, ExtrusionTransition, Extruder, PtiProduct, Lote, ProcessPreparation } = require('../../../database/models');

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
      await assertFormulaAllowedOnExtruder(formula, machineId, require('../../../database/models'), t, { existingQueueId: targetQueue.id });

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
        const { validateTransitionWeighings } = require('../services/shiftPolicy');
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
      const { TraceableItem } = require('../../../database/models');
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
    const { QrCode, TraceableItem } = require('../../../database/models');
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
    const { QrCode, TraceabilityEvent } = require('../../../database/models');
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
      const { ExtruderQueue } = require('../../../database/models');
      const siblings = await ExtruderQueue.count({ where: { process_preparation_id: preparation.id }, transaction });
      if (siblings > 1) return { completed: false, reason: 'PREPARATION_HAS_OTHER_CONTAINERS' };
    }
    const remainingKg = containerTraceable
      ? Number(containerTraceable.quantity_current)
      : preparation?.remaining_quantity_kg == null ? null : Number(preparation.remaining_quantity_kg);
    if (remainingKg == null || remainingKg > 0.001) return { completed: false, reason: 'MIX_REMAINS' };

    const { Op } = require('sequelize');
    const { ExtrusionScrapLog } = require('../../../database/models');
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

    const { ExtruderQueue } = require('../../../database/models');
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


  async getExtruderQueues({ actor, activeShiftSession } = {}) {
    const { Extruder, Silo, ExtruderQueue, Formula, FormulaIngredient, Material, ProcessPreparation, QrCode, TraceableItem, PtiProduct } = require('../../../database/models');
    const models = require('../../../database/models');
    const {
      evaluateQueueSwitchCapability,
      evaluateQueueTransferCapability,
    } = require('../rules/queueSwitchCapability');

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
    const { Extruder, ExtruderQueue, Formula, ProcessFormula, QrCode, TraceableItem, ExtrusionProductionEntry } = require('../../../database/models');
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
      await assertFormulaAllowedOnExtruder(formula, targetMachineId, require('../../../database/models'), transaction);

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
    const { Material } = require('../../../database/models');
    return Material.findAll({ where: { is_active: true }, attributes: ['id', 'name'], order: [['name', 'ASC']] });
  }

  async getPurgeMaterialLots(materialId) {
    const { Material, Lote } = require('../../../database/models');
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
    const { Extruder, ExtruderFormula, ExtruderQueue, Formula, FormulaIngredient, Material, ProcessPreparation, QrCode, TraceableItem, PtiProduct } = require('../../../database/models');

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

    await assertFormulaAllowedOnExtruder(formula, machineId, require('../../../database/models'), transaction);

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

  async splitMixtureContainers({ parent_mixture_qr, containers, notes, userId }) {
    if (!parent_mixture_qr || !Array.isArray(containers) || containers.length < 2) {
      const error = new Error('Debes proporcionar el código QR de la mezcla padre y al menos 2 contenedores.');
      error.statusCode = 400;
      throw error;
    }

    const { QrCode, QrBatch, ProcessPreparation, ProcessPreparationInput, TraceabilityEvent } = require('../../../database/models');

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
    const { ExtruderQueue } = require('../../../database/models');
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
}

const methods = {};
for (const key of Object.getOwnPropertyNames(ExtrusionQueueService.prototype)) {
  if (key !== 'constructor') methods[key] = ExtrusionQueueService.prototype[key];
}

module.exports = methods;
