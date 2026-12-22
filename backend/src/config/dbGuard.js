'use strict';

/**
 * Guardas Fail-Closed de Aislamiento de Ambiente y Conexión PostgreSQL — TraceFlow MES
 *
 * Responsabilidades:
 * 1. Separar el perfil de infraestructura (APP_ENV: 'local' | 'test' | 'uat' | 'production')
 *    del modo de ejecución de librerías (NODE_ENV: 'development' | 'test' | 'production').
 * 2. Bloquear de forma fail-closed cualquier intento de conexión hacia hosts remotos (ej. Neon Cloud)
 *    cuando el sistema opera en perfil 'local' o 'test', incluso si NODE_ENV === 'production'.
 * 3. Validar host, puerto, nombre de base de datos y ausencia de variables heredadas ambiguas
 *    antes de instanciar Sequelize o abrir sockets TCP.
 * 4. Comprobar la identidad efectiva del servidor PostgreSQL después de autenticar.
 */

const VALID_APP_ENVS = new Set(['local', 'test', 'uat', 'production']);
const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const FORBIDDEN_REMOTE_HOST_PATTERNS = [
  /\.neon\.tech$/i,
  /\.aws\.neon\.tech$/i,
  /\.amazonaws\.com$/i,
  /\.render\.com$/i,
  /\.railway\.app$/i,
  /\.supabase\.co$/i,
  /\.elephantsql\.com$/i,
  /\.aivencloud\.com$/i,
];

const FORBIDDEN_LOCAL_DB_NAMES = new Set([
  'neondb',
  'production',
  'traceflow_prod',
  'traceflow_uat',
  'defaultdb',
]);

const DISPOSABLE_TEST_PROFILE = Object.freeze({
  name: 'sistema_enterprise_test_disposable',
  runtimeRole: 'traceflow_test_disposable_app',
  migratorRole: 'traceflow_test_disposable_migrator',
  marker: 'traceflow-qa-disposable-v1',
});

const INDUSTRIAL_DISPOSABLE_TEST_PROFILE = Object.freeze({
  name: 'sistema_enterprise_qa_industrial_disposable',
  runtimeRole: 'traceflow_test_disposable_app',
  migratorRole: 'traceflow_test_disposable_migrator',
  marker: 'traceflow-qa-industrial-disposable-v1',
  expectedMasterDataTriggers: 60,
});

const PROTECTED_MASTER_DATA_TABLES = Object.freeze([
  'areas','subareas','roles','permissions','role_permissions','rankings','material_units','material_families',
  'material_codes','material_types','material_brands','material_locations','suppliers','tags','materials',
  'material_tags','tipos_baja','formulas','formula_ingredients','pti_products','extruders','extrusoras_formulas',
  'silos','looms','production_boms','production_bom_items','laminado_specifications',
  'laminado_specification_materials','globo_specifications','globo_specification_materials',
]);

class EnvironmentGuardError extends Error {
  constructor(code, message, details = {}) {
    super(`[DB_GUARD:${code}] ${message}`);
    this.name = 'EnvironmentGuardError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Extrae de forma segura el hostname, puerto y nombre de base de datos de una URL PostgreSQL
 * sin exponer usuario ni contraseña en mensajes de error.
 */
function parseDatabaseUrlSafe(rawUrl, varName = 'DATABASE_URL') {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return null;
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EnvironmentGuardError(
      'INVALID_CONNECTION_URL',
      `La variable ${varName} no contiene una URL de conexión válida.`,
      { varName }
    );
  }

  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new EnvironmentGuardError(
      'INVALID_CONNECTION_PROTOCOL',
      `La variable ${varName} utiliza un protocolo no permitido (${parsed.protocol}). Solo se permite postgres:// o postgresql://.`,
      { varName, protocol: parsed.protocol }
    );
  }

