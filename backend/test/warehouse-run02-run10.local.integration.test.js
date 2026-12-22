'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const enabled = process.env.RUN_WAREHOUSE_RUN02_RUN10_LOCAL === '1';
let testSequelize = null;

test('RUN-02 recepción multilote y RUN-10 ODC insuficiente son transaccionales (fixtures TEST_ONLY)', {
  skip: !enabled,
  timeout: 60000,
}, async () => {
  require('dotenv').config({ quiet: true });

  const models = require('../src/database/models');
  const receiveMaterial = require('../src/modules/reception/useCases/receiveMaterial.useCase');
  const consumptionOrderService = require('../src/modules/warehouse/consumptionOrder.service');
  const notificationService = require('../src/modules/notifications/notification.service');
  const { Op } = require('sequelize');
  const { verifyDisposableTestTarget } = require('../src/config/dbGuard');
  const { sequelize } = models;
  testSequelize = sequelize;
  const runId = randomUUID().replaceAll('-', '');
  const notesPrefix = 'TEST_ONLY_RUN02_RUN10_' + runId;
  const originalTransaction = sequelize.transaction;
  const originalNotifyAdminsIfNonAdmin = notificationService.notifyAdminsIfNonAdmin;
  notificationService.notifyAdminsIfNonAdmin = async () => {};

  const number = (value) => Number(value == null ? 0 : value);

  const readStock = async (materialIds, transaction = undefined) => {
    const inventoryRows = await models.Inventory.findAll({
      where: { material_id: { [Op.in]: materialIds } },
      attributes: ['id', 'material_id', 'amount'],
      order: [['material_id', 'ASC']],
      transaction,
    });
    const lotRows = await models.Lote.findAll({
      where: { material_id: { [Op.in]: materialIds } },
      attributes: ['id', 'material_id', 'folio', 'qr_id', 'initial_amount', 'available_amount', 'is_active', 'is_frozen'],
      order: [['id', 'ASC']],
      transaction,
    });
    const movementRows = await models.InventoryMovement.findAll({
      attributes: ['id', 'inventory_id', 'type', 'quantity_change', 'source_reference', 'consumption_order_id', 'consumption_order_item_id'],
      include: [{
        model: models.Inventory,
        as: 'inventory',
        attributes: ['material_id'],
        where: { material_id: { [Op.in]: materialIds } },
        required: true,
      }],
      order: [['id', 'ASC']],
      transaction,
    });

    return {
      inventory: inventoryRows.map((row) => ({
        id: Number(row.id),
        material_id: Number(row.material_id),
        amount: number(row.amount),
      })),
      lots: lotRows.map((row) => ({
        id: Number(row.id),
        material_id: Number(row.material_id),
        folio: row.folio,
        qr_id: row.qr_id == null ? null : Number(row.qr_id),
        initial_amount: number(row.initial_amount),
        available_amount: number(row.available_amount),
        is_active: row.is_active,
        is_frozen: row.is_frozen,
      })),
      movements: movementRows.map((row) => ({
        id: Number(row.id),
        inventory_id: Number(row.inventory_id),
        material_id: Number(row.inventory.material_id),
        type: row.type,
        quantity_change: number(row.quantity_change),
        source_reference: row.source_reference,
        consumption_order_id: row.consumption_order_id == null ? null : Number(row.consumption_order_id),
        consumption_order_item_id: row.consumption_order_item_id == null ? null : Number(row.consumption_order_item_id),
      })),
    };
  };

  const withRollback = async (work) => {
    const marker = new Error('QA_TEST_ONLY_PARENT_ROLLBACK');
    let transaction;
    let rolledBack = false;

    try {
      await originalTransaction.call(sequelize, async (parentTransaction) => {
        transaction = parentTransaction;
        sequelize.transaction = async (...args) => {
          const callback = args.find((value) => typeof value === 'function');
          return callback ? callback(parentTransaction) : parentTransaction;
        };

        try {
          await work(parentTransaction);
          throw marker;
        } finally {
          sequelize.transaction = originalTransaction;
        }
      });
    } catch (error) {
      if (error !== marker) throw error;
      rolledBack = true;
    } finally {
      sequelize.transaction = originalTransaction;
      if (transaction && !transaction.finished) await transaction.rollback();
    }

    assert.equal(rolledBack, true, 'La transacción padre debe finalizar únicamente mediante rollback.');
  };

  try {
    await sequelize.authenticate();
    await verifyDisposableTestTarget(sequelize);
    sequelize.options.logging = false;

    const [testActor, qrBatch, pzaUnit, kgUnit, locations, activeMaterials, extrusionArea] = await Promise.all([
      models.User.findOne({
        where: { username: 'qa_supervisor_extrusion', is_active: true },
        include: [{ model: models.Role, as: 'role', where: { code: 'SUPERVISOR_EXTRUSION' }, required: true }],
        order: [['id', 'ASC']],
      }),
      models.QrBatch.findOne({ order: [['id', 'ASC']] }),
      models.MaterialUnit.findOne({ where: { code: 'PZA', is_active: true } }),
      models.MaterialUnit.findOne({ where: { code: 'KG', is_active: true } }),
      models.Location.findAll({ where: { is_active: true }, order: [['id', 'ASC']] }),
      models.Material.findAll({
        where: {
          internal_code: { [Op.in]: ['TEST-ONLY-RUN02-001', 'TEST-ONLY-RUN10-002'] },
          is_active: true,
        },
        attributes: ['id', 'name', 'internal_code', 'family_id', 'base_unit_id', 'default_location_id'],
        order: [['id', 'ASC']],
      }),
      models.Area.findOne({ where: { code: 'EXTRUSION', is_active: true }, attributes: ['id'] }),
    ]);

    assert.ok(testActor?.email?.endsWith('@example.invalid') && testActor.username === 'qa_supervisor_extrusion',
      'La prueba de capa de aplicación debe usar únicamente el actor sintético TEST_ONLY.');
    assert.ok(qrBatch, 'Precondición: se requiere un lote QR existente; la prueba no crea catálogos.');
    assert.ok(pzaUnit, 'Precondición: la referencia PZA debe estar aprovisionada por el migrador, no por el runtime.');
    assert.ok(kgUnit, 'Precondición: se requiere la unidad KG protegida.');
    assert.ok(locations.length, 'Precondición: se requiere la ubicación sintética activa aprovisionada por el migrador.');
    assert.equal(activeMaterials.length, 2, 'Precondición: se requieren los dos materiales sintéticos estables aprovisionados por el migrador.');
    assert.ok(extrusionArea, 'Precondición: se requiere el área EXTRUSION activa para la solicitud ODC.');

    const locationIds = new Set(locations.map((row) => Number(row.id)));
    const receptionMaterial = activeMaterials.find((row) => (
      row.internal_code === 'TEST-ONLY-RUN02-001' &&
      Number(row.base_unit_id) === Number(kgUnit.id) &&
      locationIds.has(Number(row.default_location_id))
    ));
    assert.ok(receptionMaterial,
      'Precondición: el material TEST_ONLY de recepción debe tener unidad base KG y su ubicación sintética activa.');
    const receptionLocationId = locationIds.has(Number(receptionMaterial.default_location_id))
      ? Number(receptionMaterial.default_location_id)
      : Number(locations[0].id);
    const firstOdcMaterial = receptionMaterial;
    const secondOdcMaterial = activeMaterials.find((row) => row.internal_code === 'TEST-ONLY-RUN10-002');
    assert.ok(secondOdcMaterial && Number(secondOdcMaterial.base_unit_id) === Number(kgUnit.id),
      'Precondición: el material TEST_ONLY de insuficiencia debe tener unidad base KG.');
    const odcMaterialIds = [Number(firstOdcMaterial.id), Number(secondOdcMaterial.id)];
    const stockBeforeOdc = await readStock(odcMaterialIds);
    const unavailableMaterialLots = stockBeforeOdc.lots.filter((row) => (
      Number(row.material_id) === Number(secondOdcMaterial.id) &&
      row.is_active &&
      number(row.available_amount) > 0
    ));
    assert.equal(unavailableMaterialLots.length, 0,
      'El material de la segunda línea debe iniciar sin lotes activos disponibles.');
    const unavailableMaterialInventory = stockBeforeOdc.inventory.filter((row) => (
      Number(row.material_id) === Number(secondOdcMaterial.id)
    ));
    assert.ok(unavailableMaterialInventory.every((row) => number(row.amount) === 0),
      'El material de la segunda línea debe iniciar sin saldo agregado positivo.');

    const receptionQrCodes = [
      notesPrefix + '_RECEPTION_A',
      notesPrefix + '_RECEPTION_B',
    ];
    const receptionFolios = [
      notesPrefix + '_FOLIO_A',
      notesPrefix + '_FOLIO_B',
    ];
    const odcParentQr = notesPrefix + '_ODC_VALID_LOT_QR';
    const odcLotFolio = notesPrefix + '_ODC_VALID_LOT';
    const odcNotes = notesPrefix + '_ODC';

    const [existingReceptionQrs, existingReceptionLots, existingOdc, existingOdcQr] = await Promise.all([
      models.QrCode.count({ where: { qr_code: { [Op.in]: [...receptionQrCodes, odcParentQr] } } }),
      models.Lote.count({ where: { folio: { [Op.in]: [...receptionFolios, odcLotFolio] } } }),
      models.ConsumptionOrder.count({ where: { notes: odcNotes } }),
      models.QrCode.count({ where: { qr_code: { [Op.like]: '%' + runId + '%' } } }),
    ]);
    assert.equal(existingReceptionQrs, 0, 'El token TEST_ONLY de QR debe ser nuevo.');
    assert.equal(existingReceptionLots, 0, 'Los folios TEST_ONLY deben ser nuevos.');
    assert.equal(existingOdc, 0, 'La etiqueta TEST_ONLY de ODC debe ser nueva.');
    assert.equal(existingOdcQr, 0, 'El prefijo TEST_ONLY de QR ODC debe ser nuevo.');

    const inventoryBeforeReception = await models.Inventory.findOne({
      where: { material_id: receptionMaterial.id },
      attributes: ['id', 'amount'],
    });
    const stockBeforeReception = await readStock([Number(receptionMaterial.id)]);
    const receiptQuantities = [2, 3];
    let receiptLotIds = [];

    await withRollback(async (transaction) => {
      for (const [index, qrCode] of receptionQrCodes.entries()) {
        await models.QrCode.create({
          serial: Number(Date.now()) * 10 + index,
          qr_code: qrCode,
          batch_id: qrBatch.id,
          purpose: 'RECEPTION',
          status: 'GENERATED',
          created_by: testActor.id,
        }, { transaction });
      }

      const beforeInsideTransaction = await readStock([Number(receptionMaterial.id)], transaction);
      for (let index = 0; index < receiptQuantities.length; index += 1) {
        const result = await receiveMaterial.execute({
          qr_code_value: receptionQrCodes[index],
          material_id: Number(receptionMaterial.id),
          location_id: receptionLocationId,
          unit_id: Number(kgUnit.id),
          quantity: receiptQuantities[index],
          presentation_quantity: 1,
          presentation_unit: 'KG',
          folio: receptionFolios[index],
          notes: notesPrefix + '_TEST_ONLY_RECEIPT_' + (index + 1),
        }, Number(testActor.id));

        assert.equal(result.success, true);
        receiptLotIds.push(Number(result.data.lote_id));
      }

      const receiptLots = await models.Lote.findAll({
        where: { folio: { [Op.in]: receptionFolios } },
        order: [['folio', 'ASC']],
        transaction,
      });
      assert.equal(receiptLots.length, 2, 'La corrida debe persistir los dos lotes dentro de la transacción padre.');
      assert.deepEqual(
        receiptLots.map((row) => number(row.initial_amount)).sort((a, b) => a - b),
        [2, 3],
        'Cada lote debe conservar la cantidad recibida.',
      );
      assert.ok(receiptLots.every((row) => Number(row.material_id) === Number(receptionMaterial.id) &&
        row.is_active && number(row.available_amount) === number(row.initial_amount)));

      const inventoryAfterReception = await models.Inventory.findOne({
        where: { material_id: receptionMaterial.id },
        attributes: ['id', 'amount'],
        transaction,
      });
      const expectedInventory = number(inventoryBeforeReception?.amount) + receiptQuantities.reduce((sum, value) => sum + value, 0);
      assert.ok(Math.abs(number(inventoryAfterReception?.amount) - expectedInventory) < 0.0005,
        'El inventario consolidado debe sumar ambas recepciones.');

      const qrAfterReception = await models.QrCode.findAll({
        where: { qr_code: { [Op.in]: receptionQrCodes } },
        order: [['qr_code', 'ASC']],
        transaction,
      });
      assert.equal(qrAfterReception.length, 2);
      assert.ok(qrAfterReception.every((row) => row.status === 'ACTIVE'), 'Los dos QR deben activarse en la recepción.');

      const eventRows = await models.TraceabilityEvent.findAll({
        where: { qr_code_id: { [Op.in]: qrAfterReception.map((row) => Number(row.id)) }, event_type: 'RECEPTION' },
        order: [['qr_code_id', 'ASC']],
        transaction,
      });
      assert.equal(eventRows.length, 2, 'Cada recepción debe crear un evento RECEPTION en la misma transacción.');
      assert.deepEqual(
        eventRows.map((row) => String(row.entity_id)).sort(),
        receiptLotIds.map(String).sort(),
        'Cada evento debe apuntar a su lote recibido.',
      );
      assert.ok(eventRows.every((row) => String(row.notes).startsWith(notesPrefix)));

      const afterInsideTransaction = await readStock([Number(receptionMaterial.id)], transaction);
      assert.equal(afterInsideTransaction.movements.length, beforeInsideTransaction.movements.length + 2,
        'Cada recepción debe crear un movimiento de entrada junto con lote, saldo y evento QR.',
      );
      assert.deepEqual(
        afterInsideTransaction.movements.filter((movement) => !receptionFolios.includes(movement.source_reference)),
        beforeInsideTransaction.movements,
        'La recepción no debe alterar movimientos ajenos a esta corrida.',
      );
      const receiptMovements = afterInsideTransaction.movements
        .filter((movement) => receptionFolios.includes(movement.source_reference))
        .map(({ source_reference, type, quantity_change, material_id }) => ({ source_reference, type, quantity_change, material_id }))
        .sort((left, right) => left.source_reference.localeCompare(right.source_reference));
      assert.deepEqual(receiptMovements, receptionFolios.map((folio, index) => ({
        source_reference: folio,
        type: 'IN',
        quantity_change: receiptQuantities[index],
        material_id: Number(receptionMaterial.id),
      })).sort((left, right) => left.source_reference.localeCompare(right.source_reference)));
    });

    const stockAfterReceptionRollback = await readStock([Number(receptionMaterial.id)]);
    assert.deepEqual(stockAfterReceptionRollback, stockBeforeReception, 'El rollback debe restituir saldo, lotes y movimientos previos.');
    assert.equal(await models.Lote.count({ where: { folio: { [Op.in]: receptionFolios } } }), 0);
    assert.equal(await models.QrCode.count({ where: { qr_code: { [Op.in]: receptionQrCodes } } }), 0);
    assert.equal(await models.TraceabilityEvent.count({
      where: { notes: { [Op.in]: [notesPrefix + '_TEST_ONLY_RECEIPT_1', notesPrefix + '_TEST_ONLY_RECEIPT_2'] } },
    }), 0);

    let odcOrderId = null;
    await withRollback(async (transaction) => {
      const parentQr = await models.QrCode.create({
        serial: Number(Date.now()) * 10 + 7,
        qr_code: odcParentQr,
        batch_id: qrBatch.id,
        purpose: 'RECEPTION',
        status: 'ACTIVE',
        created_by: testActor.id,
      }, { transaction });
      const validLot = await models.Lote.create({
        material_id: Number(firstOdcMaterial.id),
        user_id: Number(testActor.id),
        qr_id: Number(parentQr.id),
        location_id: receptionLocationId,
        folio: odcLotFolio,
        initial_amount: 1,
        available_amount: 1,
        presentation_quantity: 1,
        presentation_unit: 'KG',
        notes: notesPrefix + '_TEST_ONLY_VALID_FIRST_LINE',
        is_active: true,
        is_frozen: false,
      }, { transaction });
      const inventoryForValidLot = await models.Inventory.findOne({
        where: { material_id: Number(firstOdcMaterial.id) },
        transaction,
      });
      if (inventoryForValidLot) {
        inventoryForValidLot.amount = Number(inventoryForValidLot.amount || 0) + 1;
        await inventoryForValidLot.save({ transaction });
      } else {
        await models.Inventory.create({ material_id: Number(firstOdcMaterial.id), amount: 1 }, { transaction });
      }

      const beforeOdc = await readStock(odcMaterialIds, transaction);
      const inventoryBefore = beforeOdc.inventory;
      const movementsBefore = beforeOdc.movements;
      const count = await models.ConsumptionOrder.count({ transaction });
      const now = new Date();
      const expectedOrderNumber = 'ORD-' + now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(count + 1).padStart(3, '0');
      assert.equal(
        await models.ConsumptionOrder.count({ where: { order_number: expectedOrderNumber }, transaction }),
        0,
        'Precondición: el siguiente folio ODC calculado por la implementación actual debe estar libre.',
      );
      let insufficientError;
      try {
        await consumptionOrderService.createOrder({
          requested_by: Number(testActor.id),
          requesting_area_id: Number(extrusionArea.id),
          items: [
            { material_id: Number(firstOdcMaterial.id), quantity: 1 },
            { material_id: Number(secondOdcMaterial.id), quantity: 1 },
          ],
          notes: odcNotes,
        }, transaction);
      } catch (error) {
        insufficientError = error;
      }

      assert.ok(insufficientError, 'La segunda línea sin lotes disponibles debe fallar.');
      assert.match(insufficientError.message, /Existencia insuficiente en lotes de almacén/i);

      const partialOrder = await models.ConsumptionOrder.findOne({ where: { notes: odcNotes }, transaction });
      assert.ok(partialOrder, 'La llamada debe haber creado la ODC antes de detectar la insuficiencia.');
      odcOrderId = Number(partialOrder.id);
      const partialItems = await models.ConsumptionOrderItem.findAll({
        where: { order_id: odcOrderId },
        order: [['id', 'ASC']],
        transaction,
      });
      const firstLineItems = partialItems.filter((row) => Number(row.material_id) === Number(firstOdcMaterial.id));
      const firstLineAllocated = firstLineItems.reduce((sum, row) => sum + number(row.requested_quantity), 0);
      assert.ok(firstLineAllocated >= 1,
        'La primera línea debe cubrir la cantidad solicitada; se permiten presentaciones completas mayores.');
      const eligibleFirstLineLotIds = new Set(beforeOdc.lots
        .filter((row) => Number(row.material_id) === Number(firstOdcMaterial.id) &&
          row.is_active && number(row.available_amount) > 0)
        .map((row) => Number(row.id)));
      assert.ok(firstLineItems.length > 0 && firstLineItems.every((row) => eligibleFirstLineLotIds.has(Number(row.lote_id))),
        'La asignación parcial debe usar únicamente lotes TEST_ONLY activos y disponibles.');

      const partialOdcQr = await models.QrCode.findAll({
        where: { qr_code: { [Op.like]: '%' + runId + '%' } },
        transaction,
      });
      assert.ok(partialOdcQr.some((row) => row.qr_code === odcParentQr),
        'El fixture de lote debe existir dentro de la transacción antes de probar el rollback.');

      const afterOdcFailure = await readStock(odcMaterialIds, transaction);
      assert.deepEqual(afterOdcFailure.inventory, inventoryBefore, 'La planificación ODC no debe modificar saldos agregados.');
      assert.deepEqual(afterOdcFailure.lots, beforeOdc.lots, 'La planificación ODC no debe consumir ni alterar los lotes.');
      assert.deepEqual(afterOdcFailure.movements, movementsBefore, 'Una ODC fallida no debe registrar movimientos.');
    });

    const stockAfterOdcRollback = await readStock(odcMaterialIds);
    assert.deepEqual(stockAfterOdcRollback, stockBeforeOdc, 'El rollback debe remover fixtures y preservar saldos y movimientos previos.');
    assert.equal(await models.ConsumptionOrder.count({ where: { notes: odcNotes } }), 0,
      'No debe quedar la ODC parcialmente creada.');
    assert.equal(await models.ConsumptionOrderItem.count({ where: { order_id: odcOrderId } }), 0,
      'No deben quedar asignaciones de la primera línea.');
    assert.equal(await models.Lote.count({ where: { folio: odcLotFolio } }), 0);
    assert.equal(await models.QrCode.count({ where: { qr_code: { [Op.like]: '%' + runId + '%' } } }), 0,
      'No deben quedar QR padre ni QR hijo de la orden revertida.');
  } finally {
    sequelize.transaction = originalTransaction;
    notificationService.notifyAdminsIfNonAdmin = originalNotifyAdminsIfNonAdmin;
  }
});

