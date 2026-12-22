'use strict';
module.exports = require('@playwright/test').defineConfig({ testDir: __dirname, testMatch: 'run09-rack-continuation.v3.spec.cjs',
  workers: 1, retries: 0, timeout: 180000, outputDir: require('node:path').join(require('node:os').tmpdir(), 'traceflow-run09-rack-v3'),
  preserveOutput: 'never', reporter: 'list', use: { browserName: 'chromium', launchOptions: { channel: 'msedge' },
    headless: true, trace: 'off', screenshot: 'off', video: 'off' } });
