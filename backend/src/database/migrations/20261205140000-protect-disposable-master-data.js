'use strict';

const PROFILE_MARKER = 'traceflow-qa-disposable-v1';
const FUNCTION_MARKER = 'traceflow:migration:20261205140000-protect-disposable-master-data';
const DATABASE = 'sistema_enterprise_test_disposable';
const MIGRATOR = 'traceflow_test_disposable_migrator';
const RUNTIME = 'traceflow_test_disposable_app';
const MASTER_TABLES = Object.freeze([
  'areas', 'subareas', 'roles', 'permissions', 'role_permissions', 'rankings',
  'material_units', 'material_families', 'material_codes', 'material_types',
  'material_brands', 'material_locations', 'suppliers', 'tags', 'materials',
  'material_tags', 'tipos_baja', 'formulas', 'formula_ingredients', 'pti_products',
  'extruders', 'extrusoras_formulas', 'silos', 'looms', 'production_boms',
  'production_bom_items', 'laminado_specifications', 'laminado_specification_materials',
  'globo_specifications', 'globo_specification_materials',
]);

const triggerFunction = `
CREATE OR REPLACE FUNCTION public.tf_qa_protect_master_data()
RETURNS trigger
LANGUAGE plpgsql
AS $qa$
BEGIN
  IF current_setting('app.allow_master_data_mutation', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION '[QA_MASTER_DATA_GUARD] Prohibido eliminar o truncar registros maestros de la tabla "%" durante pruebas QA.', TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$qa$;
`;

const expectedNames = () => MASTER_TABLES.flatMap((table) => [
  `trg_qa_no_delete_${table}`,
  `trg_qa_no_truncate_${table}`,
]);

async function queryRows(sequelize, sql, replacements, transaction) {
  const [rows] = await sequelize.query(sql, { replacements, transaction });
  return rows;
}

