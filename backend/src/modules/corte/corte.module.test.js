'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const models = require('../../database/models');
const corteService = require('./corte.service');
const corteCatalogService = require('./services/corteCatalog.service');
const corteBundleService = require('./services/corteBundle.service');

test('Corte directPickupFromTelares rechaza rollo apartado para Venta (409)', async () => {
  const tx = { LOCK: { UPDATE: 'UPDATE' } };
  const origTx = models.sequelize.transaction;
  const origFindRoll = models.ViajeroRoll.findOne;

  models.sequelize.transaction = async (fn) => fn(tx);
  models.ViajeroRoll.findOne = async () => ({
    id: 50,
    roll_code: 'TEL-01-VTA',
    qr_code: 'QR-VTA-01',
    current_stage: 'TELARES',
    status: 'APARTADO_VENTA',
    next_allowed_stage: 'VENTA',
    route: ['TELARES', 'VENTA'],
    is_active: true,
  });

  try {
    await assert.rejects(
      corteService.directPickupFromTelares({ qrCode: 'QR-VTA-01', pickedBy: 7 }),
      (err) => err.statusCode === 409 && /Venta/i.test(err.message),
    );
  } finally {
    models.sequelize.transaction = origTx;
    models.ViajeroRoll.findOne = origFindRoll;
  }
});

test('Corte directPickupFromTelares transfiere custodia atómica de Telares directo a Corte', async () => {
  const tx = { LOCK: { UPDATE: 'UPDATE' } };
  const orig = {
    tx: models.sequelize.transaction,
    rollFindOne: models.ViajeroRoll.findOne,
    orderItemFindOne: models.CorteLaminadoOrderItem.findOne,
    areaFindOne: models.Area.findOne,
    qrFindByPk: models.QrCode.findByPk,
    traceFindOne: models.TraceableItem.findOne,
    movCreate: models.TraceabilityMovement.create,
    logCreate: models.ViajeroRoutingLog.create,
  };

  let rollUpdated = null;
  let traceUpdated = null;
  let movCreated = null;
  let logCreated = null;

  models.sequelize.transaction = async (fn) => fn(tx);
  models.ViajeroRoll.findOne = async () => ({
    id: 51,
    roll_code: 'TEL-02-001',
    qr_code: 'QR-TEL-001',
    virgin_qr_code_id: 901,
    current_stage: 'TELARES',
    next_allowed_stage: 'CORTE',
    status: 'DISPONIBLE',
    route: ['TELARES', 'CORTE'],
    meters: 120,
    weight_kg: 48,
    is_active: true,
    update: async (vals) => { rollUpdated = vals; },
  });
  models.CorteLaminadoOrderItem.findOne = async () => null;
  models.Area.findOne = async () => ({ id: 6, code: 'CORTE' });
  models.QrCode.findByPk = async () => ({ id: 901, qr_code: 'QR-TEL-001', update: async () => {} });
  models.TraceableItem.findOne = async () => ({
    id: 301,
    current_area_id: 3,
    quantity_current: 48,
    update: async (vals) => { traceUpdated = vals; },
  });
  models.TraceabilityMovement.create = async (vals) => { movCreated = vals; };
  models.ViajeroRoutingLog.create = async (vals) => { logCreated = vals; };

  try {
    const res = await corteService.directPickupFromTelares({ qrCode: 'QR-TEL-001', pickedBy: 12 });
    assert.equal(res.success, true);
    assert.equal(rollUpdated.current_stage, 'CORTE');
    assert.equal(traceUpdated.current_area_id, 6);
    assert.equal(movCreated.movement_type, 'TRANSFERENCIA_AREA');
    assert.equal(logCreated.action, 'RECOGIDA_DIRECTA_CORTE');
  } finally {
    models.sequelize.transaction = orig.tx;
    models.ViajeroRoll.findOne = orig.rollFindOne;
    models.CorteLaminadoOrderItem.findOne = orig.orderItemFindOne;
    models.Area.findOne = orig.areaFindOne;
    models.QrCode.findByPk = orig.qrFindByPk;
    models.TraceableItem.findOne = orig.traceFindOne;
    models.TraceabilityMovement.create = orig.movCreate;
    models.ViajeroRoutingLog.create = orig.logCreate;
  }
});

