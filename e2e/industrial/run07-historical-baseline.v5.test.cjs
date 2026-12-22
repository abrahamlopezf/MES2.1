'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const run07=require('./run07-production-change.visible.v5.cjs');
test('historical baseline comes from the sealed parent, never the post-extension snapshot',()=>{
  const original={fingerprintVersion:2,totalMasterRows:187,globalMasterDataSha256:run07.HISTORICAL_BASELINE_SHA256};
  const after={fingerprintVersion:2,totalMasterRows:2155,globalMasterDataSha256:'d'.repeat(64)};
  const document={extensionEvidence:{historicalV2:{after}},parentSeal:{document:{extensionEvidence:{priorHistoricalBaseline:original}}}};
  assert.equal(run07.historicalBaseline(document),original);
  assert.equal(run07.historicalBaseline({extensionEvidence:{historicalV2:{after}}}),undefined);
  const direct={...original,totalMasterRows:188};
  assert.equal(run07.historicalBaseline({...document,extensionEvidence:{...document.extensionEvidence,priorHistoricalBaseline:direct}}),direct);
});
test('current v5 reference binds the verified scenario ancestry and operational fingerprint',()=>{
  const {sealExtension}=require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v3.cjs');
  const id='a12ef234-5678-4abc-8def-0123456789ab',chain={fileSha256:'a'.repeat(64)};
  const doc={format:'traceflow-industrial-run01-catalog-extension',version:5,status:'SEALED',target:{instanceId:id},
    guards:{before:60,after:60},after:{operationalV3:{fingerprintVersion:3,totalMasterRows:2180,globalMasterDataSha256:'c'.repeat(64)}}};
  const seal={document:sealExtension(doc),fileSha256:'b'.repeat(64),parent:{parent:chain}};
  assert.equal(run07.operationalSealReference(seal,chain,id).globalMasterDataSha256,'c'.repeat(64));
  for(const bad of [{...seal,parent:{parent:{fileSha256:'d'.repeat(64)}}},{...seal,fileSha256:'invalid'},
    {...seal,document:{...seal.document,status:'PENDING'}},{...seal,document:sealExtension({...doc,guards:{before:59,after:60}})}]) {
    assert.throws(()=>run07.operationalSealReference(bad,chain,id),{code:'RUN07_OPERATING_SEAL_INVALID'});
  }
});
