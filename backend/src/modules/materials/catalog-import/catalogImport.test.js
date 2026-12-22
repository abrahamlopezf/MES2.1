'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCatalogImportPlan, runCatalogImport, CatalogImportConflictError } = require('./catalogImport.service');

const fixture = () => ({
  families: [{ id: 1, code: 'MP-', is_active: true }],
  materialCodes: [{ id: 2, code: 'RES-001', name: 'RESINA', is_active: true }],
  brands: [{ id: 3, code: 'ACME', name: 'ACME', is_active: true }],
  types: [{ id: 4, code: 'PELLET', name: 'PELLET', is_active: true }],
  units: [{ id: 5, code: 'KG', name: 'KILOGRAMO', is_active: true }],
  locations: [{ id: 6, code: 'A1', name: 'A1', is_active: true }],
  materials: [{ id: 7, familyCode: 'MP-', articleCode: 'RES-001', internal_consecutive: '001', internal_code: 'MP-RES-001-001', name: 'RESINA', description: null, brand_id: 3, type_id: 4, deleted_at: null }],
});

const existing = () => ({ sourceSheet: 'synthetic', sourceRow: 2, articleCode: 'RES-001', familyCode: 'MP-', name: 'RESINA', brandCode: 'ACME', typeCode: 'PELLET' });

test('dry plan preserves the existing identity and produces no mutation for an exact match', () => {
  const plan = buildCatalogImportPlan([existing()], fixture());
  assert.equal(plan.counts.unchanged, 1);
  assert.equal(plan.items[0].materialId, 7);
  assert.deepEqual(plan.items[0].patch, {});
});

test('a verified attribute difference updates the same ID without changing keys or relations', () => {
  const row = { ...existing(), name: 'RESINA ACTUALIZADA' };
  const plan = buildCatalogImportPlan([row], fixture());
  assert.equal(plan.counts.update, 1);
  assert.equal(plan.items[0].materialId, 7);
  assert.deepEqual(plan.items[0].patch, { name: 'RESINA ACTUALIZADA' });
  assert.equal(Object.hasOwn(plan.items[0].patch, 'internal_code'), false);
});

test('a unique normalized name match does not reassign identity references', () => {
  const snapshot = fixture();
  snapshot.brands.push({ id: 13, code: 'NEW-BRAND', name: 'NEW-BRAND', is_active: true });
  snapshot.types.push({ id: 14, code: 'NEW-TYPE', name: 'NEW-TYPE', is_active: true });
  const row = { ...existing(), brandCode: 'NEW-BRAND', typeCode: 'NEW-TYPE' };
  const plan = buildCatalogImportPlan([row], snapshot);
  assert.equal(plan.counts.conflicts, 1);
  assert.equal(plan.conflicts[0].code, 'MATERIAL_IDENTITY_REFERENCE_MISMATCH');
  assert.equal(plan.items.length, 0);
});

test('a distinct material with the same article and name is not reassigned by its key', () => {
  const snapshot = fixture();
  snapshot.brands.push({ id: 13, code: 'OTHER-BRAND', name: 'OTHER-BRAND', is_active: true });
  snapshot.materials[0].brand_id = 13;
  const row = { ...existing(), brandCode: 'ACME' };
  const plan = buildCatalogImportPlan([row], snapshot);
  assert.equal(plan.counts.conflicts, 1);
  assert.equal(plan.conflicts[0].code, 'MATERIAL_IDENTITY_REFERENCE_MISMATCH');
  assert.equal(plan.items.length, 0);
});

test('source descriptions are kept literally, including intentional trailing whitespace', () => {
  const row = { ...existing(), name: 'RESINA ' };
  const plan = buildCatalogImportPlan([row], fixture());
  assert.equal(plan.items[0].patch.name, 'RESINA ');
});

test('new material uses the mandatory family and generated code; optional missing references do not block it', () => {
  const row = { ...existing(), articleCode: 'NUE-001', familyCode: 'MP-', name: 'MATERIAL NUEVO', brandCode: 'SIN-MAPA', sourceLocation: 'A1' };
  const plan = buildCatalogImportPlan([row], fixture());
  assert.equal(plan.counts.create, 1);
  assert.equal(plan.counts.conflicts, 0);
  assert.equal(plan.items[0].material.internal_consecutive, '001');
  assert.match(plan.items[0].material.internal_code, /^MAT-[A-F0-9]{32}-001$/);
  assert.ok(plan.items[0].material.internal_code.length <= 50);
  assert.equal(plan.items[0].material.brand_id, null);
  assert.equal(plan.items[0].material.status, 'DRAFT');
  assert.equal(plan.items[0].material.default_location_id, 6);
  assert.equal(plan.counts.warnings, 1);
});

