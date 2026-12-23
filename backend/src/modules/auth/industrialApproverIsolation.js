'use strict';

const RESERVED_USERNAME = 'qa_run16_global_mix_approver';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function isReservedIndustrialApprover(user) {
  return String(user?.username || '').trim().toLowerCase() === RESERVED_USERNAME;
}

function canUseIndustrialApprover(user, config, rawEnv) {
  if (!isReservedIndustrialApprover(user)) return true;
  return config?.appEnv === 'test' && rawEnv?.DB_TEST_PROFILE === 'industrial-disposable' &&
    config?.db?.name === 'sistema_enterprise_qa_industrial_disposable' &&
    config.db.host === '127.0.0.1' && Number(config.db.port) === 5432 &&
    config.db.user === 'traceflow_test_disposable_app' && UUID.test(String(rawEnv.DB_TEST_INSTANCE_ID || ''));
}

module.exports = { RESERVED_USERNAME, isReservedIndustrialApprover, canUseIndustrialApprover };
