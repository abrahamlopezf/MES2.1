'use strict';
const {isDeepStrictEqual}=require('node:util');
const REQUIRED=[
  'TRACEFLOW_RUN07_PREP_VISIBLE','TRACEFLOW_RUN07_REVIEWED','TRACEFLOW_RUN07_RESUME_PREFLIGHT',
  'TRACEFLOW_RUN07_RESUME_VERIFIED_BATCHES','TRACEFLOW_RUN07_RECOVER_COMMITTED_RECEIPT','TRACEFLOW_RUN07_RECOVER_FAILED_FOLIO',
  'TRACEFLOW_RUN07_RESUME_FULFILLED_ORDER','TRACEFLOW_RUN07_RESUME_PRE_MIX','TRACEFLOW_RUN07_RESUME_PRE_MIX_INPUT',
  'TRACEFLOW_RUN07_RESUME_PRE_MIX_SCANNER','TRACEFLOW_RUN07_RESUME_PRE_MIX_QR','TRACEFLOW_RUN07_RECOVER_FAILED_MIX',
  'TRACEFLOW_RUN07_RESUME_PERSISTED_SOURCE_MIX','TRACEFLOW_RUN07_RESUME_SOURCE_ACTIVATION',
  'TRACEFLOW_RUN07_RESUME_FAILED_SOURCE_ACTIVATION','TRACEFLOW_RUN07_RESUME_PREPARED_PAIR',
  'TRACEFLOW_RUN07_RESUME_FAILED_RACK','TRACEFLOW_RUN07_RESUME_PERSISTED_RACK','TRACEFLOW_RUN07_RESUME_PERSISTED_INGRESS'
];
function fail(code,message) { throw Object.assign(new Error(message),{code}); }
function assertReadOnlyEnvironment(env) {
  if (env.TRACEFLOW_RUN07_READONLY !== '1') fail('RUN07_READONLY_GATE','Explicit read-only mode is required.');
  const missing=REQUIRED.filter(k=>env[k]!=='1');
  if (missing.length || env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE!=='RUN-07')
    fail('RUN07_READONLY_GATE','Complete linked recovery flags and the exclusive RUN-07 lease are required.');
}
function assertSealMode(env) {
  if (env.TRACEFLOW_RUN07_SEAL_READBACK==='1' && env.TRACEFLOW_RUN07_READONLY!=='1')
    fail('RUN07_READONLY_GATE','Binding sealing requires the explicit read-only recovery mode.');
  return env.TRACEFLOW_RUN07_SEAL_READBACK==='1';
}
function requestAllowed({url,method},api,loginOpen) {
  let parsed;
  try { parsed=new URL(url); } catch { return false; }
  if (![api,'http://127.0.0.1:5174'].includes(parsed.origin)) return false;
  if (['GET','HEAD','OPTIONS'].includes(method)) return true;
  return Boolean(loginOpen && method==='POST' && parsed.origin===api && parsed.pathname==='/api/auth/login' && !parsed.search);
}
function assertExistingIngressJournal({journal,previousBytesHash,initialEvent,pair,ingress}) {
  const events=journal?.events;
  if (!Array.isArray(events) || events.length!==3) fail('RUN07_READONLY_JOURNAL','Expected exactly three recovery-20 events.');
  const [header,prepared,verified]=events;
  const {timestamp,resumedFromSha256,preparedPairProof,ingressProof,...identity}=header;
  const {timestamp:ignored,...expected}=initialEvent;
  const ids=ingress.productionEntries.map(e=>Number(e.id));
  const rackIds=ingress.racks.map(r=>Number(r.rackId));
  const expectedPrepared={event:'PREPARED_PAIR_READBACK_VERIFIED',sourceQueueId:pair.sourceQueueId,
    targetQueueId:pair.targetQueueId,activationEventId:pair.activationEventId};
  const expectedVerified={event:'PERSISTED_READBACK_VERIFIED',operation:'RACK_INGRESS',queueId:ingress.queueId,
    productionEntryIds:ids,scrapId:ingress.scrapId,goodKg:180,estimatedScrapKg:10,remainingKg:60};
  const {rackIds:recordedRackIds,...otherVerified}=verified;
  if (header.event!=='PREFLIGHT_VERIFIED' || !Number.isFinite(Date.parse(timestamp)) || resumedFromSha256!==previousBytesHash ||
      !isDeepStrictEqual(identity,expected) || !isDeepStrictEqual(preparedPairProof,pair) || !isDeepStrictEqual(ingressProof,ingress) ||
      !isDeepStrictEqual(prepared,expectedPrepared) || !isDeepStrictEqual(otherVerified,expectedVerified) ||
      !Array.isArray(recordedRackIds) || !isDeepStrictEqual(recordedRackIds.map(Number).sort(),rackIds.sort()))
    fail('RUN07_READONLY_JOURNAL','Recovery-20 identity, hashes, or persisted evidence differ.');
  return true;
}
function safeFailure(error,stage) {
  const code=typeof error?.code==='string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'UNCLASSIFIED';
  const name=['Error','TypeError','ReferenceError','RangeError','SyntaxError','AssertionError'].includes(error?.name) ? error.name : 'Error';
  const locations=String(error?.stack||'').split(/\r?\n/).slice(1).flatMap(line=>{
    if (!/[\\/](?:e2e[\\/]industrial|backend[\\/]src)[\\/]/i.test(line)) return [];
    const match=line.match(/[\\/]([A-Za-z0-9_.-]+\.(?:cjs|mjs|js|ts)):(\d+):(\d+)\)?$/);
    return match ? [`${match[1]}:${match[2]}:${match[3]}`] : [];
  }).slice(0,3);
  const raw=code.startsWith('RUN07_') || code.startsWith('INDUSTRIAL_') ||
    /^Cannot (read properties|set properties|convert undefined or null)/.test(String(error?.message||'')) ?
    String(error?.message||'Unknown error') : 'Unclassified failure; inspect the local test stack without credentials.';
  const message=raw.replace(/Bearer\s+\S+/gi,'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,'[REDACTED]')
    .replace(/(password|token|secret|authorization|credential)(\s*[:=]\s*)\S+/gi,'$1$2[REDACTED]')
    .replace(/postgres(?:ql)?:\/\/\S+/gi,'[REDACTED]').slice(0,350);
  const location=locations.length ? ' ['+locations.join(' <- ')+']' : '';
  return Object.assign(new Error('RUN-07 read-only '+stage+' ('+code+', '+name+')'+location+': '+message),{code});
}
module.exports={assertReadOnlyEnvironment,assertSealMode,requestAllowed,assertExistingIngressJournal,safeFailure};
