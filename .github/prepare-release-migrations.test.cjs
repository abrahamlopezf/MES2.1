'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const manifest = require('./release-migrations.json');
const { selectMigrations, prepareMigrationDirectory } = require('./prepare-release-migrations.cjs');
const files = fs.readdirSync(path.join(__dirname, '../backend/src/database/migrations'))
  .filter(name => name.endsWith('.js'));

test('none selects only the historical set in migration order', () => {
  assert.deepEqual(selectMigrations(files, 'none'), [...manifest.historical].sort());
});

test('every listed candidate can be selected individually', () => {
  for (const candidate of manifest.candidates) {
    assert.deepEqual(selectMigrations(files, candidate), [...manifest.historical, candidate].sort());
  }
});

test('both disposable profiles stay excluded even when explicitly listed', () => {
  for (const name of manifest.qaOnly) {
    assert.throws(() => selectMigrations(files, name), /Invalid or missing/);
  }
});

test('post-load permission migrations are classified but excluded from structural installation', () => {
  for (const name of manifest.postLoad || []) {
    assert.throws(() => selectMigrations(files, name), /Post-load migrations/);
    assert.deepEqual(selectMigrations(files, 'none').includes(name), false);
  }
});

test('missing, malformed or duplicate approvals fail before staging', () => {
  const [first, second] = manifest.candidates;
  for (const input of [undefined, '  ', first + ',', first + ',' + first, 'none,' + second, '../' + first]) {
    assert.throws(() => selectMigrations(files, input));
  }
  assert.deepEqual(selectMigrations(files, first + ', ' + second), [...manifest.historical, first, second].sort());
  assert.throws(() => selectMigrations(files.filter(name => name !== first), first), /missing release candidate/);
});

test('unclassified or missing historical files block selection', () => {
  assert.throws(() => selectMigrations([...files, '20260101000000-unclassified.js'], 'none'), /Unclassified/);
  assert.throws(() => selectMigrations(files.filter(name => name !== manifest.historical[0]), 'none'), /Missing historical/);
});

test('UAT and production reject missing or different commit identities', () => {
  for (const APP_ENV of ['uat', 'production']) {
    for (const cert of [undefined, 'b'.repeat(40)]) {
      assert.throws(() => prepareMigrationDirectory({
        APP_ENV, GITHUB_SHA: 'a'.repeat(40), CERTIFIED_RELEASE_SHA: cert,
      }), /certified SHA/);
    }
  }
});

test('the workflow publishes the exact CommonJS entry points for both environments', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'traceflow-release-test-'));
  try {
    for (const [env, approval] of [['uat', 'none'], ['production', manifest.candidates[0]]]) {
      const envFile = path.join(root, env + '.txt');
      prepareMigrationDirectory({
        APP_ENV: env, GITHUB_SHA: 'a'.repeat(40), CERTIFIED_RELEASE_SHA: 'a'.repeat(40),
        RUNNER_TEMP: root, GITHUB_ENV: envFile, APPROVED_CANDIDATE_MIGRATIONS: approval,
      });
      const output = fs.readFileSync(envFile, 'utf8').trim();
      assert.match(output, /^TRACEFLOW_MIGRATIONS_PATH=/);
      const dir = output.slice('TRACEFLOW_MIGRATIONS_PATH='.length);
      assert.equal(path.dirname(dir), root);
      const names = fs.readdirSync(dir).sort();
      assert.deepEqual(names, selectMigrations(files, approval));
      for (const name of names) {
        const source = path.join(__dirname, '../backend/src/database/migrations', name);
        assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'module.exports = require(' + JSON.stringify(source) + ');\n');
      }
      const name = manifest.historical[0];
      const migration = require(path.join(dir, name));
      assert.equal(migration, require(path.join(__dirname, '../backend/src/database/migrations', name)));
      assert.equal(typeof migration.up, 'function');
      assert.equal(typeof migration.down, 'function');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
