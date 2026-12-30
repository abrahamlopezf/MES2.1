'use strict';

const { Op } = require('sequelize');
const { createHash } = require('node:crypto');
const bcrypt = require('bcrypt');
const { getCdmxDateString, getCdmxShift, nowCdmx } = require('../../../utils/timezone');
const { isSupervisor, canViewCosts, getUserAreaCode } = require('../../../shared/security/accessRules');
const normalizeViajeroQr = require('../../../shared/utils/normalizeViajeroQr');
const {
  normalizeStageName,
  normalizeProductionRoute,
  validateOperatorMeterCoverage,
  validateOutputMeasures,
  validateOperatorWeightCoverage,
  estimateBomFabricWeightKg,
  getTelaresPtiCatalogQr,
  assertPtiIncludedInBom,
  assertRouteAllowedByCatalog,
} = require('../productionRules');
const {
  sequelize,
  Loom,
  ProductionBom,
  ProductionBomItem,
  LoomRun,
  TelaresScrapLog,
  ViajeroRoll,
  ViajeroRollOperatorSegment,
  ViajeroRoutingLog,
  LoomBackflushConsumption,
  PtiRack,
  PtiProduct,
  Formula,
  Material,
  User,
  Role,
  Area,
  Subarea,
  WipInventory,
  LoomPtiWip,
  SystemSetting,
  QrCode,
  TraceableItem,
  TraceabilityMovement,
  TraceabilityEvent,
  AuditLog,
  Notification,
  ExtrusionProductionEntry,
  ProcessPreparation,
  ProcessPreparationInput,
  Lote,
  Silo,
  Extruder,
} = require('../../../database/models');
const {
  calculateSpoolNetWeightKg,
  normalizeRackTransfers,
  resolvePtiWeightProfile,
  splitSpoolsByDestination,
} = require('../../extrusion/rules/ptiWeightProfile');

const DIRECT_EXTRUSION_PTI_ROUTES = new Set(['CORTE_BANDA', 'CORTE_CINTA', 'ALMACEN', 'VENTA']);
const isDirectExtrusionPtiRoute = (rack) => {
  const route = String(rack?.destination_route || '').trim().toUpperCase();
  return Boolean(route) && DIRECT_EXTRUSION_PTI_ROUTES.has(route);
};
const getExpectedPtiTelaresRoute = (ptiProduct) => {
  const configured = String(ptiProduct?.telares_subarea_code || '').toUpperCase();
  if (configured === 'TELARES_BANDA' || configured === 'TELARES_ROLLO') return configured;
  if (configured === 'NO_APLICA') return null;
  const legacyMachineNumber = Number(ptiProduct?.extrusion_machine_number);
  if (legacyMachineNumber === 1) return 'TELARES_BANDA';
  if ([2, 4, 5].includes(legacyMachineNumber)) return 'TELARES_ROLLO';
  return null;
};
const assertRackAuthorizedForTelares = (rack, ptiProduct) => {
  const expectedRoute = getExpectedPtiTelaresRoute(ptiProduct);
  if (!expectedRoute) throw Object.assign(new Error(`El PTI ${ptiProduct?.code || ''} no está configurado para abastecer Telares.`), { statusCode: 409, code: 'PTI_NOT_ASSIGNED_TO_TELARES' });
  if (rack?.destination_route && rack.destination_route !== expectedRoute) {
    throw Object.assign(
      new Error(`El rack ${rack.rack_code} está reservado para ${rack.destination_route}; no puede consumirse en ${expectedRoute}.`),
      { statusCode: 409, code: 'PTI_TELARES_ROUTE_MISMATCH' },
    );
  }
};
const isRackAuthorizedForTelares = (rack) => {
  const ptiProduct = rack?.currentPtiProduct;
  if (!ptiProduct || isDirectExtrusionPtiRoute(rack)) return false;
  const expectedRoute = getExpectedPtiTelaresRoute(ptiProduct);
  return Boolean(expectedRoute) && (!rack.destination_route || rack.destination_route === expectedRoute);
};


