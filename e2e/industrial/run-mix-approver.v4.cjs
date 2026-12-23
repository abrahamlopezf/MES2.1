'use strict';
const { readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const { loadGlobalApproverCredentials } = require('../../backend/src/scripts/qa-industrial-admin/industrial-role-baseline-extension.v4.cjs');

function loadMixApprover(localDataDir = process.env.LOCALAPPDATA) {
  const expectedInstanceId = readIndustrialExpectedInstanceId(localDataDir);
  return loadGlobalApproverCredentials({ localDataDir, expectedInstanceId });
}

function assertSeparateApprover(approver, actorUserId) {
  if (approver?.role !== 'ADMIN_GENERAL' || !Number.isSafeInteger(Number(approver?.userId)) || Number(approver.userId) <= 0 ||
      !Number.isSafeInteger(Number(actorUserId)) || Number(actorUserId) <= 0 || Number(approver.userId) === Number(actorUserId) ||
      !approver.username || !approver.password) throw Object.assign(new Error('A distinct sealed global approver and identified supervisor are required.'), { code: 'MIX_APPROVER_NOT_SEPARATE' });
  return true;
}
module.exports = { loadMixApprover, assertSeparateApprover };