test('CorteCatalogService valida categoría de pieza y rechaza piezas duplicadas en BOM BigBag', async () => {
  await assert.rejects(
    corteCatalogService.saveCutPart({ code: 'P-1', name: 'Pieza 1', part_category: 'INVALIDA' }, 1),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    corteCatalogService.saveBigBagModel({
      code: 'BB-1000',
      name: 'BigBag 1000kg',
      parts: [
        { cut_part_spec_id: 10, quantity_per_bag: 1 },
        { cut_part_spec_id: 10, quantity_per_bag: 2 },
      ],
    }, 1),
    (err) => err.statusCode === 400 && /No repitas/i.test(err.message),
  );
});

test('CorteBundleService crea 1 QR por atado de N piezas, calcula remanente y registra merma', async () => {
  const tx = { LOCK: { UPDATE: 'UPDATE' } };
  const orig = {
    tx: models.sequelize.transaction,
    areaFindOne: models.Area.findOne,
    rollFindByPk: models.ViajeroRoll.findByPk,
    qrFindByPk: models.QrCode.findByPk,
    qrFindOne: models.QrCode.findOne,
    traceFindOne: models.TraceableItem.findOne,
    traceCreate: models.TraceableItem.create,
    movCreate: models.TraceabilityMovement.create,
    partFindByPk: models.CutPartSpec.findByPk,
    bundleCreate: models.CorteBundle.create,
    logCreate: models.ViajeroRoutingLog.create,
    scrapCreate: models.AreaProcessScrapLog.create,
  };

  let rollUpdate = null;
  let scrapPayload = null;
  let createdTrace = null;

  models.sequelize.transaction = async (fn) => fn(tx);
  models.Area.findOne = async () => ({ id: 6, code: 'CORTE' });
  models.ViajeroRoll.findByPk = async () => ({
    id: 70,
    roll_code: 'TEL-04-010',
    qr_code: 'QR-ROLL-70',
    virgin_qr_code_id: 700,
    current_stage: 'CORTE',
    status: 'DISPONIBLE',
    is_active: true,
    meters: 100,
    update: async (vals) => { rollUpdate = vals; },
  });
  models.QrCode.findByPk = async () => ({ id: 700, qr_code: 'QR-ROLL-70' });
  models.TraceableItem.findOne = async () => ({ id: 701, current_area_id: 6, update: async () => {} });
  models.CutPartSpec.findByPk = async () => ({ id: 15, code: 'VALV-35X50', name: 'Válvula Estándar', is_active: true });
  models.QrCode.findOne = async () => ({ id: 888, qr_code: 'QR-VIRGIN-CORTE-01', status: 'ENTREGADO', current_area_id: 6, update: async () => {} });
  models.CorteBundle.create = async (vals) => ({
    ...vals,
    id: 42,
    update: async () => {},
  });
  models.TraceableItem.create = async (vals) => { createdTrace = vals; return { id: 999, ...vals }; };
  models.TraceabilityMovement.create = async () => {};
  models.ViajeroRoutingLog.create = async () => {};
  models.AreaProcessScrapLog.create = async (vals) => { scrapPayload = vals; };

  try {
    const out = await corteBundleService.createBundle({
      sourceRollId: 70,
      cutPartSpecId: 15,
      bigbagModelId: null,
      virginQrCode: 'QR-VIRGIN-CORTE-01',
      piecesCount: 50,
      metersConsumed: 35,
      scrapWeightKg: 1.4,
      keepRollRemnant: true,
      operatorId: 9,
    });

    assert.equal(out.pieces_count, 50);
    assert.equal(out.is_universal_stock, true);
    assert.equal(out.roll_remnant_meters, 65);
    assert.equal(out.source_roll_status, 'DISPONIBLE');
    assert.equal(rollUpdate.meters, 65);
    assert.equal(rollUpdate.status, 'DISPONIBLE');
    assert.equal(createdTrace.item_type, 'ATADO_CORTE');
    assert.equal(scrapPayload.scrap_weight_kg, 1.4);
  } finally {
    models.sequelize.transaction = orig.tx;
    models.Area.findOne = orig.areaFindOne;
    models.ViajeroRoll.findByPk = orig.rollFindByPk;
    models.QrCode.findByPk = orig.qrFindByPk;
    models.QrCode.findOne = orig.qrFindOne;
    models.TraceableItem.findOne = orig.traceFindOne;
    models.TraceableItem.create = orig.traceCreate;
    models.TraceabilityMovement.create = orig.movCreate;
    models.CutPartSpec.findByPk = orig.partFindByPk;
    models.CorteBundle.create = orig.bundleCreate;
    models.ViajeroRoutingLog.create = orig.logCreate;
    models.AreaProcessScrapLog.create = orig.scrapCreate;
  }
});


