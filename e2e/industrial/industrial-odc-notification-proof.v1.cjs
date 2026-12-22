'use strict';
const { notificationScopeSha256 } = require('../../backend/src/modules/warehouse/industrialOrderNotificationPolicy');
const { assertIndustrialTargetResponse } = require('./industrial-target-preflight.cjs');
const API = 'http://127.0.0.1:4001';

function check(ok, message) {
  if (!ok) throw Object.assign(new Error('Industrial ODC notification capture: ' + message), { code: 'ODC_CAPTURE_PROOF_INVALID' });
}
function scopeFor({ namespace, actorId, recipe }) {
  const items = (recipe?.items || []).map(row => [Number(row.materialId), Number(row.quantity)]);
  check(Number.isSafeInteger(Number(actorId)) && Number(actorId) > 0 && items.length === 6 &&
    new Set(items.map(row => row[0])).size === 6 && items.every(([id, qty]) => Number.isSafeInteger(id) && id > 0 && Number.isFinite(qty) && qty > 0),
  'six exact fixture items and actor required');
  return { namespace, actorId: Number(actorId), items };
}
async function assertOdcCaptureReady(page, scope, instanceId) {
  const response = await page.request.get(API + '/api/health/test-target');
  const body = await response.json();
  assertIndustrialTargetResponse(response.status(), body, instanceId);
  check(body.data.testOnlyOdcNotificationScopeSha256 === notificationScopeSha256(scope), 'backend scope is not bound to this run');
}
function assertCapturedProof(proof, scope) {
  check(proof?.testOnly === true && proof.delivery === 'CAPTURED_TEST_ONLY' && proof.namespace === scope.namespace &&
    Number(proof.actorId) === Number(scope.actorId) && Number.isSafeInteger(proof.recipientCount) && proof.recipientCount > 0 &&
    /^[a-f0-9]{64}$/.test(String(proof.recipientSetSha256 || '')), 'committed order lacks exact capture proof');
  return proof;
}
module.exports = { scopeFor, assertOdcCaptureReady, assertCapturedProof };
