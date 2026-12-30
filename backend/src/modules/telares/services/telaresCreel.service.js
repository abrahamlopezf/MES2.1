'use strict';

const { Op } = require('sequelize');
const { createHash } = require('node:crypto');
const bcrypt = require('bcrypt');
const { getCdmxDateString, getCdmxShift, nowCdmx } = require('../../../utils/timezone');
const { isSupervisor, canViewCosts, getUserAreaCode } = require('../../../shared/security/accessRules');
const normalizeViajeroQr = require('../../../shared/utils/normalizeViajeroQr');
const {
  normalizeStageName,
  normalizeProductionRoute,
  validateOperatorMeterCoverage,
  validateOutputMeasures,
  validateOperatorWeightCoverage,
  estimateBomFabricWeightKg,
  getTelaresPtiCatalogQr,
  assertPtiIncludedInBom,
  assertRouteAllowedByCatalog,
} = require('../productionRules');
const {
  sequelize,
  Loom,
  ProductionBom,
  ProductionBomItem,
  LoomRun,
  TelaresScrapLog,
  ViajeroRoll,
  ViajeroRollOperatorSegment,
  ViajeroRoutingLog,
  LoomBackflushConsumption,
  PtiRack,
  PtiProduct,
  Formula,
  Material,
  User,
  Role,
  Area,
  Subarea,
  WipInventory,
  LoomPtiWip,
  SystemSetting,
  QrCode,
  TraceableItem,
  TraceabilityMovement,
  TraceabilityEvent,
  AuditLog,
  Notification,
  ExtrusionProductionEntry,
  ProcessPreparation,
  ProcessPreparationInput,
  Lote,
  Silo,
  Extruder,
} = require('../../../database/models');
const {
  calculateSpoolNetWeightKg,
  normalizeRackTransfers,
  resolvePtiWeightProfile,
  splitSpoolsByDestination,
} = require('../../extrusion/rules/ptiWeightProfile');

const DIRECT_EXTRUSION_PTI_ROUTES = new Set(['CORTE_BANDA', 'CORTE_CINTA', 'ALMACEN', 'VENTA']);
const isDirectExtrusionPtiRoute = (rack) => {
  const route = String(rack?.destination_route || '').trim().toUpperCase();
  return Boolean(route) && DIRECT_EXTRUSION_PTI_ROUTES.has(route);
};
const getExpectedPtiTelaresRoute = (ptiProduct) => {
  const configured = String(ptiProduct?.telares_subarea_code || '').toUpperCase();
  if (configured === 'TELARES_BANDA' || configured === 'TELARES_ROLLO') return configured;
  if (configured === 'NO_APLICA') return null;
  const legacyMachineNumber = Number(ptiProduct?.extrusion_machine_number);
  if (legacyMachineNumber === 1) return 'TELARES_BANDA';
  if ([2, 4, 5].includes(legacyMachineNumber)) return 'TELARES_ROLLO';
  return null;
};
const assertRackAuthorizedForTelares = (rack, ptiProduct) => {
  const expectedRoute = getExpectedPtiTelaresRoute(ptiProduct);
  if (!expectedRoute) throw Object.assign(new Error(`El PTI ${ptiProduct?.code || ''} no está configurado para abastecer Telares.`), { statusCode: 409, code: 'PTI_NOT_ASSIGNED_TO_TELARES' });
  if (rack?.destination_route && rack.destination_route !== expectedRoute) {
    throw Object.assign(
      new Error(`El rack ${rack.rack_code} está reservado para ${rack.destination_route}; no puede consumirse en ${expectedRoute}.`),
      { statusCode: 409, code: 'PTI_TELARES_ROUTE_MISMATCH' },
    );
  }
};
const isRackAuthorizedForTelares = (rack) => {
  const ptiProduct = rack?.currentPtiProduct;
  if (!ptiProduct || isDirectExtrusionPtiRoute(rack)) return false;
  const expectedRoute = getExpectedPtiTelaresRoute(ptiProduct);
  return Boolean(expectedRoute) && (!rack.destination_route || rack.destination_route === expectedRoute);
};


