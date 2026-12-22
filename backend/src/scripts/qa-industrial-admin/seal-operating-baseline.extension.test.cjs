'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const seal = require('./seal-operating-baseline');

test('operating seal creation is allowed only while no v1/v2 extension chain exists', () => {
  let capturedLocalDataDir;
  assert.equal(seal.assertNoExtensionChainBeforeSeal('C:\\protected\\TraceFlow\\qa-industrial', {
    reader({ localDataDir }) {
      capturedLocalDataDir = localDataDir;
      return null;
    },
  }), true);
  assert.equal(capturedLocalDataDir, path.resolve('C:\\protected'));

  for (const chainVersion of [1, 2]) {
    assert.throws(() => seal.assertNoExtensionChainBeforeSeal('C:\\protected\\TraceFlow\\qa-industrial', {
      reader: () => ({ chainVersion }),
    }), { code: 'OPERATING_BASELINE_ALREADY_EXTENDED' });
  }
});

test('a malformed present extension fails closed before operating baseline reseal', () => {
  assert.throws(() => seal.assertNoExtensionChainBeforeSeal('C:\\protected\\TraceFlow\\qa-industrial', {
    reader: () => { throw Object.assign(new Error('invalid write-once extension seal'), { code: 'V2_EXTENSION_SEAL_INVALID' }); },
  }), { code: 'V2_EXTENSION_SEAL_INVALID' });
});
