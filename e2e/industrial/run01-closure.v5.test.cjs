'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assertClosureScope } = require('./run01-closure.v5.cjs');
const { assertNotificationRecipients } = require('./run01-loom.v5.cjs');
const fixture = () => ({
  session: { id: 3, status: 'ABIERTO', shift_date: '2026-12-15', shift_code: 'TURNO_1' },
  activity: { shift_session_id: 3, shift_date: '2026-12-15', shift_code: 'TURNO_1',
    used_extruders: [{ id: 2, has_qualifying_activity: true, mixtures: [{ mixture_qr: 'TEST_QR' }], transitions: 0 }] },
  logs: [{ id: 4, extruder_id: 2, from_mixture_qr_id: 'TEST_QR', estimated_weight_kg: 0.5, actual_weight_kg: null }],
  drain: { qr: 'TEST_QR' },
});
test('isolated shift and exact pending scrap accepted', () => {
  const f = fixture();
  assert.equal(assertClosureScope(f.activity, f.logs, f.session, f.drain, 2).id, 4);
});
test('unrelated machine, mixture and reconciled scrap are rejected', () => {
  const f = fixture();
  f.activity.used_extruders.push({ id: 9, has_qualifying_activity: true });
  assert.throws(() => assertClosureScope(f.activity, f.logs, f.session, f.drain, 2));
  const g = fixture(); g.activity.used_extruders[0].mixtures.push({ mixture_qr: 'OTHER' });
  assert.throws(() => assertClosureScope(g.activity, g.logs, g.session, g.drain, 2));
  const h = fixture(); h.logs[0].actual_weight_kg = 0.5;
  assert.throws(() => assertClosureScope(h.activity, h.logs, h.session, h.drain, 2));
});
test('notifications require exact protected usernames for every active recipient', () => {
  const users = [{ is_active: true, role: { code: 'SUPERVISOR_LAMINADO' }, username: 'qa_release_supervisor' }];
  assert.equal(assertNotificationRecipients(users, { SUPERVISOR_LAMINADO: 'qa_release_supervisor' }), 1);
  assert.throws(() => assertNotificationRecipients(users, { SUPERVISOR_LAMINADO: 'different' }));
});
