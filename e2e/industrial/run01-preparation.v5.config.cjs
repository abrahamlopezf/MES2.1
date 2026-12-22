'use strict';

const { defineConfig } = require('@playwright/test');
const launchOptions = process.env.TRACEFLOW_INDUSTRIAL_CHROME_PATH
  ? { executablePath: process.env.TRACEFLOW_INDUSTRIAL_CHROME_PATH }
  : { channel: 'msedge' };
module.exports = defineConfig({
  testDir: __dirname,
  testMatch: 'run01-preparation.v5.spec.cjs',
  workers: 1,
  retries: 0,
  timeout: 600000,
  reporter: 'list',
  use: { browserName: 'chromium', headless: true, launchOptions, trace: 'off', screenshot: 'off', video: 'off' },
});
