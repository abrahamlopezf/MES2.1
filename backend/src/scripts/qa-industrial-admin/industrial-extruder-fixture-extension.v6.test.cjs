'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const v6=require('./industrial-extruder-fixture-extension.v6.cjs');
const {getClientFormulaKind}=require('../../modules/extrusion/services/formulaMachinePolicy');
const {insertFixture,assertTerminalHistory,references}=require('./prepare-extruder-fixture-extension.v6.cjs');
const key='a7c185ec-d14f-4a8d-970b-6ba15412c2d1';
test('fixture is deterministic, independent and uses the matrix policy',()=>{
  const c=v6.buildCatalog(key);
  assert.deepEqual(c,v6.buildCatalog(key));
  assert.equal(c.materials.length,6);
  assert.equal(c.materials.reduce((n,m)=>n+m.quantity,0),500);
  assert.equal(c.materials.reduce((n,m)=>n+m.percentage,0),100);
  assert.equal(new Set(c.materials.map(m=>m.internalCode)).size,6);
  assert.equal(getClientFormulaKind(c.formulaCode),null);
  assert.deepEqual(Object.keys(v6.DELTAS).sort(),['material_codes','materials','formulas','formula_ingredients','extrusoras_formulas','pti_products','production_boms','production_bom_items','looms'].sort());
  assert.throws(()=>v6.buildCatalog('invalid'));
});

test('planner emits only the exact insert set with bound parameters',async()=>{
  const calls=[];
  const client={query:async(sql,params)=>{calls.push({sql,params});return {rowCount:1,rows:[{id:calls.length}]};}};
  const rows=await insertFixture(client,v6.buildCatalog(key),{familyId:1,unitId:2,subareaId:4,extruderId:3,machineNumber:5,ptiDestination:'TELARES_ROLLO'});
  for(const [table,count] of Object.entries(v6.DELTAS)) assert.equal(rows[table].length,count);
  for(const {sql,params} of calls){
    assert.match(sql,/^INSERT INTO public\.[a-z_]+/);
    assert.equal(Math.max(...[...sql.matchAll(/\$(\d+)/g)].map(m=>Number(m[1]))),params.length);
  }
});

test('only EXT-05 with compatible PTI destination is accepted',async()=>{
  const parent={document:{references:{familyId:1,unitId:2,subareaId:4}}}, catalog=v6.buildCatalog(key);
  const client={query:async(sql)=>{
    if(sql.includes('FROM public.extruders')) return {rowCount:1,rows:[{id:5,code:'EXT-05',machine_number:5,is_active:true,status:'ACTIVE',telares_subarea_code:'TELARES_ROLLO'}]};
    if(sql.includes('FROM public.material_families')) return {rowCount:1,rows:[{id:1,is_active:true}]};
    if(sql.includes('FROM public.material_units')) return {rowCount:1,rows:[{id:2,code:'KG',is_active:true}]};
    if(sql.includes('FROM public.subareas')) return {rowCount:1,rows:[{id:4,nomenclature:'TR',is_active:true}]};
    return {rowCount:0,rows:[]};
  }};
  assert.equal((await references(client,parent,catalog,'EXT-05')).ptiDestination,'TELARES_ROLLO');
  await assert.rejects(references(client,parent,catalog,'EXT-01'),{code:'EXTRUDER_V6_BLOCKED'});
});

test('document rejects unsealed or wrong target metadata',()=>{
  assert.throws(()=>v6.assertDocument({version:6,status:'SEALED'}, {fileSha256:'a'.repeat(64)},key),{code:'EXTRUDER_V6_BLOCKED'});
});

test('terminal history requires zero preparation and traced container balances across all shifts',()=>{
  const row={status:'COMPLETADA',preparation_id:1,remaining_quantity_kg:'0.000',traceable_id:2,quantity_current:'0.000',traceable_status:'CONSUMIDO'};
  assert.doesNotThrow(()=>assertTerminalHistory([]));
  assert.doesNotThrow(()=>assertTerminalHistory([row,{...row,status:'CANCELADA',traceable_status:'CANCELADO'}]));
  for(const status of ['ACTIVA','EN_ESPERA','PAUSADA',null]) assert.throws(()=>assertTerminalHistory([{...row,status}]));
  for(const patch of [{remaining_quantity_kg:'0.001'},{quantity_current:'1'},{traceable_id:null},{preparation_id:null},{traceable_status:'DISPONIBLE'}])
    assert.throws(()=>assertTerminalHistory([{...row,...patch}]));
});

test('row hash transition rejects changes to existing rows',()=>{
  const v3=require('./industrial-certification-baseline-extension.v3.cjs');
  const {MASTER_DATA_TABLES}=require('../master-data-fingerprint');
  const inserted=Object.fromEntries(Object.entries(v6.DELTAS).map(([t,n])=>[t,Array.from({length:n},(_,i)=>({id:i+1}))]));
  const make=(version,after)=>{const tables=MASTER_DATA_TABLES.map(t=>{const rows=after?inserted[t.table]||[]:[];
    const cols=version===2?['id']:(t.immutableCols||t.protectedColumns);
    return {table:t.table,protectedColumns:cols,rowCount:rows.length,sha256:'a'.repeat(64),rowHashes:rows.map(r=>v3.hashTableProjection(r,cols)).sort()};});
    return {fingerprintVersion:version,masterTablesEvaluated:tables.length,tables,totalMasterRows:tables.reduce((n,t)=>n+t.rowCount,0),globalMasterDataSha256:'b'.repeat(64)};};
  const before={historicalV2:make(2,false),operationalV3:make(3,false)}, after={historicalV2:make(2,true),operationalV3:make(3,true)};
  v6.assertTransition(before,after,inserted);
  after.operationalV3.tables.find(t=>t.table==='materials').rowHashes[0]='c'.repeat(64);
  assert.throws(()=>v6.assertTransition(before,after,inserted),{code:'EXTRUDER_V6_BLOCKED'});
});
