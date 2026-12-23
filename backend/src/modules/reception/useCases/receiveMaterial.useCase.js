const { sequelize, QrCode, Material, MaterialUnit, Location, Supplier, InventoryMovement, QrAreaAssignment, TraceableItem, TraceabilityMovement } = require('../../../database/models');
const qrDomainService = require('../../qrcodes/qrDomain.service');
const inventoryDomainService = require('../../warehouse/inventoryDomain.service');
const traceabilityDomainService = require('../../traceability/traceabilityDomain.service');
const { TRACEABLE_ITEM_STATUS, TRACEABLE_ITEM_TYPE, TRACEABILITY_MOVEMENT_TYPE, QR_AREA_ASSIGNMENT_STATUS } = require('../../traceability/traceability.constants');
const { assertMaterialReceivable, assertReceptionUnitMatchesMaterial } = require('../rules/receiveMaterial.rules');

class ReceiveMaterialUseCase {
  /**
   * Ejecuta la recepción de material (Lógica de Negocio Pura)
   * @param {Object} payload DTO validado
   * @param {Number} userId ID del usuario que ejecuta
   */
  async execute(payload, userId) {
    const {
      qr_code_value,
      material_id,
      location_id,
      unit_id,
      quantity,
      presentation_quantity,
      presentation_unit,
      folio,
      supplier_id = null,
      new_supplier_name = null,
      notes = null,
      unit_cost = null,
      total_cost = null
    } = payload;

    if (!folio) {
      throw new Error("El folio de la factura es obligatorio para la recepción.");
    }
    if (Math.abs(quantity / presentation_quantity - Math.round(quantity / presentation_quantity)) > 0.0005) {
      throw Object.assign(new Error(`La cantidad recibida debe corresponder a empaques completos de ${presentation_quantity} ${presentation_unit}.`), { statusCode: 400 });
    }

    return await sequelize.transaction(async (t) => {
      // 0. Resolver o Crear Proveedor al vuelo
      const createdCatalogs = [];
      let finalSupplierId = null;

      const rawSupplier = String(supplier_id || '').trim();
      const isNewSupplier = rawSupplier.startsWith('NEW:') || Boolean(new_supplier_name);
      const supplierName = isNewSupplier
        ? (new_supplier_name || rawSupplier.replace('NEW:', '')).trim().toUpperCase()
        : null;

      if (isNewSupplier && supplierName) {
        let supplier = await Supplier.findOne({
          where: { name: supplierName },
          paranoid: false,
          transaction: t
        });

        if (supplier) {
          if (supplier.deleted_at) {
            await supplier.restore({ transaction: t });
            await supplier.update({ is_active: true }, { transaction: t });
          }
        } else {
          // Generar código único PROV-XXX-XX
          const sanitize = (str) => (str || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
          const rz = sanitize(supplierName).substring(0, 3).padEnd(3, 'X');
          const baseCode = `PROV-${rz}-XX`;
          let finalCode = baseCode;
          let counter = 1;
          while (await Supplier.findOne({ where: { code: finalCode }, paranoid: false, transaction: t })) {
            counter++;
            finalCode = `${baseCode}-${counter}`;
          }

          supplier = await Supplier.create({
            code: finalCode,
            name: supplierName,
            is_active: true,
            created_by: userId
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
      } else if (supplier_id) {
        if (/^\d+$/.test(String(supplier_id))) {
          finalSupplierId = parseInt(String(supplier_id), 10);
        } else {
          const supplier = await Supplier.findOne({
            where: { uuid: supplier_id },
            transaction: t
          });
          if (supplier) finalSupplierId = supplier.id;
        }
      }

      // 1. Bloqueo pesimista del QR para evitar concurrencia (SELECT ... FOR UPDATE)
      const qrCode = await QrCode.findOne({
        where: { qr_code: qr_code_value },
        lock: t.LOCK.UPDATE, // <-- Política de Bloqueo
        transaction: t
      });

      if (!qrCode) {
        throw new Error(`El QR ${qr_code_value} no existe en el sistema.`);
      }

      const existingTraceableItem = await TraceableItem.findOne({
        where: { qr_code_id: qrCode.id },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (existingTraceableItem) {
        throw Object.assign(new Error(`El QR ${qr_code_value} ya está vinculado a una unidad trazable.`), { statusCode: 409, code: 'QR_ALREADY_LINKED_TO_TRACEABLE_ITEM' });
      }

      // Validar propósito (Puede ser general o específico de Recepción)
      if (qrCode.purpose !== 'RECEPTION' && qrCode.purpose !== 'general') {
        throw new Error(`El QR ${qr_code_value} tiene propósito ${qrCode.purpose} y no puede ser usado para recepción.`);
      }

      // Validar que el QR esté disponible (QrDomainService)
      await qrDomainService.validateQrStatus(qr_code_value, ['GENERATED', 'UNASSIGNED', 'ASSIGNED', 'GENERADO', 'DISPONIBLE'], t);

      // Validar catálogos
      const material = await Material.findByPk(material_id, { transaction: t });
      if (!material) throw new Error(`El material con ID ${material_id} no existe.`);
      assertMaterialReceivable(material);
      assertReceptionUnitMatchesMaterial(material, unit_id);

      // Use the material's default location if one wasn't passed, or fall back to the first available Location
      let finalLocationId = location_id || material.default_location_id;
      let location = null;
      if (finalLocationId) {
        location = await Location.findByPk(finalLocationId, { transaction: t });
      } else {
        location = await Location.findOne({ transaction: t });
        finalLocationId = location ? location.id : null;
      }
      
      if (!location) throw new Error(`No se pudo determinar una ubicación válida para la recepción.`);

      const [unit, activeAssignment] = await Promise.all([
        MaterialUnit.findByPk(unit_id, { transaction: t }),
        QrAreaAssignment.findOne({
          where: { qr_code_id: qrCode.id, status: QR_AREA_ASSIGNMENT_STATUS.ACTIVA },
          order: [['assigned_at', 'DESC']],
          transaction: t,
          lock: t.LOCK.UPDATE,
        }),
      ]);
      const traceabilityAreaId = activeAssignment?.area_id || location.area_id || null;
      if (!traceabilityAreaId || (activeAssignment?.area_id && location.area_id && Number(activeAssignment.area_id) !== Number(location.area_id))) {
        throw Object.assign(new Error('El área de custodia del QR debe coincidir con el área de la ubicación de recepción.'), { statusCode: 409, code: 'RECEPTION_QR_AREA_MISMATCH' });
      }
      if (!unit) throw Object.assign(new Error(`La unidad ${unit_id} no existe para registrar la genealogía del lote.`), { statusCode: 400, code: 'RECEPTION_UNIT_NOT_FOUND' });

      // Registrar Lote (Domain Service)
      const { lote, inventory } = await inventoryDomainService.receiveLote({
        material_id,
        user_id: userId,
        qr_id: qrCode.id,
        location_id: finalLocationId,
        supplier_id: finalSupplierId,
        quantity,
        presentation_quantity,
        presentation_unit,
        folio,
        notes,
        unit_cost,
        total_cost
      }, t);

      const traceableItem = await TraceableItem.create({
        qr_code_id: qrCode.id,
        item_type: TRACEABLE_ITEM_TYPE.RAW_MATERIAL_LOT,
        material_id: material.id,
        product_name: material.name,
        origin_area_id: traceabilityAreaId,
        current_area_id: traceabilityAreaId,
        quantity_initial: Number(quantity),
        quantity_current: Number(quantity),
        unit: unit.code || unit.name,
        status: TRACEABLE_ITEM_STATUS.DISPONIBLE,
        reference_folio: folio,
        supplier_reference: finalSupplierId == null ? null : String(finalSupplierId),
        location: location.code || location.name || null,
        metadata: { registered_from: 'WAREHOUSE_RECEIPT', lote_id: lote.id, inventory_id: inventory.id },
        notes,
        created_by: userId,
        updated_by: userId,
      }, { transaction: t });

      await TraceabilityMovement.create({
        traceable_item_id: traceableItem.id,
        qr_code_id: qrCode.id,
        movement_type: TRACEABILITY_MOVEMENT_TYPE.RECEPCION_MP,
        from_area_id: null,
        to_area_id: traceabilityAreaId,
        quantity: Number(quantity),
        unit: unit.code || unit.name,
        balance_after: Number(quantity),
        reference_folio: folio,
        notes: notes || `Recepción de lote ${folio}.`,
        metadata: { lote_id: lote.id, inventory_id: inventory.id, location_id: finalLocationId },
        performed_by: userId,
      }, { transaction: t });

      await InventoryMovement.create({
        inventory_id: inventory.id,
        type: 'IN',
        quantity_change: Number(quantity),
        from_location_id: null,
        to_location_id: null,
        performed_by: userId,
        notes,
        unit_cost,
        total_cost,
        area_id: location.area_id || null,
        source_reference: String(folio).slice(0, 120),
      }, { transaction: t, returning: false });

      // 3. Activar el QR (QrDomainService)
      await qrDomainService.activateQr(qrCode, t);

      // 4. Registrar Evento de Trazabilidad (TraceabilityDomainService)
      await traceabilityDomainService.createEvent({
        qr_id: qrCode.id,
        event_type: 'RECEPTION',
        entity_type: 'LOTE',
        entity_id: lote.id.toString(), // Entity ID of Lote
        performed_by: userId,
        notes
      }, t);

      const { notifyAdminsIfNonAdmin } = require('../../notifications/notification.service');
      await notifyAdminsIfNonAdmin(
        { id: userId },
        'Recepción de Material (QR)',
        `Se recibió material mediante escaneo QR (Folio: ${folio}). Cantidad: ${quantity}. QR: ${qrCode.qr_code}. Notas: ${notes || 'Ninguna'}.`,
        t
      );

      return {
        success: true,
        message: 'Material recibido correctamente en Lote',
        data: {
          lote_id: lote.id,
          traceable_item_id: traceableItem.id,
          inventory_uuid: inventory.uuid,
          qr_code: qrCode.qr_code,
          material: material.description || material.name,
          supplier_id: finalSupplierId,
          created_catalogs: createdCatalogs
        }
      };
    });
  }
}

module.exports = new ReceiveMaterialUseCase();
