'use strict';
module.exports = require('@playwright/test').defineConfig({
  testDir: __dirname, testMatch: 'run09-alternate-rack-change.v2.spec.cjs', workers: 1, retries: 0, timeout: 600000,
  outputDir: require('node:path').join(require('node:os').tmpdir(), 'traceflow-run09-alternate-rack-change'), preserveOutput: 'never',
  reporter: 'list', use: { browserName: 'chromium', launchOptions: { channel: 'msedge' }, headless: true, trace: 'off', screenshot: 'off', video: 'off' },
});
