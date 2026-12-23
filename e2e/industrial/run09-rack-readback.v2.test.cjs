'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeRackReadback } = require('./run09-rack-readback.v2.cjs');
const { assertPriorRackJournal } = require('./run09-rack-retry-proof.v2.cjs');
test('normalizes paginated and array API collections without accepting duplicate batches', () => {
  const values = { queues: [{ machine: { id: 1 } }], ptis: { items: [{ id: 2 }] },
    batches: { items: [{ id: 3 }] }, tokenPages: [{ items: [{ id: 4 }] }, [{ id: 5 }]] };
  const result = normalizeRackReadback(values, 3);
  assert.equal(result.batch.id, 3);
  assert.deepEqual(result.tokens.map(x => x.id), [4, 5]);
  assert.throws(() => normalizeRackReadback({ ...values, batches: { items: [{ id: 3 }, { id: 3 }] } }, 3));
  assert.throws(() => normalizeRackReadback({ ...values, tokenPages: [{}] }, 3));
});
test('rejects unreviewed or potentially dispatched prior journals', () => {
  const expected = { namespace: 'namespace', instanceId: 'instance', chainSha256: 'chain' };
  const raw = JSON.stringify({ event: 'RUN_STARTED', ...expected }) + '\n';
  assert.throws(() => assertPriorRackJournal(raw, expected), { code: 'RUN09_RACK_RETRY_INVALID' });
  assert.throws(() => assertPriorRackJournal(raw + JSON.stringify({ event: 'UI_DISPATCH_ARMED' }), expected));
});
