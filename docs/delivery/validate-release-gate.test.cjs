'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { validate } = require('./validate-release-gate.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-gate-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const candidate = 'a'.repeat(40);
  const treeSha256 = 'b'.repeat(64);
  function artifact(file, value) {
    const bytes = Buffer.from(JSON.stringify(value));
    fs.writeFileSync(path.join(root, file), bytes);
    return { file, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }
  const source = artifact('synthetic.json', { synthetic: true });
  function review(purpose, decision) {
    return artifact(`${purpose}.json`, { candidate, treeSha256, purpose, decision, reviewer: 'TEST_ONLY', approvalRef: 'TEST_ONLY', sources: [source] });
  }
  const runs = Array.from({ length: 20 }, (_, n) => {
    const id = `RUN-${String(n + 1).padStart(2, '0')}`;
    return { id, status: 'PASS', review: review(id, 'PASS') };
  });
  runs[7] = {
    id: 'RUN-08',
    status: 'EXCLUDED FROM GATE — NOT CERTIFIED',
    review: review('RUN-08', 'EXCLUDED'),
  };
  runs[13] = {
    id: 'RUN-14',
    status: 'EXCLUDED FROM GATE — NOT CERTIFIED',
    review: review('RUN-14', 'EXCLUDED'),
  };
  const purposes = ['BUILD', 'SECURITY', 'INTEGRATION', 'RBAC_CONCURRENCY', 'QA_IDENTITY_GUARDS_FINGERPRINT', 'CATALOG_DRY_RUN', 'UAT_APPROVAL', 'UAT_ACCEPTANCE', 'PRODUCTION_CHANGE_APPROVAL', 'RECOVERY_READINESS'];
  const reviews = Object.fromEntries(purposes.map(p => [p, review(p, 'APPROVED')]));
  return { root, manifest: { version: 1, candidate, treeSha256, runs, reviews } };
}

test('complete reviewed fixture is eligible for review only', t => {
  const { root, manifest } = fixture(t);
  assert.deepEqual(validate(manifest, root), {
    eligibleForReview: true,
    authorizesDeployment: false,
    requiredRunCount: 18,
    excludedRuns: ['RUN-08', 'RUN-14'],
    errors: [],
  });
});

test('pending run, missing approval and altered evidence fail closed', t => {
  const { root, manifest } = fixture(t);
  manifest.runs[7].status = 'BLOCKED';
  delete manifest.reviews.UAT_APPROVAL;
  fs.writeFileSync(path.join(root, 'synthetic.json'), '{}');
  const result = validate(manifest, root);
  assert.equal(result.eligibleForReview, false);
  assert.ok(result.errors.some(e => e.includes('RUN-08')));
  assert.ok(result.errors.some(e => e.includes('UAT_APPROVAL')));
  assert.ok(result.errors.some(e => e.includes('Huella incorrecta')));
});

test('approved exclusions require their signed-off decisions and cannot masquerade as PASS', t => {
  const { root, manifest } = fixture(t);
  for (const [index, runId] of [[7, 'RUN-08'], [13, 'RUN-14']]) {
    const run = manifest.runs[index];
    const approvedReview = run.review;
    run.review = manifest.runs[0].review;
    let result = validate(manifest, root);
    assert.equal(result.eligibleForReview, false);
    assert.ok(result.errors.some(e => e.includes(runId)));

    run.review = approvedReview;
    run.status = 'PASS';
    result = validate(manifest, root);
    assert.equal(result.eligibleForReview, false);
    assert.ok(result.errors.some(e => e.includes(runId)), `${runId} PASS rejection missing: ${JSON.stringify(result.errors)}`);

    run.status = 'EXCLUDED FROM GATE — NOT CERTIFIED';
  }
});

test('other scenarios cannot be excluded from the 18-run gate', t => {
  const { root, manifest } = fixture(t);
  manifest.runs[6].status = 'EXCLUDED FROM GATE — NOT CERTIFIED';
  manifest.runs[6].review = manifest.runs[7].review;
  const result = validate(manifest, root);
  assert.equal(result.eligibleForReview, false);
  assert.ok(result.errors.some(e => e.includes('RUN-07: exclusión del gate no aprobada')));
});

test('path traversal and revision mismatch fail closed', t => {
  const { root, manifest } = fixture(t);
  manifest.runs[0].review.file = '../RUN-01.json';
  manifest.candidate = 'b'.repeat(40);
  assert.equal(validate(manifest, root).eligibleForReview, false);
});
