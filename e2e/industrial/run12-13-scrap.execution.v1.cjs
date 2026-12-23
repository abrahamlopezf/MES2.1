'use strict';

// Protected orchestration entry. Importing this module performs no I/O.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const scrap = require('./run12-13-scrap.v1.cjs');
const extension = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
const { industrialGlobalSetup } = require('./industrial-global-setup.cjs');
const { TARGET_IDENTITY, readIndustrialExpectedInstanceId, readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const industrialAdmin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const { assertAuthorizedLocalAppData } = require('./run07-production-change.provisioner.v3.cjs');

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function inside(root, file) {
  const relative = path.relative(root, file);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function context(runId) {
  if (!scrap.CONTRACT[runId]) fail('SCRAP_RUN_INVALID', 'An explicit RUN-12 or RUN-13 is required.');
  assertAuthorizedLocalAppData(process.env.LOCALAPPDATA);
  const localDataDir = process.env.LOCALAPPDATA;
  const root = fs.realpathSync(path.join(localDataDir, 'TraceFlow', 'qa-industrial'));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../..'));
  if (inside(workspace, root) || root === workspace) fail('SCRAP_STORE_INVALID', 'Evidence must remain outside the workspace.');
  const expectedInstanceId = readIndustrialExpectedInstanceId(localDataDir);
  const chain = extension.readAndVerifyExtensionChainV3({ localDataDir, expectedInstanceId });
  if (!chain) fail('SCRAP_CHAIN_MISSING', 'The protected sealed v3 chain is missing.');
  return { root, expectedInstanceId, chain, bindingFile: path.join(root, `${runId.toLowerCase()}-scrap-binding.v1.json`) };
}
function readProtected(file, root) {
  const stat = fs.lstatSync(file);
  const real = fs.realpathSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || !inside(root, real)) fail('SCRAP_STORE_INVALID', 'Protected artifact path changed.');
  return fs.readFileSync(real);
}
function writeOnce(file, bytes, root) {
  if (!inside(root, file) || fs.realpathSync(path.dirname(file)) !== root) fail('SCRAP_STORE_INVALID', 'Protected artifact path is invalid.');
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } catch (error) {
    if (error.code === 'EEXIST') fail('SCRAP_ARTIFACT_EXISTS', 'An existing protected artifact prevents repetition.');
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  if (!readProtected(file, root).equals(Buffer.from(bytes))) fail('SCRAP_ARTIFACT_READBACK_FAILED', 'Protected artifact readback differs.');
}
function persistPreparedBinding(prepared) {
  const ctx = context(prepared?.runId);
  const binding = scrap.sealPreparedBinding(prepared, ctx.chain, ctx.expectedInstanceId);
  const bytes = Buffer.from(`${JSON.stringify(binding, null, 2)}\n`);
  writeOnce(ctx.bindingFile, bytes, ctx.root);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}
function acquireLock() {
  const file = path.join(os.tmpdir(), 'traceflow-industrial-qa-visible-write.lock');
  const token = `${process.pid}:${crypto.randomUUID()}`;
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') fail('SCRAP_WRITER_LOCKED', 'Another industrial writer holds the shared lock.');
    throw error;
  }
  fs.writeFileSync(fd, token);
  fs.fsyncSync(fd);
  return () => {
    try { fs.closeSync(fd); if (fs.readFileSync(file, 'utf8') === token) fs.unlinkSync(file); }
    catch { /* A stale lock remains fail-closed for inspection. */ }
  };
}
function journalWriter(file, root) {
  let created = false;
  return {
    append(event) {
      const bytes = Buffer.from(`${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`);
      if (!created) { writeOnce(file, bytes, root); created = true; return; }
      readProtected(file, root);
      const fd = fs.openSync(file, 'a');
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    },
    get created() { return created; },
    seal() {
      if (!created) return null;
      const hash = crypto.createHash('sha256').update(readProtected(file, root)).digest('hex');
      writeOnce(`${file}.sha256`, Buffer.from(`${hash}  ${path.basename(file)}\n`), root);
      return hash;
    },
  };
}

