const { Op } = require('sequelize');
const {
  sequelize,
  GloboSpecification,
  GloboSpecificationMaterial,
  ProductionBom,
  Material,
  ViajeroRoll,
  ViajeroRoutingLog,
  WipInventory,
  Lote,
  QrCode,
  Role,
  Notification,
  Loom,
  User,
  AreaProcessScrapLog,
  TelaresScrapObservation,
  TraceableItem,
  TraceabilityLink,
  TraceabilityMovement,
  CorteLaminadoOrderItem,
  CorteLaminadoOrder,
  Area,
} = require('../../database/models');
const { canViewCosts } = require('../../shared/security/accessRules');
const normalizeViajeroQr = require('../../shared/utils/normalizeViajeroQr');
const consumptionOrderService = require('../warehouse/consumptionOrder.service');
const rollTransformation = require('../wip/rollTransformation');
const buildRollSpecificationSnapshot = require('../wip/rollSpecificationSnapshot');
const specificationCatalog = require('../wip/specificationCatalog');
const telaresScrapObservationService = require('../wip/telaresScrapObservation.service');
const areaProcessScrapService = require('../wip/areaProcessScrap.service');
const { normalizeProductionRoute, normalizeStageName } = require('../telares/productionRules');
const { normalizeRollOutputs, hashTransformationRequest, idempotentResult, idempotencyInputQr, applyCostVisibility } = require('../wip/rollTransformationOutputs');
const { executeMultiRollTransformation } = require('../wip/multiRollTransformation.service');

function getGloboRouteState(roll) {
  try {
    const route = normalizeProductionRoute(roll.route, roll.bom?.product_kind || 'ROLLO_TELA');
    const stageIndex = route.indexOf('GLOBO');
    if (stageIndex < 1) return null;
    return {
      route,
      previousStage: route[stageIndex - 1],
      isNext: normalizeStageName(roll.next_allowed_stage) === 'GLOBO',
      isAtPreviousStage: normalizeStageName(roll.current_stage) === route[stageIndex - 1],
    };
  } catch (_error) {
    return null;
  }
}

async function requireConfiguredProcessArea(transaction) {
  const query = { where: { code: { [Op.in]: ['GLOBO', 'LINER'] } } };
  if (transaction) query.transaction = transaction;
  const area = await Area.findOne(query);
  if (!area) throw Object.assign(new Error('No está configurada el área Liner/Globo.'), { statusCode: 500, code: 'PROCESS_AREA_NOT_CONFIGURED' });
  return area;
}

class GloboService {
  /**
   * Catálogo de Especificaciones / Fórmulas de Globo
   */
  async getSpecifications(currentUser = null) {
    const allowCosts = canViewCosts(currentUser);

    const specs = await GloboSpecification.findAll({
      order: [['code', 'ASC']],
      include: [
        {
          model: GloboSpecificationMaterial,
          as: 'materials',
          include: [
            {
              model: Material,
              as: 'material',
              attributes: ['id', 'internal_code', 'name', 'status', 'family_id', 'base_unit_id'],
            },
          ],
        },
      ],
    });

    // Obtener todos los BOMs de telares para mapear allowed_bom_ids
    const allBoms = await ProductionBom.findAll({
      attributes: ['id', 'code', 'name', 'target_width_cm', 'target_weight_g_per_m', 'output_product_name'],
      where: { is_active: true },
    });
    const bomsMap = new Map(allBoms.map((b) => [b.id, b.toJSON()]));

    return specs.map((s) => {
      const data = s.toJSON();
      const allowedBomIds = data.loom_roll_requirements?.allowed_bom_ids || [];
      data.allowed_boms = allowedBomIds.map((id) => bomsMap.get(Number(id))).filter(Boolean);

      if (!allowCosts) {
        data.cost_transformation_index = 1.0;
        data.estimated_cost_mxn = null;
      } else {
        data.estimated_cost_mxn = null; // Can be enhanced with material batch cost
      }
      return data;
    });
  }

  async getSpecificationById(id, currentUser = null) {
    const spec = await GloboSpecification.findByPk(id, {
      include: [
        {
          model: GloboSpecificationMaterial,
          as: 'materials',
          include: [
            {
              model: Material,
              as: 'material',
              attributes: ['id', 'internal_code', 'name', 'status', 'family_id', 'base_unit_id'],
            },
          ],
        },
      ],
    });

    if (!spec) {
      const err = new Error(`Especificación de Globo #${id} no encontrada.`);
      err.statusCode = 404;
      throw err;
    }

    const data = spec.toJSON();
    const allowCosts = canViewCosts(currentUser);
    if (!allowCosts) {
      data.cost_transformation_index = 1.0;
    }

    const allowedBomIds = data.loom_roll_requirements?.allowed_bom_ids || [];
    if (allowedBomIds.length > 0) {
      data.allowed_boms = await ProductionBom.findAll({
        where: { id: { [Op.in]: allowedBomIds } },
        attributes: ['id', 'code', 'name', 'target_width_cm', 'target_weight_g_per_m'],
      });
    } else {
      data.allowed_boms = [];
    }

    return data;
  }

  async createSpecification(payload, currentUser = null) {
    const created = await specificationCatalog.create({ Model: GloboSpecification, MaterialModel: GloboSpecificationMaterial, foreignKey: 'globo_spec_id', area: 'GLOBO', payload, user: currentUser, canViewCosts });
    return this.getSpecificationById(created.id, currentUser);
  }

  async updateSpecification(id, payload, currentUser = null) {
    await specificationCatalog.update({ Model: GloboSpecification, MaterialModel: GloboSpecificationMaterial, foreignKey: 'globo_spec_id', id, area: 'GLOBO', payload, user: currentUser, canViewCosts });
    return this.getSpecificationById(id, currentUser);
  }

