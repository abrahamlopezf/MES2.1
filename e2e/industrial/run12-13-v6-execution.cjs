'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const v6 = require('../../backend/src/scripts/qa-industrial-admin/industrial-extruder-fixture-extension.v6.cjs');
const setup = require('./industrial-global-setup.v6.cjs');
const h = require('./run06-visible-preparation-helpers.v1.cjs');
const scrap = require('./run12-13-scrap.v6.cjs');
const { readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { resolveMixPlan } = require('./run12-13-v6-contract.cjs');
function check(ok, message) { if (!ok) throw Object.assign(new Error(`RUN12/13 V6: ${message}`), { code: 'RUN12_13_V6_GATE' }); }
function context(runId) {
  check(['RUN-12','RUN-13'].includes(runId) && process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE === runId &&
    process.env.TRACEFLOW_RUN12_13_V6_REVIEWED === '1', 'reviewed exclusive lease required');
  h.assertProtectedStore();
  const localDataDir = process.env.LOCALAPPDATA, root = fs.realpathSync(path.join(localDataDir,'TraceFlow','qa-industrial'));
  const instanceId = readIndustrialExpectedInstanceId(localDataDir), chain = v6.readV6({ localDataDir, expectedInstanceId: instanceId });
  const plan = resolveMixPlan(chain, runId);
  const otherRun = runId === 'RUN-12' ? 'run-13' : 'run-12';
  const otherPrep = path.join(root, `${otherRun}-v6.prep.jsonl`);
  if (fs.existsSync(otherPrep)) {
    const first = JSON.parse(read(otherPrep,root).toString('utf8').split(/\r?\n/)[0]);
    check(first.event === 'PREPARATION_STARTED' && first.executionKey && first.executionKey !== plan.executionKey,
      'each run requires a distinct execution UUID');
  }
  const prefix = path.join(root, `${runId.toLowerCase()}-v6`);
  return { root, instanceId, chain, plan, bindingFile: prefix+'.binding.json', prepFile: prefix+'.prep.jsonl', execFile: prefix+'.exec.jsonl' };
}
function read(file, root) {
  const st=fs.lstatSync(file), real=fs.realpathSync(file);
  check(st.isFile() && !st.isSymbolicLink() && path.dirname(real) === root, 'invalid protected file');
  return fs.readFileSync(real);
}
function writeOnce(file, bytes, root) {
  check(path.dirname(file)===root, 'invalid output location');
  const fd=fs.openSync(file,'wx',0o600);
  try {fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
  check(read(file,root).equals(Buffer.from(bytes)), 'write readback failed');
}
function journal(file, root) {
  let started=false;
  return { append(event) {
    const line=Buffer.from(JSON.stringify({ timestamp:new Date().toISOString(), ...event })+'\n');
    if (!started) { writeOnce(file,line,root); started=true; return; }
    read(file,root); const fd=fs.openSync(file,'a');
    try {fs.writeFileSync(fd,line);fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
  }, seal() { if (!started) return; const hash=crypto.createHash('sha256').update(read(file,root)).digest('hex');
    writeOnce(file+'.sha256',Buffer.from(hash+'\n'),root); } };
}
async function postFailureGate(j) {
  try { await setup(); j.append({event:'POST_GUARDS_AND_FINGERPRINT_VERIFIED',guards:60}); }
  catch (error) { j.append({event:'POST_GATE_FAILED',code:error.code||'PREFLIGHT_FAILED'}); }
  j.seal();
}
async function prepareProtectedScenario({ runId, adminPage, processPage, stockPage, approver }) {
  const ctx=context(runId);
  check(![ctx.bindingFile,ctx.prepFile,ctx.execFile].some(f=>fs.existsSync(f)), 'prior artifacts require review');
  await setup();
  const j=journal(ctx.prepFile,ctx.root);
  j.append({event:'PREPARATION_STARTED',runId,executionKey:ctx.plan.executionKey,chainFileSha256:ctx.chain.fileSha256,guards:60});
  try {
    const {prepareMixThroughVisibleUi}=require('./run12-13-mix-preparation.v6.cjs');
    const prepared=await prepareMixThroughVisibleUi({runId,chain:ctx.chain,expectedInstanceId:ctx.instanceId,
      adminPage,processPage,stockPage,approver,journal:event=>j.append({runId,...event})});
    await setup();
    const binding=scrap.sealPreparedBinding(prepared,ctx.chain,ctx.instanceId);
    writeOnce(ctx.bindingFile,Buffer.from(JSON.stringify(binding,null,2)+'\n'),ctx.root);
    j.append({event:'PREPARATION_SEALED',runId,guards:60}); j.seal();
  } catch(error) {j.append({event:'PREPARATION_INCOMPLETE_NO_RETRY',code:error.code||'FAILED'});await postFailureGate(j);throw error;}
}
async function executeProtectedScenario({runId,page}) {
  const ctx=context(runId), release=h.acquireWriteLock();
  try {
    const binding=JSON.parse(read(ctx.bindingFile,ctx.root));
    check(binding.executionKey===ctx.plan.executionKey && binding.runId===runId && !fs.existsSync(ctx.execFile), 'binding or execution collision');
    scrap.assertBinding(binding,ctx.chain,ctx.instanceId);
    await setup();
    const j=journal(ctx.execFile,ctx.root);
    try {
      const result=await scrap.performScenario({api:scrap.createSessionClient(page,binding),binding,chain:ctx.chain,
        expectedInstanceId:ctx.instanceId,journal:event=>j.append({runId,chainFileSha256:ctx.chain.fileSha256,...event})});
      await setup(); j.append({event:'POST_GUARDS_AND_FINGERPRINT_VERIFIED',guards:60});j.seal();return result;
    } catch(error) {j.append({event:'EXECUTION_INCOMPLETE_NO_RETRY',code:error.code||'FAILED'});await postFailureGate(j);throw error;}
  } finally {release();}
}
module.exports={prepareProtectedScenario,executeProtectedScenario};
