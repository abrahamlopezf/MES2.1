'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash}=require('node:crypto');
const { recoveryPaths } = require('./run07-recovery-paths.v1.cjs');

test('reader and writer use identical branched and chained recovery paths', () => {
  const r1 = 'C:\\protected\\run07.resume-42.recovery-1.journal.jsonl';
  const paths = recoveryPaths(r1);
  const r2 = r1.replace(/\.journal\.jsonl$/, '.recovery-2.journal.jsonl');
  const r3 = r1.replace(/\.journal\.jsonl$/, '.recovery-3.journal.jsonl');
  const r4 = r3.replace(/\.journal\.jsonl$/, '.recovery-4.journal.jsonl');
  const r5 = r4.replace(/\.journal\.jsonl$/, '.recovery-5.journal.jsonl');
  const r6 = r5.replace(/\.journal\.jsonl$/, '.recovery-6.journal.jsonl');
  const r7 = r6.replace(/\.journal\.jsonl$/, '.recovery-7.journal.jsonl');
  const r8 = r7.replace(/\.journal\.jsonl$/, '.recovery-8.journal.jsonl');
  const r9 = r8.replace(/\.journal\.jsonl$/, '.recovery-9.journal.jsonl');
  const r10 = r9.replace(/\.journal\.jsonl$/, '.recovery-10.journal.jsonl');
  const r11 = r10.replace(/\.journal\.jsonl$/, '.recovery-11.journal.jsonl');
  const r12 = r11.replace(/\.journal\.jsonl$/, '.recovery-12.journal.jsonl');
  const r13 = r12.replace(/\.journal\.jsonl$/, '.recovery-13.journal.jsonl');
  const r14 = r13.replace(/\.journal\.jsonl$/, '.recovery-14.journal.jsonl');
  const r15 = r14.replace(/\.journal\.jsonl$/, '.recovery-15.journal.jsonl');
  const intended16=r15.replace(/\.journal\.jsonl$/, '.recovery-16.journal.jsonl');
  const digest=createHash('sha256').update(intended16,'utf8').digest('hex');
  const r16=`C:\\protected\\run07-recovery-16.${digest}.journal.jsonl`;
  const digest17=createHash('sha256').update(r16.replace(/\.journal\.jsonl$/,'.recovery-17.journal.jsonl'),'utf8').digest('hex');
  const r17=`C:\\protected\\run07-recovery-17.${digest17}.journal.jsonl`;
  const digest18=createHash('sha256').update(r17.replace(/\.journal\.jsonl$/,'.recovery-18.journal.jsonl'),'utf8').digest('hex');
  const r18=`C:\\protected\\run07-recovery-18.${digest18}.journal.jsonl`;
  const digest19=createHash('sha256').update(r18.replace(/\.journal\.jsonl$/,'.recovery-19.journal.jsonl'),'utf8').digest('hex');
  const r19=`C:\\protected\\run07-recovery-19.${digest19}.journal.jsonl`;
  const digest20=createHash('sha256').update(r19.replace(/\.journal\.jsonl$/,'.recovery-20.journal.jsonl'),'utf8').digest('hex');
  const r20=`C:\\protected\\run07-recovery-20.${digest20}.journal.jsonl`;
  assert.deepEqual(paths, { 2:r2, 3:r3, 4:r4, 5:r5, 6:r6, 7:r7, 8:r8, 9:r9, 10:r10, 11:r11, 12:r12, 13:r13, 14:r14, 15:r15, 16:r16, 17:r17, 18:r18, 19:r19, 20:r20 });
  assert.ok(paths[7].endsWith('.recovery-1.recovery-3.recovery-4.recovery-5.recovery-6.recovery-7.journal.jsonl'));
});

test('new paths are compact and distinct for long Windows paths',()=>{
  const root='C:\\Users\\maicr\\AppData\\Local\\TraceFlow\\qa-industrial\\';
  const base=`${root}run07-production-change-prep.v5.${'a'.repeat(64)}.resume-123.recovery-1.journal.jsonl`;
  const paths=recoveryPaths(base), intended=paths[15].replace(/\.journal\.jsonl$/,'.recovery-16.journal.jsonl');
  assert.ok(intended.length>=260); assert.ok(paths[16].length<260);
  assert.ok(paths[17].length<260); assert.ok(paths[18].length<260); assert.ok(paths[19].length<260); assert.ok(paths[20].length<260); assert.notEqual(paths[16],paths[17]); assert.notEqual(paths[17],paths[18]); assert.notEqual(paths[18],paths[19]); assert.notEqual(paths[19],paths[20]);
  assert.equal(recoveryPaths(base)[16],paths[16]);
  assert.notEqual(recoveryPaths(base.replace('a'.repeat(64),'b'.repeat(64)))[16],paths[16]);
  assert.notEqual(recoveryPaths(base.replace('maicr','other'))[16],paths[16]);
  assert.throws(()=>recoveryPaths(`C:\\${'x'.repeat(220)}\\run07.recovery-1.journal.jsonl`),{code:'RUN07_RECOVERY_PATH_INVALID'});
});
test('rejects paths without the exact recovery-1 suffix', () => {
  for (const value of [null, '', 'run07.journal.jsonl', 'run07.recovery-10.journal.jsonl']) {
    assert.throws(() => recoveryPaths(value), { code:'RUN07_RECOVERY_PATH_INVALID' });
  }
});
