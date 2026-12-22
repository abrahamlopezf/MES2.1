'use strict';

const RUN_STATUS = Object.freeze({
  PASS: 'PASS',
  PARTIAL: 'PARTIAL',
  NOT_EXECUTED: 'NOT EXECUTED',
  EXCLUDED_FROM_GATE: 'EXCLUDED FROM GATE — NOT CERTIFIED',
});

const RUN_CATALOG_SOURCE = Object.freeze([
  'docs/qa/QA_MASTER_REPORT.md: RUN-01..20 matrix and 2026-12-11/12 updates',
  'docs/qa/RELEASE_INTEGRATION_MANIFEST.md: RUN-19 execution evidence and RUN-18 reconciliation',
]);

const RUNNER_SAFETY_POLICY = Object.freeze({
  write_gate: 'The authorized industrial disposable preflight must pass before any mutation.',
  fixture_setup: 'Approved application UI/API flows only after exact target and live role/permission gates, or an independently approved TEST_ONLY seeder; never SQL/DML from the E2E runner.',
  target_scope: 'Authorized industrial disposable target only; fail closed without fallback.',
  unit_test_rule: 'Pure/unit test success is not industrial RUN evidence.',
  catalog_rule: 'Catalog contract output records plans and cited evidence; it never counts as an executed industrial run.',
});

const RUN18_RECONCILIATION = Object.freeze({
  legacySnapshot: Object.freeze({ PASS: 4, PARTIAL: 7, 'NOT EXECUTED': 9, run18: RUN_STATUS.PASS }),
  correctedBeforeRun19: Object.freeze({ PASS: 3, PARTIAL: 6, 'NOT EXECUTED': 11, run18: RUN_STATUS.PARTIAL }),
  priorCurrentSnapshot: Object.freeze({ PASS: 4, PARTIAL: 7, 'NOT EXECUTED': 9, run18: RUN_STATUS.PARTIAL, additionalPass: 'RUN-19' }),
  currentSnapshot: Object.freeze({ PASS: 5, PARTIAL: 6, 'NOT EXECUTED': 9, run18: RUN_STATUS.PASS, additionalPass: 'RUN-19' }),
  certifiedSnapshot: Object.freeze({ PASS: 7, PARTIAL: 5, 'NOT EXECUTED': 8, run18: RUN_STATUS.PASS, additionalPasses: ['RUN-11', 'RUN-16'] }),
  source: 'Historical RUN-18I lacked overlap evidence and remained PARTIAL. A subsequent actual RUN-18 execution captured overlapping successful HTTP requests and independent exact-once inventory/lot/event reconciliation; protected evidence SHA-256 406cbd70100d2a24eb4ccbe462ce28f518cea93f7dcc8e2b9b76737cfa21c1b2.',
});

