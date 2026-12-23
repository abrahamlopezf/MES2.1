'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('RUN-16 stays blocked when no existing HTTP contract can create the exact TEST_ONLY lineage', () => {
  const runner = read('e2e/industrial/industrial-runs.spec.cjs');
  const extrusionRoutes = read('backend/src/modules/extrusion/extrusion.routes.js');
  const extrusionService = read('backend/src/modules/extrusion/extrusion.service.js');
  const formulaRoutes = read('backend/src/modules/formulas/formulas.routes.js');
  const processFormulaService = read('backend/src/modules/formulas/formulas.service.js');
  const runtimeAcl = read('backend/src/scripts/qa-industrial-admin/apply-admin.js');

  assert.match(runner, /RUN16_FIXTURE_PREPARATION_BLOCKER/);
  assert.match(runner, /if \(!executionKey\)/);
  assert.match(extrusionRoutes, /router\.post\('\/floor-formulas', requireExtrusionCatalogAdministrator, extrusionController\.createFormula\)/);
  assert.match(extrusionService, /\^F-EXT-CUSTOM-/);
  assert.match(extrusionService, /is_active: false/);
  assert.match(formulaRoutes, /authorizePermission\('formulas\.manage'\)/);
  assert.match(processFormulaService, /ProcessFormula\.create\(/);
  assert.match(extrusionService, /No se puede preparar la mezcla: registra y enlaza primero un PTI activo a esta fórmula/);
  assert.match(runtimeAcl, /formulas:\s*\['id', 'name', 'code'\]/);
  assert.doesNotMatch(runner, /authenticatedPost\(page, '\/api\/(?:extrusion\/floor-formulas|formulas)'/);
});

