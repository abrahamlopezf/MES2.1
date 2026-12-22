'use strict';

const PROFILE = 'industrial-disposable';
const DATABASE = 'sistema_enterprise_qa_industrial_disposable';
const PROFILE_MARKER = 'traceflow-qa-industrial-disposable-v1';
const RUNTIME = 'traceflow_test_disposable_app';
const MIGRATOR = 'traceflow_test_disposable_migrator';
const MASTER_TABLES = Object.freeze([
  'areas','subareas','roles','permissions','role_permissions','rankings','material_units','material_families',
  'material_codes','material_types','material_brands','material_locations','suppliers','tags','materials',
  'material_tags','tipos_baja','formulas','formula_ingredients','pti_products','extruders','extrusoras_formulas',
  'silos','looms','production_boms','production_bom_items','laminado_specifications',
  'laminado_specification_materials','globo_specifications','globo_specification_materials',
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
const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
function isExpectedFunction(fn) {
  const source = normalize(fn?.source);
  return Boolean(fn && fn.owner === MIGRATOR && !fn.security_definer &&
    source.includes("current_setting('app.allow_master_data_mutation', true) = 'on'") &&
    source.includes("TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE'") &&
    source.includes("USING ERRCODE = '42501'") && source.includes('[QA_MASTER_DATA_GUARD]'));
}
function isExpectedTrigger(trigger, table) {
  if (!trigger || trigger.table_name !== table || trigger.enabled === 'D' || trigger.function_name !== 'tf_qa_protect_master_data') return false;
  const definition = String(trigger.definition || '').toLowerCase();
  const calls = /execute function (public\.)?tf_qa_protect_master_data\(\)/.test(definition);
  if (trigger.name === `trg_qa_no_delete_${table}`) return definition.includes('before delete on ') && definition.includes('for each row') && calls;
  if (trigger.name === `trg_qa_no_truncate_${table}`) return definition.includes('before truncate on ') && definition.includes('for each statement') && calls;
  return false;
}
async function rows(sequelize, sql, replacements, transaction) {
  const [result] = await sequelize.query(sql, { replacements, transaction });
  return result;
}
async function assertIndustrialTarget(sequelize, rawEnv, transaction) {
  if (rawEnv.APP_ENV !== 'test' || rawEnv.DB_TEST_PROFILE !== PROFILE) return false;
  if (rawEnv.DB_TEST_NAME !== DATABASE || rawEnv.DB_TEST_USER !== RUNTIME || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(String(rawEnv.DB_TEST_INSTANCE_ID || ''))) {
    throw new Error('Protección industrial detenida: perfil, base, runtime o UUID inválidos.');
  }
  const [identity] = await rows(sequelize, `
    SELECT current_database() AS database, current_user AS username,
           host(inet_server_addr()) AS address, inet_server_port() AS port,
           pg_get_userbyid(d.datdba) AS database_owner, pg_get_userbyid(n.nspowner) AS schema_owner,
           rr.rolsuper AS runtime_superuser, rr.rolcreatedb AS runtime_createdb, rr.rolcreaterole AS runtime_createrole,
           mr.rolsuper AS migrator_superuser, mr.rolcreatedb AS migrator_createdb, mr.rolcreaterole AS migrator_createrole,
           has_database_privilege(:runtime, d.datname, 'CONNECT') AS runtime_connect,
           has_database_privilege(:runtime, d.datname, 'CREATE') AS runtime_db_create,
           has_database_privilege(:runtime, d.datname, 'TEMP') AS runtime_temp,
           has_database_privilege('traceflow_dev_migrator', d.datname, 'CONNECT') AS dev_migrator_connect,
           has_database_privilege('traceflow_qa_migrator', d.datname, 'CONNECT') AS qa_migrator_connect,
           has_schema_privilege(:runtime, 'public', 'CREATE') AS runtime_schema_create,
           EXISTS (SELECT 1 FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE a.grantee = 0 AND a.privilege_type IN ('CONNECT','TEMPORARY')) AS public_database_access,
           EXISTS (SELECT 1 FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE a.grantee <> 0 AND a.grantee NOT IN (rr.oid,mr.oid) AND a.privilege_type IN ('CONNECT','TEMPORARY')) AS other_database_access,
           EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid <> rr.oid AND pg_has_role(rr.rolname,m.roleid,'MEMBER')) AS runtime_has_memberships,
           EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid <> mr.oid AND pg_has_role(mr.rolname,m.roleid,'MEMBER')) AS migrator_has_memberships
      FROM pg_database d JOIN pg_namespace n ON n.nspname='public'
      JOIN pg_roles rr ON rr.rolname=:runtime JOIN pg_roles mr ON mr.rolname=:migrator
     WHERE d.datname=current_database() AND current_user=:migrator
  `, { runtime: RUNTIME, migrator: MIGRATOR }, transaction);
  if (!identity || identity.database !== DATABASE || identity.username !== MIGRATOR || identity.address !== '127.0.0.1' || Number(identity.port) !== 5432 ||
      identity.database_owner !== MIGRATOR || ![MIGRATOR, 'pg_database_owner'].includes(identity.schema_owner) || identity.runtime_superuser || identity.runtime_createdb || identity.runtime_createrole ||
      identity.migrator_superuser || identity.migrator_createdb || identity.migrator_createrole || !identity.runtime_connect || identity.runtime_db_create || identity.runtime_temp ||
      identity.dev_migrator_connect || identity.qa_migrator_connect || identity.runtime_schema_create || identity.public_database_access || identity.other_database_access ||
      identity.runtime_has_memberships || identity.migrator_has_memberships) {
    throw new Error('Protección industrial detenida: identidad, owner o privilegios efectivos no corresponden al destino aislado.');
  }
  const tableRows = await rows(sequelize, `
    SELECT table_name, to_regclass(format('%I.%I','public',table_name)) IS NOT NULL AS exists,
           pg_get_userbyid(c.relowner) AS owner,
           has_table_privilege(:runtime,format('%I.%I','public',table_name),'INSERT') AS can_insert,
           has_table_privilege(:runtime,format('%I.%I','public',table_name),'UPDATE') AS can_update,
           has_table_privilege(:runtime,format('%I.%I','public',table_name),'DELETE') AS can_delete,
           has_table_privilege(:runtime,format('%I.%I','public',table_name),'TRUNCATE') AS can_truncate
      FROM unnest(ARRAY[:tables]::text[]) AS protected(table_name)
      LEFT JOIN pg_class c ON c.oid=to_regclass(format('%I.%I','public',table_name))
  `, { runtime: RUNTIME, tables: MASTER_TABLES }, transaction);
  if (tableRows.length !== MASTER_TABLES.length || tableRows.some((t) => !t.exists || t.owner !== MIGRATOR || t.can_insert || t.can_update || t.can_delete || t.can_truncate)) {
    throw new Error('Protección industrial detenida: las 30 tablas maestras deben existir, ser del migrador y quedar sin escritura runtime.');
  }
  const [marker] = await rows(sequelize, `SELECT to_regclass('public.traceflow_test_environment') AS relation`, undefined, transaction);
  if (marker.relation) {
    const [cols] = await rows(sequelize, `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='traceflow_test_environment' ORDER BY ordinal_position`, undefined, transaction);
    if (cols.map((c) => c.column_name).join(',') !== 'marker_key,marker_value,created_at') throw new Error('El marcador industrial existente tiene un contrato incompatible.');
  }
  return { instanceId: rawEnv.DB_TEST_INSTANCE_ID };
}
async function readFunction(sequelize, transaction) {
  const [fn] = await rows(sequelize, `SELECT p.prosrc AS source,p.prosecdef AS security_definer,pg_get_userbyid(p.proowner) AS owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='tf_qa_protect_master_data' AND pg_get_function_identity_arguments(p.oid)=''`, undefined, transaction);
  return fn || null;
}
async function readTriggers(sequelize, transaction) {
  return rows(sequelize, `SELECT t.tgname AS name,c.relname AS table_name,t.tgenabled AS enabled,p.proname AS function_name,pg_get_triggerdef(t.oid,true) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid WHERE n.nspname='public' AND NOT t.tgisinternal AND p.proname='tf_qa_protect_master_data' ORDER BY c.relname,t.tgname`, undefined, transaction);
}
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const target = await assertIndustrialTarget(queryInterface.sequelize, process.env, transaction);
      if (!target) return;
      const existing = await readTriggers(queryInterface.sequelize, transaction);
      const expected = new Set(expectedNames());
      if (existing.some((trigger) => !expected.has(trigger.name) || !isExpectedTrigger(trigger, trigger.table_name))) throw new Error('Protección industrial detenida: hay triggers incompatibles preexistentes.');
      const currentFunction = await readFunction(queryInterface.sequelize, transaction);
      if (currentFunction && !isExpectedFunction(currentFunction)) throw new Error('Protección industrial detenida: la función existente no coincide con el contrato.');

      await queryInterface.sequelize.query(`CREATE TABLE IF NOT EXISTS public.traceflow_test_environment (marker_key text PRIMARY KEY, marker_value text NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW())`, { transaction });
      const markerRows = await rows(queryInterface.sequelize, `SELECT marker_key,marker_value FROM public.traceflow_test_environment WHERE marker_key IN ('profile','instance_id') FOR UPDATE`, undefined, transaction);
      const markerMap = new Map(markerRows.map((row) => [row.marker_key,row.marker_value]));
      if ((markerMap.has('profile') && markerMap.get('profile') !== PROFILE_MARKER) || (markerMap.has('instance_id') && markerMap.get('instance_id') !== target.instanceId)) throw new Error('Protección industrial detenida: marcador preexistente no coincide.');
      await queryInterface.sequelize.query(`INSERT INTO public.traceflow_test_environment(marker_key,marker_value) VALUES ('profile',:profile),('instance_id',:instanceId) ON CONFLICT(marker_key) DO NOTHING`, { replacements: { profile: PROFILE_MARKER, instanceId: target.instanceId }, transaction });
      await queryInterface.sequelize.query(`REVOKE ALL ON TABLE public.traceflow_test_environment FROM PUBLIC` , { transaction });
      await queryInterface.sequelize.query(`GRANT SELECT ON TABLE public.traceflow_test_environment TO ${RUNTIME}`, { transaction });
      await queryInterface.sequelize.query(`GRANT USAGE ON SCHEMA public TO ${RUNTIME}`, { transaction });
      for (const table of MASTER_TABLES) await queryInterface.sequelize.query(`GRANT SELECT ON TABLE public.${table} TO ${RUNTIME}`, { transaction });

      if (!currentFunction) {
        await queryInterface.sequelize.query(triggerFunction, { transaction });
        await queryInterface.sequelize.query(`COMMENT ON FUNCTION public.tf_qa_protect_master_data() IS 'traceflow:migration:20261212160000-protect-industrial-test-master-data'`, { transaction });
        await queryInterface.sequelize.query(`REVOKE ALL ON FUNCTION public.tf_qa_protect_master_data() FROM PUBLIC`, { transaction });
        await queryInterface.sequelize.query(`GRANT EXECUTE ON FUNCTION public.tf_qa_protect_master_data() TO ${MIGRATOR}`, { transaction });
      }
      for (const table of MASTER_TABLES) {
        const del = `trg_qa_no_delete_${table}`, trunc = `trg_qa_no_truncate_${table}`;
        if (!existing.some((t) => t.name === del)) await queryInterface.sequelize.query(`CREATE TRIGGER ${del} BEFORE DELETE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.tf_qa_protect_master_data()`, { transaction });
        if (!existing.some((t) => t.name === trunc)) await queryInterface.sequelize.query(`CREATE TRIGGER ${trunc} BEFORE TRUNCATE ON public.${table} FOR EACH STATEMENT EXECUTE FUNCTION public.tf_qa_protect_master_data()`, { transaction });
      }
      const fn = await readFunction(queryInterface.sequelize, transaction);
      if (!isExpectedFunction(fn)) throw new Error('Protección industrial: función final inválida.');
      const triggers = await readTriggers(queryInterface.sequelize, transaction);
      const covered = new Set(triggers.map((t) => t.table_name));
      if (triggers.length !== 60 || triggers.some((t) => !isExpectedTrigger(t,t.table_name)) || covered.size !== MASTER_TABLES.length || MASTER_TABLES.some((t) => !covered.has(t))) throw new Error(`Protección industrial: se requieren 60 triggers activos; se observaron ${triggers.length}.`);
    });
  },
  async down() {
    if (process.env.APP_ENV === 'test' && process.env.DB_TEST_PROFILE === PROFILE) throw new Error('No se retirarán automáticamente las guardas ni el marcador del QA industrial.');
  },
  __test: { PROFILE, DATABASE, PROFILE_MARKER, RUNTIME, MIGRATOR, MASTER_TABLES, expectedNames, isExpectedFunction, isExpectedTrigger, triggerFunction },
};

