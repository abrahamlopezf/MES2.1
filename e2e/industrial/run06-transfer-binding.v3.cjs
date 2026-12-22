'use strict';

// Bind only persisted application readbacks to the independently verified v3 seal.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const { assertProtectedWriteOnceDestination } = require('./industrial-run-provisioning-04-05.v1.cjs');

function fail(message) { throw new Error(`RUN-06 binding refused: ${message}`); }
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
function digest(value) { return crypto.createHash('sha256').update(canonical(value)).digest('hex'); }
function scenarioFor(chain) {
  const e = chain?.document?.extensionEvidence;
  if (!e?.scenarios?.run06 || !e?.fixtureCatalog?.run06) return null;
  return { ...e.fixtureCatalog.run06, ...e.scenarios.run06 };
}
function positive(value) { return Number.isSafeInteger(Number(value)) && Number(value) > 0; }
// RUN-06 creates a new independent batch. A previously generated MIX lot is
// stock too and must never be treated as an unreceived ingredient.
function assertFreshRun06Materials(materials) {
  if (!Array.isArray(materials) || materials.length !== 6 || new Set(materials.map(r=>Number(r.material?.id))).size !== 6 ||
      materials.some(r=>!positive(r.material?.id) || !Array.isArray(r.lots) || r.lots.length !== 0 || Number(r.inventoryKg)!==0)) {
    fail('six unused independent material fixtures required; prior MIX or receipt stock cannot be reused');
  }
  return true;
}
function seal(payload) { const { artifactSeal, ...rest } = payload; return { ...rest, artifactSeal: { algorithm: 'sha256', payloadSha256: digest(rest) } }; }

function assertBinding(binding, chain, instanceId) {
  const e = chain?.document?.extensionEvidence;
  const scenario = scenarioFor(chain);
  const ids = e?.insertedRecordIds;
  if (chain?.chainVersion !== 3 || chain?.version !== 3 || chain?.document?.status !== 'SEALED' ||
      e?.guards?.before !== 60 || e?.guards?.after !== 60 || !/^[a-f0-9]{64}$/i.test(chain.fileSha256 || '') ||
      !/^[a-f0-9]{64}$/i.test(chain.document.finalOperatingFingerprint?.globalMasterDataSha256 || '') ||
      !scenario || scenario.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || !ids) fail('verified v3 seal required');
  if (!binding || binding.format !== 'traceflow-run06-transfer-binding' || binding.version !== 3 || binding.runId !== 'RUN-06' ||
      binding.testOnly !== true || binding.marker !== 'TEST_ONLY' || binding.artifactSeal?.algorithm !== 'sha256' ||
      seal(binding).artifactSeal.payloadSha256 !== binding.artifactSeal.payloadSha256 || binding.chainFileSha256 !== chain.fileSha256 ||
      binding.fingerprintV3 !== chain.document.finalOperatingFingerprint.globalMasterDataSha256 ||
      Object.entries({ ...TARGET_IDENTITY, instanceId }).some(([k, v]) => binding.target?.[k] !== v) ||
      chain.document.target?.instanceId !== instanceId || binding.namespace !== scenario.fixtureNamespace) fail('binding identity or seal mismatch');
  const r = binding.references || {};
  if (!['queueId','preparationId','formulaId','sourceExtruderId','destinationExtruderId','shiftSessionId','qrCodeId','qrBatchId'].every((k) => positive(r[k])) ||
      Number(r.formulaId) !== Number(scenario.formulaId) || Number(r.formulaId) !== Number(ids.formulaIds[2]) ||
      Number(r.sourceExtruderId) !== Number(scenario.sourceExtruderId) || Number(r.destinationExtruderId) !== Number(scenario.destinationExtruderId) ||
      Number(r.sourceExtruderId) === Number(r.destinationExtruderId) || r.formulaCode !== scenario.formulaCode ||
      r.sourceExtruderCode !== 'EXT-02' || r.destinationExtruderCode !== 'EXT-04' || !String(r.mixtureQr || '').trim() ||
      !String(r.qrBatchNotes || '').includes('TEST_ONLY') || !String(r.qrBatchNotes).includes(binding.namespace)) fail('references differ from v3 fixture');
  return binding;
}