async function assertDisposableTarget(sequelize, rawEnv, transaction) {
  if (rawEnv.APP_ENV !== 'test' || rawEnv.DB_TEST_PROFILE !== 'disposable') {
    return false;
  }

  const [identity] = await queryRows(sequelize, `
    SELECT current_database() AS database,
           current_user AS username,
           host(inet_server_addr()) AS address,
           inet_server_port() AS port,
           pg_get_userbyid(d.datdba) AS database_owner,
           pg_get_userbyid(n.nspowner) AS schema_owner,
           rr.rolsuper AS runtime_superuser,
           rr.rolcreatedb AS runtime_createdb,
           rr.rolcreaterole AS runtime_createrole,
           mr.rolsuper AS migrator_superuser,
           mr.rolcreatedb AS migrator_createdb,
           mr.rolcreaterole AS migrator_createrole,
           has_database_privilege(:runtime, d.datname, 'CONNECT') AS runtime_connect,
           has_schema_privilege(:runtime, 'public', 'USAGE') AS runtime_schema_usage,
           has_schema_privilege(:runtime, 'public', 'CREATE') AS runtime_schema_create,
           EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid <> rr.oid AND pg_has_role(rr.rolname, m.roleid, 'MEMBER')) AS runtime_has_membership,
           EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid <> mr.oid AND pg_has_role(mr.rolname, m.roleid, 'MEMBER')) AS migrator_has_membership,
           EXISTS (SELECT 1 FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) acl WHERE acl.grantee = 0 AND acl.privilege_type IN ('CONNECT', 'TEMPORARY')) AS public_database_access
      FROM pg_database d
      JOIN pg_roles r ON r.rolname = current_user
      JOIN pg_roles mr ON mr.rolname = :migrator
      JOIN pg_roles rr ON rr.rolname = :runtime
      JOIN pg_namespace n ON n.nspname = 'public'
     WHERE d.datname = current_database()
  `, { runtime: RUNTIME, migrator: MIGRATOR }, transaction);

  if (!identity || identity.database !== DATABASE || identity.username !== MIGRATOR ||
      identity.address !== '127.0.0.1' || Number(identity.port) !== 5432 ||
      identity.database_owner !== MIGRATOR || identity.schema_owner !== MIGRATOR ||
      identity.runtime_superuser || identity.runtime_createdb || identity.runtime_createrole ||
      identity.migrator_superuser || identity.migrator_createdb || identity.migrator_createrole ||
      identity.runtime_has_membership || identity.migrator_has_membership ||
      !identity.runtime_connect || !identity.runtime_schema_usage || identity.runtime_schema_create || identity.public_database_access) {
    throw new Error('Protección de Master Data detenida: identidad, propietario o privilegios no corresponden a QA desechable.');
  }

  const [markers] = await queryRows(sequelize, `
    SELECT count(*) FILTER (WHERE marker_key = 'profile' AND marker_value = :profile)::int AS profile_match,
           count(*) FILTER (WHERE marker_key = 'instance_id' AND marker_value = :instanceId)::int AS instance_match
      FROM public.traceflow_test_environment
     WHERE marker_key IN ('profile', 'instance_id')
  `, { profile: PROFILE_MARKER, instanceId: rawEnv.DB_TEST_INSTANCE_ID }, transaction);
  if (!markers || markers.profile_match !== 1 || markers.instance_match !== 1) {
    throw new Error('Protección de Master Data detenida: el marcador UUID o el perfil QA no coinciden.');
  }

  const tables = await queryRows(sequelize, `
    SELECT table_name,
           to_regclass(format('%I.%I', 'public', table_name)) IS NOT NULL AS exists,
           has_table_privilege(:runtime, format('%I.%I', 'public', table_name), 'SELECT') AS can_select,
           has_table_privilege(:runtime, format('%I.%I', 'public', table_name), 'INSERT') AS can_insert,
           has_table_privilege(:runtime, format('%I.%I', 'public', table_name), 'UPDATE') AS can_update,
           has_table_privilege(:runtime, format('%I.%I', 'public', table_name), 'DELETE') AS can_delete,
           has_table_privilege(:runtime, format('%I.%I', 'public', table_name), 'TRUNCATE') AS can_truncate
      FROM unnest(ARRAY[${MASTER_TABLES.map((table) => `'${table}'`).join(', ')}]::text[]) AS protected(table_name)
  `, { runtime: RUNTIME }, transaction);
  if (tables.length !== MASTER_TABLES.length || tables.some((table) =>
    !table.exists || !table.can_select || table.can_insert || table.can_update || table.can_delete || table.can_truncate
  )) {
    throw new Error('Protección de Master Data detenida: las 30 tablas no cumplen el perfil runtime de solo lectura.');
  }

  return true;
}

async function readFunction(sequelize, transaction) {
  const [row] = await queryRows(sequelize, `
    SELECT p.prosrc AS source,
           p.prosecdef AS security_definer,
           pg_get_userbyid(p.proowner) AS owner,
           obj_description(p.oid, 'pg_proc') AS comment
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'tf_qa_protect_master_data'
       AND pg_get_function_identity_arguments(p.oid) = ''
  `, undefined, transaction);
  return row || null;
}

async function readGuardTriggers(sequelize, transaction) {
  return queryRows(sequelize, `
    SELECT t.tgname AS name,
           c.relname AS table_name,
           t.tgenabled AS enabled,
           p.proname AS function_name,
           pg_get_triggerdef(t.oid, true) AS definition
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_proc p ON p.oid = t.tgfoid
     WHERE n.nspname = 'public' AND NOT t.tgisinternal
       AND p.proname = 'tf_qa_protect_master_data'
     ORDER BY c.relname, t.tgname
  `, undefined, transaction);
}

function normalizeFunctionSource(source) {
  return String(source || '').replace(/\s+/g, ' ').trim();
}

function isExpectedFunction(fn) {
  const source = normalizeFunctionSource(fn?.source);
  return Boolean(fn && fn.owner === MIGRATOR && !fn.security_definer &&
    source.includes("current_setting('app.allow_master_data_mutation', true) = 'on'") &&
    source.includes("TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE'") &&
    source.includes("USING ERRCODE = '42501'") &&
    source.includes('[QA_MASTER_DATA_GUARD]'));
}

