'use strict';
// Insert-only V8 fixture for resuming the already fulfilled RUN-12 V6 ODC.
// This script is offline until explicitly invoked. It has no default mode.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const v3 = require('./industrial-certification-baseline-extension.v3.cjs');
const v6 = require('./industrial-extruder-fixture-extension.v6.cjs');
const v8 = require('./industrial-run12-fixture-extension.v8.cjs');
const seed = require('./industrial-certification-baseline-extension.v2.seed.cjs');
const run16 = require('./prepare-run16-operational-fixture');
const { guards } = require('./prepare-run16-global-approver.v4.cjs');
const { assertLiveV6 } = require('../../../../e2e/industrial/industrial-global-setup.v6.cjs');
const { MASTER_DATA_TABLES } = require('../master-data-fingerprint');
const { TARGET_IDENTITY } = require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const { getMachinePtiIngressDestination } = require('../../modules/extrusion/services/ptiDestinationRules');
const check = v8.check;
function writeOnce(file, data) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
async function insertFixture(client, catalog, refs, source) {
  const inserted = Object.fromEntries(Object.keys(v8.DELTAS).map(table => [table, []]));
  async function add(table, sql, args) {
    check(Object.hasOwn(v8.DELTAS, table), 'insert outside V8 allowlist');
    const result = await client.query(sql, args);
    check(result.rowCount === 1, 'expected a single insert into ' + table);
    inserted[table].push(result.rows[0]);
    return result.rows[0];
  }
  const formula = await add('formulas', `INSERT INTO public.formulas
    (code,name,description,batch_size_kg,expected_yield_pieces,expected_yield_kg,allowed_extruders,restricted_extruders,
     is_active,cost_index,extruder_assignment_mode,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7::json,$8::json,TRUE,$9,$10,NOW(),NOW()) RETURNING *`,
  [catalog.formulaCode, 'TEST_ONLY RUN-12 V8 mezcla ' + catalog.color,
    `${catalog.namespace}; TEST_ONLY UI-visible formula reusing V6 WIP identities and exact recipe quantities; not a production equivalence.`,
    source.document.inserted.formulas[0].batch_size_kg, source.document.inserted.formulas[0].expected_yield_pieces,
    source.document.inserted.formulas[0].expected_yield_kg, JSON.stringify([refs.extruderId]),
    JSON.stringify(source.document.inserted.formulas[0].restricted_extruders || []),
    source.document.inserted.formulas[0].cost_index,
    source.document.inserted.formulas[0].extruder_assignment_mode]);
  for (const [index, m] of catalog.materials.entries()) {
    const sourceIngredient = source.document.inserted.formula_ingredients[index];
    await add('formula_ingredients', `INSERT INTO public.formula_ingredients
      (formula_id,material_id,equivalence_tag_id,quantity,percentage,unit,is_restricted_on_machine_4,restricted_machine_ids,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::json,NOW(),NOW()) RETURNING *`,
    [formula.id, m.materialId, sourceIngredient.equivalence_tag_id ?? null, m.quantity, m.percentage,
      sourceIngredient.unit, Boolean(sourceIngredient.is_restricted_on_machine_4),
      JSON.stringify(sourceIngredient.restricted_machine_ids || [])]);
  }
  await add('extrusoras_formulas', `INSERT INTO public.extrusoras_formulas
    (extruder_id,formula_id,is_allowed,notes,created_at,updated_at) VALUES($1,$2,TRUE,$3,NOW(),NOW()) RETURNING *`,
  [refs.extruderId, formula.id, `${catalog.namespace}; exact V6 WIP inputs; fixed EXT-05 test lane.`]);
  const pti = await add('pti_products', `INSERT INTO public.pti_products
    (code,name,specifications,unit_weight_kg,unit_price,formula_id,material_id,is_active,extrusion_machine_number,
     extrusion_machine_id,telares_subarea_code,tape_type,color,denier,tape_count,tape_count_tolerance,tape_width_mm,
     transformed_cost_index,empty_spool_weight_kg,unit_weight_includes_spool_tare,created_at,updated_at)
    VALUES($1,$2,$3,$4,0,$5,NULL,TRUE,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW(),NOW()) RETURNING *`,
  [catalog.ptiCode, 'TEST_ONLY RUN-12 V8 PTI ' + catalog.color,
    `${catalog.namespace}; TEST_ONLY synthetic 1 kg gross, 0.1 kg tare, 0.9 kg net.`,
    source.document.inserted.pti_products[0].unit_weight_kg, formula.id, refs.machineNumber, refs.extruderId,
    refs.ptiDestination, source.document.inserted.pti_products[0].tape_type, catalog.color,
    source.document.inserted.pti_products[0].denier, source.document.inserted.pti_products[0].tape_count,
    source.document.inserted.pti_products[0].tape_count_tolerance, source.document.inserted.pti_products[0].tape_width_mm,
    source.document.inserted.pti_products[0].transformed_cost_index,
    source.document.inserted.pti_products[0].empty_spool_weight_kg,
    source.document.inserted.pti_products[0].unit_weight_includes_spool_tare]);
  const out = catalog.output, route = JSON.stringify(catalog.route);
  const bom = await add('production_boms', `INSERT INTO public.production_boms
    (code,name,description,subarea_id,product_kind,output_color,output_width_value,output_width_unit,output_weight_kg,is_provisional,
     target_width_cm,target_weight_g_per_m,output_product_name,expected_output_quantity,expected_output_unit,standard_output_meters,
     default_route,allowed_routes,fabric_type,tape_color,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,'ROLLO_TELA',$5,$6,$7,$8,FALSE,$9,$10,$11,$12,$13,$14,$15::json,$16::json,$17,$18,TRUE,NOW(),NOW()) RETURNING *`,
  [catalog.bomCode, 'TEST_ONLY RUN-12 V8 BOM ' + catalog.color,
    `${catalog.namespace}; TEST_ONLY synthetic BOM linked only to V8 PTI.`, refs.subareaId,
    catalog.color, out.outputWidthValue, out.outputWidthUnit, out.outputWeightKg,
    out.targetWidthCm, out.targetWeightGPerM, out.productName, out.outputQuantity, out.outputUnit,
    out.standardOutputMeters, route, route, out.fabricType, catalog.color]);
  await add('production_bom_items', `INSERT INTO public.production_bom_items
    (bom_id,role,pti_product_id,material_id,ratio_percentage,consumption_g_per_m,consumption_per_meter,
     consumption_per_meter_unit,required_quantity,required_unit,notes,created_at,updated_at)
    VALUES($1,'AMBOS',$2,NULL,100,65,NULL,'KG',NULL,'KG',$3,NOW(),NOW()) RETURNING *`,
  [bom.id, pti.id, `${catalog.namespace}; V8-only PTI output link.`]);
  const loom = await add('looms', `INSERT INTO public.looms
    (code,name,model,type,rpm,status,current_bom_id,subarea_id,loom_number,creel_capacity_spools,current_spools_count,
     current_wip_kg,total_rolls_produced,specifications,supported_pti_types,supported_bom_ids,is_active,created_at,updated_at)
    VALUES($1,$2,'TEST_ONLY','CIRCULAR',1,'DISPONIBLE',$3,$4,NULL,100,0,0,0,$5,$6::json,$7::json,TRUE,NOW(),NOW()) RETURNING *`,
  [catalog.loomCode, 'TEST_ONLY RUN-12 V8 loom ' + catalog.color, bom.id, refs.subareaId,
    `${catalog.namespace}; isolated TEST_ONLY loom with no prior production history.`,
    JSON.stringify([Number(pti.id)]), JSON.stringify([Number(bom.id)])]);
  return inserted;
}
async function references(client, parent, catalog, lock = false) {
  const suffix = lock ? ' FOR SHARE' : '', r = parent.document.references;
  const machineResult = await client.query('SELECT id,code,machine_number,is_active,status,telares_subarea_code FROM public.extruders WHERE code=$1' + suffix, ['EXT-05']);
  const machine = machineResult.rows[0];
  check(machineResult.rowCount === 1 && Number(machine.id) === Number(r.extruderId) && machine.is_active === true &&
    machine.status === 'ACTIVE' && Number(machine.machine_number) === 5 &&
    getMachinePtiIngressDestination(machine) === 'TELARES_ROLLO', 'exact active EXT-05 reference required');
  const queues = await client.query(`SELECT q.id,q.status,p.id AS preparation_id,p.remaining_quantity_kg,
    t.id AS traceable_id,t.quantity_current,t.status AS traceable_status
    FROM public.extruder_queues q LEFT JOIN public.process_preparations p ON p.id=q.process_preparation_id
    LEFT JOIN public.qr_codes qr ON qr.qr_code=q.consumption_order_qr_id
    LEFT JOIN public.traceable_items t ON t.qr_code_id=qr.id AND t.item_type='PREPARED_MIX'
    WHERE q.extruder_id=$1 ORDER BY q.id`, [machine.id]);
  require('./prepare-extruder-fixture-extension.v6.cjs').assertTerminalHistory(queues.rows);
  const source = parent.document;
  const family = await client.query('SELECT id,is_active FROM public.material_families WHERE id=$1' + suffix, [r.familyId]);
  const unit = await client.query('SELECT id,code,is_active FROM public.material_units WHERE id=$1' + suffix, [r.unitId]);
  const subarea = await client.query("SELECT id,nomenclature,is_active FROM public.subareas WHERE nomenclature='TR' AND is_active=TRUE" + (lock ? ' FOR SHARE' : ''));
  check(family.rowCount === 1 && family.rows[0].is_active === true && unit.rowCount === 1 &&
    unit.rows[0].code === 'KG' && unit.rows[0].is_active === true && subarea.rowCount === 1 &&
    Number(subarea.rows[0].id) === Number(r.subareaId), 'exact active V6 family, KG unit and TR subarea required');
  const sourceRows = source.inserted.materials, sourceIngredients = source.inserted.formula_ingredients;
  check(sourceRows.length === 6 && sourceIngredients.length === 6 &&
    sourceRows.every((m, i) => Number(m.id) === Number(catalog.materials[i].materialId) &&
      Number(sourceIngredients[i].material_id) === Number(m.id) &&
      Number(sourceIngredients[i].id) === Number(catalog.materials[i].sourceIngredientId) &&
      Number(sourceIngredients[i].quantity) === catalog.materials[i].quantity &&
      Number(sourceIngredients[i].percentage) === catalog.materials[i].percentage), 'source formula/material parity changed');
  const collisions = [
    ['formulas', 'code', catalog.formulaCode], ['pti_products', 'code', catalog.ptiCode],
    ['production_boms', 'code', catalog.bomCode], ['looms', 'code', catalog.loomCode]
  ];
  for (const [table, column, value] of collisions) {
    const result = await client.query(`SELECT id FROM public."${table}" WHERE "${column}"=$1`, [value]);
    check(result.rowCount === 0, 'identity collision in ' + table);
  }
  const machineRows = await client.query('SELECT id,code,machine_number,is_active,status,telares_subarea_code FROM public.extruders WHERE id=$1', [r.extruderId]);
  check(machineRows.rowCount === 1, 'unique EXT-05 machine identity required');
  return { familyId: Number(r.familyId), unitId: Number(r.unitId), subareaId: Number(r.subareaId),
    extruderId: Number(machine.id), extruderCode: machine.code, machineNumber: Number(machine.machine_number),
    ptiDestination: getMachinePtiIngressDestination(machine), sourceFormulaId: Number(source.inserted.formulas[0].id),
    sourceV6Sha256: parent.fileSha256, machineFingerprint: machineRows.rows[0] };
}
async function provision({ commit = false, executionKey } = {}) {
  check(typeof commit === 'boolean', 'explicit --preflight or --commit required');
  const env = transition.loadProtectedConfig(), parent = v6.readV6({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const catalog = v8.buildCatalog(executionKey, parent);
  const root = fs.realpathSync(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
  const workspace = fs.realpathSync(path.resolve(__dirname, '../../../../'));
  check(path.relative(workspace, root).startsWith('..' + path.sep) && !/[\\/]OneDrive(?:[\\/]|$)/i.test(root),
    'protected evidence path required');
  const final = path.join(root, v8.FILE), pending = final + '.pending';
  check(!fs.existsSync(final) && !fs.existsSync(pending), 'existing V8 artifact requires review');
  const baseline = run16.loadSealedEvidence(env).baseline, client = await admin.openTargetConnection(env);
  let open = false, pendingCreated = false, commitAttempted = false;
  try {
    await client.query(commit ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='60s'"); await client.query("SET LOCAL lock_timeout='5s'");
    if (commit) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-admin'))");
      for (const { table } of MASTER_DATA_TABLES) await client.query(`LOCK TABLE public."${table}" IN SHARE MODE`);
      await client.query('LOCK TABLE public.extruder_queues IN SHARE MODE');
      await client.query('LOCK TABLE public.process_preparations, public.traceable_items, public.qr_codes IN SHARE MODE');
    }
    const beforeLive = await assertLiveV6(client, env, parent);
    check(v3.canonicalJson({ historicalV2: beforeLive.historicalV2, operationalV3: beforeLive.operationalV3 }) ===
      v3.canonicalJson(parent.document.after), 'V6 sealed source does not match the target');
    const refs = await references(client, parent, catalog, commit);
    await require('./industrial-run06-fixture-extension.v3.seed.cjs').assertInsertSchema(client);
    if (!commit) {
      await client.query('ROLLBACK'); open = false;
      return { verified: true, committed: false, guards: 60, references: refs, sourceV6Sha256: parent.fileSha256, deltas: v8.DELTAS };
    }
    const inserted = await insertFixture(client, catalog, refs, parent);
    const afterLive = await seed.snapshot(client, baseline);
    const before = { historicalV2: beforeLive.historicalV2, operationalV3: beforeLive.operationalV3 };
    const after = { historicalV2: afterLive.historicalV2, operationalV3: afterLive.operationalV3 };
    v8.assertTransition(before, after, inserted); await guards(client); await admin.assertTarget(client, env);
    const doc = v3.sealExtension({ format: 'traceflow-run12-fixture-extension', version: 8, status: 'SEALED',
      parentFileSha256: parent.fileSha256, target: { ...TARGET_IDENTITY, instanceId: env.DB_TEST_INSTANCE_ID },
      catalog, references: refs, inserted, scenario: v8.scenarioFor(catalog, inserted, refs), before, after,
      guards: { before: 60, after: 60 },
      transaction: { isolation: 'SERIALIZABLE', insertOnly: true, existingRowsChanged: false },
      createdAt: new Date().toISOString() });
    v8.assertDocument(doc, parent, env.DB_TEST_INSTANCE_ID);
    writeOnce(pending, JSON.stringify(doc, null, 2) + '\n'); pendingCreated = true; commitAttempted = true;
    await client.query('COMMIT'); open = false;
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await admin.assertTarget(client, env); await guards(client);
    const post = await seed.snapshot(client, baseline);
    check(v3.canonicalJson({ historicalV2: post.historicalV2, operationalV3: post.operationalV3 }) ===
      v3.canonicalJson(after), 'postcommit fingerprint changed');
    await client.query('ROLLBACK'); open = false;
    fs.linkSync(pending, final); fs.unlinkSync(pending);
    return { committed: true, guards: 60, file: final, sourceV6Sha256: parent.fileSha256 };
  } catch (error) {
    if (open) await client.query('ROLLBACK').catch(() => {});
    if (pendingCreated && !commitAttempted) fs.unlinkSync(pending);
    throw error;
  } finally { await client.end().catch(() => {}); }
}
if (require.main === module) {
  const [mode, executionKey] = process.argv.slice(2);
  check(['--preflight', '--commit'].includes(mode) && process.argv.length === 4, 'explicit mode and execution UUID required');
  provision({ commit: mode === '--commit', executionKey }).then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error.code || 'CHECK_FAILED'); process.exitCode = 1; });
}
module.exports = { insertFixture, references, provision };