const RUN_SCENARIOS = Object.freeze([
  {
    id: 'RUN-01', title: 'Almacén → Mezcla → Extrusión → Telares', status: RUN_STATUS.NOT_EXECUTED,
    preconditions: ['TEST_ONLY material/QR and complete, compatible formula/BOM chain', 'fresh extrusion session, queue, rack and confirmed downstream destination'],
    fixture: { entities: ['receipt', 'formula', 'extrusion session/queue', 'rack', 'loom BOM', 'destination'], setup: 'Independent TEST_ONLY records; establish stock and custody through approved UI flows; no SQL/DML fixture writes.' },
    steps: ['receive material', 'prepare mix', 'load and produce PTI', 'record rack/loom ingress', 'reconcile end-to-end genealogy and balances'],
    evidence: { observed: [], gaps: ['single UI chain linking all areas and final reconciliation'], source: RUN_CATALOG_SOURCE[0] },
    executor: { file: 'industrial-runs.spec.cjs', test: 'RUN-01 cadena industrial completa', mode: 'fail-closed fixture guard; no mutation' },
  },
  {
    id: 'RUN-02', title: 'Recepción de varios lotes', status: RUN_STATUS.PASS,
    preconditions: ['active TEST_ONLY KG material', 'two independent lot folios and valid virgin reception QR identities', 'active Almacén location'],
    fixture: { entities: ['material', 'two lots', 'two QR labels', 'location'], setup: 'Use a fresh RUN-02 fixture namespace and real receipt UI; do not reuse operational rows.' },
    steps: ['receive two lots from the real form', 'read back inventory, lots and QR events', 'reconcile aggregate and per-lot quantities'],
    evidence: { observed: ['5 kg received in two lots', 'aggregate 5→10 kg', 'two RECEPTION events', 'no extra inventory movement under the documented contract'], gaps: [], source: 'QA_MASTER_REPORT.md: RUN-02 evidence dated 2026-12-09; latest matrix 2026-12-11/12' },
    executor: null,
  },
  {
    id: 'RUN-03', title: 'Consumo FIFO', status: RUN_STATUS.PASS,
    preconditions: ['fresh TEST_ONLY order and two eligible lots with deterministic FIFO order', 'authorized consumer and virgin QR per lot'],
    fixture: { entities: ['two inventory lots', 'consumption order', 'lot QR identities'], setup: 'Create/receive independent TEST_ONLY stock through approved UI; assign a unique RUN-03 key.' },
    steps: ['create a consumption order', 'scan lots in FIFO order', 'reconcile order, lot balances, movements and traceability events'],
    evidence: { observed: ['5 kg order consumed from 2 kg + 3 kg lots in FIFO order', 'aggregate 5→0 kg', 'two movements and QR events linked to their parent lots'], gaps: [], source: 'QA_MASTER_REPORT.md: RUN-03 persisted UI evidence dated 2026-12-10; latest matrix 2026-12-11/12' },
    executor: null,
  },
  {
    id: 'RUN-04', title: 'Mezcla en un contenedor', status: RUN_STATUS.NOT_EXECUTED,
    preconditions: ['active TEST_ONLY formula with complete recipe', 'independent stock/lot coverage', 'one virgin container QR and open shift'],
    fixture: { entities: ['formula', 'stock lots', 'container QR', 'shift'], setup: 'Build the run-specific stock and container through approved UI flows.' },
    steps: ['prepare one complete container', 'read back recipe consumption and container balance', 'reconcile genealogy and queue state'],
    evidence: { observed: [], gaps: ['persisted one-container preparation with complete balance reconciliation'], source: RUN_CATALOG_SOURCE[0] },
    executor: null,
  },
  {
    id: 'RUN-05', title: 'Mezcla en múltiples contenedores', status: RUN_STATUS.NOT_EXECUTED,
    preconditions: ['active TEST_ONLY formula and sufficient independent stock', 'multiple virgin container QR labels', 'open shift'],
    fixture: { entities: ['formula', 'stock lots', 'container QR set', 'shift'], setup: 'Create a new container set per RUN-05 execution; no SQL fixture insertion.' },
    steps: ['prepare across multiple containers', 'reconcile produced quantity, distribution and remainders', 'read persisted genealogy and queue state'],
    evidence: { observed: [], gaps: ['independent persisted run proving complete distribution and remaining balances'], source: RUN_CATALOG_SOURCE[0] },
    executor: null,
  },
  {
    id: 'RUN-06', title: 'Traslado entre extrusoras', status: RUN_STATUS.PARTIAL,
    preconditions: ['two authorized extruders', 'fresh open shift and an eligible queued mixture', 'fixture ownership and traceability recorded'],
    fixture: { entities: ['two extruders', 'shift', 'mixture queue'], setup: 'Use a unique TEST_ONLY mixture/shift through the real terminal.' },
    steps: ['transfer the mixture between extruders', 'confirm source and destination queue states', 'reconcile balance and area custody through final state'],
    evidence: { observed: ['focused transfer suite passed'], gaps: ['complete industrial run covering change sequence, final balance and inter-area custody'], source: 'QA_MASTER_REPORT.md: latest matrix and integration notes dated 2026-12-11/12' },
    executor: null,
  },
  {
    id: 'RUN-07', title: 'Cambio de producción', status: RUN_STATUS.PARTIAL,
    preconditions: ['isolated baseline production/queue state', 'two compatible active TEST_ONLY formulas', 'authorized supervisor and open shift'],
    fixture: { entities: ['two formulas', 'production state', 'queue', 'shift'], setup: 'Create an independent TEST_ONLY sequence via application UI.' },
    steps: ['run the initial product', 'perform the authorized changeover', 'reconcile product, queue, material and mass-balance state'],
    evidence: { observed: ['One persisted TEST_ONLY switch, transition 1; source 250 = 180 + 10 + 60 kg, target 250 = 12.5 + 237.5 kg. Protected journal SHA-256 8ec972b07620ccb507c9dc60f36f4bf5ef5ccec621df8935716e6195348bc708.'], gaps: ['Owner retained the current mass projection. Source API reports 22.5 kg scrap and -12.5 kg variance by including incoming transition scrap.'], source: 'Protected run07-changeover-execution.v5.C183584E-12A5-43B2-9C3B-7403F83DCBAF.journal.jsonl' },
    executor: null,
  },
  {
    id: 'RUN-08', title: 'Cambio de PTI', status: RUN_STATUS.EXCLUDED_FROM_GATE,
    preconditions: ['authorized active PTIs with explicit compatibility contracts', 'independent input mixture and output QR identities'],
    fixture: { entities: ['compatible and incompatible PTIs', 'mixture', 'output QR'], setup: 'Provision the exact tested identities only through an approved TEST_ONLY fixture workflow.' },
    steps: ['attempt the PTI change', 'verify compatibility decision', 'reconcile quantity and output genealogy'],
    evidence: { observed: [], gaps: ['one persisted change run including incompatibility, quantities and genealogy'], source: RUN_CATALOG_SOURCE[0] },
    executor: null,
  },
  {
    id: 'RUN-09', title: 'Cambio de rack', status: RUN_STATUS.PASS,
    preconditions: ['at least two TEST_ONLY racks and an eligible production/queue', 'known custody and measured input/output'],
    fixture: { entities: ['two racks', 'production entry', 'queue', 'shift'], setup: 'Create run-scoped rack identities; do not reuse historical racks.' },
    steps: ['perform the rack change through the UI', 'read back each rack and custody state', 'reconcile quantities and final queue state'],
    evidence: { observed: ['Two isolated racks received 100 pieces and 90 kg each; persisted custody, genealogy and 250 = 180 + 10 + 60 kg reconciled. Journal SHA-256 76bac7f6dbfede6bbf5ec486f90d75a679f46a840373cd11aca48bd96d339347.'], gaps: [], source: 'Protected run09-rack-v3-C183584E-12A5-43B2-9C3B-7403F83DCBAF.jsonl' },
    executor: null,
  },
  {
    id: 'RUN-10', title: 'Material insuficiente', status: RUN_STATUS.PASS,
    preconditions: ['one eligible stocked TEST_ONLY material and one eligible exhausted material', 'authorized operator and unchanged pre-run snapshot'],
    fixture: { entities: ['stocked material', 'insufficient material', 'order request'], setup: 'Use fresh run-scoped materials/stock and the real UI/API contract.' },
    steps: ['attempt a request requiring the insufficient material', 'verify UI availability and backend rejection', 'compare persisted order, QR, stock, lot and event snapshots'],
    evidence: { observed: ['UI did not offer exhausted material', 'authenticated request returned HTTP 400', 'persisted snapshot unchanged'], gaps: [], source: 'QA_MASTER_REPORT.md: RUN-10 UI/API evidence dated 2026-12-09; latest matrix 2026-12-11/12' },
    executor: null,
  },
  {
    id: 'RUN-11', title: 'Consumo parcial autorizado', status: RUN_STATUS.PASS,
    preconditions: ['documented business authorization and exact partial-consumption policy', 'fixture with sufficient distinguishable input and output balance'],
    fixture: { entities: ['authorized partial order', 'lot/QR', 'remaining balance'], setup: 'Do not infer policy or create partial authorization; owner-approved contract is required.' },
    steps: ['execute the explicitly authorized partial quantity', 'verify retained remainder and state', 'reconcile genealogy and inventory'],
    evidence: { observed: ['Owner-approved TEST_ONLY order 500 kg; two distinct compatible operations consumed 250 kg each, with zero final balance and verified genealogy. SHA-256 7423bd2aae8f37fd7a97c14b2e616de7a931365e4c369966ea1699b6b080f0bd.'], gaps: [], source: 'Protected run11-final-evidence-9F9F2C1E-3A26-4C48-933E-14E57806CE91.json' },
    executor: null,
  },
  {
    id: 'RUN-12', title: 'Scrap', status: RUN_STATUS.PARTIAL,
    preconditions: ['authorized scrap category/reason', 'fresh input production identity and measured scrap quantity', 'open shift'],
    fixture: { entities: ['production input', 'scrap category', 'operator/shift'], setup: 'Create a run-scoped production chain in UI; do not inject scrap rows directly.' },
    steps: ['record scrap in the applicable workstation', 'verify backend-calculated status/amounts', 'reconcile input, good output, scrap and genealogy'],
    evidence: { observed: ['Six TEST_ONLY receipts total 500 kg; ODC, fulfillment and six child WIPs persisted. Queue 7 produced one entry of 100 pieces, 90 kg good output and estimated scrap record ID 4 for 10 kg. Remaining balance is 400 kg and genealogy links mix EXT-000000053 to PTI 58. Read-only V7 verification SHA-256 9dc1a6a282a0af26751c71a17793f986e2bfe97885155e9a75300484c9b0fad8; initial journal SHA-256 14fc70a0538514a1b71ea54e2a08fe59759c705ac104d214aae54d7a1e426328. Owner decision keeps weighing PARTIAL. ID 4 has actual_weight_kg NULL and ESTIMADO_POR_EVENTO. No synthetic scale value was persisted.'], gaps: ['accredited physical scale reading for scrap record ID 4'], source: 'Protected RUN-12 execution journals and V7 readback' },
    executor: null,
  },
  {
    id: 'RUN-13', title: 'Merma', status: RUN_STATUS.NOT_EXECUTED,
    preconditions: ['eligible production record and authorized measurement device/process', 'measured, not inferred, scrap/waste input'],
    fixture: { entities: ['measured input/output', 'shift', 'scrap record'], setup: 'Enter only operator/scale observations through the authorized UI.' },
    steps: ['weigh and register merma', 'verify the reported state and calculation from backend', 'reconcile against production input/output'],
    evidence: { observed: [], gaps: ['persisted measured merma and full quantity reconciliation'], source: RUN_CATALOG_SOURCE[0] },
    executor: null,
  },
  {
    id: 'RUN-14', title: 'Reproceso', status: RUN_STATUS.EXCLUDED_FROM_GATE,
    preconditions: ['confirmed route/specification permitting reprocess', 'authorized input status and isolated fixture'],
    fixture: { entities: ['input PTI', 'approved reprocess route', 'new output QR'], setup: 'Use only an existing explicitly approved route; do not invent one.' },
    steps: ['submit the reprocess through the application', 'verify route/permission decision', 'reconcile output genealogy and quantities'],
    evidence: { observed: [], gaps: ['confirmed route and persisted reprocess run'], source: RUN_CATALOG_SOURCE[0] },
    executor: null,
  },
  {
    id: 'RUN-15', title: 'Custodia', status: RUN_STATUS.PARTIAL,
    preconditions: ['TEST_ONLY roll with a BOM-authorized destination', 'Corte order and authorized operators in both areas'],
    fixture: { entities: ['loom roll', 'Corte order', 'destination process'], setup: 'Use fresh run-scoped QR and order through UI; never use a historical roll as a fixture.' },
    steps: ['pick up and transfer custody', 'confirm receiving area ownership', 'verify role authorization and persistent traceability'],
    evidence: { observed: ['Telares E2E pickup/transfer to Laminado passed under rollback'], gaps: ['industrial destination authorization and persistent custody evidence'], source: 'QA_MASTER_REPORT.md: latest RUN-15 matrix entry and 2026-12-11 notes' },
    executor: null,
  },
  {
    id: 'RUN-16', title: 'Relevo de turno', status: RUN_STATUS.PASS,
    preconditions: ['two distinct authorized supervisors', 'fresh open shift owned by outgoing supervisor', 'one execution-bound TEST_ONLY preparation totaling 500 kg with two 250 kg containers and linked queues', 'incoming acceptance window open under the configured schedule or versioned default (Mon–Thu, 06:00/18:00 CDMX)', 'no pending schedule to promote/delete', 'health guard approved'],
    fixture: { entities: ['outgoing shift', 'one RUN16 500 kg preparation', 'two 250 kg container QR/queue links', 'incoming supervisor'], setup: 'One unique TEST_ONLY preparation and formula per execution key; the extrusion service divides the 500 kg preparation into two 250 kg queues. Existing session 86 and queues 483/484 are explicitly rejected as fixtures.' },
    steps: ['outgoing supervisor marks handoff ready', 'incoming supervisor accepts via UI', 'read persisted session/handoff rows and unchanged balances'],
    evidence: { observed: ['Persisted outgoing closure and distinct incoming acceptance HTTP 201; two 250 kg queues, zero synthetic scrap and reconciled balances. SHA-256 19271b335b4144774878c93728149e8eae860d359afa67e4a78bb0afcc1bc7bf.'], gaps: [], source: 'Protected TFQA-20261214-A-resume-b89c482c-97af-481d-bb55-aa037b70890c/run-16.json; temporal policy separately tested with an injectable test clock.' },
    executor: { file: 'industrial-runs.spec.cjs', test: 'RUN-16 relevo de turno por UI con saldos persistidos', mode: 'precondition-gated UI mutation' },
  },
  {
    id: 'RUN-17', title: 'Escaneo incompatible', status: RUN_STATUS.PARTIAL,
    preconditions: ['distinct TEST_ONLY compatible/incompatible material or PTI identities', 'authorized scanner role and fresh input'],
    fixture: { entities: ['input QR', 'incompatible PTI/material', 'scanner role'], setup: 'Prepare identities independently; preserve operational route and compatibility contracts.' },
    steps: ['scan the incompatible QR/PTI', 'verify a clear rejection and no partial mutation', 'read back inventory, WIP and genealogy snapshots'],
    evidence: { observed: ['Telares E2E rejected an invalid QR and duplicate pickup; Mezcla rejected an incompatible input without creating a mix'], gaps: ['specific persisted PTI/material incompatibility test in Telares and complete snapshot comparison'], source: 'QA_MASTER_REPORT.md: RUN-17 latest matrix entry and focused evidence' },
    executor: null,
  },
  {
    id: 'RUN-18', title: 'Operaciones concurrentes', status: RUN_STATUS.PASS,
    preconditions: ['exact industrial QA target and sealed global preflight', 'protected TEST_ONLY ADMIN_ALM/ALMACEN with live qr.generate or qr.create permission', 'dedicated active TEST_ONLY_RUN18 KG material and active Almacén location', 'two unique run-scoped folios', 'two independent authenticated browser contexts', 'a barrier that proves overlapping mutation request intervals'],
    fixture: { entities: ['RUN-18 material', 'two unique receipt folios', 'one TEST_ONLY QR batch with two virgin QR identities and encrypted label previews', 'two authenticated browser contexts'], setup: 'After read-only material/location/folio preflight, use the authorized ADMIN_ALM through POST /api/qr/batches to create a uniquely namespaced TEST_ONLY batch of two Almacén QRs; preview both encrypted thermal labels through POST /api/qr/:qrCode/print-preview. Bind those exact QRs to two independent 1 kg receipts through the real form; never reuse RUN-02 identities, run keys, or prior fixture QRs. No SQL/DML fixture writes.' },
    steps: ['capture request-start and completion times per context', 'release both mutations from one barrier', 'verify true temporal overlap and reconcile exactly-once effects'],
    evidence: {
      observed: ['Two actual receipt POSTs returned HTTP 200 with overlapping monotonic dispatch-to-response intervals; independent inventory snapshots reconciled 6 to 8 kg, two unique folios and exactly one lot and RECEPTION event per folio.'],
      gaps: [],
      source: 'Protected QA industrial execution evidence TF-RUN-18-460722B5-BCFD-49A4-807E-298907F2B301.json; SHA-256 406cbd70100d2a24eb4ccbe462ce28f518cea93f7dcc8e2b9b76737cfa21c1b2. Overlap is measured at the HTTP boundary.',
      concurrency: {
        overlap_proven: true, exactly_once_reconciled: true,
        mutation_intervals: [
          { status: 200, started_monotonic_ms: 65239.9079, completed_monotonic_ms: 65739.2467 },
          { status: 200, started_monotonic_ms: 65232.2188, completed_monotonic_ms: 65659.8581 },
        ],
      },
    },
    executor: { file: 'industrial-runs.spec.cjs', test: 'RUN-18 operaciones concurrentes con reconciliación temporal', mode: 'fail-closed; do not claim PASS without persisted overlap and exact-once audit evidence' },
  },
  {
    id: 'RUN-19', title: 'Pérdida y recuperación de conexión', status: RUN_STATUS.PASS,
    preconditions: ['active TEST_ONLY KG material', 'virgin authorized reception QR with official encrypted payload', 'active location', 'authorized Almacén account', 'health guard approved'],
    fixture: { entities: ['material', 'virgin QR', 'location', 'run-scoped folio'], setup: 'Fresh folio/fixture identity per execution; first real POST is committed before only its browser response is dropped.' },
    steps: ['receive through real UI', 'drop first response only after HTTP 200', 'read persisted balance/lot/event', 'retry same form and compare snapshots'],
    evidence: { observed: ['first POST HTTP 200 committed', 'retry HTTP 409', 'inventory increased 4→5 kg once', 'one lot/QR/RECEPTION event after retry'], gaps: [], source: 'QA_MASTER_REPORT.md and RELEASE_INTEGRATION_MANIFEST.md: focalized Edge/Playwright execution 2026-12-11' },
    executor: { file: 'industrial-runs.spec.cjs', test: 'RUN-19 pérdida de conexión y reintento idempotente', mode: 'precondition-gated UI mutation' },
  },
  {
    id: 'RUN-20', title: 'Múltiples rollos y genealogía', status: RUN_STATUS.PARTIAL,
    preconditions: ['input roll under authorized custody', 'active specification explicitly allowing multiple outputs', 'one virgin QR per output', 'valid route and sufficient Corte slots if required'],
    fixture: { entities: ['input roll', 'specification', 'multiple output QR labels', 'Corte demand slots where applicable'], setup: 'Assign a unique fixture identity to every output QR; prepare custody via authorized UI and use no source operational roll.' },
    steps: ['transform one input into multiple individually scanned outputs', 'read back each output, genealogy link and route/custody state', 'reconcile output meters/weights and retry/idempotency response'],
    evidence: { observed: ['rollback E2E created one roll and checked genealogy; pure 1:N helper tests passed'], gaps: ['persisted industrial 1:N run with multiple rolls, QR genealogy, balances, custody and retry evidence'], source: 'QA_MASTER_REPORT.md / RELEASE_INTEGRATION_MANIFEST.md: latest RUN-20 matrix and 2026-12-11 transformation notes' },
    executor: null,
  },
]);

