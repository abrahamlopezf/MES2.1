'use strict';

const { expect } = require('@playwright/test');

async function verifyCanonicalTarget(apiOrigin) {
  const expectedInstance = process.env.TRACEFLOW_QA_EXPECTED_INSTANCE_ID;
  if (apiOrigin !== 'http://127.0.0.1:4001' || !expectedInstance) {
    throw new Error('Configure the canonical loopback API and its approved instance ID');
  }
  const response = await fetch(`${apiOrigin}/api/health/test-target`, {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(Boolean(data?.verified === true && data.profile === 'disposable'
    && data.database === 'sistema_enterprise_test_disposable'
    && data.host === '127.0.0.1' && data.port === 5432
    && data.runtimeRole === 'traceflow_test_disposable_app'
    && data.owner === 'traceflow_test_disposable_migrator'
    && data.marker === 'traceflow-qa-disposable-v1' && data.instanceId === expectedInstance),
  'Live QA identity must match the canonical disposable target').toBe(true);
}

module.exports = { verifyCanonicalTarget };
