'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const actor = require('./prepare-run16-incoming-supervisor');
const { parseCredentialAssignments } = require('../../../../e2e/qa-authentication/credential-parser.cjs');

const INSTANCE_ID = '5e457899-a6aa-47c5-919e-2f9c93fed763';
const SECRET = crypto.randomBytes(48).toString('hex');

test('RUN-16 incoming account is a new, explicitly TEST_ONLY supervisor identity', () => {
  assert.equal(actor.USERNAME, 'qa_run16_supervisor_extrusion_incoming');
  assert.equal(actor.EMAIL, `${actor.USERNAME}@traceflow.invalid`);
  assert.equal(actor.ROLE_CODE, 'SUPERVISOR_EXTRUSION');
  assert.equal(actor.AREA_CODE, 'EXTRUSION');
  assert.equal(actor.isInside('C:\\Users\\qa', 'C:\\Users\\qa\\TraceFlow'), true);
  assert.equal(actor.isInside('C:\\Users\\qa\\TraceFlow', 'C:\\Users\\qa'), false);
});

test('new actor persistence uses one INSERT only and cannot reset or replace any existing account', () => {
  assert.match(actor.USER_INSERT_SQL.trim(), /^INSERT\s+INTO\s+public\.users/i);
  assert.doesNotMatch(actor.USER_INSERT_SQL, /\b(?:UPDATE|DELETE|TRUNCATE|UPSERT|ON\s+CONFLICT)\b/i);
  assert.equal((actor.USER_INSERT_SQL.match(/\bINSERT\b/gi) || []).length, 1);
});

test('the generated credential contract is limited to the local QA actor and instance', () => {
  const serialized = actor.serializeCredential({ password: SECRET, instanceId: INSTANCE_ID });
  const fields = parseCredentialAssignments(serialized);
  assert.equal(fields.get('QA_USERNAME'), actor.USERNAME);
  assert.equal(fields.get('QA_PASSWORD'), SECRET);
  assert.equal(fields.get('QA_ROLE'), actor.ROLE_CODE);
  assert.equal(fields.get('QA_AREA'), actor.AREA_CODE);
  assert.match(serialized, new RegExp(`^DB_TEST_INSTANCE_ID=${INSTANCE_ID}$`, 'm'));
  assert.match(serialized, /ACCOUNT_PURPOSE=TEST_ONLY_RUN16_INCOMING_SUPERVISOR/);
  assert.throws(() => actor.serializeCredential({ password: null, instanceId: INSTANCE_ID }), /inputs are invalid/);
});

test('the initialization audit records the new account and proves unchanged baseline without a secret', () => {
  const digestBefore = crypto.createHash('sha256').update('sealed-v3').digest('hex');
  const report = actor.buildAuditReport({
    instanceId: INSTANCE_ID,
    userId: 501,
    roleId: 12,
    areaId: 6,
    fingerprintBefore: digestBefore,
    fingerprintAfter: digestBefore,
    guardCount: 60,
    operationId: 'a6fa28c4-855c-487d-b606-80b87a8e9b08',
    createdAt: '2026-12-14T18:00:00.000Z',
  });
  assert.equal(report.actor.testOnly, true);
  assert.equal(report.masterData.unchanged, true);
  assert.equal(report.guards.before, 60);
  assert.equal(report.guards.after, 60);
  assert.equal(report.credential.passwordChanged, false);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  assert.match(report.sha256, /^[a-f0-9]{64}$/);
  assert.throws(() => actor.buildAuditReport({
    instanceId: INSTANCE_ID, userId: 501, roleId: 12, areaId: 6,
    fingerprintBefore: digestBefore, fingerprintAfter: '0'.repeat(64), guardCount: 60,
    operationId: 'a6fa28c4-855c-487d-b606-80b87a8e9b08', createdAt: '2026-12-14T18:00:00.000Z',
  }), /guard or fingerprint/);
});
