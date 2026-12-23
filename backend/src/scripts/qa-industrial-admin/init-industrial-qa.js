'use strict';

// Transactional, insert-only QA bootstrap. This CLI is not run in normal test
// suites and requires an explicit --commit plus the exact industrial profile.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const { Client } = require('pg');
const XLSX = require('xlsx');
const {
  buildCatalogImportPlan,
} = require('../../modules/materials/catalog-import/catalogImport.service');
const admin = require('./apply-admin');
const formulaCatalog = require('../../database/seed-data/extrusion-formula-catalog.json');
const { HISTORICAL_BASELINE_REFERENCE } = require('../master-data-fingerprint');
const { getShiftForInstant, normalizeShiftSchedule } = require('../../modules/extrusion/services/shiftPolicy');
const { buildRun16FixtureIdentity } = require('./initialize-test-fixtures');

const TARGET = admin.TARGET;
const APPROVED_PACKAGE_SHA256 = '8B9279B4FEFA17455A5D8CB7F788DC2B637809682EB00E16C5515A00F898F602';
const APPROVED_MANIFEST_SHA256 = '3353C80D881226237BDB68073271F6CFD0C67F9550D08F6FB1E3A096EC960153';
const APPROVED_RESOLUTION_SHA256 = 'B9DEB93FA9FBAFD0723F8B0B7A409B15A615DB8F55A2A8E2111C311B9B59CDCB';
const OFFICIAL_WORKBOOK_SHA256 = '2B34D05BB788601D6BC6F73A12DCEFD37E76B96B86CF282AAF884D68303EB20A';
const FAMILY_REFERENCE_SHA256 = '2DE44295256052790E8425A7AA956B0F28E0CDA47D81BD79ED221F38E87DF496';
const ROLE_DEFINITION = Object.freeze({
  code: 'ADMIN_ALM', name: 'Administrador de Almacén', description: 'Administración completa de Almacén',
  areaId: 1, level: 50,
});
const PERMISSIONS = Object.freeze([
  Object.freeze({ code: 'inventory.receive', name: 'Recibir material', module: 'Almacén', description: 'Registrar la recepción autorizada de materiales.' }),
  Object.freeze({ code: 'qr.generate', name: 'Generar códigos QR', module: 'qr', description: 'Permite generar lotes de códigos QR.' }),
  Object.freeze({ code: 'qr.create', name: 'Generate QRs', module: 'QRCodes', description: 'Generate QRs' }),
]);
const PACKAGE_NAME = 'catalog-import-input-final-20261213.NOT_AUTHORIZED.json';
const MANIFEST_NAME = 'catalog-excluded-14-row-manifest-20261213.NOT_AUTHORIZED.json';
const RESOLUTION_NAME = 'catalog-resolution-final-20261213.NOT_AUTHORIZED.json';
const FAMILY_REFERENCE_NAME = 'production-reference-seed-candidate-20261212.NOT_AUTHORIZED.json';
const OFFICIAL_WORKBOOK_PATH = 'C:\\Users\\maicr\\AppData\\Local\\TraceFlow\\master-data-source\\interplas-catalog-20261210\\REGISTRO DE ALMACEN LOCALIDADES (3).xlsx';
const FORMULA_CATALOG_SHA256 = '656DA20567FD359E6AD617156EF08CE74831E997F176CA6B327C4587725CD7ED';
const ACTORS = Object.freeze([
  Object.freeze({ username: 'qa_release_supervisor_extrusion', role: 'SUPERVISOR_EXTRUSION', area: 'EXTRUSION' }),
  Object.freeze({ username: 'qa_supervisor_extrusion_handoff', role: 'SUPERVISOR_EXTRUSION', area: 'EXTRUSION' }),
]);
const ADMIN_ACTOR = Object.freeze({ username: 'qa_test_only_admin_warehouse', role: 'ADMIN_ALM', area: 'ALMACEN' });
const ADMIN_CREDENTIAL_FILE = 'industrial-warehouse-admin.env';
const TEST_ONLY_LOCATION = Object.freeze({ code: 'TEST_ONLY_QA_RECEIVING', name: 'TEST_ONLY QA Receiving Location' });
const INITIALIZATION_REPORT_NAME = 'initialization-report-20261214.json';

function privateDeliveryRoot() {
  return 'C:\\Users\\maicr\\AppData\\Local\\TraceFlow\\go-live-delivery-20261211';
}

function packageFile() {
  const file = path.win32.join(privateDeliveryRoot(), PACKAGE_NAME);
  const repoRoot = path.resolve(__dirname, '../../../..');
  const relative = path.relative(repoRoot, path.resolve(file));
  if (!relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Approved catalog package must remain outside the repository.');
  return file;
}

function readApprovedPackage(filePath) {
  const bytes = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
  if (sha256 !== APPROVED_PACKAGE_SHA256) throw new Error('Approved QA package digest mismatch; no catalog records will be inserted.');
  const rows = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(rows) || rows.length !== 1077) throw new Error('Approved QA catalog package must contain exactly 1,077 rows.');
  const root = path.dirname(filePath);
  const manifestBytes = fs.readFileSync(path.join(root, MANIFEST_NAME));
  const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex').toUpperCase();
  if (manifestSha256 !== APPROVED_MANIFEST_SHA256) throw new Error('The 14-row exclusion manifest SHA-256 differs from the reviewed file.');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.importInputSha256 !== sha256 || manifest.officialRows !== 1091 || manifest.importRows !== 1077 || manifest.excludedRows !== 14 ||
      manifest.categories?.familyClarification !== 6 || manifest.categories?.identityEvidenceRequired !== 6 || manifest.categories?.outOfScopeOtr !== 2 || !Array.isArray(manifest.rows) || manifest.rows.length !== 14) {
    throw new Error('The exclusion manifest does not bind the approved package and its complete 14-row breakdown.');
  }
  const resolutionBytes = fs.readFileSync(path.join(root, RESOLUTION_NAME));
  const resolutionSha256 = crypto.createHash('sha256').update(resolutionBytes).digest('hex').toUpperCase();
  if (resolutionSha256 !== APPROVED_RESOLUTION_SHA256 || manifest.sourceResolutionSha256 !== resolutionSha256) {
    throw new Error('The family/reference resolution artifact differs from the manifest-pinned source.');
  }
  const resolution = JSON.parse(resolutionBytes.toString('utf8'));
  const ref = (row) => `${String(row.sourceSheet || '')}!${String(row.sourceRow ?? '')}`;
  const excludedRefs = new Set(manifest.rows.map((row) => row.sourceRowRef));
  if (excludedRefs.size !== 14 || rows.some((row) => excludedRefs.has(ref(row)))) {
    throw new Error('One or more manifest-excluded source rows are present in the approved import package.');
  }
  const resolutionByRef = new Map((resolution.rows || []).map((row) => [row.sourceRowRef, row]));
  const mismatches = rows.filter((row) => {
    const match = resolutionByRef.get(ref(row));
    if (!match || match.targetFamilyCode !== row.familyCode || !match.source) return true;
    const sourceKeys = new Set(Object.keys(match.source));
    const resolvedMismatch = Object.keys(match.source).some((key) => key !== 'familyCode' && JSON.stringify(match.source[key]) !== JSON.stringify(row[key]));
    const unexplainedPackageValue = Object.keys(row).some((key) => !sourceKeys.has(key) && key !== 'familyCode' && row[key] != null && row[key] !== '');
    return resolvedMismatch || unexplainedPackageValue;
  });
  if (mismatches.length) throw new Error('Approved package rows do not exactly match the row-scoped resolution manifest.');
  const familyReferenceBytes = fs.readFileSync(path.join(root, FAMILY_REFERENCE_NAME));
  const familyReferenceSha256 = crypto.createHash('sha256').update(familyReferenceBytes).digest('hex').toUpperCase();
  if (familyReferenceSha256 !== FAMILY_REFERENCE_SHA256) throw new Error('Family code/name reference SHA-256 differs from the reviewed source.');
  const familyReference = JSON.parse(familyReferenceBytes.toString('utf8'));
  if (familyReference.provenance?.officialWorkbookSha256 !== OFFICIAL_WORKBOOK_SHA256 || !Array.isArray(familyReference.records?.families)) {
    throw new Error('Family code/name mappings are not bound to the exact official workbook.');
  }
  verifyOfficialWorkbookNames(rows);
  return { bytes, rows, sha256, manifest, manifestSha256, resolution, resolutionSha256, familyReference, familyReferenceSha256, officialWorkbookSha256: OFFICIAL_WORKBOOK_SHA256 };
}

function verifyOfficialWorkbookNames(rows, workbookPath = OFFICIAL_WORKBOOK_PATH) {
  const bytes = fs.readFileSync(workbookPath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
  if (sha256 !== OFFICIAL_WORKBOOK_SHA256) throw new Error('Official workbook SHA-256 differs from the source pinned by the resolution.');
  const workbook = XLSX.read(bytes, { type: 'buffer', cellText: true, cellDates: false });
  const sheetCache = new Map();
  for (const row of rows) {
    const sheetName = String(row.sourceSheet || '');
    if (!workbook.Sheets[sheetName]) throw new Error('An approved package row references a sheet outside the pinned official workbook.');
    if (!sheetCache.has(sheetName)) sheetCache.set(sheetName, XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, raw: false, defval: null }));
    const sourceCells = sheetCache.get(sheetName)[Number(row.sourceRow) - 1];
    if (!sourceCells || sourceCells[0] !== row.articleCode || sourceCells[1] !== row.name) {
      throw new Error('An approved row article/name differs from the exact source worksheet and row; no code-derived name is allowed.');
    }
  }
  return { sha256, rowsVerified: rows.length };
}