  async toggleSpecification(id) {
    return specificationCatalog.activate({ Model: GloboSpecification, MaterialModel: GloboSpecificationMaterial, id, area: 'GLOBO' });
  }
  /**
   * WIP Interno de Globo: Rollos en custodia/espera + Insumos de Almacén + Métricas
   */
  async getWipSummary(currentUser = null) {
    const allowCosts = canViewCosts(currentUser);
    const globoArea = await Area.findOne({ where: { code: { [Op.in]: ['GLOBO', 'LINER'] } } });
    if (!globoArea) {
      return {
        area_configured: false,
        rolls_in_floor: [],
        rolls_in_transit: [],
        recent_transformed: [],
        warehouse_materials: [],
        scrap_logs: [],
        telares_scrap_observations: [],
        scrap_summary: areaProcessScrapService.buildScrapSummary([], []),
        metrics: {
          rolls_in_floor_count: 0,
          rolls_in_transit_count: 0,
          total_fabric_meters: 0,
          total_fabric_kg: 0,
          total_materials_kg: 0,
          total_wip_value: allowCosts ? 0 : null,
        },
      };
    }

    // 1. Rollos en custodia de Globo (current_stage = 'GLOBO' o next_allowed_stage = 'GLOBO')
    const [rolls, pickedItems] = await Promise.all([ViajeroRoll.findAll({
      where: {
        [Op.or]: [
          { current_stage: 'GLOBO', status: { [Op.ne]: 'TRANSFORMADO' } },
          { next_allowed_stage: 'GLOBO', status: 'DISPONIBLE' },
        ],
      },
      include: [
        { model: Loom, as: 'loom', attributes: ['id', 'code', 'name', 'type'] },
        { model: ProductionBom, as: 'bom', attributes: ['id', 'code', 'name', 'target_width_cm', 'target_weight_g_per_m', 'fabric_type'] },
        { model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'username'] },
      ],
      order: [['created_at', 'DESC']],
    }), CorteLaminadoOrderItem.findAll({
      where: { status: 'PICKED', roll_id: { [Op.ne]: null } },
      include: [{ model: CorteLaminadoOrder, as: 'order', where: { destination_area_code: 'GLOBO' }, attributes: [] }],
      attributes: ['roll_id'],
    })]);

    const pickedRollIds = new Set(pickedItems.map((item) => Number(item.roll_id)));
    const rollsInFloor = rolls.filter((r) => r.current_stage === 'GLOBO' || pickedRollIds.has(Number(r.id)));
    const rollsIncoming = rolls.filter((r) => r.current_stage !== 'GLOBO' && r.next_allowed_stage === 'GLOBO' && !pickedRollIds.has(Number(r.id)));

    // 2. Materiales de Almacén en custodia del área identificada por su código.
    const warehouseWip = await WipInventory.findAll({
      where: { area_id: globoArea.id, amount: { [Op.gt]: 0 } },
      include: [
        {
          model: Material,
          as: 'material',
          attributes: ['id', 'internal_code', 'name', 'status'],
        },
        {
          model: Lote,
          as: 'lote',
          attributes: ['id', 'folio', 'unit_cost', 'total_cost'],
        },
        {
          model: QrCode,
          as: 'qr_code',
          attributes: ['id', 'qr_code'],
        },
      ],
      order: [['created_at', 'ASC']],
    });

    // 3. Rollos procesados recientemente en Globo
    const recentTransformed = await ViajeroRoutingLog.findAll({
      where: { to_stage: 'GLOBO', action: 'PROCESO_FINALIZADO' },
      include: [
        {
          model: ViajeroRoll,
          as: 'roll',
          include: [
            { model: ProductionBom, as: 'bom', attributes: ['id', 'code', 'name'] },
            { model: Loom, as: 'loom', attributes: ['id', 'code', 'name'] },
          ],
        },
        { model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name'] },
      ],
      order: [['created_at', 'DESC']],
      limit: 15,
    });

    // 4. Catálogo de Especificaciones para compatibilidad rápida
    const specifications = await this.getSpecifications(currentUser);

    // 5. Métricas Macro
    const totalRollsInFloor = rollsInFloor.length;
    const totalMetersInFloor = rollsInFloor.reduce((sum, r) => sum + Number(r.meters || 0), 0);
    const totalWeightFabricKg = rollsInFloor.reduce((sum, r) => sum + Number(r.weight_kg || 0), 0);
    const totalWarehouseKg = warehouseWip.reduce((sum, w) => sum + Number(w.amount || 0), 0);

    let totalValuationMxn = null;
    if (allowCosts) {
      // Valuación de insumos de almacén
      const warehouseVal = warehouseWip.reduce((sum, w) => {
        const unitCost = Number(w.lote?.unit_cost || 0);
        return sum + Number(w.amount || 0) * unitCost;
      }, 0);
      // Use only recorded roll valuation; never estimate currency from a generic price/kg.
      const fabricVal = rollsInFloor.reduce((sum, roll) => sum + Number(roll.calculated_roll_cost || 0), 0);
      totalValuationMxn = Number((warehouseVal + fabricVal).toFixed(2));
    }

    const mappedScrapLogs = (await AreaProcessScrapLog.findAll({
      where: { area_id: globoArea.id },
      include: [
        { model: QrCode, as: 'sourceQr', attributes: ['qr_code'] },
        { model: QrCode, as: 'outputQr', attributes: ['qr_code'] },
        { model: User, as: 'recorder', attributes: ['id', 'first_name', 'last_name'] },
      ],
      order: [['created_at', 'DESC']],
      limit: 100,
    })).map((log) => ({
      id: log.id,
      roll_id: log.viajero_roll_id,
      source_qr: log.sourceQr?.qr_code || 'N/A',
      output_qr: log.outputQr?.qr_code || 'N/A',
      output_pti_code: log.output_pti_code,
      specification_code: log.specification_code,
      processed_meters: Number(log.processed_meters),
      good_meters: Number(log.good_meters),
      scrap_meters: Number(log.scrap_meters),
      good_weight_kg: Number(log.good_weight_kg),
      scrap_weight_kg: log.scrap_weight_kg == null ? null : Number(log.scrap_weight_kg),
      reason: log.reason,
      notes: log.notes,
      recorded_by: log.recorder ? `${log.recorder.first_name || ''} ${log.recorder.last_name || ''}`.trim() : 'N/A',
      created_at: log.created_at,
    }));

    const mappedTelaresObservations = (await TelaresScrapObservation.findAll({
      where: { destination_area_code: 'GLOBO' },
      include: [
        { model: QrCode, as: 'sourceQr', attributes: ['qr_code'] },
        { model: User, as: 'recorder', attributes: ['first_name', 'last_name'] },
      ],
      order: [['created_at', 'DESC']],
      limit: 100,
    })).map((row) => ({
      id: row.id,
      roll_id: row.viajero_roll_id,
      source_qr: row.sourceQr?.qr_code || 'N/A',
      meter_start: Number(row.meter_start),
      meter_end: Number(row.meter_end),
      scrap_meters: Number(row.scrap_meters),
      estimated_weight_kg: Number(row.estimated_weight_kg),
      reason: row.reason,
      recorded_by: row.recorder ? `${row.recorder.first_name || ''} ${row.recorder.last_name || ''}`.trim() : 'N/A',
      created_at: row.created_at,
    }));

    return {
      macro: {
        total_rolls_in_floor: totalRollsInFloor,
        total_rolls_incoming: rollsIncoming.length,
        total_meters_in_floor: Number(totalMetersInFloor.toFixed(2)),
        total_weight_fabric_kg: Number(totalWeightFabricKg.toFixed(2)),
        total_warehouse_materials_kg: Number(totalWarehouseKg.toFixed(3)),
        total_valuation_mxn: totalValuationMxn,
      },
      rolls_in_floor: rollsInFloor.map((r) => ({
        id: r.id,
        roll_code: r.roll_code,
        qr_code: r.qr_code,
        loom: r.loom ? { id: r.loom.id, code: r.loom.code, name: r.loom.name } : null,
        bom: r.bom ? { id: r.bom.id, code: r.bom.code, name: r.bom.name } : null,
        meters: Number(r.meters),
        weight_kg: Number(r.weight_kg),
        width_cm: Number(r.width_cm),
        grammage_g_per_m: Number(r.grammage_g_per_m),
        current_stage: r.current_stage,
        next_allowed_stage: r.next_allowed_stage,
        route: r.route,
        status: r.status,
        operator: r.operator ? `${r.operator.first_name || ''} ${r.operator.last_name || ''}`.trim() : 'N/A',
        created_at: r.created_at,
      })),
      rolls_incoming: rollsIncoming.map((r) => ({
        id: r.id,
        roll_code: r.roll_code,
        qr_code: r.qr_code,
        loom: r.loom ? { id: r.loom.id, code: r.loom.code, name: r.loom.name } : null,
        bom: r.bom ? { id: r.bom.id, code: r.bom.code, name: r.bom.name } : null,
        meters: Number(r.meters),
        weight_kg: Number(r.weight_kg),
        current_stage: r.current_stage,
        next_allowed_stage: r.next_allowed_stage,
        route: r.route,
        status: r.status,
        created_at: r.created_at,
      })),
      warehouse_materials: warehouseWip.map((w) => {
        const item = {
          id: w.id,
          material_id: w.material_id,
          internal_code: w.material?.internal_code || 'N/A',
          name: w.material?.name || 'Insumo',
          folio_lote: w.lote?.folio || 'N/A',
          qr_code: w.qr_code?.qr_code || 'N/A',
          amount_kg: Number(w.amount),
          received_at: w.created_at,
        };
        if (allowCosts) {
          item.unit_cost_mxn = Number(w.lote?.unit_cost || 0);
          item.total_cost_mxn = Number((item.amount_kg * item.unit_cost_mxn).toFixed(2));
        }
        return item;
      }),
      scrap_logs: mappedScrapLogs,
      telares_scrap_observations: mappedTelaresObservations,
      scrap_summary: areaProcessScrapService.buildScrapSummary(mappedScrapLogs, mappedTelaresObservations),
      recent_transformed: recentTransformed.map((log) => ({
        id: log.id,
        roll_code: log.roll?.roll_code || 'N/A',
        qr_code: log.roll?.qr_code || 'N/A',
        bom_name: log.roll?.bom?.name || 'N/A',
        meters_out: Number(log.meters_out || 0),
        weight_out_kg: Number(log.weight_out_kg || 0),
        operator: log.operator ? `${log.operator.first_name || ''} ${log.operator.last_name || ''}`.trim() : 'N/A',
        notes: log.notes,
        finished_at: log.created_at,
      })),
      specifications,
    };
  }

