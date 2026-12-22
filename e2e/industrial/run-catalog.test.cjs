'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RUN_STATUS,
  RUN_SCENARIOS,
  EXPECTED_RUN_IDS,
  CURRENT_EVIDENCE_STATUS,
  RUNNER_SAFETY_POLICY,
  RUN18_RECONCILIATION,
  summarizeRunCatalog,
  validateRunCatalog,
  buildRunCatalogEvidence,
  createRunFixtureIdentity,
} = require('./run-catalog.cjs');
const {
  TARGET_IDENTITY,
  parseAuthorizedIndustrialEnv,
  assertIndustrialTargetResponse,
} = require('./industrial-target-preflight.cjs');
const {
  getRun16FixtureContract,
  validateRun16FixtureBinding,
  validateRun16AcceptanceWindow,
} = require('./run16-preflight.cjs');
const { validateRun18ConcurrencyEvidence } = require('./run18-concurrency.cjs');

test('catalog records all 20 runs with current evidence-based states', () => {
  const validation = validateRunCatalog();
  assert.equal(validation.valid, true, validation.errors.join('\n'));
  assert.deepEqual(RUN_SCENARIOS.map((scenario) => scenario.id), EXPECTED_RUN_IDS);
  assert.deepEqual(Object.fromEntries(RUN_SCENARIOS.map((scenario) => [scenario.id, scenario.status])), CURRENT_EVIDENCE_STATUS);
  assert.deepEqual(validation.summary, {
    total: 20, PASS: 8, PARTIAL: 6, 'NOT EXECUTED': 4, [RUN_STATUS.EXCLUDED_FROM_GATE]: 2,
  });
  const run08 = RUN_SCENARIOS.find((scenario) => scenario.id === 'RUN-08');
  assert.equal(run08.status, RUN_STATUS.EXCLUDED_FROM_GATE);
  assert.deepEqual(run08.steps, [
    'attempt the PTI change', 'verify compatibility decision', 'reconcile quantity and output genealogy',
  ], 'exclusion must preserve the original acceptance criteria');
  assert.ok(run08.evidence.gaps.length > 0, 'excluded scenario remains explicitly uncertified');
  const run14 = RUN_SCENARIOS.find((scenario) => scenario.id === 'RUN-14');
  assert.equal(run14.status, RUN_STATUS.EXCLUDED_FROM_GATE);
  assert.equal(run14.title, 'Reproceso', 'the scenario identity remains unchanged');
  assert.deepEqual(run14.steps, [
    'submit the reprocess through the application', 'verify route/permission decision', 'reconcile output genealogy and quantities',
  ], 'exclusion must preserve its original acceptance criteria');
  assert.ok(run14.evidence.gaps.length > 0, 'excluded scenario remains explicitly uncertified');
  assert.deepEqual(RUN_SCENARIOS.filter((scenario) => scenario.status === RUN_STATUS.PASS).map((scenario) => scenario.id), [
    'RUN-02', 'RUN-03', 'RUN-09', 'RUN-10', 'RUN-11', 'RUN-16', 'RUN-18', 'RUN-19',
  ]);
  const run16 = RUN_SCENARIOS.find((scenario) => scenario.id === 'RUN-16');
  assert.ok(run16.preconditions.some((condition) => /one execution-bound TEST_ONLY preparation totaling 500 kg/.test(condition)));
  assert.ok(run16.preconditions.some((condition) => /versioned default.*06:00\/18:00 CDMX/.test(condition)));
  assert.ok(run16.fixture.entities.includes('one RUN16 500 kg preparation'));
  assert.ok(run16.fixture.entities.includes('two 250 kg container QR/queue links'));
  assert.doesNotMatch(run16.fixture.setup, /two RUN16 preparations|2×250 kg fixture/);
  assert.equal(run16.status, RUN_STATUS.PASS);
});

