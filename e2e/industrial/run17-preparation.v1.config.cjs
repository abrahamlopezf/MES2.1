'use strict';
const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');
module.exports = defineConfig({
  testDir: __dirname, testMatch: 'run17-preparation.v1.spec.cjs',
  globalSetup: path.join(__dirname, 'industrial-global-setup.entry.cjs'),
  outputDir: path.join(os.tmpdir(), 'traceflow-industrial-run17-preparation'),
  workers: 1, retries: 0, timeout: 720000, reporter: 'list',
  use: { browserName: 'chromium', headless: false, launchOptions: { channel: 'msedge' }, trace: 'off', screenshot: 'off', video: 'off' },
});
