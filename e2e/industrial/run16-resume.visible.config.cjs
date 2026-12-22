'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

const key = process.env.TRACEFLOW_RUN16_RESUME_ATTEMPT || '';
if (process.env.TRACEFLOW_RUN16_RESUME !== '1' || process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE !== 'RUN-16' ||
    process.env.TRACEFLOW_RUN16_EXECUTION_KEY !== 'TFQA-20261214-A' || !process.env.LOCALAPPDATA ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(key)) {
  throw new Error('RUN-16 resume requires an explicit exclusive lease, historical key and unique attempt UUID.');
}
const evidenceDir = path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial-run-evidence', `TFQA-20261214-A-resume-${key}`);
if (fs.existsSync(evidenceDir)) throw new Error('RUN-16 resume evidence already exists; inspect it before another attempt.');
process.env.TRACEFLOW_QA_EVIDENCE_DIR = evidenceDir;

module.exports = defineConfig({
  testDir: __dirname, testMatch: 'industrial-runs.spec.cjs',
  grep: /RUN-16 relevo de turno por UI con saldos persistidos/,
  globalSetup: path.join(__dirname, 'industrial-global-setup.entry.cjs'),
  outputDir: path.join(os.tmpdir(), 'traceflow-industrial-run16-resume'),
  workers: 1, retries: 0, preserveOutput: 'never', timeout: 300000, reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:5174', browserName: 'chromium', headless: false,
    launchOptions: { channel: 'msedge' }, trace: 'off', screenshot: 'off', video: 'off' },
});