  const hostname = (parsed.hostname || '').toLowerCase();
  const port = parsed.port ? Number(parsed.port) : 5432;
  const database = (parsed.pathname || '').replace(/^\//, '').trim();

  if (!hostname || !database) {
    throw new EnvironmentGuardError(
      'INCOMPLETE_CONNECTION_URL',
      `La variable ${varName} está incompleta (requiere host y nombre de base de datos).`,
      { varName, hostname, database }
    );
  }

  return { hostname, port, database, varName, sslmode: parsed.searchParams.get('sslmode')?.trim().toLowerCase() || null };
}

function requireVerifyFull(target, varName = target?.varName || 'DATABASE_URL') {
  if (target?.sslmode !== 'verify-full') {
    throw new EnvironmentGuardError(
      'REMOTE_SSLMODE_VERIFY_FULL_REQUIRED',
      `${varName} requiere sslmode=verify-full para conexiones remotas.`,
      { varName }
    );
  }
}

function isLocalHost(hostname) {
  if (!hostname || typeof hostname !== 'string') return false;
  return ALLOWED_LOCAL_HOSTS.has(hostname.trim().toLowerCase());
}

function isKnownRemoteHost(hostname) {
  if (!hostname || typeof hostname !== 'string') return false;
  const lower = hostname.trim().toLowerCase();
  if (isLocalHost(lower)) return false;
  return FORBIDDEN_REMOTE_HOST_PATTERNS.some((re) => re.test(lower)) || !isLocalHost(lower);
}

/**
 * Resuelve y valida el perfil de infraestructura (APP_ENV).
 * Regla clave: Cambiar únicamente NODE_ENV=production en una máquina local SIN definir
 * explícitamente APP_ENV=production (o APP_ENV=uat) y ALLOW_REMOTE_DB=true es rechazado
 * de forma fail-closed si existen URLs remotas o si falta autorización explícita.
 */
function resolveAppEnv(rawEnv = process.env) {
  const explicitAppEnv = rawEnv.APP_ENV ? String(rawEnv.APP_ENV).trim().toLowerCase() : '';
  const nodeEnv = rawEnv.NODE_ENV ? String(rawEnv.NODE_ENV).trim().toLowerCase() : 'development';

  if (explicitAppEnv) {
    if (!VALID_APP_ENVS.has(explicitAppEnv)) {
      throw new EnvironmentGuardError(
        'INVALID_APP_ENV',
        `APP_ENV='${rawEnv.APP_ENV}' no es válido. Valores permitidos: local, test, uat, production.`,
        { appEnv: rawEnv.APP_ENV }
      );
    }
    return explicitAppEnv;
  }

  if (nodeEnv === 'test') {
    return 'test';
  }

  if (nodeEnv === 'development' || !nodeEnv) {
    return 'local';
  }

  // Si NODE_ENV es 'production' o 'uat' pero APP_ENV no fue declarado explícitamente:
  // En CI/Cloud legítimo donde APP_ENV aún no se configuró pero no hay variables DB_HOST locales,
  // verificamos que no sea una ejecución ambigua en estación local.
  const hasLocalDbHost = rawEnv.DB_HOST && isLocalHost(rawEnv.DB_HOST);
  if (hasLocalDbHost) {
    throw new EnvironmentGuardError(
      'AMBIGUOUS_NODE_ENV_ESCALATION',
      `Se detectó NODE_ENV='${nodeEnv}' junto con DB_HOST local ('${rawEnv.DB_HOST}') sin APP_ENV explícito. ` +
        `Cambiar NODE_ENV no autoriza escalar a infraestructura remota. Define APP_ENV=local o APP_ENV=test.`,
      { nodeEnv, dbHost: rawEnv.DB_HOST }
    );
  }

  if (nodeEnv === 'production') {
    throw new EnvironmentGuardError(
      'APP_ENV_REQUIRED',
      'NODE_ENV=production requiere APP_ENV=uat o APP_ENV=production explícito para identificar la infraestructura.'
    );
  }

  if (nodeEnv === 'uat' || nodeEnv === 'staging') {
    throw new EnvironmentGuardError(
      'APP_ENV_REQUIRED',
      `NODE_ENV='${nodeEnv}' requiere APP_ENV=uat explícito para identificar la infraestructura.`
    );
  }

  throw new EnvironmentGuardError(
    'UNKNOWN_ENVIRONMENT_PROFILE',
    `No se pudo determinar un perfil de ambiente seguro para NODE_ENV='${rawEnv.NODE_ENV}'.`,
    { nodeEnv: rawEnv.NODE_ENV }
  );
}

/**
 * Valida de forma fail-closed toda la configuración de base de datos para el ambiente dado.
 * Devuelve la configuración efectiva normalizada y auditada.
 */
function validateAndResolveDbConfig(rawEnv = process.env) {
  const appEnv = resolveAppEnv(rawEnv);
  const nodeEnv = rawEnv.NODE_ENV ? String(rawEnv.NODE_ENV).trim().toLowerCase() : 'development';
  const isLocalOrTest = appEnv === 'local' || appEnv === 'test';
  const isRemoteEnv = appEnv === 'uat' || appEnv === 'production';

  // Inspeccionar cualquier variable de URL o host heredado del sistema operativo / .env
  const urlVars = ['DATABASE_URL', 'REMOTE_DATABASE_URL', 'NEON_DATABASE_URL', 'POSTGRES_URL'];
  const parsedUrls = [];
  for (const varName of urlVars) {
    if (rawEnv[varName] && String(rawEnv[varName]).trim() !== '') {
      parsedUrls.push(parseDatabaseUrlSafe(rawEnv[varName], varName));
    }
  }

  if (isLocalOrTest) {
    // 1. Ninguna variable de URL puede apuntar a un servidor remoto en ambiente local o test
    for (const u of parsedUrls) {
      if (!isLocalHost(u.hostname)) {
        throw new EnvironmentGuardError(
          'REMOTE_URL_FORBIDDEN_IN_LOCAL',
          `Operación bloqueada: La variable ${u.varName} apunta a un servidor remoto ('${u.hostname}') ` +
            `mientras el perfil activo es APP_ENV='${appEnv}'. Elimina o vacía ${u.varName} en tu configuración local.`,
          { appEnv, varName: u.varName, hostname: u.hostname }
        );
      }
      if (FORBIDDEN_LOCAL_DB_NAMES.has(u.database.toLowerCase())) {
        throw new EnvironmentGuardError(
          'FORBIDDEN_DB_NAME_IN_URL',
          `La base de datos '${u.database}' en ${u.varName} no está autorizada en APP_ENV='${appEnv}'.`,
          { appEnv, varName: u.varName, database: u.database }
        );
      }
    }

    // 2. Verificar PGHOST heredado del sistema operativo
    if (rawEnv.PGHOST && !isLocalHost(rawEnv.PGHOST)) {
      throw new EnvironmentGuardError(
        'INHERITED_PGHOST_FORBIDDEN',
        `La variable heredada PGHOST ('${rawEnv.PGHOST}') apunta a un host no local en APP_ENV='${appEnv}'.`,
        { appEnv, pgHost: rawEnv.PGHOST }
      );
    }

    // 3. Resolver host, puerto, usuario, contraseña y nombre de base local
    const host = rawEnv.DB_HOST ? String(rawEnv.DB_HOST).trim() : '127.0.0.1';
    if (!isLocalHost(host)) {
      throw new EnvironmentGuardError(
        'NON_LOCAL_DB_HOST_REJECTED',
        `DB_HOST='${host}' fue rechazado. En APP_ENV='${appEnv}' solo se permiten hosts locales (127.0.0.1, localhost, ::1).`,
        { appEnv, host }
      );
    }

    const rawPort = rawEnv.DB_PORT !== undefined && rawEnv.DB_PORT !== '' ? Number(rawEnv.DB_PORT) : 5432;
    if (!Number.isInteger(rawPort) || rawPort < 1024 || rawPort > 65535) {
      throw new EnvironmentGuardError(
        'INVALID_DB_PORT',
        `DB_PORT='${rawEnv.DB_PORT}' no es un puerto TCP válido (1024-65535).`,
        { appEnv, port: rawEnv.DB_PORT }
      );
    }

    const testProfile = String(rawEnv.DB_TEST_PROFILE || 'permanent').trim().toLowerCase();
    if (appEnv === 'test' && !['permanent', 'disposable', 'industrial-disposable'].includes(testProfile)) {
      throw new EnvironmentGuardError('INVALID_TEST_PROFILE', 'DB_TEST_PROFILE debe ser permanent, disposable o industrial-disposable.', { testProfile });
    }
    const defaultDbName = appEnv === 'test' ? 'sistema_enterprise_test' : 'sistema_enterprise';
    const configuredDbName = appEnv === 'test'
      ? (rawEnv.DB_TEST_NAME !== undefined ? rawEnv.DB_TEST_NAME : rawEnv.DB_NAME)
      : rawEnv.DB_NAME;
    const dbName = configuredDbName !== undefined ? String(configuredDbName).trim() : defaultDbName;

    if (appEnv === 'test') {
      const selectedTestProfile = testProfile === 'disposable'
        ? DISPOSABLE_TEST_PROFILE
        : testProfile === 'industrial-disposable' ? INDUSTRIAL_DISPOSABLE_TEST_PROFILE : null;
      const expectedName = selectedTestProfile?.name || 'sistema_enterprise_test';
      if (dbName !== expectedName) {
        throw new EnvironmentGuardError('TEST_DATABASE_NOT_AUTHORIZED', `El perfil '${testProfile}' solo permite la base '${expectedName}'.`, { dbName, testProfile });
      }
      if (selectedTestProfile) {
        const expectedUser = selectedTestProfile.runtimeRole;
        if (rawEnv.DB_TEST_USER !== expectedUser) {
          throw new EnvironmentGuardError('DISPOSABLE_RUNTIME_ROLE_REQUIRED', `El perfil '${testProfile}' requiere el rol runtime '${expectedUser}'.`);
        }
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(String(rawEnv.DB_TEST_INSTANCE_ID || ''))) {
          throw new EnvironmentGuardError('DISPOSABLE_INSTANCE_ID_REQUIRED', 'DB_TEST_INSTANCE_ID debe contener el UUID aprobado para esta instancia QA desechable.');
        }
        if (String(rawEnv.DB_HOST || '127.0.0.1').trim() !== '127.0.0.1' || rawPort !== 5432) {
          throw new EnvironmentGuardError('DISPOSABLE_ENDPOINT_REQUIRED', `El perfil '${testProfile}' requiere 127.0.0.1:5432.`);
        }
      }
    }

    if (!dbName) {
      throw new EnvironmentGuardError(
        'EMPTY_DB_NAME',
        `DB_NAME no puede estar vacío en APP_ENV='${appEnv}'.`,
        { appEnv }
      );
    }

    if (FORBIDDEN_LOCAL_DB_NAMES.has(dbName.toLowerCase())) {
      throw new EnvironmentGuardError(
        'UNAUTHORIZED_DB_NAME',
        `La base de datos '${dbName}' está reservada o prohibida en APP_ENV='${appEnv}'.`,
        { appEnv, dbName }
      );
    }

    // En APP_ENV=test, exigir que la base sea explícitamente una base de pruebas/QA
    // salvo que se trate de una prueba con rollback transaccional explícitamente habilitada.
    if (
      appEnv === 'test' &&
      dbName !== 'sistema_enterprise_test' && dbName !== DISPOSABLE_TEST_PROFILE.name && dbName !== INDUSTRIAL_DISPOSABLE_TEST_PROFILE.name &&
      rawEnv.ALLOW_DEV_DB_IN_TEST !== '1'
    ) {
      throw new EnvironmentGuardError(
        'TEST_REQUIRES_ISOLATED_DB',
        `En APP_ENV='test' no se permite usar la base de desarrollo '${dbName}'. ` +
          `Usa una base aislada de pruebas (ej. 'sistema_enterprise_test').`,
        { appEnv, dbName }
      );
    }

    const userKey = appEnv === 'test' ? 'DB_TEST_USER' : 'DB_USER';
    const passwordKey = appEnv === 'test' ? 'DB_TEST_PASSWORD' : 'DB_PASSWORD';
    const user = rawEnv[userKey] !== undefined ? String(rawEnv[userKey]).trim() : '';
    if (!user) {
      throw new EnvironmentGuardError(
        'MISSING_DB_USER',
        `La variable ${userKey} es obligatoria en APP_ENV='${appEnv}'; no se permite usar una cuenta predeterminada.`,
        { appEnv, varName: userKey }
      );
    }

    const password = rawEnv[passwordKey] !== undefined ? String(rawEnv[passwordKey]) : '';
    if (!password) {
      throw new EnvironmentGuardError(
        'MISSING_DB_PASSWORD',
        `La variable ${passwordKey} es obligatoria en APP_ENV='${appEnv}'; no se permiten contraseñas vacías.`,
        { appEnv, varName: passwordKey }
      );
    }

    return {
      appEnv,
      nodeEnv,
      isLocalOrTest: true,
      isRemoteEnv: false,
      useDatabaseUrl: false,
      databaseUrl: null,
      host,
      port: rawPort,
      name: dbName,
      user,
      password,
      ssl: false,
    };
  }

