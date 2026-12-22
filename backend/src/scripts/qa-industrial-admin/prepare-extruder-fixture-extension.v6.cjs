'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const admin=require('./apply-admin');
const transition=require('./verify-fingerprint-transition');
const v2seed=require('./industrial-certification-baseline-extension.v2.seed.cjs');
const v5=require('./industrial-run01-catalog-extension.v5.cjs');
const v6=require('./industrial-extruder-fixture-extension.v6.cjs');
const run16=require('./prepare-run16-operational-fixture');
const {guards}=require('./prepare-run16-global-approver.v4.cjs');
const {assertLiveV5}=require('../../../../e2e/industrial/industrial-global-setup.v5.cjs');
const {MASTER_DATA_TABLES}=require('../master-data-fingerprint');
const {TARGET_IDENTITY}=require('../../../../e2e/industrial/industrial-target-preflight.cjs');
const {check}=v6;
const {getMachinePtiIngressDestination}=require('../../modules/extrusion/services/ptiDestinationRules');
function writeOnce(file,data){const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,data);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
async function insertFixture(client, catalog, refs) {
  const inserted = Object.fromEntries(Object.keys(v6.DELTAS).map((table) => [table, []]));
  async function add(table, sql, args) {
    check(Object.hasOwn(v6.DELTAS, table), 'insert outside allowlist.');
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
  [catalog.formulaCode, 'TEST_ONLY V6 mezcla AZUL', `${catalog.namespace}; TEST_ONLY AZUL synthetic recipe, no production equivalence.`, JSON.stringify([refs.extruderId])]);
  for (const [index, m] of catalog.materials.entries()) await add('formula_ingredients', `INSERT INTO public.formula_ingredients
    (formula_id,material_id,equivalence_tag_id,quantity,percentage,unit,is_restricted_on_machine_4,restricted_machine_ids,created_at,updated_at)
    VALUES($1,$2,NULL,$3,$4,'KG',FALSE,'[]'::json,NOW(),NOW()) RETURNING *`,
  [formula.id, inserted.materials[index].id, m.quantity, m.percentage]);
  await add('extrusoras_formulas', `INSERT INTO public.extrusoras_formulas
    (extruder_id,formula_id,is_allowed,notes,created_at,updated_at) VALUES($1,$2,TRUE,$3,NOW(),NOW()) RETURNING *`,
  [refs.extruderId, formula.id, `${catalog.namespace}; TEST_ONLY fixed selected QA extruder only.`]);
  const pti = await add('pti_products', `INSERT INTO public.pti_products
    (code,name,specifications,unit_weight_kg,unit_price,formula_id,material_id,is_active,extrusion_machine_number,
     extrusion_machine_id,telares_subarea_code,tape_type,color,denier,tape_count,tape_count_tolerance,tape_width_mm,
     transformed_cost_index,empty_spool_weight_kg,unit_weight_includes_spool_tare,created_at,updated_at)
    VALUES($1,$2,$3,1,0,$4,NULL,TRUE,$7,$5,$8,'TEST_ONLY_TAPE',$6,100,1,0,1,1,0.1,TRUE,NOW(),NOW()) RETURNING *`,
  [catalog.ptiCode, 'TEST_ONLY V6 PTI AZUL', `${catalog.namespace}; TEST_ONLY synthetic 1 kg gross, 0.1 kg tare, 0.9 kg net.`,
    formula.id, refs.extruderId, catalog.color, refs.machineNumber, refs.ptiDestination]);
  const bom=await add('production_boms', `INSERT INTO public.production_boms
    (code,name,description,subarea_id,product_kind,output_color,output_width_value,output_width_unit,output_weight_kg,is_provisional,
     target_width_cm,target_weight_g_per_m,output_product_name,expected_output_quantity,expected_output_unit,standard_output_meters,
     default_route,allowed_routes,fabric_type,tape_color,is_active,created_at,updated_at)
    VALUES($1,$2,$3,$4,'ROLLO_TELA','AZUL',50,'CM',6.5,FALSE,50,65,$5,1,'ROLLO',100,$6::json,$7::json,'TUBULAR','AZUL',TRUE,NOW(),NOW()) RETURNING *`,
    [catalog.bomCode,'TEST_ONLY V6 ROLLO AZUL',`${catalog.namespace}; TEST_ONLY synthetic BOM.`,refs.subareaId,'TEST_ONLY V6 rollo AZUL',JSON.stringify(catalog.route),JSON.stringify([catalog.route])]);
  await add('production_bom_items', `INSERT INTO public.production_bom_items
    (bom_id,role,pti_product_id,material_id,ratio_percentage,consumption_g_per_m,consumption_per_meter,
     consumption_per_meter_unit,required_quantity,required_unit,notes,created_at,updated_at)
    VALUES($1,'AMBOS',$2,NULL,100,65,NULL,'KG',NULL,'KG',$3,NOW(),NOW()) RETURNING *`,
    [bom.id,pti.id,`${catalog.namespace}; exact V6 TEST_ONLY PTI only.`]);
  await add('looms', `INSERT INTO public.looms
    (code,name,model,type,rpm,status,current_bom_id,subarea_id,loom_number,creel_capacity_spools,current_spools_count,
     current_wip_kg,total_rolls_produced,specifications,supported_pti_types,supported_bom_ids,is_active,created_at,updated_at)
    VALUES($1,$2,'TEST_ONLY','CIRCULAR',1,'DISPONIBLE',$3,$4,NULL,100,0,0,0,$5,$6::json,$7::json,TRUE,NOW(),NOW()) RETURNING *`,
    [catalog.loomCode,'TEST_ONLY V6 loom',bom.id,refs.subareaId,`${catalog.namespace}; TEST_ONLY isolated loom.`,JSON.stringify([Number(pti.id)]),JSON.stringify([Number(bom.id)])]);
  return inserted;
}

