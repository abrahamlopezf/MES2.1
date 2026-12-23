'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  TARGET,
  AUTHORIZED_QA_TARGETS,
  MASTER_DATA_TABLES,
  ACL_PLAN,
  RUN16_ACL_PLAN,
  AUXILIARY_READ_ACL_PLAN,
  ORDER_WORKFLOW_ACL_PLAN,
  EFFECTIVE_ACL_PLAN,
  RUNTIME_READ_ONLY_TABLES,
  RUNTIME_AUTH_UPDATE_COLUMNS,
  expectedRuntimeTablePrivileges,
  FINGERPRINT_VERSION,
  validateAclPlan,
  fingerprint,
  fingerprintHistoricalV2,
  fingerprintCandidateV3,
  resolvedSequences,
  compareFingerprint,
  classifyConnectionFailure,
  validateHbaPolicyAttestation,
  readHbaPolicyAttestation,
  validateConnectionHandshakeResults,
  loadOptionalBaselineExtension,
  assertLiveFingerprintAgainstApprovedBaseline,
  assertExtensionHistoricalRowHashes,
  createAclBaselineExtensionModule,
} = require('./apply-admin');

function approvedDatabaseRows() {
  return AUTHORIZED_QA_TARGETS.map((target) => ({
    database: target.database,
    datallowconn: true,
    database_owner: target.migrator,
    runtime_acl_connect: true,
    migrator_acl_connect: true,
  }));
}

function approvedHandshakeResults(databases = approvedDatabaseRows()) {
  return databases.flatMap((database) => [TARGET.runtime, TARGET.migrator].map((role) => ({
    database: database.database,
    role,
    aclAllowed: role === TARGET.runtime ? database.runtime_acl_connect : database.migrator_acl_connect,
    connected: true,
    classification: 'connected',
  })));
}

function ownerHbaAttestation() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'hba-policy-attestation.20261214.json'), 'utf8'));
}

test('warehouse order list grants only the ConsumptionOrder model projection', () => {
  let attributes;
  const dataTypes = { INTEGER: 'INTEGER', UUID: 'UUID', UUIDV4: 'UUIDV4', STRING: () => 'STRING',
    ENUM: () => 'ENUM', TEXT: 'TEXT', DATE: 'DATE' };
  require('../../modules/warehouse/consumptionOrder.model')({
    define(_name, fields) { attributes = fields; },
  }, dataTypes);
  assert.deepEqual(new Set(AUXILIARY_READ_ACL_PLAN.selectColumns.consumption_orders),
    new Set([...Object.keys(attributes), 'created_at', 'updated_at']));
  assert.equal(EFFECTIVE_ACL_PLAN.select.includes('consumption_orders'), false);
  assert.deepEqual(EFFECTIVE_ACL_PLAN.insertColumns.consumption_orders, ORDER_WORKFLOW_ACL_PLAN.insertColumns.consumption_orders);
  assert.deepEqual(EFFECTIVE_ACL_PLAN.updateColumns.consumption_orders, ORDER_WORKFLOW_ACL_PLAN.updateColumns.consumption_orders);
  assert.equal(EFFECTIVE_ACL_PLAN.insert.includes('consumption_orders'), false);
  assert.equal(EFFECTIVE_ACL_PLAN.update.includes('consumption_orders'), false);
});

test('rack list grants exactly the persisted PtiRack model projection', () => {
  let attributes;
  require('../../modules/extrusion/models/ptiRack.model')({
    define(_name, fields) { attributes = fields; return {}; },
  }, require('sequelize').DataTypes);
  const persisted = Object.entries(attributes)
    .filter(([, attribute]) => attribute.type !== require('sequelize').DataTypes.VIRTUAL)
    .map(([name]) => name);
  assert.deepEqual(new Set(EFFECTIVE_ACL_PLAN.selectColumns.pti_racks),
    new Set([...persisted, 'created_at', 'updated_at']));
  assert.equal(EFFECTIVE_ACL_PLAN.select.includes('pti_racks'), false);
  assert.equal(AUXILIARY_READ_ACL_PLAN.insertColumns.pti_racks, undefined);
  assert.equal(AUXILIARY_READ_ACL_PLAN.updateColumns.pti_racks, undefined);
});

