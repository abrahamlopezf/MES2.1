'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const runner = require('./run11-visible-runner.v2.cjs');
const run11 = require('./run11-partial-consumption.v2.cjs');

const INSTANCE = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const KEY = '50F31C3B-7621-4F72-9975-5CA9DF29E111';
const NAMESPACE = run11.fixtureNamespace(KEY);

test('RUN11 authorizes QR readbacks only after auth/me proves the process actor has qr.read', () => {
  const verified = runner.assertEffectiveQrReadActor({ data: {
    id: 73,
    role: { code: 'SUPERVISOR_EXTRUSION', area: { code: 'EXTRUSION' } },
    permissions: ['dashboard.read', 'qr.read'],
  } });
  assert.deepEqual(verified, { verified: true, role: 'SUPERVISOR_EXTRUSION', area: 'EXTRUSION',
    permission: 'qr.read', source: 'GET /api/auth/me' });
  assert.throws(() => runner.assertEffectiveQrReadActor({ role: { code: 'SUPERVISOR_EXTRUSION', area: { code: 'EXTRUSION' } },
    permissions: ['dashboard.read'] }), { code: 'RUN11_QR_READ_PERMISSION_MISSING' });
  assert.throws(() => runner.assertEffectiveQrReadActor({ role: { code: 'ADMIN_ALM', area: { code: 'ALMACEN' } },
    permissions: ['qr.read'] }), { code: 'RUN11_QR_READ_ACTOR_MISMATCH' });
  assert.throws(() => runner.assertEffectiveQrReadActor({ role: { code: 'SUPERVISOR_EXTRUSION', area: { code: 'TELARES' } },
    permissions: ['qr.read'] }), { code: 'RUN11_QR_READ_ACTOR_MISMATCH' });
});

