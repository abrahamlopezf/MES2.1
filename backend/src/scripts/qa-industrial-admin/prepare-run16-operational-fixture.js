'use strict';

// Creates the explicitly authorized RUN-16 TEST_ONLY operational fixture.
// This entry point only uses the protected industrial migrator configuration,
// writes operational rows with INSERT statements, and never opens a session.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const admin = require('./apply-admin');
const transition = require('./verify-fingerprint-transition');
const seal = require('./seal-operating-baseline');
const baselineExtensionModule = require('./industrial-certification-baseline-extension.v1.cjs');

const EXECUTION_KEY_ENV = 'TRACEFLOW_RUN16_EXECUTION_KEY';
const FIXTURE_PREFIX = 'TF-RUN-16-';
const FORMULA_PREFIX = 'TEST_ONLY_RUN16_';
const OUTGOING_ACTOR = 'qa_release_supervisor_extrusion';
const INCOMING_ACTOR = 'qa_run16_supervisor_extrusion_incoming';
const REQUIRED_GUARD_COUNT = 60;
const REQUIRED_FORMULA_ID = 2;
const REQUIRED_FORMULA_INGREDIENT_COUNT = 6;
const PREPARATION_KG = 500;
const CONTAINER_KG = 250;

const INSERT_SQL = Object.freeze({
  batch: `INSERT INTO public.qr_batches
    (uuid,batch_code,quantity,assigned_area_id,status,notes,created_by,created_at,updated_at)
    VALUES($1,$2,2,$3,'CREATED',$4,$5,NOW(),NOW()) RETURNING id,batch_code,quantity`,
  qr: `INSERT INTO public.qr_codes
    (uuid,serial,qr_code,batch_id,purpose,assigned_area_id,current_area_id,status,created_by,is_active,created_at,updated_at)
    VALUES($1,nextval('public.qr_code_serial_seq'),$2,$3,'MIXTURE_CONTAINER',$4,NULL,'EN_USO',$5,TRUE,NOW(),NOW())
    RETURNING id,qr_code,status,purpose`,
  preparation: `INSERT INTO public.process_preparations
    (folio,formula_id,from_area_id,to_area_id,destination_qr_code_id,total_quantity,unit,status,is_silo_kit,
     cost_valuation_status,formula_snapshot,remaining_quantity_kg,notes,metadata,prepared_by,prepared_at,
     shift_session_id,created_at,updated_at)
    VALUES($1,$2,$3,$3,$4,500,'KG','PREPARADA',FALSE,'PENDIENTE',$5::jsonb,500,$6,$7::jsonb,$8,NOW(),$9,NOW(),NOW())
    RETURNING id,folio,formula_id,total_quantity,status,remaining_quantity_kg,shift_session_id`,
  traceable: `INSERT INTO public.traceable_items
    (qr_code_id,item_type,origin_area_id,current_area_id,quantity_initial,quantity_current,unit,status,
     reference_folio,metadata,notes,created_by,created_at,updated_at)
    VALUES($1,'PREPARED_MIX',$2,$2,250,250,'KG','DISPONIBLE',$3,$4::jsonb,$5,$6,NOW(),NOW())
    RETURNING id,qr_code_id,item_type,quantity_initial,quantity_current,status,reference_folio`,
  queue: `INSERT INTO public.extruder_queues
    (extruder_id,consumption_order_qr_id,formula_id,process_preparation_id,shift_session_id,
     mixture_balance_initial_kg,priority,status,is_silo_kit,notes,created_at,updated_at)
    VALUES(1,$1,$2,$3,$4,250,1,'EN_ESPERA',FALSE,$5,NOW(),NOW())
    RETURNING id,extruder_id,formula_id,process_preparation_id,shift_session_id,
      consumption_order_qr_id,mixture_balance_initial_kg,status`,
  event: `INSERT INTO public.traceability_events
    (qr_code_id,uuid,entity_type,entity_id,event_type,from_status,to_status,from_area_id,to_area_id,
     performed_by,notes,metadata,created_at,updated_at)
    VALUES($1,$2,'ProcessPreparation',$3,'GENERACION_MEZCLA','GENERADO','EN_USO',$4,$4,$5,$6,$7::jsonb,NOW(),NOW())
    RETURNING id,qr_code_id,event_type,entity_id`,
});

function canonicalExecutionKey(value) {
  const key = String(value || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(key)) {
    throw new TypeError(`${EXECUTION_KEY_ENV} must contain 1-48 ASCII letters, digits, dot, underscore or hyphen.`);
  }
  return key;
}

function parseSessionId(value) {
  const text = String(value || '').trim();
  if (!/^[1-9][0-9]{0,8}$/.test(text)) {
    throw new TypeError('Pass the positive shift_session_id already opened by the UI/runtime.');
  }
  const sessionId = Number(text);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
    throw new TypeError('The opened shift_session_id is outside the supported range.');
  }
  return sessionId;
}

