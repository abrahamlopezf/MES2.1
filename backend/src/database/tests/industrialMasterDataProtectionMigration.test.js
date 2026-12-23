'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const migration = require('../migrations/20261212160000-protect-industrial-test-master-data');

const { MASTER_TABLES, expectedNames, isExpectedTrigger, isExpectedFunction, PROFILE, DATABASE, PROFILE_MARKER } = migration.__test;

test('restringe el guard al perfil, base y roles runtime/migrador aprobados', () => {
  assert.equal(PROFILE, 'industrial-disposable');
  assert.equal(DATABASE, 'sistema_enterprise_qa_industrial_disposable');
  assert.equal(PROFILE_MARKER, 'traceflow-qa-industrial-disposable-v1');
  assert.equal(MASTER_TABLES.length, 30);
  assert.equal(expectedNames().length, 60);
});

test('valida función protectora sin SECURITY DEFINER y los 60 nombres exactos', () => {
  assert.equal(isExpectedFunction({owner:'traceflow_test_disposable_migrator',security_definer:false,source:"BEGIN IF current_setting('app.allow_master_data_mutation', true) = 'on' THEN END IF; IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN RAISE EXCEPTION '[QA_MASTER_DATA_GUARD]' USING ERRCODE = '42501'; END IF; END;"}), true);
  assert.equal(isExpectedFunction({owner:'traceflow_test_disposable_migrator',security_definer:true,source:"current_setting('app.allow_master_data_mutation', true) = 'on'; TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE'; [QA_MASTER_DATA_GUARD]; USING ERRCODE = '42501'"}), false);
  for (const table of MASTER_TABLES) {
    assert.equal(isExpectedTrigger({name:`trg_qa_no_delete_${table}`,table_name:table,enabled:'O',function_name:'tf_qa_protect_master_data',definition:`CREATE TRIGGER trg_qa_no_delete_${table} BEFORE DELETE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.tf_qa_protect_master_data()`},table),true);
    assert.equal(isExpectedTrigger({name:`trg_qa_no_truncate_${table}`,table_name:table,enabled:'O',function_name:'tf_qa_protect_master_data',definition:`CREATE TRIGGER trg_qa_no_truncate_${table} BEFORE TRUNCATE ON public.${table} FOR EACH STATEMENT EXECUTE FUNCTION public.tf_qa_protect_master_data()`},table),true);
  }
});
