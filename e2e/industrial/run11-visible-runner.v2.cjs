'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const transition = require('../../backend/src/scripts/qa-industrial-admin/verify-fingerprint-transition');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const { assertRun11ArtifactTarget, assertRun11FixtureBindings, TARGET_DATABASE, TARGET_MARKER, FORMAT, FORMAT_VERSION } = require('./run11-partial-consumption.v2.cjs');

const BINDINGS_FILE = 'industrial-run11-bindings.v2.json';
const ADMIN_CREDENTIAL_FILE = 'industrial-warehouse-admin.env';
const HASH = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function fail(code, message) { throw Object.assign(new Error(message), { code }); }

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function safeProtectedFile(file, directory) {
  let root;
  let candidate;
  try {
    root = fs.realpathSync(directory);
    const stat = fs.lstatSync(file);
    candidate = fs.realpathSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !samePath(path.dirname(candidate), root)) fail('PROTECTED_BINDING_PATH_INVALID', 'RUN11 bindings must be a regular file directly inside the protected industrial store.');
  } catch (error) {
    if (error.code === 'PROTECTED_BINDING_PATH_INVALID') throw error;
    if (error.code === 'ENOENT') fail('RUN11_BINDING_MISSING', 'Protected RUN11 fixture binding is not available.');
    fail('PROTECTED_BINDING_PATH_INVALID', 'Protected RUN11 binding path could not be verified.');
  }
  return candidate;
}

function parseWarehouseAdminCredentials(source) {
  if (typeof source !== 'string') fail('RUN11_ADMIN_CREDENTIALS_INVALID', 'Protected TEST_ONLY ADMIN_ALM credentials are invalid.');
  const expected = new Set(['QA_USERNAME', 'QA_PASSWORD', 'QA_ROLE', 'QA_AREA']);
  const values = new Map();
  for (const rawLine of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?(QA_USERNAME|QA_PASSWORD|QA_ROLE|QA_AREA)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) fail('RUN11_ADMIN_CREDENTIALS_INVALID', 'Protected TEST_ONLY ADMIN_ALM credentials contain an unsupported field.');
    const [, key] = match;
    if (values.has(key)) fail('RUN11_ADMIN_CREDENTIALS_INVALID', 'Protected TEST_ONLY ADMIN_ALM credentials contain a duplicate field.');
    let value = match[2];
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    if (!value.trim()) fail('RUN11_ADMIN_CREDENTIALS_INVALID', 'Protected TEST_ONLY ADMIN_ALM credentials contain a blank field.');
    values.set(key, value);
  }
  if ([...expected].some((key) => !values.has(key)) || values.size !== expected.size ||
      values.get('QA_USERNAME') !== 'qa_test_only_admin_warehouse' ||
      values.get('QA_ROLE') !== 'ADMIN_ALM' || values.get('QA_AREA').toUpperCase() !== 'ALMACEN' ||
      values.get('QA_PASSWORD').length < 8) {
    fail('RUN11_ADMIN_CREDENTIALS_INVALID', 'Protected credentials do not identify the authorized TEST_ONLY ADMIN_ALM actor in ALMACEN.');
  }
  return Object.freeze({ username: values.get('QA_USERNAME'), password: values.get('QA_PASSWORD'), role: values.get('QA_ROLE'), area: 'ALMACEN' });
}

function loadWarehouseAdminCredentials(directory) {
  const file = safeProtectedFile(path.join(directory, ADMIN_CREDENTIAL_FILE), directory);
  return parseWarehouseAdminCredentials(fs.readFileSync(file, 'utf8'));
}