test('only the approved RUN-08 and RUN-14 exclusions are allowed and criteria remain in the catalog', () => {
  const unauthorized = RUN_SCENARIOS.map((scenario) => scenario.id === 'RUN-07'
    ? { ...scenario, status: RUN_STATUS.EXCLUDED_FROM_GATE }
    : scenario);
  const validation = validateRunCatalog(unauthorized);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /only owner-approved RUN-08\/RUN-14 exclusions/.test(error)));
  const run08 = RUN_SCENARIOS.find((scenario) => scenario.id === 'RUN-08');
  assert.equal(run08.steps.length, 3);
  assert.ok(run08.evidence.gaps.some((gap) => /persisted change run/.test(gap)));
  const run14 = RUN_SCENARIOS.find((scenario) => scenario.id === 'RUN-14');
  assert.equal(run14.steps.length, 3);
  assert.ok(run14.evidence.gaps.some((gap) => /confirmed route/.test(gap)));
});

test('runner evidence artifact includes the complete plan and source contract for all 20 runs', () => {
  const evidence = buildRunCatalogEvidence();
  assert.equal(evidence.catalog_status, 'VALID');
  assert.equal(evidence.record_type, 'RUNNER_CONTRACT_ONLY');
  assert.equal(evidence.industrial_runs_executed, 0);
  assert.deepEqual(evidence.release_gate, {
    scenario_count: 20,
    required_run_count: 18,
    excluded_scenarios: [
      { run_id: 'RUN-08', status: RUN_STATUS.EXCLUDED_FROM_GATE, approval_record: 'docs/qa/RUN08_SCOPE_REVIEW.md' },
      { run_id: 'RUN-14', status: RUN_STATUS.EXCLUDED_FROM_GATE, approval_record: 'docs/qa/RUN14_SCOPE_REVIEW.md' },
    ],
    acceptance_criteria_changed: false,
  });
  assert.deepEqual(evidence.scenarios.map((scenario) => scenario.run_id), EXPECTED_RUN_IDS);
  for (const scenario of evidence.scenarios) {
    assert.ok(scenario.title);
    assert.ok(scenario.preconditions.length > 0);
    assert.ok(scenario.fixture.entities.length > 0);
    assert.ok(scenario.fixture.setup);
    assert.ok(scenario.steps.length > 0);
    assert.ok(scenario.evidence.observed.length > 0 || scenario.evidence.gaps.length > 0);
    assert.ok(scenario.evidence.source);
    assert.equal(scenario.fixture_namespace_template, `TF-${scenario.run_id}-<execution-key>`);
  }
  assert.deepEqual(evidence.scenarios.filter((scenario) => scenario.executor_status === 'IMPLEMENTED_FAIL_CLOSED').map((scenario) => scenario.run_id), [
    'RUN-16', 'RUN-18', 'RUN-19',
  ]);
  assert.equal(evidence.scenarios.find((scenario) => scenario.run_id === 'RUN-01').executor_status, 'FIXTURE_GUARD_ONLY');
  assert.ok(evidence.scenarios.filter((scenario) => scenario.executor_status === 'NOT_IMPLEMENTED').every((scenario) => scenario.executor_blocker));
  assert.equal(evidence.scenarios.find((scenario) => scenario.run_id === 'RUN-18').status_from_evidence, RUN_STATUS.PASS);
});

test('malformed catalogs fail closed and cannot produce a partial runner evidence artifact', () => {
  const incomplete = RUN_SCENARIOS.map((scenario) => ({ ...scenario }));
  incomplete[0].fixture = null;
  const invalidArtifact = buildRunCatalogEvidence(incomplete);
  assert.equal(invalidArtifact.catalog_status, 'INVALID');
  assert.deepEqual(invalidArtifact.scenarios, []);
  assert.ok(invalidArtifact.validation_errors.some((error) => /fixture contract missing/.test(error)));
  assert.equal(validateRunCatalog(null).valid, false);
  const missingEvidence = RUN_SCENARIOS.map((scenario) => ({ ...scenario }));
  missingEvidence[17].evidence = undefined;
  assert.equal(validateRunCatalog(missingEvidence).valid, false);
});

