'use strict';

const domainError = (message, code) => Object.assign(new Error(message), {
  name: 'DomainError',
  statusCode: 400,
  code,
});

function positiveOrNull(value, field, { allowZero = false } = {}) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || (allowZero ? number < 0 : number <= 0)) {
    throw domainError('El valor de ' + field + ' no es válido.', 'PTI_WEIGHT_PROFILE_INVALID');
  }
  return number;
}

/**
 * unit_weight_kg is the configured average spool weight. Its declared basis
 * determines whether empty-spool tare must be subtracted to obtain net textile.
 */
function resolvePtiWeightProfile({
  unitWeightKg,
  emptySpoolWeightKg,
  unitWeightIncludesSpoolTare,
}) {
  const average = positiveOrNull(unitWeightKg, 'peso promedio por carrete');
  const emptySpool = positiveOrNull(emptySpoolWeightKg, 'peso del carrete vacío');
  const includesTare = unitWeightIncludesSpoolTare;

  if (average == null) {
    return {
      configured: false,
      averageUnitWeightKg: null,
      emptySpoolWeightKg: emptySpool,
      unitWeightIncludesSpoolTare: typeof includesTare === 'boolean' ? includesTare : null,
      netUnitWeightKg: null,
    };
  }
  if (typeof includesTare !== 'boolean') {
    throw domainError('Indica si el peso promedio incluye el carrete vacío.', 'PTI_WEIGHT_BASIS_REQUIRED');
  }
  if (includesTare && emptySpool == null) {
    throw domainError('Configura el peso del carrete vacío para calcular el peso neto del material.', 'PTI_EMPTY_SPOOL_WEIGHT_REQUIRED');
  }

  const netUnitWeightKg = includesTare ? average - emptySpool : average;
  if (!Number.isFinite(netUnitWeightKg) || netUnitWeightKg <= 0) {
    throw domainError('El peso neto calculado por carrete debe ser mayor a cero.', 'PTI_NET_WEIGHT_INVALID');
  }

  return {
    configured: true,
    averageUnitWeightKg: Number(average.toFixed(3)),
    emptySpoolWeightKg: emptySpool == null ? null : Number(emptySpool.toFixed(3)),
    unitWeightIncludesSpoolTare: includesTare,
    netUnitWeightKg: Number(netUnitWeightKg.toFixed(3)),
  };
}

function calculateSpoolNetWeightKg({ spools, profile }) {
  const count = Number(spools);
  if (!Number.isInteger(count) || count <= 0) {
    throw domainError('La cantidad debe ser un número entero de carretes mayor a cero.', 'PTI_SPOOL_COUNT_INVALID');
  }
  if (!profile?.configured || !Number.isFinite(Number(profile.netUnitWeightKg)) || Number(profile.netUnitWeightKg) <= 0) {
    throw domainError('El PTI no tiene un peso neto promedio completo y autorizado.', 'PTI_NET_WEIGHT_PROFILE_REQUIRED');
  }
  return Number((count * Number(profile.netUnitWeightKg)).toFixed(3));
}

function calculateMeasuredRackNetMaterialKg({
  grossWeightKg,
  rackTareWeightKg,
  spools,
  emptySpoolWeightKg,
}) {
  const gross = positiveOrNull(grossWeightKg, 'peso bruto medido');
  const rackTare = positiveOrNull(rackTareWeightKg, 'tara del rack', { allowZero: true });
  const spoolTare = positiveOrNull(emptySpoolWeightKg, 'peso del carrete vacío');
  const count = Number(spools);

  if (gross == null) throw domainError('Registra el peso bruto medido del rack.', 'PTI_GROSS_WEIGHT_REQUIRED');
  if (rackTare == null) throw domainError('Registra la tara del rack.', 'PTI_RACK_TARE_REQUIRED');
  if (spoolTare == null) throw domainError('Configura el peso del carrete vacío antes de pesar el rack.', 'PTI_EMPTY_SPOOL_WEIGHT_REQUIRED');
  if (!Number.isInteger(count) || count <= 0) throw domainError('El rack debe contener carretes físicos para pesarse.', 'PTI_SPOOL_COUNT_INVALID');

  const net = gross - rackTare - count * spoolTare;
  if (!Number.isFinite(net) || net <= 0) {
    throw domainError('El peso bruto no cubre la tara del rack y de los carretes.', 'PTI_MEASURED_NET_WEIGHT_INVALID');
  }
  return Number(net.toFixed(3));
}

function splitSpoolsByDestination({ requestedSpools, freeCreelSpools }) {
  const requested = Number(requestedSpools);
  const free = Number(freeCreelSpools);
  if (!Number.isInteger(requested) || requested <= 0) {
    throw domainError('La cantidad retirada debe ser un entero mayor a cero.', 'PTI_SPOOL_COUNT_INVALID');
  }
  if (!Number.isFinite(free) || free < 0) {
    throw domainError('La capacidad disponible de la fileta no es válida.', 'LOOM_CREEL_CAPACITY_INVALID');
  }

  const creelSpools = Math.min(requested, Math.floor(free));
  return { creelSpools, floorSpools: requested - creelSpools };
}

function normalizeRackTransfers(transfers) {
  if (!Array.isArray(transfers) || transfers.length === 0) {
    throw domainError('Agrega al menos un rack escaneado a la transferencia.', 'PTI_RACK_TRANSFERS_REQUIRED');
  }
  const normalized = transfers.map((row) => ({
    rackId: Number(row?.rack_id),
    scannedQr: String(row?.scanned_qr || '').trim(),
    spools: Number(row?.spools_to_load),
  }));
  for (const row of normalized) {
    if (!Number.isInteger(row.rackId) || row.rackId <= 0) {
      throw domainError('Cada origen debe identificar un rack válido.', 'PTI_RACK_ID_INVALID');
    }
    if (!row.scannedQr) throw domainError('Escanea el QR de cada rack de origen.', 'PTI_CONTAINER_QR_REQUIRED');
    if (!Number.isInteger(row.spools) || row.spools <= 0) {
      throw domainError('Cada cantidad retirada debe expresarse en carretes completos.', 'PTI_SPOOL_COUNT_INVALID');
    }
  }
  const ids = normalized.map((row) => row.rackId);
  if (new Set(ids).size !== ids.length) {
    throw domainError('No agregues el mismo rack más de una vez a una transferencia.', 'PTI_DUPLICATE_RACK_TRANSFER');
  }
  return normalized;
}

module.exports = {
  calculateMeasuredRackNetMaterialKg,
  calculateSpoolNetWeightKg,
  normalizeRackTransfers,
  resolvePtiWeightProfile,
  splitSpoolsByDestination,
};