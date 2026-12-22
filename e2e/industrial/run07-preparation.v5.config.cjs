'use strict';

const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: 'run07-production-change.prep.v5.spec.cjs',
  globalSetup: path.join(__dirname, 'industrial-global-setup.entry.cjs'),
  outputDir: path.join(os.tmpdir(), 'traceflow-run07-prep-playwright'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  preserveOutput: 'never',
  timeout: 720000,
  expect: { timeout: 15000 },
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:5174', browserName: 'chromium', headless: true,
    launchOptions: { channel: 'msedge' }, trace: 'off', screenshot: 'off', video: 'off',
  },
});