  // Perfil remoto ('uat' o 'production')
  if (isRemoteEnv) {
    const dbUrlInfo = parseDatabaseUrlSafe(rawEnv.DATABASE_URL, 'DATABASE_URL');
    if (!dbUrlInfo) {
      throw new EnvironmentGuardError(
        'MISSING_REMOTE_DATABASE_URL',
        `El ambiente APP_ENV='${appEnv}' requiere una variable DATABASE_URL válida.`,
        { appEnv }
      );
    }

    if (isLocalHost(dbUrlInfo.hostname)) {
      throw new EnvironmentGuardError(
        'LOCAL_URL_IN_REMOTE_ENV',
        `DATABASE_URL apunta a un host local ('${dbUrlInfo.hostname}') en APP_ENV='${appEnv}'.`,
        { appEnv, hostname: dbUrlInfo.hostname }
      );
    }

    requireVerifyFull(dbUrlInfo, 'DATABASE_URL');

    return {
      appEnv,
      nodeEnv,
      isLocalOrTest: false,
      isRemoteEnv: true,
      useDatabaseUrl: true,
      databaseUrl: rawEnv.DATABASE_URL.trim(),
      host: dbUrlInfo.hostname,
      port: dbUrlInfo.port,
      name: dbUrlInfo.database,
      user: null,
      password: null,
      ssl: true,
    };
  }

