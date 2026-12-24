'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runSecurityScan } = require('./security-check');

test('security scanner still detects an embedded password assignment', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-security-check-'));
  try {
    const fieldName = ['pass', 'word'].join('');
    const syntheticValue = 'synthetic_test_value_9284';
    fs.writeFileSync(
      path.join(root, 'fixture.js'),
      `const ${fieldName} = "${syntheticValue}";\n`,
      'utf8',
    );

    const result = runSecurityScan(root);
    assert.equal(result.findingsCount, 1);
    assert.deepEqual(
      result.findings.map(({ file, line, ruleId }) => ({ file, line, ruleId })),
      [{ file: 'fixture.js', line: 1, ruleId: 'HARDCODED_PASSWORD_LITERAL' }],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('security scanner detects private keys and platform tokens', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-security-check-'));
  try {
    const pemHeader = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
    const ghToken = ['ghp_', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('');
    const rndToken = ['rnd_', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('');
    fs.writeFileSync(
      path.join(root, 'leaks.txt'),
      `${pemHeader}\n${ghToken}\n${rndToken}\n`,
      'utf8',
    );

    const result = runSecurityScan(root);
    assert.deepEqual(
      result.findings.map(({ file, line, ruleId }) => ({ file, line, ruleId })),
      [
        { file: 'leaks.txt', line: 1, ruleId: 'PRIVATE_KEY_MATERIAL' },
        { file: 'leaks.txt', line: 2, ruleId: 'GITHUB_TOKEN_LITERAL' },
        { file: 'leaks.txt', line: 3, ruleId: 'RENDER_API_KEY_LITERAL' },
      ],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
