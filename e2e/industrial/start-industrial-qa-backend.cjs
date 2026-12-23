'use strict';

// Start only the local industrial QA API. Credentials are read from the
// protected store and passed to the child environment without being logged.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { readIndustrialQaEnv, readIndustrialExpectedInstanceId, TARGET_IDENTITY } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const { buildOdcCaptureEnvironment } = require('./industrial-odc-run-config.v1.cjs');
const { buildRun09AlternateOdcEnvironment } = require('./industrial-odc-run09-alternate-config.v1.cjs');
const { readAlternateChain } = require('./run09-alternate-sealed-source.v1.cjs');
const { buildExt04OdcEnvironment } = require('./industrial-odc-ext04-config.v1.cjs');
const v4 = require('../../backend/src/scripts/qa-industrial-admin/industrial-role-baseline-extension.v4.cjs');
const v6 = require('../../backend/src/scripts/qa-industrial-admin/industrial-extruder-fixture-extension.v6.cjs');
const { buildV6OdcEnvironment } = require('./industrial-odc-run12-13-v6-config.cjs');
const { buildV7OdcEnvironment } = require('./industrial-odc-run04-05-v7-config.cjs');
const { buildRun01V6OdcEnvironment } = require('./industrial-odc-run01-v6-config.cjs');
const v5 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');

if (process.argv[2] !== '--industrial-qa') throw new Error('Explicit --industrial-qa is required.');
const options = process.argv.slice(3);
const run = options.find(x => /^--odc-run=/.test(x))?.slice('--odc-run='.length);
const actor = options.find(x => /^--odc-actor-id=/.test(x))?.slice('--odc-actor-id='.length);
const executionKey = options.find(x => /^--odc-execution-key=/.test(x))?.slice('--odc-execution-key='.length);
const ext04 = ['RUN-04', 'RUN-05'].includes(run);
const v6Run = ['RUN-12', 'RUN-13'].includes(run);
const v7Run = /^RUN-(04|05)-V7$/.test(run || '');
const run01V6 = run === 'RUN-01-V6';
if (options.length && (!run || !actor || options.length !== (ext04 || v6Run || v7Run || run01V6 ? 3 : 2) || ((ext04 || v6Run || v7Run || run01V6) && !executionKey) || (!ext04 && !v6Run && !v7Run && !run01V6 && executionKey))) {
  throw new Error('Use --odc-run and --odc-actor-id; versioned fixture runs also require --odc-execution-key.');
}
const protectedEnv = readIndustrialQaEnv();
const cfg = admin.connectionConfig(protectedEnv);
if (cfg.database !== TARGET_IDENTITY.database || cfg.host !== TARGET_IDENTITY.host || cfg.port !== TARGET_IDENTITY.port ||
    cfg.user !== TARGET_IDENTITY.owner || cfg.ssl !== false || protectedEnv.DB_TEST_USER !== TARGET_IDENTITY.runtimeRole) {
  throw new Error('Industrial QA target mismatch.');
}
const env = { ...process.env, ...protectedEnv, APP_ENV: 'test', NODE_ENV: 'test', DB_TEST_PROFILE: 'industrial-disposable',
  PORT: '4001', CLIENT_URL: 'http://127.0.0.1:5174' };
const instanceId = readIndustrialExpectedInstanceId();
if (run) {
  if (v7Run) {
    const v7 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run04-05-fixture-extension.v7.cjs');
    const chain = v7.readAndVerifyExtensionChainV7({ expectedInstanceId: instanceId });
    Object.assign(env, buildV7OdcEnvironment({ runId: run.replace(/-V7$/, ''), executionKey, actorId: actor, chain, env }));
  } else if (run01V6) {
    const chain = v6.readV6({ expectedInstanceId: instanceId });
    Object.assign(env, buildRun01V6OdcEnvironment({ executionKey, actorId: actor, chain, env }));
  } else if (v6Run) {
    const chain = v6.readV6({ expectedInstanceId: instanceId });
    Object.assign(env, buildV6OdcEnvironment({ runId: run, executionKey, actorId: actor, chain, env }));
  } else if (ext04) {
    const chain = v4.readV4({ expectedInstanceId: instanceId });
    Object.assign(env, buildExt04OdcEnvironment({ runId: run, executionKey, actorId: actor, chain, env }));
  } else if (run === 'RUN-09-ALTERNATE') {
    const chain = readAlternateChain(instanceId);
    Object.assign(env, buildRun09AlternateOdcEnvironment({ actorId: actor, chain, env }));
  } else {
    const chain = v5.readV5({ expectedInstanceId: instanceId });
    Object.assign(env, buildOdcCaptureEnvironment({ runId: run, actorId: actor, chain, env }));
  }
} else {
  // A default launch must not inherit an unrelated test capture configuration.
  if (Object.keys(env).some(key => key.startsWith('TRACEFLOW_TEST_ONLY_ODC_'))) throw new Error('Inherited ODC capture settings are forbidden.');
}
const child = spawn(process.execPath, ['src/server.js'], { cwd: path.resolve(__dirname, '../../backend'), env,
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
for (const stream of [child.stdout, child.stderr]) {
  let rest = '';
  stream.on('data', (chunk) => {
    rest += chunk.toString();
    const lines = rest.split(/\r?\n/); rest = lines.pop();
    for (const line of lines) {
      if (/Backend ejecutándose|No se pudo iniciar|api_request_error|permission denied|permiso denegado/.test(line)) {
        process.stdout.write(`${line.replace(/(password|token|secret)\s*[:=]\s*\S+/gi, '$1=[redacted]')}\n`);
      }
    }
  });
}
child.on('exit', (code) => { process.exitCode = code || 0; });
