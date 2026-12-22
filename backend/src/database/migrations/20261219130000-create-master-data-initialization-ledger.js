'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(`
        CREATE TABLE IF NOT EXISTS public.master_data_initialization_batches (
          source_sha256 CHAR(64) PRIMARY KEY,
          target_database TEXT NOT NULL,
          target_instance_id UUID NOT NULL,
          source_profile TEXT NOT NULL CHECK (source_profile IN ('local', 'uat')),
          table_row_counts JSONB NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETE')),
          started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          completed_at TIMESTAMPTZ
        );
        CREATE TABLE IF NOT EXISTS public.master_data_initialization_mappings (
          source_sha256 CHAR(64) NOT NULL REFERENCES public.master_data_initialization_batches(source_sha256) ON DELETE CASCADE,
          source_table TEXT NOT NULL,
          source_key TEXT NOT NULL,
          target_id BIGINT NOT NULL,
          PRIMARY KEY (source_sha256, source_table, source_key),
          UNIQUE (source_sha256, source_table, target_id)
        );
      `, { transaction });

      const [columns] = await queryInterface.sequelize.query(`
        SELECT table_name, column_name, data_type, character_maximum_length
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name IN ('master_data_initialization_batches', 'master_data_initialization_mappings')
      `, { transaction });
      const actual = new Map((columns || []).map((row) => [`${row.table_name}.${row.column_name}`, row]));
      const expected = [
        ['master_data_initialization_batches.source_sha256', 'character', 64],
        ['master_data_initialization_batches.target_database', 'text', null],
        ['master_data_initialization_batches.target_instance_id', 'uuid', null],
        ['master_data_initialization_batches.source_profile', 'text', null],
        ['master_data_initialization_batches.table_row_counts', 'jsonb', null],
        ['master_data_initialization_batches.status', 'text', null],
        ['master_data_initialization_batches.started_at', 'timestamp with time zone', null],
        ['master_data_initialization_batches.completed_at', 'timestamp with time zone', null],
        ['master_data_initialization_mappings.source_sha256', 'character', 64],
        ['master_data_initialization_mappings.source_table', 'text', null],
        ['master_data_initialization_mappings.source_key', 'text', null],
        ['master_data_initialization_mappings.target_id', 'bigint', null],
      ];
      const incompatible = expected.filter(([key, dataType, length]) => {
        const column = actual.get(key);
        return !column || column.data_type !== dataType || (length != null && Number(column.character_maximum_length) !== length);
      });
      if (incompatible.length) throw new Error(`Initialization ledger schema mismatch: ${incompatible.map(([key]) => key).join(', ')}`);
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const [rows] = await queryInterface.sequelize.query(`
        SELECT EXISTS (SELECT 1 FROM public.master_data_initialization_batches) AS has_batches
      `, { transaction });
      if (rows?.[0]?.has_batches) throw new Error('Safe rollback refused: initialization ledger evidence exists.');
      await queryInterface.sequelize.query('DROP TABLE IF EXISTS public.master_data_initialization_mappings;', { transaction });
      await queryInterface.sequelize.query('DROP TABLE IF EXISTS public.master_data_initialization_batches;', { transaction });
    });
  },
};
