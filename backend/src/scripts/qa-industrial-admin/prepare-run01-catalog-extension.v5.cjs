'use strict';

// Explicit-commit, insert-only catalog extension. No connection on import.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const v2seed = require('./industrial-certification-baseline-extension.v2.seed.cjs');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const v3seed = require('./industrial-run06-fixture-extension.v3.seed.cjs');
const v4 = require('./industrial-role-baseline-extension.v4.cjs');
const v5 = require('./industrial-run01-catalog-extension.v5.cjs');
const run16 = require('./prepare-run16-operational-fixture');
const { guards, assertLiveV4, assertSnapshot } = require('./prepare-run16-global-approver.v4.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');

function check(ok, message) { if (!ok) throw Object.assign(new Error(`RUN-01 v5: ${message}`), { code: 'RUN01_V5_BLOCKED' }); }
function writeOnce(file, data) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

async function references(client, parent, catalog, lock = false) {
  const refs = v3.getRun06V2References(parent.parent.parent.document);
  const share = lock ? ' FOR SHARE' : '';
  const update = lock ? ' FOR UPDATE' : '';
  const machines = await client.query('SELECT id,code,machine_number,is_active,status FROM public.extruders WHERE id=$1' + share, [refs.sourceExtruderId]);
  check(machines.rowCount === 1 && machines.rows[0].code === 'EXT-02' && Number(machines.rows[0].machine_number) === 2 &&
    machines.rows[0].is_active === true && machines.rows[0].status === 'ACTIVE', 'exact active EXT-02 required.');
  const family = await client.query('SELECT id,is_active FROM public.material_families WHERE id=$1' + share, [refs.familyId]);
  const unit = await client.query('SELECT id,code,is_active FROM public.material_units WHERE id=$1' + share, [refs.unitId]);
  const subarea = await client.query("SELECT id,nomenclature,is_active FROM public.subareas WHERE nomenclature='TR' AND is_active=TRUE" + share);
  check(family.rowCount === 1 && family.rows[0].is_active === true && unit.rowCount === 1 && unit.rows[0].code === 'KG' &&
    unit.rows[0].is_active === true && subarea.rowCount === 1 &&
    Number(subarea.rows[0].id) === Number(parent.parent.document.extensionEvidence.references.subareaId),
  'unique active TR and sealed family/KG references required.');
  const identities = [ ...catalog.materials.flatMap((m) => [['material_codes', 'code', m.code], ['materials', 'internal_code', m.internalCode]]),
    ['formulas', 'code', catalog.formulaCode], ['pti_products', 'code', catalog.ptiCode],
    ['production_boms', 'code', catalog.bomCode], ['looms', 'code', catalog.loomCode] ];
  for (const [table, col, value] of identities) {
    const collision = await client.query(`SELECT id FROM public."${table}" WHERE "${col}"=$1${update}`, [value]);
    check(collision.rowCount === 0, `existing identity in ${table}; no reuse permitted.`);
  }
  return { familyId: refs.familyId, unitId: refs.unitId, extruderId: refs.sourceExtruderId, subareaId: Number(subarea.rows[0].id) };
}

