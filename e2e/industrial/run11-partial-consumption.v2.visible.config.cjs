'use strict';

const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: 'run11-partial-consumption.v2.visible.spec.cjs',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 360000,
  reporter: [['list']],
  outputDir: path.join(os.tmpdir(), 'traceflow-run11-visible-results'),
  use: {
    browserName: 'chromium',
    launchOptions: { channel: 'msedge' },
    baseURL: 'http://127.0.0.1:5174',
    headless: false,
    // Avoid retaining login form values or session material in browser artifacts.
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
