'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const init = require('./init-industrial-qa');

test('initializer is pinned to approved disposable package and exact industrial target', () => {
  assert.equal(init.TARGET.database, 'sistema_enterprise_qa_industrial_disposable');
  assert.equal(init.TARGET.profile, 'industrial-disposable');
  assert.equal(init.PACKAGE_NAME, 'catalog-import-input-final-20261213.NOT_AUTHORIZED.json');
  assert.equal(init.FORMULA_CATALOG_SHA256, '656DA20567FD359E6AD617156EF08CE74831E997F176CA6B327C4587725CD7ED');
  assert.equal(init.APPROVED_PACKAGE_SHA256, '8B9279B4FEFA17455A5D8CB7F788DC2B637809682EB00E16C5515A00F898F602');
  assert.equal(init.APPROVED_MANIFEST_SHA256, '3353C80D881226237BDB68073271F6CFD0C67F9550D08F6FB1E3A096EC960153');
  assert.equal(init.OFFICIAL_WORKBOOK_SHA256, '2B34D05BB788601D6BC6F73A12DCEFD37E76B96B86CF282AAF884D68303EB20A');
  assert.equal(init.FAMILY_REFERENCE_SHA256, '2DE44295256052790E8425A7AA956B0F28E0CDA47D81BD79ED221F38E87DF496');
  assert.deepEqual(init.PERMISSIONS.map(({ code }) => code), ['inventory.receive', 'qr.generate', 'qr.create']);
  assert.equal(init.packageFile(), 'C:\\Users\\maicr\\AppData\\Local\\TraceFlow\\go-live-delivery-20261211\\catalog-import-input-final-20261213.NOT_AUTHORIZED.json');
});

test('private package, row resolution, exclusion manifest and official names are SHA-linked', () => {
  const bundle = init.readApprovedPackage(init.packageFile());
  assert.equal(bundle.rows.length, 1077);
  assert.equal(bundle.manifest.rows.length, 14);
  assert.equal(bundle.resolution.rows.length, 1085);
  assert.equal(bundle.familyReference.records.families.length, 12);
  assert.equal(bundle.officialWorkbookSha256, init.OFFICIAL_WORKBOOK_SHA256);
  assert.equal(bundle.manifest.rows.some((excluded) => bundle.rows.some((row) => `${row.sourceSheet}!${row.sourceRow}` === excluded.sourceRowRef)), false);
});

test('versioned formula catalog has an active 500 kg source explicitly compatible with extruder 1', () => {
  const source = init.loadVerifiedFormulaCatalog();
  assert.ok(init.findRun16FormulaCatalog(source).length > 0);
  assert.equal(init.run16FormulaBlocker(source), null);
});

test('RUN-16 TEST_ONLY clone preserves every versioned formula and recipe value', () => {
  const catalog = init.loadVerifiedFormulaCatalog();
  assert.ok(Array.isArray(catalog.materials));
  const source = init.findRun16FormulaCatalog(catalog)[0];
  const recipeCodes = [...new Set([...source.ingredients, ...source.process_formula.items].map((item) => item.internal_code))];
  assert.ok(recipeCodes.every((code) => catalog.materials.some((material) => material.internal_code === code)));
  const clone = init.buildTestOnlyFormulaClone(source, 'RUN16-20261214');
  assert.match(clone.formula.code, /^TEST_ONLY_RUN16_RUN16-20261214$/);
  for (const field of ['name','description','batch_size_kg','expected_yield_pieces','expected_yield_kg','allowed_extruders','restricted_extruders','is_active','cost_index','extruder_assignment_mode']) {
    assert.deepEqual(clone.formula[field], source[field]);
  }
  assert.deepEqual(clone.ingredients, source.ingredients);
  assert.deepEqual(clone.processItems, source.process_formula.items);
  assert.deepEqual(clone.processFormula, { ...source.process_formula, code: clone.formula.code, name: source.name });
  assert.match(init.buildTestOnlyMaterialCode('RUN16-20261214', source.ingredients[0].internal_code), /^[A-Z0-9-]+-\d{3}$/);
  assert.ok(init.buildTestOnlyMaterialCode('RUN16-20261214', source.ingredients[0].internal_code).length <= 50);
  assert.notEqual(init.buildTestOnlyMaterialCode('RUN16-20261214', source.ingredients[0].internal_code),
    init.buildTestOnlyMaterialCode('RUN16-20261214', source.ingredients[1].internal_code));
  assert.match(init.buildTestOnlyMaterialCatalogCode('RUN16-20261214', source.ingredients[0].internal_code), /^TF16-MC-[A-Fa-f0-9]{40}$/);
  assert.equal(init.buildTestOnlyMaterialCatalogCode('RUN16-20261214', source.ingredients[0].internal_code).length, 48);
  assert.throws(() => init.buildTestOnlyFormulaClone(source, ''), /executionKey/);
});