  /**
   * Evaluar materiales requeridos para procesar un rollo en Globo vs Stock en WIP
   */
  async assessRollMaterials({ roll_id, specification_id }) {
    const roll = await ViajeroRoll.findByPk(roll_id, {
      include: [
        { model: ProductionBom, as: 'bom', attributes: ['id', 'code', 'name', 'target_width_cm', 'target_weight_g_per_m'] },
        { model: Loom, as: 'loom', attributes: ['id', 'code', 'name'] },
      ],
    });

    if (!roll) {
      throw Object.assign(new Error(`El rollo con ID ${roll_id} no existe.`), { statusCode: 404 });
    }
    const globoArea = await requireConfiguredProcessArea();

    const cortePickup = await CorteLaminadoOrderItem.findOne({
      where: { roll_id: roll.id, status: 'PICKED' },
      include: [{ model: CorteLaminadoOrder, as: 'order', where: { destination_area_code: 'GLOBO' }, attributes: ['id', 'order_number', 'destination_area_code'] }],
    });
    if (roll.current_stage === 'TELARES' && !cortePickup) {
      return {
        is_allowed: false,
        error_code: 'CORTE_ORDER_PICKUP_REQUIRED',
        roll: { roll_code: roll.roll_code, qr_code: roll.qr_code, route: roll.route, current_stage: roll.current_stage, next_allowed_stage: roll.next_allowed_stage },
        message: 'Primero recoge este rollo mediante una orden de Corte. Al confirmarse la recogida quedará en el WIP de Liner/Globo; después escanea su QR para iniciar el proceso.',
      };
    }
    if (cortePickup) {
      const sourceQr = await QrCode.findByPk(roll.virgin_qr_code_id);
      const sourceTraceable = sourceQr ? await TraceableItem.findOne({ where: { qr_code_id: sourceQr.id } }) : null;
      if (!globoArea || Number(sourceTraceable?.current_area_id) !== Number(globoArea.id)) {
        return { is_allowed: false, error_code: 'ROLL_NOT_IN_GLOBO_WIP', message: 'La custodia del QR no está en el WIP de Liner/Globo. Revisa la recogida en Telares antes de iniciar.' };
      }
    }
    if (!roll.route?.includes('GLOBO') || roll.next_allowed_stage !== 'GLOBO') {
      throw Object.assign(new Error('Este rollo no está encaminado a Globo como siguiente etapa.'), { statusCode: 409, code: 'AREA_NOT_IN_ROUTE' });
    }

    const allSpecs = await GloboSpecification.findAll({
      where: { is_active: true },
      include: [
        {
          model: GloboSpecificationMaterial,
          as: 'materials',
          include: [{ model: Material, as: 'material', attributes: ['id', 'internal_code', 'name'] }],
        },
      ],
      order: [['code', 'ASC']],
    });

    const compatibleSpecs = allSpecs.filter((s) => rollTransformation.compatibility(s, roll, 'GLOBO'));

    let selectedSpec = null;
    if (specification_id) {
      selectedSpec = compatibleSpecs.find((s) => s.id === Number(specification_id));
      if (!selectedSpec) throw Object.assign(new Error('La especificación elegida no es compatible con el rollo.'), { statusCode: 409, code: 'SPEC_NOT_COMPATIBLE' });
    }
    if (!selectedSpec) {
      selectedSpec = compatibleSpecs[0];
    }

    if (!selectedSpec) {
      throw Object.assign(new Error('No hay especificaciones activas configuradas para Globo.'), { statusCode: 400 });
    }

    if (!selectedSpec.is_active) throw Object.assign(new Error('La especificación seleccionada está inactiva.'), { statusCode: 400 });
    const rollMeters = Number(roll.meters || 0);
    const rollWeight = Number(roll.weight_kg || 0);
    const assessment = await rollTransformation.assessWip({ spec: selectedSpec, meters: rollMeters, areaId: globoArea.id });

    return {
      roll: {
        id: roll.id,
        roll_code: roll.roll_code,
        qr_code: roll.qr_code,
        meters: rollMeters,
        weight_kg: rollWeight,
        bom: roll.bom ? { id: roll.bom.id, code: roll.bom.code, name: roll.bom.name } : null,
        loom: roll.loom ? { id: roll.loom.id, code: roll.loom.code, name: roll.loom.name } : null,
        current_stage: roll.current_stage,
        next_allowed_stage: roll.next_allowed_stage,
        route: roll.route,
      },
      specification: {
        id: selectedSpec.id,
        code: selectedSpec.code,
        name: selectedSpec.name,
        process_type: selectedSpec.process_type,
        target_width_cm: Number(roll.bom?.target_width_cm || roll.width_cm),
        target_caliber_um: Number(selectedSpec.target_caliber_um),
        cost_transformation_index: Number(selectedSpec.cost_transformation_index),
      },
      compatible_specifications: compatibleSpecs.map((s) => ({
        id: s.id,
        max_outputs_per_input: Number(s.loom_roll_requirements?.max_outputs_per_input || 1),
        code: s.code,
        name: s.name,
        process_type: s.process_type,
      })),
      ...assessment,
    };
  }

