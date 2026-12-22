'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveIndustrialBaselineVersion } = require('./industrial-global-setup.cjs');

test('industrial baseline selection fails closed on an unresolved transition', () => {
  assert.equal(resolveIndustrialBaselineVersion('protected-root', () => false), 3);
  assert.equal(resolveIndustrialBaselineVersion('protected-root', (file) => file.endsWith('industrial-global-approver-baseline-extension.v4.json')), 4);
  assert.equal(resolveIndustrialBaselineVersion('protected-root', (file) => !file.endsWith('.pending') && !file.includes('extension.v6.')), 5);
  assert.equal(resolveIndustrialBaselineVersion('protected-root', (file) => !file.endsWith('.pending')), 6);
  assert.throws(() => resolveIndustrialBaselineVersion('protected-root', file => file.endsWith('extension.v6.json')), /v5 and v4/);
  assert.throws(() => resolveIndustrialBaselineVersion('protected-root', file => file.endsWith('extension.v6.json.pending')), /pending/);
  assert.throws(() => resolveIndustrialBaselineVersion('protected-root', (file) => file.endsWith('industrial-run01-catalog-extension.v5.json')), /v4 parent/);
  assert.throws(() => resolveIndustrialBaselineVersion('protected-root', (file) => file.endsWith('.pending')), /pending/);
  assert.throws(() => resolveIndustrialBaselineVersion('', () => false), /LOCALAPPDATA/);
});
