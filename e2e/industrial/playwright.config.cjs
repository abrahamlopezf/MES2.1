'use strict';

const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  globalSetup: path.join(__dirname, 'industrial-global-setup.entry.cjs'),
  testDir: __dirname,
  testMatch: 'industrial-runs.spec.cjs',
  outputDir: path.join(os.tmpdir(), 'traceflow-industrial-playwright'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  preserveOutput: 'never',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: {
    baseURL: process.env.TRACEFLOW_QA_FRONTEND_URL || 'http://127.0.0.1:5174',
    browserName: 'chromium',
    headless: true,
    launchOptions: { channel: 'msedge' },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
