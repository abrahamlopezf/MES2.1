'use strict';

const { Op } = require('sequelize');
const { prioritizeLegacyLots, getWholePackageAvailable } = require('../consumptionPackageAllocator');
const { getActiveEquivalentMaterialIdsByName } = require('../../materials/materialEquivalence');
const { sequelize, Inventory, Material, Lote, User, Ranking, MaterialUnit, MaterialConsumption } = require('../../../database/models');
const { throwHttpError, canViewCosts, getUserAreaId, isAdmin } = require('../../../shared/security/accessRules');
const inventoryDomainService = require('../inventoryDomain.service');
const { hideCostsUnlessAuthorized, getAreaInventoryScope, applyMaterialCatalogFilters } = require('./warehouse.helpers');

const manualEntry = async (payload, currentUser) => {
  if (!payload.material_id || !payload.entries || !Array.isArray(payload.entries) || payload.entries.length === 0) {
    throwHttpError('Faltan datos obligatorios para el ingreso manual (material y al menos una entrada).', 400);
  }

  const invoiceCurrencies = payload.entries.map((entry) => String(entry.currency || payload.currency || 'MXN').toUpperCase());
  if (invoiceCurrencies.some((currency) => !['MXN', 'USD'].includes(currency))) {
    throwHttpError('Moneda no soportada. Selecciona MXN o USD en cada factura.', 400);
  }
  for (const entry of payload.entries) {
    if (entry.presentation_quantity == null || entry.presentation_quantity === '') continue;
    const presentationQuantity = Number(entry.presentation_quantity);
    if (!Number.isFinite(presentationQuantity) || presentationQuantity <= 0 || !String(entry.presentation_unit || '').trim()) {
      throwHttpError('La presentación por empaque debe tener una cantidad positiva y su unidad.', 400);
    }
  }
  const exchangeRateService = require('../exchangeRate.service');
  const invoiceDates = payload.entries.map((entry) => String(entry.invoice_date || exchangeRateService.localDate()));
  const uniqueInvoiceDates = [...new Set(invoiceDates)];
  const exchangeRatesByDate = Object.fromEntries(await Promise.all(uniqueInvoiceDates.map(async (date) => [
    date,
    await exchangeRateService.getUsdMxnRate(date),
  ])));
  const rateForEntry = (entry) => exchangeRatesByDate[String(entry.invoice_date || exchangeRateService.localDate())];
  const mxnUnitCostFor = (entry) => {
    const rawCost = Number(entry.unit_cost);
    const currency = String(entry.currency || payload.currency || 'MXN').toUpperCase();
    return Number((currency === 'USD' ? rawCost * rateForEntry(entry).rate : rawCost).toFixed(4));
  };
  const usdUnitCostFor = (entry) => {
    const rawCost = Number(entry.unit_cost);
    const currency = String(entry.currency || payload.currency || 'MXN').toUpperCase();
    return Number((currency === 'USD' ? rawCost : rawCost / rateForEntry(entry).rate).toFixed(6));
  };

  return await sequelize.transaction(async (t) => {
    const { InventoryMovement, Lote, Inventory, QrBatch, QrCode, TraceabilityEvent, Area, Supplier, Material, Silo, SiloReceiptLot } = require('../../../database/models');
    
    // Validar material
    const material = await Material.findByPk(payload.material_id, { transaction: t });
    if (!material) {
      throwHttpError('El material especificado no existe.', 404);
    }

    const matName = (material.name || '').toUpperCase();
    const matCode = (material.code || material.internal_code || '').toUpperCase();
    const materialTags = await material.getTags({ attributes: ['id', 'name'], transaction: t });
    const hasPolypropyleneTag = materialTags.some(({ name }) => {
      const normalizedName = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
      return normalizedName === 'PP' || normalizedName.includes('POLIPROPILENO');
    });
    const configuredSiloTags = await Silo.findAll({
      attributes: ['material_tag_id'],
      where: { is_active: true, material_tag_id: { [Op.not]: null } },
      transaction: t,
    });
    const siloTagIds = new Set(configuredSiloTags.map((silo) => Number(silo.material_tag_id)));
    const matchesSiloTag = materialTags.some((tag) => siloTagIds.has(Number(tag.id)));
    const isPp = matchesSiloTag || hasPolypropyleneTag || matName.includes('POLIPROPILENO') || matName.includes('PP ') || matCode.startsWith('MP-PP') || matCode.includes('PP-');
    const destination = String(payload.inventory_destination || (isPp ? 'SILO' : 'PISO')).trim().toUpperCase();
    if (!['SILO', 'PISO'].includes(destination) || (!isPp && destination === 'SILO')) {
      throwHttpError('Selecciona un destino válido para la recepción del material.', 400);
    }
    const isSiloReceipt = isPp && destination === 'SILO';

    if (isSiloReceipt && payload.entries.some((entry) => entry.presentation_quantity != null && entry.presentation_quantity !== '')) {
      throwHttpError('La presentación por empaque solo aplica a materiales recibidos en piso; el ingreso a silo es a granel.', 400);
    }
    if (!isSiloReceipt) {
      for (const entry of payload.entries) {
        const presentation = Number(entry.presentation_quantity) || 0;
        const quantity = Number(entry.quantity) || 0;
        if (!Number.isFinite(presentation) || presentation <= 0 || !String(entry.presentation_unit || '').trim()) {
          throwHttpError('La presentación por empaque es obligatoria para cada recepción en piso. Captura una cantidad positiva y su unidad.', 400);
        }
        if (presentation > 0) {
          const packageCount = quantity / presentation;
          if (Math.abs(packageCount - Math.round(packageCount)) > 0.0005) {
            throwHttpError(`La cantidad de factura (${quantity}) debe corresponder a empaques completos de ${presentation} ${entry.presentation_unit || 'unidades'}.`, 400);
          }
        }
      }
    }

    // Las recepciones de piso, incluido PP empacado, necesitan localidad y QR/lote.
    if (!isSiloReceipt && !payload.location_id) {
      throwHttpError('La localidad es obligatoria para el ingreso de este material.', 400);
    }

    // 0. Cache for auto-created suppliers during this transaction
    const createdCatalogs = [];
    const supplierCache = new Map();
    const now = new Date();

    let qrBatch = null;
    let createdQrs = [];
    let targetSilo = null;

    if (isSiloReceipt) {
      // PP recibido a granel entra al silo elegido sin crear QR de costal.
      if (payload.silo_id) {
        targetSilo = await Silo.findByPk(payload.silo_id, { transaction: t, lock: t.LOCK.UPDATE });
      }
      const matchingTagIds = materialTags.map((tag) => Number(tag.id)).filter((id) => siloTagIds.has(id));
      if (!targetSilo && matchingTagIds.length) {
        targetSilo = await Silo.findOne({
          where: { material_tag_id: { [Op.in]: matchingTagIds }, is_active: true },
          transaction: t,
          lock: t.LOCK.UPDATE
        });
      }
      if (!targetSilo) {
        throwHttpError(`El material ${material.name} no tiene una etiqueta vinculada a un silo activo. Asigna la etiqueta compatible en el catálogo de materiales.`, 400);
      }
      if (!targetSilo.is_active) {
        throwHttpError('El silo seleccionado está inactivo.', 400);
      }
      if (!targetSilo.material_tag_id || !matchingTagIds.includes(Number(targetSilo.material_tag_id))) {
        throwHttpError(`El material no tiene la etiqueta requerida por el silo ${targetSilo.code}.`, 400);
      }
    } else {
      // 1. Generate QR Batch and Codes ONLY for other materials (non-PP)
      const batchCode = `QRB-MAN-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${now.toISOString().slice(11, 19).replace(/:/g, '')}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
      const areaALM = await Area.findOne({ where: { code: 'ALM' }, transaction: t });
      const assignedAreaId = areaALM ? areaALM.id : null;

      qrBatch = await QrBatch.create({
        batch_code: batchCode,
        quantity: payload.entries.length,
        assigned_area_id: assignedAreaId,
        status: 'ASSIGNED',
        notes: 'Generado desde Ingreso Manual',
        created_by: currentUser.id,
      }, { transaction: t });

      const crypto = require('crypto');
      const seqResult = await sequelize.query(
        `SELECT nextval('qr_code_serial_seq') as serial FROM generate_series(1, :qty);`,
        {
          replacements: { qty: payload.entries.length },
          type: sequelize.QueryTypes.SELECT,
          transaction: t,
        }
      );
      const serials = seqResult.map(r => Number(r.serial));

      const qrRows = [];
      for (let i = 0; i < payload.entries.length; i++) {
        const serial = serials[i];
        qrRows.push({
          uuid: crypto.randomUUID(),
          serial,
          qr_code: `LOT-${String(serial).padStart(9, '0')}`,
          batch_id: qrBatch.id,
          assigned_area_id: assignedAreaId,
          status: 'IN_USE',
          created_by: currentUser.id,
          is_active: true,
          created_at: now,
          updated_at: now,
        });
      }

      createdQrs = await QrCode.bulkCreate(qrRows, { transaction: t, returning: true });

      const eventRows = createdQrs.map(qr => ({
        uuid: crypto.randomUUID(),
        qr_code_id: qr.id,
        event_type: 'ASSIGNED',
        to_status: 'IN_USE',
        to_area_id: assignedAreaId,
        performed_by: currentUser.id,
        notes: 'QR asignado a lote en Ingreso Manual.',
        metadata: { batch_code: batchCode },
        created_at: now,
        updated_at: now,
      }));
      await TraceabilityEvent.bulkCreate(eventRows, { transaction: t });
    }

    let totalQuantity = 0;
    const loteData = [];
    
    for (let i = 0; i < payload.entries.length; i++) {
      const entry = payload.entries[i];
      const generatedFolio = entry.folio ? entry.folio : `S/N-${Date.now()}-${i}`;
      
      if (!entry.quantity || Number(entry.quantity) <= 0) {
        throwHttpError(`La entrada con folio "${generatedFolio}" tiene cantidad menor o igual a 0.`, 400);
      }
      if (entry.unit_cost === undefined || entry.unit_cost === null || Number(entry.unit_cost) < 0) {
        throwHttpError(`La entrada con folio "${generatedFolio}" requiere un costo unitario válido.`, 400);
      }
      
      const q = Number(entry.quantity);
      totalQuantity += q;

      // Resolver o crear proveedor al vuelo
      let finalSupplierId = null;
      const rawSup = String(entry.supplier_id || '').trim();
      const isNewSup = rawSup.startsWith('NEW:') || Boolean(entry.new_supplier_name);
      const supName = isNewSup
        ? (entry.new_supplier_name || rawSup.replace('NEW:', '')).trim().toUpperCase()
        : null;

      if (isNewSup && supName) {
        if (supplierCache.has(supName)) {
          finalSupplierId = supplierCache.get(supName);
        } else {
          let supplier = await Supplier.findOne({
            where: { name: supName },
            paranoid: false,
            transaction: t
          });

          if (supplier) {
            if (supplier.deleted_at) {
              await supplier.restore({ transaction: t });
              await supplier.update({ is_active: true }, { transaction: t });
            }
          } else {
            const sanitize = (str) => (str || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
            const rz = sanitize(supName).substring(0, 3).padEnd(3, 'X');
            const baseCode = `PROV-${rz}-XX`;
            let finalCode = baseCode;
            let counter = 1;
            while (await Supplier.findOne({ where: { code: finalCode }, paranoid: false, transaction: t })) {
              counter++;
              finalCode = `${baseCode}-${counter}`;
            }

            supplier = await Supplier.create({
              code: finalCode,
              name: supName,
              is_active: true,
              created_by: currentUser.id
            }, { transaction: t });

            createdCatalogs.push({
              type: 'supplier',
              catalog: 'Proveedores',
              entity: 'Proveedores',
              name: supplier.name,
              code: supplier.code,
              uuid: supplier.uuid,
              path: '/materials/suppliers'
            });
          }
          finalSupplierId = supplier.id;
          supplierCache.set(supName, supplier.id);
        }
      } else if (entry.supplier_id) {
        if (/^\d+$/.test(String(entry.supplier_id))) {
          finalSupplierId = parseInt(String(entry.supplier_id), 10);
        } else {
          const supplier = await Supplier.findOne({
            where: { uuid: entry.supplier_id },
            transaction: t
          });
          if (supplier) finalSupplierId = supplier.id;
        }
      }

      const invoiceUnitCost = Number(entry.unit_cost);
      const invoiceCurrency = String(entry.currency || payload.currency || 'MXN').toUpperCase();
      const exchange = rateForEntry(entry);
      const mxnUnitCost = mxnUnitCostFor(entry);
      const usdUnitCost = usdUnitCostFor(entry);
      const invoiceDate = String(entry.invoice_date || exchange.requestedDate);
      loteData.push({
        material_id: payload.material_id,
        user_id: currentUser.id,
        qr_id: isSiloReceipt ? null : createdQrs[i]?.id || null,
        location_id: payload.location_id,
        folio: generatedFolio,
        initial_amount: q,
        available_amount: q,
        presentation_quantity: entry.presentation_quantity == null || entry.presentation_quantity === '' ? null : Number(entry.presentation_quantity),
        presentation_unit: entry.presentation_quantity == null || entry.presentation_quantity === '' ? null : String(entry.presentation_unit).trim(),
        notes: payload.notes || (isSiloReceipt ? `Ingreso a Silo (${targetSilo ? targetSilo.code : 'Silo PP'}) sin QR` : 'Ingreso manual'),
        is_active: true,
        supplier_id: finalSupplierId,
        unit_cost: mxnUnitCost,
        total_cost: mxnUnitCost * q,
        invoice_currency: invoiceCurrency,
        invoice_unit_cost: invoiceUnitCost,
        invoice_unit_cost_mxn: mxnUnitCost,
        invoice_unit_cost_usd: usdUnitCost,
        invoice_date: invoiceDate,
        invoice_exchange_rate: exchange.rate,
        invoice_exchange_rate_date: exchange.date,
        invoice_exchange_rate_source: exchange.source
      });
    }

    // 1. Bulk create lotes
    console.time('Lote.bulkCreate');
    const createdLotes = isSiloReceipt ? [] : await Lote.bulkCreate(loteData, { transaction: t, returning: true });
    console.timeEnd('Lote.bulkCreate');

    // 2. Upsert Inventory
    console.time('Inventory.findOne');
    let inventory = isSiloReceipt ? null : await Inventory.findOne({
      where: { material_id: payload.material_id },
      transaction: t
    });
    console.timeEnd('Inventory.findOne');

    console.time('Inventory.save');
    if (!isSiloReceipt && inventory) {
      inventory.amount = Number(inventory.amount) + totalQuantity;
      await inventory.save({ transaction: t });
    } else if (!isSiloReceipt) {
      inventory = await Inventory.create({
        material_id: payload.material_id,
        amount: totalQuantity
      }, { transaction: t });
    }
    console.timeEnd('Inventory.save');

    // 2.1 Si es Polipropileno, depositar directamente en el Silo destino
    if (isSiloReceipt && targetSilo) {
      const stockBefore = Number(targetSilo.current_stock_kg || 0);
      const capacity = Number(targetSilo.capacity_kg || 0);
      if (capacity > 0 && stockBefore + totalQuantity > capacity) {
        throwHttpError(`Capacidad excedida en ${targetSilo.code}: disponible ${Math.max(0, capacity - stockBefore)} kg, recibidos ${totalQuantity} kg.`, 400);
      }
      const existingCost = Number(targetSilo.unit_cost || 0);
      const receivedValue = payload.entries.reduce((sum, entry) => sum + Number(entry.quantity) * mxnUnitCostFor(entry), 0);
      const totalValue = stockBefore * existingCost + receivedValue;
      targetSilo.current_stock_kg = Number((stockBefore + totalQuantity).toFixed(3));
      if (totalValue > 0 && stockBefore + totalQuantity > 0) {
        targetSilo.unit_cost = Number((totalValue / (stockBefore + totalQuantity)).toFixed(6));
      }
      const folios = payload.entries.map((entry) => String(entry.folio || '').trim()).filter(Boolean);
      if (folios.length) targetSilo.current_lot_number = [...new Set(folios)].join(', ').slice(0, 100);
      await targetSilo.save({ transaction: t });
      // PP ingresado a silo no incrementa el inventario general: el saldo
      // operativo vive en silos.current_stock_kg. Conservamos, aun así, cada
      // factura en el kardex de Almacén usando una fila de inventario puente
      // en cero para satisfacer la relación histórica de inventory_movements.
      let siloInventory = await Inventory.findOne({
        where: { material_id: payload.material_id },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!siloInventory) {
        siloInventory = await Inventory.create({
          material_id: payload.material_id,
          amount: 0,
        }, { transaction: t });
      }
      const { AuditLog } = require('../../../database/models');
      const siloReceiptAudit = await AuditLog.create({
        action: 'SILO_MANUAL_RECEIPT',
        entity_type: 'SILO',
        entity_id: String(targetSilo.id),
        module: 'EXTRUSION_SILOS',
        user_id: currentUser.id,
        description: `Ingreso manual sin QR de ${totalQuantity} kg de ${material.name} al silo ${targetSilo.code}.`,
        before_data: { current_stock_kg: stockBefore, unit_cost: existingCost },
        after_data: { current_stock_kg: Number(targetSilo.current_stock_kg), unit_cost: Number(targetSilo.unit_cost) },
        metadata: { material_id: material.id, polypropylene_tagged: hasPolypropyleneTag, entries: payload.entries.map((entry, index) => {
          const exchange = rateForEntry(entry);
          const invoiceCurrency = String(entry.currency || payload.currency || 'MXN').toUpperCase();
          return { folio: entry.folio, supplier_id: loteData[index]?.supplier_id || null, invoice_date: entry.invoice_date || exchange.requestedDate, quantity: Number(entry.quantity), invoice_unit_cost: Number(entry.unit_cost), invoice_unit_cost_mxn: mxnUnitCostFor(entry), invoice_unit_cost_usd: usdUnitCostFor(entry), currency: invoiceCurrency, exchange_rate_mxn_per_usd: exchange.rate, exchange_rate_date: exchange.date, exchange_rate_source: exchange.source, lot_type: entry.lot_type || null };
        }) },
      }, { transaction: t });

      const { buildSiloReceiptMovementRows } = require('../siloReceiptMovement');
      const siloMovements = buildSiloReceiptMovementRows({
        entries: payload.entries,
        inventoryId: siloInventory.id,
        userId: currentUser.id,
        siloId: targetSilo.id,
        siloCode: targetSilo.code,
        auditLogId: siloReceiptAudit.id,
        unitCostFor: mxnUnitCostFor,
      });
      // Persist the relational silo key separately from its human-readable code.
      const persistedSiloMovements = await InventoryMovement.bulkCreate(siloMovements.map((movement) => ({
        ...movement,
        silo_id: targetSilo.id,
      })), { transaction: t, returning: true });
      const receiptMovementByReference = new Map(
        persistedSiloMovements.map((movement) => [String(movement.source_reference), movement]),
      );
      const receiptLots = await SiloReceiptLot.bulkCreate(payload.entries.map((entry, index) => {
        const sourceReference = `${String(entry.folio || 'S-R').slice(0, 105)}#${index + 1}`;
        const movement = receiptMovementByReference.get(sourceReference);
        if (!movement) throwHttpError(`No se pudo vincular la factura ${entry.folio || 'S/R'} con su capa FIFO.`, 409);
        const exchange = rateForEntry(entry);
        const invoiceDate = String(entry.invoice_date || exchange.requestedDate);
        return {
          silo_id: targetSilo.id,
          inventory_id: siloInventory.id,
          material_id: material.id,
          supplier_id: loteData[index]?.supplier_id || null,
          source_inventory_movement_id: movement.id,
          source_audit_log_id: siloReceiptAudit.id,
          source_reference: sourceReference,
          invoice_folio: String(entry.folio || 'S/R').slice(0, 120),
          invoice_date: invoiceDate,
          received_at: now,
          lot_kind: 'INVOICE',
          quantity_received_kg: Number(entry.quantity),
          remaining_quantity_kg: Number(entry.quantity),
          presentation_quantity: entry.presentation_quantity == null || entry.presentation_quantity === '' ? null : Number(entry.presentation_quantity),
          presentation_unit: entry.presentation_quantity == null || entry.presentation_quantity === '' ? null : String(entry.presentation_unit).trim(),
          invoice_currency: String(entry.currency || payload.currency || 'MXN').toUpperCase(),
          invoice_unit_cost: Number(entry.unit_cost),
          unit_cost_mxn: mxnUnitCostFor(entry),
          unit_cost_usd: usdUnitCostFor(entry),
          exchange_rate_mxn_per_usd: exchange.rate,
          exchange_rate_date: exchange.date,
          exchange_rate_source: exchange.source,
          notes: entry.lot_type ? `Tipo de lote: ${entry.lot_type}` : null,
        };
      }), { transaction: t });
      const receiptLotByMovementId = new Map(receiptLots.map((lot) => [Number(lot.source_inventory_movement_id), lot]));
      for (const movement of persistedSiloMovements) {
        const receiptLot = receiptLotByMovementId.get(Number(movement.id));
        if (!receiptLot) throwHttpError(`No se pudo confirmar la capa FIFO del movimiento ${movement.id}.`, 409);
        movement.source_silo_receipt_lot_id = receiptLot.id;
        await movement.save({ transaction: t });
      }
    }

    // 3. Bulk create movements
    console.time('Movement.bulkCreate');
    const movementData = isSiloReceipt ? [] : payload.entries.map((entry) => ({
      inventory_id: inventory.id,
      type: isSiloReceipt ? 'ENTRY' : 'MANUAL_ENTRY',
      quantity_change: Number(entry.quantity),
      unit_cost: mxnUnitCostFor(entry),
      total_cost: mxnUnitCostFor(entry) * Number(entry.quantity),
      performed_by: currentUser.id,
      notes: isSiloReceipt
        ? `Ingreso directo a Silo (${targetSilo ? targetSilo.code : 'Silo PP'}) - Folio: ${entry.folio || 'S/N'}. Consumo directo Mezcladora (Excepción sin QR).`
        : (payload.notes || 'Ingreso manual al sistema (Lote virtual)')
    }));
    
    const createdMovements = movementData.length
      ? await InventoryMovement.bulkCreate(movementData, { transaction: t, returning: true })
      : [];
    console.timeEnd('Movement.bulkCreate');

    // 4. Build results
    const results = [];
    for (let i = 0; i < createdLotes.length; i++) {
      results.push({
        lote: createdLotes[i].toJSON(),
        inventory: inventory.toJSON(),
        movement: createdMovements[i].toJSON()
      });
    }

    const { notifyAdminsIfNonAdmin } = require('../../notifications/notification.service');
    await notifyAdminsIfNonAdmin(
      currentUser,
      isSiloReceipt ? 'Ingreso PP a Silos (Sin QR)' : 'Ingreso Manual Crítico',
      `Se registró un ingreso de ${totalQuantity} kg del material ${material.name}. Destino: ${isSiloReceipt ? (targetSilo ? targetSilo.name : 'Silos PP') : 'Piso de Almacén'}. Folios: ${payload.entries.map(e => e.folio).join(', ')}.`,
      t
    );

    return { 
      results, 
      qrBatchId: isSiloReceipt ? null : qrBatch?.id || null,
      is_silo: isSiloReceipt,
      inventory_destination: isSiloReceipt ? 'SILO' : 'PISO',
      invoice_currency: new Set(invoiceCurrencies).size > 1 ? 'MIXED' : invoiceCurrencies[0],
      exchange_rates_by_invoice_date: exchangeRatesByDate,
      silo_code: targetSilo?.code || null,
      silo_name: targetSilo?.name || null,
      total_quantity: totalQuantity,
      created_catalogs: createdCatalogs 
    };
  });
};

module.exports = {
  manualEntry,
};