const EXPECTED_RUN_IDS = Object.freeze(Array.from({ length: 20 }, (_, index) => `RUN-${String(index + 1).padStart(2, '0')}`));
const CURRENT_EVIDENCE_STATUS = Object.freeze({
  'RUN-01': RUN_STATUS.NOT_EXECUTED,
  'RUN-02': RUN_STATUS.PASS,
  'RUN-03': RUN_STATUS.PASS,
  'RUN-04': RUN_STATUS.NOT_EXECUTED,
  'RUN-05': RUN_STATUS.NOT_EXECUTED,
  'RUN-06': RUN_STATUS.PARTIAL,
  'RUN-07': RUN_STATUS.PARTIAL,
  'RUN-08': RUN_STATUS.EXCLUDED_FROM_GATE,
  'RUN-09': RUN_STATUS.PASS,
  'RUN-10': RUN_STATUS.PASS,
  'RUN-11': RUN_STATUS.PASS,
  'RUN-12': RUN_STATUS.PARTIAL,
  'RUN-13': RUN_STATUS.NOT_EXECUTED,
  'RUN-14': RUN_STATUS.EXCLUDED_FROM_GATE,
  'RUN-15': RUN_STATUS.PARTIAL,
  'RUN-16': RUN_STATUS.PASS,
  'RUN-17': RUN_STATUS.PARTIAL,
  'RUN-18': RUN_STATUS.PASS,
  'RUN-19': RUN_STATUS.PASS,
  'RUN-20': RUN_STATUS.PARTIAL,
});