async function insertFixture(client, catalog, refs) {
  const inserted = Object.fromEntries(Object.keys(v5.DELTAS).map((table) => [table, []]));
  async function add(table, sql, args) {
    check(Object.hasOwn(v5.DELTAS, table), 'insert outside allowlist.');
    const result = await client.query(sql, args);
    check(result.rowCount === 1, `expected one inserted row in ${table}.`);
    inserted[table].push(result.rows[0]);
    return result.rows[0];
  }
  for (const m of catalog.materials) {
    const code = await add('material_codes', `INSERT INTO public.material_codes
      (uuid,code,name,description,is_active,version,created_at,updated_at) VALUES($1,$2,$3,$4,TRUE,1,NOW(),NOW()) RETURNING *`,
    [crypto.randomUUID(), m.code, m.name, `${catalog.namespace}; TEST_ONLY material code; no customer equivalence.`]);
    await add('materials', `INSERT INTO public.materials
      (uuid,family_id,material_code_id,internal_consecutive,internal_code,name,description,base_unit_id,stock_unit_id,
       traceability_level,minimum_stock,reorder_point,status,is_active,version,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,'LOT',0,0,'ACTIVE',TRUE,1,NOW(),NOW()) RETURNING *`,
    [crypto.randomUUID(), refs.familyId, code.id, m.consecutive, m.internalCode, m.name,
      `${catalog.namespace}; TEST_ONLY raw material fixture; no customer equivalence.`, refs.unitId]);
  }
  const formula = await add('formulas', `INSERT INTO public.formulas
    (code,name,description,batch_size_kg,expected_yield_pieces,expected_yield_kg,allowed_extruders,restricted_extruders,
     is_active,cost_index,extruder_assignment_mode,created_at,updated_at)
    VALUES($1,$2,$3,500,500,500,$4::json,'[]'::json,TRUE,1,'FIXED',NOW(),NOW()) RETURNING *`,
  [catalog.formulaCode, 'TEST_ONLY RUN-01 mezcla AZUL', `${catalog.namespace}; TEST_ONLY AZUL synthetic recipe, no production equivalence.`, JSON.stringify([refs.extruderId])]);
  for (const [index, m] of catalog.materials.entries()) await add('formula_ingredients', `INSERT INTO public.formula_ingredients
    (formula_id,material_id,equivalence_tag_id,quantity,percentage,unit,is_restricted_on_machine_4,restricted_machine_ids,created_at,updated_at)
    VALUES($1,$2,NULL,$3,$4,'KG',FALSE,'[]'::json,NOW(),NOW()) RETURNING *`,
  [formula.id, inserted.materials[index].id, m.quantity, m.percentage]);
  await add('extrusoras_formulas', `INSERT INTO public.extrusoras_formulas
    (extruder_id,formula_id,is_allowed,notes,created_at,updated_at) VALUES($1,$2,TRUE,$3,NOW(),NOW()) RETURNING *`,
  [refs.extruderId, formula.id, `${catalog.namespace}; TEST_ONLY fixed EXT-02 only.`]);
  const pti = await add('pti_products', `INSERT INTO public.pti_products
    (code,name,specifications,unit_weight_kg,unit_price,formula_id,material_id,is_active,extrusion_machine_number,
     extrusion_machine_id,telares_subarea_code,tape_type,color,denier,tape_count,tape_count_tolerance,tape_width_mm,
     transformed_cost_index,empty_spool_weight_kg,unit_weight_includes_spool_tare,created_at,updated_at)
    VALUES($1,$2,$3,1,0,$4,NULL,TRUE,2,$5,'TR','TEST_ONLY_TAPE',$6,100,1,0,1,1,0.1,TRUE,NOW(),NOW()) RETURNING *`,
  [catalog.ptiCode, 'TEST_ONLY RUN-01 PTI AZUL', `${catalog.namespace}; TEST_ONLY synthetic 1 kg gross, 0.1 kg tare, 0.9 kg net.`,
    formula.id, refs.extruderId, catalog.color]);
  const bom = await add('production_boms', `INSERT INTO public.production_boms
    (code,name,description,subarea_id,product_kind,output_color,output_width_value,output_width_unit,output_weight_kg,is_provisional,
     target_width_cm,target_weight_g_per_m,output_product_name,expected_output_quantity,expected_output_unit,standard_output_meters,
     default_route,allowed_routes,fabric_type,tape_color,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,'ROLLO_TELA','AZUL',50,'CM',6.5,FALSE,50,65,$5,1,'ROLLO',100,$6::json,$7::json,'TUBULAR','AZUL',TRUE,NOW(),NOW()) RETURNING *`,
  [catalog.bomCode, 'TEST_ONLY RUN-01 ROLLO AZUL', `${catalog.namespace}; TEST_ONLY synthetic BOM.`, refs.subareaId,
    'TEST_ONLY RUN-01 rollo AZUL', JSON.stringify(catalog.route), JSON.stringify([catalog.route])]);
  await add('production_bom_items', `INSERT INTO public.production_bom_items
    (bom_id,role,pti_product_id,material_id,ratio_percentage,consumption_g_per_m,consumption_per_meter,
     consumption_per_meter_unit,required_quantity,required_unit,notes,created_at,updated_at)
    VALUES($1,'AMBOS',$2,NULL,100,65,NULL,'KG',NULL,'KG',$3,NOW(),NOW()) RETURNING *`,
  [bom.id, pti.id, `${catalog.namespace}; exact RUN-01 TEST_ONLY PTI only.`]);
  await add('looms', `INSERT INTO public.looms
    (code,name,model,type,rpm,status,current_bom_id,subarea_id,loom_number,creel_capacity_spools,current_spools_count,
     current_wip_kg,total_rolls_produced,specifications,supported_pti_types,supported_bom_ids,is_active,created_at,updated_at)
    VALUES($1,$2,'TEST_ONLY','CIRCULAR',1,'DISPONIBLE',$3,$4,NULL,100,0,0,0,$5,$6::json,$7::json,TRUE,NOW(),NOW()) RETURNING *`,
  [catalog.loomCode, 'TEST_ONLY RUN-01 loom', bom.id, refs.subareaId, `${catalog.namespace}; TEST_ONLY isolated loom, no physical number.`,
    JSON.stringify([Number(pti.id)]), JSON.stringify([Number(bom.id)])]);
  return inserted;
}

