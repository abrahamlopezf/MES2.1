'use strict';

const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: 'qa-user-provisioning.spec.cjs',
  outputDir: path.join(os.tmpdir(), 'traceflow-qa-provisioning-results'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  preserveOutput: 'never',
  timeout: 60_000,
  reporter: 'list',
  use: {
    baseURL: process.env.TRACEFLOW_QA_API_ORIGIN || 'http://127.0.0.1:4001',
    browserName: 'chromium',
    headless: true,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