function summarizeRunCatalog(catalog = RUN_SCENARIOS) {
  return catalog.reduce((summary, run) => {
    summary.total += 1;
    summary[run.status] = (summary[run.status] || 0) + 1;
    return summary;
  }, { total: 0, [RUN_STATUS.PASS]: 0, [RUN_STATUS.PARTIAL]: 0, [RUN_STATUS.NOT_EXECUTED]: 0, [RUN_STATUS.EXCLUDED_FROM_GATE]: 0 });
}

function validateRunCatalog(catalog = RUN_SCENARIOS) {
  const errors = [];
  if (!Array.isArray(catalog)) {
    return { valid: false, errors: ['Catalog must be an array of run records.'], summary: { total: 0, [RUN_STATUS.PASS]: 0, [RUN_STATUS.PARTIAL]: 0, [RUN_STATUS.NOT_EXECUTED]: 0, [RUN_STATUS.EXCLUDED_FROM_GATE]: 0 } };
  }
  const ids = catalog.map((run) => run?.id);
  if (ids.length !== EXPECTED_RUN_IDS.length || EXPECTED_RUN_IDS.some((id) => !ids.includes(id)) || new Set(ids).size !== ids.length) {
    errors.push('Catalog must contain every RUN-01..RUN-20 exactly once.');
  }
  for (const run of catalog) {
    if (!run || typeof run !== 'object') {
      errors.push('Catalog entries must be run records.');
      continue;
    }
    const evidence = run.evidence && typeof run.evidence === 'object' ? run.evidence : {};
    if (!run.title || !Object.values(RUN_STATUS).includes(run.status)) errors.push(`${run.id}: title/status missing or invalid.`);
    if (CURRENT_EVIDENCE_STATUS[run.id] && run.status !== CURRENT_EVIDENCE_STATUS[run.id]) {
      errors.push(`${run.id}: status differs from the reviewed current evidence baseline.`);
    }
    if (!Array.isArray(run.preconditions) || run.preconditions.length === 0) errors.push(`${run.id}: preconditions missing.`);
    if (!Array.isArray(run.steps) || run.steps.length === 0) errors.push(`${run.id}: steps missing.`);
    if (!Array.isArray(evidence.observed) || !Array.isArray(evidence.gaps) || !evidence.source) errors.push(`${run.id}: evidence contract incomplete.`);
    if (!Array.isArray(run.fixture?.entities) || run.fixture.entities.length === 0 || !run.fixture.setup) errors.push(`${run.id}: independent fixture contract missing.`);
    if (run.executor != null && (!run.executor.file || !run.executor.test || !run.executor.mode)) errors.push(`${run.id}: executor registration is incomplete.`);
    if (run.status === RUN_STATUS.PASS && ((evidence.observed || []).length === 0 || (evidence.gaps || []).length !== 0)) errors.push(`${run.id}: PASS requires observed evidence and no known gaps.`);
    if (run.status === RUN_STATUS.PARTIAL && ((evidence.observed || []).length === 0 || (evidence.gaps || []).length === 0)) errors.push(`${run.id}: PARTIAL requires observed evidence and explicit gaps.`);
    if (run.status === RUN_STATUS.NOT_EXECUTED && (evidence.gaps || []).length === 0) errors.push(`${run.id}: NOT EXECUTED requires missing evidence.`);
    if (run.status === RUN_STATUS.EXCLUDED_FROM_GATE && (!['RUN-08', 'RUN-14'].includes(run.id) || (evidence.gaps || []).length === 0)) {
      errors.push(`${run.id}: only owner-approved RUN-08/RUN-14 exclusions are allowed, and unmet acceptance criteria must remain recorded.`);
    }
  }
  const summary = summarizeRunCatalog(catalog);
  if (summary.total !== 20 || summary[RUN_STATUS.PASS] !== 8 || summary[RUN_STATUS.PARTIAL] !== 6 ||
      summary[RUN_STATUS.NOT_EXECUTED] !== 4 || summary[RUN_STATUS.EXCLUDED_FROM_GATE] !== 2) {
    errors.push('Current reviewed evidence baseline is 8 PASS / 6 PARTIAL / 4 NOT EXECUTED / 2 EXCLUDED FROM GATE.');
  }
  const run18 = catalog.find((run) => run.id === 'RUN-18');
  const run18Evidence = run18?.evidence || {};
  const intervals = run18Evidence.concurrency?.mutation_intervals || [];
  const intervalsOverlap = intervals.length === 2 && intervals.every((interval) => interval.status === 200 &&
    Number.isFinite(interval.started_monotonic_ms) && Number.isFinite(interval.completed_monotonic_ms)) &&
    Math.max(...intervals.map((interval) => interval.started_monotonic_ms)) < Math.min(...intervals.map((interval) => interval.completed_monotonic_ms));
  if (run18?.status === RUN_STATUS.PASS && (!Array.isArray(run18Evidence.gaps) || run18Evidence.gaps.length !== 0
      || run18Evidence.concurrency?.overlap_proven !== true
      || run18Evidence.concurrency?.exactly_once_reconciled !== true
      || !intervalsOverlap)) {
    errors.push('RUN-18 PASS requires two successful overlapping mutation intervals and exact-once reconciliation evidence.');
  }
  if (run18?.status === RUN_STATUS.PARTIAL && (!Array.isArray(run18Evidence.gaps) || run18Evidence.gaps.length === 0)) {
    errors.push('RUN-18 PARTIAL requires explicit missing concurrency or exact-once evidence.');
  }
  if (RUNNER_SAFETY_POLICY.write_gate.length === 0 || RUNNER_SAFETY_POLICY.fixture_setup.length === 0) {
    errors.push('Runner safety policy must preserve the write gate and non-SQL fixture boundary.');
  }
  return { valid: errors.length === 0, errors, summary };
}

