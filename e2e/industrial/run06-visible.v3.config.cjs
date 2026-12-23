'use strict';
const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: ['run06-visible-preparation.v3.spec.cjs', 'run06-visible-transfer.v3.spec.cjs'],
  globalSetup: path.join(__dirname, 'industrial-global-setup.entry.cjs'),
  outputDir: path.join(os.tmpdir(), 'traceflow-industrial-run06-v3'),
  workers: 1, retries: 0, fullyParallel: false, preserveOutput: 'never',
  timeout: 600000, expect: { timeout: 20000 }, reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:5174', browserName: 'chromium', headless: false,
    viewport: { width: 1365, height: 900 }, launchOptions: { channel: 'msedge' },
    trace: 'off', screenshot: 'off', video: 'off' },
});