  /**
   * Generar Orden de Consumo (ODC) a Almacén para los materiales faltantes de un rollo
   */
  async createOdcForRoll({ roll_id, specification_id, missing_materials = [], additional_materials = [], user_id, notes }) {
    const roll = await ViajeroRoll.findByPk(roll_id, { include: [{ model: ProductionBom, as: 'bom' }] });
    if (!roll) {
      throw Object.assign(new Error(`El rollo con ID ${roll_id} no existe.`), { statusCode: 404 });
    }
    const globoArea = await requireConfiguredProcessArea();

    const spec = await GloboSpecification.findByPk(specification_id, { include: [{ model: GloboSpecificationMaterial, as: 'materials' }] });
    if (!spec) {
      throw Object.assign(new Error(`La especificación con ID ${specification_id} no existe.`), { statusCode: 404 });
    }

    if (!Array.isArray(missing_materials) || !Array.isArray(additional_materials)) {
      throw Object.assign(new Error('La solicitud debe incluir listas válidas de faltantes y materiales adicionales.'), { statusCode: 400 });
    }

    if (!spec.is_active || !rollTransformation.compatibility(spec, roll, 'GLOBO') || !roll.route?.includes('GLOBO') || roll.next_allowed_stage !== 'GLOBO') {
      throw Object.assign(new Error('El rollo no está autorizado para Globo o la especificación no es compatible.'), { statusCode: 409 });
    }
    const assessment = await rollTransformation.assessWip({ spec, meters: Number(roll.meters), areaId: globoArea.id });
    const requested = new Map(missing_materials.map((item) => [Number(item.material_id), Number(item.missing_kg)]));
    if (requested.size !== assessment.missing_materials.length || assessment.missing_materials.some((item) => Math.abs((requested.get(item.material_id) ?? -1) - item.missing_kg) > 0.001)) {
      throw Object.assign(new Error('Los faltantes enviados cambiaron. Actualiza la evaluación WIP antes de solicitar a Almacén.'), { statusCode: 409, code: 'WIP_ASSESSMENT_STALE' });
    }
    const itemQuantities = new Map(assessment.missing_materials.map((item) => [Number(item.material_id), Number(item.missing_kg)]));
    for (const item of additional_materials) {
      const materialId = Number(item?.material_id);
      const quantity = Number(item?.quantity);
      if (!Number.isInteger(materialId) || materialId <= 0 || !Number.isFinite(quantity) || quantity <= 0) {
        throw Object.assign(new Error('Cada material adicional debe pertenecer al catálogo y tener una cantidad mayor a cero.'), { statusCode: 400 });
      }
      const material = await Material.findByPk(materialId);
      if (!material || material.is_active === false) {
        throw Object.assign(new Error(`El material adicional ${materialId} no existe o no está activo en el catálogo.`), { statusCode: 400 });
      }
      itemQuantities.set(materialId, Number(((itemQuantities.get(materialId) || 0) + quantity).toFixed(3)));
    }
    if (itemQuantities.size === 0) {
      throw Object.assign(new Error('Agrega un faltante de receta o al menos un material adicional para crear la ODC.'), { statusCode: 400 });
    }
    const items = [...itemQuantities].map(([material_id, quantity]) => ({ material_id, quantity }));

    const orderNotes = notes || `ODC generada para Rollo ${roll.roll_code} en Globo (Espec: ${spec.code})`;

    const order = await consumptionOrderService.createOrder({
      requested_by: user_id,
      requesting_area_id: globoArea.id,
      items,
      notes: orderNotes,
    });

    return {
      success: true,
      order: {
        id: order.id,
        order_number: order.order_number,
        status: order.status,
        requested_by: order.requested_by,
        notes: order.notes,
      },
      message: `Orden de Consumo ${order.order_number} generada exitosamente dirigida a Almacén.`,
    };
  }