function buildRunCatalogEvidence(catalog = RUN_SCENARIOS) {
  const validation = validateRunCatalog(catalog);
  if (!validation.valid) {
    return {
      record_type: 'RUNNER_CONTRACT_ONLY',
      catalog_status: 'INVALID',
      validation_errors: [...validation.errors],
      industrial_runs_executed: 0,
      industrial_status_counts: { ...validation.summary },
      runner_safety_policy: { ...RUNNER_SAFETY_POLICY },
      scenarios: [],
    };
  }
  return {
    record_type: 'RUNNER_CONTRACT_ONLY',
    catalog_status: validation.valid ? 'VALID' : 'INVALID',
    validation_errors: [...validation.errors],
    industrial_runs_executed: 0,
    industrial_status_counts: { ...validation.summary },
    release_gate: {
      scenario_count: 20,
      required_run_count: 18,
      excluded_scenarios: [
        { run_id: 'RUN-08', status: RUN_STATUS.EXCLUDED_FROM_GATE, approval_record: 'docs/qa/RUN08_SCOPE_REVIEW.md' },
        { run_id: 'RUN-14', status: RUN_STATUS.EXCLUDED_FROM_GATE, approval_record: 'docs/qa/RUN14_SCOPE_REVIEW.md' },
      ],
      acceptance_criteria_changed: false,
    },
    runner_safety_policy: { ...RUNNER_SAFETY_POLICY },
    scenarios: catalog.map((scenario) => {
      const guardOnly = scenario.executor?.mode.includes('no mutation') === true;
      const executorStatus = !scenario.executor ? 'NOT_IMPLEMENTED' : guardOnly ? 'FIXTURE_GUARD_ONLY' : 'IMPLEMENTED_FAIL_CLOSED';
      return {
        run_id: scenario.id,
        title: scenario.title,
        status_from_evidence: scenario.status,
        fixture_namespace_template: `TF-${scenario.id}-<execution-key>`,
        preconditions: [...scenario.preconditions],
        fixture: { entities: [...scenario.fixture.entities], setup: scenario.fixture.setup },
        steps: [...scenario.steps],
        evidence: {
          observed: [...scenario.evidence.observed],
          gaps: [...scenario.evidence.gaps],
          source: scenario.evidence.source,
          ...(scenario.evidence.concurrency ? { concurrency: { ...scenario.evidence.concurrency } } : {}),
        },
        executor: scenario.executor ? { ...scenario.executor } : null,
        executor_status: executorStatus,
        executor_blocker: executorStatus === 'NOT_IMPLEMENTED'
          ? 'No current UI/API executor is registered; this catalog entry is planning evidence only.'
          : guardOnly ? 'The current test only checks a fail-closed fixture condition and does not execute the operation.' : null,
      };
    }),
    ...(catalog.some((scenario) => scenario.id === 'RUN-18') ? { run18_reconciliation: RUN18_RECONCILIATION } : {}),
  };
}

function createRunFixtureIdentity(runId, executionKey) {
  if (!EXPECTED_RUN_IDS.includes(runId)) throw new TypeError('Unknown industrial run ID.');
  if (typeof executionKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(executionKey)) {
    throw new TypeError('Execution key must be a stable, non-secret identifier.');
  }
  return Object.freeze({
    run_id: runId,
    execution_key: executionKey,
    fixture_id: `TF-${runId}-${executionKey}`,
  });
}

module.exports = {
  RUN_STATUS,
  RUNNER_SAFETY_POLICY,
  RUN18_RECONCILIATION,
  RUN_SCENARIOS,
  EXPECTED_RUN_IDS,
  CURRENT_EVIDENCE_STATUS,
  summarizeRunCatalog,
  validateRunCatalog,
  buildRunCatalogEvidence,
  createRunFixtureIdentity,
};