function verifyUnwrittenPreparationJournal(bytes, sidecar, file, runId, chainHash) {
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (sidecar.toString('utf8').trim() !== `${hash}  ${path.basename(file)}`) {
    fail('SCRAP_PRIOR_JOURNAL_HASH_INVALID', 'The prior preparation journal hash does not match.');
  }
  let events;
  try { events = bytes.toString('utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line)); }
  catch { fail('SCRAP_PRIOR_JOURNAL_INVALID', 'The prior preparation journal is unreadable.'); }
  if (events.length !== 3 || events[0].event !== 'PREPARATION_STARTED' || events[0].runId !== runId ||
      events[0].chainFileSha256 !== chainHash || events[0].guards !== 60 ||
      events[1].event !== 'PREPARATION_INCOMPLETE_NO_RETRY' ||
      events[2].event !== 'POST_GUARDS_AND_FINGERPRINT_VERIFIED' || events[2].guards !== 60) {
    fail('SCRAP_PRIOR_JOURNAL_HAS_DISPATCH', 'Only a sealed pre-dispatch failure may start a separate attempt.');
  }
  return hash;
}

async function assertNoPreparationNamespaceWrites(namespace) {
  if (!/^TEST_ONLY:TF-RUN-06-[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}-RUNS-06-07-COLOR-ISOLATED-V3-RUN-(12|13)-PREP$/i.test(namespace)) {
    fail('SCRAP_NAMESPACE_INVALID', 'The exact sealed preparation namespace is required.');
  }
  const env = readIndustrialQaEnv();
  const config = industrialAdmin.connectionConfig(env);
  if (config.database !== TARGET_IDENTITY.database || config.host !== TARGET_IDENTITY.host ||
      Number(config.port) !== TARGET_IDENTITY.port || config.user !== TARGET_IDENTITY.owner || config.ssl !== false) {
    fail('SCRAP_READ_TARGET_INVALID', 'Namespace verification is restricted to industrial QA.');
  }
  const client = await industrialAdmin.openTargetConnection(env);
  let active = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    active = true;
    const id = (await client.query(`SELECT current_database() AS database, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS marker,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance_id
      FROM pg_database d WHERE d.datname=current_database()`)).rows[0];
    if (!id || id.database !== TARGET_IDENTITY.database || id.role !== TARGET_IDENTITY.owner ||
        id.host !== TARGET_IDENTITY.host || Number(id.port) !== TARGET_IDENTITY.port || id.owner !== TARGET_IDENTITY.owner ||
        id.marker !== TARGET_IDENTITY.marker || id.instance_id !== env.DB_TEST_INSTANCE_ID) {
      fail('SCRAP_READ_TARGET_INVALID', 'Read-only namespace verification identity did not match.');
    }
    const counts = (await client.query(`SELECT
      (SELECT count(*) FROM public.qr_batches WHERE strpos(coalesce(notes,''),$1)>0) AS batches,
      (SELECT count(*) FROM public.lotes WHERE strpos(coalesce(folio,''),$1)>0 OR strpos(coalesce(notes,''),$1)>0) AS lots,
      (SELECT count(*) FROM public.consumption_orders WHERE strpos(coalesce(notes,''),$1)>0 OR strpos(coalesce(order_number,''),$1)>0) AS orders`,
    [namespace])).rows[0];
    if (!counts || ['batches', 'lots', 'orders'].some((key) => Number(counts[key]) !== 0)) {
      fail('SCRAP_NAMESPACE_ALREADY_USED', 'Existing namespace records prevent a new preparation attempt.');
    }
    await client.query('COMMIT');
    active = false;
  } catch (error) {
    if (active) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { await client.end().catch(() => {}); }
}

async function prepareProtectedScenario({ runId, adminPage, qrPage, processPage, stockPage, approver }) {
  if (process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE !== runId || process.env.TRACEFLOW_RUN12_13_PREP_REVIEWED !== '1') {
    fail('SCRAP_WRITER_LEASE_REQUIRED', 'Explicit reviewed exclusive preparation lease is required.');
  }
  const ctx = context(runId);
  const original = path.join(ctx.root, `${runId.toLowerCase()}-scrap-preparation.v1.journal.jsonl`);
  let file = original;
  let priorHash;
  let namespace;
  if (fs.existsSync(ctx.bindingFile)) fail('SCRAP_PREPARATION_EXISTS', 'A protected preparation binding already exists.');
  if (fs.existsSync(original) || fs.existsSync(`${original}.sha256`)) {
    priorHash = verifyUnwrittenPreparationJournal(readProtected(original, ctx.root),
      readProtected(`${original}.sha256`, ctx.root), original, runId, ctx.chain.fileSha256);
    file = path.join(ctx.root, `${runId.toLowerCase()}-scrap-preparation.v1.attempt-02.journal.jsonl`);
    if (fs.existsSync(file) || fs.existsSync(`${file}.sha256`)) {
      fail('SCRAP_PREPARATION_EXISTS', 'The separate second preparation attempt already exists.');
    }
    namespace = require('./run12-13-mix-preparation.v1.cjs').resolveMixPlan(ctx.chain, runId).fixtureNamespace;
  }
  const journal = journalWriter(file, ctx.root);
  await industrialGlobalSetup();
  if (priorHash) await assertNoPreparationNamespaceWrites(namespace);
  journal.append({ event: 'PREPARATION_STARTED', runId, chainFileSha256: ctx.chain.fileSha256, guards: 60,
    ...(priorHash ? { attempt: 2, priorJournalSha256: priorHash, namespace, namespaceWrites: 0 } : {}) });
  try {
    const { prepareMixThroughVisibleUi } = require('./run12-13-mix-preparation.v1.cjs');
    const prepared = await prepareMixThroughVisibleUi({ runId, chain: ctx.chain, expectedInstanceId: ctx.expectedInstanceId,
      adminPage, qrPage, processPage, stockPage, approver, journal: (event) => journal.append({ runId, ...event }) });
    await industrialGlobalSetup();
    const bindingFileSha256 = persistPreparedBinding(prepared);
    journal.append({ event: 'PREPARATION_SEALED', runId, bindingFileSha256, guards: 60 });
    return { runId, bindingFileSha256, journalSha256: journal.seal() };
  } catch (error) {
    journal.append({ event: 'PREPARATION_INCOMPLETE_NO_RETRY', code: error.code || 'PREPARATION_FAILED' });
    try {
      await industrialGlobalSetup();
      journal.append({ event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60 });
    } catch (gateError) {
      journal.append({ event: 'POST_GATE_FAILED', code: gateError.code || 'PREFLIGHT_FAILED' });
    }
    journal.seal();
    throw error;
  }
}

async function executeProtectedScenario({ runId, page }) {
  if (process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE !== runId || process.env.TRACEFLOW_RUN12_13_EXECUTION_REVIEWED !== '1') {
    fail('SCRAP_WRITER_LEASE_REQUIRED', 'Explicit reviewed exclusive writer lease is required.');
  }
  const release = acquireLock();
  let journal;
  let postGateAttempted = false;
  try {
    const ctx = context(runId);
    const bytes = readProtected(ctx.bindingFile, ctx.root);
    const binding = JSON.parse(bytes.toString('utf8'));
    if (binding.runId !== runId) fail('SCRAP_BINDING_RUN_MISMATCH', 'The protected binding is for a different run.');
    scrap.assertBinding(binding, ctx.chain, ctx.expectedInstanceId);
    const journalFile = path.join(ctx.root, `${runId.toLowerCase()}-scrap-execution.v1.${binding.executionKey}.journal.jsonl`);
    if (fs.existsSync(journalFile) || fs.existsSync(`${journalFile}.sha256`)) fail('SCRAP_EXECUTION_EXISTS', 'An execution journal already exists; no POST will be repeated.');
    journal = journalWriter(journalFile, ctx.root);
    await industrialGlobalSetup();
    const result = await scrap.performScenario({ api: scrap.createSessionClient(page, binding), binding,
      chain: ctx.chain, expectedInstanceId: ctx.expectedInstanceId,
      journal: (event) => journal.append({ runId, bindingFileSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        chainFileSha256: ctx.chain.fileSha256, ...event }) });
    postGateAttempted = true;
    await industrialGlobalSetup();
    journal.append({ event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60 });
    return { ...result, journalSha256: journal.seal() };
  } catch (error) {
    if (journal?.created) {
      journal.append({ event: 'EXECUTION_INCOMPLETE_NO_RETRY', code: error.code || 'EXECUTION_FAILED' });
      if (!postGateAttempted) {
        try {
          await industrialGlobalSetup();
          journal.append({ event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60 });
        } catch (gateError) {
          journal.append({ event: 'POST_GATE_FAILED', code: gateError.code || 'PREFLIGHT_FAILED' });
        }
      }
      journal.seal();
    }
    throw error;
  } finally { release(); }
}

module.exports = { persistPreparedBinding, prepareProtectedScenario, executeProtectedScenario, verifyUnwrittenPreparationJournal };