function assertTerminalHistory(rows) {
  check(Array.isArray(rows) && rows.every(r => ['COMPLETADA','CANCELADA'].includes(r.status) &&
    r.preparation_id != null && r.remaining_quantity_kg != null && Number(r.remaining_quantity_kg) === 0 &&
    r.traceable_id != null && r.quantity_current != null && Number(r.quantity_current) === 0 &&
    ['CONSUMIDO','CANCELADO'].includes(r.traceable_status)), 'open or unverifiable queue/WIP history.');
}

async function references(client, parent, catalog, machineCode, lock=false) {
  check(machineCode==='EXT-05', 'explicit EXT-05 required.');
  const share=lock?' FOR SHARE':'';
  const machine=await client.query('SELECT id,code,machine_number,is_active,status,telares_subarea_code FROM public.extruders WHERE code=$1'+share,[machineCode]);
  const m=machine.rows[0];
  check(machine.rowCount===1 && m.is_active===true && m.status==='ACTIVE' && Number(m.machine_number)===Number(machineCode.slice(-2)), 'unique active physical machine required.');
  const ptiDestination=getMachinePtiIngressDestination(m);
  check(ptiDestination==='TELARES_ROLLO', 'machine must resolve to Telares rollo.');
  // Examine all shifts. A terminal queue alone does not prove that its mixture was consumed.
  const queues=await client.query(`SELECT q.id,q.status,p.id AS preparation_id,p.remaining_quantity_kg,
    t.id AS traceable_id,t.quantity_current,t.status AS traceable_status
    FROM public.extruder_queues q LEFT JOIN public.process_preparations p ON p.id=q.process_preparation_id
    LEFT JOIN public.qr_codes qr ON qr.qr_code=q.consumption_order_qr_id
    LEFT JOIN public.traceable_items t ON t.qr_code_id=qr.id AND t.item_type='PREPARED_MIX'
    WHERE q.extruder_id=$1 ORDER BY q.id`,[m.id]);
  assertTerminalHistory(queues.rows);
  const refs=parent.document.references;
  const family=await client.query('SELECT id,is_active FROM public.material_families WHERE id=$1'+share,[refs.familyId]);
  const unit=await client.query('SELECT id,code,is_active FROM public.material_units WHERE id=$1'+share,[refs.unitId]);
  const subarea=await client.query("SELECT id,nomenclature,is_active FROM public.subareas WHERE nomenclature='TR' AND is_active=TRUE"+share);
  check(family.rowCount===1 && family.rows[0].is_active===true && unit.rowCount===1 && unit.rows[0].code==='KG' && unit.rows[0].is_active===true, 'sealed active family and KG required.');
  check(subarea.rowCount===1 && Number(subarea.rows[0].id)===Number(refs.subareaId),'sealed TR subarea required.');
  const ids=[...catalog.materials.flatMap(x=>[['material_codes','code',x.code],['materials','internal_code',x.internalCode]]),
    ['formulas','code',catalog.formulaCode],['pti_products','code',catalog.ptiCode],['production_boms','code',catalog.bomCode],['looms','code',catalog.loomCode]];
  for (const [table,column,value] of ids) {
    const result=await client.query(`SELECT id FROM public."${table}" WHERE "${column}"=$1`,[value]);
    check(result.rowCount===0, 'existing identity in '+table);
  }
  return {familyId:Number(refs.familyId),unitId:Number(refs.unitId),subareaId:Number(refs.subareaId),extruderId:Number(m.id),extruderCode:machineCode,machineNumber:Number(m.machine_number),ptiDestination};
}

