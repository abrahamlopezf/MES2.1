'use strict';
module.exports = require('@playwright/test').defineConfig({
  testDir: __dirname, testMatch: 'run01-closure.v5.spec.cjs', workers: 1, retries: 0, timeout: 600000,
  reporter: 'list', use: { browserName: 'chromium', headless: true, trace: 'off', screenshot: 'off', video: 'off' },
});