test('RUN-18 reconciliation preserves historical snapshots and records actual execution', () => {
  assert.deepEqual(RUN18_RECONCILIATION.legacySnapshot, { PASS: 4, PARTIAL: 7, 'NOT EXECUTED': 9, run18: RUN_STATUS.PASS });
  assert.deepEqual(RUN18_RECONCILIATION.correctedBeforeRun19, { PASS: 3, PARTIAL: 6, 'NOT EXECUTED': 11, run18: RUN_STATUS.PARTIAL });
  assert.deepEqual(RUN18_RECONCILIATION.priorCurrentSnapshot, { PASS: 4, PARTIAL: 7, 'NOT EXECUTED': 9, run18: RUN_STATUS.PARTIAL, additionalPass: 'RUN-19' });
  assert.deepEqual(RUN18_RECONCILIATION.currentSnapshot, { PASS: 5, PARTIAL: 6, 'NOT EXECUTED': 9, run18: RUN_STATUS.PASS, additionalPass: 'RUN-19' });
  assert.deepEqual(RUN18_RECONCILIATION.certifiedSnapshot, { PASS: 7, PARTIAL: 5, 'NOT EXECUTED': 8, run18: RUN_STATUS.PASS, additionalPasses: ['RUN-11', 'RUN-16'] });
  const run18 = RUN_SCENARIOS.find((scenario) => scenario.id === 'RUN-18');
  assert.equal(run18.status, RUN_STATUS.PASS);
  assert.equal(run18.evidence.gaps.length, 0);
  assert.equal(run18.evidence.concurrency.exactly_once_reconciled, true);
  assert.match(RUN18_RECONCILIATION.source, /RUN-18I/);
});

test('each run owns deterministic, run-scoped fixture identities', () => {
  const first = createRunFixtureIdentity('RUN-20', 'attempt-001');
  const repeat = createRunFixtureIdentity('RUN-20', 'attempt-001');
  const otherRun = createRunFixtureIdentity('RUN-19', 'attempt-001');
  assert.deepEqual(first, repeat);
  assert.equal(first.fixture_id, 'TF-RUN-20-attempt-001');
  assert.notEqual(first.fixture_id, otherRun.fixture_id);
  const allRuns = EXPECTED_RUN_IDS.map((runId) => createRunFixtureIdentity(runId, 'attempt-001'));
  assert.equal(new Set(allRuns.map((fixture) => fixture.fixture_id)).size, 20);
  assert.ok(allRuns.every((fixture) => fixture.execution_key === 'attempt-001'));
  assert.throws(() => createRunFixtureIdentity('RUN-21', 'attempt-001'), TypeError);
  assert.throws(() => createRunFixtureIdentity('RUN-20', '../secret'), TypeError);
});

test('runner catalog requires actual overlap and exact-once evidence for RUN-18', () => {
  assert.match(RUNNER_SAFETY_POLICY.write_gate, /preflight must pass/i);
  assert.match(RUNNER_SAFETY_POLICY.fixture_setup, /application UI\/API flows only after exact target and live role\/permission gates/i);
  assert.match(RUNNER_SAFETY_POLICY.fixture_setup, /never SQL\/DML/i);
  assert.match(RUNNER_SAFETY_POLICY.unit_test_rule, /not industrial RUN evidence/i);

  const run18 = RUN_SCENARIOS.find((scenario) => scenario.id === 'RUN-18');
  assert.equal(run18.status, RUN_STATUS.PASS);
  assert.match(run18.preconditions.join(' '), /ADMIN_ALM[\s\S]*?qr\.generate or qr\.create/i);
  assert.match(run18.fixture.setup, /POST \/api\/qr\/batches/);
  assert.match(run18.fixture.setup, /POST \/api\/qr\/\:qrCode\/print-preview/);
  assert.match(run18.fixture.setup, /No SQL\/DML fixture writes/i);
  assert.equal(run18.evidence.gaps.length, 0);
  assert.equal(run18.evidence.concurrency.overlap_proven, true);

  const unitOnlyPromotion = RUN_SCENARIOS.map((scenario) => scenario.id === 'RUN-18'
    ? { ...scenario, status: RUN_STATUS.PASS, evidence: { ...scenario.evidence, observed: ['unit tests passed'], gaps: [], source: 'unit tests only', concurrency: { mutation_intervals: [], overlap_proven: false, exactly_once_reconciled: false } } }
    : scenario);
  const validation = validateRunCatalog(unitOnlyPromotion);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((error) => /RUN-18 PASS requires two successful overlapping mutation intervals/.test(error)));
});

