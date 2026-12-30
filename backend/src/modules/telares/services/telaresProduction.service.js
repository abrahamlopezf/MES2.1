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


class TelaresProductionService {
  async startLoomRun({ loom_id, bom_id, operator_id, shift, meters_planned, weight_planned_kg, notes }) {
    const t = await sequelize.transaction();
    try {
      const loom = await Loom.findByPk(loom_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!loom) throw new Error(`Telar ID ${loom_id} no encontrado.`);

      const existingRun = await LoomRun.findOne({
        where: { loom_id, status: 'EN_PROCESO' },
        transaction: t,
      });
      if (existingRun) {
        throw new Error(`El ${loom.name} ya tiene una corrida activa en proceso (${existingRun.folio}).`);
      }

      const bom = await ProductionBom.findByPk(bom_id, {
        include: [{ model: ProductionBomItem, as: 'items', include: [{ model: PtiProduct, as: 'ptiProduct' }] }],
        transaction: t,
      });
      if (!bom) throw new Error(`Receta / BOM ID ${bom_id} no encontrada.`);
      if (!bom.is_active || bom.is_provisional) {
        throw Object.assign(new Error(`La ficha ${bom.name} está inactiva o provisional; no se puede iniciar una corrida hasta confirmar sus datos de proceso.`), { statusCode: 409, code: 'BOM_NOT_PRODUCTION_READY' });
      }
      if (!loom.subarea_id || Number(bom.subarea_id || 0) !== Number(loom.subarea_id)) {
        throw Object.assign(new Error(`La ficha ${bom.name} pertenece a otra subárea. Verifica que la máquina y el PTI sean ambos de Rollo o ambos de Banda.`), { statusCode: 409, code: 'TELARES_SUBAREA_MISMATCH' });
      }
      let plannedMeters = Number(meters_planned || 0);
      const plannedWeightKg = Number(weight_planned_kg || 0);
      const estimatedKgPerMeter = estimateBomFabricWeightKg(bom, 1);
      if (plannedWeightKg > 0) {
        if (!estimatedKgPerMeter || estimatedKgPerMeter <= 0) throw Object.assign(new Error(`La ficha ${bom.name} no tiene ancho, onzas y factor de conversión, ni gramaje de referencia para convertir kg a metros.`), { statusCode: 409 });
        plannedMeters = plannedWeightKg / estimatedKgPerMeter;
      }
      if (!Number.isFinite(plannedMeters) || plannedMeters <= 0) throw Object.assign(new Error('Indica una meta válida de metros o peso.'), { statusCode: 400 });
      const supportedBoms = Array.isArray(loom.supported_bom_ids) ? loom.supported_bom_ids.map(Number) : [];
      if (supportedBoms.length && !supportedBoms.includes(Number(bom.id))) {
        throw new Error(`El telar ${loom.name} no está habilitado para producir ${bom.name}.`);
      }

      const availability = await this.assessLoomPtiAvailability({ loomId: loom.id, bom, plannedMeters, plannedWeightKg: plannedWeightKg > 0 ? plannedWeightKg : null, transaction: t });
      if (!availability.sufficient) {
        await this.notifyTelaresSupervisors({ loom, bom, plannedMeters: Number(plannedMeters.toFixed(2)), shortages: availability.shortages }, operator_id);
        const error = new Error(`WIP insuficiente para ${bom.name} en ${loom.name}. Se notificó al Supervisor de Telares con el faltante y los QRs sugeridos por FIFO.`);
        error.statusCode = 409;
        error.code = 'PTI_WIP_INSUFFICIENT';
        error.details = availability.shortages;
        throw error;
      }

      // Generar Folio único con fecha de CDMX (CST)
      const dateStr = getCdmxDateString().replace(/-/g, '');
      const count = await LoomRun.count({ transaction: t });
      const folio = `RUN-TEL-${dateStr}-${(count + 1).toString().padStart(4, '0')}`;

      const run = await LoomRun.create(
        {
          folio,
          loom_id,
          bom_id,
          operator_id: operator_id || null,
          shift: shift || getCdmxShift().shiftCode,
          status: 'EN_PROCESO',
          warp_rack_id: loom.active_warp_rack_id || null,
          weft_rack_id: loom.active_weft_rack_id || null,
          meters_planned: Number(plannedMeters.toFixed(2)),
          weight_planned_kg: plannedWeightKg > 0 ? Number(plannedWeightKg.toFixed(3)) : (estimateBomFabricWeightKg(bom, plannedMeters) ?? Number((plannedMeters * Number(bom.target_weight_g_per_m || 0) / 1000).toFixed(3))),
          meters_produced: 0.0,
          total_weight_produced_kg: 0.0,
          total_pti_consumed_kg: 0.0,
          rolls_produced_count: 0,
          started_at: new Date(),
          notes: notes || null,
        },
        { transaction: t }
      );

      await loom.update(
        {
          status: 'EN_PRODUCCION',
          current_bom_id: bom.id,
        },
        { transaction: t }
      );

      await t.commit();
      return run;
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  /**
   * Registrar producción de rollo de tela, generar QR Viajero con Enrutamiento y ejecutar BACKFLUSHING
   * Formato Estricto de Código (PDF Pág 2): [TELAR]-[TURNO]-[NUM_ROLLO]-[NOMINA] (Ej: 10-3-24-1200)
   * Manejo de Creel WIP (días sin consumo de racks vs días con consumo de creel o racks)
   */
  async finishRollAndBackflush({ run_id, meters, weight_kg, operator_id, recorded_by, shift_supervisor_id, operator_segments, custom_route, notes, shift_number, operator_nomina, idempotency_key, virgin_qr_code }) {
    const virginQrValue = String(virgin_qr_code || '').trim();
    if (!virginQrValue) throw Object.assign(new Error('Escanea un QR virgen solicitado a Almacén para identificar el rollo o banda terminada.'), { statusCode: 400, code: 'TELARES_OUTPUT_QR_REQUIRED' });
    const idempotencyKey = String(idempotency_key || '').trim();
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(idempotencyKey)) {
      throw Object.assign(new Error('No se pudo asegurar el registro contra envíos duplicados. Actualiza la pantalla y vuelve a intentarlo.'), { statusCode: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' });
    }
    const requestFingerprint = JSON.stringify({
      run_id: Number(run_id), meters: Number(meters), weight_kg: Number(weight_kg),
      operator_id: Number(operator_id) || null, recorded_by: Number(recorded_by) || null,
      shift_supervisor_id: Number(shift_supervisor_id) || null,
      operator_segments: operator_segments || [], custom_route: custom_route || [],
      notes: String(notes || ''), shift_number: Number(shift_number) || null,
      operator_nomina: String(operator_nomina || ''),
      virgin_qr_code: virginQrValue,
    });
    const payloadHash = createHash('sha256').update(requestFingerprint).digest('hex');
    const t = await sequelize.transaction();
    try {
      await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:idempotencyKey))', {
        replacements: { idempotencyKey },
        transaction: t,
      });
      const priorRoll = await ViajeroRoll.findOne({ where: { idempotency_key: idempotencyKey }, transaction: t });
      if (priorRoll) {
        if (priorRoll.idempotency_payload_hash !== payloadHash) {
          throw Object.assign(new Error('Este intento ya se usó con datos distintos. Revisa el formulario y vuelve a enviar.'), { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
        }
        const [priorBackflush, priorRun] = await Promise.all([
          LoomBackflushConsumption.findAll({ where: { viajero_roll_id: priorRoll.id }, order: [['id', 'ASC']], transaction: t }),
          LoomRun.findByPk(priorRoll.run_id, { transaction: t }),
        ]);
        await t.commit();
        return {
          success: true,
          idempotent_replay: true,
          roll: priorRoll,
          backflush: priorBackflush,
          run_summary: {
            folio: priorRun?.folio || null,
            meters_produced: Number(priorRun?.meters_produced || 0),
            rolls_count: Number(priorRun?.rolls_produced_count || 0),
            roll_code: priorRoll.roll_code,
            calculated_roll_cost: priorRoll.cost_data_complete ? priorRoll.calculated_roll_cost : null,
          },
        };
      }
      const runIdNum = Number(run_id);
      if (!runIdNum || isNaN(runIdNum)) {
        throw new Error('Se requiere un ID de corrida de telar válido (run_id).');
      }

      const run = await LoomRun.findByPk(runIdNum, {
        include: [
          { model: Loom, as: 'loom' },
          {
            model: ProductionBom,
            as: 'bom',
            include: [{ model: ProductionBomItem, as: 'items', include: ['ptiProduct'] }],
          },
        ],
        transaction: t,
        lock: { level: t.LOCK.UPDATE, of: LoomRun },
      });

      if (!run) throw new Error(`Corrida ID ${run_id} no encontrada.`);
      if (run.status !== 'EN_PROCESO') throw new Error(`La corrida ${run.folio} no se encuentra en estado EN_PROCESO.`);

      const qrArea = await Area.findOne({ where: { code: 'TELARES' }, transaction: t });
      if (!qrArea) throw Object.assign(new Error('No está configurada el área Telares para validar sus etiquetas.'), { statusCode: 409 });
      const outputQr = await QrCode.findOne({ where: { qr_code: virginQrValue }, transaction: t, lock: t.LOCK.UPDATE });
      if (!outputQr || !outputQr.is_active) throw Object.assign(new Error('El QR no existe o está inactivo. Solicita un lote vigente a Almacén.'), { statusCode: 409, code: 'TELARES_OUTPUT_QR_INVALID' });
      if (Number(outputQr.assigned_area_id) !== Number(qrArea.id)) throw Object.assign(new Error('Este QR no está asignado a Telares. Escanea una etiqueta virgen del lote solicitado para esta área.'), { statusCode: 409, code: 'TELARES_OUTPUT_QR_WRONG_AREA' });
      const qrStatus = String(outputQr.status || '').toUpperCase();
      if (!['UNASSIGNED', 'ASSIGNED'].includes(qrStatus) || outputQr.entity_type || outputQr.entity_id || ['IN_USE', 'CONSUMED', 'CANCELADO', 'DANADO'].includes(qrStatus)) {
        throw Object.assign(new Error('Este QR ya fue usado, cancelado o asignado a otro registro.'), { statusCode: 409, code: 'TELARES_OUTPUT_QR_ALREADY_USED' });
      }
      const existingQrItem = await TraceableItem.findOne({ where: { qr_code_id: outputQr.id }, transaction: t, lock: t.LOCK.UPDATE });
      if (existingQrItem) throw Object.assign(new Error('Este QR ya tiene un elemento de trazabilidad asociado.'), { statusCode: 409, code: 'TELARES_OUTPUT_QR_ALREADY_USED' });

      const outputMeasures = validateOutputMeasures(meters, weight_kg);
      const numMeters = outputMeasures.meters;
      const numWeightKg = outputMeasures.weight_kg;

      const supervisorId = Number(shift_supervisor_id);
      if (!Number.isInteger(supervisorId) || supervisorId <= 0) {
        throw Object.assign(new Error('Selecciona al supervisor responsable del turno antes de cerrar el rollo.'), { statusCode: 400 });
      }
      const supervisor = await User.findByPk(supervisorId, {
        include: [{ model: Role, as: 'role', include: [{ model: Area, as: 'area' }] }],
        transaction: t,
      });
      if (!supervisor?.is_active || !isSupervisor(supervisor) || getUserAreaCode(supervisor) !== 'TELARES') {
        throw Object.assign(new Error('El supervisor seleccionado debe estar activo y pertenecer a Telares.'), { statusCode: 400 });
      }
      if (!Array.isArray(operator_segments) || operator_segments.length === 0) {
        throw Object.assign(new Error('Registra al menos un operador y el tramo de metros que intervino en este rollo.'), { statusCode: 400 });
      }
      const normalizedSegments = operator_segments.map((segment, index) => {
        const segmentOperatorId = Number(segment.operator_id);
        const segmentShift = Number(segment.shift_number);
        const metersStart = Number(segment.meters_start);
        const metersEnd = Number(segment.meters_end);
        const weightStart = segment.weight_start_kg == null || segment.weight_start_kg === '' ? null : Number(segment.weight_start_kg);
        const weightEnd = segment.weight_end_kg == null || segment.weight_end_kg === '' ? null : Number(segment.weight_end_kg);
        if (!Number.isInteger(segmentOperatorId) || segmentOperatorId <= 0) throw Object.assign(new Error(`Selecciona un operador válido para el tramo ${index + 1}.`), { statusCode: 400 });
        if (!Number.isInteger(segmentShift) || segmentShift < 1 || segmentShift > 3) throw Object.assign(new Error(`Selecciona un turno válido para el tramo ${index + 1}.`), { statusCode: 400 });
        if (!Number.isFinite(metersStart) || !Number.isFinite(metersEnd) || metersStart < 0 || metersEnd <= metersStart || metersEnd > numMeters) {
          throw Object.assign(new Error(`El tramo ${index + 1} debe estar dentro de 0 y ${numMeters} metros, con inicio menor al fin.`), { statusCode: 400 });
        }
        if ((weightStart == null) !== (weightEnd == null)
          || (weightStart != null && (!Number.isFinite(weightStart) || !Number.isFinite(weightEnd) || weightStart < 0 || weightEnd <= weightStart || weightEnd > numWeightKg))) {
          throw Object.assign(new Error(`El rango de peso del tramo ${index + 1} debe ser válido y quedar dentro de 0 y ${numWeightKg} kg.`), { statusCode: 400 });
        }
        return {
          operator_id: segmentOperatorId,
          shift_number: segmentShift,
          meters_start: metersStart,
          meters_end: metersEnd,
          weight_start_kg: weightStart,
          weight_end_kg: weightEnd,
          notes: String(segment.notes || '').trim() || null,
        };
      });
      validateOperatorMeterCoverage(normalizedSegments, numMeters);
      validateOperatorWeightCoverage(normalizedSegments, numWeightKg);
      const operatorUsers = await User.findAll({
        where: { id: [...new Set(normalizedSegments.map((segment) => segment.operator_id))] },
        include: [{ model: Role, as: 'role', include: [{ model: Area, as: 'area' }] }],
        transaction: t,
      });
      for (const segment of normalizedSegments) {
        const person = operatorUsers.find((candidate) => Number(candidate.id) === segment.operator_id);
        if (!person?.is_active || isSupervisor(person) || getUserAreaCode(person) !== 'TELARES') {
          throw Object.assign(new Error('Cada tramo debe asignarse a un operador activo de Telares.'), { statusCode: 400 });
        }
      }
      const primaryOperator = operatorUsers.find((person) => Number(person.id) === normalizedSegments[0].operator_id);

      const bom = run.bom;
      const availability = await this.assessLoomPtiAvailability({ loomId: run.loom_id, bom, plannedMeters: numMeters, plannedWeightKg: numWeightKg, transaction: t });
      if (!availability.sufficient) {
        const error = new Error(`WIP insuficiente para registrar ${numMeters} m del rollo ${bom.output_product_name || bom.name}. Se notificará al Supervisor de Telares con el faltante y los QRs FIFO.`);
        error.statusCode = 409;
        error.code = 'PTI_WIP_INSUFFICIENT';
        error.shortageNotification = { loom: run.loom, bom, plannedMeters: numMeters, shortages: availability.shortages };
        error.details = availability.shortages;
        throw error;
      }
      const widthCm = Number(bom.target_width_cm || 50.0);
      const grammage = (numWeightKg * 1000) / numMeters;

      // 1. Determinar Ruta Oficial del QR Viajero
      const bomProductKind = String(bom.product_kind || 'ROLLO_TELA').trim().toUpperCase();
      const officialRoute = this.normalizeProductionRoute(
        custom_route,
        bomProductKind
      );
      const configuredRoutes = Array.isArray(bom.allowed_routes) && bom.allowed_routes.length
        ? bom.allowed_routes
        : [bom.default_route];
      const routeKey = (route) => JSON.stringify(route.map((stage) => String(stage).toUpperCase()));
      if (!configuredRoutes.some((configuredRoute) => routeKey(this.normalizeProductionRoute(configuredRoute, bomProductKind)) === routeKey(officialRoute))) {
        throw Object.assign(new Error('La ruta elegida no está autorizada en el catálogo para este PTI. Selecciona una de las rutas de su ficha técnica.'), { statusCode: 400, code: 'PRODUCTION_ROUTE_NOT_ALLOWED' });
      }
      const corteManagedRoutes = configuredRoutes
        .map((configuredRoute) => this.normalizeProductionRoute(configuredRoute, bomProductKind))
        .filter((configuredRoute) => bomProductKind === 'ROLLO_TELA' && configuredRoute.includes('LAMINADO'));
      if (corteManagedRoutes.length) {
        const canonicalCorteRoute = corteManagedRoutes.find((candidate) => candidate.includes('CORTE')) || corteManagedRoutes[0];
        if (routeKey(officialRoute) !== routeKey(canonicalCorteRoute)) {
          throw Object.assign(new Error('La ruta de este rollo con opción de Laminado la determina la ficha técnica. Corte decide después si solicita el rollo; Telares no debe elegir otra ruta.'), { statusCode: 409, code: 'CORTE_MANAGED_LAMINATION_ROUTE' });
        }
      }
      const currentStage = 'TELARES';
      const nextAllowedStage = officialRoute[1];

      // 2. CODIFICACIÓN ESTRICTA DEL ROLLO (PDF PÁGINA 2):
      // [NÚMERO DE TELAR]-[TURNO DE TRABAJO]-[NÚMERO DE ROLLO]-[NÚMERO DE NÓMINA] (Ej: 10-3-24-1200)
      const loomNumber = run.loom.loom_number || parseInt(run.loom.code.replace(/\D/g, ''), 10) || run.loom.id;

      let shiftNum = 1;
      if (shift_number) {
        shiftNum = Number(shift_number);
      } else if (run.shift) {
        if (run.shift.includes('2')) shiftNum = 2;
        else if (run.shift.includes('3')) shiftNum = 3;
        else shiftNum = 1;
      } else {
        shiftNum = getCdmxShift().shiftNumber;
      }

      // Consecutivo histórico de rollos fabricados por este telar
      const previousRollsOnLoom = await ViajeroRoll.count({
        where: { loom_id: run.loom_id },
        transaction: t,
      });
      const rollSeq = Math.max(Number(run.loom.total_rolls_produced || 0), previousRollsOnLoom) + 1;

      // Número de nómina del operador de turno
      const opNomina = String(primaryOperator?.numero_nomina || '').trim();
      if (!opNomina) {
        throw Object.assign(new Error('El operador principal no tiene número de nómina registrado. Completa su perfil antes de generar el QR viajero.'), { statusCode: 400, code: 'OPERATOR_PAYROLL_REQUIRED' });
      }

      // Construcción del código exacto
      let rollCode = `${loomNumber}-${shiftNum}-${rollSeq}-${opNomina}`;
      let collision = 0;
      let finalRollSequence = rollSeq;
      while (await ViajeroRoll.findOne({ where: { roll_code: rollCode }, transaction: t })) {
        collision++;
        finalRollSequence = rollSeq + collision;
        rollCode = `${loomNumber}-${shiftNum}-${finalRollSequence}-${opNomina}`;
      }
      const qrCode = virginQrValue;

      // 3. Cálculo de Transformación de Costo (Editable en el BOM)
      const costTransformationIndex = Number(bom.cost_transformation_index || 1.0000);
      let totalBasePtiCost = 0;
      let costDataComplete = true;
      let calculatedRollCost = 0;

      // 4. Crear Registro de Rollo con QR Viajero
      const now = new Date();
      const initialHistory = [
        {
          stage: 'TELARES',
          action: 'PRODUCIDO',
          loom_code: run.loom.code,
          loom_number: loomNumber,
          shift_number: shiftNum,
          roll_sequence: finalRollSequence,
          operator_nomina: opNomina,
          meters: numMeters,
          weight_kg: numWeightKg,
          calculated_roll_cost: null,
          cost_data_complete: false,
          cost_transformation_index: costTransformationIndex,
          timestamp: now.toISOString(),
          operator_id,
        },
      ];

      const viajeroRoll = await ViajeroRoll.create(
        {
          qr_code: qrCode,
          virgin_qr_code_id: outputQr.id,
          roll_code: rollCode,
          idempotency_key: idempotencyKey,
          idempotency_payload_hash: payloadHash,
          run_id: run.id,
          loom_id: run.loom_id,
          bom_id: bom.id,
          operator_id: operator_id || run.operator_id,
          shift_supervisor_id: supervisorId,
          meters: numMeters,
          weight_kg: numWeightKg,
          width_cm: widthCm,
          grammage_g_per_m: grammage,
          route: officialRoute,
          current_stage: currentStage,
          next_allowed_stage: nextAllowedStage,
          stages_history: initialHistory,
          status: 'DISPONIBLE',
          is_active: true,
          loom_number: loomNumber,
          shift_number: shiftNum,
          roll_sequence: finalRollSequence,
          operator_nomina: opNomina,
          cost_transformation_index: costTransformationIndex,
          calculated_roll_cost: 0,
          ounces_yd2: bom.ounces_yd2,
          fabric_type: bom.fabric_type,
          tape_color: bom.tape_color,
          product_kind: bom.product_kind || 'ROLLO_TELA',
          output_product_name: bom.output_product_name || bom.name,
          output_color: bom.output_color,
          output_width_value: bom.output_width_value,
          output_width_unit: bom.output_width_unit,
          output_denier: bom.output_denier,
          tensile_strength_lb: bom.tensile_strength_lb,
          units_per_pallet: bom.units_per_pallet,
          packaging_type: bom.packaging_type,
        },
        { transaction: t }
      );

      await outputQr.update({
        purpose: 'TELARES_ROLL',
        status: 'IN_USE',
        current_area_id: qrArea.id,
        entity_type: 'VIAJERO_ROLL',
        entity_id: viajeroRoll.id,
        used_by: recorded_by || operator_id || null,
        used_at: now,
      }, { transaction: t });
      await TraceableItem.create({
        qr_code_id: outputQr.id,
        item_type: 'FINISHED_PRODUCT',
        product_name: bom.output_product_name || bom.name,
        origin_area_id: qrArea.id,
        current_area_id: qrArea.id,
        quantity_initial: numWeightKg,
        quantity_current: numWeightKg,
        unit: 'KG',
        status: 'DISPONIBLE',
        reference_folio: rollCode,
        location: run.loom?.name || null,
        metadata: { roll_code: rollCode, bom_code: bom.code, bom_id: bom.id, meters: numMeters, weight_kg: numWeightKg, route: officialRoute, loom_id: run.loom_id, shift_number: shiftNum },
        created_by: recorded_by || operator_id || null,
        updated_by: recorded_by || operator_id || null,
      }, { transaction: t });
      await TraceabilityEvent.create({
        qr_code_id: outputQr.id,
        entity_type: 'VIAJERO_ROLL',
        entity_id: String(viajeroRoll.id),
        event_type: 'FINALIZED',
        from_status: qrStatus,
        to_status: 'IN_USE',
        from_area_id: outputQr.assigned_area_id || null,
        to_area_id: qrArea.id,
        performed_by: recorded_by || operator_id,
        notes: `QR virgen asignado al producto de Telares ${rollCode}.`,
        metadata: { roll_code: rollCode, bom_code: bom.code, meters: numMeters, weight_kg: numWeightKg, route: officialRoute, loom_id: run.loom_id, run_id: run.id },
      }, { transaction: t });

      await ViajeroRollOperatorSegment.bulkCreate(normalizedSegments.map((segment) => ({
        viajero_roll_id: viajeroRoll.id,
        ...segment,
        recorded_by: recorded_by || null,
      })), { transaction: t });

      // 5. Consumir FIFO exclusivamente del WIP ya recibido por este telar.
      let totalPtiDeductedKg = 0;
      let totalSpoolsConsumed = 0;
      let totalWeightConsumed = 0;
      const backflushRecords = [];
      const currentCreelSpools = Number(run.loom.current_spools_count || 0);
      const currentCreelKg = Number(run.loom.current_wip_kg || 0);
      const requiredByProduct = this.calculateBomPtiDemand(bom, numMeters, numWeightKg);
      const trackedLoomWip = await LoomPtiWip.findAll({
        where: { loom_id: run.loom_id, pti_product_id: { [Op.in]: requiredByProduct.map(({ item }) => Number(item.pti_product_id)) }, quantity_remaining_spools: { [Op.gt]: 0 } },
        order: [['received_at', 'ASC'], ['id', 'ASC']],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      for (const demand of requiredByProduct) {
        const { item } = demand;
        const productRows = trackedLoomWip.filter((row) => Number(row.pti_product_id) === Number(item.pti_product_id) && Number(row.quantity_remaining_spools) > 0);
        const availablePieces = productRows.reduce((sum, row) => sum + Number(row.quantity_remaining_spools), 0);
        const availableKg = productRows.reduce((sum, row) => sum + Number(row.quantity_remaining_spools) * Number(row.unit_weight_kg), 0);
        const averageUnitWeight = availablePieces > 0 ? availableKg / availablePieces : 0;
        if (averageUnitWeight <= 0) throw Object.assign(new Error(`No hay peso unitario trazable en el WIP de ${item.ptiProduct?.code || item.pti_product_id}.`), { statusCode: 409 });
        const piecesToConsume = Number((demand.requiredSpools ?? Number(demand.requiredKg || 0) / averageUnitWeight).toFixed(3));
        const theoreticalKg = Number((demand.requiredKg ?? piecesToConsume * averageUnitWeight).toFixed(3));
        if (piecesToConsume > availablePieces + 0.001) {
          throw Object.assign(new Error(`WIP insuficiente para ${item.ptiProduct?.code || item.pti_product_id} en ${run.loom.name}: requiere ${piecesToConsume.toFixed(2)} bobinas y hay ${availablePieces.toFixed(2)}.`), { statusCode: 409 });
        }

        let piecesRemaining = piecesToConsume;
        for (const wipRow of productRows) {
          if (piecesRemaining <= 0.0001) break;
          if (!wipRow.source_rack_id) throw Object.assign(new Error(`El WIP de ${item.ptiProduct?.code || item.pti_product_id} carece de rack origen. Se requiere completar la trazabilidad antes de consumirlo.`), { statusCode: 409 });
          const balanceBefore = Number(wipRow.quantity_remaining_spools);
          const consumedPieces = Number(Math.min(balanceBefore, piecesRemaining).toFixed(3));
          const balanceAfter = Number((balanceBefore - consumedPieces).toFixed(3));
          // Keep all product precision in the backflush ledger. The aggregate
          // loom balance is rounded only once after summing the remaining FIFO
          // rows, otherwise per-row 3-decimal rounding creates cumulative drift.
          const consumedKg = Number((consumedPieces * Number(wipRow.unit_weight_kg)).toFixed(6));
          const unitCost = wipRow.unit_cost_per_kg == null ? null : Number(wipRow.unit_cost_per_kg);
          const materialCost = unitCost == null ? null : Number((consumedKg * unitCost).toFixed(4));
          const transformedCost = materialCost == null ? null : Number((materialCost * costTransformationIndex).toFixed(4));
          if (materialCost == null) costDataComplete = false;
          else totalBasePtiCost += materialCost;

          wipRow.quantity_remaining_spools = balanceAfter;
          await wipRow.save({ transaction: t });
          const consumptionEntry = await LoomBackflushConsumption.create({
            viajero_roll_id: viajeroRoll.id,
            loom_run_id: run.id,
            rack_id: wipRow.source_rack_id,
            source_loom_wip_item_id: wipRow.id,
            pti_product_id: item.pti_product_id,
            role: item.role,
            theoretical_kg: consumedKg,
            spools_consumed: consumedPieces,
            rack_balance_spools_before: balanceBefore,
            rack_balance_spools_after: balanceAfter,
            unit_cost_per_kg_snapshot: unitCost,
            material_cost_mxn: materialCost,
            transformation_index_snapshot: costTransformationIndex,
            transformed_cost_mxn: transformedCost,
          }, { transaction: t });
          backflushRecords.push(consumptionEntry);
          piecesRemaining = Number((piecesRemaining - consumedPieces).toFixed(3));
          totalSpoolsConsumed += consumedPieces;
          totalWeightConsumed += consumedKg;
          totalPtiDeductedKg += consumedKg;
        }
        if (piecesRemaining > 0.001) throw Object.assign(new Error(`La trazabilidad FIFO de ${item.ptiProduct?.code || item.pti_product_id} no cubre el consumo requerido.`), { statusCode: 409 });
        if (Math.abs(theoreticalKg - (demand.requiredKg ?? theoreticalKg)) > 0.02) {
          throw Object.assign(new Error(`La equivalencia peso/bobinas de ${item.ptiProduct?.code || item.pti_product_id} requiere conciliación.`), { statusCode: 409 });
        }
      }

      if (currentCreelSpools + 0.001 < totalSpoolsConsumed || currentCreelKg + 0.001 < totalWeightConsumed) {
        throw Object.assign(new Error(`El saldo agregado de ${run.loom.name} no concuerda con su desglose por PTI. Requiere conciliación antes de registrar producción.`), { statusCode: 409 });
      }
      const remainingWipKg = trackedLoomWip.reduce(
        (sum, row) => sum + Number(row.quantity_remaining_spools || 0) * Number(row.unit_weight_kg || 0),
        0,
      );
      await run.loom.update({
        current_spools_count: Number(Math.max(0, currentCreelSpools - totalSpoolsConsumed).toFixed(3)),
        current_wip_kg: Number(Math.max(0, remainingWipKg).toFixed(3)),
        total_rolls_produced: finalRollSequence,
      }, { transaction: t });

      calculatedRollCost = costDataComplete ? Number((totalBasePtiCost * costTransformationIndex).toFixed(4)) : 0;
      const updatedProductionHistory = [...initialHistory];
      updatedProductionHistory[0] = {
        ...updatedProductionHistory[0],
        material_cost_mxn: costDataComplete ? Number(totalBasePtiCost.toFixed(4)) : null,
        calculated_roll_cost: costDataComplete ? calculatedRollCost : null,
        cost_data_complete: costDataComplete,
        cost_transformation_index: costTransformationIndex,
      };
      await viajeroRoll.update({
        calculated_roll_cost: costDataComplete ? calculatedRollCost : null,
        cost_data_complete: costDataComplete,
        stages_history: updatedProductionHistory,
      }, { transaction: t });

      // 6. Actualizar Acumulados de la Corrida
      const updatedMeters = Number(run.meters_produced) + numMeters;
      const updatedWeight = Number(run.total_weight_produced_kg) + numWeightKg;
      const updatedPtiConsumed = Number((Number(run.total_pti_consumed_kg) + totalPtiDeductedKg).toFixed(3));
      const updatedRollsCount = run.rolls_produced_count + 1;

      await run.update(
        {
          meters_produced: updatedMeters,
          total_weight_produced_kg: updatedWeight,
          total_pti_consumed_kg: updatedPtiConsumed,
          rolls_produced_count: updatedRollsCount,
        },
        { transaction: t }
      );

      // 7. Registrar en Kardex de Enrutamiento
      await ViajeroRoutingLog.create(
        {
          viajero_roll_id: viajeroRoll.id,
          from_stage: 'NONE',
          to_stage: 'TELARES',
          area_id: 3,
          operator_id: operator_id || run.operator_id,
          action: 'INGRESO_AREA',
          meters_in: 0,
          meters_out: numMeters,
          weight_in_kg: 0,
          weight_out_kg: numWeightKg,
          notes: notes || `Rollo producido en Telar #${loomNumber} por operador ${opNomina}`,
        },
        { transaction: t }
      );

      await viajeroRoll.reload({
        transaction: t,
        include: [
          { model: User, as: 'shiftSupervisor', attributes: ['id', 'first_name', 'last_name', 'username', 'numero_nomina'] },
          { model: ViajeroRollOperatorSegment, as: 'operatorSegments', include: [{ model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'username', 'numero_nomina'] }] },
        ],
      });

      await t.commit();

      // En Telares solo se notifica al supervisor de Laminado cuando la salida sea ROLLO_TELA.
      if (bomProductKind === 'ROLLO_TELA' && nextAllowedStage === 'LAMINADO') {
        try {
          const targetRoleName = `SUPERVISOR_${nextAllowedStage}`;
          const targetRole = await Role.findOne({ where: { code: targetRoleName } });
          const adminRole = await Role.findOne({ where: { code: `ADMIN_${nextAllowedStage}` } });
          const roleIds = [targetRole?.id, adminRole?.id].filter(Boolean);
          if (roleIds.length > 0) {
            const supervisors = await User.findAll({ where: { role_id: { [Op.in]: roleIds }, is_active: true } });
            for (const sup of supervisors) {
              await Notification.create({
                recipient_id: sup.id,
                sender_id: operator_id || run.operator_id,
                type: 'INFO',
                title: `Nuevo Rollo Asignado a ${nextAllowedStage}`,
                message: `El Telar #${loomNumber} ha producido el Rollo ${rollCode} (${numMeters} m, ${numWeightKg} kg) con destino a ${nextAllowedStage}. Prepara los materiales en tu WIP.`,
              });
            }
          }
        } catch (notifErr) {
          console.error('[TELARES] Error notificando a supervisor de área destino:', notifErr.message);
        }
      }

      return {
        success: true,
        roll: viajeroRoll,
        backflush: backflushRecords,
        run_summary: {
          folio: run.folio,
          meters_produced: updatedMeters,
          rolls_count: updatedRollsCount,
          roll_code: rollCode,
          calculated_roll_cost: costDataComplete ? calculatedRollCost : null,
        },
      };
    } catch (err) {
      await t.rollback();
      if (err.shortageNotification) {
        try {
          await this.notifyTelaresSupervisors(err.shortageNotification, operator_id);
        } catch (notificationError) {
          console.error('[TELARES] No se pudo notificar faltante de PTI:', notificationError.message);
        }
      }
      throw err;
    }
  }

  /**
   * Finalizar / cerrar una corrida activa de telar (permite liberar el telar o cambiar de BOM/ficha)
   */
  async finishLoomRun({ run_id, operator_id, notes }) {
    const t = await sequelize.transaction();
    try {
      const runIdNum = Number(run_id);
      if (!Number.isInteger(runIdNum) || runIdNum <= 0) {
        throw Object.assign(new Error('Se requiere un ID válido de corrida para finalizarla.'), { statusCode: 400 });
      }
      const run = await LoomRun.findByPk(runIdNum, {
        include: [{ model: Loom, as: 'loom' }, { model: ProductionBom, as: 'bom' }],
        transaction: t,
        lock: { level: t.LOCK.UPDATE, of: LoomRun },
      });
      if (!run) {
        throw Object.assign(new Error(`Corrida ID ${run_id} no encontrada.`), { statusCode: 404 });
      }
      if (run.status !== 'EN_PROCESO') {
        throw Object.assign(new Error(`La corrida ${run.folio} ya se encuentra en estado ${run.status}.`), { statusCode: 409 });
      }

      const loom = await Loom.findByPk(run.loom_id, { transaction: t, lock: t.LOCK.UPDATE });
      const cleanNotes = String(notes || '').trim();
      const updatedNotes = cleanNotes
        ? [run.notes, `[Cierre: ${cleanNotes}]`].filter(Boolean).join(' · ')
        : run.notes;

      await run.update(
        {
          status: 'FINALIZADA',
          finished_at: new Date(),
          notes: updatedNotes,
        },
        { transaction: t }
      );

      if (loom) {
        await loom.update(
          {
            status: 'DISPONIBLE',
          },
          { transaction: t }
        );
      }

      await t.commit();
      return {
        success: true,
        message: `Corrida ${run.folio} finalizada en ${loom?.name || `Telar #${run.loom_id}`}. El telar queda DISPONIBLE conservando su WIP en fileta.`,
        run: {
          id: run.id,
          folio: run.folio,
          loom_id: run.loom_id,
          bom_id: run.bom_id,
          status: 'FINALIZADA',
          meters_planned: Number(run.meters_planned || 0),
          meters_produced: Number(run.meters_produced || 0),
          total_weight_produced_kg: Number(run.total_weight_produced_kg || 0),
          rolls_produced_count: Number(run.rolls_produced_count || 0),
          finished_at: run.finished_at,
        },
      };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  /**
   * Consultar historial reciente de rollos / salidas de Telares (ViajeroRoll)
   */

  async getScrapLogs({ loom_id, logged_date, from_date, to_date, shift_number, limit = 100 } = {}) {
    const where = {};
    if (loom_id && Number(loom_id) > 0) where.loom_id = Number(loom_id);
    if (shift_number && Number(shift_number) >= 1) where.shift_number = Number(shift_number);
    if (logged_date) where.logged_date = String(logged_date);
    else if (from_date || to_date) {
      where.logged_date = {};
      if (from_date) where.logged_date[Op.gte] = String(from_date);
      if (to_date) where.logged_date[Op.lte] = String(to_date);
    }
    return TelaresScrapLog.findAll({
      where,
      include: [
        { model: Loom, as: 'loom', attributes: ['id', 'code', 'name', 'loom_number', 'subarea_id'] },
        { model: User, as: 'recorder', attributes: ['id', 'first_name', 'last_name', 'username'] },
        { model: User, as: 'updater', attributes: ['id', 'first_name', 'last_name', 'username'] },
      ],
      order: [['logged_date', 'DESC'], ['shift_number', 'ASC'], [{ model: Loom, as: 'loom' }, 'loom_number', 'ASC']],
      limit: Math.min(300, Math.max(1, Number(limit) || 100)),
    });
  }

  async saveScrapLog(payload, userId, id = null) {
    const loomId = Number(payload.loom_id);
    const workDate = String(payload.logged_date || '').trim();
    const shiftNumber = Number(payload.shift_number);
    const weightKg = Number(payload.scrap_weight_kg);
    if (!Number.isInteger(loomId) || loomId <= 0) throw Object.assign(new Error('Selecciona un telar.'), { statusCode: 400 });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate) || Number.isNaN(Date.parse(`${workDate}T00:00:00Z`))) {
      throw Object.assign(new Error('Indica una fecha válida.'), { statusCode: 400 });
    }
    if (!Number.isInteger(shiftNumber) || shiftNumber < 1 || shiftNumber > 3) {
      throw Object.assign(new Error('Selecciona un turno válido (1, 2 o 3).'), { statusCode: 400 });
    }
    if (!Number.isFinite(weightKg) || weightKg < 0) throw Object.assign(new Error('El peso debe ser cero o mayor y expresarse en kg.'), { statusCode: 400 });
    const loom = await Loom.findByPk(loomId);
    if (!loom) throw Object.assign(new Error('El telar seleccionado no existe.'), { statusCode: 404 });
    const values = {
      loom_id: loomId,
      logged_date: workDate,
      shift_number: shiftNumber,
      scrap_weight_kg: Number(weightKg.toFixed(3)),
      notes: String(payload.notes || '').trim() || null,
    };
    try {
      if (id) {
        const log = await TelaresScrapLog.findByPk(id);
        if (!log) throw Object.assign(new Error('El registro de merma/scrap ya no existe.'), { statusCode: 404 });
        await log.update({ ...values, updated_by: userId || null });
        return log.reload({ include: [{ model: Loom, as: 'loom', attributes: ['id', 'code', 'name', 'loom_number', 'subarea_id'] }] });
      }
      return await TelaresScrapLog.create({ ...values, recorded_by: userId || null });
    } catch (error) {
      if (error.name === 'SequelizeUniqueConstraintError') {
        throw Object.assign(new Error('Ya existe un peso registrado para ese telar, fecha y turno. Abre ese registro para corregirlo.'), { statusCode: 409, code: 'TELARES_SCRAP_LOG_DUPLICATE' });
      }
      throw error;
    }
  }

  /**
   * Validar escaneo de QR Viajero en estaciones
   */
}

const methods = {};
for (const key of Object.getOwnPropertyNames(TelaresProductionService.prototype)) {
  if (key !== 'constructor') methods[key] = TelaresProductionService.prototype[key];
}

module.exports = methods;
