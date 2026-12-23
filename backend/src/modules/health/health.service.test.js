'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getHealthStatus } = require('./health.service');

test('health status identifies the infrastructure profile separately from NODE_ENV', () => {
  const previousAppEnv = process.env.APP_ENV;
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.APP_ENV = 'uat';
  process.env.NODE_ENV = 'production';

  try {
    assert.equal(getHealthStatus().environment, 'uat');
  } finally {
    if (previousAppEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = previousAppEnv;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