function assertEffectiveQrReadActor(authMePayload) {
  let user = authMePayload;
  for (let depth = 0; depth < 4 && user && !Array.isArray(user) && typeof user === 'object'; depth += 1) {
    if (user.user && typeof user.user === 'object') user = user.user;
    else if (user.data && typeof user.data === 'object') user = user.data;
    else break;
  }
  const role = String(user?.role?.code || user?.role?.name || user?.role_code || '').trim().toUpperCase();
  const area = String(user?.area?.code || user?.role?.area?.code || user?.area_code || '').trim().toUpperCase();
  const permissions = Array.isArray(user?.permissions) ? user.permissions
    : Array.isArray(user?.role?.permissions) ? user.role.permissions : [];
  const permissionCodes = permissions.map((permission) => String(
    typeof permission === 'string' ? permission : permission?.code || '',
  ).trim().toLowerCase()).filter(Boolean);
  if (role !== 'SUPERVISOR_EXTRUSION' || area !== 'EXTRUSION') {
    fail('RUN11_QR_READ_ACTOR_MISMATCH', 'GET /api/auth/me must confirm the existing SUPERVISOR_EXTRUSION actor in EXTRUSION before QR readbacks.');
  }
  if (!permissionCodes.includes('qr.read')) {
    fail('RUN11_QR_READ_PERMISSION_MISSING', 'GET /api/auth/me did not confirm the effective qr.read permission for the EXTRUSION readback actor.');
  }
  return Object.freeze({ verified: true, role, area, permission: 'qr.read', source: 'GET /api/auth/me' });
}

function readRun11Bindings(directory, expectedInstanceId, expectedExtensionSha256) {
  const file = safeProtectedFile(path.join(directory, BINDINGS_FILE), directory);
  const bytes = fs.readFileSync(file);
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); }
  catch { fail('RUN11_BINDING_JSON_INVALID', 'Protected RUN11 binding is not valid JSON.'); }
  assertRun11ArtifactTarget(document, expectedInstanceId, expectedExtensionSha256);
  if (!document.fixture || document.fixture.testOnly !== true ||
      !/^TEST_ONLY:TF-RUN-11-[A-F0-9-]{36}$/i.test(String(document.fixture.namespace || '')) ||
      !document.fixture.order || !Array.isArray(document.fixture.lots) || document.fixture.lots.length !== 2 ||
      !/^[A-F0-9-]{36}$/i.test(String(document.fixture.executionKey || ''))) {
    fail('RUN11_BINDING_CONTRACT_INVALID', 'Protected RUN11 binding lacks its exact namespaced order, material and two-lot fixture.');
  }
  return Object.freeze({ document, fileSha256: HASH(bytes) });
}