async function provision({commit=false,executionKey,machineCode}={}) {
  check(typeof commit==='boolean','explicit mode required.');
  const catalog=v6.buildCatalog(executionKey), env=transition.loadProtectedConfig();
  const root=fs.realpathSync(path.join(process.env.LOCALAPPDATA,'TraceFlow','qa-industrial'));
  const workspace=fs.realpathSync(path.resolve(__dirname,'../../../../'));
  check(path.relative(workspace,root).startsWith(`..${path.sep}`) && !/[\\/]OneDrive(?:[\\/]|$)/i.test(root),'invalid protected store.');
  const final=path.join(root,v6.FILE), pending=final+'.pending';
  check(!fs.existsSync(final) && !fs.existsSync(pending),'existing evidence requires review.');
  const parent=v5.readV5({expectedInstanceId:env.DB_TEST_INSTANCE_ID});
  const baseline=run16.loadSealedEvidence(env).baseline;
  const client=await admin.openTargetConnection(env);
  let open=false, pendingCreated=false, commitAttempted=false;
  try {
    await client.query(commit?'BEGIN ISOLATION LEVEL SERIALIZABLE':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open=true;
    await client.query("SET LOCAL statement_timeout='60s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    if(commit){
      await client.query("SELECT pg_advisory_xact_lock(hashtext('traceflow-qa-industrial-admin'))");
      for(const {table} of MASTER_DATA_TABLES) await client.query(`LOCK TABLE public."${table}" IN SHARE MODE`);
      await client.query('LOCK TABLE public.extruder_queues IN SHARE MODE');
      await client.query('LOCK TABLE public.process_preparations, public.traceable_items, public.qr_codes IN SHARE MODE');
    }
    const before=await assertLiveV5(client,env,parent,{exactAcl:true});
    const refs=await references(client,parent,catalog,machineCode,commit);
    await require('./industrial-run06-fixture-extension.v3.seed.cjs').assertInsertSchema(client);
    if(!commit){await client.query('ROLLBACK');open=false;return {verified:true,committed:false,guards:60,references:refs,deltas:v6.DELTAS};}
    const inserted=await insertFixture(client,catalog,refs);
    const after=await v2seed.snapshot(client,baseline);
    v6.assertTransition(before,after,inserted);
    await guards(client); await admin.assertTarget(client,env);
    const snapshots=s=>({historicalV2:s.historicalV2,operationalV3:s.operationalV3});
    const doc=require('./industrial-certification-baseline-extension.v3.cjs').sealExtension({format:'traceflow-extruder-fixture-extension',version:6,status:'SEALED',parentFileSha256:parent.fileSha256,
      target:{...TARGET_IDENTITY,instanceId:env.DB_TEST_INSTANCE_ID},catalog,references:refs,inserted,scenario:v6.scenarioFor(catalog,inserted,refs),before:snapshots(before),after:snapshots(after),
      guards:{before:60,after:60},transaction:{isolation:'SERIALIZABLE',insertOnly:true,existingRowsChanged:false},createdAt:new Date().toISOString()});
    v6.assertDocument(doc,parent,env.DB_TEST_INSTANCE_ID);
    writeOnce(pending,JSON.stringify(doc,null,2)+'\n'); pendingCreated=true;
    commitAttempted=true; await client.query('COMMIT');open=false;
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');open=true;
    await admin.assertTarget(client,env); await guards(client);
    const verified=await v2seed.snapshot(client,baseline);
    check(require('./industrial-certification-baseline-extension.v3.cjs').canonicalJson(snapshots(verified))===require('./industrial-certification-baseline-extension.v3.cjs').canonicalJson(snapshots(after)),'postcommit fingerprint differs.');
    await client.query('ROLLBACK');open=false;
    fs.linkSync(pending,final);fs.unlinkSync(pending);
    return {committed:true,guards:60,file:final};
  } catch(error){if(open) await client.query('ROLLBACK').catch(()=>{});if(pendingCreated&&!commitAttempted)fs.unlinkSync(pending);throw error;}
  finally{await client.end().catch(()=>{});}
}
if(require.main===module){
  const [mode,executionKey,machineCode]=process.argv.slice(2);
  check(['--preflight','--commit'].includes(mode)&&process.argv.length===5,'explicit mode, UUID and machine required.');
  provision({commit:mode==='--commit',executionKey,machineCode}).then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e.code||'CHECK_FAILED');process.exitCode=1;});
}
module.exports={provision,references,insertFixture,assertTerminalHistory};