function buildIdentity(executionKey) {
  const key = canonicalExecutionKey(executionKey);
  const fixtureId = `${FIXTURE_PREFIX}${key}`;
  return Object.freeze({
    executionKey: key,
    fixtureId,
    formulaCode: `${FORMULA_PREFIX}${key}`,
    batchCode: `${fixtureId}-QR-BATCH`,
    preparationFolio: `${fixtureId}-PREP-1`,
    qrCodes: Object.freeze([`${fixtureId}-MIX-1`, `${fixtureId}-MIX-2`]),
    fixtureMarker: `TEST_ONLY:${fixtureId}`,
    preparationKg: PREPARATION_KG,
    containerKg: CONTAINER_KG,
  });
}

function parseJsonArray(value, fieldName) {
  let parsed = value;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { throw new Error(`The existing TEST_ONLY formula has malformed ${fieldName}.`); }
  }
  if (!Array.isArray(parsed)) throw new Error(`The existing TEST_ONLY formula must provide ${fieldName} as an array.`);
  return parsed;
}

function validateSession(session, sessionId) {
  if (!session || Number(session.id) !== Number(sessionId) || session.status !== 'ABIERTO' ||
      !Number.isInteger(Number(session.supervisor_id)) || Number(session.supervisor_id) <= 0 ||
      session.username !== OUTGOING_ACTOR || session.is_active !== true ||
      session.must_change_password !== false || session.role_code !== 'SUPERVISOR_EXTRUSION' ||
      session.role_is_active !== true || session.role_deleted_at != null ||
      session.area_code !== 'EXTRUSION' || !String(session.area_description || '').startsWith('TEST_ONLY:') ||
      !session.shift_date || !session.shift_code || !session.opened_at || session.closed_at != null) {
    throw new Error('The supplied UI session is not an open session owned by the authorized active TEST_ONLY outgoing extrusion supervisor.');
  }
  return Object.freeze({
    id: Number(session.id),
    supervisorId: Number(session.supervisor_id),
    shiftDate: String(session.shift_date),
    shiftCode: String(session.shift_code),
  });
}

function validateActors(rows) {
  const byUsername = new Map((rows || []).map((row) => [row.username, row]));
  if (rows?.length !== 2 || byUsername.size !== 2) {
    throw new Error('Both existing TEST_ONLY RUN-16 supervisors must be present exactly once.');
  }
  for (const username of [OUTGOING_ACTOR, INCOMING_ACTOR]) {
    const actor = byUsername.get(username);
    if (!actor || actor.is_active !== true || actor.must_change_password !== false ||
        actor.role_code !== 'SUPERVISOR_EXTRUSION' || actor.role_is_active !== true || actor.role_deleted_at != null ||
        actor.area_code !== 'EXTRUSION' || !String(actor.area_description || '').startsWith('TEST_ONLY:')) {
      throw new Error(`Required existing TEST_ONLY extrusion supervisor is not valid: ${username}.`);
    }
  }
  if (Number(byUsername.get(OUTGOING_ACTOR).user_id) === Number(byUsername.get(INCOMING_ACTOR).user_id)) {
    throw new Error('RUN-16 outgoing and incoming TEST_ONLY supervisors must be distinct users.');
  }
  return byUsername;
}

function validateExistingFormula(formula, identity) {
  if (!formula || Number(formula.id) !== REQUIRED_FORMULA_ID || formula.code !== identity.formulaCode ||
      formula.is_active !== true || Number(formula.batch_size_kg) !== PREPARATION_KG ||
      !Number.isFinite(Number(formula.cost_index)) || Number(formula.cost_index) <= 0) {
    throw new Error('The exact initialized active TEST_ONLY RUN-16 formula id=2 is missing or differs from its approved contract.');
  }
  const allowed = parseJsonArray(formula.allowed_extruders, 'allowed_extruders').map(Number);
  const restricted = parseJsonArray(formula.restricted_extruders ?? [], 'restricted_extruders').map(Number);
  if (!allowed.includes(1) || restricted.includes(1) || Number(formula.machine_allow_count) !== 1 || formula.machine_is_allowed !== true) {
    throw new Error('The existing TEST_ONLY RUN-16 formula does not allow extruder 1 under its persisted machine policy.');
  }
  if (!Array.isArray(formula.ingredients) || formula.ingredients.length !== REQUIRED_FORMULA_INGREDIENT_COUNT ||
      formula.ingredients.some((item) => item.is_active !== true || !Number.isInteger(Number(item.material_id)) ||
        !Number.isFinite(Number(item.quantity)) || !Number.isFinite(Number(item.percentage)) || !item.unit)) {
    throw new Error('The existing TEST_ONLY RUN-16 formula must retain all six exact active material ingredients.');
  }
  return formula;
}