test('role and existing canonical permission identities fail closed instead of updating', () => {
  assert.doesNotThrow(() => init.assertCompatibleExistingRole({ area_id: 1, subarea_id: null, level: 50, is_active: true, deleted_at: null }));
  assert.throws(() => init.assertCompatibleExistingRole({ area_id: 2, subarea_id: null, level: 50, is_active: true, deleted_at: null }), /no update/);
  const def = init.PERMISSIONS[0];
  assert.doesNotThrow(() => init.assertCanonicalPermission({ name: def.name, module: def.module, description: def.description }, def));
  assert.throws(() => init.assertCanonicalPermission({ ...def, description: 'different' }, def), /refusing to rewrite/);
});

test('catalog plan allows only inserts and explicitly skips updates to existing identities', () => {
  const plan = init.summarizeCatalogPlan({
    conflicts: [], warnings: ['unresolved optional location'],
    items: [
      { action: 'create', articleCode: 'A' },
      { action: 'update', articleCode: 'B' },
      { action: 'unchanged', articleCode: 'C' },
    ],
  });
  assert.deepEqual(plan.creates.map((item) => item.articleCode), ['A']);
  assert.equal(plan.skippedUpdates, 1);
  assert.equal(plan.unchanged, 1);
  assert.throws(() => init.summarizeCatalogPlan({ conflicts: [{}], warnings: [], items: [] }), /conflicts/);
});

test('unverifiable family mappings are omitted and optional catalog links are exact-only', () => {
  const row = { sourceSheet: 'S', sourceRow: 1, articleCode: 'A', familyCode: 'MP-', name: 'RESINA', typeCode: 'NEW', sourceLocation: 'LOC-X' };
  const resolution = { rows: [{
    sourceRowRef: 'S!1', targetFamilyCode: 'MP-', source: { ...row },
    references: {
      typeCode: { status: 'NEW_REFERENCE_CANDIDATE', sourceValue: 'NEW' },
      sourceLocation: { status: 'ACTIVE_REFERENCE_EXACT', sourceValue: 'LOC-X', historicalReferenceCode: 'LOC-X', historicalReferenceName: 'Localidad X' },
    },
  }] };
  const snapshot = {
    families: [{ id: 4, code: 'MP-', name: 'Materia prima', is_active: true }],
    types: [], brands: [], units: [],
    locations: [{ id: 9, code: 'LOC-X', name: 'Localidad X', is_active: true }],
  };
  const familyReference = { records: { families: [{ code: 'MP-', name: 'Materia prima', is_active: true }] } };
  const mapped = init.mapRowsToVerifiedReferences([row], resolution, snapshot, familyReference);
  assert.equal(mapped.rows.length, 1);
  assert.equal(Object.hasOwn(mapped.rows[0], 'typeCode'), false);
  assert.equal(mapped.rows[0].sourceLocation, 'LOC-X');
  assert.deepEqual(mapped.mappingWarnings.map((warning) => warning.field), ['typeCode']);
  const missingFamily = init.mapRowsToVerifiedReferences([row], resolution, { ...snapshot, families: [] }, familyReference);
  assert.equal(missingFamily.rows.length, 0);
  assert.equal(missingFamily.familyOmitted[0].code, 'FAMILY_MAPPING_MISSING');
});

test('material code is omitted when its name cannot be mapped uniquely; code never becomes name', () => {
  const rows = [
    { sourceSheet: 'S', sourceRow: 1, articleCode: 'DUP', familyCode: 'MP-', name: 'Material A' },
    { sourceSheet: 'S', sourceRow: 2, articleCode: 'DUP', familyCode: 'MP-', name: 'Material B' },
  ];
  const snapshot = { materialCodes: [], families: [], materials: [], brands: [], types: [], units: [], locations: [] };
  const plan = init.computePackagePlan(rows, snapshot);
  assert.equal(plan.creates.length, 0);
  assert.equal(plan.omittedConflictCount, 2);
  assert.ok(plan.omittedConflictCodes.every((code) => code === 'MATERIAL_CODE_NAME_AMBIGUOUS'));
});