function createRun11BindingDocument({ target, extension, extensionFileSha256, executionKey, namespace, material, qrBatch, lots, order } = {}) {
  const familyId = Number(material?.family_id ?? material?.family?.id);
  if (target?.database !== TARGET_DATABASE || target?.host !== '127.0.0.1' || Number(target?.port) !== 5432 ||
      target?.marker !== TARGET_MARKER || !/^[a-f0-9-]{36}$/i.test(String(target?.instanceId || '')) ||
      !/^[a-f0-9]{64}$/i.test(String(extensionFileSha256 || '')) ||
      !/^[A-F0-9-]{36}$/i.test(String(executionKey || '')) ||
      namespace !== `TEST_ONLY:TF-RUN-11-${String(executionKey).toUpperCase()}` ||
      !material?.id || !String(material.internal_code || '').toUpperCase().startsWith('MP-') ||
      !Number.isSafeInteger(familyId) || familyId < 1 ||
      !qrBatch?.id || !Array.isArray(lots) || lots.length !== 2 ||
      !order?.id || !order?.uuid || !order?.order_number) {
    fail('RUN11_BINDING_CONTRACT_INVALID', 'RUN11 binding needs a verified target, sealed v2 chain and exact persisted TEST_ONLY application references.');
  }
  assertRun11FixtureBindings({ extension, extensionFileSha256, expectedInstanceId: target.instanceId, material, qrBatch, lots, order });
  const lotIds = new Set(lots.map((row) => Number(row?.id)));
  const lotQrs = new Set(lots.map((row) => String(row?.qr_code?.qr_code || row?.qr_code || '').toUpperCase()));
  const itemIds = new Set((order.items || []).map((row) => Number(row?.id)));
  if (lotIds.size !== 2 || lotIds.has(0) || lotQrs.size !== 2 || lotQrs.has('') ||
      lots.some((row) => Number(row.material_id) !== Number(material.id) || Number(row.available_amount) !== 250 ||
        !String(row.folio || '').includes(namespace) || !String(row.folio || '').includes('TEST_ONLY')) ||
      itemIds.size !== 2 || itemIds.has(0) || (order.items || []).some((row) => Number(row.requested_quantity) !== 250 ||
        !lotIds.has(Number(row.lote_id)) || Number(row.material_id) !== Number(material.id)) ||
      String(order.status || '').toUpperCase() !== 'PENDIENTE' || Number(order.items?.reduce((sum, row) => sum + Number(row.requested_quantity), 0)) !== 500 ||
      !String(qrBatch.notes || '').includes(namespace) || !String(qrBatch.notes || '').includes('TEST_ONLY')) {
    fail('RUN11_BINDING_FIXTURE_MISMATCH', 'RUN11 bindings require exact namespaced TEST_ONLY receipts and a pending 500 KG order allocated to their two lots.');
  }
  const fixture = Object.freeze({
    testOnly: true,
    executionKey: String(executionKey).toUpperCase(),
    namespace,
    material: Object.freeze({ id: Number(material.id), internalCode: String(material.internal_code), familyId }),
    qrBatch: Object.freeze({ id: Number(qrBatch.id), notes: String(qrBatch.notes || '') }),
    lots: Object.freeze(lots.map((row) => Object.freeze({
      id: Number(row.id), qrCode: String(row.qr_code?.qr_code || row.qr_code || ''), folio: String(row.folio || ''),
      availableKg: Number(row.available_amount),
    }))),
    order: Object.freeze({
      id: Number(order.id), uuid: String(order.uuid), orderNumber: String(order.order_number), status: String(order.status).toUpperCase(),
      items: Object.freeze((order.items || []).map((item) => Object.freeze({
        id: Number(item.id), materialId: Number(item.material_id), lotId: Number(item.lote_id),
        requestedKg: Number(item.requested_quantity), fulfilledKg: Number(item.fulfilled_quantity || 0),
        childQr: String(item.child_qr?.qr_code || ''),
      }))),
    }),
  });
  const payload = { format: FORMAT, formatVersion: FORMAT_VERSION, status: 'READBACK_VERIFIED', testOnly: true,
    target, extensionFileSha256: String(extensionFileSha256).toLowerCase(), fixture };
  return Object.freeze({ ...payload, payloadSha256: HASH(Buffer.from(JSON.stringify(payload), 'utf8')) });
}