function buildFormulaSnapshot(formula) {
  return {
    id: Number(formula.id),
    code: formula.code,
    name: formula.name,
    output_color: null,
    batch_size_kg: Number(formula.batch_size_kg),
    cost_index: Number(formula.cost_index),
    expected_yield_pieces: Number(formula.expected_yield_pieces) || null,
    ingredients: formula.ingredients.map((ingredient) => ({
      material_id: Number(ingredient.material_id),
      material_name: ingredient.material_name,
      equivalence_tag_id: ingredient.equivalence_tag_id == null ? null : Number(ingredient.equivalence_tag_id),
      equivalence_tag_name: ingredient.equivalence_tag_name || null,
      quantity: Number(ingredient.quantity),
      percentage: Number(ingredient.percentage),
      unit: ingredient.unit,
    })),
    color_masterbatch_materials: formula.ingredients
      .filter((ingredient) => String(ingredient.material_name || '').toUpperCase().includes('MASTERBATCH'))
      .map((ingredient) => ({
        material_id: Number(ingredient.material_id),
        material_name: ingredient.material_name,
        quantity: Number(ingredient.quantity),
        unit: ingredient.unit,
      })),
  };
}

function assertNoCollisions(collisions) {
  const names = ['batch', 'preparation', 'qr', 'traceable', 'queue', 'event'];
  const present = names.filter((name) => Number(collisions?.[`${name}_count`] || 0) > 0);
  if (present.length) throw new Error(`RUN-16 TEST_ONLY fixture identity collision (${present.join(', ')}); no rows are reused or replaced.`);
  return true;
}

function verifyFixtureProjection({ identity, sessionId, batch, preparation, containers, queues, events }) {
  if (!batch || batch.batch_code !== identity.batchCode || Number(batch.quantity) !== 2 ||
      !String(batch.notes || '').startsWith(`${identity.fixtureMarker}:`) || batch.area_code !== 'EXTRUSION' ||
      Number(batch.created_by) <= 0 || Number(batch.created_by) !== Number(preparation?.prepared_by) ||
      Number(preparation?.prepared_by) !== Number(preparation?.session_supervisor_id)) {
    throw new Error('Persisted RUN-16 QR batch differs from the TEST_ONLY fixture contract.');
  }
  if (!Array.isArray(containers) || containers.length !== 2 || !Array.isArray(queues) || queues.length !== 2 ||
      !Array.isArray(events) || events.length !== 2) {
    throw new Error('RUN-16 must persist exactly two containers, two session queues and two generation events.');
  }
  const expectedCodes = new Set(identity.qrCodes);
  const containerCodes = new Set(containers.map((row) => row.qr_code));
  const destinationQr = containers.find((row) => row.qr_code === identity.qrCodes[0]);
  if (!preparation || preparation.folio !== identity.preparationFolio ||
      preparation.formula_code !== identity.formulaCode || Number(preparation.formula_id) !== REQUIRED_FORMULA_ID ||
      Number(preparation.total_quantity) !== PREPARATION_KG || Number(preparation.remaining_quantity_kg) !== PREPARATION_KG ||
      preparation.status !== 'PREPARADA' || Number(preparation.shift_session_id) !== Number(sessionId) ||
      preparation.fixture_id !== identity.fixtureId || preparation.test_only !== true ||
      Number(preparation.destination_qr_code_id) !== Number(destinationQr?.qr_id)) {
    throw new Error('Persisted RUN-16 preparation differs from the 500 kg TEST_ONLY session/formula contract.');
  }
  const queueCodes = new Set(queues.map((row) => row.consumption_order_qr_id));
  const totalKg = containers.reduce((sum, row) => sum + Number(row.quantity_current), 0);
  if (containerCodes.size !== 2 || queueCodes.size !== 2 ||
      identity.qrCodes.some((code) => !containerCodes.has(code) || !queueCodes.has(code)) ||
      containers.some((row) => row.item_type !== 'PREPARED_MIX' || row.qr_status !== 'EN_USO' ||
        row.purpose !== 'MIXTURE_CONTAINER' || row.trace_status !== 'DISPONIBLE' ||
        Number(row.quantity_initial) !== CONTAINER_KG || Number(row.quantity_current) !== CONTAINER_KG ||
        row.reference_folio !== identity.preparationFolio || row.fixture_id !== identity.fixtureId || row.test_only !== true ||
        Number(row.created_by) !== Number(batch.created_by) || Number(row.assigned_area_id) !== Number(batch.assigned_area_id)) ||
      Number(totalKg) !== PREPARATION_KG) {
    throw new Error('RUN-16 container QR/traceability rows do not balance exactly to the 500 kg preparation.');
  }
  if (queues.some((row) => !expectedCodes.has(row.consumption_order_qr_id) ||
      Number(row.extruder_id) !== 1 || Number(row.formula_id) !== REQUIRED_FORMULA_ID ||
      Number(row.process_preparation_id) !== Number(preparation.id) || Number(row.shift_session_id) !== Number(sessionId) ||
      Number(row.mixture_balance_initial_kg) !== CONTAINER_KG || row.status !== 'EN_ESPERA' || row.fixture_id !== identity.fixtureId)) {
    throw new Error('RUN-16 queue rows do not share the exact session, preparation, formula and 250 kg container balances.');
  }
  const eventCodes = new Set(events.map((row) => row.qr_code));
  if (eventCodes.size !== 2 || events.some((row) => !expectedCodes.has(row.qr_code) ||
      row.event_type !== 'GENERACION_MEZCLA' || row.fixture_id !== identity.fixtureId || row.test_only !== true ||
      Number(row.performed_by) !== Number(batch.created_by))) {
    throw new Error('RUN-16 traceability generation events do not bind exactly to the TEST_ONLY container QRs.');
  }
  return Object.freeze({
    batchId: Number(batch.id),
    preparationId: Number(preparation.id),
    queueIds: Object.freeze(queues.map((row) => Number(row.id)).sort((a, b) => a - b)),
    qrCodes: Object.freeze([...identity.qrCodes]),
    preparationKg: PREPARATION_KG,
    containerKg: Object.freeze([CONTAINER_KG, CONTAINER_KG]),
    queueBalanceKg: Number(queues.reduce((sum, row) => sum + Number(row.mixture_balance_initial_kg), 0)),
    generationEvents: events.length,
  });
}

