'use strict';

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { Client } = require('pg');
const { validateAndResolveDbConfig } = require('../config/dbGuard');

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const DATABASE = 'sistema_enterprise_test_disposable';
const RUNTIME = 'traceflow_test_disposable_app';
const MIGRATOR = 'traceflow_test_disposable_migrator';
const TABLE = 'public.extrusion_shift_closures';
const SEQUENCE = 'public.extrusion_shift_closures_id_seq';
const SCRAP_TABLE = 'public.extrusion_scrap_logs';
const SCRAP_SEQUENCE = 'public.extrusion_scrap_logs_id_seq';
const TRANSITION_TABLE = 'public.extrusion_transitions';
const TRANSITION_SEQUENCE = 'public.extrusion_transitions_id_seq';
const SETTINGS_TABLE = 'public.system_settings';
const PROCESS_FORMULAS_TABLE = 'public.process_formulas';
const MASTER_TABLES = [
  'areas', 'subareas', 'roles', 'permissions', 'role_permissions', 'rankings',
  'material_units', 'material_families', 'material_codes', 'material_types',
  'material_brands', 'material_locations', 'suppliers', 'tags', 'materials',
  'material_tags', 'tipos_baja', 'formulas', 'formula_ingredients', 'pti_products',
  'extruders', 'extrusoras_formulas', 'silos', 'looms', 'production_boms',
  'production_bom_items', 'laminado_specifications', 'laminado_specification_materials',
  'globo_specifications', 'globo_specification_materials',
];

function loadTargetConfig() {
  dotenv.config({ path: path.join(BACKEND_ROOT, '.env'), quiet: true });
  dotenv.config({ path: path.join(BACKEND_ROOT, '.env.disposable.local'), override: true, quiet: true });

  const config = validateAndResolveDbConfig(process.env);
  if (config.appEnv !== 'test' || process.env.DB_TEST_PROFILE !== 'disposable' ||
      config.name !== DATABASE || config.host !== '127.0.0.1' || config.port !== 5432 ||
      process.env.DB_TEST_USER !== RUNTIME ||
      process.env.TRACEFLOW_DISPOSABLE_MIGRATOR_USER !== MIGRATOR ||
      !process.env.TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD) {
    throw new Error('ACL QA detenida: el perfil o las credenciales no corresponden al destino desechable.');
  }

  return {
    config,
    migratorPassword: process.env.TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD,
    instanceId: process.env.DB_TEST_INSTANCE_ID,
  };
}