test('ACL verifies the v3 chain and dispatches fingerprint checks by the verified version', () => {
  const calls = [];
  const v2 = { readRowHashSnapshots: () => 'historical',
    assertLiveFingerprintMatchesExtension: () => { calls.push(2); return true; } };
  const v3 = { readAndVerifyExtensionChainV3: (options) => { calls.push(options); return { chainVersion: 3 }; },
    assertLiveFingerprintMatchesExtensionV3: () => { calls.push(3); return true; } };
  const acl = createAclBaselineExtensionModule(v2, v3);
  assert.equal(acl.readRowHashSnapshots, v2.readRowHashSnapshots);
  const options = { localDataDir: 'protected', expectedInstanceId: 'instance' };
  assert.deepEqual(acl.readAndVerifyExtensionChain(options), { chainVersion: 3 });
  acl.assertLiveFingerprintMatchesExtension({}, { chainVersion: 3 });
  acl.assertLiveFingerprintMatchesExtension({}, { chainVersion: 2 });
  assert.deepEqual(calls, [options, 3, 2]);
  const invalid = createAclBaselineExtensionModule(v2, { ...v3,
    readAndVerifyExtensionChainV3() { throw new Error('invalid v3 seal'); } });
  assert.throws(() => invalid.readAndVerifyExtensionChain(options), /invalid v3 seal/);
});

function fixtureFingerprint(version, seed) {
  return {
    fingerprintVersion: version,
    database: TARGET.database,
    host: TARGET.host,
    port: TARGET.port,
    masterTablesEvaluated: MASTER_DATA_TABLES.length,
    totalMasterRows: MASTER_DATA_TABLES.length,
    globalMasterDataSha256: String(seed).padEnd(64, '0').slice(0, 64),
    tables: MASTER_DATA_TABLES.map(({ table, immutableCols }) => ({
      table,
      rowCount: 1,
      sha256: `${String(seed).padEnd(64, '0').slice(0, 63)}${String(MASTER_DATA_TABLES.indexOf(MASTER_DATA_TABLES.find((item) => item.table === table)) % 10)}`,
      protectedColumns: immutableCols,
    })),
  };
}