  throw new EnvironmentGuardError('UNHANDLED_APP_ENV', `Perfil no soportado: ${appEnv}`);
}

/**
 * Verifica la identidad efectiva del servidor PostgreSQL conectado antes de permitir escrituras.
 */
async function verifyPostgresConnectionIdentity(sequelize, expectedConfig) {
  const [rows] = await sequelize.query(
    `SELECT current_database() AS db,
            current_user AS usr,
            inet_server_addr()::text AS addr,
            inet_server_port() AS port,
            pg_get_userbyid(d.datdba) AS owner,
            r.rolsuper,
            r.rolcreatedb,
            r.rolcreaterole
       FROM pg_database d
       JOIN pg_roles r ON r.rolname = current_user
      WHERE d.datname = current_database();`
  );
  const identity = rows && rows[0] ? rows[0] : {};

  if (expectedConfig.isLocalOrTest) {
    const addr = (identity.addr || '').replace(/\/\d+$/, '');
    if (addr && !isLocalHost(addr)) {
      throw new EnvironmentGuardError(
        'POST_CONNECT_REMOTE_ADDR_DETECTED',
        `Identidad de servidor PostgreSQL rechazada: inet_server_addr='${addr}' no es local en APP_ENV='${expectedConfig.appEnv}'.`,
        { addr, appEnv: expectedConfig.appEnv }
      );
    }
    if (identity.db !== expectedConfig.name) {
      throw new EnvironmentGuardError(
        'POST_CONNECT_DB_MISMATCH',
        `La base de datos conectada ('${identity.db}') no coincide con la base autorizada ('${expectedConfig.name}').`,
        { connectedDb: identity.db, expectedDb: expectedConfig.name }
      );
    }
    if (identity.usr !== expectedConfig.user) {
      throw new EnvironmentGuardError(
        'POST_CONNECT_USER_MISMATCH',
        `El usuario PostgreSQL conectado ('${identity.usr}') no coincide con el usuario autorizado ('${expectedConfig.user}').`,
        { connectedUser: identity.usr, expectedUser: expectedConfig.user }
      );
    }
  }

  if (expectedConfig.isRemoteEnv) {
    if (identity.db !== expectedConfig.name) {
      throw new EnvironmentGuardError(
        'REMOTE_DATABASE_IDENTITY_MISMATCH',
        `La base conectada ('${identity.db}') no coincide con DATABASE_URL ('${expectedConfig.name}').`,
        { appEnv: expectedConfig.appEnv }
      );
    }
    if (!identity.usr || identity.usr === identity.owner || identity.rolsuper || identity.rolcreatedb || identity.rolcreaterole) {
      throw new EnvironmentGuardError(
        'REMOTE_RUNTIME_ROLE_REJECTED',
        `La cuenta runtime de APP_ENV='${expectedConfig.appEnv}' debe ser distinta del propietario y no tener privilegios administrativos.`,
        { appEnv: expectedConfig.appEnv }
      );
    }
  }

  return identity;
}

