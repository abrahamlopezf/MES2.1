const { successResponse } = require('../../shared/responses/apiResponse');
const healthService = require('./health.service');
const { sequelize } = require('../../config/database');
const { isLocalHost, verifyDisposableTestTarget } = require('../../config/dbGuard');
const { configuredCaptureScope, notificationScopeSha256 } = require('../warehouse/industrialOrderNotificationPolicy');

const checkHealth = (req, res) => {
  const healthStatus = healthService.getHealthStatus();

  return successResponse(
    res,
    'API funcionando correctamente',
    healthStatus
  );
};

const checkDisposableTestTarget = async (req, res, next) => {
  const remoteAddress = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (!isLocalHost(remoteAddress) || process.env.APP_ENV !== 'test' ||
      !['disposable', 'industrial-disposable'].includes(process.env.DB_TEST_PROFILE)) {
    return res.sendStatus(404);
  }

  try {
    const identity = await verifyDisposableTestTarget(sequelize, process.env);
    const capture = configuredCaptureScope(process.env);
    return successResponse(res, 'Destino desechable verificado', {
      verified: true,
      profile: process.env.DB_TEST_PROFILE,
      database: identity.db,
      host: identity.addr,
      port: Number(identity.port),
      runtimeRole: identity.usr,
      owner: identity.owner,
      marker: identity.marker,
      instanceId: process.env.DB_TEST_INSTANCE_ID,
      ...(capture ? { testOnlyOdcNotificationScopeSha256: notificationScopeSha256(capture) } : {}),
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  checkHealth,
  checkDisposableTestTarget,
};
