'use strict';
const os = require('node:os');
const path = require('node:path');
const { defineConfig } = require('@playwright/test');
module.exports = defineConfig({
  testDir: __dirname, testMatch: 'run15-custody.visible.v1.spec.cjs',
  globalSetup: path.join(__dirname, 'industrial-global-setup.entry.cjs'),
  outputDir: path.join(os.tmpdir(), 'traceflow-run15-playwright'),
  workers: 1, retries: 0, preserveOutput: 'never', timeout: 240000, reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:5174', browserName: 'chromium', headless: true,
    launchOptions: { channel: 'msedge' }, trace: 'off', screenshot: 'off', video: 'off' },
});
