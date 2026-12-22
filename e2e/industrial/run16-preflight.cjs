'use strict';

const { DEFAULT_SHIFT_SCHEDULE, getShiftHandoffSuggestion, isOperatingDate, normalizeShiftSchedule } = require('../../backend/src/modules/extrusion/services/shiftPolicy');
const { isDeepStrictEqual } = require('node:util');

const EXPECTED_QUEUE_COUNT = 2;
const EXPECTED_QUEUE_BALANCE_KG = 250;
const EXPECTED_PREPARATION_TOTAL_KG = 500;

function getRun16FixtureContract(fixture) {
  const executionKey = String(fixture?.execution_key || '');
  if (!/^TF-RUN-16-[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(String(fixture?.fixture_id || '')) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(executionKey) || fixture.fixture_id !== `TF-RUN-16-${executionKey}`) {
    throw new TypeError('RUN-16 requires its canonical run-scoped execution fixture identity.');
  }
  return Object.freeze({
    fixtureId: fixture.fixture_id,
    executionKey,
    formulaCode: `TEST_ONLY_RUN16_${executionKey}`,
    preparationFolio: `${fixture.fixture_id}-PREP-1`,
    containerQrCodes: Object.freeze([
      `${fixture.fixture_id}-MIX-1`,
      `${fixture.fixture_id}-MIX-2`,
    ]),
  });
}

function validateRun16FixtureBinding({ fixture, session, preparations = [], containers = [] } = {}) {
  let contract;
  try { contract = getRun16FixtureContract(fixture); }
  catch (error) { return { valid: false, errors: [error.message], bindings: [] }; }

  const errors = [];
  const bindings = [];
  const queues = Array.isArray(session?.queues) ? session.queues : [];
  if (queues.length !== EXPECTED_QUEUE_COUNT) errors.push('RUN-16 must expose exactly two active session queues from one 500 kg preparation.');
  if (queues.some((queue) => queue.queue_id == null || queue.preparation_id == null ||
      !Number.isInteger(Number(queue.queue_id)) || Number(queue.queue_id) <= 0 ||
      !Number.isInteger(Number(queue.preparation_id)) || Number(queue.preparation_id) <= 0 ||
      !queue.mixture_qr || queue.formula_code !== contract.formulaCode || Number(queue.balance_kg) !== EXPECTED_QUEUE_BALANCE_KG)) {
    errors.push('Each RUN-16 queue must identify the exact execution formula, preparation, QR and 250 kg balance.');
  }
  if (new Set(queues.map((queue) => Number(queue.queue_id))).size !== queues.length ||
      new Set(queues.map((queue) => String(queue.mixture_qr || '').toUpperCase())).size !== queues.length) {
    errors.push('RUN-16 queue and mixture QR identities must be distinct.');
  }
  const preparationIds = new Set(queues.map((queue) => Number(queue.preparation_id)));
  if (preparationIds.size !== 1) errors.push('Both RUN-16 queues must reference the same persisted preparation.');

  const queueIdsMatched = new Set();
  const folio = contract.preparationFolio;
  const matchingPreparations = preparations.filter((preparation) => preparation.folio === folio);
  const fixturePreparationRows = preparations.filter((preparation) =>
    String(preparation.folio || '').startsWith(`${contract.fixtureId}-PREP-`));
  if (matchingPreparations.length !== 1 || fixturePreparationRows.length !== 1) {
    errors.push(`RUN-16 requires exactly one persisted preparation with folio ${folio}; the two queues are containers of that preparation.`);
  }
  const preparation = matchingPreparations[0];
  if (preparation) {
    if (queues.some((queue) => Number(queue.preparation_id) !== Number(preparation.id))) {
      errors.push(`Both RUN-16 queues must link to the single preparation ${folio}.`);
    }
    if (preparation.formula_code !== contract.formulaCode ||
        String(preparation.status || '').toUpperCase() !== 'PREPARADA' ||
        Number(preparation.total_quantity) !== EXPECTED_PREPARATION_TOTAL_KG) {
      errors.push(`RUN-16 preparation ${folio} must use its exact TEST_ONLY formula, be PREPARADA and total 500 kg.`);
    }

    const preparationContainers = Array.isArray(preparation.containers) ? preparation.containers : [];
    const expectedQrs = new Set(contract.containerQrCodes.map((qr) => qr.toUpperCase()));
    const prepContainerByQr = new Map(preparationContainers.map((container) => [String(container.qr_code || '').toUpperCase(), container]));
    if (preparationContainers.length !== EXPECTED_QUEUE_COUNT || prepContainerByQr.size !== EXPECTED_QUEUE_COUNT ||
        contract.containerQrCodes.some((qr) => {
          const container = prepContainerByQr.get(qr.toUpperCase());
          return !container || container.folio !== folio || Number(container.capacity_kg) !== EXPECTED_QUEUE_BALANCE_KG;
        }) || [...prepContainerByQr.keys()].some((qr) => !expectedQrs.has(qr))) {
      errors.push(`RUN-16 preparation ${folio} must contain exactly its two unique 250 kg mixture QRs.`);
    }

    if (queues.length === EXPECTED_QUEUE_COUNT && queues.every((queue) => Number(queue.preparation_id) === Number(preparation.id))) {
      for (const queue of queues) {
        const queueQr = String(queue.mixture_qr || '').toUpperCase();
        if (!expectedQrs.has(queueQr)) {
          errors.push(`RUN-16 queue ${queue.queue_id} uses a QR outside the preparation's two-container fixture.`);
          continue;
        }
        queueIdsMatched.add(Number(queue.queue_id));
        const containerEvidence = containers.find((item) => Number(item.queue_id) === Number(queue.queue_id));
        const record = containerEvidence?.record;
        const recordContainers = Array.isArray(record?.containers) ? record.containers : [];
        const exactLinks = queues.map((expectedQueue) => recordContainers.filter((container) =>
          String(container.qr_code || '').toUpperCase() === String(expectedQueue.mixture_qr || '').toUpperCase() &&
          Number(container.queue_id) === Number(expectedQueue.queue_id) && container.folio === folio &&
          Number(container.capacity_kg) === EXPECTED_QUEUE_BALANCE_KG));
        if (containerEvidence?.http_status !== 200 || record?.folio !== folio || record?.formula_code !== contract.formulaCode ||
            Number(record?.total_quantity) !== EXPECTED_PREPARATION_TOTAL_KG || recordContainers.length !== EXPECTED_QUEUE_COUNT ||
            exactLinks.some((links) => links.length !== 1)) {
          errors.push(`RUN-16 QR ${queue.mixture_qr} must resolve to the single 500 kg preparation and both persisted 250 kg queue links.`);
        }

        bindings.push({
          folio,
          preparation_id: Number(preparation.id),
          formula_code: contract.formulaCode,
          queue_id: Number(queue.queue_id),
          mixture_qr: String(queue.mixture_qr),
          balance_kg: Number(queue.balance_kg),
          preparation_total_kg: Number(preparation.total_quantity),
        });
      }
    }
  }
  if (queueIdsMatched.size !== queues.length) errors.push('Every RUN-16 queue must be bound to one of this execution’s two containers in the same preparation.');
  return { valid: errors.length === 0, errors, bindings };
}

function mexicoCityDate(now) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function validateRun16AcceptanceWindow({ session, schedule, now = new Date() } = {}) {
  const today = mexicoCityDate(now);
  if (!today || !session?.shift_date || !session?.shift_code || !schedule || typeof schedule !== 'object') {
    return { valid: false, reason: 'Read-only schedule/session data is incomplete; incoming acceptance cannot be proven.' };
  }
  if (schedule.configured !== true && schedule.configured !== false) {
    return { valid: false, reason: 'The read-only schedule does not prove whether the versioned default or a configured schedule is active.' };
  }
  if (!Object.prototype.hasOwnProperty.call(schedule, 'pending_schedule')) {
    return { valid: false, reason: 'The read-only schedule does not prove whether a pending schedule exists.' };
  }
  if (schedule.pending_schedule !== null) {
    return { valid: false, reason: 'A pending schedule exists; RUN-16 cannot prove the incoming acceptance window without the pending-schedule path.' };
  }

  const defaultNormalized = normalizeShiftSchedule(DEFAULT_SHIFT_SCHEDULE);
  let effectiveSchedule;
  if (schedule.configured === false) {
    // The application service uses the versioned default if the setting row is
    // absent. Bind to that source and reject a contradictory API projection.
    if (Array.isArray(schedule.shifts) && schedule.shifts.length) {
      const observed = normalizeShiftSchedule(schedule);
      if (observed.error || !isDeepStrictEqual(observed.schedule, defaultNormalized.schedule)) {
        return { valid: false, reason: 'The API default schedule differs from the versioned backend DEFAULT_SHIFT_SCHEDULE.' };
      }
    }
    effectiveSchedule = defaultNormalized.schedule;
  } else {
    if (!Array.isArray(schedule.shifts) || !schedule.shifts.length) {
      return { valid: false, reason: 'The configured read-only schedule contains no shifts.' };
    }
    const configured = normalizeShiftSchedule(schedule);
    if (configured.error || !configured.schedule) {
      return { valid: false, reason: 'The configured read-only schedule does not satisfy the backend contract.' };
    }
    effectiveSchedule = configured.schedule;
  }

  const normalized = { schedule: effectiveSchedule };
  if (normalized.error || !normalized.schedule) {
    return { valid: false, reason: 'The read-only schedule does not satisfy the backend acceptance-window contract.' };
  }

  // Preventive check only: use the backend’s pure schedule rule; the actual UI
  // and open-session endpoint remain authoritative for accepting the handoff.
  let suggested;
  try {
    suggested = getShiftHandoffSuggestion({
      today,
      session: { shift_date: session.shift_date, shift_code: session.shift_code },
      schedule: normalized.schedule,
      now,
    });
    if (schedule.configured === false && suggested?.shift_date !== today) {
      return { valid: false, reason: `The versioned default acceptance window has not opened for the current operating date (${defaultNormalized.schedule.shifts[0].start_time} CDMX).` };
    }
    if (!suggested?.shift_date || !suggested?.shift_code || suggested.can_start !== true || !isOperatingDate(suggested.shift_date, normalized.schedule)) {
      return { valid: false, reason: 'The backend-derived next shift is not currently available to the incoming supervisor.' };
    }
  } catch {
    return { valid: false, reason: 'The read-only schedule does not satisfy the backend acceptance-window contract.' };
  }
  return { valid: true, suggested: { shift_date: suggested.shift_date, shift_code: suggested.shift_code, can_start: true } };
}

module.exports = {
  getRun16FixtureContract,
  validateRun16FixtureBinding,
  validateRun16AcceptanceWindow,
};
