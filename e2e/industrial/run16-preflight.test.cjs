'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SHIFT_SCHEDULE, normalizeShiftSchedule } = require('../../backend/src/modules/extrusion/services/shiftPolicy');
const { validateRun16AcceptanceWindow } = require('./run16-preflight.cjs');

const session = { shift_date: '2026-06-01', shift_code: 'TURNO_2' };

test('RUN-16 uses the versioned backend default when no schedule setting exists and opens at 06:00 CDMX', () => {
  const defaultSchedule = normalizeShiftSchedule(DEFAULT_SHIFT_SCHEDULE).schedule;
  const apiDefault = { ...defaultSchedule, configured: false, pending_schedule: null };
  const beforeWindow = validateRun16AcceptanceWindow({
    session,
    schedule: apiDefault,
    now: new Date('2026-06-02T11:59:00.000Z'),
  });
  assert.equal(beforeWindow.valid, false);

  const atWindow = validateRun16AcceptanceWindow({
    session,
    schedule: { configured: false, pending_schedule: null },
    now: new Date('2026-06-02T12:00:00.000Z'),
  });
  assert.deepEqual(atWindow, {
    valid: true,
    suggested: { shift_date: '2026-06-02', shift_code: 'TURNO_1', can_start: true },
  });
});

test('RUN-16 blocks unknown or contradictory schedule state and any pending schedule', () => {
  const now = new Date('2026-06-02T12:00:00.000Z');
  assert.equal(validateRun16AcceptanceWindow({ session, schedule: { pending_schedule: null }, now }).valid, false);

  const contradictory = normalizeShiftSchedule(DEFAULT_SHIFT_SCHEDULE).schedule;
  contradictory.shifts[0].start_time = '07:00';
  assert.equal(validateRun16AcceptanceWindow({
    session,
    schedule: { ...contradictory, configured: false, pending_schedule: null },
    now,
  }).valid, false);

  assert.equal(validateRun16AcceptanceWindow({
    session,
    schedule: { configured: false, pending_schedule: { shifts: [] } },
    now,
  }).valid, false);
});