test('industrial preflight requires every non-secret identity field, not verified=true alone', () => {
  const instanceId = 'a7c185ec-d14f-4a8d-970b-6ba15412c2d1';
  assert.throws(() => assertIndustrialTargetResponse(200, { data: { verified: true } }, instanceId), /complete non-secret identity/);

  const identity = assertIndustrialTargetResponse(200, {
    data: { verified: true, ...TARGET_IDENTITY, instanceId },
  }, instanceId);
  assert.deepEqual(identity, { ...TARGET_IDENTITY, instanceId });

  assert.throws(() => assertIndustrialTargetResponse(200, {
    data: { verified: true, ...TARGET_IDENTITY, profile: 'disposable', instanceId },
  }, instanceId), /identity mismatch: profile/);
});

test('protected preflight parser extracts only requested allowlisted variables', () => {
  const values = parseAuthorizedIndustrialEnv(
    'DB_TEST_INSTANCE_ID=a7c185ec-d14f-4a8d-970b-6ba15412c2d1\nDATABASE_URL=ignored-value',
    ['DB_TEST_INSTANCE_ID'],
  );
  assert.deepEqual(Object.keys(values), ['DB_TEST_INSTANCE_ID']);
});

function run16FixtureEvidence(executionKey = 'attempt-001') {
  const fixture = createRunFixtureIdentity('RUN-16', executionKey);
  const contract = getRun16FixtureContract(fixture);
  const queues = [0, 1].map((index) => ({
    queue_id: 701 + index,
    preparation_id: 801,
    formula_code: contract.formulaCode,
    mixture_qr: contract.containerQrCodes[index],
    balance_kg: 250,
  }));
  const preparation = {
    id: 801,
    folio: contract.preparationFolio,
    formula_code: contract.formulaCode,
    status: 'PREPARADA',
    total_quantity: 500,
    containers: queues.map((queue) => ({ qr_code: queue.mixture_qr, folio: contract.preparationFolio, capacity_kg: 250 })),
  };
  const record = {
    folio: contract.preparationFolio,
    formula_code: contract.formulaCode,
    total_quantity: 500,
    containers: queues.map((queue) => ({ qr_code: queue.mixture_qr, queue_id: queue.queue_id, folio: contract.preparationFolio, capacity_kg: 250 })),
  };
  const containers = queues.map((queue) => ({ queue_id: queue.queue_id, http_status: 200, record: structuredClone(record) }));
  return { fixture, contract, session: { queues }, preparations: [preparation], containers };
}

test('RUN-16 binds two 250 kg QR/queues to one cloned TEST_ONLY 500 kg preparation', () => {
  const evidence = run16FixtureEvidence();
  const result = validateRun16FixtureBinding(evidence);
  assert.equal(result.valid, true, result.errors.join('\n'));
  assert.equal(result.bindings.length, 2);
  assert.equal(new Set(result.bindings.map((binding) => binding.preparation_id)).size, 1);
  assert.ok(result.bindings.every((binding) => binding.preparation_total_kg === 500 && binding.balance_kg === 250));
  assert.ok(result.bindings.every((binding) => binding.formula_code === evidence.contract.formulaCode));

  const genericPrefixOnly = run16FixtureEvidence();
  genericPrefixOnly.session.queues[0].formula_code = 'TEST_ONLY_RUN16';
  assert.equal(validateRun16FixtureBinding(genericPrefixOnly).valid, false);

  const wrongPreparationBinding = run16FixtureEvidence();
  wrongPreparationBinding.containers[0].record.containers[0].queue_id = 999;
  const invalid = validateRun16FixtureBinding(wrongPreparationBinding);
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.some((error) => /both persisted 250 kg queue links/.test(error)));

  const wrongBatchSize = run16FixtureEvidence();
  wrongBatchSize.preparations[0].total_quantity = 250;
  assert.equal(validateRun16FixtureBinding(wrongBatchSize).valid, false);

  const splitPreparations = run16FixtureEvidence();
  splitPreparations.session.queues[1].preparation_id = 802;
  splitPreparations.preparations.push({ ...splitPreparations.preparations[0], id: 802, folio: `${splitPreparations.fixture.fixture_id}-PREP-2` });
  assert.equal(validateRun16FixtureBinding(splitPreparations).valid, false);

  const orphanedSecondPreparation = run16FixtureEvidence();
  orphanedSecondPreparation.preparations.push({ ...orphanedSecondPreparation.preparations[0], id: 802, folio: `${orphanedSecondPreparation.fixture.fixture_id}-PREP-2` });
  assert.equal(validateRun16FixtureBinding(orphanedSecondPreparation).valid, false);
});