test('missing mandatory family blocks the row; optional units and type do not', () => {
  const row = { sourceSheet: 's', sourceRow: 4, articleCode: 'NUE-002', name: 'NUEVO' };
  const plan = buildCatalogImportPlan([row], fixture());
  assert.equal(plan.counts.create, 0);
  assert.equal(plan.conflicts[0].code, 'FAMILY_REFERENCE_REQUIRED');
});

test('family for an existing unique key is inherited from the current relationship without changing its ID', () => {
  const row = { sourceSheet: 's', sourceRow: 8, articleCode: 'RES-001', name: 'NOMBRE CORREGIDO', brandCode: 'ACME', typeCode: 'PELLET' };
  const plan = buildCatalogImportPlan([row], fixture());
  assert.equal(plan.counts.update, 1);
  assert.equal(plan.items[0].materialId, 7);
  assert.deepEqual(plan.items[0].patch, { name: 'NOMBRE CORREGIDO' });
});

test('rename evidence is counted within family and article code, not across families', () => {
  const snapshot = fixture();
  snapshot.families.push({ id: 8, code: 'PP-', is_active: true });
  const rows = [
    { ...existing(), name: 'RESINA RENOMBRADA' },
    { articleCode: 'RES-001', familyCode: 'PP-', name: 'OTRO PRODUCTO', sourceRow: 3 },
  ];
  const plan = buildCatalogImportPlan(rows, snapshot);
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.items[0].materialId, 7);
  assert.equal(plan.items[0].action, 'update');
  assert.equal(plan.items[1].action, 'create');
});

test('a family-code candidate with a changed name and insufficient identifiers is blocked for review', () => {
  const row = { articleCode: 'RES-001', familyCode: 'MP-', name: 'NOMBRE SIN EVIDENCIA' };
  const plan = buildCatalogImportPlan([row], fixture());
  assert.equal(plan.items.length, 0);
  assert.equal(plan.conflicts[0].code, 'MATERIAL_IDENTITY_AMBIGUOUS');
});

test('an explicitly classified different item may reuse the article code without reassigning the existing identity', () => {
  const snapshot = fixture();
  snapshot.families.push({ id: 8, code: 'OTRA-', is_active: true });
  const row = { ...existing(), familyCode: 'OTRA-', name: 'RESINA INDUSTRIAL DIFERENTE' };
  const plan = buildCatalogImportPlan([row], snapshot);
  assert.equal(plan.counts.create, 1);
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.items[0].codeId, 2);
  assert.equal(plan.items[0].familyId, 8);
  assert.equal(snapshot.materials[0].familyCode, 'MP-');
  assert.equal(snapshot.materials[0].id, 7);
});

test('a unique historical match is preserved beside a clearly distinct row sharing its family and article code', () => {
  const snapshot = fixture();
  snapshot.materials[0].name = 'BRAKET';
  snapshot.materials[0].default_location_id = 6;
  snapshot.brands[0].code = 'VARIAS';
  snapshot.brands[0].name = 'VARIAS';
  snapshot.types[0].code = 'LESSONA';
  snapshot.types[0].name = 'LESSONA';
  snapshot.locations[0].code = 'G2';
  snapshot.locations[0].name = 'G2';
  snapshot.brands.push({ id: 8, code: 'GENERICA', name: 'GENERICA', is_active: true });
  snapshot.types.push({ id: 9, code: 'ALUMINIO', name: 'ALUMINIO', is_active: true });
  snapshot.locations.push({ id: 10, code: 'W2', name: 'W2', is_active: true });
  const rows = [
    { ...existing(), name: 'BRAKET LESSONA', brandCode: 'VARIAS', typeCode: 'LESSONA', sourceLocation: 'G2' },
    { ...existing(), name: 'BAZO DE ALUMINIO', brandCode: 'GENERICA', typeCode: 'ALUMINIO', sourceLocation: 'W2', sourceRow: 3 },
  ];

  const plan = buildCatalogImportPlan(rows, snapshot);

  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.items[0].materialId, 7);
  assert.equal(plan.items[0].action, 'update');
  assert.equal(plan.items[1].action, 'create');
  assert.equal(plan.items[1].material.name, 'BAZO DE ALUMINIO');
  assert.equal(plan.items[1].material.internal_consecutive, '002');
});