function isExpectedTrigger(trigger, table) {
  if (!trigger || trigger.table_name !== table || trigger.enabled === 'D' || trigger.function_name !== 'tf_qa_protect_master_data') return false;
  const definition = String(trigger.definition).toLowerCase();
  const callsGuard = /execute function (public\.)?tf_qa_protect_master_data\(\)/.test(definition);
  if (trigger.name === `trg_qa_no_delete_${table}`) {
    return definition.includes('before delete on ') && definition.includes('for each row') && callsGuard;
  }
  if (trigger.name === `trg_qa_no_truncate_${table}`) {
    return definition.includes('before truncate on ') && definition.includes('for each statement') && callsGuard;
  }
  return false;
}

module.exports = {
  async up(queryInterface) {
    const { sequelize } = queryInterface;
    await sequelize.transaction(async (transaction) => {
      if (!await assertDisposableTarget(sequelize, process.env, transaction)) return;

      const existing = await readGuardTriggers(sequelize, transaction);
      const expected = new Set(expectedNames());
      const unexpected = existing.filter((trigger) => !expected.has(trigger.name) ||
        !isExpectedTrigger(trigger, trigger.table_name));
      if (unexpected.length) {
        throw new Error(`Protección de Master Data detenida: triggers existentes incompatibles (${unexpected.map((trigger) => trigger.name).join(', ')}).`);
      }

      const fn = await readFunction(sequelize, transaction);
      if (fn && !isExpectedFunction(fn)) {
        throw new Error('Protección de Master Data detenida: la función existente no coincide con el contrato aprobado.');
      }
      if (!fn) {
        await sequelize.query(triggerFunction, { transaction });
        await sequelize.query(`COMMENT ON FUNCTION public.tf_qa_protect_master_data() IS '${FUNCTION_MARKER}'`, { transaction });
        await sequelize.query('REVOKE ALL ON FUNCTION public.tf_qa_protect_master_data() FROM PUBLIC', { transaction });
        await sequelize.query(`GRANT EXECUTE ON FUNCTION public.tf_qa_protect_master_data() TO ${MIGRATOR}`, { transaction });
      }

      for (const table of MASTER_TABLES) {
        const deleteName = `trg_qa_no_delete_${table}`;
        const truncateName = `trg_qa_no_truncate_${table}`;
        if (!existing.some((trigger) => trigger.name === deleteName)) {
          await sequelize.query(`CREATE TRIGGER ${deleteName} BEFORE DELETE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.tf_qa_protect_master_data()`, { transaction });
        }
        if (!existing.some((trigger) => trigger.name === truncateName)) {
          await sequelize.query(`CREATE TRIGGER ${truncateName} BEFORE TRUNCATE ON public.${table} FOR EACH STATEMENT EXECUTE FUNCTION public.tf_qa_protect_master_data()`, { transaction });
        }
      }

      const finalFunction = await readFunction(sequelize, transaction);
      if (!isExpectedFunction(finalFunction)) throw new Error('La función de protección QA no coincide con el contrato esperado después de instalarla.');
      const finalTriggers = await readGuardTriggers(sequelize, transaction);
      if (finalTriggers.length !== 60 || finalTriggers.some((trigger) => !isExpectedTrigger(trigger, trigger.table_name))) {
        throw new Error(`La protección QA requiere 60 triggers habilitados exactos en 30 tablas; se observaron ${finalTriggers.length}.`);
      }
      const coveredTables = new Set(finalTriggers.map((trigger) => trigger.table_name));
      if (coveredTables.size !== MASTER_TABLES.length || MASTER_TABLES.some((table) => !coveredTables.has(table))) {
        throw new Error('La protección QA no cubre exactamente las 30 tablas maestras autorizadas.');
      }
    });
  },

  async down() {
    if (process.env.APP_ENV === 'test' && process.env.DB_TEST_PROFILE === 'disposable') {
      throw new Error('Rollback automático detenido: no se retirarán guardas de Master Data; restaure el respaldo verificado de QA desechable.');
    }
  },
};

Object.defineProperty(module.exports, '__test', {
  enumerable: false,
  value: { MASTER_TABLES, expectedNames, isExpectedFunction, isExpectedTrigger, normalizeFunctionSource, PROFILE_MARKER, FUNCTION_MARKER },
});