test('fingerprint fails closed with the exact missing master-data columns', async () => {
  const reads = [];
  const client = {
    async query(sql, parameters = []) {
      reads.push({ sql, parameters });
      if (sql.includes('information_schema.tables')) {
        return { rows: MASTER_DATA_TABLES.map(({ table }) => ({ table_name: table })), rowCount: MASTER_DATA_TABLES.length };
      }
      if (sql.includes('information_schema.columns')) {
        const table = parameters[0];
        const definition = MASTER_DATA_TABLES.find((item) => item.table === table);
        const columns = [...new Set([...definition.immutableCols, ...definition.orderBy.split(',').map((column) => column.trim())])];
        const present = table === 'subareas' ? columns.filter((column) => column !== 'nomenclature').concat('code') : columns;
        return { rows: present.map((column_name) => ({ column_name })), rowCount: present.length };
      }
      if (/^SELECT .* FROM "/.test(sql)) return { rows: [], rowCount: 0 };
      throw new Error('Unexpected query in pure fingerprint contract test.');
    },
  };

  await assert.rejects(fingerprint(client), (error) => {
    assert.equal(error.code, 'MASTER_DATA_COLUMNS_MISSING');
    assert.match(error.message, /Faltan columnas requeridas para la huella de subareas: nomenclature\./);
    return true;
  });
  assert.equal(reads.some(({ sql }) => sql.includes('FROM "subareas"')), false, 'the missing-column contract must fail before reading or hashing rows');
});

test('historical v2 projects the exact baseline columns while candidate v3 protects the complete canonical contract', async () => {
  const historicalOmissions = {
    subareas: ['nomenclature'],
    material_units: ['symbol', 'deleted_at'],
    suppliers: ['rfc'],
    tags: ['slug'],
    materials: ['unit_id'],
    production_boms: ['width_cm'],
    laminado_specification_materials: ['role'],
    globo_specification_materials: ['role'],
  };
  const baseline = {
    fingerprintVersion: 2,
    tables: MASTER_DATA_TABLES.map((definition) => ({
      table: definition.table,
      protectedColumns: definition.immutableCols.filter(
        (column) => !(historicalOmissions[definition.table] || []).includes(column)
      ),
      rowCount: 1,
      sha256: 'fixture-only-before-observation',
    })),
  };
  const reads = [];
  const client = {
    async query(sql, parameters = []) {
      reads.push({ sql, parameters });
      if (sql.includes('information_schema.tables')) {
        return { rows: MASTER_DATA_TABLES.map(({ table }) => ({ table_name: table })), rowCount: MASTER_DATA_TABLES.length };
      }
      if (sql.includes('information_schema.columns')) {
        const table = parameters[0];
        const definition = MASTER_DATA_TABLES.find((item) => item.table === table);
        const columns = [...new Set([...definition.immutableCols, ...definition.orderBy.split(',').map((column) => column.trim())])];
        return { rows: columns.map((column_name) => ({ column_name })), rowCount: columns.length };
      }
      const tableName = /FROM "([a-z0-9_]+)"/.exec(sql)?.[1];
      const definition = MASTER_DATA_TABLES.find((item) => item.table === tableName);
      if (definition) {
        const allColumns = [...new Set([...definition.immutableCols, ...definition.orderBy.split(',').map((column) => column.trim())])];
        const row = Object.fromEntries(allColumns.map((column) => [column, `fixture:${tableName}:${column}`]));
        return { rows: [row], rowCount: 1 };
      }
      throw new Error('Unexpected query in offline fingerprint contract test.');
    },
  };

  const historical = await fingerprintHistoricalV2(client, baseline);
  const historicalTable = historical.tables.find(({ table }) => table === 'subareas');
  assert.deepEqual(historicalTable.protectedColumns, ['id', 'area_id', 'name', 'is_active']);
  const historicalSql = reads.find(({ sql }) => sql.includes('FROM "subareas"')).sql;
  assert.match(historicalSql, /^SELECT "id", "area_id", "name", "is_active" FROM "subareas"/);

  const matchingHistoricalBaseline = { ...historical, fingerprintVersion: 2 };
  assert.deepEqual(compareFingerprint(historical, matchingHistoricalBaseline), []);

  const candidate = await fingerprintCandidateV3(client);
  const candidateSubareas = candidate.tables.find(({ table }) => table === 'subareas');
  assert.equal(candidate.fingerprintVersion, FINGERPRINT_VERSION);
  assert.deepEqual(candidateSubareas.protectedColumns, ['id', 'area_id', 'nomenclature', 'name', 'is_active']);
  assert.ok(!candidateSubareas.protectedColumns.includes('code'));
  const candidateSql = reads.filter(({ sql }) => sql.includes('FROM "subareas"')).at(-1).sql;
  assert.match(candidateSql, /^SELECT "id", "area_id", "nomenclature", "name", "is_active" FROM "subareas"/);
});

test('industrial ACL is least-privilege and preserves the Admin-Almacén plan', () => {
  assert.deepEqual(ACL_PLAN.select, [
    'areas','users','roles','permissions','role_permissions','materials','material_locations','material_units','suppliers','qr_codes','qr_batches','inventories',
    'area_process_scrap_logs','corte_laminado_order_items','corte_laminado_orders','lotes','material_consumption_items','material_consumptions',
    'traceability_events','telares_scrap_observations','viajero_rolls','viajero_routing_logs','wip_inventories',
  ]);
  assert.deepEqual(ACL_PLAN.insert, ['qr_batches','qr_codes','traceability_events','lotes','inventories']);
  assert.deepEqual(ACL_PLAN.insertColumns.inventory_movements,
    ['id','uuid','inventory_id','type','quantity_change','from_location_id','to_location_id','performed_by','notes','unit_cost','total_cost','area_id','source_reference','created_at','updated_at']);
  assert.ok(!ACL_PLAN.insert.includes('inventory_movements'), 'receipt movement writes remain column-scoped');
  assert.deepEqual(ACL_PLAN.update, ['qr_codes']);
  assert.deepEqual(ACL_PLAN.updateColumns, { inventories: ['amount','updated_at'] });
  assert.deepEqual(ACL_PLAN.selectColumns.loom_runs,
    ['id','folio','operator_id','shift','status','meters_planned','meters_produced','total_weight_produced_kg','started_at','created_at','finished_at']);
  assert.ok(!ACL_PLAN.select.includes('loom_runs'), 'QR lookup reads only the rendered LoomRun projection.');
  assert.deepEqual(ACL_PLAN.namedSequences, ['qr_code_serial_seq']);

  assert.deepEqual(RUN16_ACL_PLAN.select, [
    'extrusion_shift_sessions',
    'extrusion_shift_mixture_handoffs',
    'traceable_items',
  ]);
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.system_settings, ['key','value','updated_by','updated_at']);
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.extruder_queues,
    ['id','extruder_id','consumption_order_qr_id','consumption_order_id','formula_id','process_preparation_id','shift_session_id','mixture_balance_initial_kg','output_pti_product_id','output_pti_color','priority','status','is_silo_kit','notes','created_at','updated_at']);
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.process_preparations,
    ['id','folio','formula_id','prepared_at','shift_session_id','to_area_id','from_area_id','destination_qr_code_id','total_quantity','status','remaining_quantity_kg','notes','metadata','created_at','formula_snapshot','transformed_cost_per_kg','transformed_value_snapshot','cost_valuation_status']);
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.process_formulas, ['id','name']);
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.process_preparation_inputs,
    ['id','preparation_id','material_id','source_silo_id','source_lote_id','source_qr_code_id','quantity','unit']);
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.extrusion_production_entries,
    ['id','extruder_id','queue_id','process_preparation_id','mixture_qr','pieces','net_weight_kg','standard_unit_weight_kg','weight_source','recorded_at','voided_at','shift_session_id','pti_product_id','mixture_consumed_kg','production_value','pti_color_snapshot','rack_id']);
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.extrusion_scrap_logs,
    ['id','extruder_id','shift_session_id','from_mixture_qr_id','to_mixture_qr_id','scrap_weight_kg','transition_id','source_production_entry_id','category','color','estimated_weight_kg','actual_weight_kg','valuation_unit_cost','valuation_total_cost','valuation_status','source_lote_id','from_mix_share','to_mix_share','shift_code','mixture_consumption_applied','actual_weight_method','shift_closure_id','weighed_by','weighed_at','reason','notes','logged_by','created_at','updated_at']);
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.extrusion_transitions,
    ['id','extruder_id','from_queue_id','to_queue_id','started_at','shift_session_id','purge_weight_kg','remnant_weight_kg','from_mixture_qr','to_mixture_qr','purge_weighed_at','remnant_weighed_at','shift_code','closed_at','closed_by','status','notes']);
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.extrusion_shift_closures,
    ['id','shift_date','shift_code','extruder_id','status','mass_balance_snapshot','estimated_scrap_kg','actual_scrap_kg']);
  assert.deepEqual(RUN16_ACL_PLAN.insertColumns.extrusion_shift_closures,
    ['extruder_id','shift_date','shift_code','status','estimated_scrap_kg','actual_scrap_kg','variance_kg','mass_balance_snapshot','estimated_scrap_cost','actual_scrap_cost','variance_cost','closed_by','closed_at','notes','created_at','updated_at']);
  assert.ok(!RUN16_ACL_PLAN.insert.includes('extrusion_shift_closures'), 'RUN-16 closure writes remain column-scoped');
  assert.ok(!RUN16_ACL_PLAN.update.includes('extrusion_shift_closures'));
  assert.ok(!RUN16_ACL_PLAN.updateColumns.extrusion_shift_closures);
  assert.ok(!RUN16_ACL_PLAN.select.includes('extrusion_shift_closures'), 'RUN-16 closure reads remain column-scoped');
  assert.deepEqual(RUN16_ACL_PLAN.selectColumns.pti_racks, ['custody_shift_session_id']);
  assert.deepEqual(RUN16_ACL_PLAN.updateColumns.extrusion_shift_sessions,
    ['handoff_ready_at','handoff_ready_by','status','closed_at','closed_by','closing_snapshot','updated_at']);
  assert.deepEqual(RUN16_ACL_PLAN.updateColumns.extruder_queues,
    ['shift_session_id','mixture_balance_initial_kg','notes','updated_at']);
  assert.deepEqual(RUN16_ACL_PLAN.updateColumns.extrusion_scrap_logs,
    ['actual_weight_kg','scrap_weight_kg','valuation_unit_cost','valuation_total_cost','valuation_status','weighed_by','weighed_at','actual_weight_method','mixture_consumption_applied','shift_closure_id','updated_at']);
  assert.deepEqual(RUN16_ACL_PLAN.updateColumns.extrusion_transitions,
    ['status','closed_at','closed_by','updated_at']);
  assert.deepEqual(RUN16_ACL_PLAN.insertColumns.extrusion_shift_sessions,
    ['shift_date','shift_code','supervisor_id','opened_at','status','created_at','updated_at']);
  assert.ok(ACL_PLAN.insert.includes('traceability_events'), 'RUN-16 reuses the existing Admin-Almacén INSERT grant and its resolved sequence');
  assert.deepEqual(RUN16_ACL_PLAN.namedSequences, [], 'RUN-16 adds no named sequence grant');
  assert.deepEqual(AUXILIARY_READ_ACL_PLAN.select, []);
  assert.deepEqual(AUXILIARY_READ_ACL_PLAN.insert, []);
  assert.deepEqual(AUXILIARY_READ_ACL_PLAN.update, []);
  assert.deepEqual(AUXILIARY_READ_ACL_PLAN.selectColumns.notifications,
    ['recipient_id','id','type','title','message','is_read','read_at','created_at']);
  assert.deepEqual(AUXILIARY_READ_ACL_PLAN.updateColumns, {});
  assert.ok(!EFFECTIVE_ACL_PLAN.select.includes('notifications'), 'notification reads remain column-scoped');
  assert.deepEqual(validateAclPlan(AUXILIARY_READ_ACL_PLAN, 'AUXILIARY_READ_ACL_PLAN'), undefined);
  assert.ok(EFFECTIVE_ACL_PLAN.select.includes('areas'));
  assert.deepEqual(
    EFFECTIVE_ACL_PLAN.select.filter((relation) => RUN16_ACL_PLAN.select.includes(relation)).sort(),
    [...RUN16_ACL_PLAN.select].sort()
  );
  assert.deepEqual(validateAclPlan(), undefined);
  assert.deepEqual(validateAclPlan(ACL_PLAN, 'ACL_PLAN'), undefined);
  assert.deepEqual(validateAclPlan(RUN16_ACL_PLAN, 'RUN16_ACL_PLAN'), undefined);
});