test('different name and only one changed reference do not prove a distinct identity', () => {
  const snapshot = fixture();
  snapshot.types.push({ id: 9, code: 'OTHER-TYPE', name: 'OTHER-TYPE', is_active: true });

  const plan = buildCatalogImportPlan([{
    ...existing(), name: 'POSSIBLE RENAMING', typeCode: 'OTHER-TYPE', sourceLocation: 'A1',
  }], snapshot);

  assert.equal(plan.items.length, 0);
  assert.equal(plan.conflicts[0].code, 'MATERIAL_IDENTITY_AMBIGUOUS');
});
test('competing source rows are both blocked instead of assigning a historical ID by input order', () => {
  const rows = [
    { ...existing(), name: 'RENOMBRE A', sourceRow: 2 },
    { ...existing(), name: 'RENOMBRE B', sourceRow: 3 },
  ];

  const plan = buildCatalogImportPlan(rows, fixture());

  assert.equal(plan.items.length, 0);
  assert.deepEqual(plan.conflicts.map((conflict) => conflict.code), [
    'MATERIAL_IDENTITY_AMBIGUOUS', 'MATERIAL_IDENTITY_AMBIGUOUS',
  ]);

  const reversedPlan = buildCatalogImportPlan([...rows].reverse(), fixture());
  assert.equal(reversedPlan.items.length, 0);
  assert.deepEqual(reversedPlan.conflicts.map((conflict) => conflict.code), plan.conflicts.map((conflict) => conflict.code));
  assert.deepEqual(reversedPlan.conflicts.map((conflict) => conflict.row).sort(), [2, 3]);
});

test('a matching historical location disambiguates competing references but does not create the other identity', () => {
  const snapshot = fixture();
  snapshot.materials[0].default_location_id = 6;
  snapshot.locations.push({ id: 9, code: 'B2', name: 'B2', is_active: true });
  const rows = [
    { ...existing(), name: 'RENOMBRE A', sourceLocation: 'A1', sourceRow: 2 },
    { ...existing(), name: 'RENOMBRE B', sourceLocation: 'B2', sourceRow: 3 },
  ];

  const plan = buildCatalogImportPlan(rows, snapshot);

  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].materialId, 7);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].row, 3);
  assert.equal(plan.conflicts[0].code, 'MATERIAL_IDENTITY_AMBIGUOUS');
});
test('same key and same description in a different family remains a manual identity conflict', () => {
  const snapshot = fixture();
  snapshot.families.push({ id: 8, code: 'OTRA-', is_active: true });
  const row = { ...existing(), familyCode: 'OTRA-', name: 'RESINA' };
  const plan = buildCatalogImportPlan([row], snapshot);
  assert.equal(plan.conflicts[0].code, 'CROSS_FAMILY_IDENTITY_REQUIRES_REVIEW');
});

test('same family and article code can represent distinct source materials without merging names', () => {
  const a = { ...existing(), articleCode: 'DUP-001', name: 'PRODUCTO A' };
  const b = { ...existing(), articleCode: 'DUP-001', name: 'PRODUCTO B', brandCode: 'OTRA-MARCA', typeCode: 'MASTERBATCH', sourceLocation: 'B2', sourceRow: 3 };
  const snapshot = fixture();
  const plan = buildCatalogImportPlan([a, b], snapshot);
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.counts.create, 2);
  assert.deepEqual(plan.items.map((item) => item.material.name), ['PRODUCTO A', 'PRODUCTO B']);
  assert.deepEqual(plan.items.map((item) => item.material.internal_consecutive), ['001', '002']);
  assert.notEqual(plan.items[0].material.internal_code, plan.items[1].material.internal_code);
  assert.equal(plan.items[0].articleCode, 'DUP-001');
  assert.equal(plan.items[1].articleCode, 'DUP-001');
  assert.equal(Object.hasOwn(plan.items[1].material, 'default_location_id'), false);
});

