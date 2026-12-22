'use strict';

const { loadMixApprover, assertSeparateApprover } = require('./run-mix-approver.v4.cjs');

function loadRunApprover(runId, localDataDir) {
  if (!['RUN-04', 'RUN-05'].includes(runId)) throw Object.assign(new Error('Unsupported approval scope.'), { code: 'RUN04_05_APPROVER_SCOPE_INVALID' });
  return loadMixApprover(localDataDir);
}

function assertRunApprover(approver, supervisorId) {
  return assertSeparateApprover(approver, supervisorId);
}
module.exports = { loadRunApprover, assertRunApprover };
