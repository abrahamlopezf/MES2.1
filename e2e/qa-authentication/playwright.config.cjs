'use strict';

const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: process.env.TRACEFLOW_QA_MODULE_NAVIGATION === '1'
    ? 'qa-module-navigation.spec.cjs'
    : 'qa-accounts.spec.cjs',
  outputDir: path.join(os.tmpdir(), 'traceflow-qa-auth-results'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  preserveOutput: 'never',
  timeout: 60_000,
  expect: { timeout: 10_000 },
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