test('dashboard and notification GETs use only the columns required by their projections', () => {
  const extrusion = fs.readFileSync(path.join(__dirname, '../../modules/extrusion/extrusion.service.js'), 'utf8');
  const notifications = fs.readFileSync(path.join(__dirname, '../../modules/notifications/notification.service.js'), 'utf8');
  assert.match(extrusion, /ProcessPreparation\.findAll\(\{\s*where: \{ status \},[\s\S]*?attributes: \['id', 'folio', 'formula_id', 'to_area_id', 'total_quantity', 'status', 'notes', 'prepared_at', 'createdAt'\]/);
  assert.match(extrusion, /Formula\.findByPk\(prep\.formula_id, \{ attributes: \['id', 'name'\] \}\)/);
  assert.match(extrusion, /ExtrusionShiftClosure\.findAll\(\{[\s\S]*?attributes: \['shift_date', 'estimated_scrap_kg', 'actual_scrap_kg', 'status'\]/);
  assert.match(notifications, /Notification\.findAll\(\{\s*attributes: \['id', 'type', 'title', 'message', 'is_read', 'read_at', 'createdAt'\]/);
  assert.ok(!AUXILIARY_READ_ACL_PLAN.select.includes('notifications'));
  assert.ok(!AUXILIARY_READ_ACL_PLAN.updateColumns.notifications);
});

test('reception movement does not request RETURNING privileges beyond its INSERT column contract', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../modules/reception/useCases/receiveMaterial.useCase.js'), 'utf8');
  assert.match(source, /InventoryMovement\.create\([\s\S]*?\{ transaction: t, returning: false \}\)/);
  assert.doesNotMatch(source, /MaterialUnit\.findOrCreate\([\s\S]*?code: 'PZA'/);
});

test('RUN-16 closes scrap only through the minimum id projection and exact write columns', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../modules/extrusion/extrusion.service.js'), 'utf8');
  assert.match(source, /pg_advisory_xact_lock\(hashtextextended\(:key, 0\)\)/);
  assert.match(source, /ExtrusionShiftClosure\.findOne\(\{ where: \{ extruder_id: machineId, shift_date, shift_code \}, attributes: \['id'\], transaction \}\)/);
  assert.doesNotMatch(source, /ExtrusionShiftClosure\.findOne\(\{ where: \{ extruder_id: machineId, shift_date, shift_code \}, attributes: \['id'\], transaction, lock:/);
  assert.match(source, /ExtrusionScrapLog\.findAll\(\{\s*where: \{ extruder_id: machineId, shift_code, \.\.\.shiftRecordScope \},\s*attributes: \[[\s\S]*?'source_production_entry_id'[\s\S]*?'updated_at'[\s\S]*?\],\s*transaction,\s*lock: transaction\.LOCK\.UPDATE/);
  assert.match(source, /ExtrusionShiftClosure\.create\([\s\S]*?returning: \['id'\],[\s\S]*?fields: \[[\s\S]*?'notes', 'createdAt', 'updatedAt'[\s\S]*?\]\s*\}\)/);
  assert.doesNotMatch(source, /ExtrusionShiftClosure\.create\([\s\S]*?fields: \[[^\]]*'id'/);
  assert.match(source, /ExtrusionTransition\.findAll\(\{\s*where: \{ extruder_id: machineId, shift_code, status: 'ABIERTA', started_at: \{ \[Op\.gte\]: start, \[Op\.lt\]: end \} \},\s*attributes: \['id', 'status', 'closed_at', 'closed_by'\]/);
});

test('runtime ACL verification preserves the migration-approved read-only Master Data baseline', () => {
  const expected = expectedRuntimeTablePrivileges();
  for (const { table } of MASTER_DATA_TABLES) {
    assert.ok(RUNTIME_READ_ONLY_TABLES.includes(table));
    assert.deepEqual([...expected.get(table)], ['SELECT']);
  }
  assert.ok(RUNTIME_READ_ONLY_TABLES.includes('traceflow_test_environment'));
  assert.deepEqual([...expected.get('traceflow_test_environment')], ['SELECT']);
  assert.ok(!expected.get('areas').has('DELETE'));
  assert.ok(!expected.get('areas').has('TRUNCATE'));
  assert.deepEqual(RUNTIME_AUTH_UPDATE_COLUMNS, { users: ['last_login_at', 'session_token'] });
  assert.ok(!RUNTIME_AUTH_UPDATE_COLUMNS.users.includes('password_hash'));
  assert.ok(!RUNTIME_AUTH_UPDATE_COLUMNS.users.includes('role_id'));
});

test('named sequences are normalized to the explicitly queried public schema', async () => {
  const insertRelations = [...new Set([
    ...EFFECTIVE_ACL_PLAN.insert,
    ...Object.keys(EFFECTIVE_ACL_PLAN.insertColumns),
  ])].sort();
  const client = {
    async query(sql, parameters) {
      if (sql.includes('pg_get_serial_sequence')) {
        assert.deepEqual(parameters, [insertRelations]);
        return {
          rowCount: insertRelations.length,
          rows: insertRelations.map((table_name) => ({
            table_name,
            exists: true,
            sequence: `public.${table_name === 'inventories' ? 'stock_units' : table_name === 'traceability_events' ? 'qr_events' : table_name}_id_seq`,
          })),
        };
      }
      if (sql.includes('to_regclass')) {
        assert.deepEqual(parameters, [EFFECTIVE_ACL_PLAN.namedSequences]);
        return { rowCount: 1, rows: [{ name: 'qr_code_serial_seq', sequence: 'qr_code_serial_seq' }] };
      }
      throw new Error('Unexpected query in sequence normalization test.');
    },
  };

  const sequences = await resolvedSequences(client);
  assert.ok(sequences.includes('public.qr_code_serial_seq'));
  assert.ok(sequences.includes('public.stock_units_id_seq'));
});

test('classifies PostgreSQL HBA rejection in English and Spanish', () => {
  assert.equal(classifyConnectionFailure({ code: '28000', message: 'no pg_hba.conf entry for host' }), 'hba-rejected');
  assert.equal(classifyConnectionFailure({ code: '28000', message: 'pg_hba.conf rejects connection for host' }), 'hba-rejected');
  assert.equal(classifyConnectionFailure({ code: '28000', message: 'pg_hba.conf rechaza la conexión para el servidor' }), 'hba-rejected');
  assert.equal(classifyConnectionFailure({ code: '28000', message: 'pg_hba.conf rechaza la conexi\uFFFDn para el servidor' }), 'hba-rejected');
  assert.equal(classifyConnectionFailure({ code: '42501', message: 'permission denied for database' }), 'acl-rejected');
  assert.equal(classifyConnectionFailure({ code: '55000', message: 'database "template0" is not currently accepting connections' }), 'database-disabled');
  assert.equal(classifyConnectionFailure({ code: '55000', message: 'la base de datos "template0" no acepta conexiones' }), 'database-disabled');
  assert.equal(classifyConnectionFailure({ code: 'ECONNREFUSED', message: 'connection refused' }), 'connection-failed-unclassified');
});

test('loads the owner-provided HBA attestation only when the rule order is exact', () => {
  assert.deepEqual(readHbaPolicyAttestation(), ownerHbaAttestation());
});

test('requires ACL and real handshakes for both authorized QA targets', () => {
  const databases = approvedDatabaseRows();
  assert.deepEqual(validateConnectionHandshakeResults(databases, approvedHandshakeResults(databases.slice(0, 2)), ownerHbaAttestation()), []);

  const results = approvedHandshakeResults(databases);
  results.find((result) => result.database === AUTHORIZED_QA_TARGETS[1].database && result.role === TARGET.runtime).aclAllowed = false;
  assert.ok(validateConnectionHandshakeResults(databases, results, ownerHbaAttestation())
    .some((failure) => failure.includes('must pass its ACL and a real authenticated HBA handshake')));
});

test('validates the owner-attested HBA allow/reject order without probing non-target databases', () => {
  const databases = [
    ...approvedDatabaseRows(),
    {
      database: 'sistema_enterprise',
      datallowconn: true,
      database_owner: 'traceflow_test_disposable_migrator',
      runtime_acl_connect: true,
      migrator_acl_connect: true,
    },
  ];
  assert.deepEqual(validateHbaPolicyAttestation(ownerHbaAttestation()), []);
  assert.deepEqual(validateConnectionHandshakeResults(databases, approvedHandshakeResults(databases.slice(0, 2)), ownerHbaAttestation()), []);
  assert.ok(ownerHbaAttestation().authorizedTargets.some((item) => item.database === 'sistema_enterprise_test_disposable'));
  assert.ok(ownerHbaAttestation().rejectRules.every((item) => item.ruleNumber < ownerHbaAttestation().generalRulesStartAt));
});

test('rejects a missing, stale, or widened owner HBA attestation', () => {
  const attestation = ownerHbaAttestation();
  assert.deepEqual(validateHbaPolicyAttestation(attestation), []);

  const widened = structuredClone(attestation);
  widened.rejectRules[1].authMethod = 'scram-sha-256';
  assert.ok(validateHbaPolicyAttestation(widened).some((failure) => failure.includes('host reject rule')));

  const reordered = structuredClone(attestation);
  reordered.generalRulesStartAt = 120;
  assert.ok(validateHbaPolicyAttestation(reordered).some((failure) => failure.includes('before general rules')));

  const wrongTarget = structuredClone(attestation);
  wrongTarget.authorizedTargets.push({ database: 'unexpected_db', ruleNumbers: [126] });
  assert.ok(validateHbaPolicyAttestation(wrongTarget).some((failure) => failure.includes('previously authorized QA target rules')));
});

test('rejects any supplied handshake evidence for a database outside the approved pair', () => {
  const databases = [
    ...approvedDatabaseRows(),
    {
      database: 'unexpected_db',
      datallowconn: true,
      database_owner: 'postgres',
      runtime_acl_connect: false,
      migrator_acl_connect: false,
    },
  ];
  const results = [
    ...approvedHandshakeResults(databases.slice(0, 2)),
    { database: 'unexpected_db', role: TARGET.runtime, aclAllowed: false, connected: false, classification: 'hba-rejected' },
  ];
  assert.ok(validateConnectionHandshakeResults(databases, results, ownerHbaAttestation())
    .some((failure) => failure.includes('handshake evidence is outside the two authorized QA targets')));
});

test('only treats the configured owner of an approved QA target as pg_database_owner', () => {
  const databases = approvedDatabaseRows();
  databases[1].database_owner = 'other_role';
  const failures = validateConnectionHandshakeResults(databases, approvedHandshakeResults(databases), ownerHbaAttestation());
  assert.ok(failures.some((failure) => failure.includes('implicit pg_database_owner membership')));
});

test('requires a real handshake for every role on both authorized targets and no others', () => {
  const databases = [
    ...approvedDatabaseRows(),
    { database: 'template0', datallowconn: false, database_owner: 'postgres' },
  ];
  const results = approvedHandshakeResults(databases.slice(0, 2)).slice(1);
  const failures = validateConnectionHandshakeResults(databases, results, ownerHbaAttestation());
  assert.ok(failures.some((failure) => failure.includes('handshake evidence must contain exactly four')));
  assert.ok(failures.some((failure) => failure.includes('authorized QA target must pass its ACL')));
});

test('optional extension reader preserves the old path when absent and rejects a wrong instance', () => {
  const artifact = { document: { target: { instanceId: '923e4567-e89b-42d3-a456-426614174000' } } };
  const presentModule = {
    getExtensionArtifactPath: () => __filename,
    readAndVerifyExtension: () => artifact,
  };
  assert.equal(loadOptionalBaselineExtension({ directory: __dirname,
    expectedInstanceId: artifact.document.target.instanceId, extensionModule: presentModule }), artifact);
  assert.throws(() => loadOptionalBaselineExtension({ directory: __dirname,
    expectedInstanceId: '723e4567-e89b-42d3-a456-426614174000', extensionModule: presentModule }),
  { code: 'BASELINE_EXTENSION_INSTANCE_MISMATCH' });

  const absentModule = {
    getExtensionArtifactPath: () => path.join(__dirname, '.extension-absence-fixture-not-created.json'),
    readAndVerifyExtension: () => { throw new Error('Must preserve old behavior when the extension file is absent.'); },
  };
  assert.equal(loadOptionalBaselineExtension({ directory: __dirname, extensionModule: absentModule }), null);
});

test('live baseline verification uses the extension final fingerprint when present and the original seal otherwise', () => {
  const original = fixtureFingerprint(3, '1');
  const final = fixtureFingerprint(3, '2');
  const historical = fixtureFingerprint(2, '3');
  const operatingBaseline = { operatingFingerprint: original };
  const originalResult = assertLiveFingerprintAgainstApprovedBaseline({
    liveCandidateV3: original, operatingBaseline,
  });
  assert.equal(originalResult.source, 'OPERATING_BASELINE');
  assert.equal(originalResult.approvedFingerprint, original);

  const artifact = { document: {
    target: { instanceId: '923e4567-e89b-42d3-a456-426614174000' },
    priorOperatingSeal: { document: { operatingFingerprint: original } },
    finalOperatingFingerprint: final,
    extensionEvidence: { historicalV2: { after: historical } },
  } };
  const extensionModule = {
    assertLiveFingerprintMatchesExtension(live, observed) {
      assert.equal(observed, artifact);
      const differences = compareFingerprint(live, final);
      if (differences.length) throw Object.assign(new Error(differences.join('; ')), { code: 'FINGERPRINT_MISMATCH' });
      return true;
    },
  };
  const extensionResult = assertLiveFingerprintAgainstApprovedBaseline({
    liveHistoricalV2: historical, liveCandidateV3: final, operatingBaseline, baselineExtension: artifact,
    expectedInstanceId: artifact.document.target.instanceId, extensionModule,
  });
  assert.equal(extensionResult.source, 'BASELINE_EXTENSION_V1');
  assert.equal(extensionResult.approvedFingerprint, final);
  assert.throws(() => assertLiveFingerprintAgainstApprovedBaseline({
    liveHistoricalV2: historical, liveCandidateV3: original, operatingBaseline, baselineExtension: artifact,
    expectedInstanceId: artifact.document.target.instanceId, extensionModule,
  }), { code: 'FINGERPRINT_MISMATCH' });
  assert.throws(() => assertLiveFingerprintAgainstApprovedBaseline({
    liveHistoricalV2: historical, liveCandidateV3: final, operatingBaseline, baselineExtension: artifact,
    expectedInstanceId: '723e4567-e89b-42d3-a456-426614174000', extensionModule,
  }), { code: 'BASELINE_EXTENSION_INSTANCE_MISMATCH' });
});

test('live baseline verification accepts only the v2 final fingerprint tied to the exact inherited original operating seal', () => {
  const original = fixtureFingerprint(3, '8');
  const final = fixtureFingerprint(3, '9');
  const historical = fixtureFingerprint(2, '7');
  const operatingBaseline = { operatingFingerprint: original };
  const artifact = {
    chainVersion: 2,
    document: {
      target: { instanceId: '923e4567-e89b-42d3-a456-426614174000' },
      priorOperatingSeal: { document: { operatingFingerprint: original } },
      finalOperatingFingerprint: final,
      extensionEvidence: { historicalV2: { after: historical } },
    },
    parent: { document: { priorOperatingSeal: { document: operatingBaseline } } },
  };
  const extensionModule = {
    assertLiveFingerprintMatchesExtension(live, observed) {
      assert.equal(observed, artifact);
      const differences = compareFingerprint(live, final);
      if (differences.length) throw Object.assign(new Error(differences.join('; ')), { code: 'FINGERPRINT_MISMATCH' });
      return true;
    },
  };
  const result = assertLiveFingerprintAgainstApprovedBaseline({
    liveHistoricalV2: historical,
    liveCandidateV3: final,
    operatingBaseline,
    baselineExtension: artifact,
    expectedInstanceId: artifact.document.target.instanceId,
    extensionModule,
  });
  assert.equal(result.source, 'BASELINE_EXTENSION_V2');
  assert.equal(result.approvedFingerprint, final);
  const mismatchedParent = { ...artifact, document: {
    ...artifact.document,
    priorOperatingSeal: { document: { operatingFingerprint: fixtureFingerprint(3, 'a') } },
  } };
  assert.throws(() => assertLiveFingerprintAgainstApprovedBaseline({
    liveHistoricalV2: historical,
    liveCandidateV3: final,
    operatingBaseline,
    baselineExtension: mismatchedParent,
    expectedInstanceId: artifact.document.target.instanceId,
    extensionModule,
  }), { code: 'BASELINE_EXTENSION_PRIOR_SEAL_MISMATCH' });
});

test('extension historical row verification requires all protected tables and exact per-row hashes', () => {
  const rowHashes = new Map(MASTER_DATA_TABLES.map(({ table }, index) => [table, [`row-hash-${index}`]]));
  const document = { extensionEvidence: { historicalV2: { after: { tables: MASTER_DATA_TABLES.map(({ table }) => ({
    table, rowHashes: [...rowHashes.get(table)],
  })) } } } };
  assert.equal(assertExtensionHistoricalRowHashes(rowHashes, document), true);

  const changed = new Map(rowHashes);
  changed.set(MASTER_DATA_TABLES[0].table, ['different-row-hash']);
  assert.throws(() => assertExtensionHistoricalRowHashes(changed, document), { code: 'BASELINE_EXTENSION_HISTORICAL_ROWS_MISMATCH' });
  const missing = new Map(rowHashes);
  missing.delete(MASTER_DATA_TABLES[0].table);
  assert.throws(() => assertExtensionHistoricalRowHashes(missing, document), { code: 'BASELINE_EXTENSION_HISTORICAL_ROWS_MISMATCH' });
});