function initializationReportFile(rawEnv = process.env) {
  const localAppData = rawEnv.LOCALAPPDATA;
  if (!localAppData || !path.isAbsolute(localAppData)) throw new Error('LOCALAPPDATA is required for the protected QA industrial report.');
  const directory = path.resolve(localAppData, 'TraceFlow', 'qa-industrial');
  const repoRoot = path.resolve(__dirname, '../../../..');
  const relative = path.relative(repoRoot, directory);
  if (!relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Initialization report directory must be outside the repository.');
  if (!fs.existsSync(directory)) throw new Error('Protected QA industrial directory is missing; report destination was not created.');
  return { directory, file: path.join(directory, INITIALIZATION_REPORT_NAME) };
}

function adminCredentialDestination(rawEnv = process.env) {
  const localAppData = rawEnv.LOCALAPPDATA;
  if (!localAppData || !path.isAbsolute(localAppData)) throw new Error('LOCALAPPDATA is required for protected TEST_ONLY admin credentials.');
  const directory = path.resolve(localAppData, 'TraceFlow', 'qa-industrial');
  const repoRoot = path.resolve(__dirname, '../../../..');
  const relative = path.relative(repoRoot, directory);
  if (!relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('TEST_ONLY credential destination must remain outside the repository.');
  if (!fs.existsSync(directory)) throw new Error('Protected QA industrial directory is missing; credential destination was not created.');
  return { directory, file: path.join(directory, ADMIN_CREDENTIAL_FILE) };
}

const sha256Json = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function quoteTrustedIdentifier(value) {
  if (!/^[a-z][a-z0-9_]*$/.test(String(value))) throw new Error('Unsafe identifier in the pinned fingerprint contract.');
  return `"${value}"`;
}

async function fingerprintV2Rows(client, baseline) {
  const definitions = new Map(admin.MASTER_DATA_TABLES.map((definition) => [definition.table, definition]));
  const tables = [];
  for (const expected of baseline.tables) {
    const definition = definitions.get(expected.table);
    if (!definition || !Array.isArray(expected.protectedColumns) || expected.protectedColumns.length === 0) throw new Error(`Invalid pinned v2 row-hash contract at ${expected.table}.`);
    const columns = expected.protectedColumns;
    const orderBy = definition.orderBy.split(',').map((column) => column.trim());
    const sql = `SELECT ${columns.map(quoteTrustedIdentifier).join(',')} FROM public.${quoteTrustedIdentifier(expected.table)} ORDER BY ${orderBy.map((column) => `${quoteTrustedIdentifier(column)} ASC`).join(',')}`;
    const result = await client.query(sql);
    const canonicalRows = result.rows.map((row) => {
      const canonical = {};
      for (const column of columns) {
        const value = row[column];
        canonical[column] = value instanceof Date ? value.toISOString() : value;
      }
      return canonical;
    });
    tables.push({
      table: expected.table,
      category: definition.category,
      exists: true,
      rowCount: result.rowCount,
      protectedColumns: [...columns],
      sha256: sha256Json(canonicalRows),
      rowHashes: canonicalRows.map((row) => sha256Json(row)),
    });
  }
  return {
    fingerprintVersion: baseline.fingerprintVersion,
    database: TARGET.database,
    host: TARGET.host,
    port: TARGET.port,
    masterTablesEvaluated: tables.length,
    totalMasterRows: tables.reduce((sum, table) => sum + table.rowCount, 0),
    globalMasterDataSha256: sha256Json(tables.map(({ table, rowCount, sha256 }) => ({ table, rowCount, sha256 }))),
    tables,
  };
}

function verifyRowHashPreservation(before, after, expectedDelta) {
  const afterByName = new Map(after.tables.map((table) => [table.table, table]));
  const tableDeltas = [];
  for (const original of before.tables) {
    const current = afterByName.get(original.table);
    if (!current) throw new Error(`Row-hash verification missing protected table ${original.table}.`);
    const frequencies = (hashes) => hashes.reduce((counts, hash) => counts.set(hash, (counts.get(hash) || 0) + 1), new Map());
    const originalCounts = frequencies(original.rowHashes);
    const afterCounts = frequencies(current.rowHashes);
    for (const [hash, count] of originalCounts) if ((afterCounts.get(hash) || 0) < count) throw new Error(`Original Master Data row multiset changed at ${original.table}.`);
    const inserted = current.rowHashes.length - original.rowHashes.length;
    if (inserted !== (expectedDelta[original.table] || 0)) throw new Error(`Unexpected inserted-row count at ${original.table}.`);
    if (inserted === 0 && current.sha256 !== original.sha256) throw new Error(`Zero-delta table hash changed at ${original.table}.`);
    tableDeltas.push({ table: original.table, beforeRows: original.rowCount, afterRows: current.rowCount,
      insertedRows: inserted, beforeSha256: original.sha256, afterSha256: current.sha256 });
  }
  return tableDeltas;
}

function sealInitializationReport(report) {
  const payload = { ...report };
  delete payload.artifactSeal;
  return { ...payload, artifactSeal: { algorithm: 'sha256', payloadSha256: sha256Json(payload) } };
}

function summarizeWarningRecords(records) {
  const byCode = Object.create(null);
  for (const record of records || []) {
    const code = String(record?.code || record?.status || record?.type || 'UNCLASSIFIED');
    byCode[code] = (byCode[code] || 0) + 1;
  }
  return { count: (records || []).length, byCode };
}

function writeInitializationReport(report, destinations) {
  fs.writeFileSync(destinations.file, `${JSON.stringify(sealInitializationReport(report), null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return destinations.file;
}

function pendingPackageExceptions(rows) {
  // Pending identity/family exceptions remain outside the approved package.
  // Structural validation still rejects any row carrying an explicit exception marker.
  return rows.filter((row) => row?.authorization === 'PENDING' || row?.testOnlyException === true || row?.identityException === true);
}

function loadVerifiedFormulaCatalog() {
  const file = path.resolve(__dirname, '../../database/seed-data/extrusion-formula-catalog.json');
  const bytes = fs.readFileSync(file);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
  if (sha256 !== FORMULA_CATALOG_SHA256) throw new Error('Versioned formula catalog hash differs from the reviewed source.');
  return JSON.parse(bytes.toString('utf8'));
}

function findRun16FormulaCatalog(catalog = formulaCatalog) {
  const formulas = Array.isArray(catalog?.formulas) ? catalog.formulas : [];
  return formulas.filter((formula) => formula.is_active === true && Array.isArray(formula.allowed_extruders) &&
    formula.allowed_extruders.map(Number).includes(1) && Number(formula.batch_size_kg) === 500 &&
    Array.isArray(formula.ingredients) && formula.ingredients.length > 0);
}

function run16FormulaBlocker(catalog = formulaCatalog) {
  const candidates = findRun16FormulaCatalog(catalog);
  return candidates.length ? null : 'Versioned catalog has no active 500 kg formula explicitly compatible with extruder 1; no RUN-16 recipe/yield was invented.';
}

function buildTestOnlyFormulaClone(source, executionKey) {
  const identity = buildRun16FixtureIdentity(executionKey);
  if (!source || source.is_active !== true || Number(source.batch_size_kg) !== 500 ||
      !Array.isArray(source.allowed_extruders) || !source.allowed_extruders.map(Number).includes(1) ||
      !Array.isArray(source.ingredients) || !source.ingredients.length ||
      !source.process_formula || !Array.isArray(source.process_formula.items) || !source.process_formula.items.length) {
    throw new Error('RUN-16 formula source must be a complete versioned 500 kg recipe compatible with extruder 1.');
  }
  const exactFormulaFields = ['name','description','batch_size_kg','expected_yield_pieces','expected_yield_kg',
    'allowed_extruders','restricted_extruders','is_active','cost_index','extruder_assignment_mode'];
  for (const field of exactFormulaFields) if (!Object.hasOwn(source, field) || source[field] == null) throw new Error(`Versioned formula is missing ${field}.`);
  const processFields = ['description','area_code','version','status','is_active'];
  for (const field of processFields) if (!Object.hasOwn(source.process_formula, field) || source.process_formula[field] == null) throw new Error(`Versioned process formula is missing ${field}.`);
  const ingredients = source.ingredients.map((item) => {
    for (const field of ['internal_code','quantity','percentage','unit','is_restricted_on_machine_4','restricted_machine_ids']) {
      if (!Object.hasOwn(item, field) || item[field] == null) throw new Error(`Versioned formula ingredient is missing ${field}.`);
    }
    return structuredClone(item);
  });
  const processItems = source.process_formula.items.map((item) => {
    for (const field of ['internal_code','material_role','calculation_type','quantity','percentage','unit','sort_order','is_required']) {
      if (!Object.hasOwn(item, field) || item[field] === undefined) throw new Error(`Versioned process formula item is missing ${field}.`);
    }
    return structuredClone(item);
  });
  return Object.freeze({
    identity,
    sourceCode: source.code,
    formula: Object.freeze({ ...Object.fromEntries(exactFormulaFields.map((field) => [field, structuredClone(source[field])])), code: identity.formulaCode }),
    processFormula: Object.freeze({ ...structuredClone(source.process_formula), code: identity.formulaCode, name: source.name }),
    ingredients: Object.freeze(ingredients),
    processItems: Object.freeze(processItems),
  });
}

function buildTestOnlyMaterialCode(executionKey, sourceInternalCode) {
  const identity = buildRun16FixtureIdentity(executionKey);
  if (typeof sourceInternalCode !== 'string' || !sourceInternalCode.trim()) throw new TypeError('Source material internal_code is required.');
  return `TF16-${crypto.createHash('sha256').update(`${identity.executionKey}:${sourceInternalCode}`).digest('hex').slice(0, 36).toUpperCase()}-001`;
}

function buildTestOnlyMaterialCatalogCode(executionKey, sourceInternalCode) {
  return `TF16-MC-${crypto.createHash('sha256').update(`${buildRun16FixtureIdentity(executionKey).executionKey}:${sourceInternalCode}`).digest('hex').slice(0, 40).toUpperCase()}`;
}

function validateVersionedFormulaMaterialSources(clone, sourceCatalog) {
  if (!Array.isArray(sourceCatalog?.materials)) throw new Error('Pinned formula catalog is missing its versioned material definitions.');
  const recipeRows = [...clone.ingredients, ...clone.processItems];
  const codes = [...new Set(recipeRows.map((item) => item.internal_code))].sort();
  const rows = codes.map((code) => {
    const matches = sourceCatalog.materials.filter((item) => item.internal_code === code);
    if (matches.length !== 1) throw new Error(`Pinned formula material ${code} is missing or duplicated.`);
    const source = matches[0];
    if (![source.family_code, source.material_code, source.base_unit_code].every((value) => typeof value === 'string' && value.trim()) ||
        !/^\d{1,10}$/.test(String(source.internal_consecutive || ''))) {
      throw new Error(`Pinned formula material ${code} is missing exact family/material-code/base-unit/consecutive references.`);
    }
    for (const recipeRow of recipeRows.filter((item) => item.internal_code === code)) {
      if (![source.base_unit_code, source.stock_unit_code].filter(Boolean).includes(recipeRow.unit)) {
        throw new Error(`Recipe unit ${recipeRow.unit} for ${code} has no exact base/stock unit reference; no conversion is inferred.`);
      }
    }
    return source;
  });
  return rows;
}

function assertCompatibleExistingRole(role) {
  if (role && (Number(role.area_id) !== ROLE_DEFINITION.areaId || role.subarea_id != null ||
      Number(role.level) !== ROLE_DEFINITION.level || !role.is_active || role.deleted_at != null)) {
    throw new Error('ADMIN_ALM already exists with a conflicting area, level or state; no update is allowed.');
  }
}

function assertCanonicalPermission(existing, definition) {
  if (!existing) return;
  for (const field of ['name', 'module', 'description']) {
    if (existing[field] !== definition[field]) throw new Error(`Existing permission ${definition.code} differs from its selected canonical definition at ${field}; refusing to rewrite it.`);
  }
}

function computePackagePlan(rows, snapshot) {
  if (pendingPackageExceptions(rows).length) throw new Error('Approved package unexpectedly contains a pending exception marker.');
  const existingCodes = new Set(snapshot.materialCodes.filter(isActiveReference).map((item) => String(item.code)));
  const namesByArticleCode = new Map();
  for (const row of rows) {
    const names = namesByArticleCode.get(row.articleCode) || new Set();
    names.add(row.name);
    namesByArticleCode.set(row.articleCode, names);
  }
  const ambiguousCodeRows = new Set();
  for (const row of rows) {
    if (!existingCodes.has(String(row.articleCode)) && (namesByArticleCode.get(row.articleCode)?.size || 0) > 1) {
      ambiguousCodeRows.add(`${String(row.sourceSheet || '')}!${String(row.sourceRow ?? '')}`);
    }
  }
  let accepted = rows.filter((row) => !ambiguousCodeRows.has(`${String(row.sourceSheet || '')}!${String(row.sourceRow ?? '')}`));
  const omitted = Array(ambiguousCodeRows.size).fill('MATERIAL_CODE_NAME_AMBIGUOUS');
  let plan;
  for (let pass = 0; pass <= rows.length; pass += 1) {
    plan = buildCatalogImportPlan(accepted, snapshot);
    if (!plan.conflicts.length) break;
    const refs = new Set(plan.conflicts.map((item) => `${String(item.sheet || '')}!${String(item.row ?? '')}`));
    if ([...refs].some((ref) => ref === '!')) throw new Error('Catalog importer returned a conflict without an exact source-row reference.');
    const next = accepted.filter((row) => !refs.has(`${String(row.sourceSheet || '')}!${String(row.sourceRow ?? '')}`));
    if (next.length === accepted.length) throw new Error('Catalog conflict could not be isolated to exact package rows; refusing the full batch.');
    omitted.push(...plan.conflicts.map((item) => item.code));
    accepted = next;
  }
  if (plan.conflicts.length) throw new Error('Catalog row conflict isolation exceeded the source package size.');
  return { ...summarizeCatalogPlan(plan), acceptedRows: accepted, omittedConflictCount: omitted.length, omittedConflictCodes: omitted };
}

function buildPlanSealPayload({ packageSha256, manifestSha256, resolutionSha256, familyReferenceSha256, officialWorkbookSha256, formulaCatalogSha256, packageRowCount, catalogPlan, referencePlan }) {
  if (![packageSha256, manifestSha256, resolutionSha256, familyReferenceSha256, officialWorkbookSha256, formulaCatalogSha256].every((value) => /^[A-F0-9]{64}$/i.test(String(value || ''))) || packageRowCount !== 1077 || !catalogPlan) {
    throw new TypeError('The deterministic plan seal requires the owner-approved package proof and resolved insert plan.');
  }
  const payload = {
    target: TARGET.database,
    packageSha256: String(packageSha256).toUpperCase(),
    manifestSha256: String(manifestSha256).toUpperCase(),
    resolutionSha256: String(resolutionSha256).toUpperCase(),
    familyReferenceSha256: String(familyReferenceSha256).toUpperCase(),
    officialWorkbookSha256: String(officialWorkbookSha256).toUpperCase(),
    formulaCatalogSha256: String(formulaCatalogSha256).toUpperCase(),
    packageRowCount,
    insertMaterials: catalogPlan.creates.length,
    skipUpdates: catalogPlan.skippedUpdates,
    unchanged: catalogPlan.unchanged,
    warnings: catalogPlan.warnings.length,
    omittedConflictCount: catalogPlan.omittedConflictCount || 0,
    familyOmittedCount: referencePlan?.familyOmitted?.length || 0,
    referenceWarnings: referencePlan?.mappingWarnings?.length || 0,
    familyInsertCodes: referencePlan?.familyInsertCodes || [],
    executionKey: referencePlan?.executionKey || null,
    formulaSourceCode: referencePlan?.formulaSourceCode || null,
    formulaCloneSha256: referencePlan?.formulaCloneSha256 || null,
    expectedDelta: referencePlan?.expectedDelta || null,
    testOnlyMaterialMapping: referencePlan?.testOnlyMaterialMapping || [],
    testOnlyMaterialReferences: referencePlan?.testOnlyMaterialReferences || [],
    testOnlyLocation: referencePlan?.testOnlyLocation || null,
    rolePermissionState: referencePlan?.rolePermissionState || null,
    adminActor: referencePlan?.adminActor || null,
    role: ROLE_DEFINITION,
    permissionCodes: PERMISSIONS.map(({ code }) => code),
  };
  return payload;
}

function buildPlanSeal(input) {
  return crypto.createHash('sha256').update(JSON.stringify(buildPlanSealPayload(input))).digest('hex').toUpperCase();
}

const OPTIONAL_REFERENCE_FIELDS = Object.freeze({
  typeCode: 'types', brandCode: 'brands', baseUnitCode: 'units', stockUnitCode: 'units', sourceLocation: 'locations',
});
function isActiveReference(row) { return Boolean(row) && row.is_active !== false && !row.deleted_at; }

function mapRowsToVerifiedReferences(rows, resolution, snapshot, familyReference) {
  const resolutionByRef = new Map((resolution?.rows || []).map((row) => [row.sourceRowRef, row]));
  const familyMappingRows = Array.isArray(familyReference?.records?.families) ? familyReference.records.families : [];
  const familyOmitted = [];
  const mappingWarnings = [];
  const mappedRows = [];
  for (const source of rows) {
    const rowRef = `${String(source.sourceSheet || '')}!${String(source.sourceRow ?? '')}`;
    const resolved = resolutionByRef.get(rowRef);
    if (!resolved || resolved.targetFamilyCode !== source.familyCode) throw new Error(`Row-scoped family resolution is missing or differs for ${rowRef}.`);
    const approvedMappings = familyMappingRows.filter((family) => family.code === resolved.targetFamilyCode &&
      typeof family.name === 'string' && family.name.trim() && family.is_active === true);
    const families = approvedMappings.length === 1
      ? snapshot.families.filter((family) => family.code === approvedMappings[0].code && family.name === approvedMappings[0].name && isActiveReference(family))
      : [];
    if (approvedMappings.length !== 1 || families.length !== 1) {
      familyOmitted.push({ rowRef, code: approvedMappings.length > 1 || families.length > 1 ? 'FAMILY_MAPPING_AMBIGUOUS' : 'FAMILY_MAPPING_MISSING' });
      continue;
    }
    const row = { ...source };
    for (const [field, collection] of Object.entries(OPTIONAL_REFERENCE_FIELDS)) {
      const value = row[field];
      if (typeof value !== 'string' || !value.trim()) continue;
      const mapping = resolved.references?.[field];
      if (!mapping || mapping.status !== 'ACTIVE_REFERENCE_EXACT' || mapping.sourceValue !== value) {
        delete row[field];
        mappingWarnings.push({ rowRef, field, status: mapping?.status || 'MISSING_ROW_MAPPING' });
        continue;
      }
      const candidates = snapshot[collection].filter((item) => isActiveReference(item) &&
        item.code === mapping.historicalReferenceCode && item.name === mapping.historicalReferenceName);
      if (candidates.length !== 1) {
        delete row[field];
        mappingWarnings.push({ rowRef, field, status: candidates.length ? 'TARGET_REFERENCE_AMBIGUOUS' : 'TARGET_REFERENCE_NOT_FOUND' });
      }
    }
    mappedRows.push(row);
  }
  return { rows: mappedRows, familyOmitted, mappingWarnings };
}

async function insertApprovedFamilyReferences(client, rows, familyReference, snapshot, expectedDelta) {
  const references = Array.isArray(familyReference?.records?.families) ? familyReference.records.families : [];
  const requiredCodes = [...new Set(rows.map((row) => String(row.familyCode || '')))].sort();
  const insertCodes = [];
  for (const code of requiredCodes) {
    const mappings = references.filter((family) => family.code === code && family.is_active === true && typeof family.name === 'string' && family.name.trim());
    if (mappings.length !== 1) throw new Error(`Family ${code} has no unique approved active code/name mapping.`);
    const approved = mappings[0];
    const existing = await client.query('SELECT id,code,name,is_active,deleted_at FROM public.material_families WHERE code=$1 ORDER BY id FOR UPDATE', [code]);
    if (existing.rowCount > 1) throw new Error(`Family ${code} is duplicated; refusing to select or modify it.`);
    if (existing.rowCount === 1) {
      const row = existing.rows[0];
      if (row.name !== approved.name || row.is_active !== true || row.deleted_at != null) throw new Error(`Existing family ${code} differs from its approved exact active mapping.`);
      snapshot.families.push(row);
      continue;
    }
    const inserted = await client.query(`INSERT INTO public.material_families(code,name,is_active,version,created_at,updated_at)
      VALUES($1,$2,TRUE,1,NOW(),NOW()) RETURNING id,code,name,is_active,deleted_at`, [code, approved.name]);
    snapshot.families.push(inserted.rows[0]);
    insertCodes.push(code);
  }
  if (insertCodes.length) expectedDelta.material_families = (expectedDelta.material_families || 0) + insertCodes.length;
  return insertCodes;
}

async function insertTestOnlyUnits(client, clone, sourceCatalog, snapshot, expectedDelta) {
  const sourceByCode = new Map((sourceCatalog.materials || []).map((material) => [material.internal_code, material]));
  const sourceCodes = [...new Set([...clone.ingredients, ...clone.processItems].map((item) => item.internal_code))];
  const formulaCatalogRows = sourceCodes.map((code) => sourceByCode.get(code)).filter(Boolean);
  if (formulaCatalogRows.length !== sourceCodes.length) throw new Error('Pinned formula source is missing a material unit definition.');
  // Unit names are absent from the approved formula source; never fabricate an
  // official label or conversion. The TEST_ONLY name is explicit and code exact.
  const requested = [...new Set(formulaCatalogRows.flatMap((item) => [item.base_unit_code, item.stock_unit_code]).filter(Boolean))].sort();
  const insertedCodes = [];
  for (const code of requested) {
    const current = await client.query('SELECT id,code,name,is_active FROM public.material_units WHERE code=$1 ORDER BY id FOR UPDATE', [code]);
    if (current.rowCount > 1) throw new Error(`Unit ${code} is duplicated in the QA target.`);
    if (current.rowCount === 1) {
      if (current.rows[0].is_active !== true) throw new Error(`Unit ${code} exists but is inactive; no update is allowed.`);
      snapshot.units.push(current.rows[0]);
      continue;
    }
    const result = await client.query(`INSERT INTO public.material_units(code,name,is_active,created_at,updated_at)
      VALUES($1,$2,TRUE,NOW(),NOW()) RETURNING id,code,name,is_active`, [code,`TEST_ONLY ${code}`]);
    snapshot.units.push(result.rows[0]);
    insertedCodes.push(code);
  }
  if (insertedCodes.length) expectedDelta.material_units = (expectedDelta.material_units || 0) + insertedCodes.length;
  return insertedCodes;
}

async function insertTestOnlyReceivingLocation(client, snapshot, expectedDelta) {
  const area = await client.query('SELECT id FROM public.areas WHERE code=$1 AND is_active=TRUE ORDER BY id FOR UPDATE', [ADMIN_ACTOR.area]);
  if (area.rowCount !== 1) throw new Error('An exact active ALMACEN area is required for the TEST_ONLY receiving location.');
  const existing = await client.query('SELECT id,code,name,area_id,is_active,deleted_at FROM public.material_locations WHERE code=$1 ORDER BY id FOR UPDATE', [TEST_ONLY_LOCATION.code]);
  if (existing.rowCount) throw new Error('TEST_ONLY receiving location identity already exists; no location row will be reused or updated.');
  const inserted = await client.query(`INSERT INTO public.material_locations(
    uuid,code,name,description,area_id,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,TRUE,NOW(),NOW()) RETURNING id,code,name,area_id,is_active,deleted_at`, [
    crypto.randomUUID(),TEST_ONLY_LOCATION.code,TEST_ONLY_LOCATION.name,
    'TEST_ONLY location for isolated QA receiving; no production use.',Number(area.rows[0].id),
  ]);
  snapshot.locations.push(inserted.rows[0]);
  expectedDelta.material_locations = (expectedDelta.material_locations || 0) + 1;
  return { id: Number(inserted.rows[0].id), code: TEST_ONLY_LOCATION.code, name: TEST_ONLY_LOCATION.name,
    areaCode: ADMIN_ACTOR.area, testOnly: true };
}

function summarizeCatalogPlan(plan) {
  if (plan.conflicts.length) throw new Error(`Approved catalog cannot be resolved against existing QA references (${plan.conflicts.length} conflicts); no rows inserted.`);
  // Deliberately ignore update and unchanged decisions. Existing identities are
  // never modified by this bootstrap; only new DRAFT/inactive rows are inserted.
  return {
    creates: plan.items.filter((item) => item.action === 'create'),
    skippedUpdates: plan.items.filter((item) => item.action === 'update').length,
    unchanged: plan.items.filter((item) => item.action === 'unchanged').length,
    warnings: plan.warnings,
  };
}

async function readCatalogSnapshot(client) {
  const [families, materialCodes, brands, types, units, locations, materialRows] = await Promise.all([
    client.query('SELECT id,code,name,is_active,deleted_at FROM public.material_families'),
    client.query('SELECT id,code,name,is_active,deleted_at FROM public.material_codes'),
    client.query('SELECT id,code,name,is_active,deleted_at FROM public.material_brands'),
    client.query('SELECT id,code,name,is_active,deleted_at FROM public.material_types'),
    client.query('SELECT id,code,name,is_active FROM public.material_units'),
    client.query('SELECT id,code,name,is_active,deleted_at FROM public.material_locations'),
    client.query(`SELECT m.*,f.code AS family_code,mc.code AS article_code FROM public.materials m
      LEFT JOIN public.material_families f ON f.id=m.family_id
      LEFT JOIN public.material_codes mc ON mc.id=m.material_code_id`),
  ]);
  return {
    families: families.rows,
    materialCodes: materialCodes.rows,
    brands: brands.rows,
    types: types.rows,
    units: units.rows,
    locations: locations.rows,
    materials: materialRows.rows.map((row) => ({ ...row, familyCode: row.family_code, articleCode: row.article_code, materialCodeId: row.material_code_id })),
  };
}

async function insertCatalogCreates(client, rows, snapshot, expectedDelta, precomputedPlan = computePackagePlan(rows, snapshot)) {
  const plan = precomputedPlan;
  const codeIds = new Map();
  const namesByCode = new Map();
  for (const row of rows) {
    const names = namesByCode.get(row.articleCode) || new Set();
    names.add(row.name);
    namesByCode.set(row.articleCode, names);
  }
  const itemBySource = new Map(rows.map((row, index) => [`${row.sourceSheet || ''}:${row.sourceRow ?? index + 1}:${row.articleCode || ''}`, row]));
  let materialsInserted = 0;
  let codesInserted = 0;
  for (const item of plan.creates) {
    let materialCodeId = item.codeId || codeIds.get(item.articleCode);
    if (!materialCodeId) {
      const original = itemBySource.get(`${item.sheet || ''}:${item.row ?? ''}:${item.articleCode || ''}`);
      const codeName = namesByCode.get(item.articleCode)?.size === 1 ? original?.name : null;
      if (!codeName) throw new Error(`Material code ${item.articleCode} lacks one approved exact name; refusing to substitute the code as its name.`);
      const result = await client.query(`INSERT INTO public.material_codes(code,name,is_active,created_at,updated_at)
        VALUES($1,$2,TRUE,NOW(),NOW()) RETURNING id`, [item.articleCode, codeName]);
      materialCodeId = result.rows[0].id;
      codeIds.set(item.articleCode, materialCodeId);
      snapshot.materialCodes.push({ id: materialCodeId, code: item.articleCode, name: codeName, is_active: true, deleted_at: null });
      codesInserted += 1;
    }
    const material = item.material;
    await client.query(`INSERT INTO public.materials(
      family_id,material_code_id,internal_consecutive,internal_code,name,description,brand_id,type_id,
      base_unit_id,stock_unit_id,default_location_id,status,is_active,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'DRAFT',FALSE,NOW(),NOW())`, [
      material.family_id, materialCodeId, material.internal_consecutive, material.internal_code, material.name,
      material.description ?? null, material.brand_id ?? null, material.type_id ?? null,
      material.base_unit_id ?? null, material.stock_unit_id ?? null, material.default_location_id ?? null,
    ]);
    materialsInserted += 1;
  }
  expectedDelta.materials = (expectedDelta.materials || 0) + materialsInserted;
  expectedDelta.material_codes = (expectedDelta.material_codes || 0) + codesInserted;
  return { materialsInserted, codesInserted, skippedUpdates: plan.skippedUpdates, unchanged: plan.unchanged, warnings: plan.warnings };
}

async function insertCanonicalAdminRoleAndPermissions(client, expectedDelta) {
  const area = await client.query('SELECT id,code,is_active FROM public.areas WHERE id=$1', [ROLE_DEFINITION.areaId]);
  if (area.rowCount !== 1 || area.rows[0].code !== 'ALMACEN' || !area.rows[0].is_active) throw new Error('Canonical active area id=1/ALMACEN is missing; refusing to create ADMIN_ALM.');
  const roles = await client.query('SELECT id,area_id,subarea_id,level,is_active,deleted_at FROM public.roles WHERE code=$1 ORDER BY id FOR UPDATE', [ROLE_DEFINITION.code]);
  if (roles.rowCount > 1) throw new Error('ADMIN_ALM code is duplicated; refusing to pick an identity.');
  assertCompatibleExistingRole(roles.rows[0]);
  let roleId = roles.rows[0]?.id;
  if (!roleId) {
    const inserted = await client.query(`INSERT INTO public.roles(name,code,description,is_system,is_active,area_id,subarea_id,level,created_at,updated_at)
      VALUES($1,$2,$3,TRUE,TRUE,$4,NULL,$5,NOW(),NOW()) RETURNING id`, [ROLE_DEFINITION.name, ROLE_DEFINITION.code, ROLE_DEFINITION.description, ROLE_DEFINITION.areaId, ROLE_DEFINITION.level]);
    roleId = inserted.rows[0].id;
    expectedDelta.roles = (expectedDelta.roles || 0) + 1;
  }
  const links = [];
  for (const permission of PERMISSIONS) {
    const found = await client.query('SELECT id,name,module,description FROM public.permissions WHERE code=$1 ORDER BY id FOR UPDATE', [permission.code]);
    if (found.rowCount > 1) throw new Error(`Permission ${permission.code} is duplicated.`);
    assertCanonicalPermission(found.rows[0], permission);
    let permissionId = found.rows[0]?.id;
    if (!permissionId) {
      const inserted = await client.query(`INSERT INTO public.permissions(code,name,module,description,created_at,updated_at)
        VALUES($1,$2,$3,$4,NOW(),NOW()) RETURNING id`, [permission.code, permission.name, permission.module, permission.description]);
      permissionId = inserted.rows[0].id;
      expectedDelta.permissions = (expectedDelta.permissions || 0) + 1;
    }
    const link = await client.query('SELECT 1 FROM public.role_permissions WHERE role_id=$1 AND permission_id=$2', [roleId, permissionId]);
    if (!link.rowCount) {
      await client.query('INSERT INTO public.role_permissions(role_id,permission_id,created_at,updated_at) VALUES($1,$2,NOW(),NOW())', [roleId, permissionId]);
      expectedDelta.role_permissions = (expectedDelta.role_permissions || 0) + 1;
      links.push(permission.code);
    }
  }
  return { roleId, insertedPermissionLinks: links };
}

async function previewCanonicalRolePermissionDelta(client) {
  const area = await client.query('SELECT id,code,is_active FROM public.areas WHERE id=$1', [ROLE_DEFINITION.areaId]);
  if (area.rowCount !== 1 || area.rows[0].code !== 'ALMACEN' || !area.rows[0].is_active) throw new Error('Canonical active area id=1/ALMACEN is missing; refusing to plan ADMIN_ALM.');
  const roles = await client.query('SELECT id,area_id,subarea_id,level,is_active,deleted_at FROM public.roles WHERE code=$1 ORDER BY id FOR UPDATE', [ROLE_DEFINITION.code]);
  if (roles.rowCount > 1) throw new Error('ADMIN_ALM code is duplicated; refusing to pick an identity.');
  assertCompatibleExistingRole(roles.rows[0]);
  const roleId = roles.rows[0]?.id ?? null;
  if (roleId) {
    const linked = await client.query(`SELECT p.code FROM public.role_permissions rp
      JOIN public.permissions p ON p.id=rp.permission_id WHERE rp.role_id=$1 ORDER BY p.code`, [roleId]);
    const approved = new Set(PERMISSIONS.map(({ code }) => code));
    const extra = linked.rows.map((row) => row.code).filter((code) => !approved.has(code));
    if (extra.length) throw new Error(`ADMIN_ALM carries permissions outside the explicit QA allowlist: ${[...new Set(extra)].join(', ')}.`);
  }
  const permissions = [];
  let permissionInserts = 0;
  let linkInserts = 0;
  for (const definition of PERMISSIONS) {
    const found = await client.query('SELECT id,name,module,description FROM public.permissions WHERE code=$1 ORDER BY id FOR UPDATE', [definition.code]);
    if (found.rowCount > 1) throw new Error(`Permission ${definition.code} is duplicated.`);
    assertCanonicalPermission(found.rows[0], definition);
    if (!found.rowCount) permissionInserts += 1;
    let linked = false;
    if (roleId && found.rowCount) {
      const link = await client.query('SELECT 1 FROM public.role_permissions WHERE role_id=$1 AND permission_id=$2', [roleId,found.rows[0].id]);
      linked = link.rowCount > 0;
      if (!linked) linkInserts += 1;
    } else if (!roleId || !found.rowCount) {
      // A new role or permission necessarily requires the canonical link.
      linkInserts += 1;
    }
    permissions.push({ code: definition.code, id: found.rows[0]?.id ?? null, linked });
  }
  return { roleId, roleInsert: roleId == null, permissionInserts, linkInserts, permissions,
    expectedDelta: { roles: roleId == null ? 1 : 0, permissions: permissionInserts, role_permissions: linkInserts } };
}

async function verifyActorsAndReportFixtureBlockers(client) {
  const usernames = ACTORS.map((actor) => actor.username);
  const result = await client.query(`SELECT u.id AS user_id,u.username,u.is_active,r.code AS role_code,a.id AS area_id,a.code AS area_code,a.description AS area_description
    FROM public.users u JOIN public.roles r ON r.id=u.role_id LEFT JOIN public.areas a ON a.id=r.area_id
    WHERE u.username=ANY($1::text[]) ORDER BY u.username`, [usernames]);
  const byUsername = new Map(result.rows.map((row) => [row.username, row]));
  const actors = ACTORS.map((actor) => {
    const row = byUsername.get(actor.username);
    return row ? { actor, userId: Number(row.user_id), areaId: Number(row.area_id), row } : { actor, userId: null, areaId: null, row: null };
  });
  const missing = actors.filter(({ actor, row }) => {
    return !row || !row.is_active || row.role_code !== actor.role || row.area_code !== actor.area || !String(row.area_description || '').startsWith('TEST_ONLY:');
  }).map((actor) => actor.username);
  const credentialRoot = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial') : null;
  const credentialFiles = ['industrial-accounts.env', 'industrial-handoff.env'].map((name) => credentialRoot && path.join(credentialRoot, name));
  const missingCredentialFiles = credentialFiles.filter((file) => !file || !fs.existsSync(file));
  return { missingActors: missing, missingProtectedCredentialFiles: missingCredentialFiles.map((file) => file ? path.basename(file) : 'LOCALAPPDATA'), fixtureReady: !missing.length && !missingCredentialFiles.length, actors };
}

async function preflightTestOnlyAdminActor(client, credentialDestination) {
  const found = await client.query('SELECT id FROM public.users WHERE username=$1 OR email=$2 ORDER BY id FOR UPDATE', [
    ADMIN_ACTOR.username, `${ADMIN_ACTOR.username}@traceflow.invalid`,
  ]);
  if (found.rowCount) throw new Error('TEST_ONLY warehouse admin identity already exists; no password reset or row reuse is permitted.');
  if (fs.existsSync(credentialDestination.file)) throw new Error('TEST_ONLY warehouse admin credential file already exists; refusing overwrite.');
  return { username: ADMIN_ACTOR.username, role: ADMIN_ACTOR.role, area: ADMIN_ACTOR.area, credentialFile: credentialDestination.file };
}

async function insertTestOnlyAdminActor(client, roleId, credentialDestination) {
  const password = crypto.randomBytes(32).toString('base64url');
  const passwordHash = await bcrypt.hash(password, 12);
  const inserted = await client.query(`INSERT INTO public.users(
    first_name,last_name,email,username,password_hash,role_id,is_active,must_change_password,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,TRUE,FALSE,NOW(),NOW()) RETURNING id`, [
    'QA TEST_ONLY','Warehouse Admin',`${ADMIN_ACTOR.username}@traceflow.invalid`,ADMIN_ACTOR.username,passwordHash,roleId,
  ]);
  const body = Buffer.from([`QA_USERNAME=${ADMIN_ACTOR.username}`,`QA_PASSWORD=${password}`,
    `QA_ROLE=${ADMIN_ACTOR.role}`,`QA_AREA=${ADMIN_ACTOR.area}`,''].join('\n'),'utf8');
  let credentialFd;
  let credentialFileCreated = false;
  try {
    credentialFd = fs.openSync(credentialDestination.file, 'wx', 0o600);
    credentialFileCreated = true;
    fs.writeFileSync(credentialFd, body);
    fs.fsyncSync(credentialFd);
    fs.closeSync(credentialFd);
    credentialFd = undefined;
  } catch (error) {
    if (credentialFd !== undefined) fs.closeSync(credentialFd);
    if (credentialFileCreated && fs.existsSync(credentialDestination.file)) fs.unlinkSync(credentialDestination.file);
    throw error;
  }
  return { userId: Number(inserted.rows[0].id), username: ADMIN_ACTOR.username, role: ADMIN_ACTOR.role,
    area: ADMIN_ACTOR.area, credentialFile: credentialDestination.file,
    credentialSha256: crypto.createHash('sha256').update(body).digest('hex').toUpperCase(), credentialCreated: true };
}

async function verifyTestOnlyAdminActor(client, credential) {
  const result = await client.query(`SELECT u.id,u.username,u.email,u.is_active,u.must_change_password,r.code AS role_code,a.code AS area_code
    FROM public.users u JOIN public.roles r ON r.id=u.role_id JOIN public.areas a ON a.id=r.area_id
    WHERE u.id=$1 AND u.username=$2`, [credential.userId,ADMIN_ACTOR.username]);
  if (result.rowCount !== 1 || result.rows[0].is_active !== true || result.rows[0].must_change_password !== false ||
      result.rows[0].role_code !== ADMIN_ACTOR.role || result.rows[0].area_code !== ADMIN_ACTOR.area) {
    throw new Error('Post-commit TEST_ONLY admin identity, active state, role or area verification failed.');
  }
  const credentialBytes = fs.readFileSync(credential.credentialFile);
  const credentialSha256 = crypto.createHash('sha256').update(credentialBytes).digest('hex').toUpperCase();
  if (credentialSha256 !== credential.credentialSha256) throw new Error('Protected TEST_ONLY admin credential file digest changed after write.');
  return { userId: credential.userId, username: credential.username, role: credential.role, area: credential.area,
    credentialFile: credential.credentialFile, credentialSha256, verifiedAfterCommit: true };
}

function sameNumber(left, right) { return Number(left) === Number(right); }
function parseJsonValue(value) {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return value; } }
  return value;
}

async function insertTestOnlyFormulaMaterials(client, clone, sourceCatalog, snapshot, expectedDelta) {
  const sourceByCode = new Map((sourceCatalog.materials || []).map((material) => [material.internal_code, material]));
  const sourceCodes = [...new Set([...clone.ingredients, ...clone.processItems].map((item) => item.internal_code))].sort();
  const materialIds = new Map();
  const provenance = [];
  const warnings = [];
  for (const sourceCode of sourceCodes) {
    const source = sourceByCode.get(sourceCode);
    if (!source) throw new Error(`Pinned formula catalog lacks material definition for ${sourceCode}.`);
    const fixtureCode = buildTestOnlyMaterialCode(clone.identity.executionKey, sourceCode);
    const collision = await client.query('SELECT id FROM public.materials WHERE internal_code=$1 ORDER BY id FOR UPDATE', [fixtureCode]);
    if (collision.rowCount) throw new Error(`TEST_ONLY material identity collision ${fixtureCode}; no existing row may be reused.`);
    const families = snapshot.families.filter((item) => item.code === source.family_code && item.is_active === true && !item.deleted_at);
    const units = snapshot.units.filter((item) => item.code === source.base_unit_code && item.is_active === true);
    if (families.length !== 1 || units.length !== 1) throw new Error(`TEST_ONLY material ${sourceCode} needs unique exact active family and base-unit references.`);
    const stockUnits = source.stock_unit_code ? snapshot.units.filter((item) => item.code === source.stock_unit_code && item.is_active === true) : [];
    if (source.stock_unit_code && stockUnits.length !== 1) throw new Error(`TEST_ONLY material ${sourceCode} has no unique exact stock-unit reference.`);
    const optionalId = (collection, code) => {
      if (!code) return null;
      const exact = snapshot[collection].filter((item) => item.code === code && item.is_active === true && !item.deleted_at);
      return exact.length === 1 ? Number(exact[0].id) : null;
    };
    const brandId = optionalId('brands', source.brand_code);
    const typeId = optionalId('types', source.type_code);
    const locationId = optionalId('locations', source.location_code);
    for (const [field, code, id] of [['brand',source.brand_code,brandId],['type',source.type_code,typeId],['location',source.location_code,locationId]]) {
      if (code && id == null) warnings.push({ sourceInternalCode: sourceCode, field, code, status: 'OPTIONAL_REFERENCE_NOT_UNIQUE_ACTIVE; relation left null' });
    }
    const fixtureMaterialCode = buildTestOnlyMaterialCatalogCode(clone.identity.executionKey, sourceCode);
    const codeCollision = await client.query('SELECT id FROM public.material_codes WHERE code=$1 ORDER BY id FOR UPDATE', [fixtureMaterialCode]);
    if (codeCollision.rowCount) throw new Error(`TEST_ONLY material-code collision ${fixtureMaterialCode}.`);
    const materialCodeInsert = await client.query(`INSERT INTO public.material_codes(code,name,is_active,version,created_at,updated_at)
      VALUES($1,$2,TRUE,1,NOW(),NOW()) RETURNING id`, [fixtureMaterialCode,source.name]);
    const materialCodeId = Number(materialCodeInsert.rows[0].id);
    snapshot.materialCodes.push({ id: materialCodeId, code: fixtureMaterialCode, name: source.name, is_active: true, deleted_at: null });
    const consecutive = String(source.internal_consecutive);
    const duplicateConsecutive = await client.query('SELECT id FROM public.materials WHERE family_id=$1 AND material_code_id=$2 AND internal_consecutive=$3 AND deleted_at IS NULL', [families[0].id,materialCodeId,consecutive]);
    if (duplicateConsecutive.rowCount) throw new Error(`TEST_ONLY material consecutive collision for ${sourceCode}.`);
    const inserted = await client.query(`INSERT INTO public.materials(
      uuid,family_id,material_code_id,internal_consecutive,internal_code,name,description,brand_id,type_id,
      base_unit_id,stock_unit_id,default_location_id,traceability_level,minimum_stock,maximum_stock,reorder_point,
      status,version,is_active,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,0,0,0,'ACTIVE',1,TRUE,NOW(),NOW()) RETURNING id`, [
      crypto.randomUUID(),families[0].id,materialCodeId,consecutive,fixtureCode,source.name,
      `TEST_ONLY ${clone.identity.fixtureId}; source internal_code=${sourceCode}; ${source.description || ''}`.trim(),
      brandId,typeId,units[0].id,stockUnits[0]?.id ?? null,locationId,source.traceability_level || 'NONE',
    ]);
    const id = Number(inserted.rows[0].id);
    materialIds.set(sourceCode, id);
    provenance.push({ sourceInternalCode: sourceCode, testOnlyInternalCode: fixtureCode, materialId: id,
      familyCode: source.family_code, sourceMaterialCode: source.material_code, testOnlyMaterialCode: fixtureMaterialCode,
      baseUnitCode: source.base_unit_code,
      optionalBrandResolved: brandId != null, optionalTypeResolved: typeId != null, optionalLocationResolved: locationId != null });
  }
  expectedDelta.materials = (expectedDelta.materials || 0) + provenance.length;
  expectedDelta.material_codes = (expectedDelta.material_codes || 0) + provenance.length;
  return { materialIds, provenance, warnings };
}

async function insertRun16FormulaClone(client, clone, expectedDelta, materialIds) {
  const code = clone.identity.formulaCode;
  const [formulaCollision, processCollision] = await Promise.all([
    client.query('SELECT id FROM public.formulas WHERE code=$1 FOR UPDATE', [code]),
    client.query('SELECT id FROM public.process_formulas WHERE code=$1 FOR UPDATE', [code]),
  ]);
  if (formulaCollision.rowCount || processCollision.rowCount) throw new Error(`TEST_ONLY formula identity collision for ${code}; existing rows are never reused or updated.`);
  const materialCodes = [...new Set([...clone.ingredients, ...clone.processItems].map((item) => item.internal_code))];
  const missing = materialCodes.filter((materialCode) => !materialIds.has(materialCode));
  if (missing.length) throw new Error(`Versioned RUN-16 formula materials are missing by exact internal_code: ${missing.join(', ')}.`);
  const areaCode = clone.processFormula.area_code;
  const area = await client.query('SELECT id FROM public.areas WHERE code=$1 AND is_active=TRUE ORDER BY id', [areaCode]);
  if (area.rowCount !== 1) throw new Error(`Versioned process formula area ${areaCode} is missing or ambiguous.`);

  const source = clone.formula;
  const insertedFormula = await client.query(`INSERT INTO public.formulas(
    code,name,description,batch_size_kg,expected_yield_pieces,expected_yield_kg,allowed_extruders,restricted_extruders,
    is_active,cost_index,extruder_assignment_mode,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7::json,$8::json,$9,$10,$11,NOW(),NOW()) RETURNING id`, [
    source.code,source.name,source.description,source.batch_size_kg,source.expected_yield_pieces,source.expected_yield_kg,
    JSON.stringify(source.allowed_extruders),JSON.stringify(source.restricted_extruders),source.is_active,source.cost_index,source.extruder_assignment_mode,
  ]);
  const formulaId = Number(insertedFormula.rows[0].id);
  for (const ingredient of clone.ingredients) {
    await client.query(`INSERT INTO public.formula_ingredients(
      formula_id,material_id,quantity,percentage,unit,is_restricted_on_machine_4,restricted_machine_ids,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7::json,NOW(),NOW())`, [formulaId,materialIds.get(ingredient.internal_code),ingredient.quantity,
      ingredient.percentage,ingredient.unit,ingredient.is_restricted_on_machine_4,JSON.stringify(ingredient.restricted_machine_ids)]);
  }
  const process = clone.processFormula;
  const insertedProcess = await client.query(`INSERT INTO public.process_formulas(
    code,name,description,target_area_id,version,status,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,NOW(),NOW()) RETURNING id`, [
    process.code,process.name,process.description,Number(area.rows[0].id),process.version,process.status,process.is_active,
  ]);
  const processFormulaId = Number(insertedProcess.rows[0].id);
  for (const item of clone.processItems) {
    await client.query(`INSERT INTO public.process_formula_items(
      formula_id,material_id,material_role,calculation_type,quantity,percentage,unit,tolerance_min,tolerance_max,
      sort_order,is_required,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW())`, [processFormulaId,materialIds.get(item.internal_code),
      item.material_role,item.calculation_type,item.quantity,item.percentage,item.unit,item.tolerance_min ?? null,
      item.tolerance_max ?? null,item.sort_order,item.is_required]);
  }
  const allowedExtruders = [...new Set(clone.formula.allowed_extruders.map(Number))];
  for (const extruderId of allowedExtruders) {
    const machine = await client.query('SELECT id,is_active FROM public.extruders WHERE id=$1 FOR UPDATE', [extruderId]);
    if (machine.rowCount !== 1 || machine.rows[0].is_active !== true) throw new Error(`Versioned formula requires active extruder id ${extruderId}.`);
    await client.query(`INSERT INTO public.extrusoras_formulas(extruder_id,formula_id,is_allowed,notes,created_at,updated_at)
      VALUES($1,$2,TRUE,$3,NOW(),NOW())`, [extruderId,formulaId,`TEST_ONLY ${clone.identity.fixtureId}; source=${clone.sourceCode}`]);
  }
  expectedDelta.formulas = (expectedDelta.formulas || 0) + 1;
  expectedDelta.formula_ingredients = (expectedDelta.formula_ingredients || 0) + clone.ingredients.length;
  expectedDelta.extrusoras_formulas = (expectedDelta.extrusoras_formulas || 0) + allowedExtruders.length;
  return { formulaCode: code, sourceFormulaCode: clone.sourceCode, formulaId, processFormulaId,
    ingredientCount: clone.ingredients.length, processItemCount: clone.processItems.length,
    operationalFixtureCounts: { process_formulas: 1, process_formula_items: clone.processItems.length },
    allowedExtruders, testOnly: true };
}

async function preflightRun16(client, { fixture, actors, formulaSource, now, expectedColumns }) {
  const blockers = [];
  if (!actors.fixtureReady) blockers.push('existing_TEST_ONLY_actors_or_protected_credentials_missing');
  if (!formulaSource.source) blockers.push('no_versioned_formula_and_exact_active_material_recipe_compatible_with_extruder_1');
  const settings = await client.query("SELECT key,value FROM public.system_settings WHERE key IN ('extrusion.shift_schedule','extrusion.shift_schedule_pending')");
  const settingMap = new Map(settings.rows.map((row) => [row.key, row.value]));
  if (settingMap.has('extrusion.shift_schedule_pending')) blockers.push('pending_shift_schedule_present');
  let schedule = null;
  if (settingMap.has('extrusion.shift_schedule')) {
    const normalized = normalizeShiftSchedule(parseJsonValue(settingMap.get('extrusion.shift_schedule')));
    if (normalized.error) blockers.push('current_shift_schedule_invalid');
    else schedule = normalized.schedule;
  } else blockers.push('current_shift_schedule_missing');
  const activeMachine = await client.query('SELECT id FROM public.extruders WHERE id=1 AND is_active=true');
  if (activeMachine.rowCount !== 1) blockers.push('active_extruder_1_missing');
  const openSessions = await client.query("SELECT id FROM public.extrusion_shift_sessions WHERE status='ABIERTO'");
  if (openSessions.rowCount) blockers.push('an_open_extrusion_session_already_exists');
  let shift = null;
  if (schedule) shift = getShiftForInstant({ now: new Date(now), schedule });
  if (!shift) blockers.push('database_clock_is_outside_a_scheduled_operating_shift');
  const codes = [fixture.formulaCode, fixture.batchCode, fixture.preparationFolio, ...fixture.containerQrCodes];
  const collisionQueries = await Promise.all([
    client.query('SELECT code FROM public.formulas WHERE code=ANY($1::text[])', [codes]),
    client.query('SELECT folio FROM public.process_preparations WHERE folio=ANY($1::text[])', [codes]),
    client.query('SELECT qr_code FROM public.qr_codes WHERE qr_code=ANY($1::text[])', [codes]),
    client.query('SELECT batch_code FROM public.qr_batches WHERE batch_code=ANY($1::text[])', [codes]),
  ]);
  if (collisionQueries.some((result) => result.rowCount)) blockers.push('a_run_scoped_fixture_identity_already_exists');
  const missingColumns = await Promise.all(Object.entries(expectedColumns).map(async ([table, columns]) => {
    const result = await client.query('SELECT column_name FROM information_schema.columns WHERE table_schema=\'public\' AND table_name=$1 AND column_name=ANY($2::text[])', [table, columns]);
    return result.rowCount === columns.length ? null : table;
  }));
  if (missingColumns.some(Boolean)) blockers.push(`required_fixture_schema_missing:${missingColumns.filter(Boolean).join(',')}`);
  const day = String(now).slice(0, 10);
  return { blockers, ready: blockers.length === 0, shift: shift ? { shift_date: shift.shift_date || day, shift_code: shift.shift_code } : null };
}

async function verifyFingerprintDelta(client, baseline, expectedDelta) {
  const after = await admin.fingerprintHistoricalV2(client, baseline);
  const masterTables = new Set(baseline.tables.map((table) => table.table));
  const expectedTables = new Set(Object.keys(expectedDelta).filter((table) => expectedDelta[table] > 0 && masterTables.has(table)));
  for (const before of baseline.tables) {
    const current = after.tables.find((item) => item.table === before.table);
    if (!current) throw new Error(`Postcondition failed: protected Master Data table ${before.table} disappeared.`);
    const delta = expectedDelta[before.table] || 0;
    if (current.rowCount !== before.rowCount + delta || (!delta && current.sha256 !== before.sha256) || (delta && current.sha256 === before.sha256)) {
      throw new Error(`Postcondition failed: Master Data delta outside exact insert-only plan at ${before.table}.`);
    }
  }
  return after;
}

function assertFingerprintSnapshotsMatch(summary, rowSnapshot) {
  for (const table of summary.tables) {
    const rows = rowSnapshot.tables.find((candidate) => candidate.table === table.table);
    if (!rows || rows.rowCount !== table.rowCount || rows.sha256 !== table.sha256) throw new Error(`V2 summary and canonical row-hash snapshot differ at ${table.table}.`);
  }
}

function buildInitializationReport({ beforeV2, afterV2, beforeRows, afterRows, expectedDelta, packageProof, planSeal, planSealEvidence, catalogResolution,
  insertChangeSet, transitionCandidateFileSha256, transitionCandidatePayloadSha256, target }) {
  const tableDeltas = verifyRowHashPreservation(beforeRows, afterRows, expectedDelta);
  const report = {
    formatVersion: 1,
    generatedAt: new Date().toISOString(),
    target,
    guardTriggersPreserved: 60,
    baselineV2: { ...beforeV2, tables: beforeRows.tables },
    afterV2: { ...afterV2, tables: afterRows.tables },
    preservation: {
      allOriginalRowsPreserved: true,
      verification: 'Per-row canonical SHA-256 multiset containment; exact per-table insert deltas; active 60 DELETE/TRUNCATE guards; SQL path is INSERT-only.',
      tableDeltas,
    },
    expectedDelta,
    package: packageProof,
    planSha256: planSeal,
    planSealEvidence,
    catalogResolution,
    transitionCandidateFileSha256,
    transitionCandidatePayloadSha256,
    insertChangeSet,
    afterV3: null,
    committed: true,
  };
  return report;
}

async function main() {
  const commitRequested = process.argv.includes('--commit');
  if (!commitRequested && !process.argv.includes('--plan')) throw new Error('Usage: node init-industrial-qa.js --plan | --commit');
  if (commitRequested && !/^[a-f0-9]{64}$/i.test(process.env.TRACEFLOW_QA_INIT_EXPECTED_PLAN_SHA256 || '')) {
    throw new Error('Commit requires TRACEFLOW_QA_INIT_EXPECTED_PLAN_SHA256 from a reviewed rollback-only plan.');
  }
  const reportDestinations = commitRequested ? initializationReportFile(process.env) : null;
  const credentialDestination = adminCredentialDestination(process.env);
  if (commitRequested) {
    if (fs.existsSync(reportDestinations.file)) throw new Error('Write-once initialization report already exists; refusing to commit another initialization.');
    if (fs.existsSync(credentialDestination.file)) throw new Error('Write-once TEST_ONLY admin credential file already exists; refusing to create another actor.');
    fs.accessSync(reportDestinations.directory, fs.constants.W_OK);
  }
  const config = admin.connectionConfig(process.env);
  const baseline = admin.loadBaseline();
    const input = readApprovedPackage(packageFile());
  const client = new Client(config);
  let open = false;
  let createdCredentialFile = false;
  let writeTransactionCommitted = false;
  let actorCredential = null;
  let actorVerification = null;
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    open = true;
    await client.query("SET LOCAL statement_timeout='90s'");
    await client.query("SET LOCAL lock_timeout='10s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow:qa-industrial:init-fixtures'))");
    await admin.assertTarget(client);
    await admin.lockFingerprintedTables(client, 'rbac');
    const runtimeSequences = await admin.resolvedSequences(client);
    await admin.assertRuntimeAcl(client, runtimeSequences, { after: false });
    const beforeV2 = await admin.fingerprintHistoricalV2(client, baseline);
    const baselineDiff = admin.compareFingerprint(beforeV2, baseline);
    if (baselineDiff.length) throw new Error(`Pinned Master Data baseline mismatch: ${baselineDiff.join('; ')}.`);
    const beforeV2Rows = await fingerprintV2Rows(client, baseline);
    assertFingerprintSnapshotsMatch(beforeV2, beforeV2Rows);
    const beforeV3 = await admin.fingerprintCandidateV3(client);
    const candidateRef = admin.loadCandidateFingerprintArtifact(baseline);
    admin.assertCandidateFingerprintPinned(beforeV3, candidateRef.report, baseline, candidateRef.baselineFileSha256);
    const adminActorPlan = await preflightTestOnlyAdminActor(client, credentialDestination);

    const executionKey = process.env.TRACEFLOW_QA_EXECUTION_KEY;
    const verifiedFormulaCatalog = loadVerifiedFormulaCatalog();
    const formulaCandidates = findRun16FormulaCatalog(verifiedFormulaCatalog).slice().sort((left, right) => left.code.localeCompare(right.code));
    if (!formulaCandidates.length) throw new Error(run16FormulaBlocker(verifiedFormulaCatalog));
    const formulaClone = buildTestOnlyFormulaClone(formulaCandidates[0], executionKey);
    validateVersionedFormulaMaterialSources(formulaClone, verifiedFormulaCatalog);
    const snapshot = await readCatalogSnapshot(client);
    const observedDelta = Object.create(null);
    const familyInsertCodes = await insertApprovedFamilyReferences(client, input.rows, input.familyReference, snapshot, observedDelta);
    const unitInsertCodes = await insertTestOnlyUnits(client, formulaClone, verifiedFormulaCatalog, snapshot, observedDelta);
    const locationFixture = await insertTestOnlyReceivingLocation(client, snapshot, observedDelta);
    const referencePlan = mapRowsToVerifiedReferences(input.rows, input.resolution, snapshot, input.familyReference);
    const catalogPlan = computePackagePlan(referencePlan.rows, snapshot);
    const rolePermissionState = await previewCanonicalRolePermissionDelta(client);
    const testOnlyMaterialMapping = [...new Set([...formulaClone.ingredients, ...formulaClone.processItems].map((item) => item.internal_code))]
      .sort().map((sourceInternalCode) => ({ sourceInternalCode,
        testOnlyInternalCode: buildTestOnlyMaterialCode(formulaClone.identity.executionKey, sourceInternalCode),
        testOnlyMaterialCode: buildTestOnlyMaterialCatalogCode(formulaClone.identity.executionKey, sourceInternalCode) }));
    const newMaterialCodes = new Set(catalogPlan.creates.filter((item) => !item.codeId &&
      !snapshot.materialCodes.some((code) => isActiveReference(code) && code.code === item.articleCode)).map((item) => item.articleCode));
    const expectedDelta = {
      ...rolePermissionState.expectedDelta,
      material_families: familyInsertCodes.length,
      material_units: unitInsertCodes.length,
      material_locations: 1,
      material_codes: newMaterialCodes.size + testOnlyMaterialMapping.length,
      materials: catalogPlan.creates.length + testOnlyMaterialMapping.length,
      formulas: 1,
      formula_ingredients: formulaClone.ingredients.length,
      extrusoras_formulas: [...new Set(formulaClone.formula.allowed_extruders.map(Number))].length,
    };
    for (const key of Object.keys(expectedDelta)) if (!baseline.tables.some((table) => table.table === key)) throw new Error(`Planned insert table ${key} is outside the pinned v2 Master Data allowlist.`);
    referencePlan.familyInsertCodes = familyInsertCodes;
    referencePlan.executionKey = formulaClone.identity.executionKey;
    referencePlan.formulaSourceCode = formulaClone.sourceCode;
    referencePlan.formulaCloneSha256 = sha256Json(formulaClone);
    referencePlan.expectedDelta = expectedDelta;
    referencePlan.testOnlyMaterialMapping = testOnlyMaterialMapping;
    referencePlan.rolePermissionState = rolePermissionState;
    referencePlan.adminActor = { username: adminActorPlan.username, role: adminActorPlan.role, area: adminActorPlan.area,
      credentialFile: ADMIN_CREDENTIAL_FILE, credentialPlanned: true };
    referencePlan.testOnlyLocation = { code: locationFixture.code, name: locationFixture.name,
      areaCode: locationFixture.areaCode, testOnly: true };
    const planSealInput = {
      packageSha256: input.sha256, manifestSha256: input.manifestSha256,
      resolutionSha256: input.resolutionSha256, familyReferenceSha256: input.familyReferenceSha256,
      officialWorkbookSha256: input.officialWorkbookSha256, formulaCatalogSha256: FORMULA_CATALOG_SHA256, packageRowCount: input.rows.length,
      catalogPlan, referencePlan,
    };
    const planSealEvidence = buildPlanSealPayload(planSealInput);
    const planSeal = buildPlanSeal(planSealInput);
    if (commitRequested && planSeal !== String(process.env.TRACEFLOW_QA_INIT_EXPECTED_PLAN_SHA256).toUpperCase()) {
      throw new Error('Resolved insert plan differs from the reviewed plan seal; transaction rolled back.');
    }
    const role = await insertCanonicalAdminRoleAndPermissions(client, observedDelta);
    if (commitRequested) {
      actorCredential = await insertTestOnlyAdminActor(client, role.roleId, credentialDestination);
      createdCredentialFile = true;
    }
    const catalog = await insertCatalogCreates(client, referencePlan.rows, snapshot, observedDelta, catalogPlan);
    const materialFixtures = await insertTestOnlyFormulaMaterials(client, formulaClone, verifiedFormulaCatalog, snapshot, observedDelta);
    const run16Formula = await insertRun16FormulaClone(client, formulaClone, observedDelta, materialFixtures.materialIds);
    for (const [table, count] of Object.entries(expectedDelta)) if ((observedDelta[table] || 0) !== count) throw new Error(`Resolved insert count differs from the approved plan at ${table}.`);
    for (const table of Object.keys(observedDelta)) if (!Object.hasOwn(expectedDelta, table) && observedDelta[table] !== 0) throw new Error(`Unexpected insert outside approved table allowlist: ${table}.`);
    const actors = await verifyActorsAndReportFixtureBlockers(client);
    const afterV2 = await verifyFingerprintDelta(client, baseline, expectedDelta);
    const afterV2Rows = await fingerprintV2Rows(client, baseline);
    assertFingerprintSnapshotsMatch(afterV2, afterV2Rows);
    const tableDeltas = verifyRowHashPreservation(beforeV2Rows, afterV2Rows, expectedDelta);
    // v3 is recomputed to report the exact committed-candidate content, while
    // the v2 check above proves no unexpected protected-table row or edit.
    const afterV3 = await admin.fingerprintCandidateV3(client);
    const materialProvenanceEvidence = materialFixtures.provenance.map((item) => ({ ...item,
      materialId: commitRequested ? item.materialId : null }));
    const locationEvidence = { code: locationFixture.code, name: locationFixture.name, areaCode: locationFixture.areaCode,
      testOnly: true, inserted: commitRequested, id: commitRequested ? locationFixture.id : null };
    const packageFamilies = [...new Set(input.rows.map((row) => String(row.familyCode)))].sort();
    const approvedFamilies = input.familyReference.records.families.filter((family) => packageFamilies.includes(family.code));
    const catalogResolution = {
      inputRows: input.rows.length,
      sourceRowsVerifiedByResolution: input.rows.length,
      acceptedRows: catalogPlan.acceptedRows.length,
      createsPlanned: catalogPlan.creates.length,
      updatesSkipped: catalogPlan.skippedUpdates,
      unchanged: catalogPlan.unchanged,
      conflictsOmitted: catalogPlan.omittedConflictCount,
      conflictCodes: summarizeWarningRecords(catalogPlan.omittedConflictCodes.map((code) => ({ code }))).byCode,
      importerWarnings: summarizeWarningRecords(catalogPlan.warnings),
      optionalReferenceWarnings: referencePlan.mappingWarnings,
      familyRowsOmitted: referencePlan.familyOmitted,
      familyReferences: approvedFamilies.map((family) => ({ code: family.code, name: family.name,
        disposition: familyInsertCodes.includes(family.code) ? 'TEST_ONLY_QA_INSERT' : 'EXISTING_EXACT_ACTIVE' })),
      testOnlyReceivingLocation: locationEvidence,
      excludedInputRows: { manifestSha256: input.manifestSha256, resolutionSha256: input.resolutionSha256,
        count: input.manifest.rows.length,
        categories: input.manifest.categories,
        rows: input.manifest.rows.map((row) => ({ sourceRowRef: row.sourceRowRef, category: row.category })) },
      testOnlyMaterialMapping: materialProvenanceEvidence.map(({ sourceInternalCode, testOnlyInternalCode, testOnlyMaterialCode }) =>
        ({ sourceInternalCode, testOnlyInternalCode, testOnlyMaterialCode })),
      materialReferenceWarnings: materialFixtures.warnings,
      plannedDelta: expectedDelta,
      appliedToIsolatedQa: commitRequested,
      productionWrites: false,
    };
    const output = {
      target: TARGET.database,
      package: { sha256: input.sha256, manifestSha256: input.manifestSha256, resolutionSha256: input.resolutionSha256,
        familyReferenceSha256: input.familyReferenceSha256, officialWorkbookSha256: input.officialWorkbookSha256,
        rows: input.rows.length, familyMappingOmitted: referencePlan.familyOmitted.length,
        materialRowsOmittedOnImporterConflict: catalog.omittedConflictCount,
        materialRowConflictCodes: catalog.omittedConflictCodes,
        materialsInserted: catalog.materialsInserted, materialCodesInserted: catalog.codesInserted,
        skippedUpdates: catalog.skippedUpdates, unchanged: catalog.unchanged,
        warningCount: catalog.warnings.length + referencePlan.mappingWarnings.length + materialFixtures.warnings.length,
        importerWarningCount: catalog.warnings.length,
        referenceWarningCount: referencePlan.mappingWarnings.length },
      role: { code: ROLE_DEFINITION.code, id: role.roleId, permissionLinksInserted: role.insertedPermissionLinks },
      actorPreflight: actors,
      adminActor: { username: ADMIN_ACTOR.username, role: ADMIN_ACTOR.role, area: ADMIN_ACTOR.area,
        credentialFile: credentialDestination.file, credentialCreated: Boolean(actorCredential),
        credentialSha256: actorCredential?.credentialSha256 || null,
        verifiedAfterCommit: actorVerification?.verifiedAfterCommit === true },
      fixture: { formula: run16Formula, executionKey: formulaClone.identity.executionKey,
        sourceCatalogSha256: FORMULA_CATALOG_SHA256,
        testOnlyMaterialProvenance: materialProvenanceEvidence,
        materialReferenceWarnings: materialFixtures.warnings,
        operationalSessionPreparationQrQueues: 'NOT_CREATED; create later through authorized UI/E2E flow.' },
      catalogResolution,
      testOnlyReceivingLocation: locationEvidence,
      guardTriggersPreserved: 60,
      masterRowsBefore: beforeV2.totalMasterRows,
      masterRowsAfter: afterV2.totalMasterRows,
      candidateFingerprint: afterV3.globalMasterDataSha256,
      planSeal,
      planSealEvidence,
      mode: commitRequested ? 'commit' : 'plan',
      committed: commitRequested,
    };
    if (commitRequested) {
      await client.query('COMMIT');
      open = false;
      writeTransactionCommitted = true;
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      open = true;
      await admin.assertTarget(client);
      await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
      actorVerification = await verifyTestOnlyAdminActor(client, actorCredential);
      const finalV2Rows = await fingerprintV2Rows(client, baseline);
      const finalV2 = await admin.fingerprintHistoricalV2(client, baseline);
      assertFingerprintSnapshotsMatch(finalV2, finalV2Rows);
      const finalDeltas = verifyRowHashPreservation(beforeV2Rows, finalV2Rows, expectedDelta);
      const finalV3 = await admin.fingerprintCandidateV3(client);
      const v3Diff = admin.compareFingerprint(finalV3, afterV3);
      if (v3Diff.length) throw new Error(`Post-commit candidate v3 differs from its verified pre-commit snapshot: ${v3Diff.join('; ')}.`);
      await client.query('COMMIT');
      open = false;
      const transitionCandidateFile = path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial', 'master-data-transition-v3.candidate.json');
      const transitionCandidateFileSha256 = crypto.createHash('sha256').update(fs.readFileSync(transitionCandidateFile)).digest('hex');
      const report = buildInitializationReport({
        beforeV2: { ...beforeV2, fileSha256: candidateRef.baselineFileSha256 },
        afterV2: finalV2,
        beforeRows: beforeV2Rows,
        afterRows: finalV2Rows,
        expectedDelta,
        packageProof: { filename: PACKAGE_NAME, sha256: input.sha256, manifestSha256: input.manifestSha256,
          resolutionSha256: input.resolutionSha256, familyReferenceSha256: input.familyReferenceSha256,
          officialWorkbookSha256: input.officialWorkbookSha256, formulaCatalogSha256: FORMULA_CATALOG_SHA256,
          rowCount: input.rows.length },
        planSeal,
        planSealEvidence,
        catalogResolution,
        insertChangeSet: { counts: { roles: expectedDelta.roles || 0, permissions: expectedDelta.permissions || 0,
          role_permissions: expectedDelta.role_permissions || 0, materials: expectedDelta.materials || 0,
          material_codes: expectedDelta.material_codes || 0, material_families: expectedDelta.material_families || 0,
          material_units: expectedDelta.material_units || 0,
          material_locations: expectedDelta.material_locations || 0,
          formulas: expectedDelta.formulas || 0, formula_ingredients: expectedDelta.formula_ingredients || 0,
          extrusoras_formulas: expectedDelta.extrusoras_formulas || 0 },
          operationalFixtureCounts: run16Formula.operationalFixtureCounts,
          actorProvisioning: actorCredential ? { username: actorCredential.username, role: actorCredential.role,
            area: actorCredential.area, credentialFile: actorCredential.credentialFile,
            credentialSha256: actorCredential.credentialSha256,
            verifiedAfterCommit: actorVerification?.verifiedAfterCommit === true } : null,
          testOnlyMaterialProvenance: materialFixtures.provenance,
          testOnlyReceivingLocation: locationFixture,
          materialReferenceWarnings: materialFixtures.warnings,
          permissionCodes: PERMISSIONS.map(({ code }) => code), run16Formula },
        transitionCandidateFileSha256,
        transitionCandidatePayloadSha256: candidateRef.report.artifactSeal.payloadSha256,
        target: { database: TARGET.database, host: TARGET.host, port: TARGET.port, marker: TARGET.marker,
          instanceId: process.env.DB_TEST_INSTANCE_ID, migrator: TARGET.migrator },
      });
      report.afterV3 = finalV3;
      report.preservation.tableDeltas = finalDeltas;
      output.candidateFingerprint = finalV3.globalMasterDataSha256;
      output.reportFile = writeInitializationReport(report, reportDestinations);
    } else {
      await client.query('ROLLBACK');
      open = false;
      output.rowMultisetPreservedInRollbackPlan = tableDeltas.length === baseline.tables.length;
    }
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    if (createdCredentialFile && !writeTransactionCommitted && fs.existsSync(credentialDestination.file)) fs.unlinkSync(credentialDestination.file);
    process.stderr.write(`Industrial TEST_ONLY initialization failed closed (${error.code || 'CHECK_FAILED'}): ${error.message}\n`);
    process.exitCode = 1;
  } finally {
    if (client._connected) await client.end().catch(() => {});
  }
}

if (require.main === module) main();

module.exports = {
  TARGET, APPROVED_PACKAGE_SHA256, APPROVED_MANIFEST_SHA256, APPROVED_RESOLUTION_SHA256, OFFICIAL_WORKBOOK_SHA256, FAMILY_REFERENCE_SHA256,
  ROLE_DEFINITION, PERMISSIONS, PACKAGE_NAME, MANIFEST_NAME, RESOLUTION_NAME, FAMILY_REFERENCE_NAME, OFFICIAL_WORKBOOK_PATH, FORMULA_CATALOG_SHA256, ACTORS, ADMIN_ACTOR,
  packageFile, readApprovedPackage, verifyOfficialWorkbookNames, pendingPackageExceptions, loadVerifiedFormulaCatalog, findRun16FormulaCatalog, run16FormulaBlocker, buildTestOnlyFormulaClone, buildTestOnlyMaterialCode, buildTestOnlyMaterialCatalogCode, validateVersionedFormulaMaterialSources, insertApprovedFamilyReferences, assertCompatibleExistingRole,
  assertCanonicalPermission, computePackagePlan, mapRowsToVerifiedReferences, buildPlanSeal, verifyFingerprintDelta,
  initializationReportFile, fingerprintV2Rows, verifyRowHashPreservation, buildInitializationReport, sealInitializationReport,
  summarizeCatalogPlan,
};
