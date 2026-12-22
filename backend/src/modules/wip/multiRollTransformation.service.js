'use strict';

const { createHash } = require('node:crypto');
const { Op } = require('sequelize');
const {
  Area,
  QrCode,
  TraceableItem,
  TraceabilityMovement,
  TraceabilityLink,
  ViajeroRoll,
  ViajeroRoutingLog,
  AreaProcessScrapLog,
  CorteLaminadoOrderItem,
  CorteLaminadoOrder,
} = require('../../database/models');
const buildRollSpecificationSnapshot = require('./rollSpecificationSnapshot');
const { idempotentResult, allocateQuantityByWeights } = require('./rollTransformationOutputs');

const VIRGIN_QR_STATUSES = new Set(['UNASSIGNED', 'ASSIGNED', 'GENERATED', 'AVAILABLE']);

function conflict(code, message) {
  return Object.assign(new Error(message), { statusCode: 409, code });
}

function outputRollCode(areaCode, sourceRollId, qrCode) {
  const digest = createHash('sha256').update(String(qrCode)).digest('hex').slice(0, 20).toUpperCase();
  return 'PTI-' + areaCode + '-' + sourceRollId + '-' + digest;
}

function rollStatus({ nextStage, isAwaitingSale, isAwaitingCutDispatch, isRouteComplete }) {
  if (isAwaitingSale) return 'PENDIENTE_VENTA';
  if (isAwaitingCutDispatch) return 'PENDIENTE_TRANSFERENCIA';
  return isRouteComplete ? 'TRANSFORMADO' : 'DISPONIBLE';
}