test('RUN-16 blocks before close unless the backend-derived incoming shift window is open', () => {
  const schedule = {
    configured: true,
    shifts: [
      { code: 'TURNO_1', label: 'Día', start_time: '06:00', end_time: '18:00' },
      { code: 'TURNO_2', label: 'Noche', start_time: '18:00', end_time: '06:00' },
    ],
    operating_days: [1, 2, 3, 4],
    pending_schedule: null,
  };
  const session = { shift_date: '2026-06-01', shift_code: 'TURNO_1' };
  const beforeStart = validateRun16AcceptanceWindow({ session, schedule, now: new Date('2026-06-01T18:00:00.000Z') });
  assert.equal(beforeStart.valid, false);
  const available = validateRun16AcceptanceWindow({ session, schedule, now: new Date('2026-06-02T01:00:00.000Z') });
  assert.deepEqual(available, { valid: true, suggested: { shift_date: '2026-06-01', shift_code: 'TURNO_2', can_start: true } });
  const unreadable = validateRun16AcceptanceWindow({ session, schedule: null, now: new Date('2026-06-02T01:00:00.000Z') });
  assert.equal(unreadable.valid, false);
  const missingPendingState = { ...schedule };
  delete missingPendingState.pending_schedule;
  assert.equal(validateRun16AcceptanceWindow({ session, schedule: missingPendingState, now: new Date('2026-06-02T01:00:00.000Z') }).valid, false);
  const malformed = { ...schedule, shifts: [{ code: 'TURNO_1' }] };
  assert.equal(validateRun16AcceptanceWindow({ session, schedule: malformed, now: new Date('2026-06-02T01:00:00.000Z') }).valid, false);
});

function run18Evidence(overrides = {}) {
  const fixture = createRunFixtureIdentity('RUN-18', 'concurrent-001');
  const operations = ['A', 'B'].map((suffix, index) => ({
    operation_key: `${fixture.fixture_id}-${suffix}`,
    client_request_key: `${fixture.fixture_id}-${suffix}`,
    folio: `${fixture.fixture_id}-${suffix}`,
    quantity_kg: 1,
    qr_fingerprint: `qr-fingerprint-${suffix}`,
    http_status: 200,
    started_monotonic_ms: index === 0 ? 100 : 150,
    completed_monotonic_ms: index === 0 ? 300 : 350,
  }));
  const evidence = {
    fixture,
    operations,
    before: { warehouse_kg: 5 },
    after: {
      warehouse_kg: 7,
      lots: operations.map((operation) => ({ folio: operation.folio, available_amount: 1, reception_events: 1 })),
    },
    ...overrides,
  };
  return evidence;
}

test('RUN-18 accepts only overlapping real request intervals with two distinct successful operations and exact-once reconciliation', () => {
  const valid = validateRun18ConcurrencyEvidence(run18Evidence());
  assert.equal(valid.valid, true, valid.errors.join('\n'));
  assert.equal(valid.overlap, true);
  assert.equal(valid.reconciliation.actual_delta_kg, 2);

  const sequential = run18Evidence();
  sequential.operations[1].started_monotonic_ms = 301;
  sequential.operations[1].completed_monotonic_ms = 450;
  const sequentialProof = validateRun18ConcurrencyEvidence(sequential);
  assert.equal(sequentialProof.valid, false);
  assert.ok(sequentialProof.errors.some((error) => /temporal overlap/.test(error)));

  const duplicateRequest = run18Evidence();
  duplicateRequest.operations[1].client_request_key = duplicateRequest.operations[0].client_request_key;
  assert.equal(validateRun18ConcurrencyEvidence(duplicateRequest).valid, false);

  const duplicateEvent = run18Evidence();
  duplicateEvent.after.lots[1].reception_events = 2;
  assert.equal(validateRun18ConcurrencyEvidence(duplicateEvent).valid, false);
});