async function verifyDisposableProfileTarget(sequelize, rawEnv, profile, profileName) {
  const cfg = validateAndResolveDbConfig(rawEnv);
  if (cfg.appEnv !== 'test' || rawEnv.DB_TEST_PROFILE !== profileName) {
    throw new EnvironmentGuardError('DISPOSABLE_PROFILE_REQUIRED', `Las pruebas con escritura requieren DB_TEST_PROFILE=${profileName}.`);
  }
  const identity = await verifyPostgresConnectionIdentity(sequelize, cfg);
  const serverAddress = (identity.addr || '').replace(/\/\d+$/, '');
  if (serverAddress !== '127.0.0.1' || identity.port !== 5432 || identity.db !== profile.name || identity.usr !== profile.runtimeRole) {
    throw new EnvironmentGuardError('DISPOSABLE_IDENTITY_MISMATCH', `La conexión no coincide con la identidad autorizada para ${profileName}.`);
  }

  const industrialPrivilegeColumns = profileName === 'industrial-disposable'
    ? `, has_database_privilege('traceflow_dev_migrator', d.datname, 'CONNECT') AS dev_migrator_connect,
       has_database_privilege('traceflow_qa_migrator', d.datname, 'CONNECT') AS qa_migrator_connect`
    : '';
  const [rows] = await sequelize.query(`
    SELECT d.datname,
           pg_get_userbyid(d.datdba) AS owner,
           r.rolsuper, r.rolcreatedb, r.rolcreaterole,
           has_database_privilege(current_user, d.datname, 'CONNECT') AS runtime_connect,
           has_database_privilege(current_user, d.datname, 'CREATE') AS runtime_db_create,
           has_database_privilege(current_user, d.datname, 'TEMP') AS runtime_temp,
           has_database_privilege('traceflow_app_local', d.datname, 'CONNECT') AS dev_connect,
           has_database_privilege('traceflow_app_test', d.datname, 'CONNECT') AS qa_connect,
           has_database_privilege(:migratorRole, d.datname, 'CONNECT') AS migrator_connect
           ${industrialPrivilegeColumns}
           ,
           mr.rolname IS NOT NULL AS migrator_exists,
           mr.rolsuper AS migrator_superuser, mr.rolcreatedb AS migrator_createdb, mr.rolcreaterole AS migrator_createrole,
           EXISTS (SELECT 1 FROM pg_auth_members mm WHERE mm.roleid <> mr.oid AND pg_has_role(mr.rolname, mm.roleid, 'MEMBER')) AS migrator_has_memberships,
           EXISTS (SELECT 1 FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE a.grantee = 0 AND a.privilege_type IN ('CONNECT', 'TEMPORARY')) AS public_access,
           EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.grantee = 0 AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')) AS public_table_write,
           EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('S', c.relowner))) a WHERE n.nspname = 'public' AND c.relkind = 'S' AND a.grantee = 0 AND a.privilege_type IN ('USAGE', 'UPDATE')) AS public_sequence_write,
           EXISTS (SELECT 1 FROM pg_default_acl da CROSS JOIN LATERAL aclexplode(da.defaclacl) a WHERE da.defaclrole = mr.oid AND da.defaclobjtype = 'r' AND da.defaclnamespace IN (0, 'public'::regnamespace) AND a.grantee IN (0, r.oid) AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')) AS default_table_write,
           EXISTS (SELECT 1 FROM pg_default_acl da CROSS JOIN LATERAL aclexplode(da.defaclacl) a WHERE da.defaclrole = mr.oid AND da.defaclobjtype = 'S' AND da.defaclnamespace IN (0, 'public'::regnamespace) AND a.grantee = 0 AND a.privilege_type IN ('USAGE', 'UPDATE')) AS default_public_sequence_write,
           EXISTS (SELECT 1 FROM pg_namespace ns CROSS JOIN LATERAL aclexplode(coalesce(ns.nspacl, acldefault('n', ns.nspowner))) a WHERE ns.nspname = 'public' AND a.grantee = 0 AND a.privilege_type = 'CREATE') AS public_schema_create,
           has_schema_privilege(current_user, 'public', 'CREATE') AS runtime_schema_create,
           EXISTS (SELECT 1 FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE a.grantee <> 0 AND a.grantee NOT IN (r.oid, mr.oid) AND a.privilege_type IN ('CONNECT', 'TEMPORARY')) AS other_role_access,
           EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid <> r.oid AND pg_has_role(current_user, m.roleid, 'MEMBER')) AS has_memberships
      FROM pg_database d CROSS JOIN pg_roles r
      LEFT JOIN pg_roles mr ON mr.rolname = :migratorRole
     WHERE d.datname = current_database() AND r.rolname = current_user
   `, { replacements: { migratorRole: profile.migratorRole } });
  const privileges = rows?.[0];
  if (!privileges || privileges.datname !== profile.name || privileges.owner !== profile.migratorRole ||
      privileges.rolsuper || privileges.rolcreatedb || privileges.rolcreaterole || privileges.runtime_db_create ||
      privileges.runtime_temp || privileges.runtime_schema_create || privileges.has_memberships ||
      privileges.public_access ||
       privileges.public_table_write || privileges.default_table_write ||
       (profileName === 'industrial-disposable' && (privileges.public_sequence_write || privileges.default_public_sequence_write ||
         privileges.public_schema_create || privileges.other_role_access)) ||
      !privileges.migrator_exists || privileges.migrator_superuser || privileges.migrator_createdb || privileges.migrator_createrole || privileges.migrator_has_memberships ||
       privileges.dev_connect || privileges.qa_connect ||
       (profileName === 'industrial-disposable' && (privileges.dev_migrator_connect || privileges.qa_migrator_connect)) ||
       !privileges.runtime_connect || !privileges.migrator_connect) {
    throw new EnvironmentGuardError('DISPOSABLE_PRIVILEGES_REJECTED', 'Los privilegios efectivos no cumplen el perfil mínimo de QA desechable.');
  }

  const [markerPrivilegeRows] = await sequelize.query(`
    SELECT has_table_privilege(current_user, 'public.traceflow_test_environment', 'SELECT') AS can_read,
           (has_table_privilege(current_user, 'public.traceflow_test_environment', 'INSERT')
             OR has_table_privilege(current_user, 'public.traceflow_test_environment', 'UPDATE')
             OR has_table_privilege(current_user, 'public.traceflow_test_environment', 'DELETE')
             OR has_table_privilege(current_user, 'public.traceflow_test_environment', 'TRUNCATE')) AS can_write
  `);
  if (!markerPrivilegeRows?.[0]?.can_read || markerPrivilegeRows[0].can_write) {
    throw new EnvironmentGuardError('DISPOSABLE_MARKER_PRIVILEGES_REJECTED', 'El runtime debe tener lectura, pero no escritura, sobre el marcador QA.');
  }

  const [markerRows] = await sequelize.query(`
    SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key = 'profile'
    UNION ALL
    SELECT marker_value FROM public.traceflow_test_environment WHERE marker_key = 'instance_id'
  `);
  const markers = new Map((markerRows || []).map((row) => [row.marker_value === rawEnv.DB_TEST_INSTANCE_ID ? 'instance_id' : 'profile', row.marker_value]));
  if (markerRows?.length !== 2 || markers.size !== 2 || markers.get('profile') !== profile.marker || markers.get('instance_id') !== rawEnv.DB_TEST_INSTANCE_ID) {
    throw new EnvironmentGuardError('DISPOSABLE_MARKER_REJECTED', 'La marca e identidad de la base QA desechable no coinciden.');
  }

  const [masterRows] = await sequelize.query(`
    SELECT table_name
      FROM unnest(ARRAY[:tables]::text[]) AS protected(table_name)
     WHERE table_name IN (:tables)
       AND (to_regclass(format('%I.%I', 'public', table_name)) IS NULL
         OR has_table_privilege(current_user, format('%I.%I', 'public', table_name), 'INSERT')
         OR has_table_privilege(current_user, format('%I.%I', 'public', table_name), 'UPDATE')
         OR has_table_privilege(current_user, format('%I.%I', 'public', table_name), 'DELETE')
         OR has_table_privilege(current_user, format('%I.%I', 'public', table_name), 'TRUNCATE'))
   `, { replacements: { tables: PROTECTED_MASTER_DATA_TABLES } });
  if (masterRows?.length) {
    throw new EnvironmentGuardError('DISPOSABLE_MASTER_DATA_WRITABLE', 'El runtime tiene permisos de escritura sobre tablas maestras protegidas.', { tables: masterRows.map((row) => row.table_name) });
  }

  if (profile.expectedMasterDataTriggers) {
    const [triggerRows] = await sequelize.query(`
      SELECT protected.table_name,
             count(*) FILTER (WHERE p.proname = 'tf_qa_protect_master_data')::int AS guard_triggers,
             count(*) FILTER (WHERE p.proname = 'tf_qa_protect_master_data' AND (t.tgtype & 32) <> 0)::int AS truncate_triggers,
             count(*) FILTER (WHERE p.proname = 'tf_qa_protect_master_data' AND (t.tgtype & 8) <> 0 AND (t.tgtype & 32) = 0)::int AS delete_triggers,
             count(*) FILTER (WHERE p.proname = 'tf_qa_protect_master_data' AND t.tgenabled IN ('O', 'A'))::int AS enabled_guard_triggers
        FROM unnest(ARRAY[:tables]::text[]) AS protected(table_name)
        LEFT JOIN pg_namespace n ON n.nspname = 'public'
        LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = protected.table_name
        LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND NOT t.tgisinternal
        LEFT JOIN pg_proc p ON p.oid = t.tgfoid
       GROUP BY protected.table_name
    `, { replacements: { tables: PROTECTED_MASTER_DATA_TABLES } });
    const validTables = new Set(PROTECTED_MASTER_DATA_TABLES);
    const triggerCount = (triggerRows || []).reduce((sum, row) => sum + Number(row.guard_triggers || 0), 0);
    const triggersValid = triggerRows?.length === PROTECTED_MASTER_DATA_TABLES.length &&
      triggerRows.every((row) => validTables.has(row.table_name) && Number(row.guard_triggers) === 2 &&
        Number(row.truncate_triggers) === 1 && Number(row.delete_triggers) === 1 && Number(row.enabled_guard_triggers) === 2) &&
      triggerCount === profile.expectedMasterDataTriggers;
    if (!triggersValid) {
      throw new EnvironmentGuardError('INDUSTRIAL_MASTER_DATA_GUARDS_REJECTED',
        `El perfil requiere ${profile.expectedMasterDataTriggers} triggers activos de protección Master Data (DELETE/TRUNCATE) en ${PROTECTED_MASTER_DATA_TABLES.length} tablas.`,
        { expected: profile.expectedMasterDataTriggers, actual: triggerCount, tables: triggerRows?.length || 0 });
    }
  }
  return { ...identity, addr: serverAddress, owner: privileges.owner, marker: profile.marker };
}