test('requireCorteOrProcess autoriza a operadores de Globo, Laminado y Corte y bloquea otros roles', () => {
  const { requireCorteOrProcess } = require('./corte.access');
  for (const role of ['OPERADOR_GLOBO', 'ADMIN_LAMINADO', 'ADMIN_CORTE', 'SUPERADMIN']) {
    let passed = false;
    requireCorteOrProcess({ user: { role: { code: role } } }, { status: () => ({ json: () => {} }) }, () => { passed = true; });
    assert.equal(passed, true, `Rol ${role} debe pasar requireCorteOrProcess`);
  }
  let blockedStatus = null;
  requireCorteOrProcess(
    { user: { role: { code: 'WAREHOUSEMAN' } } },
    { status: (s) => ({ json: () => { blockedStatus = s; } }) },
    () => { assert.fail('WAREHOUSEMAN no debe pasar requireCorteOrProcess'); },
  );
  assert.equal(blockedStatus, 403);
});

test('corteCatalog.saveCutPart valida destination_area_code e insumos opcionales de Almacén', async () => {
  const catalogService = require('./services/corteCatalog.service');
  const origCreate = models.CutPartSpec.create;
  let captured = null;
  try {
    models.CutPartSpec.create = async (payload) => { captured = payload; return { id: 99, ...payload }; };
    await catalogService.saveCutPart({
      code: 'VALV-ESP-01',
      name: 'Válvula Especial con Hilo',
      part_category: 'VALVULA_CARGA',
      destination_area_code: 'impresion',
      optional_materials: [
        { material_id: 12, material_name: 'Hilo Polipropileno', quantity_per_bundle: 0.5, unit: 'kg' },
      ],
    }, 1);
    assert.equal(captured.destination_area_code, 'IMPRESION');
    assert.equal(captured.optional_materials.length, 1);
    assert.equal(captured.optional_materials[0].unit, 'KG');

    await assert.rejects(
      () => catalogService.saveCutPart({
        code: 'VALV-DUP',
        name: 'Duplicado',
        optional_materials: [
          { material_id: 12, quantity_per_bundle: 1, unit: 'KG' },
          { material_id: 12, quantity_per_bundle: 2, unit: 'KG' },
        ],
      }, 1),
      /No repitas el mismo material/,
    );
  } finally {
    models.CutPartSpec.create = origCreate;
  }
});

test('corteService.createCorteOdc valida insumos vacíos y genera ODC real hacia Almacén', async () => {
  const corteService = require('./corte.service');
  const consumptionOrderService = require('../warehouse/consumptionOrder.service');
  const orig = {
    areaFindOne: models.Area.findOne,
    matFindByPk: models.Material.findByPk,
    createOrder: consumptionOrderService.createOrder,
  };
  let createdOrderPayload = null;
  try {
    models.Area.findOne = async () => ({ id: 6, code: 'CORTE' });
    models.Material.findByPk = async (id) => ({ id, is_active: true, name: `Mat ${id}` });
    consumptionOrderService.createOrder = async (payload) => {
      createdOrderPayload = payload;
      return { id: 501, order_number: 'ODC-CORTE-001', status: 'PENDIENTE', requested_by: payload.requested_by, notes: payload.notes };
    };

    await assert.rejects(
      () => corteService.createCorteOdc({ items: [], userId: 7 }),
      /Agrega al menos un material/,
    );

    const res = await corteService.createCorteOdc({
      items: [{ material_id: 5, quantity: 2 }, { material_id: 5, quantity: 1.5 }],
      userId: 7,
      cutPartCode: 'VALV-ESP-01',
    });
    assert.equal(res.success, true);
    assert.equal(res.order.order_number, 'ODC-CORTE-001');
    assert.deepEqual(createdOrderPayload.items, [{ material_id: 5, quantity: 3.5 }]);
    assert.equal(createdOrderPayload.requesting_area_id, 6);
  } finally {
    models.Area.findOne = orig.areaFindOne;
    models.Material.findByPk = orig.matFindByPk;
    consumptionOrderService.createOrder = orig.createOrder;
  }
});
