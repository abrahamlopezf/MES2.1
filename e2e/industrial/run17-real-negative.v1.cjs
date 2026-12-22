'use strict';

// The visible Telares scanner rejects incompatible racks before submission.
// Exercise the existing backend contract once with the real, sealed QA rack.
const { assertRealRack } = require('./run17-real-rack-contract.v1.cjs');
const { fingerprint, classifyRun17Outcome } = require('./run17-negative-api.v1.cjs');

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function requireThat(value, code, message) { if (!value) fail(code, message); }
function buildRequest(binding) {
  requireThat([binding.loomId, binding.bomId, binding.rackId].every(id => Number.isSafeInteger(Number(id)) && Number(id) > 0) &&
    /^(EXT|ALM)-\d{9}$/.test(binding.rackQrCode), 'RUN17_REQUEST_INVALID', 'Invalid real rack binding.');
  return Object.freeze({ method: 'POST', path: `/api/telares/looms/${Number(binding.loomId)}/load-creel`,
    payload: { bom_id: Number(binding.bomId), rack_transfers: [{ rack_id: Number(binding.rackId),
      scanned_qr: binding.rackQrCode, spools_to_load: 1 }] } });
}
function assertBefore(snapshot, seal, scenario, instance, chainSha256) {
  requireThat(seal?.runId === 'RUN-17' && seal.testOnly === true && seal.instance === instance &&
    seal.chainSha256 === chainSha256 && seal.namespace === scenario.fixtureNamespace,
    'RUN17_SEAL_MISMATCH', 'The sealed preparation does not match this instance and catalog.');
  const binding = assertRealRack({ scenario, rack: snapshot.rack, loom: snapshot.loom, bom: snapshot.bom,
    scannedPti: snapshot.scannedPti, compatiblePti: snapshot.compatiblePti, qr: snapshot.qr,
    batch: snapshot.batch, trace: snapshot.trace, productionEntry: seal.productionEntry });
  for (const key of ['loomId', 'bomId', 'rackId', 'rackQrCode', 'qrId', 'batchId']) {
    requireThat(binding[key] === seal[key], 'RUN17_SEAL_MISMATCH', `The live ${key} differs from the preparation seal.`);
  }
  requireThat(!snapshot.loom.active_run && !snapshot.loom.activeRun, 'RUN17_LOOM_BUSY', 'The test loom must be idle.');
  requireThat(snapshot.rack.custody_shift_session_id == null, 'RUN17_CUSTODY_NOT_RELEASED',
    'The source extrusion shift must release rack custody before testing BOM rejection.');
  return binding;
}
async function executeRealNegative({ seal, scenario, instance, chainSha256, read, postOnce, journal, observe }) {
  const before = await read();
  const binding = assertBefore(before, seal, scenario, instance, chainSha256);
  const request = buildRequest(binding);
  const beforeFingerprint = fingerprint(before);
  // A durable record is required before the only possible submission.
  journal({ event: 'NEGATIVE_POST_ARMED', request, beforeFingerprint });
  const observation = observe(request);
  let response;
  try { response = await postOnce(request.path, request.payload); }
  catch (error) { response = { status: null, body: null, transportError: String(error?.code || 'REQUEST_FAILED') }; }
  finally { observation.stop(); }
  let observed = false;
  try { observation.assertExactOne(); observed = true; } catch { /* Ambiguous requests never pass. */ }
  let afterFingerprint = null;
  let afterReadbackError = null;
  try {
    const after = await read();
    assertBefore(after, seal, scenario, instance, chainSha256);
    afterFingerprint = fingerprint(after);
  } catch (error) { afterReadbackError = String(error?.code || 'RUN17_AFTER_READBACK_FAILED'); }
  const status = observed && !response?.transportError ? classifyRun17Outcome({
    preflightPassed: true, preconditionPassed: true, requestCount: 1, response,
    beforeFingerprint, afterFingerprint, afterReadbackError, bomCode: scenario.bomCode,
  }) : 'PARTIAL';
  const result = { runId: 'RUN-17', status, testOnly: true, instance, chainSha256, binding,
    actorSeparated: true, request, requestObserved: observed, response, beforeFingerprint,
    afterFingerprint, afterReadbackError, certified: false };
  journal({ event: 'NEGATIVE_RESULT', ...result });
  return result;
}
module.exports = { buildRequest, assertBefore, executeRealNegative };
