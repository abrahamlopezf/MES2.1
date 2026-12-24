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


class ExtrusionCatalogSilosService {
  async getFormulaDetailsById(id) {
    const { Formula, FormulaIngredient, Material, PtiProduct, Tag } = require('../../../database/models');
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
    const { Formula, Extruder, sequelize } = require('../../../database/models');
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
    const { Formula, FormulaIngredient, Material, Tag, Extruder, ExtruderQueue, sequelize } = require('../../../database/models');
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
        const { Extruder } = require('../../../database/models');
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
    const { PtiProduct, Formula, Material } = require('../../../database/models');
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
    const { PtiProduct, Formula, Material } = require('../../../database/models');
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
    const { PtiProduct, Formula, Extruder, PtiRack, AuditLog } = require('../../../database/models');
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
    const { PtiProduct, Formula, Extruder, PtiRack, AuditLog, sequelize } = require('../../../database/models');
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
    const { PtiProduct, PtiRack } = require('../../../database/models');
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
    const { Extruder, Formula, ExtruderFormula, ExtruderQueue, PtiProduct } = require('../../../database/models');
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
    const { Extruder } = require('../../../database/models');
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
    const { Extruder, ExtruderQueue } = require('../../../database/models');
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
        const { PtiProduct, PtiRack } = require('../../../database/models');
        const pendingQueues = await ExtruderQueue.count({ where: { extruder_id: machine.id, status: ['ACTIVA', 'EN_ESPERA', 'PAUSADA'] } });
        const ptiIds = await PtiProduct.findAll({ where: { extrusion_machine_id: machine.id }, attributes: ['id'] });
        const occupiedRack = ptiIds.length ? await PtiRack.findOne({ where: { current_pti_product_id: { [Op.in]: ptiIds.map((pti) => pti.id) }, current_quantity: { [Op.gt]: 0 } } }) : null;
        if (pendingQueues || occupiedRack) {
          throw Object.assign(new Error('No se puede cambiar el destino a Telares mientras haya mezclas en cola o PTI con existencia en racks. Cierra esas operaciones primero.'), { statusCode: 409 });
        }
      }
      machine.telares_subarea_code = destination;
      const { PtiProduct } = require('../../../database/models');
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
    const { sequelize, Extruder, ExtruderFormula, Formula } = require('../../../database/models');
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
    const { Silo, Material, Tag, SiloReceiptLot } = require('../../../database/models');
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

    const { Silo, Material, Tag } = require('../../../database/models');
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
    const { Silo, Material, Tag } = require('../../../database/models');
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
    const { Silo, Material, Tag } = require('../../../database/models');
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

    const { Silo, Material, Tag, Supplier, Inventory, InventoryMovement, SiloReceiptLot, AuditLog } = require('../../../database/models');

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
      const exchangeRateService = require('../../warehouse/exchangeRate.service');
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

const methods = {};
for (const key of Object.getOwnPropertyNames(ExtrusionCatalogSilosService.prototype)) {
  if (key !== 'constructor') methods[key] = ExtrusionCatalogSilosService.prototype[key];
}

module.exports = methods;
