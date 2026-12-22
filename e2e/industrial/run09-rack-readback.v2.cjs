'use strict';
const { readRows } = require('./run09-ui-preconditions.v1.cjs');
function normalizeRackReadback({ queues, ptis, batches, tokenPages }, batchId) {
  if (!Array.isArray(tokenPages)) throw new Error('RUN-09 QR pages missing.');
  const matches = readRows(batches).filter(b => Number(b.id) === Number(batchId));
  if (matches.length !== 1) throw new Error('Exact RUN-09 batch not visible.');
  return { queues: readRows(queues), ptis: readRows(ptis), batch: matches[0], tokens: tokenPages.flatMap(p => readRows(p)) };
}
module.exports = { normalizeRackReadback };