async function readTargetState(client, instanceId) {
  const identityResult = await client.query(`
    SELECT current_database() AS database,
           current_user AS username,
           host(inet_server_addr()) AS address,
           inet_server_port() AS port,
           pg_get_userbyid(d.datdba) AS database_owner,
           pg_get_userbyid(n.nspowner) AS schema_owner,
           r.rolsuper AS migrator_superuser,
           r.rolcreatedb AS migrator_createdb,
           r.rolcreaterole AS migrator_createrole,
           r.rolbypassrls AS migrator_bypassrls,
           rr.rolsuper AS runtime_superuser,
           rr.rolcreatedb AS runtime_createdb,
           rr.rolcreaterole AS runtime_createrole,
           rr.rolbypassrls AS runtime_bypassrls,
           has_database_privilege($1, 'sistema_enterprise_test_disposable', 'CONNECT') AS runtime_disposable_connect,
           has_database_privilege($1, 'sistema_enterprise_test_disposable', 'CREATE') AS runtime_database_create,
           has_database_privilege($1, 'sistema_enterprise_test_disposable', 'TEMP') AS runtime_database_temp,
           has_database_privilege($1, 'sistema_enterprise', 'CONNECT') AS runtime_dev_connect,
           has_database_privilege($1, 'sistema_enterprise_test', 'CONNECT') AS runtime_qa_connect,
           has_schema_privilege($1, 'public', 'USAGE') AS runtime_schema_usage,
           has_schema_privilege($1, 'public', 'CREATE') AS runtime_schema_create,
           EXISTS (
             SELECT 1 FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) acl
              WHERE acl.grantee = 0 AND acl.privilege_type IN ('CONNECT', 'TEMPORARY')
           ) AS public_database_access,
           EXISTS (
             SELECT 1 FROM pg_auth_members m
               WHERE pg_has_role($1, m.roleid, 'MEMBER')
                AND m.roleid <> rr.oid
           ) AS runtime_has_membership,
            EXISTS (
              SELECT 1 FROM pg_auth_members m
               WHERE pg_has_role(current_user, m.roleid, 'MEMBER')
                 AND m.roleid <> r.oid
            ) AS migrator_has_membership,
           (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key = 'profile') AS profile_marker,
           (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key = 'instance_id') AS instance_marker
      FROM pg_database d
      JOIN pg_roles r ON r.rolname = current_user
       JOIN pg_roles rr ON rr.rolname = $1
      JOIN pg_namespace n ON n.nspname = 'public'
     WHERE d.datname = current_database()
  `, [RUNTIME]);

  const identity = identityResult.rows[0];
  const masterResult = await client.query(`
    SELECT table_name
      FROM unnest($1::text[]) AS protected(table_name)
     WHERE to_regclass(format('%I.%I', 'public', table_name)) IS NULL
        OR has_table_privilege($2, format('%I.%I', 'public', table_name), 'INSERT')
        OR has_table_privilege($2, format('%I.%I', 'public', table_name), 'UPDATE')
        OR has_table_privilege($2, format('%I.%I', 'public', table_name), 'DELETE')
        OR has_table_privilege($2, format('%I.%I', 'public', table_name), 'TRUNCATE')
  `, [MASTER_TABLES, RUNTIME]);
  const relationResult = await client.query(`
    SELECT expected.table_name,
           pg_get_userbyid(c.relowner) AS table_owner,
           CASE WHEN expected.table_name = ANY($2::text[])
             THEN pg_get_serial_sequence(expected.table_name, 'id')
             ELSE NULL
           END AS sequence
      FROM unnest($1::text[]) AS expected(table_name)
      LEFT JOIN pg_class c ON c.oid = to_regclass(expected.table_name)
  `, [[TABLE, SCRAP_TABLE, TRANSITION_TABLE, SETTINGS_TABLE, PROCESS_FORMULAS_TABLE], [TABLE, SCRAP_TABLE, TRANSITION_TABLE]]);
  const expectedSequences = new Map([
    [TABLE, SEQUENCE],
    [SCRAP_TABLE, SCRAP_SEQUENCE],
    [TRANSITION_TABLE, TRANSITION_SEQUENCE],
  ]);
  const expectedRelations = new Set([...expectedSequences.keys(), SETTINGS_TABLE, PROCESS_FORMULAS_TABLE]);
  const relationsMatch = relationResult.rows.length === expectedRelations.size &&
    relationResult.rows.every((relation) => relation.table_owner === MIGRATOR && expectedRelations.has(relation.table_name) &&
      (expectedSequences.has(relation.table_name) ? expectedSequences.get(relation.table_name) === relation.sequence : relation.sequence === null));

  if (!identity || identity.database !== DATABASE || identity.username !== MIGRATOR ||
      identity.address !== '127.0.0.1' || Number(identity.port) !== 5432 ||
      identity.database_owner !== MIGRATOR || identity.schema_owner !== MIGRATOR ||
      identity.migrator_superuser || identity.migrator_createdb || identity.migrator_createrole || identity.migrator_bypassrls ||
      identity.runtime_superuser || identity.runtime_createdb || identity.runtime_createrole || identity.runtime_bypassrls ||
      !identity.runtime_disposable_connect || identity.runtime_database_create || identity.runtime_database_temp ||
      identity.runtime_dev_connect || identity.runtime_qa_connect || !identity.runtime_schema_usage ||
      identity.runtime_schema_create || identity.public_database_access || identity.runtime_has_membership || identity.migrator_has_membership ||
      identity.profile_marker !== 'traceflow-qa-disposable-v1' || identity.instance_marker !== instanceId ||
      masterResult.rowCount || !relationsMatch) {
    throw new Error('ACL QA detenida: la identidad, el marcador, las protecciones o el propietario no coinciden.');
  }

  return identity;
}