test('a repeated full source identity is rejected instead of silently deduplicated', () => {
  const row = { ...existing(), articleCode: 'DUP-002', name: 'PRODUCTO' };
  const plan = buildCatalogImportPlan([row, { ...row, sourceRow: 3 }], fixture());
  assert.equal(plan.conflicts[0].code, 'DUPLICATE_INPUT_IDENTITY');
});

test('technical internal codes accept unusual official codes without changing them', () => {
  const officialCodes = ['A B-01', 'Á-02', 'X/03'];
  const rows = officialCodes.map((articleCode, index) => ({
    articleCode, familyCode: 'MP-', name: `MATERIAL ${index + 1}`, sourceRow: index + 2,
  }));
  const plan = buildCatalogImportPlan(rows, fixture());
  assert.equal(plan.conflicts.length, 0);
  assert.equal(plan.counts.create, 3);
  assert.deepEqual(plan.items.map((item) => item.articleCode), officialCodes);
  for (const item of plan.items) {
    assert.match(item.material.internal_code, /^MAT-[A-F0-9]{32}-001$/);
    assert.ok(item.material.internal_code.length <= 50);
  }
});

test('same family and article code allocate distinct consecutives for different identities', () => {
  const rows = [
    { articleCode: 'DUP-003', familyCode: 'MP-', name: 'PRODUCTO A' },
    { articleCode: 'DUP-003', familyCode: 'MP-', name: 'PRODUCTO B', typeCode: 'PELLET' },
  ];
  const plan = buildCatalogImportPlan(rows, fixture());
  assert.equal(plan.conflicts.length, 0);
  assert.deepEqual(plan.items.map((item) => item.material.internal_consecutive), ['001', '002']);
});

test('exact composite fields select the matching existing ID when article keys are shared', () => {
  const snapshot = fixture();
  snapshot.materials.push({
    id: 8, familyCode: 'MP-', articleCode: 'RES-001', materialCodeId: 2,
    internal_consecutive: '002', internal_code: 'MP-RES-001-002', name: 'RESINA',
    brand_id: 3, type_id: 99, deleted_at: null,
  });
  const row = { ...existing(), typeCode: 'PELLET' };
  const plan = buildCatalogImportPlan([row], snapshot);
  assert.equal(plan.counts.unchanged, 1);
  assert.equal(plan.items[0].materialId, 7);
});

test('ambiguous pre-existing composite identity fails closed', () => {
  const snapshot = fixture();
  snapshot.materials.push({
    ...snapshot.materials[0], id: 8, internal_consecutive: '002', internal_code: 'MP-RES-001-002',
  });
  const plan = buildCatalogImportPlan([existing()], snapshot);
  assert.equal(plan.conflicts[0].code, 'MATERIAL_IDENTITY_AMBIGUOUS');
});

test('source location disambiguates an existing identity when its suggested location already matches', () => {
  const snapshot = fixture();
  snapshot.materials[0].default_location_id = 6;
  snapshot.materials.push({
    ...snapshot.materials[0], id: 8, internal_consecutive: '002', internal_code: 'MP-RES-001-002', default_location_id: 9,
  });
  snapshot.locations.push({ id: 9, code: 'B2', name: 'B2', is_active: true });
  const row = { ...existing(), sourceLocation: 'A1' };
  const plan = buildCatalogImportPlan([row], snapshot);
  assert.equal(plan.items[0].materialId, 7);
  assert.equal(Object.hasOwn(plan.items[0].patch, 'default_location_id'), false);
});

test('source location initializes the suggested location only from an exact active reference', () => {
  const snapshot = fixture();
  const plan = buildCatalogImportPlan([{ ...existing(), sourceLocation: 'A1' }], snapshot);
  assert.equal(plan.counts.update, 1);
  assert.equal(plan.items[0].materialId, 7);
  assert.deepEqual(plan.items[0].patch, { default_location_id: 6 });

  const unresolved = buildCatalogImportPlan([{ ...existing(), articleCode: 'LOC-002', name: 'OTRO', sourceLocation: 'NO-MAP' }], snapshot);
  assert.equal(unresolved.items[0].material.default_location_id, undefined);
  assert.ok(unresolved.warnings.some((warning) => warning.code === 'OPTIONAL_LOCATION_UNRESOLVED'));
});