async function verifyDisposableTestTarget(sequelize, rawEnv = process.env) {
  if (rawEnv.DB_TEST_PROFILE === 'industrial-disposable') {
    return verifyIndustrialDisposableTestTarget(sequelize, rawEnv);
  }
  return verifyDisposableProfileTarget(sequelize, rawEnv, DISPOSABLE_TEST_PROFILE, 'disposable');
}

async function verifyIndustrialDisposableTestTarget(sequelize, rawEnv = process.env) {
  return verifyDisposableProfileTarget(sequelize, rawEnv, INDUSTRIAL_DISPOSABLE_TEST_PROFILE, 'industrial-disposable');
}

/**
 * Guarda reutilizable para cualquier script CLI / migración / seeder / prueba que deba ejecutarse
 * exclusivamente en entorno local.
 */
function assertLocalDatabaseOnly(rawEnv = process.env, options = {}) {
  const cfg = validateAndResolveDbConfig(rawEnv);
  if (!cfg.isLocalOrTest) {
    throw new EnvironmentGuardError(
      'LOCAL_ONLY_OPERATION_BLOCKED',
      `Este comando/script solo está autorizado en ambientes locales (local/test). Perfil detectado: APP_ENV='${cfg.appEnv}'.`,
      { appEnv: cfg.appEnv }
    );
  }
  if (options.requireTestDb && cfg.appEnv !== 'test') {
    throw new EnvironmentGuardError(
      'TEST_DB_REQUIRED_FOR_OPERATION',
      `Esta operación requiere APP_ENV=test y una base TraceFlow QA autorizada. Base actual: '${cfg.name}'.`,
      { dbName: cfg.name }
    );
  }
  if (options.requireTestDb && !(
    (cfg.name === 'sistema_enterprise_test' && (rawEnv.DB_TEST_PROFILE || 'permanent') === 'permanent') ||
    (cfg.name === DISPOSABLE_TEST_PROFILE.name && rawEnv.DB_TEST_PROFILE === 'disposable') ||
    (cfg.name === INDUSTRIAL_DISPOSABLE_TEST_PROFILE.name && rawEnv.DB_TEST_PROFILE === 'industrial-disposable')
  )) {
    throw new EnvironmentGuardError('TEST_DB_NOT_AUTHORIZED', 'La base no coincide con un perfil QA autorizado.', { dbName: cfg.name });
  }
  return cfg;
}

