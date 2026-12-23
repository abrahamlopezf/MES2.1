'use strict';

const fs = require('node:fs');
const path = require('node:path');
const manifest = require('./release-migrations.json');

function selectMigrations(files, approval) {
  const available = new Set(files);
  const classified = [...manifest.historical, ...manifest.candidates, ...(manifest.postLoad || []), ...manifest.qaOnly];
  const known = new Set(classified);
  if (known.size !== classified.length) throw new Error('Duplicate migration in release manifest');
  const unknown = files.filter(name => !known.has(name));
  if (unknown.length) throw new Error('Unclassified migrations: ' + unknown.join(', '));
  const missing = manifest.historical.filter(name => !available.has(name));
  if (missing.length) throw new Error('Missing historical migrations: ' + missing.join(', '));

  if (!approval?.trim()) throw new Error('Set APPROVED_CANDIDATE_MIGRATIONS to none or an explicit list');
  const approved = approval.trim() === 'none' ? [] : approval.split(',').map(name => name.trim());
  const postLoad = manifest.postLoad || [];
  if (approved.some(name => postLoad.includes(name))) throw new Error('Post-load migrations cannot run during structural installation');
  for (const name of approved) {
    if (!manifest.candidates.includes(name) || !available.has(name)) {
      throw new Error('Invalid or missing release candidate: ' + name);
    }
  }
  if (new Set(approved).size !== approved.length) throw new Error('Duplicate approved candidate');
  return [...manifest.historical, ...approved].sort();
}

function prepareMigrationDirectory(env) {
  if (!['uat', 'production'].includes(env.APP_ENV)) throw new Error('Expected a release environment');
  if (!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA || '') || env.GITHUB_SHA !== env.CERTIFIED_RELEASE_SHA) {
    throw new Error('Workflow commit does not match the certified SHA for ' + env.APP_ENV);
  }
  const source = path.join(__dirname, '../backend/src/database/migrations');
  const entries = fs.readdirSync(source, { withFileTypes: true }).filter(entry => entry.name.endsWith('.js'));
  if (entries.some(entry => !entry.isFile())) throw new Error('Expected regular migration source files');
  const names = selectMigrations(entries.map(entry => entry.name), env.APPROVED_CANDIDATE_MIGRATIONS);
  const directory = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'traceflow-migrations-'));
  for (const name of names) {
    // Load the original CommonJS module so its relative imports resolve in the source tree.
    const original = JSON.stringify(path.join(source, name));
    fs.writeFileSync(path.join(directory, name), 'module.exports = require(' + original + ');\n', { flag: 'wx' });
  }
  fs.appendFileSync(env.GITHUB_ENV, 'TRACEFLOW_MIGRATIONS_PATH=' + directory + '\n');
  console.log('Prepared ' + names.length + ' migrations for ' + env.APP_ENV);
}

if (require.main === module) prepareMigrationDirectory(process.env);

module.exports = { selectMigrations, prepareMigrationDirectory };