test('normalized whitespace and Unicode preserve a single exact historical identity without case folding', () => {
  const snapshot = fixture();
  snapshot.materials[0].name = 'MASTERBATCH   AZUL';
  snapshot.materials[0].default_location_id = 6;
  snapshot.materials.push(
    { ...snapshot.materials[0], id: 8, internal_consecutive: '002', internal_code: 'MP-RES-001-002', brand_id: 99 },
    { ...snapshot.materials[0], id: 9, internal_consecutive: '003', internal_code: 'MP-RES-001-003', type_id: 99 },
    { ...snapshot.materials[0], id: 10, internal_consecutive: '004', internal_code: 'MP-RES-001-004', default_location_id: 20 },
  );
  const row = { ...existing(), name: 'MASTERBATCH AZUL', sourceLocation: 'A1' };
  const plan = buildCatalogImportPlan([row], snapshot);
  assert.equal(plan.items[0].materialId, 7);
  assert.deepEqual(plan.items[0].patch, { name: 'MASTERBATCH AZUL' });

  const differentCase = buildCatalogImportPlan([{ ...row, name: 'masterbatch azul', brandCode: undefined, typeCode: undefined, sourceLocation: undefined }], snapshot);
  assert.equal(differentCase.conflicts[0].code, 'MATERIAL_IDENTITY_AMBIGUOUS');

  snapshot.materials[0].name = 'ÁCIDO BASE';
  const decomposed = buildCatalogImportPlan([{ ...existing(), name: 'A\u0301CIDO BASE', typeCode: 'PELLET', brandCode: 'ACME' }], snapshot);
  assert.equal(decomposed.items[0].materialId, 7);
  assert.equal(decomposed.items[0].patch.name, 'A\u0301CIDO BASE');
});

test('HTML break tags normalize as whitespace only for comparison; source text remains literal in the patch', () => {
  const snapshot = fixture();
  snapshot.materials[0].name = 'MASTERBATCH   AMARILLO<br />     HUEVO';
  const sourceName = 'MASTERBATCH AMARILLO HUEVO';
  const plan = buildCatalogImportPlan([{ ...existing(), name: sourceName }], snapshot);
  assert.equal(plan.items[0].materialId, 7);
  assert.equal(plan.items[0].patch.name, sourceName);
});

test('apply creates one shared official code reference for distinct material identities', async () => {
  const rows = [
    { articleCode: 'DUP-004', familyCode: 'MP-', name: 'PRODUCTO A', typeCode: 'PELLET' },
    { articleCode: 'DUP-004', familyCode: 'MP-', name: 'PRODUCTO B', typeCode: 'MASTERBATCH' },
  ];
  const calls = [];
  const repository = {
    transaction: async (fn) => fn({}),
    lock: async () => {},
    snapshot: async () => fixture(),
    createMaterialCode: async (data) => { calls.push({ kind: 'code', data }); return { id: 22, ...data }; },
    createMaterial: async (data) => { calls.push({ kind: 'material', data }); return data; },
    updateMaterial: async () => {},
  };
  const result = await runCatalogImport(rows, repository, { apply: true });
  assert.equal(result.counts.create, 2);
  assert.equal(calls.filter((call) => call.kind === 'code').length, 1);
  assert.equal(calls.filter((call) => call.kind === 'material').length, 2);
  assert.equal(calls.find((call) => call.kind === 'code').data.name, 'DUP-004');
  assert.deepEqual(calls.filter((call) => call.kind === 'material').map((call) => call.data.name), ['PRODUCTO A', 'PRODUCTO B']);
  assert.deepEqual(calls.filter((call) => call.kind === 'material').map((call) => call.data.material_code_id), [22, 22]);
});

test('an existing reused code is resolved by its approved family and preserves both material IDs', () => {
  const snapshot = fixture();
  snapshot.families.push({ id: 9, code: 'PP-', is_active: true });
  snapshot.materials.push({ id: 10, familyCode: 'PP-', articleCode: 'RES-001', materialCodeId: 2, internal_consecutive: '001', internal_code: 'PP-RES-001-001', name: 'CINTA AZUL', deleted_at: null });
  const rows = [
    { articleCode: 'RES-001', familyCode: 'MP-', name: 'RESINA' },
    { articleCode: 'RES-001', familyCode: 'PP-', name: 'CINTA AZUL' },
  ];
  const plan = buildCatalogImportPlan(rows, snapshot);
  assert.equal(plan.counts.unchanged, 2);
  assert.deepEqual(plan.items.map((item) => item.materialId), [7, 10]);
});

