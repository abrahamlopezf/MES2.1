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


class ExtrusionScrapValuationService {
  async getExtrusionValuation({ cost_index = 1.15 } = {}) {
    const { ExtruderQueue, Formula, FormulaIngredient, Material, PtiRack, PtiProduct, Lote, ProcessPreparation, Silo } = require('../../../database/models');
    const factor = Number(cost_index) || 1.15;
    const consumptionService = require('../services/consumption.service');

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
    const { Lote } = require('../../../database/models');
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
    const { Formula, FormulaIngredient, Material, PtiProduct, Tag } = require('../../../database/models');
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

    const { Extruder, ExtrusionScrapLog, ExtruderQueue, ProcessPreparation, Lote } = require('../../../database/models');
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
    const { ExtrusionScrapLog, ExtrusionScrapAdjustment, ExtruderQueue, ProcessPreparation, Lote } = require('../../../database/models');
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
    const { ExtruderQueue } = require('../../../database/models');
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
    const { ProcessPreparation } = require('../../../database/models');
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
    const { ExtruderQueue, ProcessPreparation, Lote } = require('../../../database/models');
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


  async getExtrusionWip({ includeFinancials = false } = {}) {
    const { WipInventory, Material, Lote, QrCode, Location, Area, ProcessPreparation, ProcessFormula, Formula, TraceableItem, ExtruderQueue } = require('../../../database/models');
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
    const { ProcessPreparation, ExtruderQueue, TraceableItem, ExtrusionScrapLog } = require('../../../database/models');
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
    const { Area, WipInventory, Material, QrCode } = require('../../../database/models');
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
    const { ExtrusionScrapLog, ProcessPreparation, ExtruderQueue, ExtrusionProductionEntry, Formula, QrCode, TraceableItem } = require('../../../database/models');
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
    const { ExtrusionProductionEntry, ExtrusionShiftClosure, ExtrusionScrapLog } = require('../../../database/models');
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
    const { ExtrusionScrapLog, ExtrusionTransition, ExtruderQueue, Formula, PtiProduct, User, QrCode, TraceableItem, ExtrusionProductionEntry } = require('../../../database/models');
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
}

const methods = {};
for (const key of Object.getOwnPropertyNames(ExtrusionScrapValuationService.prototype)) {
  if (key !== 'constructor') methods[key] = ExtrusionScrapValuationService.prototype[key];
}

module.exports = methods;
