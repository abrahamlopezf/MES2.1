'use strict';

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function required(value, name) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`Protected instance identity requires ${name}.`);
  return normalized;
}

module.exports = {
  async up(queryInterface, options = {}) {
    const sequelize = queryInterface.sequelize;
    const env = options.env || process.env;
    const instanceId = required(env.TRACEFLOW_INSTANCE_ID, 'TRACEFLOW_INSTANCE_ID');
    const projectId = required(env.TRACEFLOW_PROJECT_ID, 'TRACEFLOW_PROJECT_ID');
    const databaseName = required(env.DATABASE_EXPECTED_NAME, 'DATABASE_EXPECTED_NAME');
    const runtimeRole = required(env.TRACEFLOW_RUNTIME_ROLE, 'TRACEFLOW_RUNTIME_ROLE');
    if (!UUID_RE.test(instanceId)) throw new Error('Protected instance identity UUID is invalid.');
    if (!/^[a-z][a-z0-9_]{0,62}$/i.test(runtimeRole)) throw new Error('Runtime role identifier is invalid.');

    await sequelize.transaction(async (transaction) => {
      const [destination] = await sequelize.query(`SELECT current_database() AS database_name`, { transaction });
      if (destination?.[0]?.database_name !== databaseName) throw new Error('Protected identity migration destination mismatch.');

      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS public.traceflow_instance_identity (
          singleton_id SMALLINT PRIMARY KEY CHECK (singleton_id = 1),
          instance_id UUID NOT NULL,
          project_id TEXT NOT NULL,
          database_name TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `, { transaction });

      await sequelize.query(`
        INSERT INTO public.traceflow_instance_identity(singleton_id, instance_id, project_id, database_name)
        VALUES (1, CAST(:instanceId AS UUID), :projectId, :databaseName)
        ON CONFLICT (singleton_id) DO NOTHING
      `, { replacements: { instanceId, projectId, databaseName }, transaction });

      await sequelize.query('REVOKE ALL ON TABLE public.traceflow_instance_identity FROM PUBLIC', { transaction });
      await sequelize.query(`GRANT SELECT ON TABLE public.traceflow_instance_identity TO ${'"'}${runtimeRole.replaceAll('"', '""')}${'"'}`, { transaction });
      const [rows] = await sequelize.query(`
        SELECT singleton_id, instance_id::text AS instance_id, project_id, database_name,
          has_table_privilege(:runtimeRole, 'public.traceflow_instance_identity', 'SELECT') AS can_select,
          (has_table_privilege(:runtimeRole, 'public.traceflow_instance_identity', 'INSERT') OR
           has_table_privilege(:runtimeRole, 'public.traceflow_instance_identity', 'UPDATE') OR
           has_table_privilege(:runtimeRole, 'public.traceflow_instance_identity', 'DELETE') OR
           has_table_privilege(:runtimeRole, 'public.traceflow_instance_identity', 'TRUNCATE')) AS can_write
        FROM public.traceflow_instance_identity
      `, { replacements: { runtimeRole }, transaction });
      const row = rows?.[0];
      if (rows?.length !== 1 || Number(row.singleton_id) !== 1 || row.instance_id !== instanceId || row.project_id !== projectId ||
          row.database_name !== databaseName || row.can_select !== true || row.can_write !== false) {
        throw new Error('Protected instance identity row or runtime ACL mismatch.');
      }
    });
  },

  async down() {
    throw new Error('Protected production instance identity is persistent and cannot be removed by automatic rollback.');
  },
};
