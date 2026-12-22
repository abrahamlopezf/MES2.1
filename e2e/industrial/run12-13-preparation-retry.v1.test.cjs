'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { verifyUnwrittenPreparationJournal } = require('./run12-13-scrap.execution.v1.cjs');

const file = 'run-12-scrap-preparation.v1.journal.jsonl';
const chain = 'a'.repeat(64);
const events = [
  { event: 'PREPARATION_STARTED', runId: 'RUN-12', chainFileSha256: chain, guards: 60 },
  { event: 'PREPARATION_INCOMPLETE_NO_RETRY', code: 'PREPARATION_FAILED' },
  { event: 'POST_GUARDS_AND_FINGERPRINT_VERIFIED', guards: 60 },
];
function verify(items, runId = 'RUN-12', chainHash = chain) {
  const bytes = Buffer.from(items.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  return verifyUnwrittenPreparationJournal(bytes, Buffer.from(`${hash}  ${file}\n`), file, runId, chainHash);
}
test('only a sealed pre-dispatch failure can start a separately linked attempt', () => {
  assert.match(verify(events), /^[a-f0-9]{64}$/);
  for (const event of ['QR_BATCH_DISPATCH_ARMED', 'UI_WRITE_DISPATCH_ARMED', 'PREFLIGHT_VERIFIED', 'POST_GATE_FAILED']) {
    assert.throws(() => verify([events[0], { event }, ...events.slice(1)]), { code: 'SCRAP_PRIOR_JOURNAL_HAS_DISPATCH' });
  }
  assert.throws(() => verify(events, 'RUN-13'), { code: 'SCRAP_PRIOR_JOURNAL_HAS_DISPATCH' });
  assert.throws(() => verify(events, 'RUN-12', 'b'.repeat(64)), { code: 'SCRAP_PRIOR_JOURNAL_HAS_DISPATCH' });
  assert.throws(() => verifyUnwrittenPreparationJournal(Buffer.from('x'), Buffer.from('bad'), file, 'RUN-12', chain),
    { code: 'SCRAP_PRIOR_JOURNAL_HASH_INVALID' });
});
