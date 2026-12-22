'use strict';

const DATABASE = 'sistema_enterprise_qa_industrial_disposable';
const MIGRATOR = 'traceflow_test_disposable_migrator';
const AREAS = Object.freeze([
  ['QA TEST_ONLY Almacén', 'ALMACEN'],
  ['QA TEST_ONLY Extrusión', 'EXTRUSION'],
  ['QA TEST_ONLY Telares', 'TELARES'],
  ['QA TEST_ONLY Laminado', 'LAMINADO'],
  ['QA TEST_ONLY Liner/Globo', 'GLOBO'],
  ['QA TEST_ONLY Corte', 'CORTE'],
  ['QA TEST_ONLY Finanzas', 'FINANZAS'],
]);

async function assertExactMigratorTarget(sequelize) {
  if (process.env.APP_ENV !== 'test' || process.env.DB_TEST_PROFILE !== 'industrial-disposable') {
    throw new Error('TEST_ONLY area seeding stopped: exact industrial QA migrator identity is required.');
  }
  const [rows] = await sequelize.query(`
    SELECT current_database() AS database, current_user AS role,
           host(inet_server_addr()) AS host, inet_server_port() AS port,
           pg_get_userbyid(d.datdba) AS owner,
           r.rolsuper, r.rolcreatedb, r.rolcreaterole
      FROM pg_database d JOIN pg_roles r ON r.rolname = current_user
     WHERE d.datname = current_database()
  `);
  const row = rows?.[0];
  if (process.env.APP_ENV !== 'test' || process.env.DB_TEST_PROFILE !== 'industrial-disposable' ||
      !row || row.database !== DATABASE || row.role !== MIGRATOR || row.host !== '127.0.0.1' ||
      Number(row.port) !== 5432 || row.owner !== MIGRATOR || row.rolsuper || row.rolcreatedb || row.rolcreaterole) {
    throw new Error('TEST_ONLY area seeding stopped: exact industrial QA migrator identity is required.');
  }
}

module.exports = {
  async up(queryInterface) {
    const { sequelize } = queryInterface;
    await assertExactMigratorTarget(sequelize);
    for (const [name, code] of AREAS) {
      const [existingRows] = await sequelize.query('SELECT name, description, is_active FROM areas WHERE code = :code', { replacements: { code } });
      if (existingRows.length) {
        const existing = existingRows[0];
        if (existing.name !== name || !String(existing.description || '').startsWith('TEST_ONLY:') || existing.is_active !== true) {
          throw new Error('TEST_ONLY area seeding stopped: an existing area identity differs; no update was attempted.');
        }
        continue;
      }
      await sequelize.query(`
        INSERT INTO areas (name, code, description, is_active, created_at, updated_at)
        VALUES (:name, :code, :description, TRUE, NOW(), NOW())
      `, { replacements: { name, code, description: 'TEST_ONLY: synthetic industrial QA reference; not a production specification.' } });
    }
    const [verified] = await sequelize.query("SELECT count(*)::int AS count FROM areas WHERE code IN (:codes) AND description LIKE 'TEST_ONLY:%' AND is_active = TRUE", { replacements: { codes: AREAS.map(([, code]) => code) } });
    if (Number(verified[0]?.count) !== AREAS.length) throw new Error('TEST_ONLY area seeding verification failed.');
  },
  async down() {
    throw new Error('TEST_ONLY industrial areas are preserved; restore the disposable database from its verified snapshot instead of deleting references.');
  },
};

Object.defineProperty(module.exports, '__test', { enumerable: false, value: { DATABASE, MIGRATOR, AREAS, assertExactMigratorTarget } });
