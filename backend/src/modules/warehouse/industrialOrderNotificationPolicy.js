'use strict';

const { createHash } = require('node:crypto');

const NAMESPACE = /^TEST_ONLY:TF-(?:(RUN-(?:01|04|05|09|12|13))|EXTRUDER-V6)-([a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i;
const TARGET = Object.freeze({
  db: 'sistema_enterprise_qa_industrial_disposable',
  usr: 'traceflow_test_disposable_app',
  owner: 'traceflow_test_disposable_migrator',
  addr: '127.0.0.1', port: 5432,
  marker: 'traceflow-qa-industrial-disposable-v1',
});

function refused() {
  return Object.assign(new Error('La política TEST_ONLY de notificación ODC no coincide con el destino o el fixture autorizado.'),
    { code: 'TEST_ONLY_ODC_NOTIFICATION_SCOPE_INVALID', statusCode: 403 });
}

function configuredCaptureScope(env) {
  const flag = env.TRACEFLOW_TEST_ONLY_ODC_NOTIFICATION_CAPTURE;
  const actor = env.TRACEFLOW_TEST_ONLY_ODC_ACTOR_ID;
  const namespace = env.TRACEFLOW_TEST_ONLY_ODC_NAMESPACE;
  const items = env.TRACEFLOW_TEST_ONLY_ODC_ITEMS;
  if ([flag, actor, namespace, items].every(value => value === undefined)) return null;
  const match = NAMESPACE.exec(String(namespace || ''));
  const pairs = String(items || '').split(',').map(value => /^(\d+):(\d+(?:\.\d{1,3})?)$/.exec(value));
  if (flag !== '1' || env.APP_ENV !== 'test' || env.DB_TEST_PROFILE !== 'industrial-disposable' ||
      !match || !/^[1-9]\d*$/.test(String(actor || '')) || !Number.isSafeInteger(Number(actor)) || pairs.length !== 6 ||
      pairs.some(pair => !pair || !Number.isSafeInteger(Number(pair[1])) || Number(pair[1]) <= 0 ||
        !Number.isFinite(Number(pair[2])) || !(Number(pair[2]) > 0)) ||
      new Set(pairs.map(pair => Number(pair[1]))).size !== 6) throw refused();
  // The sealed V6 catalog predates per-run namespaces. It is accepted for
  // RUN-01 only. Its operator-facing order reason still names RUN-01.
  const runId = match[1] || 'RUN-01';
  return { namespace, runId, actorId: Number(actor), items: pairs.map(pair => [Number(pair[1]), Number(pair[2])]) };
}

function notificationScopeSha256(scope) {
  const items = [...scope.items].sort((a, b) => a[0] - b[0]);
  return createHash('sha256').update(JSON.stringify(['traceflow-odc-capture-v1', scope.namespace, Number(scope.actorId), items])).digest('hex');
}

// With no test configuration, callers retain the ordinary notification path.
// When enabled, every order must match the single configured fixture.
function createIndustrialOrderNotificationPolicy({ env = process.env, verifyTarget } = {}) {
  return async function preparePolicy({ sequelize, user, body }) {
    const scope = configuredCaptureScope(env);
    if (!scope) return null;
    const { actorId, namespace, runId, items } = scope;
    const expectedNotes = `${namespace}; TEST_ONLY ${runId} mixture inputs`;
    const validItems = Array.isArray(body?.items) && body.items.length === 6 && items.every(([id, quantity]) =>
      body.items.filter(row => Number(row.material_id) === id && Number(row.quantity) === quantity).length === 1);
    const syntheticActor = /^qa_release_/i.test(String(user?.username || '')) || user?.username === 'qa_run16_supervisor_extrusion_incoming';
    if (Number(user?.id) !== actorId || !syntheticActor || user?.role?.code !== 'SUPERVISOR_EXTRUSION' ||
        user?.area?.code !== 'EXTRUSION' || !Number(user?.area?.id) ||
        Number(body?.requesting_area_id) !== Number(user.area.id) || body?.notes !== expectedNotes || !validItems ||
        typeof verifyTarget !== 'function') throw refused();

    // Reuse the live guard, including the instance marker and all 60 guards.
    // A failed verification must never fall through to capture.
    let identity;
    try { identity = await verifyTarget(sequelize, env); } catch { throw refused(); }
    if (!identity || Object.entries(TARGET).some(([key, value]) => identity[key] !== value)) throw refused();
    return Object.freeze({ testOnly: true, namespace, actorId: Number(actorId) });
  };
}

function capturedNotificationProof(policy, notifications) {
  if (!policy?.testOnly || !Array.isArray(notifications)) throw refused();
  const ids = notifications.map((row) => Number(row.recipient_id));
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw refused();
  const recipientSetSha256 = createHash('sha256').update(JSON.stringify(ids.sort((a, b) => a - b))).digest('hex');
  return { testOnly: true, namespace: policy.namespace, actorId: policy.actorId,
    recipientCount: ids.length, recipientSetSha256, delivery: 'CAPTURED_TEST_ONLY' };
}

module.exports = { createIndustrialOrderNotificationPolicy, capturedNotificationProof, configuredCaptureScope, notificationScopeSha256 };
