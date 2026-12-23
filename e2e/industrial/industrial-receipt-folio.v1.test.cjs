'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');

test('receipt folios are deterministic and fit the database column for long namespaces', () => {
  const namespace = 'TFQA-CERT-EXT-V2-' + 'x'.repeat(200);
  const folio = receiptFolio(namespace, 'RUN-07', 1);
  assert.equal(folio, receiptFolio(namespace, 'RUN-07', 1));
  assert.ok(folio.length <= 100);
  assert.notEqual(folio, receiptFolio(namespace, 'RUN-07', 2));
  assert.notEqual(folio, receiptFolio(namespace, 'RUN-06', 1));
  assert.notEqual(folio, receiptFolio(namespace + 'y', 'RUN-07', 1));
});

test('invalid receipt identities fail closed', () => {
  for (const args of [['', 'RUN-07', 1], ['ns', 'RUN-7', 1], ['ns', 'RUN-07', 0], ['ns', 'RUN-07', 100], ['ns', 'RUN-07', 1.5]]) {
    assert.throws(() => receiptFolio(...args), { code: 'RECEIPT_FOLIO_INVALID' });
  }
});
