'use strict';
const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');
const launchOptions = process.env.TRACEFLOW_INDUSTRIAL_CHROME_PATH
  ? { executablePath: process.env.TRACEFLOW_INDUSTRIAL_CHROME_PATH }
  : { channel: 'msedge' };

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: 'run12-v8-recovery.v3.spec.cjs',
  outputDir: path.join(os.tmpdir(), 'traceflow-industrial-run12-v8-recovery-v3'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  preserveOutput: 'never',
  timeout: 600000,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:5174',
    browserName: 'chromium',
    headless: true,
    viewport: { width: 1365, height: 900 },
    launchOptions,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