test('recepciones concurrentes conservan un único saldo agregado por material (QA desechable)', {
  skip: !enabled,
  timeout: 60000,
}, async () => {
  require('dotenv').config({ quiet: true });

  const models = require('../src/database/models');
  const inventoryDomainService = require('../src/modules/warehouse/inventoryDomain.service');
  const { verifyDisposableTestTarget } = require('../src/config/dbGuard');
  const { sequelize } = models;
  testSequelize = sequelize;
  const originalLoteCreate = models.Lote.create;
  const quantity = 6.125;
  let materialId = null;
  let initialAmount = 0;
  let hadInventoryRow = false;
  let initialUpdatedAt = null;
  let mayRestore = false;

  try {
    await sequelize.authenticate();
    await verifyDisposableTestTarget(sequelize, process.env);

    const material = await models.Material.findOne({
      where: { internal_code: 'TEST-ONLY-RUN02-001', is_active: true },
      attributes: ['id'],
    });
    assert.ok(material, 'Precondición: el material usado debe ser sintético y TEST_ONLY.');
    materialId = Number(material.id);

    const beforeRows = await models.Inventory.findAll({
      where: { material_id: materialId },
      attributes: ['id', 'amount', 'updated_at'],
    });
    assert.ok(beforeRows.length <= 1, 'Precondición: el material sintético no debe tener saldos agregados duplicados.');
    hadInventoryRow = beforeRows.length === 1;
    initialAmount = beforeRows.length ? Number(beforeRows[0].amount) : 0;
    initialUpdatedAt = beforeRows[0]?.updated_at ?? null;
    mayRestore = true;

    models.Lote.create = async () => ({ id: -1 });
    const receive = () => sequelize.transaction((transaction) => inventoryDomainService.receiveLote({
      material_id: materialId,
      user_id: -1,
      quantity,
      folio: 'TEST_ONLY_CONCURRENT_AGGREGATE',
    }, transaction));
    const outcomes = await Promise.allSettled([receive(), receive()]);
    const failures = outcomes.filter((outcome) => outcome.status === 'rejected');
    assert.equal(failures.length, 0, failures.map(({ reason }) => reason.message).join('; '));

    const afterRows = await models.Inventory.findAll({
      where: { material_id: materialId },
      attributes: ['id', 'amount'],
    });
    assert.equal(afterRows.length, 1, 'Las dos recepciones deben quedar en un solo saldo consolidado.');
    assert.equal(Number(afterRows[0].amount), initialAmount + quantity * 2,
      'Las dos actualizaciones concurrentes deben conservar ambas cantidades.');
  } finally {
    models.Lote.create = originalLoteCreate;
    if (mayRestore) {
      await sequelize.transaction(async (transaction) => {
        if (hadInventoryRow) {
          await sequelize.query(
            'UPDATE public.inventories SET amount = :amount, updated_at = :updatedAt WHERE material_id = :materialId',
            { replacements: { amount: initialAmount, updatedAt: initialUpdatedAt, materialId }, transaction },
          );
        } else {
          await models.Inventory.destroy({ where: { material_id: materialId }, transaction });
        }
      });
    }
  }
});

test.after(async () => {
  if (testSequelize) await testSequelize.close();
});
