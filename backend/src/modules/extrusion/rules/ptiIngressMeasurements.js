'use strict';

const domainError = (message, code) => Object.assign(new Error(message), {
  name: 'DomainError',
  statusCode: 400,
  code,
});

/**
 * Resolve the capture basis for an extrusion PTI ingress.
 * With a confirmed standard, scale-only input may estimate the physical piece count.
 * Without one, require an operator-entered physical count and an actual scale reading.
 */
function resolvePtiIngressMeasurement({ quantity, scaleWeightKg, standardUnitWeightKg }) {
  const standard = Number(standardUnitWeightKg);
  const hasStandard = Number.isFinite(standard) && standard > 0;
  const measuredWeight = Number(scaleWeightKg);
  const hasMeasuredWeight = Number.isFinite(measuredWeight) && measuredWeight > 0;
  let pieces = Number(quantity);
  let pieceCountSource = 'PHYSICAL';

  if (hasStandard && (!Number.isInteger(pieces) || pieces <= 0)) {
    if (!hasMeasuredWeight) {
      throw domainError('Indica el conteo físico de bobinas o captura el peso medido para estimarlo con el estándar confirmado.', 'PTI_PHYSICAL_COUNT_REQUIRED');
    }
    pieces = Math.round(measuredWeight / standard);
    pieceCountSource = 'ESTIMATED';
  }

  if (!Number.isInteger(pieces) || pieces <= 0) {
    throw domainError('Indica un conteo físico entero de bobinas mayor a cero.', 'PTI_PHYSICAL_COUNT_REQUIRED');
  }

  if (!hasStandard && !hasMeasuredWeight) {
    throw domainError('Sin peso estándar confirmado, captura el peso neto medido en báscula para registrar el rack.', 'PTI_MEASURED_WEIGHT_REQUIRED');
  }

  const netWeightKg = hasMeasuredWeight
    ? Number(measuredWeight.toFixed(3))
    : Number((pieces * standard).toFixed(3));

  return {
    pieces,
    netWeightKg,
    standardUnitWeightKg: hasStandard ? Number(standard.toFixed(6)) : null,
    weightSource: hasMeasuredWeight ? 'BASCULA' : 'ESTIMADO',
    pieceCountSource,
  };
}

/**
 * A single aggregate scale reading cannot be apportioned across multiple rack QR identities
 * without an approved per-rack measurement or standard.
 */
function assertSingleRackForUnknownStandard(standardUnitWeightKg, allocationCount) {
  const standard = Number(standardUnitWeightKg);
  if ((!Number.isFinite(standard) || standard <= 0) && allocationCount !== 1) {
    throw Object.assign(
      new Error('Sin peso estándar confirmado, registra cada pesaje en un solo rack; selecciona un rack con capacidad suficiente.'),
      { name: 'DomainError', statusCode: 409, code: 'PTI_UNKNOWN_WEIGHT_SINGLE_RACK_REQUIRED' },
    );
  }
}

/**
 * Prefer the measured KG ledger. Do not invent a tare or turn an unknown net weight into zero.
 */
function resolvePtiRackWeights({ quantity, standardUnitWeightKg, traceableNetWeightKg, tareWeightKg }) {
  const qty = Number(quantity);
  const standard = Number(standardUnitWeightKg);
  const hasStandard = Number.isFinite(standard) && standard > 0;
  const traceable = Number(traceableNetWeightKg);
  const hasTraceableWeight = traceableNetWeightKg != null && Number.isFinite(traceable) && traceable >= 0;
  const tare = Number(tareWeightKg);
  const hasTare = tareWeightKg != null && Number.isFinite(tare) && tare >= 0;

  const netWeightKg = hasTraceableWeight
    ? Number(traceable.toFixed(2))
    : Number.isFinite(qty) && qty <= 0
      ? 0
      : hasStandard
        ? Number((qty * standard).toFixed(2))
        : null;
  const tareKg = hasTare ? Number(tare.toFixed(2)) : null;
  const grossWeightKg = netWeightKg != null && tareKg != null
    ? Number((netWeightKg + tareKg).toFixed(2))
    : null;

  return { netWeightKg, tareWeightKg: tareKg, grossWeightKg };
}

module.exports = {
  resolvePtiIngressMeasurement,
  assertSingleRackForUnknownStandard,
  resolvePtiRackWeights,
};