test('the importer never accepts stock or operational quantities', () => {
  const plan = buildCatalogImportPlan([{ ...existing(), quantity: 4 }], fixture());
  assert.equal(plan.conflicts[0].code, 'UNSUPPORTED_FIELDS');
});

test('apply is atomic and refreshes the plan under a serialized transaction', async () => {
  const row = { ...existing(), articleCode: 'NEW-001', name: 'NUEVO' };
  const calls = [];
  let snapshot = fixture();
  const repository = {
    readOnly: async (fn) => fn({ readOnly: true }),
    transaction: async (fn) => {
      calls.push('begin');
      try { const value = await fn({}); calls.push('commit'); return value; }
      catch (error) { calls.push('rollback'); throw error; }
    },
    lock: async () => calls.push('lock'),
    snapshot: async () => snapshot,
    createMaterialCode: async (data) => ({ id: 22, ...data }),
    createMaterial: async (data) => { calls.push(`create:${data.internal_code}`); return data; },
    updateMaterial: async () => calls.push('update'),
  };
  const first = await runCatalogImport([row], repository, { apply: true });
  assert.equal(first.applied, true);
  assert.ok(calls.indexOf('lock') < calls.findIndex((call) => call.startsWith('create:')));

  const createdMaterial = calls.find((call) => call.startsWith('create:'))?.slice('create:'.length);
  snapshot = { ...snapshot, materialCodes: [...snapshot.materialCodes, { id: 22, code: 'NEW-001', name: 'NUEVO', is_active: true }], materials: [...snapshot.materials, { id: 23, familyCode: 'MP-', articleCode: 'NEW-001', materialCodeId: 22, internal_consecutive: '001', internal_code: createdMaterial, name: 'NUEVO', brand_id: 3, type_id: 4, is_active: false, deleted_at: null }] };
  const second = await runCatalogImport([row], repository, { apply: true });
  assert.equal(second.counts.unchanged, 1);
  assert.equal(calls.filter((call) => call.startsWith('create:')).length, 1);
});

test('any unresolved mandatory conflict prevents all writes and rolls back', async () => {
  const row = { ...existing(), articleCode: 'BLOCK-001', familyCode: 'MISSING-', name: 'BLOCK' };
  let writes = 0;
  let rolledBack = false;
  const repository = {
    transaction: async (fn) => { try { return await fn({}); } catch (error) { rolledBack = true; throw error; } },
    lock: async () => {},
    snapshot: async () => fixture(),
    createMaterialCode: async () => { writes++; },
    createMaterial: async () => { writes++; },
    updateMaterial: async () => { writes++; },
  };
  await assert.rejects(() => runCatalogImport([row], repository, { apply: true }), CatalogImportConflictError);
  assert.equal(writes, 0);
  assert.equal(rolledBack, true);
});

test('dry-run uses a read-only snapshot and performs no writes', async () => {
  const calls = [];
  const repository = {
    readOnly: async (fn) => { calls.push('read-only'); return fn({ readOnly: true }); },
    snapshot: async () => fixture(),
    transaction: async () => { calls.push('write-transaction'); },
    createMaterialCode: async () => { calls.push('write'); },
    createMaterial: async () => { calls.push('write'); },
    updateMaterial: async () => { calls.push('write'); },
  };
  const plan = await runCatalogImport([existing()], repository);
  assert.equal(plan.counts.unchanged, 1);
  assert.deepEqual(calls, ['read-only']);
});

test('a repository failure after a partial insert rejects the whole transaction for rollback', async () => {
  let rolledBack = false;
  let attemptedMaterialWrite = false;
  const repository = {
    transaction: async (fn) => {
      try { return await fn({}); }
      catch (error) { rolledBack = true; throw error; }
    },
    lock: async () => {},
    snapshot: async () => ({ families: [{ id: 1, code: 'MP-', is_active: true }], materialCodes: [], brands: [], types: [], units: [], locations: [], materials: [] }),
    createMaterialCode: async () => ({ id: 20 }),
    createMaterial: async () => { attemptedMaterialWrite = true; throw new Error('simulated insert failure'); },
    updateMaterial: async () => {},
  };
  await assert.rejects(() => runCatalogImport([{ articleCode: 'NEW-001', familyCode: 'MP-', name: 'NUEVO' }], repository, { apply: true }), /simulated insert failure/);
  assert.equal(attemptedMaterialWrite, true);
  assert.equal(rolledBack, true);
});

