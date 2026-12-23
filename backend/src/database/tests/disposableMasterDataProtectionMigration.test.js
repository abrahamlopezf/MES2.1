'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const migration = require('../migrations/20261205140000-protect-disposable-master-data');

const expectedSource = `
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
`;

test('targets exactly the 30 catalog tables and creates two triggers per table', () => {
  assert.equal(migration.__test.MASTER_TABLES.length, 30);
  assert.ok(migration.__test.MASTER_TABLES.includes('extrusoras_formulas'));
  assert.equal(migration.__test.expectedNames().length, 60);
});

test('accepts only the non-definer delete/truncate guard contract', () => {
  assert.equal(migration.__test.isExpectedFunction({
    source: expectedSource,
    security_definer: false,
    owner: 'traceflow_test_disposable_migrator',
  }), true);
  assert.equal(migration.__test.isExpectedFunction({
    source: expectedSource,
    security_definer: true,
    owner: 'traceflow_test_disposable_migrator',
  }), false);
});

test('accepts only enabled BEFORE DELETE/TRUNCATE triggers on their matching table', () => {
  assert.equal(migration.__test.isExpectedTrigger({
    name: 'trg_qa_no_delete_areas',
    table_name: 'areas',
    enabled: 'O',
    function_name: 'tf_qa_protect_master_data',
    definition: 'CREATE TRIGGER trg_qa_no_delete_areas BEFORE DELETE ON areas FOR EACH ROW EXECUTE FUNCTION public.tf_qa_protect_master_data()',
  }, 'areas'), true);
  assert.equal(migration.__test.isExpectedTrigger({
    name: 'trg_qa_no_truncate_areas',
    table_name: 'areas',
    enabled: 'D',
    function_name: 'tf_qa_protect_master_data',
    definition: 'CREATE TRIGGER trg_qa_no_truncate_areas BEFORE TRUNCATE ON public.areas FOR EACH STATEMENT EXECUTE FUNCTION tf_qa_protect_master_data()',
  }, 'areas'), false);
});