/**
 * Sequelize CLI selects a named config independently from APP_ENV. Keep that
 * selector from bypassing the database profile validated above (for example,
 * `APP_ENV=local npx sequelize-cli db:migrate --env production`).
 */
function assertSequelizeCliProfile(cliEnvironment, resolvedConfig) {
  const selected = String(cliEnvironment || '').trim().toLowerCase();
  const known = new Set(['local', 'development', 'test', 'uat', 'production']);
  if (!known.has(selected)) {
    throw new EnvironmentGuardError('UNKNOWN_SEQUELIZE_CLI_PROFILE', `Perfil de Sequelize CLI no reconocido: '${selected || 'vacío'}'.`);
  }

  const appEnv = resolvedConfig?.appEnv;
  if (['uat', 'production'].includes(selected) && appEnv !== selected) {
    throw new EnvironmentGuardError(
      'SEQUELIZE_CLI_PROFILE_MISMATCH',
      `Sequelize CLI solicitó '${selected}', pero APP_ENV validado es '${appEnv}'. El perfil remoto debe coincidir explícitamente con APP_ENV.`,
      { selected, appEnv }
    );
  }
  if (selected === 'test' && appEnv !== 'test') {
    throw new EnvironmentGuardError(
      'SEQUELIZE_CLI_TEST_PROFILE_REQUIRED',
      `Sequelize CLI solicitó 'test', pero APP_ENV es '${appEnv}'. Define APP_ENV=test para usar únicamente la base QA.`,
      { selected, appEnv }
    );
  }
  if (['local', 'development'].includes(selected) && resolvedConfig?.isRemoteEnv) {
    throw new EnvironmentGuardError(
      'SEQUELIZE_CLI_LOCAL_PROFILE_MISMATCH',
      `Sequelize CLI solicitó '${selected}', pero APP_ENV apunta a infraestructura remota ('${appEnv}').`,
      { selected, appEnv }
    );
  }
  return selected;
}