async function verifyRuntimeAcl(client) {
  const result = await client.query(`
    SELECT has_table_privilege($1, $2, 'SELECT') AS can_select,
           has_table_privilege($1, $2, 'INSERT') AS can_insert,
           has_table_privilege($1, $2, 'UPDATE') AS can_update,
           has_column_privilege($1, $2, 'updated_at', 'UPDATE') AS can_update_lock_metadata,
           has_table_privilege($1, $2, 'DELETE') AS can_delete,
           has_table_privilege($1, $2, 'TRUNCATE') AS can_truncate,
           has_sequence_privilege($1, $3, 'USAGE') AS can_use_sequence,
           has_sequence_privilege($1, $3, 'SELECT') AS can_read_sequence,
           has_sequence_privilege($1, $3, 'UPDATE') AS can_set_sequence,
           has_table_privilege($1, $4, 'SELECT') AS scrap_can_select,
           has_table_privilege($1, $4, 'INSERT') AS scrap_can_insert,
           has_table_privilege($1, $4, 'UPDATE') AS scrap_can_update,
           has_table_privilege($1, $4, 'DELETE') AS scrap_can_delete,
           has_table_privilege($1, $4, 'TRUNCATE') AS scrap_can_truncate,
           has_sequence_privilege($1, $5, 'USAGE') AS scrap_can_use_sequence,
           has_sequence_privilege($1, $5, 'SELECT') AS scrap_can_read_sequence,
           has_sequence_privilege($1, $5, 'UPDATE') AS scrap_can_set_sequence,
           has_table_privilege($1, $6, 'SELECT') AS transition_can_select,
           has_table_privilege($1, $6, 'INSERT') AS transition_can_insert,
           has_table_privilege($1, $6, 'UPDATE') AS transition_can_update,
           has_table_privilege($1, $6, 'DELETE') AS transition_can_delete,
           has_table_privilege($1, $6, 'TRUNCATE') AS transition_can_truncate,
           has_sequence_privilege($1, $7, 'USAGE') AS transition_can_use_sequence,
           has_sequence_privilege($1, $7, 'SELECT') AS transition_can_read_sequence,
           has_sequence_privilege($1, $7, 'UPDATE') AS transition_can_set_sequence,
           has_column_privilege($1, $8, 'key', 'SELECT') AS settings_can_read_key,
           has_column_privilege($1, $8, 'value', 'SELECT') AS settings_can_read_value,
           has_column_privilege($1, $8, 'updated_by', 'SELECT') AS settings_can_read_updated_by,
           has_column_privilege($1, $8, 'created_at', 'SELECT') AS settings_can_read_created_at,
           has_column_privilege($1, $8, 'updated_at', 'SELECT') AS settings_can_read_updated_at,
           has_table_privilege($1, $8, 'UPDATE') AS settings_can_update_table,
           has_column_privilege($1, $8, 'updated_at', 'UPDATE') AS settings_can_update_timestamp,
           has_table_privilege($1, $8, 'INSERT') AS settings_can_insert,
           has_table_privilege($1, $8, 'DELETE') AS settings_can_delete,
           has_table_privilege($1, $8, 'TRUNCATE') AS settings_can_truncate
  `, [RUNTIME, TABLE, SEQUENCE, SCRAP_TABLE, SCRAP_SEQUENCE, TRANSITION_TABLE, TRANSITION_SEQUENCE, SETTINGS_TABLE]);
  const processFormulaResult = await client.query(`
    SELECT has_table_privilege($1, $2, 'SELECT') AS table_select,
           has_column_privilege($1, $2, 'id', 'SELECT') AS id_select,
           has_column_privilege($1, $2, 'name', 'SELECT') AS name_select,
           has_column_privilege($1, $2, 'code', 'SELECT') AS code_select,
           has_column_privilege($1, $2, 'description', 'SELECT') AS description_select,
           has_table_privilege($1, $2, 'INSERT') AS can_insert,
           has_table_privilege($1, $2, 'UPDATE') AS can_update,
           has_table_privilege($1, $2, 'DELETE') AS can_delete,
           has_table_privilege($1, $2, 'TRUNCATE') AS can_truncate
  `, [RUNTIME, PROCESS_FORMULAS_TABLE]);
  const formulaGrants = processFormulaResult.rows[0];
  if (formulaGrants.table_select || !formulaGrants.id_select || !formulaGrants.name_select || formulaGrants.code_select ||
      formulaGrants.description_select || formulaGrants.can_insert || formulaGrants.can_update || formulaGrants.can_delete || formulaGrants.can_truncate) {
    throw new Error('ACL QA detenida: process_formulas requiere lectura exclusiva de id y name para el WIP.');
  }

  const grants = result.rows[0];
  if (!grants.can_select || !grants.can_insert || grants.can_update || !grants.can_update_lock_metadata || grants.can_delete ||
      grants.can_truncate || !grants.can_use_sequence || grants.can_read_sequence || grants.can_set_sequence ||
      !grants.scrap_can_select || !grants.scrap_can_insert || !grants.scrap_can_update || grants.scrap_can_delete ||
      grants.scrap_can_truncate || !grants.scrap_can_use_sequence || grants.scrap_can_read_sequence || grants.scrap_can_set_sequence ||
      !grants.transition_can_select || !grants.transition_can_insert || !grants.transition_can_update || grants.transition_can_delete ||
      grants.transition_can_truncate || !grants.transition_can_use_sequence || grants.transition_can_read_sequence || grants.transition_can_set_sequence ||
      !grants.settings_can_read_key || !grants.settings_can_read_value || !grants.settings_can_read_updated_by ||
      !grants.settings_can_read_created_at || !grants.settings_can_read_updated_at || grants.settings_can_update_table ||
      !grants.settings_can_update_timestamp || grants.settings_can_insert || grants.settings_can_delete || grants.settings_can_truncate) {
    throw new Error('ACL QA detenida: el rol runtime no tiene exactamente los privilegios aprobados para el cierre de turno.');
  }
}

