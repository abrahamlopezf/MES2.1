'use strict';
const {createHash}=require('node:crypto');

// Recovery 2 and 3 branch from the recovery-1 journal. Later attempts
// extend the immediately preceding filename, preserving every prior suffix.
function recoveryPaths(recovery1) {
  if (typeof recovery1 !== 'string' || !recovery1.endsWith('.recovery-1.journal.jsonl')) {
    throw Object.assign(new Error('A recovery-1 journal path is required.'), { code:'RUN07_RECOVERY_PATH_INVALID' });
  }
  const extend = (file, n) => file.replace(/\.journal\.jsonl$/, `.recovery-${n}.journal.jsonl`);
  const r2 = extend(recovery1, 2), r3 = extend(recovery1, 3), r4 = extend(r3, 4);
  const r5 = extend(r4, 5), r6 = extend(r5, 6), r7 = extend(r6, 7), r8 = extend(r7, 8), r9 = extend(r8, 9), r10 = extend(r9, 10), r11 = extend(r10, 11), r12 = extend(r11, 12), r13 = extend(r12, 13), r14 = extend(r13, 14), r15 = extend(r14, 15);
  // Keep the existing journal names intact. Hash the complete intended path
  // for the new journal to avoid Windows path length limits and distinguish
  // separate runs even when their recovery suffixes are identical.
  const intended=extend(r15,16), separator=Math.max(intended.lastIndexOf('/'),intended.lastIndexOf('\\'));
  const digest=createHash('sha256').update(intended,'utf8').digest('hex');
  const r16=`${intended.slice(0,separator+1)}run07-recovery-16.${digest}.journal.jsonl`;
  const r17Hash=createHash('sha256').update(extend(r16,17),'utf8').digest('hex');
  const r17=`${intended.slice(0,separator+1)}run07-recovery-17.${r17Hash}.journal.jsonl`;
  const r18Hash=createHash('sha256').update(extend(r17,18),'utf8').digest('hex');
  const r18=`${intended.slice(0,separator+1)}run07-recovery-18.${r18Hash}.journal.jsonl`;
  const r19Hash=createHash('sha256').update(extend(r18,19),'utf8').digest('hex');
  const r19=`${intended.slice(0,separator+1)}run07-recovery-19.${r19Hash}.journal.jsonl`;
  const r20Hash=createHash('sha256').update(extend(r19,20),'utf8').digest('hex');
  const r20=`${intended.slice(0,separator+1)}run07-recovery-20.${r20Hash}.journal.jsonl`;
  if ([r16,r17,r18,r19,r20].some(p=>p.length>=260)) throw Object.assign(new Error('Compact recovery path exceeds Windows path limits.'), {code:'RUN07_RECOVERY_PATH_INVALID'});
  return { 2:r2, 3:r3, 4:r4, 5:r5, 6:r6, 7:r7, 8:r8, 9:r9, 10:r10, 11:r11, 12:r12, 13:r13, 14:r14, 15:r15, 16:r16, 17:r17, 18:r18, 19:r19, 20:r20 };
}
module.exports = { recoveryPaths };
