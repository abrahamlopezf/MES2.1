'use strict';

// No HTTP login or operational writes. All database reads occur inside a
// read-only transaction on the independently verified industrial target.
const { readIndustrialQaEnv } = require('./industrial-target-preflight.cjs');
const admin = require('../../backend/src/scripts/qa-industrial-admin/apply-admin');
const { getMachinePtiIngressDestination } = require('../../backend/src/modules/extrusion/services/ptiDestinationRules');
const { bindAlternateRun09, readAlternateChain } = require('./run09-alternate-sealed-source.v1.cjs');
const v5 = require('../../backend/src/scripts/qa-industrial-admin/industrial-run01-catalog-extension.v5.cjs');
const seed = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.seed.cjs');
const run16 = require('../../backend/src/scripts/qa-industrial-admin/prepare-run16-operational-fixture');
const { guards, assertSnapshot } = require('../../backend/src/scripts/qa-industrial-admin/prepare-run16-global-approver.v4.cjs');

async function inspect() {
  const env = readIndustrialQaEnv();
  const chain = readAlternateChain(env.DB_TEST_INSTANCE_ID);
  const e = chain.document.extensionEvidence, s = e.scenarios.run06, ids = s.materialIds.map(Number);
  const sealed = v5.readV5({ expectedInstanceId: env.DB_TEST_INSTANCE_ID });
  const hbaFailures = admin.validateHbaPolicyAttestation(admin.readHbaPolicyAttestation());
  if (hbaFailures.length) throw Object.assign(new Error('HBA attestation invalid'), { code: 'HBA_ATTESTATION_INVALID' });
  const client = await admin.openTargetConnection(env);
  let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); open = true;
    await client.query("SET LOCAL statement_timeout='30s'");
    const read = async (sql, args) => (await client.query(sql, args)).rows;
    const identity = await read(`SELECT current_database() AS db, current_user AS role, host(inet_server_addr()) AS host,
      inet_server_port() AS port, pg_get_userbyid(d.datdba) AS owner,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='profile') AS profile,
      (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key='instance_id') AS instance
      FROM pg_database d WHERE d.datname=current_database()`);
    const i = identity[0], t = admin.TARGET;
    if (identity.length !== 1 || i.db !== t.database || i.role !== t.migrator || i.host !== t.host || Number(i.port) !== t.port ||
        i.owner !== t.migrator || i.profile !== t.marker || i.instance !== env.DB_TEST_INSTANCE_ID) {
      throw Object.assign(new Error('Industrial identity mismatch'), { code: 'TARGET_IDENTITY_INVALID' });
    }
    // The full operational runner still performs the canonical live handshakes.
    // This observational preflight connects only to the industrial database.
    await admin.assertRuntimeAcl(client, await admin.resolvedSequences(client), { after: true });
    await guards(client);
    const snapshot = await seed.snapshot(client, run16.loadSealedEvidence(env).baseline);
    assertSnapshot(snapshot.historicalV2, sealed.document.after.historicalV2);
    assertSnapshot(snapshot.operationalV3, sealed.document.after.operationalV3);
    const [machines, formulas, ptis, matrices, lots, inventories, wip, queues] = await Promise.all([
      read('SELECT id,code,machine_number,telares_subarea_code,status,is_active FROM extruders WHERE id=$1', [e.references.destinationExtruderId]),
      read('SELECT id,code,is_active,extruder_assignment_mode,allowed_extruders FROM formulas WHERE id=$1', [s.formulaId]),
      read('SELECT id,code,formula_id,is_active,unit_weight_kg,empty_spool_weight_kg,unit_weight_includes_spool_tare FROM pti_products WHERE id=$1', [s.ptiProductId]),
      read('SELECT formula_id,extruder_id,is_allowed FROM extrusoras_formulas WHERE formula_id=$1 AND extruder_id=$2', [s.formulaId,e.references.destinationExtruderId]),
      read('SELECT id,material_id,is_active,available_amount FROM lotes WHERE material_id=ANY($1::int[])', [ids]),
      read('SELECT id,material_id,amount FROM inventories WHERE material_id=ANY($1::int[])', [ids]),
      read('SELECT id,material_id,amount FROM wip_inventories WHERE material_id=ANY($1::int[])', [ids]),
      read("SELECT id,extruder_id,formula_id,status FROM extruder_queues WHERE status IN ('ACTIVA','EN_ESPERA','PAUSADA')", []),
    ]);
    if (machines.length !== 1 || !machines[0].is_active || formulas.length !== 1 || ptis.length !== 1 ||
        matrices.length !== 1 || matrices[0].is_allowed !== true || wip.some(r => Number(r.amount) !== 0)) {
      throw Object.assign(new Error('Machine, matrix, or WIP precondition failed'), { code: 'RUN09_LIVE_PRECONDITION' });
    }
    const machine = { ...machines[0], pti_ingress_destination: getMachinePtiIngressDestination(machines[0]) };
    const pti = { ...ptis[0], net_unit_weight_kg: Number(ptis[0].unit_weight_includes_spool_tare === true
      ? (Number(ptis[0].unit_weight_kg) - Number(ptis[0].empty_spool_weight_kg)).toFixed(3) : ptis[0].unit_weight_kg) };
    const group = { machine, active: queues.find(q => Number(q.extruder_id) === Number(machine.id) && q.status === 'ACTIVA') || null,
      waiting: queues.filter(q => Number(q.extruder_id) === Number(machine.id) && q.status === 'EN_ESPERA'),
      paused: queues.filter(q => Number(q.extruder_id) === Number(machine.id) && q.status === 'PAUSADA') };
    const queueGroups = [group, ...queues.filter(q => Number(q.extruder_id) !== Number(machine.id)).map(q => ({
      machine: { id: q.extruder_id }, active: q.status === 'ACTIVA' ? q : null,
      waiting: q.status === 'EN_ESPERA' ? [q] : [], paused: q.status === 'PAUSADA' ? [q] : [],
    }))];
    const stock = ids.map(materialId => ({ materialId, lots: lots.filter(r => Number(r.material_id) === materialId),
      inventory: inventories.filter(r => Number(r.material_id) === materialId) }));
    bindAlternateRun09({ chain, executionKey: e.references.executionKey, exclusiveLease: 'RUN-09',
      live: { machine, queue: group, formula: formulas[0], pti, queueGroups, stock,
        completeStockReadback: true, completeQueueReadback: true } });
    await client.query('ROLLBACK'); open = false;
    return { status: 'READ_ONLY_DB_PRECONDITIONS_VERIFIED', operationalWrites: 0, guards: 60,
      machine: machine.code, materialCount: ids.length, priorLotCount: lots.length,
      uiAuthenticationAndNotificationScope: 'PENDING_AT_EXECUTION' };
  } finally {
    if (open) await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  }
}

if (require.main === module) inspect().then(result => console.log(JSON.stringify(result))).catch(error => {
  console.error('RUN09_READ_ONLY_PREFLIGHT_BLOCKED', error.code || 'PRECONDITION_FAILED');
  process.exitCode = 1;
});

module.exports = { inspect };