test('RUN11 gates the scoped QR request and reads warehouse QR codes with the warehouse actor', () => {
  const spec = fs.readFileSync(path.join(__dirname, 'run11-partial-consumption.v2.visible.spec.cjs'), 'utf8');
  const permissionRead = spec.indexOf("assertWarehouseIndustrialQrActor(await apiGet(warehousePage, '/api/auth/me'))");
  const firstOperationalWrite = spec.indexOf('() => createQrBatchForFixture(warehousePage, processPage, fixture)');
  assert.ok(permissionRead >= 0 && firstOperationalWrite > permissionRead);
  assert.match(spec, /createIndustrialQrBatch\(\{ warehousePage, processPage,/);
  assert.match(spec, /readBoundBatchAndQrs\(binding\.fixture\.qrBatch, binding\.fixture\.lots, namespace, warehouseUser\)/);
  assert.match(spec, /readSelectedQr\(liveBatch\.batch, firstLot\.qrCode, warehouseUser\)/);
  assert.match(spec, /readSelectedQr\(liveBatch\.batch, remainingLot\.qrCode, warehouseUser\)/);
  assert.doesNotMatch(spec, /\/api\/qr\/lookup\//);
});

test('RUN11 loads only the protected TEST_ONLY warehouse administrator contract', () => {
  const actor = runner.parseWarehouseAdminCredentials([
    'QA_USERNAME=qa_test_only_admin_warehouse',
    'QA_PASSWORD=dummy_test_password',
    'QA_ROLE=ADMIN_ALM',
    'QA_AREA=ALMACEN',
  ].join('\n'));
  assert.deepEqual(actor, { username: 'qa_test_only_admin_warehouse', password: 'dummy_test_password', role: 'ADMIN_ALM', area: 'ALMACEN' });
  assert.throws(() => runner.parseWarehouseAdminCredentials('QA_USERNAME=qa_test_only_admin_warehouse\nQA_PASSWORD=a\nQA_ROLE=ADMIN_ALM\nQA_AREA=ALMACEN\nQA_ROLE=ADMIN_ALM'),
    { code: 'RUN11_ADMIN_CREDENTIALS_INVALID' });
  assert.throws(() => runner.parseWarehouseAdminCredentials('QA_USERNAME=qa_release_wrong\nQA_PASSWORD=dummy_test_password\nQA_ROLE=ADMIN_ALM\nQA_AREA=ALMACEN'),
    { code: 'RUN11_ADMIN_CREDENTIALS_INVALID' });
});

function fixture() {
  const target = { database: run11.TARGET_DATABASE, host: '127.0.0.1', port: 5432,
    runtime: 'traceflow_test_disposable_app', migrator: 'traceflow_test_disposable_migrator',
    marker: run11.TARGET_MARKER, instanceId: INSTANCE };
  const catalogNamespace = 'TFQA-CERT-EXT-V2-20261214';
  const sealedMaterial = { internal_code: 'MP-TEST-ONLY-RESIN-A', name: 'TEST_ONLY Resina base A',
    description: `${catalogNamespace}; raw material measurement fixture only; no client catalog equivalence.`, is_active: true };
  const extension = { status: 'SEALED', target, extensionEvidence: { catalogScope: { references: { familyId: 26 } },
    fixtureCatalog: { namespace: catalogNamespace, records: { materials: [sealedMaterial] } } } };
  const material = { id: 51, ...sealedMaterial, family_id: 26, base_unit: { code: 'KG' } };
  const qrBatch = { id: 88, notes: `[TEST_ONLY:${NAMESPACE}]`, assigned_area: { code: 'ALMACEN' } };
  const lots = [
    { id: 601, material_id: 51, folio: `${NAMESPACE}-TEST_ONLY-RECEIPT-01`, available_amount: 250, is_active: true, presentation_quantity: 0,
      qr_code: { qr_code: `${NAMESPACE}-QR-01` } },
    { id: 602, material_id: 51, folio: `${NAMESPACE}-TEST_ONLY-RECEIPT-02`, available_amount: 250, is_active: true, presentation_quantity: 0,
      qr_code: { qr_code: `${NAMESPACE}-QR-02` } },
  ];
  const order = { id: 701, uuid: '879fc8d3-a4f3-4b13-b70c-a4393ce45866', order_number: 'ODC-TEST-701', notes: `${NAMESPACE}; TEST_ONLY`,
    status: 'PENDIENTE', items: [
      { id: 501, material_id: 51, lote_id: 601, requested_quantity: 250, fulfilled_quantity: 0 },
      { id: 502, material_id: 51, lote_id: 602, requested_quantity: 250, fulfilled_quantity: 0 },
    ] };
  const document = runner.createRun11BindingDocument({ target, extension, extensionFileSha256: 'a'.repeat(64), executionKey: KEY,
    namespace: NAMESPACE, material, qrBatch, lots, order });
  return { target, extension, material, qrBatch, lots, order, document };
}

test('RUN11 binding seal is bound to exact target, v2 hash, namespace and two 250 KG receipt lines', () => {
  const { document } = fixture();
  assert.equal(document.status, 'READBACK_VERIFIED');
  assert.equal(document.fixture.order.items.reduce((sum, row) => sum + row.requestedKg, 0), 500);
  assert.deepEqual(document.fixture.lots.map((row) => row.availableKg), [250, 250]);
  assert.equal(document.payloadSha256, crypto.createHash('sha256')
    .update(JSON.stringify({ ...document, payloadSha256: undefined })).digest('hex'));
  assert.equal(runner.assertRun11ArtifactTarget(document, INSTANCE, 'a'.repeat(64)), true);
  const badNamespace = fixture();
  assert.throws(() => runner.createRun11BindingDocument({ target: badNamespace.target, extensionFileSha256: 'a'.repeat(64),
    extension: badNamespace.extension, executionKey: KEY, namespace: `${NAMESPACE}-OTHER`, material: badNamespace.material,
    qrBatch: badNamespace.qrBatch, lots: badNamespace.lots, order: badNamespace.order }),
    { code: 'RUN11_BINDING_CONTRACT_INVALID' });
  assert.throws(() => runner.createRun11BindingDocument({ target: badNamespace.target, extension: badNamespace.extension,
    extensionFileSha256: 'a'.repeat(64), executionKey: KEY, namespace: NAMESPACE,
    material: { ...badNamespace.material, description: 'changed' }, qrBatch: badNamespace.qrBatch,
    lots: badNamespace.lots, order: badNamespace.order }), { code: 'RUN11_FIXTURE_BINDING_INVALID' });
});

test('RUN11 bindings write once under a protected direct child and are never overwritten', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-run11-'));
  const store = path.join(root, 'TraceFlow', 'qa-industrial');
  const workspace = path.join(root, 'workspace');
  const oneDrive = path.join(root, 'OneDrive');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(oneDrive, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const document = fixture().document;
  const written = runner.writeRun11BindingsOnce(store, document, workspace, oneDrive);
  assert.equal(path.basename(written.file), runner.BINDINGS_FILE);
  assert.equal(fs.readFileSync(written.file, 'utf8'), `${JSON.stringify(document, null, 2)}\n`);
  assert.throws(() => runner.writeRun11BindingsOnce(store, document, workspace, oneDrive),
    { code: 'RUN11_BINDING_ALREADY_EXISTS' });
  assert.equal(fs.readFileSync(written.file, 'utf8'), `${JSON.stringify(document, null, 2)}\n`);
});

test('RUN11 movement proof is read-only, asserts identity, and scopes SELECT to the exact order/items', async () => {
  const calls = [];
  let targetAssertions = 0;
  const client = {
    async connect() { calls.push('connect'); },
    async query(sql, params) {
      calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      if (/^SELECT id, type, quantity_change/.test(String(sql).trim())) {
        return { rows: [{ id: 901, type: 'CONSUMPTION', quantity_change: -250,
          consumption_order_id: 701, consumption_order_item_id: 501 }] };
      }
      return { rows: [] };
    },
    async end() { calls.push('end'); },
  };
  const reader = await runner.openRun11MovementReader({ localDataDir: 'injected-protected-path', orderIds: [701, 702],
    orderItemIds: [501, 503],
    loadProtectedConfig: (dir) => { assert.equal(dir, 'injected-protected-path'); return { protected: true }; },
    connectionConfig: (env) => { assert.deepEqual(env, { protected: true }); return { database: run11.TARGET_DATABASE,
      host: '127.0.0.1', port: 5432, user: 'traceflow_test_disposable_migrator', ssl: false }; },
    assertTarget: async (_client, env) => { assert.deepEqual(env, { protected: true }); targetAssertions += 1; },
    clientFactory: async (config) => { assert.equal(config.user, 'traceflow_test_disposable_migrator'); return client; },
  });
  const rows = await reader.snapshot();
  const again = await reader.snapshot();
  await reader.close();
  assert.equal(targetAssertions, 1);
  assert.deepEqual(rows, again);
  assert.equal(rows[0].consumption_order_item_id, 501);
  const sql = calls.filter((row) => typeof row === 'object').map((row) => row.sql);
  assert.equal(sql.filter((entry) => entry === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY').length, 2);
  assert.equal(sql.filter((entry) => entry === 'COMMIT').length, 2);
  assert.equal(sql.some((entry) => /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(entry)), false);
  const select = calls.find((row) => typeof row === 'object' && row.sql.startsWith('SELECT id, type, quantity_change'));
  assert.deepEqual(select.params, [[701, 702], [501, 503]]);
  assert.equal(calls.at(-1), 'end');
});

test('RUN11 movement reader fails closed for any non-authorized DB identity before connecting', async () => {
  let connected = false;
  await assert.rejects(runner.openRun11MovementReader({ orderIds: [701, 702], orderItemIds: [501, 503],
    loadProtectedConfig: () => ({}), connectionConfig: () => ({ database: 'sistema_enterprise_test_disposable',
      host: '127.0.0.1', port: 5432, user: 'traceflow_test_disposable_migrator', ssl: false }),
    clientFactory: async () => { connected = true; throw new Error('must not connect'); },
  }), { code: 'RUN11_SQL_TARGET_INVALID' });
  assert.equal(connected, false);
});
