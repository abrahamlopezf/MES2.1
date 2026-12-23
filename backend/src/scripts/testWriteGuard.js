'use strict';

const { verifyDisposableTestTarget } = require('../config/dbGuard');

async function assertDisposableWriteTarget(sequelize, rawEnv = process.env) {
  return verifyDisposableTestTarget(sequelize, rawEnv);
}

async function assertDisposableApiTarget(apiBase, sequelize, rawEnv = process.env) {
  await assertDisposableWriteTarget(sequelize, rawEnv);
  const endpoint = new URL(apiBase);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.port !== '4001' || endpoint.pathname !== '/api') {
    throw new Error('Pruebas HTTP detenidas: API_BASE debe ser http://127.0.0.1:4001/api.');
  }

  const response = await fetch(`${endpoint.origin}/api/health/test-target`);
  const payload = await response.json();
  const target = payload?.data;
  if (!response.ok || !payload?.success || target?.verified !== true) {
    throw new Error('Pruebas HTTP detenidas: el servidor API no confirmó el destino QA desechable autorizado.');
  }
}

module.exports = { assertDisposableWriteTarget, assertDisposableApiTarget };