class TelaresViajeroService {
  async getRecentViajeroRolls({ loom_id, shift_number, product_kind, status, search, limit = 30 } = {}, currentUser = null) {
    const allowCosts = canViewCosts(currentUser);
    const where = { is_active: true };
    if (loom_id && Number(loom_id) > 0) where.loom_id = Number(loom_id);
    if (shift_number && Number(shift_number) > 0) where.shift_number = Number(shift_number);
    if (product_kind) where.product_kind = String(product_kind).trim().toUpperCase();
    if (status) where.status = String(status).trim().toUpperCase();
    if (search && String(search).trim()) {
      const term = `%${String(search).trim()}%`;
      where[Op.or] = [
        { roll_code: { [Op.iLike]: term } },
        { qr_code: { [Op.iLike]: term } },
        { output_product_name: { [Op.iLike]: term } },
        { operator_nomina: { [Op.iLike]: term } },
      ];
    }

    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
    const rolls = await ViajeroRoll.findAll({
      where,
      include: [
        { model: Loom, as: 'loom', include: [{ model: Subarea, as: 'subarea', attributes: ['id', 'name', 'nomenclature'] }] },
        { model: ProductionBom, as: 'bom' },
        { model: LoomRun, as: 'run', attributes: ['id', 'folio', 'shift', 'status'] },
        { model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'username', 'numero_nomina'] },
        { model: User, as: 'shiftSupervisor', attributes: ['id', 'first_name', 'last_name', 'username', 'numero_nomina'] },
        {
          model: ViajeroRollOperatorSegment,
          as: 'operatorSegments',
          include: [{ model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'username', 'numero_nomina'] }],
        },
      ],
      order: [['created_at', 'DESC'], ['id', 'DESC']],
      limit: safeLimit,
    });

    return rolls.map((roll) => {
      const plain = roll.toJSON();
      if (!allowCosts) {
        delete plain.calculated_roll_cost;
        delete plain.cost_transformation_index;
        delete plain.cost_data_complete;
        if (plain.bom) delete plain.bom.cost_transformation_index;
      }
      return plain;
    });
  }


  async validateViajeroScan({ qr_code, area_name, operator_id }, transaction = null) {
    const clean = normalizeViajeroQr(qr_code);
    const targetArea = normalizeStageName(area_name);
    if (!targetArea) {
      return {
        is_allowed: false,
        error_code: 'AREA_REQUIRED',
        message: 'Indica el área destino para validar el ruteo del rollo.',
      };
    }
    const roll = await ViajeroRoll.findOne({
      where: {
        [Op.or]: [
          { qr_code: clean },
          { roll_code: clean },
          { qr_code: `VIAJERO-${clean}` },
          { roll_code: clean.replace(/^VIAJERO-/, '') },
        ],
        is_active: true,
      },
      include: [
        { model: Loom, as: 'loom' },
        { model: ProductionBom, as: 'bom' },
      ],
      ...(transaction ? {
        transaction,
        lock: { level: transaction.LOCK.UPDATE, of: ViajeroRoll },
      } : {}),
    });

    if (!roll) {
      return {
        is_allowed: false,
        error_code: 'ROLL_NOT_FOUND',
        message: `El código QR '${qr_code}' no corresponde a ningún Rollo Viajero registrado.`,
      };
    }

    const rawRoute = roll.route || [];
    const productKind = String(roll.product_kind || roll.bom?.product_kind || 'ROLLO_TELA').trim().toUpperCase();
    let route;

    try {
      route = this.normalizeProductionRoute(rawRoute, productKind);
    } catch (routeError) {
      return {
        is_allowed: false,
        error_code: routeError.code || 'INVALID_ROLL_ROUTE',
        roll: { roll_code: roll.roll_code, qr_code: roll.qr_code, route: rawRoute, current_stage: roll.current_stage, next_allowed_stage: roll.next_allowed_stage },
        message: `⛔ La ruta registrada para ${roll.roll_code} no es válida: ${routeError.message} Solicita corregirla antes de continuar.`,
      };
    }

    if (!route.includes(targetArea)) {
      await ViajeroRoutingLog.create({
        viajero_roll_id: roll.id,
        from_stage: roll.current_stage,
        to_stage: targetArea,
        operator_id: operator_id || null,
        action: 'BLOQUEO_RUTEO_INVALIDO',
        notes: `Intento de escaneo no autorizado en ${targetArea}. Ruta oficial: ${route.join(' -> ')}`,
      }, transaction ? { transaction } : {});

      return {
        is_allowed: false,
        error_code: 'AREA_NOT_IN_ROUTE',
        roll: {
          roll_code: roll.roll_code,
          qr_code: roll.qr_code,
          route,
          current_stage: roll.current_stage,
          next_allowed_stage: roll.next_allowed_stage,
        },
        message: `⛔ ACCESO DENEGADO: Este rollo (${roll.roll_code}) no tiene configurado el paso por ${targetArea}. Su siguiente estación requerida es: ${roll.next_allowed_stage}.`,
      };
    }

    if (roll.next_allowed_stage !== targetArea) {
      await ViajeroRoutingLog.create({
        viajero_roll_id: roll.id,
        from_stage: roll.current_stage,
        to_stage: targetArea,
        operator_id: operator_id || null,
        action: 'BLOQUEO_RUTEO_INVALIDO',
        notes: `Intento de salto de etapa a ${targetArea}. Se requería antes: ${roll.next_allowed_stage}`,
      }, transaction ? { transaction } : {});

      return {
        is_allowed: false,
        error_code: 'OUT_OF_SEQUENCE',
        roll: {
          roll_code: roll.roll_code,
          qr_code: roll.qr_code,
          route,
          current_stage: roll.current_stage,
          next_allowed_stage: roll.next_allowed_stage,
        },
        message: `⛔ SECUENCIA INVÁLIDA: Este rollo debe procesarse primero en '${roll.next_allowed_stage}' antes de poder ingresar a '${targetArea}'.`,
      };
    }

    return {
      is_allowed: true,
      message: `✔ Ruteo Verificado: Rollo autorizado para procesarse en '${targetArea}'.`,
      roll: {
        id: roll.id,
        roll_code: roll.roll_code,
        qr_code: roll.qr_code,
        meters: roll.meters,
        weight_kg: roll.weight_kg,
        width_cm: roll.width_cm,
        route,
        current_stage: roll.current_stage,
        next_allowed_stage: roll.next_allowed_stage,
        bom_name: roll.bom?.name,
        loom_name: roll.loom?.name,
      },
    };
  }

  /**
   * Procesar el rollo en la estación destino y avanzar la ruta
   */
  async processViajeroStage({ qr_code, target_stage, operator_id, meters_in, meters_out, weight_in_kg, weight_out_kg, notes }) {
    const t = await sequelize.transaction();
    try {
      const normalizedTarget = String(target_stage || '').trim().toUpperCase();
      const validation = await this.validateViajeroScan({ qr_code, area_name: normalizedTarget, operator_id }, t);
      if (!validation.is_allowed) {
        throw Object.assign(new Error(validation.message), { statusCode: 409, code: validation.error_code });
      }

      const clean = normalizeViajeroQr(qr_code);
      const roll = await ViajeroRoll.findOne({
        where: {
          [Op.or]: [
            { qr_code: clean },
            { roll_code: clean },
            { qr_code: `VIAJERO-${clean}` },
            { roll_code: clean.replace(/^VIAJERO-/, '') },
          ],
          is_active: true,
        },
        transaction: t,
        lock: { level: t.LOCK.UPDATE, of: ViajeroRoll },
      });

      const route = roll.route;
      const currentStageIndex = route.indexOf(normalizedTarget);
      const isLastStage = currentStageIndex === route.length - 1;
      const nextStage = isLastStage ? 'TERMINADO' : route[currentStageIndex + 1];

      const now = new Date();
      const history = Array.isArray(roll.stages_history) ? [...roll.stages_history] : [];
      history.push({
        stage: normalizedTarget,
        action: isLastStage ? 'PROCESO_FINALIZADO_TERMINADO' : 'PROCESO_COMPLETADO',
        meters_in: meters_in || roll.meters,
        meters_out: meters_out || roll.meters,
        weight_in_kg: weight_in_kg || roll.weight_kg,
        weight_out_kg: weight_out_kg || roll.weight_kg,
        timestamp: now.toISOString(),
        operator_id,
        notes,
      });

      await roll.update(
        {
          current_stage: normalizedTarget,
          next_allowed_stage: nextStage,
          stages_history: history,
          status: isLastStage ? 'TRANSFORMADO' : 'DISPONIBLE',
          meters: meters_out || roll.meters,
          weight_kg: weight_out_kg || roll.weight_kg,
        },
        { transaction: t }
      );

      const areaMap = {
        TELARES: 3,
        LAMINADO: 4,
        GLOBO: 5,
        CORTE: 6,
        CONFECCION: 7,
      };

      await ViajeroRoutingLog.create(
        {
          viajero_roll_id: roll.id,
          from_stage: roll.current_stage,
          to_stage: normalizedTarget,
          area_id: areaMap[normalizedTarget] || null,
          operator_id,
          action: 'PROCESO_FINALIZADO',
          meters_in: meters_in || roll.meters,
          meters_out: meters_out || roll.meters,
          weight_in_kg: weight_in_kg || roll.weight_kg,
          weight_out_kg: weight_out_kg || roll.weight_kg,
          notes: notes || `Etapa ${normalizedTarget} completada con éxito`,
        },
        { transaction: t }
      );

      await t.commit();
      return {
        success: true,
        message: `Etapa ${normalizedTarget} completada. El rollo ahora debe avanzar a: ${nextStage}.`,
        roll,
      };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  /**
   * Obtener detalle completo de un Rollo Viajero (Trazabilidad Genética Completa desde Almacén hasta Tejido + Costos)
   */
  async getViajeroDetails(code, currentUser = null) {
    const allowCosts = canViewCosts(currentUser);
    const clean = normalizeViajeroQr(code);
    if (!clean) return null;

    const roll = await ViajeroRoll.findOne({
      where: {
        [Op.or]: [
          { qr_code: clean },
          { roll_code: clean },
          { qr_code: `VIAJERO-${clean}` },
          { roll_code: clean.replace(/^VIAJERO-/, '') },
        ],
      },
      include: [
        { model: Loom, as: 'loom', include: [{ model: Subarea, as: 'subarea' }] },
        {
          model: ProductionBom,
          as: 'bom',
          include: [{ model: ProductionBomItem, as: 'items', include: ['ptiProduct'] }],
        },
        { model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'username', 'numero_nomina'] },
        { model: User, as: 'shiftSupervisor', attributes: ['id', 'first_name', 'last_name', 'username', 'numero_nomina'] },
        {
          model: ViajeroRollOperatorSegment,
          as: 'operatorSegments',
          include: [{ model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'username', 'numero_nomina'] }],
        },
        {
          model: LoomBackflushConsumption,
          as: 'consumptions',
          include: [
            { model: PtiRack, as: 'rack' },
            { model: PtiProduct, as: 'ptiProduct' },
            { model: LoomPtiWip, as: 'sourceWipItem' },
          ],
        },
        {
          model: ViajeroRoutingLog,
          as: 'routingLogs',
          include: [{ model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'numero_nomina'] }],
        },
      ],
    });

    if (!roll) return null;

    // Obtener genealogía hacia atrás (Extrusión -> Silos / Materias Primas)
    const exactEntryIds = [...new Set((roll.consumptions || []).map((c) => c.sourceWipItem?.source_production_entry_id).filter(Boolean).map(Number))];
    let extrusionEntries = [];
    if (exactEntryIds.length) {
      extrusionEntries = await ExtrusionProductionEntry.findAll({
          where: { id: exactEntryIds },
          include: [
            { model: Extruder, as: 'extruder' },
            { model: PtiProduct, as: 'ptiProduct' },
            {
              model: ProcessPreparation,
              as: 'preparation',
              attributes: ['id', 'folio', 'formula_id', 'formula_snapshot', 'cost_index_snapshot', 'material_cost_snapshot', 'transformed_value_snapshot', 'transformed_cost_per_kg', 'cost_valuation_status'],
              include: [{
                model: ProcessPreparationInput,
                as: 'inputs',
                attributes: ['id', 'material_id', 'quantity', 'unit', 'source_lote_id', 'source_silo_id', 'source_qr_code_id', 'source_traceable_item_id', 'source_lot_number', 'unit_cost_snapshot', 'extended_cost_snapshot'],
                include: [
                  { model: Material, as: 'material', attributes: ['id', 'name', 'internal_code'] },
                  { model: Lote, as: 'sourceLot', attributes: ['id', 'folio'] },
                  { model: Silo, as: 'sourceSilo', attributes: ['id', 'code', 'name', 'current_lot_number'] },
                  { model: QrCode, as: 'sourceQrCode', attributes: ['id', 'qr_code', 'purpose'] },
                  { model: TraceableItem, as: 'sourceTraceableItem', attributes: ['id', 'reference_folio', 'supplier_lot', 'quantity_initial', 'unit'] },
                ],
              }],
            },
          ],
          order: [['created_at', 'DESC']],
        });
    }
    const genealogyEntries = extrusionEntries.map((entry) => entry.toJSON ? entry.toJSON() : entry);
    const rawMaterials = genealogyEntries.flatMap((entry) => (entry.preparation?.inputs || []).map((input) => ({
      extrusion_entry_id: entry.id,
      mixture_qr: entry.mixture_qr,
      pti_code: entry.ptiProduct?.code || null,
      material_id: input.material_id,
      material_name: input.material?.name || input.material?.internal_code || `Material ${input.material_id}`,
      material_code: input.material?.internal_code || null,
      quantity: Number(input.quantity),
      unit: input.unit,
      source_type: input.sourceSilo ? 'SILO' : input.sourceLot ? 'LOTE_WIP' : input.sourceQrCode ? 'QR_WIP' : 'ORIGEN_NO_REGISTRADO',
      source_silo: input.sourceSilo ? {
        id: input.sourceSilo.id,
        code: input.sourceSilo.code,
        name: input.sourceSilo.name,
        lot_number: input.source_lot_number || input.sourceSilo.current_lot_number || null,
      } : null,
      source_lot: input.sourceLot ? {
        id: input.sourceLot.id,
        folio: input.source_lot_number || input.sourceLot.folio,
      } : input.source_lot_number ? { folio: input.source_lot_number } : null,
      source_qr: input.sourceQrCode?.qr_code || null,
      source_traceable_item_id: input.sourceTraceableItem?.id || input.source_traceable_item_id || null,
      source_reference: input.sourceTraceableItem?.reference_folio || input.sourceTraceableItem?.supplier_lot || null,
      unit_cost_snapshot: input.unit_cost_snapshot == null ? null : Number(input.unit_cost_snapshot),
      extended_cost_snapshot: input.extended_cost_snapshot == null ? null : Number(input.extended_cost_snapshot),
    })));
    const genealogyIsExact = exactEntryIds.length > 0 && genealogyEntries.length === exactEntryIds.length;

    const rollData = roll.toJSON();
    const rollCost = roll.cost_data_complete ? Number(roll.calculated_roll_cost || 0) : null;
    const costPerMeter = Number(roll.meters) > 0 ? rollCost / Number(roll.meters) : 0;
    const costPerKg = Number(roll.weight_kg) > 0 ? rollCost / Number(roll.weight_kg) : 0;
    const sourcePtiCost = (roll.consumptions || []).reduce((sum, row) => sum + Number(row.material_cost_mxn || 0), 0);
    const telaresTransformationCost = rollCost == null ? null : Number((rollCost - sourcePtiCost).toFixed(4));
    const completedTransformations = (roll.stages_history || [])
      .filter((entry) => String(entry.action || '').toUpperCase() === 'TRANSFORMADO'
        && !['NONE', 'TELARES'].includes(String(entry.stage || '').toUpperCase()))
      .map((entry) => {
        const transformedCost = Number(entry.new_transformed_cost);
        const costIsRecorded = entry.new_transformed_cost != null && Number.isFinite(transformedCost);
        return {
          stage: entry.stage,
          transformed_cost_mxn: costIsRecorded ? transformedCost : null,
          material_cost_mxn: entry.stage_material_cost == null ? null : Number(entry.stage_material_cost),
          transformation_index: entry.transformation_index == null ? null : Number(entry.transformation_index),
          recorded_cost_mxn: costIsRecorded ? transformedCost : null,
          cost_status: costIsRecorded ? 'REGISTRADO' : 'INCOMPLETO',
          recorded_at: entry.timestamp || null,
          notes: entry.notes || null,
        };
      });
    const completedStageNames = new Set(completedTransformations.map((entry) => String(entry.stage).toUpperCase()));
    const pendingStages = (roll.routingLogs || [])
      .filter((log) => {
        const stage = String(log.to_stage || '').toUpperCase();
        return !['NONE', 'TELARES'].includes(stage) && !completedStageNames.has(stage);
      })
      .map((log) => ({
        stage: log.to_stage,
        recorded_cost_mxn: null,
        cost_status: 'NO_REGISTRADO',
        recorded_at: log.created_at,
        notes: log.notes,
      }));
    const laterStages = [...completedTransformations, ...pendingStages]
      .sort((a, b) => new Date(a.recorded_at || 0) - new Date(b.recorded_at || 0));

    if (!allowCosts) {
      const stripCosts = (value) => {
        if (Array.isArray(value)) return value.map(stripCosts);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value)
          .filter(([key]) => !/(cost|price|valuation|value_mxn|unit_price|transformation_index|cost_data_complete)/i.test(key))
          .map(([key, nested]) => [key, stripCosts(nested)]));
      };
      return {
        ...stripCosts(rollData),
        genealogy_tree: {
          extrusion_entries: stripCosts(genealogyEntries),
          raw_materials: stripCosts(rawMaterials),
          exact_source_entries: genealogyIsExact,
          source_entry_count: genealogyEntries.length,
        },
      };
    }

    return {
      ...rollData,
      cost_summary: {
        total_roll_cost: rollCost,
        cost_per_meter: rollCost == null ? null : costPerMeter,
        cost_per_kg: rollCost == null ? null : costPerKg,
        cost_transformation_index: Number(roll.cost_transformation_index || 1),
        complete: Boolean(roll.cost_data_complete),
        stages: [
          { stage: 'EXTRUSION_PTI_CONSUMIDO', material_cost_mxn: roll.cost_data_complete ? Number(sourcePtiCost.toFixed(4)) : null, cost_status: roll.cost_data_complete ? 'REGISTRADO' : 'INCOMPLETO' },
          { stage: 'TELARES', input_cost_mxn: roll.cost_data_complete ? Number(sourcePtiCost.toFixed(4)) : null, transformation_index: Number(roll.cost_transformation_index || 1), transformed_cost_mxn: rollCost, transformation_added_mxn: telaresTransformationCost, cost_status: roll.cost_data_complete ? 'REGISTRADO' : 'INCOMPLETO' },
          ...laterStages,
        ],
      },
      genealogy_tree: {
        extrusion_entries: genealogyEntries,
        raw_materials: rawMaterials,
        exact_source_entries: genealogyIsExact,
        source_entry_count: genealogyEntries.length,
      },
    };
  }

  /**
   * Resumen Consolidado de WIP de Telares / Tejido:
   * 1. Nivel Macro Global: Total kg, total bobinas, carritos en piso, ocupación media de filetas, valuación monetaria (sólo admins).
   * 2. Nivel Individual por Telar (1 al 21): Estado, ocupación %, WIP en kg, PTI cargado, color, carrito origen y valuación individual.
   */
  async getWipSummary(currentUser = null) {
    const allowCosts = canViewCosts(currentUser);

    const looms = await Loom.findAll({
      where: { is_active: true },
      include: [
        { model: Subarea, as: 'subarea', attributes: ['id', 'name', 'nomenclature'] },
        {
          model: PtiRack,
          as: 'warpRack',
          include: [{ model: PtiProduct, as: 'currentPtiProduct' }],
        },
        {
          model: LoomRun,
          as: 'runs',
          where: { status: 'EN_PROCESO' },
          required: false,
          include: [
            { model: ProductionBom, as: 'bom' },
            { model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'numero_nomina'] },
          ],
        },
      ],
      order: [
        ['loom_number', 'ASC'],
        ['id', 'ASC'],
      ],
    });

    const availableCarts = await PtiRack.findAll({
      where: {
        current_quantity: { [Op.gt]: 0 },
        custody_shift_session_id: null,
      },
      include: [
        {
          model: PtiProduct,
          as: 'currentPtiProduct',
          include: [{ model: Formula, as: 'formula' }],
        },
      ],
      order: [['rack_code', 'ASC']],
    });
    const transferMode = await this.getPtiTransferMode();
    const loomPtiWipRows = await LoomPtiWip.findAll({
      attributes: [
        'id', 'loom_id', 'pti_product_id', 'source_rack_id', 'destination_subarea_id', 'source_qr_code',
        'color_snapshot', 'denier_snapshot', 'tape_width_mm_snapshot', 'quantity_remaining_spools',
        'unit_weight_kg', 'location_type', 'source_weighed_gross_weight_kg_snapshot',
        'source_weighed_material_net_weight_kg_snapshot', 'source_weighed_quantity_spools_snapshot',
        'weight_source', 'source_weighed_at_snapshot', 'unit_cost_per_kg', 'received_at',
      ],
      where: { quantity_remaining_spools: { [Op.gt]: 0 } },
      include: [{ model: PtiProduct, as: 'ptiProduct' }],
      order: [['received_at', 'ASC'], ['id', 'ASC']],
    });
    const ptiWipByLoom = new Map();
    for (const row of loomPtiWipRows) {
      const plain = row.toJSON();
      if (plain.location_type === 'FLOOR' || plain.loom_id == null) continue;
      const key = `${plain.loom_id}:${plain.pti_product_id}:${plain.color_snapshot || ''}:${plain.denier_snapshot || ''}:${plain.tape_width_mm_snapshot || ''}`;
      const quantity = Number(plain.quantity_remaining_spools || 0);
      const weightKg = Number((quantity * Number(plain.unit_weight_kg || 0)).toFixed(3));
      const unitCost = plain.unit_cost_per_kg == null ? null : Number(plain.unit_cost_per_kg);
      const current = ptiWipByLoom.get(plain.loom_id) || new Map();
      const item = current.get(key) || {
        pti_product_id: plain.pti_product_id,
        code: plain.ptiProduct?.code || `PTI-${plain.pti_product_id}`,
        name: plain.ptiProduct?.name || 'PTI sin nombre',
        color: plain.color_snapshot || plain.ptiProduct?.color || 'Sin color registrado',
        denier: plain.denier_snapshot ?? plain.ptiProduct?.denier ?? null,
        tape_width_mm: plain.tape_width_mm_snapshot == null ? (plain.ptiProduct?.tape_width_mm == null ? null : Number(plain.ptiProduct.tape_width_mm)) : Number(plain.tape_width_mm_snapshot),
        quantity_spools: 0,
        quantity_kg: 0,
        value_mxn: 0,
        valuation_complete: true,
        source_carts: new Set(),
      };
      item.quantity_spools += quantity;
      item.quantity_kg += weightKg;
      if (unitCost == null) item.valuation_complete = false;
      else item.value_mxn += weightKg * unitCost;
      if (plain.source_qr_code) item.source_carts.add(plain.source_qr_code);
      current.set(key, item);
      ptiWipByLoom.set(plain.loom_id, current);
    }

    let totalWipKg = 0;
    let totalSpools = 0;
    let totalValuationMxn = 0;
    let totalValuationComplete = true;
    const floorWip = loomPtiWipRows
      .filter((row) => row.location_type === 'FLOOR' && row.loom_id == null)
      .map((row) => {
        const plain = row.toJSON();
        const quantity = Number(plain.quantity_remaining_spools || 0);
        const unitWeight = Number(plain.unit_weight_kg);
        return {
          id: plain.id,
          pti_product_id: plain.pti_product_id,
          code: plain.ptiProduct?.code || `PTI-${plain.pti_product_id}`,
          name: plain.ptiProduct?.name || 'PTI sin nombre',
          color: plain.color_snapshot || plain.ptiProduct?.color || null,
          quantity_remaining_spools: quantity,
          unit_weight_kg: unitWeight,
          quantity_kg: Number((quantity * unitWeight).toFixed(3)),
          source_rack_id: plain.source_rack_id,
          source_qr_code: plain.source_qr_code,
          destination_subarea_id: plain.destination_subarea_id,
          received_at: plain.received_at,
          weight_source: plain.weight_source,
          source_weighed_gross_weight_kg_snapshot: plain.source_weighed_gross_weight_kg_snapshot,
          source_weighed_material_net_weight_kg_snapshot: plain.source_weighed_material_net_weight_kg_snapshot,
          source_weighed_quantity_spools_snapshot: plain.source_weighed_quantity_spools_snapshot,
          source_weighed_at_snapshot: plain.source_weighed_at_snapshot,
        };
      });
    const floorWipKg = floorWip.reduce((sum, item) => sum + item.quantity_kg, 0);
    const floorWipSpools = floorWip.reduce((sum, item) => sum + item.quantity_remaining_spools, 0);
    const totalCreelCapacity = looms.reduce((sum, loom) => sum + Number(loom.creel_capacity_spools || 1800), 0);
    let totalOccupancySum = 0;
    let activeLoomsCount = 0;

    const mappedLooms = looms.map((l) => {
      const spools = Number(l.current_spools_count || 0);
      const wipKg = Number(l.current_wip_kg || 0);
      const cap = Number(l.creel_capacity_spools || 1800);
      const utilPct = cap > 0 ? Math.min(100, Math.round((spools / cap) * 100)) : 0;

      const activeRun = l.runs && l.runs.length > 0 ? l.runs[0] : null;
      const isProducing = l.status === 'EN_PRODUCCION' || l.status === 'TEJIENDO' || Boolean(activeRun);

      totalWipKg += wipKg;
      totalSpools += spools;
      totalOccupancySum += utilPct;
      if (isProducing) activeLoomsCount += 1;

      const itemMap = ptiWipByLoom.get(l.id) || new Map();
      const ptiInventory = [...itemMap.values()].map((item) => ({
        ...item,
        quantity_spools: Number(item.quantity_spools.toFixed(2)),
        quantity_kg: Number(item.quantity_kg.toFixed(3)),
        valuation_mxn: allowCosts && item.valuation_complete ? Number(item.value_mxn.toFixed(2)) : null,
        source_carts: [...item.source_carts],
      }));
      const ledgerSpools = ptiInventory.reduce((sum, item) => sum + item.quantity_spools, 0);
      const ledgerKg = ptiInventory.reduce((sum, item) => sum + item.quantity_kg, 0);
      const legacySpools = Math.max(0, Number((spools - ledgerSpools).toFixed(2)));
      const legacyKg = Math.max(0, Number((wipKg - ledgerKg).toFixed(3)));
      if (legacySpools > 0.01 || legacyKg > 0.01) {
        ptiInventory.push({
          pti_product_id: null,
          code: 'HISTORICO-SIN-DETALLE',
          name: 'WIP previo sin desglose por PTI',
          color: 'Pendiente de conciliación',
          denier: null,
          tape_width_mm: null,
          quantity_spools: legacySpools,
          quantity_kg: legacyKg,
          valuation_mxn: null,
          valuation_complete: false,
          source_carts: [],
        });
      }
      const loomHasIncompleteValuation = ptiInventory.some((item) => !item.valuation_complete);
      const loomValuation = allowCosts && !loomHasIncompleteValuation
        ? Number(ptiInventory.reduce((sum, item) => sum + Number(item.valuation_mxn || 0), 0).toFixed(2))
        : null;
      if (allowCosts) {
        if (loomValuation == null) totalValuationComplete = false;
        else totalValuationMxn += loomValuation;
      }

      const ptiInfo = ptiInventory.length === 1
        ? ptiInventory[0]
        : ptiInventory.length > 1
          ? { code: 'VARIOS-PTI', name: 'Múltiples PTI', color: `${ptiInventory.length} productos`, denier: null, cart_code: null }
          : null;

      return {
        id: l.id,
        loom_number: l.loom_number || l.id,
        code: l.code,
        name: l.name,
        type: l.type,
        model: l.model,
        subarea_id: l.subarea_id,
        subarea: l.subarea ? { id: l.subarea.id, name: l.subarea.name, nomenclature: l.subarea.nomenclature } : null,
        rpm: l.rpm,
        status: isProducing ? 'TEJIENDO' : (l.status || 'DISPONIBLE'),
        creel_capacity_spools: cap,
        current_spools_count: spools,
        current_wip_kg: wipKg,
        pti_inventory: ptiInventory,
        creel_utilization_pct: utilPct,
        active_pti: ptiInfo,
        active_cart: l.warpRack?.rack_code || null,
        active_run: activeRun
          ? {
              id: activeRun.id,
              bom_code: activeRun.bom?.code,
              bom_name: activeRun.bom?.name,
              shift: activeRun.shift,
              operator_name: activeRun.operator ? `${activeRun.operator.first_name || ''} ${activeRun.operator.last_name || ''}`.trim() : null,
              meters_planned: activeRun.meters_planned,
              meters_produced: activeRun.meters_produced,
            }
          : null,
        valuation_mxn: loomValuation,
      };
    });

    const avgCreelPct = looms.length > 0 ? Math.round(totalOccupancySum / looms.length) : 0;

    const mappedCarts = availableCarts.filter(isRackAuthorizedForTelares).map((c) => {
      const plain = c.toJSON();
      const qty = Number(plain.current_quantity || 0);
      let weightProfile = { configured: false, netUnitWeightKg: null };
      try {
        weightProfile = resolvePtiWeightProfile({
          unitWeightKg: plain.currentPtiProduct?.unit_weight_kg,
          emptySpoolWeightKg: plain.currentPtiProduct?.empty_spool_weight_kg,
          unitWeightIncludesSpoolTare: plain.currentPtiProduct?.unit_weight_includes_spool_tare,
        });
      } catch {
        // A malformed profile remains unavailable; the consuming command revalidates it.
      }
      const tare = plain.tare_weight_kg == null ? null : Number(plain.tare_weight_kg);
      const unitW = weightProfile.configured ? Number(weightProfile.netUnitWeightKg) : null;
      const weighingMatchesBalance = plain.weighed_at != null
        && Number(plain.weighed_quantity_spools) === qty
        && Number(plain.weighed_material_net_weight_kg) > 0;
      const estimatedNet = unitW == null ? null : Number((qty * unitW).toFixed(3));
      const net = weighingMatchesBalance ? Number(plain.weighed_material_net_weight_kg) : estimatedNet;
      const gross = weighingMatchesBalance ? Number(plain.weighed_gross_weight_kg) : null;
      const costPerKg = Number(plain.unit_cost_per_kg || 0);

      return {
        id: plain.id,
        rack_code: plain.rack_code,
        qr_code: plain.qr_code,
        container_type: plain.container_type || 'RACK',
        current_quantity: qty,
        unit_weight_kg: unitW,
        tare_weight_kg: tare,
        net_weight_kg: net,
        gross_weight_kg: gross,
        weighed_material_net_weight_kg: plain.weighed_material_net_weight_kg == null ? null : Number(plain.weighed_material_net_weight_kg),
        weighed_gross_weight_kg: plain.weighed_gross_weight_kg == null ? null : Number(plain.weighed_gross_weight_kg),
        weighed_quantity_spools: plain.weighed_quantity_spools == null ? null : Number(plain.weighed_quantity_spools),
        weighed_at: plain.weighed_at,
        weighing_matches_balance: weighingMatchesBalance,
        weight_source: weighingMatchesBalance ? 'BASCULA' : unitW == null ? 'PENDIENTE' : 'ESTIMADO_ESTANDAR',
        status: plain.status,
        pti_product: plain.currentPtiProduct
          ? {
              id: plain.currentPtiProduct.id,
              code: plain.currentPtiProduct.code,
              name: plain.currentPtiProduct.name,
              color: plain.currentPtiProduct.color,
              denier: plain.currentPtiProduct.denier,
              tape_width_mm: plain.currentPtiProduct.tape_width_mm == null ? null : Number(plain.currentPtiProduct.tape_width_mm),
              extrusion_machine_number: plain.currentPtiProduct.extrusion_machine_number || null,
              unit_weight_kg: plain.currentPtiProduct.unit_weight_kg == null ? null : Number(plain.currentPtiProduct.unit_weight_kg),
              net_unit_weight_kg: unitW,
              empty_spool_weight_kg: plain.currentPtiProduct.empty_spool_weight_kg == null ? null : Number(plain.currentPtiProduct.empty_spool_weight_kg),
              unit_weight_includes_spool_tare: plain.currentPtiProduct.unit_weight_includes_spool_tare,
            }
          : null,
        valuation_mxn: allowCosts && net != null && costPerKg > 0 ? Number((net * costPerKg).toFixed(2)) : null,
      };
    });

    return {
      macro: {
        total_wip_kg: Number((totalWipKg + floorWipKg).toFixed(2)),
        total_spools: totalSpools + floorWipSpools,
        total_creel_capacity_spools: totalCreelCapacity,
        free_creel_capacity_spools: Math.max(0, totalCreelCapacity - totalSpools),
        total_looms_active: activeLoomsCount,
        total_looms_count: looms.length,
        avg_creel_utilization_pct: avgCreelPct,
        active_carts_in_floor: mappedCarts.length,
        floor_wip_items: floorWip.length,
        total_valuation_mxn: allowCosts && totalValuationComplete ? Number(totalValuationMxn.toFixed(2)) : null,
        valuation_complete: allowCosts ? totalValuationComplete : null,
        allow_costs: allowCosts,
      },
      transfer_mode: transferMode,
      available_carts: mappedCarts,
      floor_wip: floorWip,
      looms: mappedLooms,
    };
  }

  async getPerformanceSummary(days = 7) {
    const periodDays = Number(days) === 30 ? 30 : 7;
    const today = getCdmxDateString(nowCdmx());
    const dayCursor = new Date(`${today}T12:00:00-06:00`);
    const dateKeys = [];
    for (let offset = periodDays - 1; offset >= 0; offset -= 1) {
      const date = new Date(dayCursor);
      date.setDate(date.getDate() - offset);
      dateKeys.push(getCdmxDateString(date));
    }
    const since = new Date(`${dateKeys[0]}T00:00:00-06:00`);

    const runs = await LoomRun.findAll({
      where: {
        status: 'FINALIZADA',
        finished_at: { [Op.gte]: since },
      },
      attributes: [
        'id', 'loom_id', 'meters_planned', 'meters_produced',
        'total_weight_produced_kg', 'rolls_produced_count', 'finished_at',
      ],
      include: [{ model: Loom, as: 'loom', attributes: ['loom_number', 'name'] }],
      order: [['finished_at', 'ASC'], ['id', 'ASC']],
    });

    const daily = new Map(dateKeys.map((date) => [date, {
      date,
      meters_produced: 0,
      meters_planned: 0,
      weight_produced_kg: 0,
      rolls_produced: 0,
      runs_completed: 0,
    }]));
    const byLoom = new Map();
    let metersProduced = 0;
    let metersPlanned = 0;
    let weightProducedKg = 0;
    let rollsProduced = 0;

    for (const run of runs) {
      const date = getCdmxDateString(run.finished_at);
      const meters = Number(run.meters_produced || 0);
      const planned = Number(run.meters_planned || 0);
      const weight = Number(run.total_weight_produced_kg || 0);
      const rolls = Number(run.rolls_produced_count || 0);
      const day = daily.get(date);
      if (day) {
        day.meters_produced += meters;
        day.meters_planned += planned;
        day.weight_produced_kg += weight;
        day.rolls_produced += rolls;
        day.runs_completed += 1;
      }

      metersProduced += meters;
      metersPlanned += planned;
      weightProducedKg += weight;
      rollsProduced += rolls;

      const loomId = run.loom_id;
      const loom = byLoom.get(loomId) || {
        loom_number: run.loom?.loom_number || loomId,
        name: run.loom?.name || `Telar ${run.loom?.loom_number || loomId}`,
        meters_produced: 0,
        weight_produced_kg: 0,
        rolls_produced: 0,
        runs_completed: 0,
      };
      loom.meters_produced += meters;
      loom.weight_produced_kg += weight;
      loom.rolls_produced += rolls;
      loom.runs_completed += 1;
      byLoom.set(loomId, loom);
    }

    const round = (value, digits = 1) => Number(value.toFixed(digits));
    return {
      period_days: periodDays,
      totals: {
        meters_produced: round(metersProduced),
        meters_planned: round(metersPlanned),
        weight_produced_kg: round(weightProducedKg),
        rolls_produced: rollsProduced,
        runs_completed: runs.length,
        plan_achievement_pct: metersPlanned > 0 ? round((metersProduced / metersPlanned) * 100) : null,
      },
      daily: [...daily.values()].map((day) => ({
        ...day,
        meters_produced: round(day.meters_produced),
        meters_planned: round(day.meters_planned),
        weight_produced_kg: round(day.weight_produced_kg),
      })),
      by_loom: [...byLoom.values()]
        .map((loom) => ({
          ...loom,
          meters_produced: round(loom.meters_produced),
          weight_produced_kg: round(loom.weight_produced_kg),
        }))
        .sort((a, b) => b.meters_produced - a.meters_produced)
        .slice(0, 8),
    };
  }
}

const methods = {};
for (const key of Object.getOwnPropertyNames(TelaresViajeroService.prototype)) {
  if (key !== 'constructor') methods[key] = TelaresViajeroService.prototype[key];
}

module.exports = methods;