async function executeMultiRollTransformation({
  transaction,
  roll,
  spec,
  areaCode,
  areaId,
  outputs,
  nextStage,
  isAwaitingSale,
  isAwaitingCutDispatch,
  isRouteComplete,
  pickedOrderItem,
  sourceQrConsumptions,
  consumedMaterialsSummary,
  processedMeters,
  scrapMeters,
  scrapWeightKg,
  scrapReason,
  telaresScrapObservations,
  telaresScrapMeters,
  telaresScrapWeightKg,
  operatorId,
  notes,
  idempotencyKey,
  requestHash,
  newTransformedCost,
  totalStageMaterialCost,
  previousCost,
  allowCosts,
}) {
  if (!idempotencyKey) {
    throw Object.assign(new Error('La transformación de varios rollos requiere una clave de reintento para protegerla contra duplicados.'), {
      statusCode: 400,
      code: 'IDEMPOTENCY_KEY_REQUIRED',
    });
  }
  if (!outputs || outputs.length < 2) throw new TypeError('Multi-output execution requires at least two outputs.');

  const area = await Area.findOne({ where: { code: areaCode }, transaction });
  if (!area || Number(area.id) !== Number(areaId)) throw conflict('PROCESS_AREA_MISMATCH', 'El proceso no coincide con el área configurada.');

  const outputCodes = outputs.map((item) => item.virgin_qr_code);
  const qrRecords = await QrCode.findAll({
    where: { qr_code: { [Op.in]: outputCodes } },
    order: [['qr_code', 'ASC']],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  const qrByCode = new Map(qrRecords.map((qr) => [String(qr.qr_code).toUpperCase(), qr]));
  if (qrByCode.size !== outputs.length) throw conflict('OUTPUT_VIRGIN_QR_INVALID', 'Uno o más QR de salida no existen en el lote asignado al proceso.');

  const sourceQr = await QrCode.findOne({
    where: { qr_code: roll.qr_code },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  const sourceTraceable = sourceQr
    ? await TraceableItem.findOne({ where: { qr_code_id: sourceQr.id }, transaction, lock: transaction.LOCK.UPDATE })
    : null;
  if (!sourceQr || !sourceTraceable || Number(sourceTraceable.current_area_id) !== Number(area.id)) {
    throw conflict('SOURCE_NOT_IN_PROCESS_CUSTODY', 'El QR de origen debe estar bajo custodia del proceso antes de transformarse.');
  }

  const usableQrIds = [];
  for (const output of outputs) {
    const qr = qrByCode.get(output.virgin_qr_code);
    if (!qr || !qr.is_active || Number(qr.assigned_area_id) !== Number(area.id)
      || !VIRGIN_QR_STATUSES.has(String(qr.status || '').toUpperCase())
      || qr.entity_type || qr.entity_id) {
      throw conflict('OUTPUT_VIRGIN_QR_INVALID', 'Cada salida requiere un QR virgen, activo y asignado a ' + area.name + '.');
    }
    usableQrIds.push(Number(qr.id));
  }
  const alreadyUsed = await TraceableItem.findAll({
    where: { qr_code_id: { [Op.in]: usableQrIds } },
    attributes: ['qr_code_id'],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (alreadyUsed.length) throw conflict('OUTPUT_QR_ALREADY_USED', 'Uno o más QR ya tienen trazabilidad y no pueden reutilizarse.');

  const sourceHistory = Array.isArray(roll.stages_history) ? [...roll.stages_history] : [];
  const outputCount = outputs.length;
  const totalOutputMeters = Number(outputs.reduce((sum, output) => sum + output.meters_out, 0).toFixed(2));
  const totalOutputWeight = Number(outputs.reduce((sum, output) => sum + output.weight_out_kg, 0).toFixed(3));
  const operationStatus = rollStatus({ nextStage, isAwaitingSale, isAwaitingCutDispatch, isRouteComplete });
  const snapshot = buildRollSpecificationSnapshot(spec, areaCode, roll.route);
  const costFields = {
    calculated_roll_cost: null,
    cost_data_complete: false,
  };

  const outputMeterWeights = outputs.map((output) => output.meters_out);
  const materialAllocationsBySource = sourceQrConsumptions.map((source) =>
    allocateQuantityByWeights(Number(source.quantity_used_kg || 0), outputMeterWeights));
  const sourceRollWeightAllocations = allocateQuantityByWeights(Number(roll.weight_kg), outputMeterWeights);
  const processScrapWeightAllocations = scrapWeightKg == null
    ? outputs.map(() => 0)
    : allocateQuantityByWeights(Number(scrapWeightKg), outputMeterWeights);
  const rollRows = [];
  for (let index = 0; index < outputs.length; index += 1) {
    const output = outputs[index];
    const qr = qrByCode.get(output.virgin_qr_code);
    const outputRoll = index === 0 ? roll : await ViajeroRoll.create({
      roll_code: outputRollCode(areaCode, roll.id, output.virgin_qr_code),
      qr_code: output.virgin_qr_code,
      virgin_qr_code_id: qr.id,
      run_id: roll.run_id,
      idempotency_key: null,
      idempotency_payload_hash: null,
      loom_id: roll.loom_id,
      bom_id: roll.bom_id,
      product_kind: roll.product_kind,
      output_product_name: spec.output_product_name,
      output_color: roll.output_color,
      output_width_value: roll.output_width_value,
      output_width_unit: roll.output_width_unit,
      output_denier: roll.output_denier,
      tensile_strength_lb: roll.tensile_strength_lb,
      units_per_pallet: roll.units_per_pallet,
      packaging_type: roll.packaging_type,
      operator_id: operatorId,
      shift_supervisor_id: roll.shift_supervisor_id,
      meters: output.meters_out,
      weight_kg: output.weight_out_kg,
      width_cm: roll.width_cm,
      grammage_g_per_m: roll.grammage_g_per_m,
      route: roll.route,
      current_stage: areaCode,
      next_allowed_stage: nextStage,
      stages_history: sourceHistory,
      loom_number: roll.loom_number,
      shift_number: roll.shift_number,
      roll_sequence: roll.roll_sequence,
      operator_nomina: roll.operator_nomina,
      cost_transformation_index: spec.cost_transformation_index || 1,
      ...costFields,
      ounces_yd2: roll.ounces_yd2,
      fabric_type: roll.fabric_type,
      tape_color: roll.tape_color,
      status: operationStatus,
      is_active: true,
    }, { transaction });
    rollRows.push({ row: outputRoll, output, qr, index });
  }

  const rollSummaries = rollRows.map(({ row, output, index }) => ({
    id: row.id,
    roll_code: index === 0 ? roll.roll_code : row.roll_code,
    qr_code: output.virgin_qr_code,
    meters: output.meters_out,
    weight_kg: output.weight_out_kg,
    current_stage: areaCode,
    next_allowed_stage: nextStage,
    output_index: index + 1,
  }));

  const specificationSnapshot = snapshot;
  const movementType = isRouteComplete ? 'FINALIZACION' : 'GENERACION_INTERMEDIA';

  for (const { row, output, qr, index } of rollRows) {
    const outputTraceable = await TraceableItem.create({
      qr_code_id: qr.id,
      item_type: isRouteComplete ? 'FINISHED_PRODUCT' : 'INTERMEDIATE_PRODUCT',
      product_name: spec.output_product_name,
      origin_area_id: area.id,
      current_area_id: area.id,
      quantity_initial: output.weight_out_kg,
      quantity_current: output.weight_out_kg,
      unit: 'KG',
      status: isAwaitingSale ? 'PENDIENTE_VENTA' : isAwaitingCutDispatch ? 'PENDIENTE_TRANSFERENCIA' : 'DISPONIBLE',
      location: isAwaitingSale ? 'En espera de Venta' : isAwaitingCutDispatch ? area.name + ' · pendiente de despacho a Corte' : 'WIP ' + area.name,
      metadata: {
        output_pti_code: spec.output_pti_code,
        specification_id: spec.id,
        specification_code: spec.code,
        meters: output.meters_out,
        weight_kg_measured: output.weight_out_kg,
        output_index: index + 1,
        output_count: outputCount,
        source_roll_id: roll.id,
        source_qr: sourceQr.qr_code,
        configuration_snapshot: specificationSnapshot,
        commercial_status: isAwaitingSale ? 'EN_ESPERA_DE_VENTA' : null,
        cost_allocation_status: 'PENDIENTE',
      },
      created_by: operatorId || null,
    }, { transaction });

    await TraceabilityMovement.create({
      traceable_item_id: outputTraceable.id,
      qr_code_id: qr.id,
      movement_type: movementType,
      from_area_id: area.id,
      to_area_id: area.id,
      quantity: output.weight_out_kg,
      unit: 'KG',
      balance_after: output.weight_out_kg,
      reference_folio: spec.code,
      notes: 'Generación de salida ' + (index + 1) + '/' + outputCount + ' del PTI ' + spec.output_pti_code + ' en ' + area.name,
      metadata: {
        output_qr: output.virgin_qr_code,
        meters: output.meters_out,
        weight_kg_measured: output.weight_out_kg,
        specification_code: spec.code,
        next_allowed_stage: nextStage,
      },
      performed_by: operatorId || null,
    }, { transaction });

    const outputMaterialQuantities = materialAllocationsBySource.map((allocation) => allocation[index]);
    const totalConsumedKg = outputMaterialQuantities.reduce((sum, quantity) => sum + quantity, 0);
    const materialGeneratedAllocations = totalConsumedKg > 0
      ? allocateQuantityByWeights(output.weight_out_kg, outputMaterialQuantities)
      : sourceQrConsumptions.map(() => 0);
    const materialScrapAllocations = totalConsumedKg > 0 && processScrapWeightAllocations[index] > 0
      ? allocateQuantityByWeights(processScrapWeightAllocations[index], outputMaterialQuantities)
      : sourceQrConsumptions.map(() => 0);
    for (let sourceIndex = 0; sourceIndex < sourceQrConsumptions.length; sourceIndex += 1) {
      const source = sourceQrConsumptions[sourceIndex];
      const quantityUsed = outputMaterialQuantities[sourceIndex];
      if (!(quantityUsed > 0)) continue;
      await TraceabilityLink.create({
        parent_traceable_item_id: source.traceable_item_id,
        child_traceable_item_id: outputTraceable.id,
        parent_qr_code_id: source.qr_code_id,
        child_qr_code_id: qr.id,
        link_type: 'TRANSFORMACION',
        quantity_used: quantityUsed,
        quantity_generated: materialGeneratedAllocations[sourceIndex] || 0,
        scrap_quantity: materialScrapAllocations[sourceIndex] || 0,
        unit: 'KG',
        process_area_id: area.id,
        notes: 'Consumo de ' + source.qr_code + ' para ' + spec.output_pti_code,
        metadata: {
          material_id: source.material_id,
          specification_code: spec.code,
          output_index: index + 1,
          processed_meters: output.meters_out,
          quantity_allocation_basis: 'PROPORTION_BY_OUTPUT_METERS',
        },
        created_by: operatorId || null,
      }, { transaction });
    }

    await TraceabilityLink.create({
      parent_traceable_item_id: sourceTraceable.id,
      child_traceable_item_id: outputTraceable.id,
      parent_qr_code_id: sourceQr.id,
      child_qr_code_id: qr.id,
      link_type: 'TRANSFORMACION',
      quantity_used: sourceRollWeightAllocations[index],
      quantity_generated: output.weight_out_kg,
      scrap_quantity: processScrapWeightAllocations[index],
      unit: 'KG',
      process_area_id: area.id,
      notes: 'Salida ' + (index + 1) + '/' + outputCount + ' derivada de ' + roll.roll_code,
      metadata: {
        input_meters: Number(roll.meters),
        output_meters: output.meters_out,
        output_index: index + 1,
        output_count: outputCount,
        process_scrap_meters: scrapMeters,
        quantity_allocation_basis: 'PROPORTION_BY_OUTPUT_METERS',
        telares_scrap_meters: telaresScrapMeters,
        telares_scrap_observation_ids: telaresScrapObservations.map((item) => item.id),
        scrap_reason: scrapReason || null,
      },
      created_by: operatorId || null,
    }, { transaction });

    await qr.update({
      status: 'ACTIVE',
      assigned_area_id: area.id,
      current_area_id: area.id,
      entity_type: 'VIAJERO_ROLL',
      entity_id: row.id,
      used_by: operatorId || null,
      used_at: new Date(),
    }, { transaction });

    await ViajeroRoutingLog.create({
      viajero_roll_id: row.id,
      from_stage: roll.current_stage || 'TELARES',
      to_stage: areaCode,
      area_id: area.id,
      operator_id: operatorId,
      action: 'TRANSFORMACION_AREA',
      meters_in: roll.meters,
      meters_out: output.meters_out,
      weight_in_kg: roll.weight_kg,
      weight_out_kg: output.weight_out_kg,
      notes: notes || 'Salida ' + (index + 1) + '/' + outputCount + ' bajo especificación ' + spec.code,
    }, { transaction });
  }

  sourceTraceable.quantity_current = 0;
  sourceTraceable.status = 'CONSUMIDO';
  sourceTraceable.updated_by = operatorId || null;
  await sourceTraceable.save({ transaction });
  await TraceabilityMovement.create({
    traceable_item_id: sourceTraceable.id,
    qr_code_id: sourceQr.id,
    movement_type: 'CONSUMO_PROCESO',
    from_area_id: Number(sourceTraceable.current_area_id),
    to_area_id: area.id,
    quantity: Number(roll.weight_kg),
    unit: 'KG',
    balance_after: 0,
    reference_folio: spec.code,
    notes: 'Entrada consumida para generar ' + outputCount + ' rollos de ' + spec.output_pti_code,
    metadata: {
      output_qrs: outputs.map((output) => output.virgin_qr_code),
      output_count: outputCount,
      meters_out: totalOutputMeters,
      process_scrap_meters: scrapMeters,
      telares_scrap_meters: telaresScrapMeters,
      telares_scrap_weight_estimated_kg: telaresScrapWeightKg,
    },
    performed_by: operatorId || null,
  }, { transaction });
  await sourceQr.update({ status: 'TRANSFORMED', is_active: false }, { transaction });

  if (scrapMeters > 0 || Number(scrapWeightKg || 0) > 0) {
    await AreaProcessScrapLog.create({
      area_id: area.id,
      viajero_roll_id: roll.id,
      source_qr_code_id: sourceQr.id,
      output_qr_code_id: rollRows[0].qr.id,
      output_pti_code: spec.output_pti_code,
      specification_code: spec.code,
      processed_meters: processedMeters,
      good_meters: totalOutputMeters,
      scrap_meters: scrapMeters,
      good_weight_kg: totalOutputWeight,
      scrap_weight_kg: scrapWeightKg,
      reason: scrapReason || null,
      notes: [notes, 'QR de salidas: ' + outputs.map((output) => output.virgin_qr_code).join(', ')].filter(Boolean).join(' | ') || null,
      recorded_by: operatorId || null,
    }, { transaction });
  }

  let assignedOrderItems = [];
  if (pickedOrderItem) {
    const extraSlots = await CorteLaminadoOrderItem.findAll({
      where: { order_id: pickedOrderItem.order_id, roll_id: null, status: 'REQUESTED' },
      order: [['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (extraSlots.length < outputCount - 1) {
      throw conflict('OUTPUT_EXCEEDS_CORTE_DEMAND', 'La cantidad de rollos de salida supera las unidades pendientes de la solicitud de Corte.');
    }
    const status = isAwaitingCutDispatch ? 'AWAITING_DISPATCH' : 'PROCESSED';
    await pickedOrderItem.update({
      roll_id: rollRows[0].row.id,
      status,
      processed_at: new Date(),
    }, { transaction });
    assignedOrderItems.push(pickedOrderItem);
    for (let index = 1; index < outputCount; index += 1) {
      const slot = extraSlots[index - 1];
      await slot.update({
        roll_id: rollRows[index].row.id,
        status,
        processed_at: new Date(),
      }, { transaction });
      assignedOrderItems.push(slot);
    }
    const order = await CorteLaminadoOrder.findByPk(pickedOrderItem.order_id, { transaction, lock: transaction.LOCK.UPDATE });
    if (order) {
      const pending = await CorteLaminadoOrderItem.count({
        where: { order_id: order.id, status: { [Op.in]: ['REQUESTED', 'PICKED'] } },
        transaction,
      });
      const awaitingDispatch = await CorteLaminadoOrderItem.count({
        where: { order_id: order.id, status: 'AWAITING_DISPATCH' },
        transaction,
      });
      if (pending === 0) await order.update({ status: awaitingDispatch ? 'AWAITING_DISPATCH' : 'PROCESSED' }, { transaction });
    }
  }

  const now = new Date().toISOString();
  const result = {
    success: true,
    outputs: rollSummaries,
    roll: rollSummaries[0],
    new_qr_code: rollSummaries[0].qr_code,
    consumed_materials: consumedMaterialsSummary,
    scrap: {
      processed_meters: processedMeters,
      good_meters: totalOutputMeters,
      scrap_meters: scrapMeters,
      scrap_weight_kg: scrapWeightKg == null ? null : Number(scrapWeightKg),
    },
    message: 'Transformación completada: ' + outputCount + ' rollos con QR y genealogía individuales.',
  };
  if (allowCosts) result.new_transformed_cost = Number(newTransformedCost);

  const historyEntry = {
    stage: areaCode,
    action: 'TRANSFORMADO',
    previous_qr: sourceQr.qr_code,
    specification_id: spec.id,
    specification_code: spec.code,
    configuration_snapshot: snapshot,
    input_roll_id: roll.id,
    input_meters: Number(roll.meters),
    processed_meters: processedMeters,
    scrap_meters: scrapMeters,
    telares_scrap_meters: telaresScrapMeters,
    telares_scrap_observation_ids: telaresScrapObservations.map((item) => item.id),
    outputs: rollSummaries,
    output_count: outputCount,
    output_meters_total: totalOutputMeters,
    output_weight_total_kg: totalOutputWeight,
    scrap_weight_kg: scrapWeightKg == null ? null : Number(scrapWeightKg),
    operator_id: operatorId,
    timestamp: now,
    idempotency_key: idempotencyKey,
    idempotency_payload_hash: requestHash,
    idempotent_result: result,
    cost_allocation_status: 'PENDIENTE_POR_SALIDA_MULTIPLE',
    total_stage_material_cost: allowCosts ? Number(totalStageMaterialCost) : null,
    previous_cost: allowCosts ? Number(previousCost) : null,
    new_transformed_cost_total: allowCosts ? Number(newTransformedCost) : null,
  };

  await roll.update({
    current_stage: areaCode,
    next_allowed_stage: nextStage,
    status: operationStatus,
    is_active: true,
    qr_code: rollSummaries[0].qr_code,
    virgin_qr_code_id: rollRows[0].qr.id,
    meters: rollSummaries[0].meters,
    weight_kg: rollSummaries[0].weight_kg,
    output_product_name: spec.output_product_name,
    calculated_roll_cost: null,
    cost_data_complete: false,
    stages_history: [...sourceHistory, historyEntry],
  }, { transaction });

  for (let index = 1; index < rollRows.length; index += 1) {
    const row = rollRows[index].row;
    await row.update({ stages_history: [...sourceHistory, historyEntry] }, { transaction });
  }

  if (nextStage === 'VENTA') {
    await ViajeroRoutingLog.create({
      viajero_roll_id: roll.id,
      from_stage: areaCode,
      to_stage: 'VENTA',
      area_id: area.id,
      operator_id: operatorId,
      action: 'LISTO_PARA_VENTA',
      meters_in: totalOutputMeters,
      meters_out: totalOutputMeters,
      weight_in_kg: totalOutputWeight,
      weight_out_kg: totalOutputWeight,
      notes: 'PTI ' + spec.output_pti_code + ' queda bajo custodia de ' + area.name + ' en espera de Venta.',
    }, { transaction });
  }

  return result;
}

module.exports = { executeMultiRollTransformation, idempotentResult };