async function configureDisposableRuntimeAcl({ apply = false } = {}) {
  const { config, migratorPassword, instanceId } = loadTargetConfig();
  const client = new Client({
    host: config.host,
    port: config.port,
    database: config.name,
    user: MIGRATOR,
    password: migratorPassword,
    ssl: false,
  });

  await client.connect();
  try {
    await readTargetState(client, instanceId);
    if (!apply) {
      return {
        applied: false,
        target: DATABASE,
        runtime: RUNTIME,
        tablePrivileges: {
          shiftClosures: ['SELECT', 'INSERT', 'UPDATE(updated_at)'],
          scrapLogs: ['SELECT', 'INSERT', 'UPDATE'],
          transitions: ['SELECT', 'INSERT', 'UPDATE'],
          systemSettings: ['SELECT(key, value, updated_by, created_at, updated_at)', 'UPDATE(updated_at)'],
        },
        sequences: [SEQUENCE, SCRAP_SEQUENCE, TRANSITION_SEQUENCE],
        sequencePrivileges: ['USAGE'],
      };
    }

    await client.query('BEGIN');
    await client.query(`GRANT SELECT, INSERT ON TABLE ${TABLE} TO ${RUNTIME}`);
    await client.query(`GRANT UPDATE (updated_at) ON TABLE ${TABLE} TO ${RUNTIME}`);
    await client.query(`GRANT USAGE ON SEQUENCE ${SEQUENCE} TO ${RUNTIME}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON TABLE ${SCRAP_TABLE} TO ${RUNTIME}`);
    await client.query(`GRANT USAGE ON SEQUENCE ${SCRAP_SEQUENCE} TO ${RUNTIME}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON TABLE ${TRANSITION_TABLE} TO ${RUNTIME}`);
    await client.query(`GRANT USAGE ON SEQUENCE ${TRANSITION_SEQUENCE} TO ${RUNTIME}`);
    await client.query(`GRANT SELECT (key, value, updated_by, created_at, updated_at) ON TABLE ${SETTINGS_TABLE} TO ${RUNTIME}`);
    await client.query(`GRANT UPDATE (updated_at) ON TABLE ${SETTINGS_TABLE} TO ${RUNTIME}`);
    await client.query(`GRANT SELECT (id, name) ON TABLE ${PROCESS_FORMULAS_TABLE} TO ${RUNTIME}`);
    await verifyRuntimeAcl(client);
    await client.query('COMMIT');
    return {
      applied: true,
      target: DATABASE,
      runtime: RUNTIME,
      tablePrivileges: {
        shiftClosures: ['SELECT', 'INSERT', 'UPDATE(updated_at)'],
        scrapLogs: ['SELECT', 'INSERT', 'UPDATE'],
        transitions: ['SELECT', 'INSERT', 'UPDATE'],
        systemSettings: ['SELECT(key, value, updated_by, created_at, updated_at)', 'UPDATE(updated_at)'],
      },
      sequences: [SEQUENCE, SCRAP_SEQUENCE, TRANSITION_SEQUENCE],
      sequencePrivileges: ['USAGE'],
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  configureDisposableRuntimeAcl({ apply: process.argv.includes('--apply') })
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}

module.exports = { configureDisposableRuntimeAcl };
