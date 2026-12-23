'use strict';
const {resolveIndustrialBaselineVersion}=require('./industrial-global-setup.cjs');
const v5=require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');
const v6=require('../../backend/src/scripts/qa-industrial-admin/industrial-extruder-fixture-extension.v6.cjs');
const v7=require('../../backend/src/scripts/qa-industrial-admin/industrial-run04-05-fixture-extension.v7.cjs');
const v8=require('../../backend/src/scripts/qa-industrial-admin/industrial-run12-fixture-extension.v8.cjs');
function selectRun01CatalogVersion(localDataDir, exists) {
  const version=resolveIndustrialBaselineVersion(localDataDir,exists);
  if([5,6,7,8].includes(version)) return version;
  throw Object.assign(new Error('RUN-01 requires a sealed V5 catalog in its verified V5-V8 parent chain.'),{code:'RUN01_CATALOG_REQUIRED'});
}
function readRun01Catalog(options) {
  const version=selectRun01CatalogVersion(options?.localDataDir);
  if(version===6) return v6.readV6(options);
  if(version===8) {
    const current=v8.readV8(options), catalog=current.parent?.parent;
    if(catalog?.document?.version!==5 || !/^[a-f0-9]{64}$/i.test(String(catalog.fileSha256||''))) {
      throw Object.assign(new Error('RUN-01 V5 catalog is not an ancestor of the verified V8 extension.'),{code:'RUN01_CATALOG_ANCESTRY_INVALID'});
    }
    return catalog;
  }
  if(version===7) {
    const current=v7.readV7(options), catalog=current.parent?.parent?.parent;
    if(catalog?.document?.version!==5 || !/^[a-f0-9]{64}$/i.test(String(catalog.fileSha256||''))) {
      throw Object.assign(new Error('RUN-01 V5 catalog is not an ancestor of the verified V7 extension.'),{code:'RUN01_CATALOG_ANCESTRY_INVALID'});
    }
    return catalog;
  }
  return v5.readV5(options);
}
module.exports={readRun01Catalog,selectRun01CatalogVersion};
