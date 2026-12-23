'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcrypt');
const dotenv = require('dotenv');
const { Client } = require('pg');
const { validateAndResolveDbConfig } = require('../config/dbGuard');

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const DATABASE = 'sistema_enterprise_test_disposable';
const RUNTIME = 'traceflow_test_disposable_app';
const MIGRATOR = 'traceflow_test_disposable_migrator';
const ROLE_CODE = 'SUPERVISOR_EXTRUSION';
const USERNAME = 'qa_supervisor_extrusion';
const EMAIL = 'qa-supervisor-extrusion@example.invalid';

function loadDisposableConfig() {
  dotenv.config({ path: path.join(BACKEND_ROOT, '.env'), quiet: true });
  dotenv.config({ path: path.join(BACKEND_ROOT, '.env.disposable.local'), override: true, quiet: true });
  const config = validateAndResolveDbConfig(process.env);
  if (config.appEnv !== 'test' || process.env.DB_TEST_PROFILE !== 'disposable' ||
      config.name !== DATABASE || config.host !== '127.0.0.1' || config.port !== 5432 ||
      process.env.DB_TEST_USER !== RUNTIME ||
      process.env.TRACEFLOW_DISPOSABLE_MIGRATOR_USER !== MIGRATOR ||
      !process.env.TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD) {
    throw new Error('Fixtures QA detenidos: el perfil o las credenciales no corresponden al destino desechable.');
  }
  return { config, instanceId: process.env.DB_TEST_INSTANCE_ID };
}

async function verifyTarget(client, instanceId) {
  const { rows } = await client.query(`
    SELECT current_database() AS database,
           current_user AS username,
           host(inet_server_addr()) AS address,
           inet_server_port() AS port,
           pg_get_userbyid(d.datdba) AS database_owner,
           pg_get_userbyid(n.nspowner) AS schema_owner,
           mr.rolsuper AS migrator_superuser,
           mr.rolcreatedb AS migrator_createdb,
           mr.rolcreaterole AS migrator_createrole,
           rr.rolsuper AS runtime_superuser,
           rr.rolcreatedb AS runtime_createdb,
           rr.rolcreaterole AS runtime_createrole,
           has_database_privilege($1, 'sistema_enterprise', 'CONNECT') AS runtime_dev_connect,
           has_database_privilege($1, 'sistema_enterprise_test', 'CONNECT') AS runtime_qa_connect,
           has_table_privilege($1, 'public.roles', 'INSERT') AS runtime_role_insert,
           has_table_privilege($1, 'public.roles', 'UPDATE') AS runtime_role_update,
           has_table_privilege($1, 'public.roles', 'DELETE') AS runtime_role_delete,
           (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key = 'profile') AS profile_marker,
           (SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key = 'instance_id') AS instance_marker
      FROM pg_database d
      JOIN pg_roles mr ON mr.rolname = current_user
      JOIN pg_roles rr ON rr.rolname = $1
      JOIN pg_namespace n ON n.nspname = 'public'
     WHERE d.datname = current_database()
  `, [RUNTIME]);
  const identity = rows[0];
  if (!identity || identity.database !== DATABASE || identity.username !== MIGRATOR ||
      identity.address !== '127.0.0.1' || Number(identity.port) !== 5432 ||
      identity.database_owner !== MIGRATOR || identity.schema_owner !== MIGRATOR ||
      identity.migrator_superuser || identity.migrator_createdb || identity.migrator_createrole ||
      identity.runtime_superuser || identity.runtime_createdb || identity.runtime_createrole ||
      identity.runtime_dev_connect || identity.runtime_qa_connect || identity.runtime_role_insert ||
      identity.runtime_role_update || identity.runtime_role_delete ||
      identity.profile_marker !== 'traceflow-qa-disposable-v1' || identity.instance_marker !== instanceId) {
    throw new Error('Fixtures QA detenidos: identidad, propietario, marcador o aislamiento no coinciden.');
  }
  return identity;
}

async function ensureActors(client) {
  const areaResult = await client.query("SELECT id FROM public.areas WHERE code = 'EXTRUSION' AND is_active = true");
  if (areaResult.rowCount !== 1) throw new Error('Fixtures QA detenidos: el área activa EXTRUSION debe existir exactamente una vez.');
  const areaId = areaResult.rows[0].id;
  let roleResult = await client.query(
    'SELECT id, is_active, area_id FROM public.roles WHERE code = $1 AND deleted_at IS NULL',
    [ROLE_CODE],
  );
  let roleCreated = false;
  if (roleResult.rowCount === 0) {
    roleResult = await client.query(`
      INSERT INTO public.roles (name, code, description, is_system, is_active, area_id, level, created_at, updated_at)
      VALUES ('Supervisor de Extrusión QA', $1, 'Rol sintético sin permisos RBAC; actor para pruebas directas del servicio.', false, true, $2, 20, NOW(), NOW())
      RETURNING id, is_active, area_id
    `, [ROLE_CODE, areaId]);
    roleCreated = true;
  }
  const role = roleResult.rows[0];
  if (!role.is_active || Number(role.area_id) !== Number(areaId)) {
    throw new Error('Fixtures QA detenidos: el rol existente de Supervisor de Extrusión no coincide con su área o estado.');
  }

  let userResult = await client.query(
    'SELECT id, role_id, is_active FROM public.users WHERE username = $1',
    [USERNAME],
  );
  let userCreated = false;
  if (userResult.rowCount === 0) {
    const ephemeralPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
    userResult = await client.query(`
      INSERT INTO public.users (first_name, last_name, email, username, password_hash, role_id, is_active, must_change_password, created_at, updated_at)
      VALUES ('QA', 'Supervisor Extrusión', $1, $2, $3, $4, true, true, NOW(), NOW())
      RETURNING id, role_id, is_active
    `, [EMAIL, USERNAME, ephemeralPasswordHash, role.id]);
    userCreated = true;
  }
  const user = userResult.rows[0];
  if (!user.is_active || Number(user.role_id) !== Number(role.id)) {
    throw new Error('Fixtures QA detenidos: el actor sintético existente no coincide con el rol previsto.');
  }
  return { roleCreated, userCreated };
}

async function prepareDisposableExtrusionActors({ apply = false } = {}) {
  const { config, instanceId } = loadDisposableConfig();
  const client = new Client({
    host: config.host,
    port: config.port,
    database: config.name,
    user: MIGRATOR,
    password: process.env.TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD,
    ssl: false,
  });
  await client.connect();
  try {
    await verifyTarget(client, instanceId);
    if (!apply) return { applied: false, target: DATABASE, roleCode: ROLE_CODE, username: USERNAME };
    await client.query('BEGIN');
    const result = await ensureActors(client);
    await client.query('COMMIT');
    return { applied: true, target: DATABASE, roleCode: ROLE_CODE, username: USERNAME, ...result };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  prepareDisposableExtrusionActors({ apply: process.argv.includes('--apply') })
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}

module.exports = { prepareDisposableExtrusionActors };