test('reviewed plan seal is deterministic and bound to exact target package and insert counts', () => {
  const input = {
    packageSha256: init.APPROVED_PACKAGE_SHA256,
    manifestSha256: init.APPROVED_MANIFEST_SHA256,
    resolutionSha256: init.APPROVED_RESOLUTION_SHA256,
    familyReferenceSha256: init.FAMILY_REFERENCE_SHA256,
    officialWorkbookSha256: init.OFFICIAL_WORKBOOK_SHA256,
    formulaCatalogSha256: init.FORMULA_CATALOG_SHA256,
    packageRowCount: 1077,
    catalogPlan: { creates: Array(10).fill({}), skippedUpdates: 4, unchanged: 2, warnings: Array(8).fill({}) },
  };
  const seal = init.buildPlanSeal(input);
  assert.match(seal, /^[A-F0-9]{64}$/);
  assert.equal(init.buildPlanSeal(input), seal);
  assert.notEqual(init.buildPlanSeal({ ...input, catalogPlan: { ...input.catalogPlan, skippedUpdates: 5 } }), seal);
  assert.notEqual(init.buildPlanSeal({ ...input, referencePlan: { expectedDelta: { formulas: 1 }, testOnlyMaterialMapping: [{ sourceInternalCode: 'X', testOnlyInternalCode: 'TF16-X' }] } }), seal);
  const sequencePlan = { ...input, catalogPlan: { creates: [{ id: 15, codeId: 19 }], skippedUpdates: 0, unchanged: 0, warnings: [] },
    referencePlan: { expectedDelta: { materials: 1 }, rolePermissionState: { roleId: null, permissions: [{ id: null }] } } };
  const differentSequenceIds = { ...sequencePlan, catalogPlan: { ...sequencePlan.catalogPlan, creates: [{ id: 815, codeId: 919 }] } };
  assert.equal(init.buildPlanSeal(sequencePlan), init.buildPlanSeal(differentSequenceIds),
    'the seal uses verified identities/counts and does not depend on non-transactional sequence values');
  assert.throws(() => init.buildPlanSeal({ ...input, packageRowCount: 1076 }), /package proof/);
});

test('post-commit report contract seals guard count and row-level v2 evidence', () => {
  const table = { table: 'materials', category: 'master', exists: true, rowCount: 1,
    protectedColumns: ['id'], sha256: 'a'.repeat(64), rowHashes: ['b'.repeat(64)] };
  const rowSnapshot = { tables: [table] };
  const report = init.buildInitializationReport({
    beforeV2: { fingerprintVersion: 2, tables: [table] }, afterV2: { fingerprintVersion: 2, tables: [table] },
    beforeRows: rowSnapshot, afterRows: rowSnapshot, expectedDelta: {}, packageProof: { filename: 'approved.json', rowCount: 1077 },
    planSeal: 'c'.repeat(64), planSealEvidence: { expectedDelta: {} }, catalogResolution: { inputRows: 1077 },
    insertChangeSet: { counts: { materials: 0 } }, transitionCandidateFileSha256: 'd'.repeat(64),
    transitionCandidatePayloadSha256: 'e'.repeat(64), target: { database: init.TARGET.database },
  });
  report.afterV3 = { fingerprintVersion: 3, globalMasterDataSha256: 'f'.repeat(64) };
  const sealed = init.sealInitializationReport(report);
  const payload = { ...sealed };
  delete payload.artifactSeal;
  assert.equal(sealed.guardTriggersPreserved, 60);
  assert.equal(sealed.preservation.allOriginalRowsPreserved, true);
  assert.deepEqual(sealed.baselineV2.tables[0].rowHashes, ['b'.repeat(64)]);
  assert.equal(sealed.catalogResolution.inputRows, 1077);
  assert.equal(sealed.artifactSeal.payloadSha256, crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex'));
});

test('initializer contains no UPDATE, DELETE, TRUNCATE or permission broadening statements', () => {
  const source = fs.readFileSync(path.join(__dirname, 'init-industrial-qa.js'), 'utf8');
  assert.doesNotMatch(source, /\bUPDATE\s+public\./i);
  assert.doesNotMatch(source, /\bDELETE\s+FROM\b/i);
  assert.doesNotMatch(source, /\bTRUNCATE\s+(?:TABLE\s+)?public\./i);
  assert.doesNotMatch(source, /\bGRANT\s+/i);
  assert.doesNotMatch(source, /(?:password|jwt|database_url)\s*[:=]\s*['"][^'"]+/i);
});

