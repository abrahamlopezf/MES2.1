'use strict';

const EXECUTION_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

function validateRun18ConcurrencyEvidence({ fixture, operations = [], before, after } = {}) {
  const errors = [];
  const executionKey = String(fixture?.execution_key || '');
  const fixtureId = String(fixture?.fixture_id || '');
  if (!EXECUTION_KEY_PATTERN.test(executionKey) || fixtureId !== `TF-RUN-18-${executionKey}`) {
    errors.push('RUN-18 requires its canonical run-scoped execution fixture identity.');
  }
  if (!Array.isArray(operations) || operations.length !== 2) {
    errors.push('RUN-18 requires exactly two independently captured mutation requests.');
    return { valid: false, errors, overlap: null, reconciliation: null };
  }

  const keys = new Set();
  const qrFingerprints = new Set();
  for (const [index, operation] of operations.entries()) {
    const expectedSuffix = index === 0 ? 'A' : 'B';
    if (operation?.operation_key !== `${fixtureId}-${expectedSuffix}`) {
      errors.push(`RUN-18 operation ${expectedSuffix} is not bound to this execution key.`);
    }
    if (operation?.folio !== `${fixtureId}-${expectedSuffix}` || Number(operation?.quantity_kg) !== 1) {
      errors.push(`RUN-18 operation ${expectedSuffix} requires its exact execution folio and 1 kg receipt fixture.`);
    }
    if (!operation?.qr_fingerprint || qrFingerprints.has(operation.qr_fingerprint)) {
      errors.push('RUN-18 requires two distinct, non-empty QR fingerprints.');
    }
    qrFingerprints.add(operation?.qr_fingerprint);
    const start = Number(operation?.started_monotonic_ms);
    const end = Number(operation?.completed_monotonic_ms);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      errors.push('RUN-18 requires monotonic start and completion timestamps for each mutation request.');
    }
    if (![200, 201].includes(Number(operation?.http_status))) {
      errors.push('Both RUN-18 mutations must have a successful persisted response before reconciliation.');
    }
    if (!operation?.client_request_key || keys.has(operation.client_request_key)) {
      errors.push('RUN-18 mutation requests must have distinct run-scoped client evidence keys.');
    }
    keys.add(operation?.client_request_key);
  }

  const first = operations[0] || {};
  const second = operations[1] || {};
  const overlap = Math.max(Number(first.started_monotonic_ms), Number(second.started_monotonic_ms))
    < Math.min(Number(first.completed_monotonic_ms), Number(second.completed_monotonic_ms));
  if (!overlap) errors.push('RUN-18 does not prove temporal overlap of both actual mutation request intervals.');

  const beforeKg = Number(before?.warehouse_kg);
  const afterKg = Number(after?.warehouse_kg);
  const expectedKg = operations.reduce((sum, operation) => sum + Number(operation.quantity_kg), 0);
  const observedLots = Array.isArray(after?.lots) ? after.lots : [];
  const folios = operations.map((operation) => operation.folio);
  const uniqueFolios = new Set(folios);
  const lotProofs = folios.map((folio) => observedLots.filter((lot) => lot.folio === folio));
  const exactLots = lotProofs.length === 2 && lotProofs.every((lots) => lots.length === 1
    && Number(lots[0].available_amount) === 1
    && Number(lots[0].reception_events) === 1);
  const reconciliation = {
    before_warehouse_kg: beforeKg,
    after_warehouse_kg: afterKg,
    expected_delta_kg: expectedKg,
    actual_delta_kg: Number.isFinite(beforeKg) && Number.isFinite(afterKg) ? Number((afterKg - beforeKg).toFixed(6)) : null,
    distinct_folios: uniqueFolios.size,
    exact_lot_and_event_counts: exactLots,
  };
  if (!Number.isFinite(beforeKg) || !Number.isFinite(afterKg) || !Number.isFinite(expectedKg)
      || Number((afterKg - beforeKg).toFixed(6)) !== Number(expectedKg.toFixed(6))
      || uniqueFolios.size !== 2 || !exactLots) {
    errors.push('RUN-18 final persisted inventory, unique folios, lots and RECEPTION event counts do not reconcile exactly once.');
  }

  return { valid: errors.length === 0, errors, overlap, reconciliation };
}

module.exports = { validateRun18ConcurrencyEvidence };