function buildBinding({ chain, instanceId, target, session, queueGroups, batch, balance }) {
  const e = chain?.document?.extensionEvidence;
  const s = scenarioFor(chain);
  if (!s || !target || Object.entries({ ...TARGET_IDENTITY, instanceId }).some(([k,v]) => target[k] !== v)) fail('target or scenario missing');
  const group = (queueGroups || []).find((g) => Number(g.machine?.id) === Number(s.sourceExtruderId));
  const dest = (queueGroups || []).find((g) => Number(g.machine?.id) === Number(s.destinationExtruderId));
  const active = group?.active;
  const matching = (group?.waiting || []).filter((q) => Number(q.formula_id) === Number(s.formulaId));
  if (!group || !dest || group.machine?.code !== 'EXT-02' || dest.machine?.code !== 'EXT-04' ||
      ![group.machine, dest.machine].every((m) => m.is_active === true && m.status === 'ACTIVE') ||
      !positive(session?.id) || session.status !== 'ABIERTO' || session.is_expired === true || session.handoff_ready_at ||
      !active || active.status !== 'ACTIVA' || !String(active.consumption_order_qr_id || '') ||
      (group.waiting || []).length !== 1 || (group.paused || []).length !== 0 || dest.active ||
      (dest.waiting || []).length !== 0 || (dest.paused || []).length !== 0 ||
      matching.length !== 1) fail('open shift, active predecessor and one waiting fixture required');
  const q = matching[0];
  const qr = String(q.consumption_order_qr_id || '');
  const token = (batch?.tokens || []).find((t) => String(t.industrialCode || '').toUpperCase() === qr.toUpperCase());
  if (q.status !== 'EN_ESPERA' || Number(q.shift_session_id) !== Number(session.id) || q.formula?.code !== s.formulaCode ||
      q.formula?.extruder_assignment_mode !== 'FIXED' || !q.formula?.allowed_extruders?.map(Number).includes(Number(s.destinationExtruderId)) ||
      Number(q.output_pti_product_id) !== Number(s.ptiProductId) || q.output_pti_color !== 'AZUL' ||
      Number(q.production_count || 0) !== 0 || q.last_transfer != null || !positive(q.process_preparation_id) ||
      Number(q.container_remaining_quantity_kg) !== 500 || Number(balance?.batch_size_kg) !== 500 ||
      Number(balance?.remaining_mixture_kg) !== 500 || Number(balance?.good_output_kg) !== 0 || Number(balance?.total_scrap_kg) !== 0 ||
      Number(q.id) === Number(active.id) || !q.allowed_actions?.includes('TRANSFER_CONTAINER') || !token || !positive(token.qrCodeId) ||
      batch?.assigned_area?.code !== 'EXTRUSION' || !String(batch?.notes || '').includes('TEST_ONLY') ||
      !String(batch.notes).includes(s.fixtureNamespace)) fail('waiting queue, balance or generated QR not proven');
  const binding = seal({ format: 'traceflow-run06-transfer-binding', version: 3, runId: 'RUN-06', testOnly: true, marker: 'TEST_ONLY',
    namespace: s.fixtureNamespace, chainFileSha256: chain.fileSha256, fingerprintV3: chain.document.finalOperatingFingerprint.globalMasterDataSha256,
    target: { ...TARGET_IDENTITY, instanceId }, references: { mixtureQr: qr, queueId: Number(q.id),
      preparationId: Number(q.process_preparation_id), formulaId: Number(s.formulaId), formulaCode: s.formulaCode,
      sourceExtruderId: Number(s.sourceExtruderId), destinationExtruderId: Number(s.destinationExtruderId),
      sourceExtruderCode: s.sourceExtruderCode, destinationExtruderCode: s.destinationExtruderCode,
      shiftSessionId: Number(session.id), qrCodeId: Number(token.qrCodeId), qrBatchId: Number(batch.id), qrBatchNotes: batch.notes } });
  return assertBinding(binding, chain, instanceId);
}

function writeBindingOnce(binding, { storeDirectory, candidateFile, workspaceRoot }) {
  const file = assertProtectedWriteOnceDestination({ storeDirectory, candidateFile, workspaceRoot });
  if (path.basename(file) !== 'run06-transfer-binding.v3.json') fail('unexpected binding filename');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(binding, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return file;
}

module.exports = { scenarioFor, assertBinding, buildBinding, writeBindingOnce, assertFreshRun06Materials };
