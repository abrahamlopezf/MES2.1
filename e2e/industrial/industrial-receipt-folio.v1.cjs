'use strict';
const { createHash } = require('node:crypto');

// The full namespace remains in receipt notes. The lot folio is bounded by
// lotes.folio (varchar(100)) and stable across attempts for the same receipt.
function receiptFolio(namespace, runId, index) {
  if (typeof namespace !== 'string' || !namespace.trim() || !/^RUN-\d{2}$/.test(String(runId)) ||
      !Number.isSafeInteger(index) || index < 1 || index > 99) {
    throw Object.assign(new Error('A run namespace and receipt index are required.'), { code: 'RECEIPT_FOLIO_INVALID' });
  }
  const digest = createHash('sha256').update(`${runId}\n${namespace}`, 'utf8').digest('hex').slice(0, 32);
  return `TEST_ONLY-${runId}-RECEIPT-${digest}-${String(index).padStart(2, '0')}`;
}
module.exports = { receiptFolio };