/**
 * Verifica el destino remoto contra la identidad no secreta configurada en el
 * GitHub Environment (APP_ENV, hostname de proyecto Neon y nombre de base).
 * Durante operaciones de esquema exige también la URL directa del migrador.
 */
function assertExpectedRemoteDatabaseTarget(rawEnv = process.env, options = {}) {
  const resolved = validateAndResolveDbConfig(rawEnv);
  if (!resolved.isRemoteEnv) {
    throw new EnvironmentGuardError(
      'REMOTE_DATABASE_TARGET_REQUIRED',
      'La validación de destino de migración solo acepta APP_ENV=uat o production.'
    );
  }

  const expectedEnv = String(rawEnv.DATABASE_EXPECTED_APP_ENV || '').trim().toLowerCase();
  const expectedHost = String(rawEnv.DATABASE_EXPECTED_HOST || '').trim().toLowerCase();
  const expectedDatabase = String(rawEnv.DATABASE_EXPECTED_NAME || '').trim();
  if (!expectedEnv || !expectedHost || !expectedDatabase) {
    throw new EnvironmentGuardError(
      'DATABASE_EXPECTED_TARGET_REQUIRED',
      'El GitHub Environment debe definir DATABASE_EXPECTED_APP_ENV, DATABASE_EXPECTED_HOST y DATABASE_EXPECTED_NAME.'
    );
  }
  if (expectedEnv !== resolved.appEnv) {
    throw new EnvironmentGuardError(
      'DATABASE_EXPECTED_ENV_MISMATCH',
      `El perfil APP_ENV='${resolved.appEnv}' no coincide con DATABASE_EXPECTED_APP_ENV='${expectedEnv}'.`,
      { appEnv: resolved.appEnv, expectedEnv }
    );
  }

  const normalizeProjectHost = (hostname) => hostname.toLowerCase().replace(/-pooler(?=\.)/, '');
  if (!expectedHost || normalizeProjectHost(expectedHost) !== expectedHost || /[/:@\s]/.test(expectedHost)) {
    throw new EnvironmentGuardError(
      'DATABASE_EXPECTED_HOST_INVALID',
      'DATABASE_EXPECTED_HOST debe ser el hostname canónico del proyecto, sin esquema, puerto ni sufijo -pooler.'
    );
  }

  const requireMigrator = options.requireMigrator === true;
  const connectionNames = ['DATABASE_URL'];
  if (rawEnv.MIGRATOR_DATABASE_URL) connectionNames.push('MIGRATOR_DATABASE_URL');
  if (requireMigrator && !rawEnv.MIGRATOR_DATABASE_URL) {
    throw new EnvironmentGuardError(
      'MIGRATOR_DATABASE_URL_REQUIRED',
      'La operación de esquema requiere MIGRATOR_DATABASE_URL directa.'
    );
  }

  const targets = connectionNames.map((name) => {
    const target = parseDatabaseUrlSafe(rawEnv[name], name);
    if (!target || normalizeProjectHost(target.hostname) !== expectedHost || target.database !== expectedDatabase) {
      throw new EnvironmentGuardError(
        'DATABASE_EXPECTED_TARGET_MISMATCH',
        `${name} no coincide con el proyecto/base declarados en el GitHub Environment.`,
        { variable: name, hostname: target?.hostname || null, database: target?.database || null }
      );
    }
    requireVerifyFull(target, name);
    if (name === 'MIGRATOR_DATABASE_URL' && target.hostname.includes('-pooler.')) {
      throw new EnvironmentGuardError(
        'MIGRATOR_POOLER_NOT_ALLOWED',
        'MIGRATOR_DATABASE_URL debe conectarse al hostname directo, no al pooler.'
      );
    }
    return { name, hostname: target.hostname, database: target.database };
  });

  if (targets.some((target) => target.name === 'MIGRATOR_DATABASE_URL')) {
    const runtimeUsername = new URL(rawEnv.DATABASE_URL).username;
    const migratorUsername = new URL(rawEnv.MIGRATOR_DATABASE_URL).username;
    if (!runtimeUsername || !migratorUsername || runtimeUsername === migratorUsername) {
      throw new EnvironmentGuardError(
        'DATABASE_ROLES_MUST_DIFFER',
        'DATABASE_URL y MIGRATOR_DATABASE_URL deben usar usuarios distintos.'
      );
    }
  }

  return { appEnv: resolved.appEnv, host: expectedHost, database: expectedDatabase };
}

module.exports = {
  EnvironmentGuardError,
  VALID_APP_ENVS,
  ALLOWED_LOCAL_HOSTS,
  parseDatabaseUrlSafe,
  requireVerifyFull,
  isLocalHost,
  isKnownRemoteHost,
  resolveAppEnv,
  validateAndResolveDbConfig,
  verifyPostgresConnectionIdentity,
  verifyDisposableTestTarget,
  verifyIndustrialDisposableTestTarget,
  DISPOSABLE_TEST_PROFILE,
  INDUSTRIAL_DISPOSABLE_TEST_PROFILE,
  PROTECTED_MASTER_DATA_TABLES,
  assertLocalDatabaseOnly,
  assertSequelizeCliProfile,
  assertExpectedRemoteDatabaseTarget,
};