  /**
   * Validar escaneo de QR en estación Globo
   * 1. Verifica si fue encaminado a Globo y la secuencia de ruta
   * 2. Prepara datos para producción y preview de nuevo QR
   */
  async verifyScan({ qr_code, operator_id, currentUser = null }) {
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
      include: [
        { model: Loom, as: 'loom', attributes: ['id', 'code', 'name'] },
        { model: ProductionBom, as: 'bom', attributes: ['id', 'code', 'name', 'target_width_cm', 'target_weight_g_per_m', 'fabric_type'] },
      ],
    });

    if (!roll) {
      return {
        is_allowed: false,
        error_code: 'ROLL_NOT_FOUND',
        message: `El código QR '${qr_code}' no corresponde a ningún rollo registrado o activo.`,
      };
    }

    const globoArea = await requireConfiguredProcessArea();

    const cortePickup = await CorteLaminadoOrderItem.findOne({
      where: { roll_id: roll.id, status: 'PICKED' },
      include: [{ model: CorteLaminadoOrder, as: 'order', where: { destination_area_code: 'GLOBO' }, attributes: ['id', 'order_number', 'destination_area_code'] }],
    });
    if (roll.current_stage === 'TELARES' && !cortePickup) {
      return {
        is_allowed: false,
        error_code: 'CORTE_ORDER_PICKUP_REQUIRED',
        roll: { roll_code: roll.roll_code, qr_code: roll.qr_code, route: roll.route, current_stage: roll.current_stage, next_allowed_stage: roll.next_allowed_stage },
        message: 'Primero recoge este rollo mediante una orden de Corte. Al confirmarse la recogida quedará en el WIP de Liner/Globo; después escanea su QR para iniciar el proceso.',
      };
    }
    if (cortePickup) {
      const sourceQr = await QrCode.findByPk(roll.virgin_qr_code_id);
      const sourceTraceable = sourceQr ? await TraceableItem.findOne({ where: { qr_code_id: sourceQr.id } }) : null;
      if (!globoArea || Number(sourceTraceable?.current_area_id) !== Number(globoArea.id)) {
        return { is_allowed: false, error_code: 'ROLL_NOT_IN_GLOBO_WIP', message: 'La custodia del QR no está en el WIP de Liner/Globo. Revisa la recogida en Telares antes de iniciar.' };
      }
    }

    const targetArea = 'GLOBO';
    const route = roll.route || [];

    // Verificación 1: ¿Fue encaminado a esta área?
    if (!route.includes(targetArea)) {
      await ViajeroRoutingLog.create({
        viajero_roll_id: roll.id,
        from_stage: roll.current_stage,
        to_stage: targetArea,
        area_id: globoArea.id,
        operator_id: operator_id || null,
        action: 'BLOQUEO_RUTEO_INVALIDO',
        notes: `Intento de escaneo no autorizado en GLOBO. Ruta oficial: ${route.join(' -> ')}`,
      });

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
        message: `⛔ ACCESO DENEGADO: El rollo (${roll.roll_code}) no tiene configurado el paso por GLOBO. Su siguiente estación requerida es: ${roll.next_allowed_stage}.`,
      };
    }

    // Verificación de secuencia
    if (roll.next_allowed_stage !== targetArea) {
      await ViajeroRoutingLog.create({
        viajero_roll_id: roll.id,
        from_stage: roll.current_stage,
        to_stage: targetArea,
        area_id: globoArea.id,
        operator_id: operator_id || null,
        action: 'BLOQUEO_RUTEO_INVALIDO',
        notes: `Intento de salto de etapa a GLOBO. Se requería antes: ${roll.next_allowed_stage}`,
      });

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
        message: `⛔ SECUENCIA INVÁLIDA: Este rollo debe procesarse primero en '${roll.next_allowed_stage}' antes de poder ingresar a GLOBO.`,
      };
    }

    // Rollo válido para recibir y procesar en Globo
    const allSpecs = await GloboSpecification.findAll({
      where: { is_active: true },
      order: [['code', 'ASC']],
    });
    const compatibleSpecs = allSpecs.filter((s) => rollTransformation.compatibility(s, roll, 'GLOBO'));

    if (compatibleSpecs.length === 0) {
      return {
        is_allowed: false,
        error_code: 'NO_COMPATIBLE_SPECIFICATION',
        roll: { roll_code: roll.roll_code, qr_code: roll.qr_code, route, current_stage: roll.current_stage, next_allowed_stage: roll.next_allowed_stage },
        message: 'El rollo llegó a Globo, pero no hay una especificación activa compatible con su BOM y ancho. Pide al administrador de Globo configurar la receta antes de procesarlo.',
      };
    }

        const allowCosts = canViewCosts(currentUser);

    return {
      is_allowed: true,
      message: `✔ Rollo ${roll.roll_code} verificado correctamente para proceso en GLOBO.`,
      roll: {
        id: roll.id,
        roll_code: roll.roll_code,
        qr_code: roll.qr_code,
        meters: Number(roll.meters),
        weight_kg: Number(roll.weight_kg),
        bom: roll.bom ? { id: roll.bom.id, code: roll.bom.code, name: roll.bom.name } : null,
        loom: roll.loom ? { id: roll.loom.id, code: roll.loom.code, name: roll.loom.name } : null,
        current_stage: roll.current_stage,
        next_allowed_stage: roll.next_allowed_stage,
        route: roll.route,
        calculated_roll_cost: allowCosts ? Number(roll.calculated_roll_cost || 0) : null,
      },
      compatible_specifications: compatibleSpecs.map((s) => ({
        id: s.id,
        max_outputs_per_input: Number(s.loom_roll_requirements?.max_outputs_per_input || 1),
        code: s.code,
        name: s.name,
        process_type: s.process_type,
        cost_transformation_index: allowCosts ? Number(s.cost_transformation_index) : null,
      })),
      preview_new_qr: null,
      requires_virgin_qr: true,
    };
  }

  /**
   * Ejecutar Transformación de Rollo en Globo:
   * - Descuenta insumos del WIP de piso (FIFO)
   * - Calcula nuevo costo transformado (Costo Base + Insumos) * Factor
   * - Genera y asigna el NUEVO QR al rollo (${roll_code}-GLO)
   * - Actualiza etapa y Kardex de enrutamiento
   */
  async transformRoll({ roll_id, specification_id, meters_out, weight_out_kg, outputs, idempotency_key, scrap_meters = 0, scrap_weight_kg, scrap_reason, virgin_qr_code, operator_id, currentUser = null, notes }) {
    const allowCosts = canViewCosts(currentUser);

    return await sequelize.transaction(async (t) => {
      const roll = await ViajeroRoll.findByPk(roll_id, {
        include: [{ model: ProductionBom, as: 'bom' }],
        transaction: t,
        lock: { level: t.LOCK.UPDATE, of: ViajeroRoll },
      });

      if (!roll) {
        throw Object.assign(new Error(`El rollo con ID ${roll_id} no existe.`), { statusCode: 404 });
      }

      const idempotencyKey = String(idempotency_key || '').trim();
      const idempotencyInputs = Array.isArray(outputs) ? outputs : [{ virgin_qr_code, meters_out, weight_out_kg }];
      const inputQrCode = idempotencyInputQr(roll.stages_history, idempotencyKey, roll.qr_code);
      const requestHash = hashTransformationRequest({
        roll_id, input_qr_code: inputQrCode, specification_id,
        outputs: idempotencyInputs, scrap_meters, scrap_weight_kg, scrap_reason, notes,
      });
      const replay = idempotentResult(roll.stages_history, idempotencyKey, requestHash, operator_id);
      if (replay) return applyCostVisibility(replay, allowCosts);

      const routeState = getGloboRouteState(roll);
      if (!routeState || !routeState.isNext || !routeState.isAtPreviousStage || roll.status === 'TRANSFORMADO' || !roll.is_active) {
        throw Object.assign(new Error('El rollo no está autorizado para transformación en Liner/Globo. Siguiente etapa oficial: ' + roll.next_allowed_stage), { statusCode: 400 });
      }
      const globoArea = await requireConfiguredProcessArea(t);
      const pickedOrderItem = await CorteLaminadoOrderItem.findOne({
        where: { roll_id: roll.id, status: 'PICKED' },
        include: [{ model: CorteLaminadoOrder, as: 'order', where: { destination_area_code: 'GLOBO' } }],
        transaction: t, lock: { level: t.LOCK.UPDATE, of: CorteLaminadoOrderItem },
      });
      if (roll.current_stage === 'TELARES' && !pickedOrderItem) {
        throw Object.assign(new Error('La orden de Corte debe recoger este rollo y transferirlo al WIP de Globo antes de iniciar la transformación.'), { statusCode: 409, code: 'CORTE_ORDER_PICKUP_REQUIRED' });
      }
      if (pickedOrderItem) {
        const qrAtGlobo = await QrCode.findByPk(roll.virgin_qr_code_id, { transaction: t, lock: t.LOCK.UPDATE });
        const traceableAtGlobo = qrAtGlobo ? await TraceableItem.findOne({ where: { qr_code_id: qrAtGlobo.id }, transaction: t, lock: t.LOCK.UPDATE }) : null;
        if (!globoArea || Number(traceableAtGlobo?.current_area_id) !== Number(globoArea.id)) {
          throw Object.assign(new Error('La custodia del QR no está en el WIP de Globo; no se puede iniciar el proceso.'), { statusCode: 409, code: 'ROLL_NOT_IN_GLOBO_WIP' });
        }
      }

      const spec = await GloboSpecification.findByPk(specification_id, {
        include: [
          {
            model: GloboSpecificationMaterial,
            as: 'materials',
            include: [{ model: Material, as: 'material' }],
          },
        ],
        transaction: t,
      });

      if (!spec) throw Object.assign(new Error(`La especificación con ID ${specification_id} no existe.`), { statusCode: 404 });
      rollTransformation.validateSpecificationPayload(spec.toJSON(), 'GLOBO');
      if (!spec.is_active || !rollTransformation.compatibility(spec, roll, 'GLOBO')) {
        throw Object.assign(new Error('La especificación está inactiva o no es compatible con el rollo.'), { statusCode: 409, code: 'SPEC_NOT_COMPATIBLE' });
      }

      const scrapMeters = Number(scrap_meters || 0);
      const telaresScrapObservations = await telaresScrapObservationService.listForRoll(roll.id, t);
      const telaresScrapMeters = Number(telaresScrapObservations.reduce((sum, item) => sum + Number(item.scrap_meters), 0).toFixed(2));
      const telaresScrapWeightKg = Number(telaresScrapObservations.reduce((sum, item) => sum + Number(item.estimated_weight_kg), 0).toFixed(3));
      const scrapWeight = scrap_weight_kg === undefined || scrap_weight_kg === '' ? null : Number(scrap_weight_kg);
      const outputPlan = normalizeRollOutputs({
        specification: spec,
        outputs,
        virgin_qr_code,
        meters_out: meters_out == null ? roll.meters : meters_out,
        weight_out_kg: weight_out_kg == null ? roll.weight_kg : weight_out_kg,
        input_meters: Number(roll.meters),
        input_weight_kg: Number(roll.weight_kg),
        scrap_meters: scrapMeters,
        telares_scrap_meters: telaresScrapMeters,
      });
      const outMeters = outputPlan.total_meters_out;
      const outWeight = outputPlan.total_weight_out_kg;
      const processedMeters = Number((outMeters + scrapMeters).toFixed(2));
      if (outputPlan.output_count > 1 && !idempotencyKey) {
        throw Object.assign(new Error('La transformación de varios rollos requiere una clave de reintento.'), { statusCode: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' });
      }
      if (!(outMeters > 0) || !(outWeight > 0) || !Number.isFinite(scrapMeters) || scrapMeters < 0 || (scrapWeight !== null && (!Number.isFinite(scrapWeight) || scrapWeight < 0 || scrapWeight > Number(roll.weight_kg) + 0.01)) || Math.abs(processedMeters + telaresScrapMeters - Number(roll.meters)) > 0.02) {
        throw Object.assign(new Error(`La producción buena (${outMeters} m), merma de proceso (${scrapMeters} m) y defecto de Telares (${telaresScrapMeters} m) deben cubrir ${roll.meters} m de entrada.`), { statusCode: 400, code: 'PROCESS_METER_BALANCE' });
      }
      const { consumed: consumedMaterialsSummary, sourceQrConsumptions, materialCost: totalStageMaterialCost } = await rollTransformation.consumeWip({ spec, meters: processedMeters, areaId: globoArea.id, transaction: t, performedBy: operator_id });

      // 2. Calcular Nuevo Costo Transformado
      const previousCost = Number(roll.calculated_roll_cost || 0);
      const transformationIndex = Number(spec.cost_transformation_index || 1.0);
      const newTransformedCost = Number(((previousCost + totalStageMaterialCost) * transformationIndex).toFixed(4));

      // 3. Generar Nuevo QR para el Rollo Transformado
      const newQrCodeString = outputPlan.outputs[0].virgin_qr_code;
      const route = routeState.route;
      const globoIdx = route.indexOf('GLOBO');
      const nextStage = globoIdx + 1 < route.length ? route[globoIdx + 1] : 'TERMINADO';
      const isAwaitingCutDispatch = nextStage === 'CORTE';
      const isAwaitingSale = nextStage === 'VENTA';
      const isRouteComplete = nextStage === 'TERMINADO' || isAwaitingSale;
      if (outputPlan.output_count > 1) {
        return executeMultiRollTransformation({
          transaction: t, roll, spec, areaCode: 'GLOBO', areaId: globoArea.id, outputs: outputPlan.outputs,
          nextStage, isAwaitingSale, isAwaitingCutDispatch, isRouteComplete, pickedOrderItem,
          sourceQrConsumptions, consumedMaterialsSummary: applyCostVisibility({ consumed_materials: consumedMaterialsSummary }, allowCosts).consumed_materials, processedMeters, scrapMeters, scrapWeightKg: scrapWeight,
          scrapReason: scrap_reason, telaresScrapObservations, telaresScrapMeters, telaresScrapWeightKg,
          operatorId: operator_id, notes, idempotencyKey, requestHash, newTransformedCost,
          totalStageMaterialCost, previousCost, allowCosts,
        });
      }

      const qrRecord = await QrCode.findOne({ where: { qr_code: newQrCodeString }, transaction: t, lock: t.LOCK.UPDATE });
      const virginStatuses = new Set(['UNASSIGNED', 'ASSIGNED', 'GENERATED', 'AVAILABLE']);
      if (!qrRecord || !qrRecord.is_active || Number(qrRecord.assigned_area_id) !== Number(globoArea.id)
        || !virginStatuses.has(String(qrRecord.status || '').toUpperCase()) || qrRecord.entity_type || qrRecord.entity_id) {
        throw Object.assign(new Error('El QR escaneado no existe, no está virgen o no pertenece al lote de Liner/Globo.'), { statusCode: 409, code: 'GLOBO_OUTPUT_VIRGIN_QR_INVALID' });
      }
      if (await TraceableItem.findOne({ where: { qr_code_id: qrRecord.id }, transaction: t, lock: t.LOCK.UPDATE })) {
        throw Object.assign(new Error('El QR ya tiene trazabilidad y no puede reutilizarse.'), { statusCode: 409, code: 'GLOBO_OUTPUT_QR_ALREADY_USED' });
      }

      const specificationSnapshot = buildRollSpecificationSnapshot(spec, 'GLOBO', roll.route);
      const outputTraceable = await TraceableItem.create({
        qr_code_id: qrRecord.id,
        item_type: isRouteComplete ? 'FINISHED_PRODUCT' : 'INTERMEDIATE_PRODUCT',
        product_name: spec.output_product_name,
        origin_area_id: globoArea.id,
        current_area_id: globoArea.id,
        quantity_initial: outWeight,
        quantity_current: outWeight,
        unit: 'KG',
        status: isAwaitingSale ? 'PENDIENTE_VENTA' : isAwaitingCutDispatch ? 'PENDIENTE_TRANSFERENCIA' : 'DISPONIBLE',
        location: isAwaitingSale ? 'En espera de Venta' : isAwaitingCutDispatch ? 'Liner/Globo · pendiente de despacho a Corte' : 'WIP Liner/Globo',
        metadata: { output_pti_code: spec.output_pti_code, specification_id: spec.id, specification_code: spec.code, meters: outMeters, scrap_meters: scrapMeters, configuration_snapshot: specificationSnapshot },
        created_by: operator_id || null,
      }, { transaction: t });
      await TraceabilityMovement.create({ traceable_item_id: outputTraceable.id, qr_code_id: qrRecord.id, movement_type: isRouteComplete ? 'FINALIZACION' : 'GENERACION_INTERMEDIA', from_area_id: globoArea.id, to_area_id: globoArea.id, quantity: outWeight, unit: 'KG', balance_after: outWeight, reference_folio: spec.code, notes: `Generación de PTI ${spec.output_pti_code} en Globo`, metadata: { output_qr: newQrCodeString, meters: outMeters, specification_code: spec.code }, performed_by: operator_id || null }, { transaction: t });
      for (const source of sourceQrConsumptions) {
        const generatedShare = outWeight * source.quantity_used_kg / Math.max(sourceQrConsumptions.reduce((sum, row) => sum + row.quantity_used_kg, 0), 0.001);
        await TraceabilityLink.create({
          parent_traceable_item_id: source.traceable_item_id,
          child_traceable_item_id: outputTraceable.id,
          parent_qr_code_id: source.qr_code_id,
          child_qr_code_id: qrRecord.id,
          link_type: 'TRANSFORMACION',
          quantity_used: source.quantity_used_kg,
          quantity_generated: Number(generatedShare.toFixed(3)),
          scrap_quantity: scrapWeight > 0 ? Number((scrapWeight * source.quantity_used_kg / Math.max(sourceQrConsumptions.reduce((sum, row) => sum + row.quantity_used_kg, 0), 0.001)).toFixed(3)) : 0,
          unit: 'KG',
          process_area_id: globoArea.id,
          notes: `Consumo de ${source.qr_code} para ${spec.output_pti_code}`,
          metadata: { material_id: source.material_id, specification_code: spec.code, processed_meters: processedMeters },
          created_by: operator_id || null,
        }, { transaction: t });
      }

      const previousQr = await QrCode.findOne({ where: { qr_code: roll.qr_code }, transaction: t, lock: t.LOCK.UPDATE });
      if (previousQr) {
        const previousTraceable = await TraceableItem.findOne({ where: { qr_code_id: previousQr.id }, transaction: t, lock: t.LOCK.UPDATE });
        if (previousTraceable) {
          await TraceabilityLink.create({
            parent_traceable_item_id: previousTraceable.id, child_traceable_item_id: outputTraceable.id,
            parent_qr_code_id: previousQr.id, child_qr_code_id: qrRecord.id, link_type: 'TRANSFORMACION',
            quantity_used: Number(roll.weight_kg), quantity_generated: outWeight,
            scrap_quantity: Number((Number(scrap_weight_kg || 0) + telaresScrapWeightKg).toFixed(3)), unit: 'KG', process_area_id: globoArea.id,
            notes: `Transformación de rollo en GLOBO; PTI ${spec.output_pti_code}`,
            metadata: { input_meters: Number(roll.meters), good_meters: outMeters, process_scrap_meters: scrapMeters, telares_scrap_meters: telaresScrapMeters, telares_scrap_observation_ids: telaresScrapObservations.map((item) => item.id), scrap_reason: scrap_reason || null },
            created_by: operator_id || null,
          }, { transaction: t });
          previousTraceable.quantity_current = 0;
          previousTraceable.status = 'CONSUMIDO';
          await previousTraceable.save({ transaction: t });
          await TraceabilityMovement.create({ traceable_item_id: previousTraceable.id, qr_code_id: previousQr.id, movement_type: 'CONSUMO_PROCESO', from_area_id: globoArea.id, to_area_id: globoArea.id, quantity: Number(roll.weight_kg), unit: 'KG', balance_after: 0, reference_folio: spec.code, notes: `Transformado a PTI ${spec.output_pti_code}`, metadata: { output_qr: newQrCodeString, good_meters: outMeters, process_scrap_meters: scrapMeters, telares_scrap_meters: telaresScrapMeters, telares_scrap_weight_estimated_kg: telaresScrapWeightKg }, performed_by: operator_id || null }, { transaction: t });
        }
      }
      if (scrapMeters > 0 || Number(scrap_weight_kg || 0) > 0) {
        if (!previousQr) throw Object.assign(new Error('No se pudo identificar el QR de origen para registrar la merma.'), { statusCode: 409 });
        await AreaProcessScrapLog.create({ area_id: globoArea.id, viajero_roll_id: roll.id, source_qr_code_id: previousQr.id, output_qr_code_id: qrRecord.id, output_pti_code: spec.output_pti_code, specification_code: spec.code, processed_meters: processedMeters, good_meters: outMeters, scrap_meters: scrapMeters, good_weight_kg: outWeight, scrap_weight_kg: scrapWeight, reason: scrap_reason || null, notes: notes || null, recorded_by: operator_id || null }, { transaction: t });
      }

      // 5. Actualizar Historial y Rollo
      const history = Array.isArray(roll.stages_history) ? [...roll.stages_history] : [];
      history.push({
        stage: 'GLOBO',
        action: 'TRANSFORMADO',
        previous_qr: roll.qr_code,
        new_qr_code: newQrCodeString,
        specification_id: spec.id,
        specification_code: spec.code,
        configuration_snapshot: specificationSnapshot,
        meters_in: Number(roll.meters),
        processed_meters: processedMeters,
        scrap_meters: scrapMeters,
        telares_scrap_meters: telaresScrapMeters,
        telares_scrap_weight_estimated_kg: telaresScrapWeightKg,
        telares_scrap_observation_ids: telaresScrapObservations.map((item) => item.id),
        scrap_weight_kg: scrap_weight_kg == null ? null : Number(scrap_weight_kg),
        meters_out: outMeters,
        weight_in_kg: Number(roll.weight_kg),
        weight_out_kg: outWeight,
        previous_cost: previousCost,
        stage_material_cost: totalStageMaterialCost,
        transformation_index: transformationIndex,
        new_transformed_cost: newTransformedCost,
        operator_id: operator_id,
        timestamp: new Date().toISOString(),
      });

      await roll.update(
        {
          current_stage: 'GLOBO',
          next_allowed_stage: nextStage,
          qr_code: newQrCodeString,
          virgin_qr_code_id: qrRecord.id,
          meters: outMeters,
          weight_kg: outWeight,
          status: isAwaitingSale ? 'PENDIENTE_VENTA' : isAwaitingCutDispatch ? 'PENDIENTE_TRANSFERENCIA' : isRouteComplete ? 'TRANSFORMADO' : 'DISPONIBLE',
          calculated_roll_cost: newTransformedCost,
          stages_history: history,
        },
        { transaction: t }
      );

      const pickedOrderItems = await CorteLaminadoOrderItem.findAll({
        where: { roll_id: roll.id, status: 'PICKED' },
        include: [{ model: CorteLaminadoOrder, as: 'order', where: { destination_area_code: 'GLOBO' } }],
        transaction: t,
      });
      for (const item of pickedOrderItems) {
        await item.update({ status: isAwaitingCutDispatch ? 'AWAITING_DISPATCH' : 'PROCESSED', processed_at: new Date() }, { transaction: t });
        const unfinished = await CorteLaminadoOrderItem.count({ where: { order_id: item.order_id, status: { [Op.in]: ['REQUESTED', 'PICKED'] } }, transaction: t });
        if (unfinished === 0) {
          const awaitingDispatch = await CorteLaminadoOrderItem.count({ where: { order_id: item.order_id, status: 'AWAITING_DISPATCH' }, transaction: t });
          await CorteLaminadoOrder.update({ status: awaitingDispatch ? 'AWAITING_DISPATCH' : 'PROCESSED' }, { where: { id: item.order_id }, transaction: t });
        }
      }

      if (previousQr) await previousQr.update({ status: 'TRANSFORMED', is_active: false }, { transaction: t });
      await qrRecord.update({ status: 'ACTIVE', assigned_area_id: globoArea.id, current_area_id: globoArea.id, entity_type: 'VIAJERO_ROLL', entity_id: roll.id, used_by: operator_id || null, used_at: new Date() }, { transaction: t });

      // 6. Registrar en Kardex de Enrutamiento
      await ViajeroRoutingLog.create(
        {
          viajero_roll_id: roll.id,
          from_stage: 'TELARES',
          to_stage: 'GLOBO',
          area_id: globoArea.id,
          operator_id: operator_id,
          action: 'TRANSFORMACION_AREA',
          meters_in: roll.meters,
          meters_out: outMeters,
          weight_in_kg: roll.weight_kg,
          weight_out_kg: outWeight,
          notes: notes || `Rollo transformado bajo especificación ${spec.code}. Nuevo QR generado: ${newQrCodeString}`,
        },
        { transaction: t }
      );

      // 7. Si la siguiente estación es LAMINADO, notificar a sus supervisores
      if (nextStage === 'LAMINADO') {
        {
          const targetRole = await Role.findOne({ where: { code: 'SUPERVISOR_LAMINADO' }, transaction: t });
          const adminRole = await Role.findOne({ where: { code: 'ADMIN_LAMINADO' }, transaction: t });
          const roleIds = [targetRole?.id, adminRole?.id].filter(Boolean);
          if (roleIds.length > 0) {
            const supervisors = await User.findAll({ where: { role_id: { [Op.in]: roleIds }, is_active: true }, transaction: t });
            for (const sup of supervisors) {
              await Notification.create({
                recipient_id: sup.id,
                sender_id: operator_id,
                type: 'INFO',
                title: 'Rollo de Globo Encaminado a Laminado',
                message: 'Rollo ' + newQrCodeString + ' completó Liner/Globo y avanza a Laminado.',
              }, { transaction: t });
            }
          }
        }
      }

      const result = {
        success: true,
        roll: {
          id: roll.id,
          roll_code: roll.roll_code,
          qr_code: newQrCodeString,
          meters: outMeters,
          weight_kg: outWeight,
          current_stage: 'GLOBO',
          next_allowed_stage: nextStage,
          route: roll.route,
          calculated_roll_cost: allowCosts ? newTransformedCost : null,
        },
        new_qr_code: newQrCodeString,
        new_transformed_cost: allowCosts ? newTransformedCost : null,
        consumed_materials: applyCostVisibility({ consumed_materials: consumedMaterialsSummary }, allowCosts).consumed_materials,
        scrap: { processed_meters: processedMeters, good_meters: outMeters, scrap_meters: scrapMeters, scrap_weight_kg: scrap_weight_kg == null ? null : Number(scrap_weight_kg) },
        message: `✔ Rollo transformado exitosamente en GLOBO. Nuevo QR asignado: ${newQrCodeString}`,
      };
      if (idempotencyKey) {
        const entry = history[history.length - 1];
        entry.idempotency_key = idempotencyKey;
        entry.idempotency_payload_hash = requestHash;
        entry.idempotent_result = result;
        await roll.update({ stages_history: history }, { transaction: t });
      }
      return result;
    });
  }
}

module.exports = new GloboService();