function writeRun11BindingsOnce(directory, document, workspaceRoot, oneDriveRoot = path.join(require('node:os').homedir(), 'OneDrive')) {
  const candidate = path.join(directory, BINDINGS_FILE);
  let realStore;
  let realWorkspace;
  let realOneDrive;
  try {
    realStore = fs.realpathSync(directory);
    realWorkspace = fs.realpathSync(workspaceRoot);
    realOneDrive = fs.realpathSync(oneDriveRoot);
  }
  catch { fail('PROTECTED_BINDING_STORE_INVALID', 'RUN11 protected store and workspace roots could not be resolved.'); }
  const destination = path.resolve(candidate);
  const relativeTo = (root) => path.relative(root, destination);
  const inside = (relative) => relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  if (fs.existsSync(candidate)) fail('RUN11_BINDING_ALREADY_EXISTS', 'Existing RUN11 binding is immutable and was not changed.');
  if (!samePath(path.dirname(destination), realStore) || inside(relativeTo(realWorkspace)) || inside(relativeTo(realOneDrive))) {
    fail('RUN11_BINDING_DESTINATION_INVALID', 'RUN11 binding destination must be a new write-once file in the protected store, outside the repository.');
  }
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  let fd;
  try {
    fd = fs.openSync(candidate, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (error.code === 'EEXIST') fail('RUN11_BINDING_ALREADY_EXISTS', 'Existing RUN11 binding is immutable and was not changed.');
    throw error;
  }
  if (!fs.readFileSync(candidate).equals(bytes)) fail('RUN11_BINDING_READBACK_MISMATCH', 'RUN11 binding bytes differ from the exact write-once artifact.');
  return Object.freeze({ file: candidate, fileSha256: HASH(bytes) });
}

async function openRun11MovementReader({ localDataDir = process.env.LOCALAPPDATA, orderId, orderIds, orderItemIds, clientFactory,
  loadProtectedConfig = (localDataDir) => transition.loadProtectedConfig(transition.getProtectedDirectory(localDataDir)), connectionConfig = admin.connectionConfig,
  assertTarget = admin.assertTarget } = {}) {
  const protectedEnv = loadProtectedConfig(localDataDir);
  const config = connectionConfig(protectedEnv);
  if (config.database !== TARGET_DATABASE || config.host !== '127.0.0.1' || Number(config.port) !== 5432 ||
      config.user !== admin.TARGET.migrator || config.ssl !== false) {
    fail('RUN11_SQL_TARGET_INVALID', 'RUN11 movement readback is restricted to the authorized loopback QA migrator connection.');
  }
  const ids = (Array.isArray(orderIds) ? orderIds : [orderId]).map(Number);
  const itemIds = (Array.isArray(orderItemIds) ? orderItemIds : []).map(Number);
  if (![1, 2].includes(ids.length) || ids.some((value) => !Number.isSafeInteger(value) || value < 1) || new Set(ids).size !== ids.length ||
      itemIds.length !== 2 || itemIds.some((value) => !Number.isSafeInteger(value) || value < 1) || new Set(itemIds).size !== 2) {
    fail('RUN11_MOVEMENT_SCOPE_INVALID', 'RUN11 SQL readback requires the exact persisted ODC scope and consumed item IDs.');
  }
  const client = clientFactory ? await clientFactory(config) : await admin.openTargetConnection(protectedEnv);
  let connected = false;
  let targetVerified = false;
  try {
    // openTargetConnection already connects; injected test clients are unconnected.
    if (clientFactory) await client.connect();
    connected = true;
    return Object.freeze({
      async snapshot() {
        let tx = false;
        try {
          await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          tx = true;
          if (!targetVerified) {
            await assertTarget(client, protectedEnv);
            targetVerified = true;
          }
          const result = await client.query(`SELECT id, type, quantity_change, consumption_order_id, consumption_order_item_id
            FROM public.inventory_movements
            WHERE consumption_order_id = ANY($1::INTEGER[]) OR consumption_order_item_id = ANY($2::INTEGER[])
            ORDER BY id`, [ids, itemIds]);
          await client.query('COMMIT');
          tx = false;
          return Object.freeze(result.rows.map((row) => Object.freeze({
            id: Number(row.id), type: String(row.type), quantity_change: Number(row.quantity_change),
            consumption_order_id: Number(row.consumption_order_id), consumption_order_item_id: Number(row.consumption_order_item_id),
          })));
        } catch (error) {
          if (tx) await client.query('ROLLBACK').catch(() => {});
          const safe = new Error(`RUN11 read-only inventory movement verification failed${error?.code ? ` (${error.code})` : ''}.`);
          safe.code = error?.code || 'RUN11_MOVEMENT_READBACK_FAILED';
          throw safe;
        }
      },
      async close() {
        if (connected) {
          connected = false;
          await client.end().catch(() => {});
        }
      },
    });
  } catch (error) {
    const safe = new Error(`RUN11 read-only inventory movement verification failed${error?.code ? ` (${error.code})` : ''}.`);
    safe.code = error?.code || 'RUN11_MOVEMENT_READBACK_FAILED';
    throw safe;
  } finally {
    if (!connected) await client.end().catch(() => {});
  }
}

module.exports = {
  BINDINGS_FILE,
  ADMIN_CREDENTIAL_FILE,
  parseWarehouseAdminCredentials,
  loadWarehouseAdminCredentials,
  assertEffectiveQrReadActor,
  readRun11Bindings,
  createRun11BindingDocument,
  writeRun11BindingsOnce,
  openRun11MovementReader,
  assertRun11ArtifactTarget,
};
