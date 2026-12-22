'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');

const FILE = 'industrial-global-approver-baseline-extension.v4.json';
const ROLE = Object.freeze({ code: 'ADMIN_GENERAL', name: 'Administrador General',
  description: 'TEST_ONLY: global QA approval for RUN-16 extrusion mix', level: 90,
  is_system: true, is_active: true, area_id: null, subarea_id: null });
const USERNAME = 'qa_run16_global_mix_approver';
const EMAIL = `${USERNAME}@traceflow.invalid`;
const CREDENTIAL_FILE = 'run16-global-mix-approver.env';
const hash = (value) => createHash('sha256').update(v3.canonicalJson(value)).digest('hex');
function fail(message) { throw Object.assign(new Error(message), { code: 'V4_ROLE_EXTENSION_INVALID' }); }

function assertRole(role) {
  if (!Number.isSafeInteger(Number(role?.id)) || Number(role.id) <= 0 ||
      Object.entries(ROLE).some(([key, value]) => role[key] !== value) || role.deleted_at != null) fail('Exact active TEST_ONLY global ADMIN_GENERAL role required.');
  return true;
}

function assertTransition(before, after, role) {
  assertRole(role);
  const deltas = {};
  for (const [kind, version] of [['historicalV2', 2], ['operationalV3', 3]]) {
    v3.assertCompleteSnapshot(before?.[kind], `before ${kind}`, version);
    v3.assertCompleteSnapshot(after?.[kind], `after ${kind}`, version);
    for (const { table } of MASTER_DATA_TABLES) {
      const a = before[kind].tables.find((t) => t.table === table);
      const b = after[kind].tables.find((t) => t.table === table);
      const added = v3.subtractMultiset(b.rowHashes, a.rowHashes, `${kind}.${table}`);
      const expected = table === 'roles' ? [v3.hashTableProjection(role, b.protectedColumns)] : [];
      if (v3.canonicalJson(added) !== v3.canonicalJson(expected) || b.rowCount !== a.rowCount + expected.length ||
          (!expected.length && a.sha256 !== b.sha256)) fail(`Unexpected protected ${kind} delta at ${table}.`);
      deltas[table] = expected.length;
    }
  }
  return Object.freeze(deltas);
}

function seal(document) {
  const payload = { ...document };
  delete payload.artifactSeal;
  return { ...payload, artifactSeal: { algorithm: 'sha256', payloadSha256: hash(payload) } };
}

function assertDocument(doc, parent, instanceId) {
  if (doc?.format !== 'traceflow-industrial-role-extension' || doc.version !== 4 || doc.status !== 'SEALED' ||
      doc.artifactSeal?.algorithm !== 'sha256' || seal(doc).artifactSeal.payloadSha256 !== doc.artifactSeal.payloadSha256 ||
      doc.parentFileSha256 !== parent?.fileSha256 || doc.target?.instanceId !== instanceId ||
      Object.entries(TARGET_IDENTITY).some(([k, v]) => doc.target?.[k] !== v) ||
      doc.guards?.before !== 60 || doc.guards?.after !== 60 || doc.transaction?.insertOnly !== true ||
      doc.account?.username !== USERNAME || doc.account?.email !== EMAIL || doc.account?.roleId !== Number(doc.role?.id) ||
      !Number.isSafeInteger(doc.account?.id) || doc.account.id <= 0 || doc.account.testOnly !== true ||
      doc.transaction?.permissionLinksInserted !== 0 || doc.transaction?.existingRowsChanged !== false ||
      v3.canonicalJson(doc.before?.operationalV3) !== v3.canonicalJson(parent.finalOperatingFingerprint) ||
      v3.canonicalJson(doc.before?.historicalV2) !== v3.canonicalJson(parent.document.extensionEvidence.historicalV2.after)) fail('V4 seal does not bind the exact v3 parent and identity.');
  assertTransition(doc.before, doc.after, doc.role);
  return true;
}

function readV4({ localDataDir = process.env.LOCALAPPDATA, expectedInstanceId } = {}) {
  if (!localDataDir || !expectedInstanceId) fail('Protected store and instance ID required.');
  const parent = v3.readAndVerifyExtensionChainV3({ localDataDir, expectedInstanceId });
  const root = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
  const file = path.join(root, FILE);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== fs.realpathSync(root)) fail('V4 protected seal path invalid.');
  const bytes = fs.readFileSync(file);
  const document = JSON.parse(bytes);
  assertDocument(document, parent, expectedInstanceId);
  return { document, parent, file, fileSha256: createHash('sha256').update(bytes).digest('hex') };
}

function loadGlobalApproverCredentials({ localDataDir = process.env.LOCALAPPDATA, expectedInstanceId } = {}) {
  const chain = readV4({ localDataDir, expectedInstanceId });
  const root = path.resolve(localDataDir, 'TraceFlow', 'qa-industrial');
  const file = path.join(root, CREDENTIAL_FILE);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== fs.realpathSync(root)) fail('Protected approver credential path invalid.');
  const values = Object.create(null);
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    const match = /^(QA_USERNAME|QA_PASSWORD|QA_ROLE|DB_TEST_INSTANCE_ID)=([^\r\n]+)$/.exec(line);
    if (!match || values[match[1]]) fail('Protected approver credential format invalid.');
    values[match[1]] = match[2];
  }
  if (values.QA_USERNAME !== USERNAME || values.QA_ROLE !== ROLE.code || values.DB_TEST_INSTANCE_ID !== expectedInstanceId ||
      !/^[A-Za-z0-9_-]{43}$/.test(values.QA_PASSWORD || '')) fail('Protected approver credential does not bind the sealed actor.');
  return Object.freeze({ username: values.QA_USERNAME, password: values.QA_PASSWORD, role: ROLE.code, userId: chain.document.account.id });
}

module.exports = { FILE, CREDENTIAL_FILE, ROLE, USERNAME, EMAIL, assertRole, assertTransition, seal, assertDocument, readV4, loadGlobalApproverCredentials };
