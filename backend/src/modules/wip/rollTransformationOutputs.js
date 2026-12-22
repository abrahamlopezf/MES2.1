'use strict';

const { createHash } = require('node:crypto');

// Technical ceiling bounds per-operation QR locks and transactional writes; the industrial maximum stays specification-configured.
const MAX_OUTPUTS_PER_INPUT = 50;
const METER_BALANCE_TOLERANCE = 0.02;

function decimalFitsScale(value, scale = 2) {
  const factor = 10 ** scale;
  return Math.abs(Number(value) * factor - Math.round(Number(value) * factor)) < 1e-8;
}

function ruleError(code, message) {
  return Object.assign(new Error(message), { statusCode: 400, code });
}

function configuredMaximum(specification) {
  const value = specification?.loom_roll_requirements?.max_outputs_per_input;
  if (value == null || value === '') return 1;
  const maximum = Number(value);
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > MAX_OUTPUTS_PER_INPUT) {
    throw ruleError('INVALID_OUTPUT_CONFIGURATION', 'La ficha debe definir entre 1 y ' + MAX_OUTPUTS_PER_INPUT + ' rollos de salida por entrada.');
  }
  return maximum;
}

function normalizeRollOutputs({
  specification,
  outputs,
  virgin_qr_code,
  meters_out,
  weight_out_kg,
  input_meters,
  input_weight_kg,
  scrap_meters = 0,
  telares_scrap_meters = 0,
}) {
  const configuredMax = configuredMaximum(specification);
  const explicitOutputs = Array.isArray(outputs);
  const rawOutputs = explicitOutputs
    ? outputs
    : [{ virgin_qr_code, meters_out, weight_out_kg }];

  if (rawOutputs.length < 1 || rawOutputs.length > configuredMax) {
    throw ruleError(
      'OUTPUT_COUNT_NOT_ALLOWED',
      'La ficha permite entre 1 y ' + configuredMax + ' rollo(s) de salida por entrada.',
    );
  }
  const seenQr = new Set();
  const normalized = rawOutputs.map((output, index) => {
    const qr = String(output?.virgin_qr_code || '').trim().toUpperCase();
    if (!qr || qr.length > 100) {
      throw ruleError('OUTPUT_VIRGIN_QR_REQUIRED', 'Escanea un QR virgen válido para el rollo de salida ' + (index + 1) + '.');
    }
    const qrKey = qr.toLocaleUpperCase('en-US');
    if (seenQr.has(qrKey)) throw ruleError('OUTPUT_QR_DUPLICATE', 'Cada rollo resultante requiere un QR virgen distinto.');
    seenQr.add(qrKey);

    const meters = Number(output?.meters_out);
    const weightKg = Number(output?.weight_out_kg);
    if (!Number.isFinite(meters) || meters <= 0 || !decimalFitsScale(meters)
      || !Number.isFinite(weightKg) || weightKg <= 0 || !decimalFitsScale(weightKg)) {
      throw ruleError('OUTPUT_MEASUREMENTS_INVALID', 'Registra metros y peso medidos positivos con hasta dos decimales para el rollo de salida ' + (index + 1) + '.');
    }
    return { virgin_qr_code: qr, meters_out: meters, weight_out_kg: weightKg };
  });

  const inputMeters = Number(input_meters);
  const scrapMeters = Number(scrap_meters);
  const telaresScrapMeters = Number(telares_scrap_meters);
  if (!Number.isFinite(inputMeters) || inputMeters <= 0
    || !Number.isFinite(scrapMeters) || scrapMeters < 0
    || !Number.isFinite(telaresScrapMeters) || telaresScrapMeters < 0) {
    throw ruleError('INPUT_MEASUREMENTS_INVALID', 'Las cantidades de entrada y merma deben ser válidas.');
  }

  const totalMeters = Number(normalized.reduce((sum, item) => sum + item.meters_out, 0).toFixed(2));
  if (Math.abs(totalMeters + scrapMeters + telaresScrapMeters - inputMeters) > METER_BALANCE_TOLERANCE) {
    throw ruleError(
      'PROCESS_METER_BALANCE',
      'Los metros de salida (' + totalMeters + '), la merma (' + scrapMeters + ') y los defectos recibidos (' + telaresScrapMeters + ') deben conciliar con ' + inputMeters + ' m de entrada.',
    );
  }

  return {
    outputs: normalized,
    output_count: normalized.length,
    total_meters_out: totalMeters,
    total_weight_out_kg: Number(normalized.reduce((sum, item) => sum + item.weight_out_kg, 0).toFixed(2)),
    configured_max_outputs: configuredMax,
  };
}