async function provision({ commit = false, executionKey } = {}) {
  check(commit === true || commit === false, 'explicit mode required.');
  const catalog = v5.buildCatalog(executionKey);
  const env = transition.loadProtectedConfig();
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../../../../'));
  const relative = path.relative(workspace, root);
  check(relative.startsWith(`..${path.sep}`) && !/[\\/]OneDrive(?:[\\/]|$)/i.test(root), 'protected store must be outside workspace and OneDrive.');
  const finalFile = path.join(root, v5.FILE), pendingFile = `${finalFile}.pending`;
  check(!fs.existsSync(finalFile) && !fs.existsSync(pendingFile), 'existing seal or pending artifact requires review.');
  const parent = v4.readV4({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const baseline = run16.loadSealedEvidence(env).baseline;
  const client = await admin.openTargetConnection(env);
  let open = false, commitAttempted = false, pendingCreated = false;
  try {
    await client.query(commit ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='60s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    if (commit) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-run01-catalog-v5'))");
      for (const { table } of MASTER_DATA_TABLES) await client.query(`LOCK TABLE public."${table}" IN SHARE MODE`);
    }
    const before = await assertLiveV4(client, env, parent);
    const refs = await references(client, parent, catalog, commit);
    if (!commit) {
      await client.query('ROLLBACK'); open = false;
      return { verified: true, committed: false, target: TARGET_IDENTITY.database, guards: 60, parentFileSha256: parent.fileSha256 };
    }
    await v3seed.assertInsertSchema(client);
    const inserted = await insertFixture(client, catalog, refs);
    const after = await v2seed.snapshot(client, baseline);
    v5.assertTransition(before, after, inserted);
    await guards(client); await admin.assertTarget(client, env);
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    const snapshots = (s) => ({ historicalV2: s.historicalV2, operationalV3: s.operationalV3 });
    const document = v3.sealExtension({ format: 'traceflow-industrial-run01-catalog-extension', version: 5, status: 'SEALED',
      parentFileSha256: parent.fileSha256, target: { ...TARGET_IDENTITY, instanceId: env.DB_TEST_INSTANCE_ID },
      catalog, references: refs, inserted, scenario: v5.scenarioFor(catalog, inserted, refs),
      before: snapshots(before), after: snapshots(after), guards: { before: 60, after: 60 },
      transaction: { isolation: 'SERIALIZABLE', insertOnly: true, existingRowsChanged: false }, createdAt: new Date().toISOString() });
    v5.assertDocument(document, parent, env.DB_TEST_INSTANCE_ID);
    writeOnce(pendingFile, JSON.stringify(document, null, 2) + '\n'); pendingCreated = true;
    commitAttempted = true;
    await client.query('COMMIT'); open = false;
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await admin.assertTarget(client, env); await guards(client);
    const verified = await v2seed.snapshot(client, baseline);
    assertSnapshot(verified.historicalV2, document.after.historicalV2);
    assertSnapshot(verified.operationalV3, document.after.operationalV3);
    await client.query('ROLLBACK'); open = false;
    fs.linkSync(pendingFile, finalFile); fs.unlinkSync(pendingFile);
    return { committed: true, target: TARGET_IDENTITY.database, guards: 60, seal: document.artifactSeal.payloadSha256 };
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    if (pendingCreated && !commitAttempted) fs.unlinkSync(pendingFile);
    if (commitAttempted) error.message = `Commit attempted; preserve pending seal and verify read-only before any retry. ${error.message}`;
    throw error;
  } finally { await client.end().catch(() => {}); }
}

if (require.main === module) {
  const [mode, flag, executionKey, ...rest] = process.argv.slice(2);
  if (!['--preflight', '--commit'].includes(mode) || flag !== '--execution-key' || !executionKey || rest.length) {
    process.stderr.write('Usage: node prepare-run01-catalog-extension.v5.cjs --preflight|--commit --execution-key UUID\n'); process.exitCode = 2;
  } else provision({ commit: mode === '--commit', executionKey }).then((result) => process.stdout.write(JSON.stringify(result) + '\n'))
    .catch((error) => { process.stderr.write(`RUN-01 v5 failed closed: ${transition.redactCredentialValues(error.message)}\n`); process.exitCode = 1; });
}
module.exports = { references, insertFixture, provision };