test('RUN-18 and RUN-19 use only unique TEST_ONLY QR fixtures through guarded application routes', () => {
  const runner = read('e2e/industrial/industrial-runs.spec.cjs');
  const routes = read('backend/src/modules/qrcodes/qrcodes.routes.js');
  const access = read('backend/src/modules/qrcodes/qrBatchAccess.js');
  const authService = read('backend/src/modules/auth/auth.service.js');
  const qrService = read('backend/src/modules/qrcodes/qrcodes.service.js');
  const qrCodeModel = read('backend/src/modules/qrcodes/qrCode.model.js');
  assert.match(runner, /TRACEFLOW_QA_ADMIN_CREDENTIALS_FILE/);
  assert.match(runner, /industrial-warehouse-admin\.env/);
  assert.match(runner, /qa_test_only_admin_warehouse/);
  assert.match(runner, /values\.get\('QA_ROLE'\) !== 'ADMIN_ALM'/);
  assert.match(runner, /values\.get\('QA_AREA'\)\.toUpperCase\(\) !== 'ALMACEN'/);
  assert.match(runner, /async function authenticateTestOnlyWarehouseAdmin/);
  assert.match(runner, /permissions\.some\(\(permission\) => \['qr\.generate', 'qr\.create'\]/);
  assert.match(runner, /async function prepareTestOnlyQrLabels/);
  assert.match(runner, /notes: fixtureMarker/);
  assert.match(runner, /const fixtureMarker = `TEST_ONLY \$\{fixture\.fixture_id\}`/);
  assert.match(runner, /POST \/api\/qr\/batches/);
  assert.match(runner, /POST \/api\/qr\/:qrCode\/print-preview/);
  assert.match(runner, /payload_sha256: createHash\('sha256'\)\.update\(encodedPayload\)/);
  assert.match(runner, /await assertDisposableTarget\(request\);[\s\S]*?authenticateTestOnlyWarehouseAdmin/);
  assert.match(runner, /qrPreparation = await prepareTestOnlyQrLabels/);
  assert.doesNotMatch(runner, /sequelize\.query|INSERT INTO|bulkInsert|QrCode\.create/);
  assert.match(routes, /router\.post\(\s*'\/batches',\s*requireQrBatchManager,\s*qrPermission\('qr\.generate', 'qr\.create'\)/);
  assert.match(routes, /router\.post\(\s*'\/:uuid\/print-preview',\s*requireQrBatchManager,\s*qrPermission\('qr\.create', 'qr\.generate'\)/);
  assert.match(access, /'ADMIN_ALM'/);
  assert.match(authService, /permissions: plainUser\.role\?\.permissions[\s\S]*?permission\.code/);
  assert.match(qrService, /notes: payload\.notes \|\| null/);
  assert.match(qrCodeModel, /defaultValue: 'general'/);
  assert.match(qrService, /QR_STATUS\.UNASSIGNED/);
  assert.match(runner, /qr_batch_created: true/);
  const run18 = runner.slice(runner.indexOf("test('RUN-18 operaciones concurrentes"), runner.indexOf("test('RUN-19 pérdida de conexión"));
  assert.match(run18, /const exactReconciliation = verification\.valid\s*&& verification\.overlap === true\s*&& sameReceiptInventorySnapshot\(afterA, afterB\)/);
  assert.match(run18, /status: exactReconciliation \? 'PASS' : 'PARTIAL'/);
  assert.match(run18, /catalog_status_after_capture: exactReconciliation \? 'PASS' : 'PARTIAL_REQUIRES_REVIEW'/);
  assert.match(run18, /if \(!exactReconciliation\)[\s\S]*?evidence remains PARTIAL/);
  assert.match(run18, /Captured two overlapping successful receipt intervals and identical independent exact-once snapshots; RUN-18 evidence is PASS/);
});

test('missing or unauthorized protected ADMIN_ALM credential blocks before QR batch POST', () => {
  const runner = read('e2e/industrial/industrial-runs.spec.cjs');
  const authStart = runner.indexOf('async function authenticateTestOnlyWarehouseAdmin');
  const prepStart = runner.indexOf('async function prepareTestOnlyQrLabels', authStart);
  const run18Start = runner.indexOf("test('RUN-18 operaciones concurrentes");
  const run19Start = runner.indexOf("test('RUN-19 pérdida de conexión");
  const auth = runner.slice(authStart, prepStart);
  const prep = runner.slice(prepStart, runner.indexOf("test('Runner contract", prepStart));
  const run18 = runner.slice(run18Start, run19Start);
  const run19 = runner.slice(run19Start);
  assert.match(auth, /loadTestOnlyWarehouseAdmin\(\)/);
  assert.match(auth, /Protected TEST_ONLY ADMIN_ALM credentials are absent or invalid/);
  assert.match(auth, /qr_batch_created: false/);
  assert.match(auth, /if \(response\.status !== 200 \|\| role !== 'ADMIN_ALM' \|\| area !== 'ALMACEN'/);
  assert.match(auth, /Number\(current\?\.area\?\.id\) !== Number\(user\.areaId\) \|\| !canGenerate/);
  assert.match(prep, /GET \/api\/qr\/identity-requests\/available-codes/);
  assert.ok(prep.indexOf("findExistingTestOnlyQrCodes(page, prefixDigest)") < prep.indexOf("'/api/qr/batches', payload"));
  assert.match(prep, /A QR batch already exists for this execution key/);
  assert.match(run18, /await assertDisposableTarget\(request\)/);
  assert.match(run18, /authenticateTestOnlyWarehouseAdmin/);
  assert.match(run18, /readRun18Preconditions[\s\S]*?prepareTestOnlyQrLabels/);
  assert.match(run19, /await assertDisposableTarget\(request\)/);
  assert.match(run19, /authenticateTestOnlyWarehouseAdmin/);
  assert.match(run19, /readRun19Preconditions[\s\S]*?prepareTestOnlyQrLabels/);
});

test('RUN-18 and RUN-19 resolve distinct active KG materials only from the sealed private initialization provenance', () => {
  const runner = read('e2e/industrial/industrial-runs.spec.cjs');
  const materialHelper = read('e2e/industrial/run-material-provenance.cjs');
  assert.match(runner, /getInitReportPath\(\)/);
  assert.match(runner, /testOnlyMaterialProvenance/);
  assert.match(runner, /assertOperationalEvidenceBindings/);
  assert.match(runner, /verifyInitializationReportSeal/);
  assert.match(runner, /guardTriggersPreserved !== 60/);
  assert.match(runner, /resolveRunTestOnlyMaterial\('RUN-19'/);
  assert.match(runner, /resolveRunTestOnlyMaterial\('RUN-18'/);
  assert.match(runner, /matchRunTestOnlyMaterialApiRecord/);
  assert.match(materialHelper, /RUN-18': 0, 'RUN-19': 1/);
  assert.match(materialHelper, /record\.baseUnitCode === 'KG'/);
  assert.match(materialHelper, /String\(baseUnit\?\.code \|\| ''\) !== 'KG'/);
  assert.doesNotMatch(runner, /TEST-ONLY-RUN(?:02|18)-001/);
  assert.doesNotMatch(runner, /unit\.id\) === 1/);
});

test('RUN-18/19 use an existing SUP_ALM read-only observer before stock and lot reads', () => {
  const runner = read('e2e/industrial/industrial-runs.spec.cjs');
  const observer = read('e2e/industrial/warehouse-observer.cjs');
  const observerTests = read('e2e/industrial/warehouse-observer.test.cjs');
  const warehouseRoutes = read('backend/src/modules/warehouse/warehouse.routes.js');
  const run18 = runner.slice(runner.indexOf("test('RUN-18 operaciones concurrentes"), runner.indexOf("test('RUN-19 pérdida de conexión"));
  const run19 = runner.slice(runner.indexOf("test('RUN-19 pérdida de conexión"));
  const snapshot = runner.slice(runner.indexOf('async function readReceiptSnapshot'), runner.indexOf('function sameSnapshot'));

  assert.match(runner, /industrial-accounts\.env/);
  assert.match(runner, /parseWarehouseObserverCredential/);
  assert.match(runner, /async function authenticateTestOnlyWarehouseObserver/);
  assert.match(run18, /authenticateTestOnlyWarehouseObserver[\s\S]*?readRun18Preconditions\(pages\[0\], observerPage/);
  assert.match(run19, /authenticateTestOnlyWarehouseObserver[\s\S]*?readRun19Preconditions\(page, observerPage/);
  assert.match(run18, /readReceiptSnapshot\(\s*observerPage/);
  assert.match(run19, /readReceiptSnapshot\(observerPage/);
  assert.match(observer, /role !== 'SUP_ALM'/);
  assert.match(observer, /area !== 'ALMACEN'/);
  assert.match(observer, /hasInventoryRead\s*&&\s*hasLotsRead\s*&&\s*hasLotDetailsRead/);
  assert.match(observerTests, /AUTH_ME_HTTP_STATUS/);
  assert.match(observerTests, /INVENTORY_READ_PERMISSION_MISSING/);
  assert.match(snapshot, /\/api\/warehouse\/lotes\//);
  assert.doesNotMatch(snapshot, /\/api\/qr\/lookup/);
  assert.match(warehouseRoutes, /authorizePermission\('warehouse\.read', 'inventory\.view', 'lotes\.view'\)[\s\S]*?warehouseController\.getMaterialLotes/);
  assert.match(warehouseRoutes, /authorizePermission\('warehouse\.read', 'inventory\.view', 'lotes\.view', 'lotes\.detail'\)[\s\S]*?warehouseController\.getLoteDetails/);
});

test('RUN-18 shares one ADMIN_ALM token across its concurrent contexts', () => {
  const runner = read('e2e/industrial/industrial-runs.spec.cjs');
  const run18 = runner.slice(runner.indexOf("test('RUN-18 operaciones concurrentes"), runner.indexOf("test('RUN-19 pérdida de conexión"));
  const attach = runner.slice(runner.indexOf('async function attachVerifiedTestOnlyWarehouseAdminSession'), runner.indexOf('async function authenticateTestOnlyWarehouseObserver'));
  assert.match(run18, /authenticateTestOnlyWarehouseAdmin\(pages\[0\]/);
  assert.match(run18, /localStorage\.getItem\('auth_token'\)/);
  assert.match(run18, /attachVerifiedTestOnlyWarehouseAdminSession\(\s*pages\[1\]/);
  assert.doesNotMatch(run18, /Promise\.all\(pages\.map\(\(page\) => authenticateTestOnlyWarehouseAdmin/);
  assert.match(attach, /localStorage\.setItem\('auth_token', state\.token\)/);
  assert.match(attach, /authenticatedGet\(page, '\/api\/auth\/me'\)/);
  assert.match(attach, /Number\(current\?\.id\) !== Number\(actor\.user\.id\)/);
});

test('RUN-18 captures only safe receipt payload and validation contracts', () => {
  const runner = read('e2e/industrial/industrial-runs.spec.cjs');
  const run18 = runner.slice(runner.indexOf("test('RUN-18 operaciones concurrentes"), runner.indexOf("test('RUN-19 pérdida de conexión"));
  const receiptFormStart = runner.indexOf('async function prepareWarehouseReceiptForm');
  const receiptFormEnd = runner.indexOf('function createTwoRequestBarrier', receiptFormStart);
  const receiptForm = runner.slice(receiptFormStart, receiptFormEnd);
  const helperStart = runner.indexOf('function receiptRequestContract');
  const helperEnd = runner.indexOf("test('RUN-01 cadena industrial completa", helperStart);
  const helpers = runner.slice(helperStart, helperEnd);
  assert.match(helpers, /qr_code_value_present/);
  assert.match(helpers, /qr_fingerprint/);
  assert.match(helpers, /folio_matches_operation/);
  assert.match(helpers, /validation_fields/);
  assert.doesNotMatch(helpers, /password|qr_code_value:\s*payload/);
  assert.match(runner, /operation\.request_payload_contract = receiptRequestContract/);
  assert.match(runner, /operationEvidence\[index\]\.response_contract = receiptValidationContract/);
  assert.match(run18, /waitForResponse\(\(response\)/);
  assert.match(run18, /await route\.continue\(\)/);
  assert.doesNotMatch(run18, /route\.fetch\(\)/);
  assert.match(run18, /sameReceiptInventorySnapshot\(afterA, afterB\)/);
  assert.match(receiptForm, /getByText\(operation\.qrCode, \{ exact: true \}\)\)\.toBeVisible/);
});

test('virgin QR lookup keeps the LoomRun join within its read-only projected ACL', () => {
  const qrTree = read('backend/src/modules/qrcodes/qrTraceabilityTree.service.js');
  const acl = read('backend/src/scripts/qa-industrial-admin/apply-admin.js');
  const virginLookupStart = qrTree.indexOf('if (isUnlinkedVirginQrRecord(qrRecord))');
  const virginLookupEnd = qrTree.indexOf('// Check ViajeroRoll', virginLookupStart);
  const virginLookup = qrTree.slice(virginLookupStart, virginLookupEnd);
  const runInclude = qrTree.slice(qrTree.indexOf("model: db.LoomRun"), qrTree.indexOf("// Check PtiRack"));
  assert.ok(virginLookupStart >= 0 && virginLookupEnd > virginLookupStart);
  assert.match(virginLookup, /TraceabilityEvent\.findAll/);
  assert.match(virginLookup, /computeOperationalRouting\(\{ scannedCode: cleanCode, qrRecord \}\)/);
  assert.doesNotMatch(virginLookup, /ViajeroRoll|LoomRun|PtiRack|ProcessPreparation|ExtruderQueue/);
  assert.match(runInclude, /as: 'run',[\s\S]*?attributes: \['id', 'folio', 'operator_id', 'shift', 'status', 'meters_planned', 'meters_produced', 'total_weight_produced_kg', 'started_at', 'created_at', 'finished_at'\]/);
  assert.match(acl, /loom_runs: \['id','folio','operator_id','shift','status','meters_planned','meters_produced','total_weight_produced_kg','started_at','created_at','finished_at'\]/);
  assert.doesNotMatch(acl, /select:\s*\[[^\]]*'loom_runs'/);
});

test('RUN-19 resumes only the pinned legacy batch and never creates a replacement QR batch', () => {
  const runner = read('e2e/industrial/industrial-runs.spec.cjs');
  const qrService = read('backend/src/modules/qrcodes/qrIdentityRequests.service.js');
  const preflightStart = runner.indexOf('async function readRun19Preconditions');
  const preflightEnd = runner.indexOf('async function readRun18Preconditions', preflightStart);
  const preflight = runner.slice(preflightStart, preflightEnd);
  const prepStart = runner.indexOf('async function prepareTestOnlyQrLabels');
  const prepEnd = runner.indexOf('async function findExistingTestOnlyQrCodes', prepStart);
  const prepare = runner.slice(prepStart, prepEnd);
  const resumeBranchStart = prepare.indexOf("if (runId === 'RUN-19')");
  const resumeBranchEnd = prepare.indexOf('} else {', resumeBranchStart);
  const resumeBranch = prepare.slice(resumeBranchStart, resumeBranchEnd);
  const verificationStart = runner.indexOf('async function verifyRun19QrBatchReadOnly');
  const verificationEnd = runner.indexOf('async function prepareTestOnlyQrLabels', verificationStart);
  const verification = runner.slice(verificationStart, verificationEnd);

  assert.match(runner, /runs-20261214/);
  assert.match(runner, /run-19-pre-rerun-20261214-0745\.json/);
  assert.match(runner, /run-19-qr-prep-pre-rerun-20261214-0745\.json/);
  assert.match(runner, /9BA5C23A3EC648E4AD62B92DD43490DE22485DBA07BDED8775F5C70AFBC692D9/);
  assert.match(runner, /E4B72480F4B1CEF6CF20E0AC114BF2DB3FF7634410511D79AAC435B23F892DAD/);
  assert.match(runner, /fixture\.execution_key !== 'TFQA20261214R19A'/);
  assert.match(preflight, /return \{ material, location, folio, material_provenance, qr_batch_created: false \}/);
  assert.match(runner, /The Almacén availability API did not verify a fresh active virgin GENERAL\/RECEPTION QR for this batch\./);
  assert.match(runner, /Number\(authorization\.areaId\) !== 1/);
  assert.match(resumeBranch, /verifyRun19QrBatchReadOnly/);
  assert.match(resumeBranch, /readAllAvailableWarehouseQrCodes/);
  assert.doesNotMatch(resumeBranch, /authenticatedPost\(page, '\/api\/qr\/batches'/);
  assert.match(verification, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
  assert.match(verification, /ROLLBACK/);
  assert.match(verification, /b\.id, b\.batch_code, b\.quantity, b\.notes/);
  assert.match(verification, /q\.is_active IS TRUE AND q\.status='UNASSIGNED'/);
  assert.match(verification, /public\.lotes l WHERE l\.material_id=\$2 AND l\.folio=\$3/);
  assert.match(verification, /te\.event_type='RECEPTION'/);

  const availabilityFunction = qrService.slice(qrService.indexOf('const listAvailableQrCodesForWarehouse'), qrService.indexOf('const fulfillQrIdentityRequest'));
  assert.match(availabilityFunction, /where: \{ status: QR_STATUS\.UNASSIGNED, is_active: true \}/);
  assert.match(availabilityFunction, /attributes: \['id', 'qr_code', 'batch_id', 'status', 'assigned_area_id', 'purpose'\]/);
  assert.doesNotMatch(availabilityFunction, /attributes:[^\n]*is_active/);
  assert.match(prepare, /endpoint filters is_active=true[\s\S]*?intentionally omits is_active/);
  assert.doesNotMatch(prepare, /token\.is_active/);
  assert.match(runner, /evidenceStore === protectedStore \|\| isPathInsideDirectory\(protectedStore, evidenceStore\)/);
});

test('RUN-19 QR preparation failure is retained as non-PASS evidence and is never retried', () => {
  const runner = read('e2e/industrial/industrial-runs.spec.cjs');
  const prepStart = runner.indexOf('async function prepareTestOnlyQrLabels');
  const prepEnd = runner.indexOf('test(\'Runner contract', prepStart);
  const prep = runner.slice(prepStart, prepEnd);
  assert.match(prep, /status: 'PARTIAL'/);
  assert.match(prep, /outcome could not be read; it was not retried/);
  assert.match(prep, /no retry or receipt mutation was attempted/);
  assert.match(prep, /status: 'PREPARING'/);
  assert.match(prep, /status: 'PREPARED',[\s\S]*?labels_previewed: labels\.length/);
  const run19 = runner.slice(runner.indexOf("test('RUN-19 pérdida de conexión"));
  assert.match(run19, /qr_batch_created: true/);
  assert.match(run19, /qr_batch_id:/);
  assert.doesNotMatch(run19, /qr_batch_created: false,\s*qr_batch_created:/);
  const qrService = read('backend/src/modules/qrcodes/qrcodes.service.js');
  assert.match(qrService, /if \(reservationEvents\.length\) await TraceabilityEvent\.bulkCreate/);
});