class TelaresCreelService {
  async loadLoomCreel({ loom_id, rack_id, rack_transfers, spools_to_load, scanned_qr, operator_id, bom_id }) {
    const t = await sequelize.transaction();
    try {
      const configuredTransferMode = await this.getPtiTransferMode(t);
      const loom = await Loom.findByPk(loom_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!loom) throw new Error(`Telar ID ${loom_id} no encontrado.`);

      const transferInputs = rack_transfers == null
        ? [{ rackId: Number(rack_id), scannedQr: String(scanned_qr || '').trim(), spools: spools_to_load == null ? null : Number(spools_to_load) }]
        : normalizeRackTransfers(rack_transfers);
      if (!transferInputs.length) throw Object.assign(new Error('Escanea al menos un rack para transferir material.'), { statusCode: 400, code: 'PTI_RACK_TRANSFERS_REQUIRED' });
      if (transferInputs.some((row) => !Number.isInteger(row.rackId) || row.rackId <= 0 || !row.scannedQr)) {
        throw Object.assign(new Error('Cada rack debe tener un identificador válido y su QR escaneado.'), { statusCode: 400, code: 'PTI_RACK_TRANSFER_INPUT_INVALID' });
      }

      const maxCreel = Number(loom.creel_capacity_spools || 1800);
      const currentSpools = Number(loom.current_spools_count || 0);
      let totalLoomSpools = 0;
      let totalFloorSpools = 0;
      let totalLoomWeightKg = 0;
      let totalSourceWeightKg = 0;
      let remainingCreelCapacity = Math.max(0, maxCreel - currentSpools);
      const sourceResults = [];

      for (const transferInput of transferInputs) {
      const rack = await PtiRack.findByPk(transferInput.rackId, {
        include: [{ model: PtiProduct, as: 'currentPtiProduct' }],
        transaction: t,
        // Lock only the rack row. PostgreSQL cannot FOR UPDATE the nullable
        // side of the optional PTI LEFT JOIN.
        lock: { level: t.LOCK.UPDATE, of: PtiRack },
      });
      if (!rack) throw new Error(`Carrito / Rack Maestro ID ${rack_id} no encontrado.`);
      if (rack.custody_shift_session_id) {
        throw Object.assign(new Error(`El rack ${rack.rack_code} está en custodia del turno de Extrusión y no puede moverse hasta que ese turno se cierre.`), { statusCode: 409, code: 'PTI_RACK_SHIFT_LOCKED' });
      }

      const scannedQr = transferInput.scannedQr;
      if (!scannedQr) {
        throw Object.assign(new Error('Escanea el QR original del rack o carrito antes de transferir bobinas.'), { statusCode: 400, code: 'PTI_CONTAINER_QR_REQUIRED' });
      }
      if (scannedQr !== String(rack.qr_code || '').trim()) {
        throw Object.assign(new Error('El QR escaneado no corresponde al rack o carrito seleccionado.'), { statusCode: 409, code: 'PTI_CONTAINER_QR_MISMATCH' });
      }

      const isCart = String(rack.container_type || 'RACK').trim().toUpperCase() === 'CARRITO';
      const transferMode = isCart ? 'CART_FULL' : 'RACK_PARTIAL';
      if (configuredTransferMode !== transferMode) {
        const expectedModeLabel = isCart ? 'Carrito completo' : 'Rack parcial';
        throw Object.assign(new Error(`El contenedor escaneado es ${isCart ? 'un carrito' : 'un rack'}, pero el modo activo es ${configuredTransferMode === 'CART_FULL' ? 'Carrito completo' : 'Rack parcial'}. Cambia el modo a ${expectedModeLabel} para continuar.`), { statusCode: 409, code: 'PTI_CONTAINER_MODE_MISMATCH' });
      }

      const availableInRack = Number(rack.current_quantity || 0);
      if (availableInRack <= 0) {
        throw new Error(`El carrito / rack ${rack.rack_code} no contiene bobinas disponibles (está vacío).`);
      }

      if (transferMode === 'RACK_PARTIAL' && transferInput.spools == null) {
        const error = new Error('El modo rack parcial requiere indicar cuántas bobinas cambian de custodia.');
        error.statusCode = 400;
        throw error;
      }
      const requestedSpools = transferInput.spools == null ? availableInRack : Number(transferInput.spools);
      if (!Number.isFinite(requestedSpools) || requestedSpools <= 0 || requestedSpools > availableInRack) {
        const error = new Error(`La cantidad solicitada debe ser mayor a cero y no superar las ${availableInRack.toFixed(2)} bobinas disponibles.`);
        error.statusCode = 400;
        throw error;
      }
      if (!Number.isInteger(requestedSpools)) {
        const error = new Error('La transferencia debe expresarse en bobinas completas; no se permiten fracciones de bobina.');
        error.statusCode = 400;
        throw error;
      }
      if (transferMode === 'CART_FULL' && Math.abs(requestedSpools - availableInRack) > 0.0001) {
        const error = new Error(`Modo carrito completo activo: deben transferirse las ${availableInRack.toFixed(2)} bobinas del carrito, sin fraccionarlo.`);
        error.statusCode = 409;
        throw error;
      }
      const spools = transferMode === 'CART_FULL' ? availableInRack : requestedSpools;

      const ptiProduct = rack.currentPtiProduct;
      if (!ptiProduct || !rack.current_pti_product_id) {
        const error = new Error(`El rack ${rack.rack_code} no tiene un PTI exacto identificado (producto, color y características).`);
        error.statusCode = 409;
        throw error;
      }
      if (isDirectExtrusionPtiRoute(rack)) {
        const routeLabel = rack.destination_route || 'sin ruta verificada';
        throw Object.assign(new Error(`El PTI ${ptiProduct.code} salió de Extrusión con ruta directa (${routeLabel}). No se puede ingresar a Telares; debe continuar únicamente al destino registrado en su QR.`), { statusCode: 409, code: 'PTI_DIRECT_ROUTE_BLOCKED' });
      }

      assertRackAuthorizedForTelares(rack, ptiProduct);
      const expectedPtiSubareaId = await this.resolvePtiSubareaId(ptiProduct, t);
      if (rack.destination_route && rack.destination_route !== getExpectedPtiTelaresRoute(ptiProduct)) {
        throw Object.assign(new Error(`El PTI ${ptiProduct.code} está asignado a ${rack.destination_route}, no a la ruta de este telar.`), { statusCode: 409, code: 'PTI_TELARES_ROUTE_MISMATCH' });
      }
      const requiredSubareaId = rack.destination_subarea_id || expectedPtiSubareaId;
      if (Number(requiredSubareaId) !== Number(expectedPtiSubareaId)) {
        throw Object.assign(new Error(`El PTI ${ptiProduct.code} tiene destino fijo a ${getExpectedPtiTelaresRoute(ptiProduct) === 'TELARES_BANDA' ? 'Telares Banda' : 'Telares Rollo'}.`), { statusCode: 409 });
      }
      if (Number(requiredSubareaId || 0) !== Number(loom.subarea_id || 0)) {
        const destination = requiredSubareaId ? 'Telares Banda' : 'Telares general';
        const error = new Error(`El PTI ${ptiProduct.code} está destinado a ${destination} y no puede transferirse al telar ${loom.name}.`);
        error.statusCode = 409;
        throw error;
      }

      const supportedPtiIds = Array.isArray(loom.supported_pti_types) ? loom.supported_pti_types.map(Number) : [];
      if (supportedPtiIds.length && !supportedPtiIds.includes(Number(ptiProduct.id))) {
        const error = new Error(`El telar ${loom.name} no admite el PTI ${ptiProduct.code} (${ptiProduct.color || 'color no definido'}).`);
        error.statusCode = 409;
        throw error;
      }
      const activeRun = await LoomRun.findOne({ where: { loom_id: loom.id, status: 'EN_PROCESO' }, transaction: t });
      const requestedBomId = Number(bom_id) > 0 ? Number(bom_id) : null;
      if (activeRun?.bom_id && requestedBomId && Number(activeRun.bom_id) !== requestedBomId) {
        throw Object.assign(new Error(`El telar ${loom.name} ya está trabajando con otra ficha. Solo puedes transferir PTI de la ficha activa.`), { statusCode: 409, code: 'TELARES_ACTIVE_BOM_MISMATCH' });
      }
      const requiredBomId = activeRun?.bom_id || requestedBomId || loom.current_bom_id || null;
      if (requiredBomId) {
        const requiredBom = await ProductionBom.findByPk(requiredBomId, {
          include: [{ model: ProductionBomItem, as: 'items' }],
          transaction: t,
        });
        if (!requiredBom || !requiredBom.is_active || requiredBom.is_provisional) {
          throw Object.assign(new Error('La ficha seleccionada está inactiva, provisional o ya no existe. Actualiza la pantalla y selecciona una ficha vigente.'), { statusCode: 409, code: 'BOM_NOT_PRODUCTION_READY' });
        }
        if (Number(requiredBom.subarea_id || 0) !== Number(loom.subarea_id || 0)) {
          throw Object.assign(new Error(`La ficha ${requiredBom.name} no corresponde al área del telar ${loom.name}.`), { statusCode: 409, code: 'TELARES_SUBAREA_MISMATCH' });
        }
        const supportedBomIds = Array.isArray(loom.supported_bom_ids) ? loom.supported_bom_ids.map(Number) : [];
        if (!activeRun && supportedBomIds.length && !supportedBomIds.includes(Number(requiredBom.id))) {
          throw Object.assign(new Error(`El telar ${loom.name} no está autorizado para la ficha ${requiredBom.name}.`), { statusCode: 409, code: 'BOM_NOT_SUPPORTED_BY_LOOM' });
        }
        assertPtiIncludedInBom(ptiProduct.id, requiredBom);
      } else {
        const supportedBomIds = Array.isArray(loom.supported_bom_ids) ? loom.supported_bom_ids.map(Number) : [];
        if (supportedBomIds.length && !(await ProductionBomItem.findOne({
          where: { bom_id: { [Op.in]: supportedBomIds }, pti_product_id: ptiProduct.id },
          transaction: t,
        }))) {
          throw Object.assign(new Error(`El PTI ${ptiProduct.code} no está incluido en ninguna ficha autorizada para ${loom.name}.`), { statusCode: 409, code: 'PTI_NOT_IN_SUPPORTED_BOMS' });
        }
      }

      if (!rack.weighed_at || Number(rack.weighed_quantity_spools) !== availableInRack
        || !(Number(rack.weighed_material_net_weight_kg) > 0)) {
        throw Object.assign(new Error(`Pesa el rack ${rack.rack_code} con sus ${availableInRack} carretes actuales antes de consumirlo.`), { statusCode: 409, code: 'PTI_RACK_WEIGHING_REQUIRED' });
      }
      const profile = resolvePtiWeightProfile({
        unitWeightKg: ptiProduct.unit_weight_kg,
        emptySpoolWeightKg: ptiProduct.empty_spool_weight_kg,
        unitWeightIncludesSpoolTare: ptiProduct.unit_weight_includes_spool_tare,
      });
      const measuredNetWeightKg = Number(rack.weighed_material_net_weight_kg);
      let unitWeight;
      let addedWeightKg;
      let weightSource;
      if (profile.configured) {
        unitWeight = profile.netUnitWeightKg;
        addedWeightKg = calculateSpoolNetWeightKg({ spools, profile });
        weightSource = 'ESTIMADO_ESTANDAR';
        if (addedWeightKg > measuredNetWeightKg) {
          throw Object.assign(new Error(`La cantidad solicitada supera el peso neto medido del rack ${rack.rack_code}. Solicita conciliación autorizada antes de transferirlo.`), { statusCode: 409, code: 'PTI_RACK_WEIGHT_RECONCILIATION_REQUIRED' });
        }
        if (spools === availableInRack && Number(measuredNetWeightKg.toFixed(3)) !== Number(addedWeightKg.toFixed(3))) {
          throw Object.assign(new Error(`El peso medido del rack ${rack.rack_code} difiere del peso calculado para sus carretes. No se ajustó el saldo; requiere conciliación autorizada.`), { statusCode: 409, code: 'PTI_RACK_WEIGHT_RECONCILIATION_REQUIRED' });
        }
      } else {
        // Sin peso estándar por bobina: usar el peso neto real de báscula del rack prorrateado por carrete.
        unitWeight = Number((measuredNetWeightKg / availableInRack).toFixed(6));
        addedWeightKg = spools === availableInRack
          ? Number(measuredNetWeightKg.toFixed(3))
          : Number((unitWeight * spools).toFixed(3));
        weightSource = 'BASCULA_RACK';
      }
      const creelCapacityAvailable = Math.max(0, remainingCreelCapacity);
      const { creelSpools, floorSpools } = splitSpoolsByDestination({
        requestedSpools: spools,
        freeCreelSpools: creelCapacityAvailable,
      });
      const creelWeightKg = creelSpools > 0
        ? (profile.configured
          ? calculateSpoolNetWeightKg({ spools: creelSpools, profile })
          : (creelSpools === availableInRack ? Number(measuredNetWeightKg.toFixed(3)) : Number((unitWeight * creelSpools).toFixed(3))))
        : 0;
      const newRackBalance = Number((availableInRack - spools).toFixed(3));

      const sourceProductionEntry = await ExtrusionProductionEntry.findOne({
        where: { rack_id: rack.id, voided_at: null },
        order: [['recorded_at', 'DESC'], ['id', 'DESC']],
        transaction: t,
      });
      const sourceSnapshots = {
        pti_product_id: ptiProduct.id,
        source_rack_id: rack.id,
        source_production_entry_id: sourceProductionEntry?.id || null,
        source_extruder_id: sourceProductionEntry?.extruder_id || ptiProduct.extrusion_machine_number || null,
        destination_subarea_id: requiredSubareaId,
        source_qr_code: rack.qr_code,
        color_snapshot: ptiProduct.color || null,
        denier_snapshot: ptiProduct.denier || null,
        tape_width_mm_snapshot: ptiProduct.tape_width_mm || null,
        unit_weight_kg: unitWeight,
        catalog_unit_weight_kg_snapshot: profile.configured ? profile.averageUnitWeightKg : null,
        empty_spool_weight_kg_snapshot: profile.configured ? profile.emptySpoolWeightKg : null,
        unit_weight_includes_spool_tare_snapshot: profile.configured ? profile.unitWeightIncludesSpoolTare : null,
        source_weighed_gross_weight_kg_snapshot: Number(rack.weighed_gross_weight_kg),
        source_weighed_material_net_weight_kg_snapshot: Number(rack.weighed_material_net_weight_kg),
        source_weighed_quantity_spools_snapshot: Number(rack.weighed_quantity_spools),
        source_weighed_at_snapshot: rack.weighed_at,
        weight_source: weightSource,
        unit_cost_per_kg: rack.unit_cost_per_kg == null ? null : Number(rack.unit_cost_per_kg),
        received_by: operator_id || null,
        received_at: new Date(),
      };
      if (creelSpools > 0) {
        await LoomPtiWip.create({
          ...sourceSnapshots,
          loom_id: loom.id,
          location_type: 'LOOM',
          quantity_received_spools: creelSpools,
          quantity_remaining_spools: creelSpools,
        }, { transaction: t });
      }
      if (floorSpools > 0) {
        await LoomPtiWip.create({
          ...sourceSnapshots,
          loom_id: null,
          location_type: 'FLOOR',
          quantity_received_spools: floorSpools,
          quantity_remaining_spools: floorSpools,
        }, { transaction: t });
      }

      // La cantidad transferida, completa o parcial según modo, sale de la custodia de Extrusión.
      await rack.update(
        {
          current_quantity: newRackBalance,
          status: newRackBalance === 0 ? 'VACIO' : 'DISPONIBLE',
        },
        { transaction: t }
      );

      // 2. Registrar trazabilidad atómica
      const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION' }, transaction: t });
      const telaresArea = await Area.findOne({ where: { code: 'TELARES' }, transaction: t });
      await this.debitRackTraceability(
        rack,
        addedWeightKg,
        t,
        `TRANSFERENCIA-PTI-TELAR-${loom.id}-${Date.now()}`,
        operator_id,
        `Transferencia ${transferMode === 'CART_FULL' ? 'completa de carrito' : 'parcial de rack'} (${spools} bobinas, ${addedWeightKg} kg) de Extrusión al WIP del Telar ${loom.name}.`,
        'TRANSFERENCIA_AREA',
        {
          from_area_id: extrusionArea?.id || null,
          to_area_id: telaresArea?.id || null,
          to_loom_id: creelSpools > 0 ? loom.id : null,
          to_subarea_id: requiredSubareaId,
          pti_product_id: ptiProduct.id,
          transfer_mode: transferMode,
          loaded_to_loom_spools: creelSpools,
          held_on_floor_spools: floorSpools,
          weight_source: 'ESTIMADO_ESTANDAR',
          source_weighed_material_net_weight_kg: Number(rack.weighed_material_net_weight_kg),
          standard_net_weight_kg: Number((availableInRack * unitWeight).toFixed(3)),
          measured_variance_kg: Number((Number(rack.weighed_material_net_weight_kg) - (availableInRack * unitWeight)).toFixed(3)),
        }
      );

      totalLoomSpools += creelSpools;
      totalFloorSpools += floorSpools;
      totalLoomWeightKg += creelWeightKg;
      totalSourceWeightKg += addedWeightKg;
      remainingCreelCapacity -= creelSpools;
      sourceResults.push({
        rack_id: rack.id,
        rack_code: rack.rack_code,
        qr_code: rack.qr_code,
        spools_transferred: spools,
        spools_to_loom: creelSpools,
        spools_to_floor_wip: floorSpools,
        weight_kg: addedWeightKg,
        remaining_spools: newRackBalance,
        status: newRackBalance === 0 ? 'VACIO' : 'DISPONIBLE',
      });
      }

      const newLoomSpools = Number((currentSpools + totalLoomSpools).toFixed(3));
      const newLoomWipKg = Number((Number(loom.current_wip_kg || 0) + totalLoomWeightKg).toFixed(3));
      await loom.update({
        current_spools_count: newLoomSpools,
        current_wip_kg: newLoomWipKg,
      }, { transaction: t });

      await t.commit();
      return {
        success: true,
        message: `${totalLoomSpools} bobinas agregadas a la fileta y ${totalFloorSpools} al WIP de piso. Se retiraron ${sourceResults.reduce((sum, row) => sum + row.spools_transferred, 0)} bobinas (${totalSourceWeightKg.toFixed(3)} kg estimados) de ${sourceResults.length} rack(s).`,
        loom: {
          id: loom.id,
          name: loom.name,
          current_spools_count: newLoomSpools,
          current_wip_kg: newLoomWipKg,
          creel_capacity_spools: maxCreel,
        },
        racks: sourceResults,
        spools_to_loom: totalLoomSpools,
        spools_to_floor_wip: totalFloorSpools,
      };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async loadFloorWipToLoom({ loom_id, wip_item_id, spools_to_load, operator_id, bom_id }) {
    const t = await sequelize.transaction();
    try {
      const loom = await Loom.findByPk(loom_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!loom) throw Object.assign(new Error(`Telar ID ${loom_id} no encontrado.`), { statusCode: 404 });
      const source = await LoomPtiWip.findByPk(wip_item_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!source || source.location_type !== 'FLOOR' || source.loom_id != null) {
        throw Object.assign(new Error('El registro seleccionado no es material disponible en el WIP de piso de Telares.'), { statusCode: 404, code: 'TELARES_FLOOR_WIP_NOT_FOUND' });
      }
      const available = Number(source.quantity_remaining_spools || 0);
      const spools = Number(spools_to_load);
      if (!Number.isInteger(spools) || spools <= 0 || spools > available) {
        throw Object.assign(new Error(`Indica carretes completos, entre 1 y ${available}.`), { statusCode: 400, code: 'TELARES_FLOOR_WIP_QUANTITY_INVALID' });
      }
      const maxCreel = Number(loom.creel_capacity_spools || 1800);
      const currentSpools = Number(loom.current_spools_count || 0);
      const freeCreel = Math.max(0, maxCreel - currentSpools);
      if (spools > freeCreel) {
        throw Object.assign(new Error(`La fileta tiene capacidad para ${freeCreel} carretes; el material restante seguirá en WIP de piso.`), { statusCode: 409, code: 'TELARES_CREEL_CAPACITY_EXCEEDED' });
      }
      const ptiProduct = await PtiProduct.findByPk(source.pti_product_id, { transaction: t });
      if (!ptiProduct || !Number(source.unit_weight_kg) || Number(source.unit_weight_kg) <= 0) {
        throw Object.assign(new Error('El WIP de piso no conserva un PTI y peso unitario válidos.'), { statusCode: 409, code: 'TELARES_FLOOR_WIP_SNAPSHOT_INVALID' });
      }
      const expectedSubareaId = await this.resolvePtiSubareaId(ptiProduct, t);
      if (Number(source.destination_subarea_id) !== Number(expectedSubareaId)
        || Number(loom.subarea_id || 0) !== Number(expectedSubareaId)) {
        throw Object.assign(new Error('El WIP de piso y el telar no pertenecen a la misma subárea autorizada.'), { statusCode: 409, code: 'TELARES_SUBAREA_MISMATCH' });
      }
      const supportedPtiIds = Array.isArray(loom.supported_pti_types) ? loom.supported_pti_types.map(Number) : [];
      if (supportedPtiIds.length && !supportedPtiIds.includes(Number(ptiProduct.id))) {
        throw Object.assign(new Error(`El telar ${loom.name} no admite el PTI ${ptiProduct.code}.`), { statusCode: 409, code: 'PTI_NOT_SUPPORTED_BY_LOOM' });
      }
      const activeRun = await LoomRun.findOne({ where: { loom_id: loom.id, status: 'EN_PROCESO' }, transaction: t });
      const requestedBomId = Number(bom_id) > 0 ? Number(bom_id) : null;
      if (activeRun?.bom_id && requestedBomId && Number(activeRun.bom_id) !== requestedBomId) {
        throw Object.assign(new Error('El telar ya trabaja con otra ficha; transfiere únicamente PTI de la ficha activa.'), { statusCode: 409, code: 'TELARES_ACTIVE_BOM_MISMATCH' });
      }
      const requiredBomId = activeRun?.bom_id || requestedBomId || loom.current_bom_id || null;
      if (requiredBomId) {
        const bom = await ProductionBom.findByPk(requiredBomId, {
          include: [{ model: ProductionBomItem, as: 'items' }],
          transaction: t,
        });
        if (!bom || !bom.is_active || bom.is_provisional
          || Number(bom.subarea_id || 0) !== Number(loom.subarea_id || 0)) {
          throw Object.assign(new Error('La ficha seleccionada no está activa o no corresponde a la subárea del telar.'), { statusCode: 409, code: 'BOM_NOT_PRODUCTION_READY' });
        }
        const supportedBomIds = Array.isArray(loom.supported_bom_ids) ? loom.supported_bom_ids.map(Number) : [];
        if (!activeRun && supportedBomIds.length && !supportedBomIds.includes(Number(bom.id))) {
          throw Object.assign(new Error(`El telar ${loom.name} no está autorizado para la ficha ${bom.name}.`), { statusCode: 409, code: 'BOM_NOT_SUPPORTED_BY_LOOM' });
        }
        assertPtiIncludedInBom(ptiProduct.id, bom);
      }

      const unitWeight = Number(source.unit_weight_kg);
      const weightKg = Number((spools * unitWeight).toFixed(3));
      const child = await LoomPtiWip.create({
        loom_id: loom.id,
        location_type: 'LOOM',
        source_wip_item_id: source.id,
        pti_product_id: source.pti_product_id,
        source_rack_id: source.source_rack_id,
        source_production_entry_id: source.source_production_entry_id,
        source_extruder_id: source.source_extruder_id,
        destination_subarea_id: source.destination_subarea_id,
        source_qr_code: source.source_qr_code,
        color_snapshot: source.color_snapshot,
        denier_snapshot: source.denier_snapshot,
        tape_width_mm_snapshot: source.tape_width_mm_snapshot,
        quantity_received_spools: spools,
        quantity_remaining_spools: spools,
        unit_weight_kg: unitWeight,
        catalog_unit_weight_kg_snapshot: source.catalog_unit_weight_kg_snapshot,
        empty_spool_weight_kg_snapshot: source.empty_spool_weight_kg_snapshot,
        unit_weight_includes_spool_tare_snapshot: source.unit_weight_includes_spool_tare_snapshot,
        source_weighed_gross_weight_kg_snapshot: source.source_weighed_gross_weight_kg_snapshot,
        source_weighed_material_net_weight_kg_snapshot: source.source_weighed_material_net_weight_kg_snapshot,
        source_weighed_quantity_spools_snapshot: source.source_weighed_quantity_spools_snapshot,
        source_weighed_at_snapshot: source.source_weighed_at_snapshot,
        weight_source: source.weight_source,
        unit_cost_per_kg: source.unit_cost_per_kg,
        received_by: operator_id || null,
        received_at: new Date(),
      }, { transaction: t });
      const remaining = Number((available - spools).toFixed(3));
      await source.update({ quantity_remaining_spools: remaining }, { transaction: t });
      const loomSpools = Number((currentSpools + spools).toFixed(3));
      const loomWeight = Number((Number(loom.current_wip_kg || 0) + weightKg).toFixed(3));
      await loom.update({ current_spools_count: loomSpools, current_wip_kg: loomWeight }, { transaction: t });

      const qr = source.source_qr_code
        ? await QrCode.findOne({ where: { qr_code: source.source_qr_code }, transaction: t })
        : null;
      if (!qr) throw Object.assign(new Error('No se encontró el QR de origen requerido para conservar la genealogía del WIP.'), { statusCode: 409, code: 'TELARES_WIP_SOURCE_QR_MISSING' });
      const telaresArea = await Area.findOne({ where: { code: 'TELARES' }, transaction: t });
      await TraceabilityEvent.create({
        qr_code_id: qr.id,
        event_type: 'TRANSFERENCIA_WIP_PISO_A_FILETA',
        entity_type: 'LoomPtiWip',
        entity_id: String(child.id),
        from_status: 'FLOOR_WIP',
        to_status: 'LOOM_WIP',
        from_area_id: telaresArea?.id || null,
        to_area_id: telaresArea?.id || null,
        performed_by: operator_id || null,
        notes: `Traslado interno de ${spools} carretes del WIP de piso al telar ${loom.name}; no se volvió a descontar el rack de origen.`,
        metadata: { source_wip_item_id: source.id, target_wip_item_id: child.id, loom_id: loom.id, spools, weight_kg: weightKg },
      }, { transaction: t });
      await AuditLog.create({
        user_id: operator_id || null,
        action: 'TRANSFER',
        entity_type: 'LoomPtiWip',
        entity_id: String(child.id),
        module: 'TELARES',
        description: `WIP de piso trasladado al telar ${loom.name}.`,
        before_data: { source_wip_item_id: source.id, quantity_remaining_spools: available },
        after_data: { target_wip_item_id: child.id, quantity_remaining_spools: remaining, quantity_loaded_spools: spools, weight_kg: weightKg },
        metadata: { source_rack_id: source.source_rack_id, source_qr_code: source.source_qr_code },
      }, { transaction: t });

      await t.commit();
      return {
        success: true,
        message: `${spools} carretes trasladados del piso a la fileta del telar ${loom.name}; no se volvió a descontar el rack.`,
        wip_item_id: child.id,
        source_wip_item_id: source.id,
        source_remaining_spools: remaining,
        loom: { id: loom.id, name: loom.name, current_spools_count: loomSpools, current_wip_kg: loomWeight, creel_capacity_spools: maxCreel },
      };
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }

  /**
   * Asignación directa y transferencia atómica de Carrito de Transporte PTI al Telar especificado (1 a 21)
   */
  async assignCartToLoom({ loom_id, rack_id, cart_qr, spools_to_load, operator_id }) {
    let rack = null;
    if (rack_id) {
      rack = await PtiRack.findByPk(rack_id);
    } else if (cart_qr) {
      rack = await PtiRack.findOne({
        where: {
          [Op.or]: [
            { qr_code: String(cart_qr).trim() },
            { rack_code: String(cart_qr).trim() }
          ]
        }
      });
    }
    if (!rack) {
      const error = new Error(`Carrito de transporte PTI '${cart_qr || rack_id}' no encontrado.`);
      error.statusCode = 404;
      throw error;
    }
    return await this.loadLoomCreel({
      loom_id: Number(loom_id),
      rack_id: Number(rack.id),
      spools_to_load: spools_to_load === undefined ? undefined : Number(spools_to_load),
      operator_id
    });
  }

  /**
   * Crear o actualizar Ficha Técnica / Receta de Tela / Banda
   * Incluye especificaciones del PDF (onzas, cinta de identificación, deniers, índice de costo transformado)
   * y validación estricta de restricción técnica (6.5 a 8.0 oz no permite denier 1800)
   */

  async assignRackToLoom({ loom_id, rack_id, role, operator_id }) {
    const t = await sequelize.transaction();
    try {
      const loom = await Loom.findByPk(loom_id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!loom) throw new Error(`Telar ID ${loom_id} no encontrado.`);

      const rack = await PtiRack.findByPk(rack_id, {
        include: [{ model: PtiProduct, as: 'currentPtiProduct' }],
        transaction: t,
        lock: { level: t.LOCK.UPDATE, of: PtiRack },
      });
      if (!rack) throw new Error(`Rack ID ${rack_id} no encontrado.`);

      if (rack.custody_shift_session_id) {
        throw Object.assign(new Error(`El rack ${rack.rack_code} sigue en custodia del turno de Extrusión y no está disponible para Telares hasta que se cierre ese turno.`), { statusCode: 409, code: 'PTI_RACK_SHIFT_LOCKED' });
      }

      if (Number(rack.current_quantity) <= 0) {
        throw new Error(`El Rack '${rack.rack_code}' se encuentra vacío (0 bobinas disponibles).`);
      }
      const ptiProduct = rack.currentPtiProduct;
      if (!ptiProduct || !rack.current_pti_product_id) {
        throw Object.assign(new Error(`El rack ${rack.rack_code} no tiene un PTI exacto identificado.`), { statusCode: 409 });
      }
      if (isDirectExtrusionPtiRoute(rack)) {
        const routeLabel = rack.destination_route || 'sin ruta verificada';
        throw Object.assign(new Error(`El PTI ${ptiProduct.code} salió de Extrusión con ruta directa (${routeLabel}). No se puede asignar a un telar.`), { statusCode: 409, code: 'PTI_DIRECT_ROUTE_BLOCKED' });
      }
      assertRackAuthorizedForTelares(rack, ptiProduct);
      const expectedPtiSubareaId = await this.resolvePtiSubareaId(ptiProduct, t);
      if (rack.destination_route && rack.destination_route !== getExpectedPtiTelaresRoute(ptiProduct)) {
        throw Object.assign(new Error(`El PTI ${ptiProduct.code} está asignado a ${rack.destination_route}, no a la ruta de este telar.`), { statusCode: 409, code: 'PTI_TELARES_ROUTE_MISMATCH' });
      }
      const destinationSubareaId = rack.destination_subarea_id || expectedPtiSubareaId;
      if (Number(destinationSubareaId) !== Number(expectedPtiSubareaId)) {
        throw Object.assign(new Error(`El PTI ${ptiProduct.code} tiene destino fijo a ${getExpectedPtiTelaresRoute(ptiProduct) === 'TELARES_BANDA' ? 'Telares Banda' : 'Telares Rollo'}.`), { statusCode: 409 });
      }
      if (Number(destinationSubareaId || 0) !== Number(loom.subarea_id || 0)) {
        const destination = destinationSubareaId ? 'TELARES BANDA' : 'TELARES';
        throw new Error(`El rack pertenece a ${destination} y no puede asignarse a ${loom.subarea?.name || (loom.subarea_id ? 'la subárea del telar' : 'Telares general')}.`);
      }
      const supportedTypes = Array.isArray(loom.supported_pti_types) ? loom.supported_pti_types.map(Number) : [];
      if (supportedTypes.length && !supportedTypes.includes(Number(ptiProduct.id))) {
        throw Object.assign(new Error(`El telar ${loom.name} no está configurado para manejar el PTI ${ptiProduct.code} (${ptiProduct.color || 'color no definido'}).`), { statusCode: 409 });
      }
      const activeRun = await LoomRun.findOne({ where: { loom_id: loom.id, status: 'EN_PROCESO' }, transaction: t });
      const bomIds = activeRun?.bom_id
        ? [Number(activeRun.bom_id)]
        : (loom.current_bom_id ? [Number(loom.current_bom_id)] : (Array.isArray(loom.supported_bom_ids) ? loom.supported_bom_ids.map(Number) : []));
      if (bomIds.length && !(await ProductionBomItem.findOne({ where: { bom_id: { [Op.in]: bomIds }, pti_product_id: ptiProduct.id }, transaction: t }))) {
        throw Object.assign(new Error(`El PTI ${ptiProduct.code} no forma parte de los modelos/fichas compatibles con ${loom.name}.`), { statusCode: 409 });
      }

      const updateData = {};
      const normalizedRole = role.toUpperCase();
      if (normalizedRole === 'URDIMBRE') {
        updateData.active_warp_rack_id = rack.id;
      } else if (normalizedRole === 'TRAMA') {
        updateData.active_weft_rack_id = rack.id;
      } else {
        updateData.active_warp_rack_id = rack.id;
        updateData.active_weft_rack_id = rack.id;
      }

      await loom.update(updateData, { transaction: t });

      if (activeRun) {
        if (normalizedRole === 'URDIMBRE') await activeRun.update({ warp_rack_id: rack.id }, { transaction: t });
        if (normalizedRole === 'TRAMA') await activeRun.update({ weft_rack_id: rack.id }, { transaction: t });
      }

      await t.commit();
      return {
        success: true,
        message: `Rack Maestro '${rack.rack_code}' asignado como ${normalizedRole} en ${loom.name}.`,
        loom_id: loom.id,
        rack_id: rack.id,
        current_quantity: rack.current_quantity,
      };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  /**
   * Iniciar corrida de tejeduría en telar
   */
}

const methods = {};
for (const key of Object.getOwnPropertyNames(TelaresCreelService.prototype)) {
  if (key !== 'constructor') methods[key] = TelaresCreelService.prototype[key];
}

module.exports = methods;
