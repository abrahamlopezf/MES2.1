'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { clearNonBlockingToasts } = require('./industrial-visible-toast-clear.v1.cjs');
function fakePage(types) {
  const queue = [...types], clicks = [];
  return { queue, clicks, locator: () => ({ count: async () => queue.length, first: () => {
    const type = queue[0];
    return { elementHandle: async () => ({ getAttribute: async () => type, isVisible: async () => queue[0] === type,
      $: async () => ({ isVisible: async () => true, click: async () => { clicks.push(type); queue.shift(); }, dispose: async () => {} }),
      waitForElementState: async () => { if (queue[0] === type) queue.shift(); }, dispose: async () => {} }) };
  } }) };
}
test('dismisses informational notifications normally and preserves errors', async () => {
  const page = fakePage(['success', 'info']);
  await clearNonBlockingToasts(page);
  assert.deepEqual(page.clicks, ['success', 'info']);
  assert.equal(page.queue.length, 0);
  const error = fakePage(['error']);
  await assert.rejects(clearNonBlockingToasts(error), { code: 'TOAST_REVIEW_REQUIRED' });
  assert.deepEqual(error.queue, ['error']);
});
