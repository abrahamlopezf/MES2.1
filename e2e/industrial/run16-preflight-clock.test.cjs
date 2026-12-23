'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SHIFT_SCHEDULE } = require('../../backend/src/modules/extrusion/services/shiftPolicy');
const { validateRun16AcceptanceWindow } = require('./run16-preflight.cjs');

const configuredSchedule = {
  configured: true,
  timezone: 'America/Mexico_City',
  operating_days: [1, 2, 3, 4],
  shifts: DEFAULT_SHIFT_SCHEDULE.shifts,
  pending_schedule: null,
};

const defaultSchedule = {
  configured: false,
  timezone: 'America/Mexico_City',
  pending_schedule: null,
};

function instant(localIso) {
  return new Date(`${localIso}-06:00`);
}

test('RUN-16 configured schedule opens the same-day incoming shift at exactly 18:00 CDMX', () => {
  const session = { shift_date: '2026-12-14', shift_code: 'TURNO_1' };
  const before = validateRun16AcceptanceWindow({ session, schedule: configuredSchedule, now: instant('2026-12-14T17:59:59') });
  const atBoundary = validateRun16AcceptanceWindow({ session, schedule: configuredSchedule, now: instant('2026-12-14T18:00:00') });
  const after = validateRun16AcceptanceWindow({ session, schedule: configuredSchedule, now: instant('2026-12-14T18:00:01') });

  assert.equal(before.valid, false);
  assert.equal(atBoundary.valid, true);
  assert.deepEqual(atBoundary.suggested, { shift_date: '2026-12-14', shift_code: 'TURNO_2', can_start: true });
  assert.equal(after.valid, true);
});

test('RUN-16 versioned default schedule opens the next operating day at exactly 06:00 CDMX', () => {
  const session = { shift_date: '2026-12-14', shift_code: 'TURNO_2' };
  const before = validateRun16AcceptanceWindow({ session, schedule: defaultSchedule, now: instant('2026-12-15T05:59:59') });
  const atBoundary = validateRun16AcceptanceWindow({ session, schedule: defaultSchedule, now: instant('2026-12-15T06:00:00') });
  const after = validateRun16AcceptanceWindow({ session, schedule: defaultSchedule, now: instant('2026-12-15T06:00:01') });

  assert.equal(before.valid, false);
  assert.equal(atBoundary.valid, true);
  assert.deepEqual(atBoundary.suggested, { shift_date: '2026-12-15', shift_code: 'TURNO_1', can_start: true });
  assert.equal(after.valid, true);
});

test('RUN-16 clock test rejects invalid injected dates without reading or changing server time', () => {
  const result = validateRun16AcceptanceWindow({
    session: { shift_date: '2026-12-14', shift_code: 'TURNO_1' },
    schedule: configuredSchedule,
    now: new Date('invalid'),
  });
  assert.equal(result.valid, false);
  assert.match(result.reason, /incomplete/);
});