function idempotencyInputQr(stagesHistory, key, currentQr) {
  if (!key) return currentQr;
  const entry = [...(Array.isArray(stagesHistory) ? stagesHistory : [])]
    .reverse()
    .find((stage) => stage?.action === 'TRANSFORMADO' && stage?.idempotency_key === key);
  if (!entry) return currentQr;
  const outputQrs = Array.isArray(entry.outputs)
    ? entry.outputs.map((output) => String(output.qr_code || output.virgin_qr_code || "").toUpperCase())
    : [String(entry.new_qr_code || "").toUpperCase()];
  if (!outputQrs.includes(String(currentQr || "").toUpperCase())) {
    throw Object.assign(new Error('La clave de reintento ya pertenece a una transformación anterior.'), { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  }
  return entry.previous_qr || currentQr;
}
function idempotentResult(stagesHistory, key, requestHash, operatorId) {
  if (!key) return null;
  const entry = [...(Array.isArray(stagesHistory) ? stagesHistory : [])]
    .reverse()
    .find((stage) => stage?.action === 'TRANSFORMADO' && stage?.idempotency_key === key);
  if (!entry) return null;
  if (Number(entry.operator_id) !== Number(operatorId)) {
    throw Object.assign(new Error('La clave de reintento pertenece a otra operación autenticada.'), { statusCode: 409, code: 'IDEMPOTENCY_KEY_OWNER_MISMATCH' });
  }
  if (entry.idempotency_payload_hash !== requestHash || !entry.idempotent_result) {
    throw Object.assign(new Error('La clave de reintento ya se utilizó con otra solicitud.'), { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  }
  return { ...entry.idempotent_result, idempotent_replay: true };
}

function applyCostVisibility(result, canViewCosts) {
  if (!result || canViewCosts) return result;
  const safe = { ...result };
  if (Object.prototype.hasOwnProperty.call(safe, 'new_transformed_cost')) safe.new_transformed_cost = null;
  if (Array.isArray(safe.consumed_materials)) {
    safe.consumed_materials = safe.consumed_materials.map((item) => {
      if (!item || typeof item !== 'object' || !Object.prototype.hasOwnProperty.call(item, 'material_cost')) return item;
      return { ...item, material_cost: null };
    });
  }
  return safe;
}

function allocateQuantityByWeights(total, weights, precision = 3) {
  const numericTotal = Number(total);
  if (!Number.isFinite(numericTotal) || numericTotal < 0 || !Array.isArray(weights)
    || !Number.isInteger(precision) || precision < 0 || precision > 6) {
    throw ruleError('ALLOCATION_INPUT_INVALID', 'La distribución de cantidades requiere valores no negativos y una precisión válida.');
  }
  const numericWeights = weights.map(Number);
  if (numericWeights.some((weight) => !Number.isFinite(weight) || weight < 0)) {
    throw ruleError('ALLOCATION_WEIGHTS_INVALID', 'Los pesos de distribución deben ser cantidades no negativas.');
  }
  const factor = 10 ** precision;
  const totalUnits = Math.round(numericTotal * factor);
  if (totalUnits === 0) return numericWeights.map(() => 0);
  const weightTotal = numericWeights.reduce((sum, weight) => sum + weight, 0);
  if (!(weightTotal > 0)) throw ruleError('ALLOCATION_WEIGHTS_EMPTY', 'No es posible distribuir una cantidad positiva sin pesos positivos.');

  const shares = numericWeights.map((weight, index) => {
    const exactUnits = totalUnits * weight / weightTotal;
    const units = Math.floor(exactUnits);
    return { index, units, remainder: exactUnits - units };
  });
  let remainingUnits = totalUnits - shares.reduce((sum, share) => sum + share.units, 0);
  const remainderOrder = [...shares].sort((left, right) => right.remainder - left.remainder || left.index - right.index);
  for (let index = 0; index < remainingUnits; index += 1) remainderOrder[index].units += 1;
  return shares.map((share) => share.units / factor);
}

function hashTransformationRequest({ roll_id, input_qr_code, specification_id, outputs, scrap_meters = 0, scrap_weight_kg, scrap_reason, notes }) {
  const canonical = {
    roll_id: Number(roll_id) || null,
    input_qr_code: String(input_qr_code || '').trim().toUpperCase(),
    specification_id: Number(specification_id),
    outputs: (outputs || []).map((output) => ({
      virgin_qr_code: String(output.virgin_qr_code || '').trim().toUpperCase(),
      meters_out: Number(output.meters_out),
      weight_out_kg: Number(output.weight_out_kg),
    })),
    scrap_meters: Number(scrap_meters || 0),
    scrap_weight_kg: scrap_weight_kg == null || scrap_weight_kg === '' ? null : Number(scrap_weight_kg),
    scrap_reason: String(scrap_reason || '').trim(),
    notes: String(notes || '').trim(),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

module.exports = {
  MAX_OUTPUTS_PER_INPUT,
  configuredMaximum,
  decimalFitsScale,
  normalizeRollOutputs,
  hashTransformationRequest,
  idempotentResult,
  idempotencyInputQr,
  applyCostVisibility,
  allocateQuantityByWeights,
};