function readProtectedJsonArtifact(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Protected industrial evidence must be a regular file.');
  const bytes = fs.readFileSync(file);
  return {
    document: JSON.parse(bytes.toString('utf8')),
    fileSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

function loadSealedEvidence(protectedEnv) {
  const protectedDirectory = transition.getProtectedDirectory();
  const { baseline, fileSha256: baselineFileSha256 } = transition.loadPinnedBaseline(protectedDirectory);
  const candidate = readProtectedJsonArtifact(transition.candidateArtifactPath(protectedDirectory));
  const initialization = readProtectedJsonArtifact(seal.getInitReportPath(protectedDirectory));
  const operating = readProtectedJsonArtifact(seal.getOperatingBaselinePath(protectedDirectory));

  seal.assertOperatingBaselineContract(operating.document);
  seal.assertInitializationReport({
    report: initialization.document,
    reportFileSha256: initialization.fileSha256,
    baseline,
    baselineFileSha256,
    candidateReport: candidate.document,
    candidateArtifactFileSha256: candidate.fileSha256,
    expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
    protectedDirectory,
  });
  const evidence = operating.document.transitionEvidence;
  if (evidence.initializationReportFileSha256 !== initialization.fileSha256 ||
      evidence.initializationReportPayloadSha256 !== initialization.document.artifactSeal?.payloadSha256 ||
      evidence.initializationPlanSha256 !== initialization.document.planSha256 ||
      evidence.initializationTarget?.instanceId !== initialization.document.target?.instanceId ||
      evidence.initializationTarget?.database !== initialization.document.target?.database ||
      evidence.candidateFileSha256 !== candidate.fileSha256 ||
      evidence.candidatePayloadSha256 !== candidate.document.artifactSeal?.payloadSha256) {
    throw new Error('Committed initialization evidence is not bound to the sealed operating baseline.');
  }
  if (admin.compareFingerprint(initialization.document.afterV3, operating.document.operatingFingerprint).length) {
    throw new Error('The sealed operating baseline differs from the initialization v3 fingerprint.');
  }
  transition.assertCandidateArtifactContract(candidate.document, baseline, baselineFileSha256);
  const baselineExtension = admin.loadOptionalBaselineExtension({
    directory: protectedDirectory,
    expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
    extensionModule: baselineExtensionModule,
  });
  return Object.freeze({
    protectedDirectory,
    baseline,
    initializationReport: initialization.document,
    operatingBaseline: operating.document,
    baselineExtension,
  });
}

async function verifySealedTargetAndBaseline(client, protectedEnv, sealed) {
  await admin.assertTarget(client, protectedEnv);
  const sequences = await admin.resolvedSequences(client);
  await admin.assertRuntimeAcl(client, sequences, { after: true });

  const liveV2 = await admin.fingerprintHistoricalV2(client, sealed.baseline);
  const liveV3 = await admin.fingerprintCandidateV3(client);
  if (sealed.baselineExtension) {
    admin.assertLiveFingerprintAgainstApprovedBaseline({
      liveHistoricalV2: liveV2,
      liveCandidateV3: liveV3,
      operatingBaseline: sealed.operatingBaseline,
      baselineExtension: sealed.baselineExtension,
      expectedInstanceId: protectedEnv.DB_TEST_INSTANCE_ID,
      extensionModule: baselineExtensionModule,
    });
    const historicalRows = await baselineExtensionModule.readRowHashSnapshots(client, admin.MASTER_DATA_TABLES, {
      historical: true,
      historicalBaseline: sealed.baseline,
    });
    admin.assertExtensionHistoricalRowHashes(historicalRows, sealed.baselineExtension.document);
  } else {
    const historicalRows = await seal.readHistoricalV2RowHashes(client, sealed.baseline);
    seal.assertCurrentHistoricalRowsPreserved(sealed.initializationReport, historicalRows);
    seal.assertLiveFingerprintsMatchInit(liveV2, liveV3, sealed.initializationReport);
    if (admin.compareFingerprint(liveV3, sealed.operatingBaseline.operatingFingerprint).length) {
      throw new Error('Live Master Data fingerprint v3 differs from the sealed operating baseline.');
    }
  }
  return Object.freeze({
    historicalBaselineSha256: sealed.baseline.globalMasterDataSha256,
    postInitializationFingerprintV2: sealed.initializationReport.afterV2.globalMasterDataSha256,
    postExtensionHistoricalFingerprintV2: sealed.baselineExtension ? liveV2.globalMasterDataSha256 : null,
    operatingFingerprintV3: liveV3.globalMasterDataSha256,
    guardCount: REQUIRED_GUARD_COUNT,
  });
}

async function readSessionAndActors(client, sessionId, { lock = true } = {}) {
  const actorResult = await client.query(`
    SELECT u.id AS user_id,u.username,u.is_active,u.must_change_password,
           r.code AS role_code,r.is_active AS role_is_active,r.deleted_at AS role_deleted_at,
           a.code AS area_code,a.description AS area_description
      FROM public.users u
      JOIN public.roles r ON r.id=u.role_id
      JOIN public.areas a ON a.id=r.area_id
     WHERE u.username=ANY($1::text[])
     ORDER BY u.username
  `, [[OUTGOING_ACTOR, INCOMING_ACTOR]]);
  const actorByUsername = validateActors(actorResult.rows);
  const sessionResult = await client.query(`
    SELECT s.id,s.shift_date,s.shift_code,s.status,s.supervisor_id,s.opened_at,s.closed_at,
           u.username,u.is_active,u.must_change_password,r.code AS role_code,
           r.is_active AS role_is_active,r.deleted_at AS role_deleted_at,
           a.code AS area_code,a.description AS area_description
      FROM public.extrusion_shift_sessions s
      JOIN public.users u ON u.id=s.supervisor_id
      JOIN public.roles r ON r.id=u.role_id
      JOIN public.areas a ON a.id=r.area_id
     WHERE s.id=$1
     ${lock ? 'FOR SHARE OF s,u,r,a' : ''}
  `, [sessionId]);
  const session = validateSession(sessionResult.rows[0], sessionId);
  const outgoingUser = actorByUsername.get(OUTGOING_ACTOR);
  if (Number(session.supervisorId) !== Number(outgoingUser.user_id)) {
    throw new Error('The UI-opened RUN-16 shift session is not owned by qa_release_supervisor_extrusion.');
  }
  return { session, actors: actorByUsername };
}

async function readAreaAndMachine(client) {
  const [areaResult, machineResult] = await Promise.all([
    client.query("SELECT id,code,is_active FROM public.areas WHERE code='EXTRUSION' ORDER BY id"),
    client.query("SELECT id,status,is_active FROM public.extruders WHERE id=1 ORDER BY id"),
  ]);
  const area = areaResult.rows.filter((row) => row.is_active === true);
  if (areaResult.rowCount !== 1 || area.length !== 1 || machineResult.rowCount !== 1 ||
      machineResult.rows[0].is_active !== true || machineResult.rows[0].status !== 'ACTIVE') {
    throw new Error('RUN-16 requires exactly one active EXTRUSION area and the already initialized active extruder id=1.');
  }
  return Object.freeze({ areaId: Number(area[0].id), extruderId: Number(machineResult.rows[0].id) });
}

async function readExistingFormula(client, identity) {
  const result = await client.query(`
    SELECT f.id,f.code,f.name,f.description,f.batch_size_kg,f.cost_index,
           f.expected_yield_pieces,f.expected_yield_kg,f.allowed_extruders,f.restricted_extruders,f.is_active,
           (SELECT count(*)::int FROM public.extrusoras_formulas ef WHERE ef.formula_id=f.id AND ef.extruder_id=1) AS machine_allow_count,
           EXISTS(SELECT 1 FROM public.extrusoras_formulas ef WHERE ef.formula_id=f.id AND ef.extruder_id=1 AND ef.is_allowed IS TRUE) AS machine_is_allowed,
           COALESCE(json_agg(json_build_object(
             'material_id',fi.material_id,'material_name',m.name,
             'equivalence_tag_id',fi.equivalence_tag_id,'equivalence_tag_name',t.name,
             'quantity',fi.quantity,'percentage',fi.percentage,'unit',fi.unit,
             'is_active',m.is_active
           ) ORDER BY fi.id) FILTER (WHERE fi.id IS NOT NULL),'[]'::json) AS ingredients
      FROM public.formulas f
      LEFT JOIN public.formula_ingredients fi ON fi.formula_id=f.id
      LEFT JOIN public.materials m ON m.id=fi.material_id
      LEFT JOIN public.tags t ON t.id=fi.equivalence_tag_id
     WHERE f.code=$1
     GROUP BY f.id
  `, [identity.formulaCode]);
  if (result.rowCount !== 1) throw new Error(`The existing initialized RUN-16 formula ${identity.formulaCode} is missing or duplicated.`);
  return validateExistingFormula(result.rows[0], identity);
}

async function assertNoFixtureCollisions(client, identity) {
  const result = await client.query(`
    SELECT
      (SELECT count(*)::int FROM public.qr_batches WHERE batch_code=$1) AS batch_count,
      (SELECT count(*)::int FROM public.process_preparations WHERE folio=$2 OR metadata->>'fixture_id'=$3) AS preparation_count,
      (SELECT count(*)::int FROM public.qr_codes WHERE upper(qr_code)=ANY($4::text[])) AS qr_count,
      (SELECT count(*)::int FROM public.traceable_items WHERE reference_folio=$2 OR metadata->>'fixture_id'=$3) AS traceable_count,
      (SELECT count(*)::int FROM public.extruder_queues WHERE consumption_order_qr_id=ANY($4::text[]) OR notes LIKE $5) AS queue_count,
      (SELECT count(*)::int FROM public.traceability_events WHERE metadata->>'fixture_id'=$3) AS event_count
  `, [identity.batchCode, identity.preparationFolio, identity.fixtureId, identity.qrCodes, `${identity.fixtureMarker}%`]);
  assertNoCollisions(result.rows[0]);
}

async function readContainerIds(client, identity) {
  const rows = await client.query('SELECT id,qr_code FROM public.qr_codes WHERE qr_code=ANY($1::text[]) ORDER BY qr_code', [identity.qrCodes]);
  if (rows.rowCount !== 0) throw new Error('RUN-16 QR identity collision was detected immediately before INSERT.');
}

async function insertFixture(client, { identity, session, formula, location }) {
  const actorId = session.supervisorId;
  const formulaSnapshot = buildFormulaSnapshot(formula);
  const fixtureNotes = `${identity.fixtureMarker}: Synthetic TEST_ONLY preparation for RUN-16; no raw material consumption or physical weighing is represented.`;
  const batch = (await client.query(INSERT_SQL.batch, [
    crypto.randomUUID(), identity.batchCode, location.areaId, fixtureNotes, actorId,
  ])).rows[0];

  const qrRows = [];
  for (const qrCode of identity.qrCodes) {
    const result = await client.query(INSERT_SQL.qr, [
      crypto.randomUUID(), qrCode, batch.id, location.areaId, actorId,
    ]);
    qrRows.push(result.rows[0]);
  }

  const preparationMetadata = {
    fixture_id: identity.fixtureId,
    execution_key: identity.executionKey,
    test_only: true,
    synthetic: true,
    physical_weighing: false,
    container_qr_codes: identity.qrCodes,
    container_weights_kg: [CONTAINER_KG, CONTAINER_KG],
  };
  const preparation = (await client.query(INSERT_SQL.preparation, [
    identity.preparationFolio, Number(formula.id), location.areaId, Number(qrRows[0].id),
    JSON.stringify(formulaSnapshot), fixtureNotes, JSON.stringify(preparationMetadata), actorId, session.id,
  ])).rows[0];

  const traceableRows = [];
  const queueRows = [];
  for (let index = 0; index < qrRows.length; index += 1) {
    const qr = qrRows[index];
    const containerNumber = index + 1;
    const traceableMetadata = {
      fixture_id: identity.fixtureId,
      execution_key: identity.executionKey,
      test_only: true,
      synthetic: true,
      container_number: containerNumber,
      total_containers: 2,
      extruder_id: location.extruderId,
      preparation_id: Number(preparation.id),
      output_pti_product_id: null,
      output_pti_color: null,
      transformed_cost_per_kg: null,
      cost_valuation_status: 'PENDIENTE',
    };
    const traceable = (await client.query(INSERT_SQL.traceable, [
      Number(qr.id), location.areaId, identity.preparationFolio, JSON.stringify(traceableMetadata), fixtureNotes, actorId,
    ])).rows[0];
    traceableRows.push(traceable);

    const queueNote = `${identity.fixtureMarker}: Contenedor ${containerNumber}/2, TEST_ONLY, saldo sintético ${CONTAINER_KG} kg; sin consumo de materiales.`;
    const queue = (await client.query(INSERT_SQL.queue, [
      qr.qr_code, Number(formula.id), Number(preparation.id), session.id, queueNote,
    ])).rows[0];
    queueRows.push(queue);

    const eventMetadata = {
      fixture_id: identity.fixtureId,
      execution_key: identity.executionKey,
      test_only: true,
      synthetic: true,
      preparation_id: Number(preparation.id),
      shift_session_id: session.id,
      queue_id: Number(queue.id),
      container_number: containerNumber,
      container_weight_kg: CONTAINER_KG,
      total_quantity_kg: PREPARATION_KG,
      physical_weighing: false,
    };
    await client.query(INSERT_SQL.event, [
      Number(qr.id), crypto.randomUUID(), String(preparation.id), location.areaId, actorId,
      `${identity.fixtureMarker}: Generación sintética del contenedor ${containerNumber}/2 (${CONTAINER_KG} kg), ligada a RUN-16; no representa pesaje real.`,
      JSON.stringify(eventMetadata),
    ]);
  }
  return { batch, preparation, qrRows, traceableRows, queueRows };
}

async function readFixtureProjection(client, identity, sessionId) {
  const [batchResult, preparationResult, containerResult, queueResult, eventResult] = await Promise.all([
    client.query(`SELECT b.id,b.batch_code,b.quantity,b.notes,b.created_by,b.assigned_area_id,a.code AS area_code
      FROM public.qr_batches b JOIN public.areas a ON a.id=b.assigned_area_id WHERE b.batch_code=$1`, [identity.batchCode]),
    client.query(`SELECT p.id,p.folio,p.formula_id,p.destination_qr_code_id,f.code AS formula_code,p.total_quantity,p.remaining_quantity_kg,
             p.prepared_by,s.supervisor_id AS session_supervisor_id,
             p.status,p.shift_session_id,p.metadata->>'fixture_id' AS fixture_id,
             (p.metadata->>'test_only')::boolean AS test_only
      FROM public.process_preparations p JOIN public.formulas f ON f.id=p.formula_id
      JOIN public.extrusion_shift_sessions s ON s.id=p.shift_session_id
      WHERE p.folio=$1`, [identity.preparationFolio]),
    client.query(`SELECT q.id AS qr_id,q.qr_code,q.assigned_area_id,q.purpose,q.status AS qr_status,ti.id AS traceable_id,ti.item_type,
             ti.quantity_initial,ti.quantity_current,ti.status AS trace_status,ti.reference_folio,
             ti.metadata->>'fixture_id' AS fixture_id,(ti.metadata->>'test_only')::boolean AS test_only,ti.created_by
      FROM public.qr_codes q JOIN public.qr_batches b ON b.id=q.batch_id
      LEFT JOIN public.traceable_items ti ON ti.qr_code_id=q.id
      WHERE b.batch_code=$1 ORDER BY q.qr_code`, [identity.batchCode]),
    client.query(`SELECT id,extruder_id,formula_id,process_preparation_id,shift_session_id,
             consumption_order_qr_id,mixture_balance_initial_kg,status,notes,
             substring(notes from 'TEST_ONLY:(TF-RUN-16-[A-Za-z0-9._-]+)') AS fixture_id
      FROM public.extruder_queues WHERE shift_session_id=$1 AND consumption_order_qr_id=ANY($2::text[])
      ORDER BY consumption_order_qr_id`, [sessionId, identity.qrCodes]),
    client.query(`SELECT q.qr_code,e.event_type,e.performed_by,e.metadata->>'fixture_id' AS fixture_id,
             (e.metadata->>'test_only')::boolean AS test_only
      FROM public.traceability_events e JOIN public.qr_codes q ON q.id=e.qr_code_id
      WHERE q.qr_code=ANY($1::text[]) AND e.event_type='GENERACION_MEZCLA'
      ORDER BY q.qr_code`, [identity.qrCodes]),
  ]);
  return {
    batch: batchResult.rows[0] || null,
    preparation: preparationResult.rows[0] || null,
    containers: containerResult.rows,
    queues: queueResult.rows,
    events: eventResult.rows.map((row) => ({ ...row, qr_code: row.qr_code })),
  };
}

async function assertGateAndFixture(client, { protectedEnv, sealed, identity, sessionId, checkFixture }) {
  const target = await verifySealedTargetAndBaseline(client, protectedEnv, sealed);
  await readSessionAndActors(client, sessionId, { lock: false });
  const fixture = checkFixture ? await readFixtureProjection(client, identity, sessionId) : null;
  const projection = fixture ? verifyFixtureProjection({ identity, sessionId, ...fixture }) : null;
  return { target, fixture: projection };
}

async function prepareRun16Fixture({ client, protectedEnv, executionKey, sessionId }) {
  if (!client || typeof client.query !== 'function') throw new TypeError('An already authorized PostgreSQL client is required.');
  const identity = buildIdentity(executionKey);
  const parsedSessionId = parseSessionId(sessionId);
  const sealed = loadSealedEvidence(protectedEnv);
  let transactionOpen = false;
  let committed = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    transactionOpen = true;

    // These are SELECT-only target, HBA/ACL, protected-baseline and reference
    // checks. They run immediately before the first INSERT in this transaction.
    const beforeGate = await verifySealedTargetAndBaseline(client, protectedEnv, sealed);
    const { session } = await readSessionAndActors(client, parsedSessionId);
    const location = await readAreaAndMachine(client);
    const formula = await readExistingFormula(client, identity);
    await assertNoFixtureCollisions(client, identity);
    await readContainerIds(client, identity);

    await insertFixture(client, { identity, session, formula, location });
    const inTransaction = await assertGateAndFixture(client, {
      protectedEnv, sealed, identity, sessionId: parsedSessionId, checkFixture: true,
    });
    await client.query('COMMIT');
    transactionOpen = false;
    committed = true;

    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    transactionOpen = true;
    const after = await assertGateAndFixture(client, {
      protectedEnv, sealed, identity, sessionId: parsedSessionId, checkFixture: true,
    });
    await client.query('COMMIT');
    transactionOpen = false;
    return Object.freeze({
      target: admin.TARGET.database,
      instanceId: protectedEnv.DB_TEST_INSTANCE_ID,
      executionKey: identity.executionKey,
      fixtureId: identity.fixtureId,
      sessionId: parsedSessionId,
      committed,
      guardCountBefore: beforeGate.guardCount,
      guardCountAfter: after.target.guardCount,
      fingerprintV3Before: beforeGate.operatingFingerprintV3,
      fingerprintV3After: after.target.operatingFingerprintV3,
      historicalBaselineSha256: sealed.baseline.globalMasterDataSha256,
      postInitializationFingerprintV2Before: beforeGate.postInitializationFingerprintV2,
      postInitializationFingerprintV2After: after.target.postInitializationFingerprintV2,
      postExtensionHistoricalFingerprintV2Before: beforeGate.postExtensionHistoricalFingerprintV2,
      postExtensionHistoricalFingerprintV2After: after.target.postExtensionHistoricalFingerprintV2,
      fixture: inTransaction.fixture,
      verifiedAfterCommit: after.fixture,
      writePolicy: 'SERIALIZABLE transaction; INSERT only; no material consumption; no Master Data writes',
    });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    if (committed) error.message = `Fixture committed, but post-commit read-only verification failed: ${error.message}`;
    throw error;
  }
}

async function main(argv = process.argv.slice(2), env = process.env) {
  let client;
  try {
    if (argv.length !== 1) throw new TypeError('Usage: node prepare-run16-operational-fixture.js <ui-opened-shift_session_id>');
    const executionKey = canonicalExecutionKey(env[EXECUTION_KEY_ENV]);
    const sessionId = parseSessionId(argv[0]);
    // Reads only %LOCALAPPDATA%\TraceFlow\qa-industrial protected evidence and credentials.
    const protectedEnv = transition.loadProtectedConfig();
    client = await admin.openTargetConnection(protectedEnv);
    const output = await prepareRun16Fixture({ client, protectedEnv, executionKey, sessionId });
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    const safeMessage = transition.redactCredentialValues(String(error.message || 'RUN-16 fixture preparation failed.'));
    process.stderr.write(`RUN-16 TEST_ONLY fixture preparation failed closed (${error.code || 'CHECK_FAILED'}): ${safeMessage}\n`);
    process.exitCode = 1;
  } finally {
    if (client?._connected) await client.end().catch(() => {});
  }
}

if (require.main === module) main();

module.exports = {
  EXECUTION_KEY_ENV,
  OUTGOING_ACTOR,
  INCOMING_ACTOR,
  REQUIRED_GUARD_COUNT,
  REQUIRED_FORMULA_ID,
  PREPARATION_KG,
  CONTAINER_KG,
  INSERT_SQL,
  canonicalExecutionKey,
  parseSessionId,
  buildIdentity,
  validateSession,
  validateActors,
  validateExistingFormula,
  buildFormulaSnapshot,
  assertNoCollisions,
  verifyFixtureProjection,
  loadSealedEvidence,
  verifySealedTargetAndBaseline,
  prepareRun16Fixture,
  main,
};
