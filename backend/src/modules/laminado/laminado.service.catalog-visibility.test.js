'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Area, CorteLaminadoOrderItem, LaminadoSpecification, QrCode, TraceableItem, ViajeroRoll } = require('../../database/models');
const rollTransformation = require('../wip/rollTransformation');
const laminadoService = require('./laminado.service');

test('operational assessment selects only the visible active Laminado master', async (t) => {
  const originals = {
    areaFindOne: Area.findOne,
    specificationFindAll: LaminadoSpecification.findAll,
    rollFindByPk: ViajeroRoll.findByPk,
    compatibility: rollTransformation.compatibility,
    assessWip: rollTransformation.assessWip,
  };
  t.after(() => {
    Area.findOne = originals.areaFindOne;
    LaminadoSpecification.findAll = originals.specificationFindAll;
    ViajeroRoll.findByPk = originals.rollFindByPk;
    rollTransformation.compatibility = originals.compatibility;
    rollTransformation.assessWip = originals.assessWip;
  });

  const roll = {
    id: 12,
    current_stage: 'LAMINADO',
    next_allowed_stage: 'LAMINADO',
    route: ['TELARES', 'LAMINADO', 'CORTE'],
    meters: 60,
    weight_kg: 6.5,
    bom: { id: 19, code: 'TEST_ONLY_BOM' },
    loom: { id: 27, code: 'TEST_ONLY_LOOM' },
  };
  const hiddenActive = {
    id: 2,
    code: 'TEST_ONLY_HIDDEN_ACTIVE',
    is_active: true,
    is_catalog_master: false,
    materials: [{ material_id: 1 }],
  };
  const visibleMaster = {
    id: 3,
    code: 'TEST_ONLY_VISIBLE_MASTER',
    name: 'Visible test master',
    process_type: 'TEST_ONLY',
    coating_grammage_g_per_m2: 20,
    cost_transformation_index: 1,
    is_active: true,
    is_catalog_master: true,
    loom_roll_requirements: { allowed_bom_ids: [19] },
    materials: [{ material_id: 1 }],
  };

  Area.findOne = async () => ({ id: 12, code: 'LAMINADO' });
  ViajeroRoll.findByPk = async () => roll;
  let specificationQuery;
  LaminadoSpecification.findAll = async (options) => {
    specificationQuery = options;
    return [hiddenActive, visibleMaster].filter((spec) =>
      (!options.where.is_active || spec.is_active === options.where.is_active) &&
      spec.is_catalog_master === options.where.is_catalog_master);
  };
  rollTransformation.compatibility = () => true;
  rollTransformation.assessWip = async () => ({ required_materials: [] });

  const result = await laminadoService.assessRollMaterials({ roll_id: roll.id });

  assert.deepEqual(specificationQuery.where, { is_active: true, is_catalog_master: true });
  assert.equal(result.specification.id, visibleMaster.id);
  assert.deepEqual(result.compatible_specifications.map((spec) => spec.id), [visibleMaster.id]);
});

test('QR scan does not offer an active Laminado specification hidden from the master catalog', async (t) => {
  const originals = {
    areaFindOne: Area.findOne,
    orderItemFindOne: CorteLaminadoOrderItem.findOne,
    qrFindByPk: QrCode.findByPk,
    traceableFindOne: TraceableItem.findOne,
    rollFindOne: ViajeroRoll.findOne,
    specificationFindAll: LaminadoSpecification.findAll,
  };
  t.after(() => {
    Area.findOne = originals.areaFindOne;
    CorteLaminadoOrderItem.findOne = originals.orderItemFindOne;
    QrCode.findByPk = originals.qrFindByPk;
    TraceableItem.findOne = originals.traceableFindOne;
    ViajeroRoll.findOne = originals.rollFindOne;
    LaminadoSpecification.findAll = originals.specificationFindAll;
  });

  const roll = {
    id: 22,
    roll_code: 'TEST_ONLY_ROLL_22',
    qr_code: 'TEST_ONLY_ROLL_QR_22',
    virgin_qr_code_id: 33,
    current_stage: 'TELARES',
    next_allowed_stage: 'LAMINADO',
    route: ['TELARES', 'LAMINADO', 'CORTE'],
    meters: 60,
    weight_kg: 6.5,
    bom: { id: 19, code: 'TEST_ONLY_BOM', product_kind: 'ROLLO_TELA' },
    loom: { id: 27, code: 'TEST_ONLY_LOOM' },
  };
  const hiddenActive = {
    id: 2,
    code: 'TEST_ONLY_HIDDEN_ACTIVE',
    is_active: true,
    is_catalog_master: false,
    materials: [{ material_id: 1 }],
  };
  Area.findOne = async () => ({ id: 12, code: 'LAMINADO' });
  CorteLaminadoOrderItem.findOne = async () => ({ id: 41, order: { id: 51, destination_area_code: 'LAMINADO' } });
  QrCode.findByPk = async () => ({ id: 33 });
  TraceableItem.findOne = async () => ({ current_area_id: 12 });
  ViajeroRoll.findOne = async () => roll;
  let specificationQuery;
  LaminadoSpecification.findAll = async (options) => {
    specificationQuery = options;
    return [hiddenActive].filter((spec) => spec.is_active === options.where.is_active &&
      spec.is_catalog_master === options.where.is_catalog_master);
  };

  const result = await laminadoService.verifyScan({ qr_code: roll.qr_code, operator_id: 9 });

  assert.deepEqual(specificationQuery.where, { is_catalog_master: true, is_active: true });
  assert.equal(result.is_allowed, false);
  assert.equal(result.error_code, 'NO_COMPATIBLE_SPECIFICATION');
});
