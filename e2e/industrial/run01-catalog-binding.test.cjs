'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {selectRun01CatalogVersion}=require('./run01-catalog-binding.cjs');
const path=require('node:path');
function sealsThrough(version,{v7Exists=false}={}) {
  return file => {
    if (file.endsWith('.pending')) return false;
    const name=path.basename(file);
    const minimumVersion={
      'industrial-run01-catalog-extension.v5.json':5,
      'industrial-extruder-fixture-extension.v6.json':6,
      'industrial-run12-fixture-extension.v8.json':8,
      'industrial-run04-05-fixture-extension.v7.json':7,
      'industrial-global-approver-baseline-extension.v4.json':4,
    }[name];
    if (name.includes('extension.v7')) return v7Exists;
    if (name.includes('extension.v8')) return version>=8 || v7Exists;
    return minimumVersion != null && version>=minimumVersion;
  };
}
test('RUN01 reads its V5 catalog through sealed V5-V8 parent chains and refuses pending or missing seals',()=>{
  assert.throws(()=>selectRun01CatalogVersion('root',()=>false),{code:'RUN01_CATALOG_REQUIRED'});
  assert.equal(selectRun01CatalogVersion('root',sealsThrough(5)),5);
  assert.equal(selectRun01CatalogVersion('root',sealsThrough(6)),6);
  assert.equal(selectRun01CatalogVersion('root',sealsThrough(8)),8);
  assert.equal(selectRun01CatalogVersion('root',sealsThrough(7,{v7Exists:true})),7);
  assert.throws(()=>selectRun01CatalogVersion('root',f=>f.endsWith('industrial-extruder-fixture-extension.v6.json.pending')),/pending/);
});
