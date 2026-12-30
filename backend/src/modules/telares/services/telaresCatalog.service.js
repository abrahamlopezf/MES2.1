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


class TelaresCatalogService {
  normalizeStageName(stage) {
    return normalizeStageName(stage);
  }

  normalizeProductionRoute(route, productKind = 'ROLLO_TELA') {
    return normalizeProductionRoute(route, productKind);
  }

  calculateBomPtiDemand(bom, plannedMeters, plannedWeightKg = null) {
    const meters = Number(plannedMeters);
    if (!Number.isFinite(meters) || meters <= 0) throw Object.assign(new Error('Los metros objetivo deben ser mayores a cero.'), { statusCode: 400 });
    if (bom?.is_provisional) {
      throw Object.assign(
        new Error(`La ficha ${bom.code} es provisional. No se puede iniciar ni cerrar producción hasta confirmar el consumo de PTI con Planta.`),
        { statusCode: 409, code: 'BOM_PROVISIONAL_NOT_PRODUCTION_READY' },
      );
    }
    if (!Array.isArray(bom.items) || !bom.items.length || bom.items.some((item) => !Number(item.pti_product_id))) {
      throw Object.assign(new Error(`La ficha ${bom.code} necesita al menos un PTI de Extrusión vinculado.`), { statusCode: 409, code: 'BOM_PTI_REQUIRED' });
    }
    const standardMeters = Number(bom.standard_output_meters || 0);
    const expectedOutputs = Number(bom.expected_output_quantity || 1);
    const outputUnit = String(bom.expected_output_unit || 'ROLLO').toUpperCase();
    const outputMultiplier = standardMeters > 0 ? (meters / standardMeters) * expectedOutputs : null;

    const bomItems = bom.items || [];
    const positiveRatioTotal = bomItems.every((i) => Number(i.ratio_percentage || 0) > 0)
      ? bomItems.reduce((sum, i) => sum + Number(i.ratio_percentage), 0)
      : 0;

    return bomItems.map((item) => {
      const requiredQuantity = Number(item.required_quantity || 0);
      const unit = String(item.required_unit || 'KG').toUpperCase();
      const perMeter = Number(item.consumption_per_meter || 0);
      const perMeterUnit = String(item.consumption_per_meter_unit || 'KG').toUpperCase();
      let requiredKg = null;
      let requiredSpools = null;
      if (perMeter > 0) {
        if (perMeterUnit === 'KG') requiredKg = perMeter * meters;
        else if (perMeterUnit === 'PIEZAS') requiredSpools = perMeter * meters;
      } else if (requiredQuantity > 0 && outputUnit === 'KG') {
        const reportedWeightKg = Number(plannedWeightKg || 0);
        const estimatedWeightKg = reportedWeightKg > 0
          ? reportedWeightKg
          : (!bom.is_provisional ? (estimateBomFabricWeightKg(bom, meters) || 0) : 0);
        if (estimatedWeightKg <= 0 || expectedOutputs <= 0) {
          throw Object.assign(new Error(`La ficha ${bom.code} requiere un peso base de salida para calcular el consumo por kg.`), { statusCode: 409, code: 'BOM_OUTPUT_BASIS_REQUIRED' });
        }
        const multiplier = estimatedWeightKg / expectedOutputs;
        if (unit === 'KG') requiredKg = requiredQuantity * multiplier;
        else if (unit === 'PIEZAS') requiredSpools = requiredQuantity * multiplier;
      } else if (requiredQuantity > 0 && outputUnit === 'METRO') {
        const multiplier = meters / expectedOutputs;
        if (unit === 'KG') requiredKg = requiredQuantity * multiplier;
        else if (unit === 'PIEZAS') requiredSpools = requiredQuantity * multiplier;
      } else if (requiredQuantity > 0 && outputMultiplier) {
        if (unit === 'KG') requiredKg = requiredQuantity * outputMultiplier;
        else if (unit === 'PIEZAS') requiredSpools = requiredQuantity * outputMultiplier;
      } else {
        const gramsPerMeter = Number(item.consumption_g_per_m || 0);
        if (gramsPerMeter > 0) {
          requiredKg = (gramsPerMeter * meters) / 1000;
        } else {
          // Fallback sin consumo g/m fijo: usar peso neto real capturado o fórmula oficial de tela (33.9 * oz).
          const reportedWeightKg = Number(plannedWeightKg || 0);
          const basisWeightKg = reportedWeightKg > 0
            ? reportedWeightKg
            : (estimateBomFabricWeightKg(bom, meters) || 0);
          if (basisWeightKg <= 0) {
            throw Object.assign(new Error(`La ficha ${bom.code} no tiene consumo configurado para ${item.ptiProduct?.code || `PTI ${item.pti_product_id}`}.`), { statusCode: 409, code: 'BOM_PTI_CONSUMPTION_REQUIRED' });
          }
          const share = positiveRatioTotal > 0
            ? Number(item.ratio_percentage) / positiveRatioTotal
            : 1 / bomItems.length;
          requiredKg = Number((basisWeightKg * share).toFixed(6));
        }
      }
      return { item, requiredKg, requiredSpools, outputMultiplier };
    });
  }

  async assessLoomPtiAvailability({ loomId, bom, plannedMeters, plannedWeightKg = null, transaction }) {
    const demands = this.calculateBomPtiDemand(bom, plannedMeters, plannedWeightKg);
    const productIds = demands.map(({ item }) => Number(item.pti_product_id)).filter(Boolean);
    const [wipRows, racks] = await Promise.all([
      LoomPtiWip.findAll({
        where: { loom_id: loomId, pti_product_id: { [Op.in]: productIds }, quantity_remaining_spools: { [Op.gt]: 0 } },
        order: [['received_at', 'ASC'], ['id', 'ASC']],
        transaction,
        ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
      }),
      PtiRack.findAll({
        where: {
          current_pti_product_id: { [Op.in]: productIds },
          current_quantity: { [Op.gt]: 0 },
          custody_shift_session_id: null,
          [Op.or]: [{ destination_route: null }, { destination_route: { [Op.in]: ['TELARES_ROLLO', 'TELARES_BANDA'] } }],
        },
        attributes: ['id', 'rack_code', 'qr_code', 'current_pti_product_id', 'current_quantity', 'unit_weight_kg', 'container_type', 'created_at', 'destination_route'],
        include: [{ model: PtiProduct, as: 'currentPtiProduct', attributes: ['id', 'code', 'name', 'color', 'denier', 'extrusion_machine_number', 'extrusion_machine_id', 'telares_subarea_code'], required: false }],
        order: [['created_at', 'ASC'], ['id', 'ASC']],
        transaction,
        // The PTI is an optional LEFT JOIN; lock only rows from the rack table.
        ...(transaction ? { lock: { level: transaction.LOCK.UPDATE, of: PtiRack } } : {}),
      }),
    ]);
    const mode = await this.getPtiTransferMode(transaction);
    const groupedDemands = new Map();
    for (const demand of demands) {
      const productId = Number(demand.item.pti_product_id);
      const group = groupedDemands.get(productId) || { item: demand.item, roles: new Set(), requiredKg: 0, requiredSpools: 0, hasKg: false, hasSpools: false };
      group.roles.add(String(demand.item.role || 'URDIMBRE').toUpperCase());
      if (demand.requiredKg != null) { group.requiredKg += Number(demand.requiredKg); group.hasKg = true; }
      if (demand.requiredSpools != null) { group.requiredSpools += Number(demand.requiredSpools); group.hasSpools = true; }
      groupedDemands.set(productId, group);
    }
    const shortages = [...groupedDemands.entries()].map(([productId, group]) => {
      const { item } = group;
      const productWip = wipRows.filter((row) => Number(row.pti_product_id) === productId);
      const productRacks = racks.filter((rack) => Number(rack.current_pti_product_id) === productId
        && !rack.custody_shift_session_id
        && isRackAuthorizedForTelares(rack));
      const wipSpools = productWip.reduce((sum, row) => sum + Number(row.quantity_remaining_spools || 0), 0);
      const wipKg = productWip.reduce((sum, row) => sum + Number(row.quantity_remaining_spools || 0) * Number(row.unit_weight_kg || 0), 0);
      const knownWipRows = productWip.filter((row) => Number(row.unit_weight_kg || 0) > 0);
      const knownRackRows = productRacks.filter((rack) => Number(rack.unit_weight_kg || 0) > 0);
      const knownSpools = knownWipRows.reduce((sum, row) => sum + Number(row.quantity_remaining_spools || 0), 0)
        + knownRackRows.reduce((sum, rack) => sum + Number(rack.current_quantity || 0), 0);
      const knownWeightKg = knownWipRows.reduce((sum, row) => sum + Number(row.quantity_remaining_spools || 0) * Number(row.unit_weight_kg || 0), 0)
        + knownRackRows.reduce((sum, rack) => sum + Number(rack.current_quantity || 0) * Number(rack.unit_weight_kg || 0), 0);
      const averageSpoolKg = knownSpools > 0 ? knownWeightKg / knownSpools : null;
      const normalizedRequiredKg = group.hasKg || (group.hasSpools && averageSpoolKg)
        ? Number(group.requiredKg + (averageSpoolKg ? group.requiredSpools * averageSpoolKg : 0))
        : null;
      const normalizedRequiredSpools = group.hasSpools || (group.hasKg && averageSpoolKg)
        ? Number(group.requiredSpools + (averageSpoolKg ? group.requiredKg / averageSpoolKg : 0))
        : null;
      const deficitKg = normalizedRequiredKg == null ? null : Math.max(0, normalizedRequiredKg - wipKg);
      const deficitSpools = deficitKg != null && averageSpoolKg ? deficitKg / averageSpoolKg : (normalizedRequiredSpools == null ? null : Math.max(0, normalizedRequiredSpools - wipSpools));
      const fifoRacks = [];
      let suggestedKg = 0;
      let suggestedSpools = 0;
      for (const rack of productRacks) {
        const kgStillNeeded = deficitKg != null && suggestedKg < deficitKg;
        const spoolsStillNeeded = deficitSpools != null && suggestedSpools < deficitSpools;
        if (!kgStillNeeded && !spoolsStillNeeded) break;
        const rackKg = Number(rack.current_quantity) * Number(rack.unit_weight_kg || 0);
        fifoRacks.push({ qr_code: rack.qr_code, rack_code: rack.rack_code, color: item.ptiProduct?.color || rack.currentPtiProduct?.color || null, spools: Number(rack.current_quantity), weight_kg: rack.unit_weight_kg ? Number(rackKg.toFixed(3)) : null });
        suggestedKg += rackKg;
        suggestedSpools += Number(rack.current_quantity || 0);
        const kgCovered = deficitKg == null || suggestedKg >= deficitKg;
        const spoolsCovered = deficitSpools == null || suggestedSpools >= deficitSpools;
        if (mode === 'RACK_PARTIAL' && kgCovered && spoolsCovered) break;
      }
      return {
        pti_product_id: productId,
        code: item.ptiProduct?.code || `PTI-${productId}`,
        name: item.ptiProduct?.name || null,
        color: item.ptiProduct?.color || null,
        role: [...group.roles].join(', '),
        roles: [...group.roles],
        required_kg: normalizedRequiredKg == null ? null : Number(normalizedRequiredKg.toFixed(3)),
        required_spools: normalizedRequiredSpools == null ? null : Number(normalizedRequiredSpools.toFixed(2)),
        wip_kg: Number(wipKg.toFixed(3)),
        wip_spools: Number(wipSpools.toFixed(2)),
        deficit_kg: deficitKg == null ? null : Number(deficitKg.toFixed(3)),
        deficit_spools: deficitSpools == null ? null : Number(deficitSpools.toFixed(2)),
        fifo_racks: fifoRacks,
        estimated_full_containers: mode === 'CART_FULL' && ((deficitKg != null && deficitKg > 0) || (deficitSpools != null && deficitSpools > 0)) ? fifoRacks.length : null,
        mode,
      };
    });
    return { sufficient: shortages.every((row) => row.deficit_kg === 0 || (row.deficit_kg == null && row.deficit_spools === 0)), shortages };
  }

  async notifyTelaresSupervisors({ loom, bom, plannedMeters, shortages }, senderId = null) {
    const supervisors = await User.findAll({
      where: { is_active: true },
      include: [{ model: Role, as: 'role', where: { code: 'SUPERVISOR_TELARES' }, required: true }],
      attributes: ['id'],
    });
    if (!supervisors.length) return 0;
    const detail = shortages.map((item) => {
      const sources = item.fifo_racks.length
        ? item.fifo_racks.map((rack) => `${rack.qr_code} (${rack.spools} bobinas${rack.weight_kg == null ? '' : ` / ${rack.weight_kg} kg`})`).join(', ')
        : 'sin rack con saldo disponible';
      return `${item.code} · ${item.color || 'color sin dato'}: faltan ${item.deficit_kg == null ? 'peso unitario por confirmar' : `${item.deficit_kg} kg`}${item.deficit_spools == null ? '' : ` / ${item.deficit_spools} bobinas`}. FIFO: ${sources}${item.mode === 'CART_FULL' ? ` · carritos completos estimados: ${item.estimated_full_containers ?? 'no calculable'}` : ''}.`;
    }).join('\n');
    const message = `El telar ${loom.name} no tiene WIP suficiente para iniciar ${bom.name} (${plannedMeters} m). Reabastecer antes de iniciar:\n${detail}`;
    await Notification.bulkCreate(supervisors.map(({ id }) => ({
      recipient_id: id,
      sender_id: senderId || null,
      type: 'TELARES_PTI_SHORTAGE',
      title: `PTI requerido · ${loom.name}`,
      message,
      is_read: false,
    })));
    return supervisors.length;
  }

  async getPtiTransferMode(transaction = null) {
    const setting = await SystemSetting.findByPk('telares.pti_transfer_mode', {
      attributes: ['key', 'value'],
      ...(transaction ? { transaction } : {}),
      ...(transaction?.LOCK ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    return setting?.value === 'CART_FULL' ? 'CART_FULL' : 'RACK_PARTIAL';
  }

  async getPtiRackByCode(code) {
    const clean = String(code || '').trim();
    if (!clean) return null;
    return PtiRack.findOne({
      where: { [Op.or]: [{ qr_code: clean }, { rack_code: clean }] },
      attributes: ['id', 'rack_code', 'qr_code', 'current_quantity', 'current_pti_type_id', 'current_pti_product_id', 'destination_subarea_id', 'destination_route', 'status', 'container_type', 'unit_weight_kg', 'tare_weight_kg', 'weighed_gross_weight_kg', 'weighed_material_net_weight_kg', 'weighed_quantity_spools', 'weighed_at', 'created_at'],
      include: [{
        model: PtiProduct,
        as: 'currentPtiProduct',
        attributes: ['id', 'code', 'name', 'color', 'denier', 'tape_width_mm', 'unit_weight_kg', 'empty_spool_weight_kg', 'unit_weight_includes_spool_tare', 'extrusion_machine_number', 'extrusion_machine_id', 'telares_subarea_code'],
        required: false,
      }],
    });
  }

  async getAvailablePtiRacks() {
    const where = {
      current_quantity: { [Op.gt]: 0 },
      custody_shift_session_id: null,
      [Op.or]: [{ destination_route: null }, { destination_route: { [Op.in]: ['TELARES_ROLLO', 'TELARES_BANDA'] } }],
    };
    const baseRackAttributes = [
      'id', 'rack_code', 'qr_code', 'current_quantity', 'current_pti_type_id', 'current_pti_product_id',
      'destination_subarea_id', 'destination_route', 'status', 'container_type', 'unit_weight_kg', 'tare_weight_kg', 'created_at',
    ];
    const baseProductAttributes = [
      'id', 'code', 'name', 'color', 'denier', 'tape_width_mm', 'unit_weight_kg',
      'extrusion_machine_number', 'extrusion_machine_id', 'telares_subarea_code',
    ];

    let racks;
    try {
      racks = await PtiRack.findAll({
        where,
        attributes: [...baseRackAttributes, 'weighed_gross_weight_kg', 'weighed_material_net_weight_kg', 'weighed_quantity_spools', 'weighed_at'],
        include: [{
          model: PtiProduct,
          as: 'currentPtiProduct',
          attributes: [...baseProductAttributes, 'empty_spool_weight_kg', 'unit_weight_includes_spool_tare'],
          required: false,
        }],
        order: [['created_at', 'ASC'], ['id', 'ASC']],
      });
    } catch (err) {
      const pgCode = err?.original?.code || err?.parent?.code || err?.code;
      if (String(pgCode) !== '42703') throw err;
      racks = await PtiRack.findAll({
        where,
        attributes: baseRackAttributes,
        include: [{
          model: PtiProduct,
          as: 'currentPtiProduct',
          attributes: baseProductAttributes,
          required: false,
        }],
        order: [['created_at', 'ASC'], ['id', 'ASC']],
      });
    }

    return racks.filter(isRackAuthorizedForTelares).map((rack) => {
      const plain = rack.toJSON();
      let profile = { configured: false, netUnitWeightKg: null };
      try {
        profile = resolvePtiWeightProfile({
          unitWeightKg: plain.currentPtiProduct?.unit_weight_kg,
          emptySpoolWeightKg: plain.currentPtiProduct?.empty_spool_weight_kg,
          unitWeightIncludesSpoolTare: plain.currentPtiProduct?.unit_weight_includes_spool_tare,
        });
      } catch {
        // The transfer command reports profile errors; the listing stays usable.
      }
      const quantity = Number(plain.current_quantity || 0);
      const weighingMatchesBalance = plain.weighed_at != null
        && Number(plain.weighed_quantity_spools) === quantity
        && Number(plain.weighed_material_net_weight_kg) > 0;
      const estimatedNet = profile.configured
        ? Number((quantity * Number(profile.netUnitWeightKg)).toFixed(3))
        : null;
      return {
        ...plain,
        net_weight_kg: weighingMatchesBalance ? Number(plain.weighed_material_net_weight_kg) : estimatedNet,
        gross_weight_kg: weighingMatchesBalance ? Number(plain.weighed_gross_weight_kg) : null,
        weighing_matches_balance: weighingMatchesBalance,
        weight_source: weighingMatchesBalance ? 'BASCULA' : profile.configured ? 'ESTIMADO_ESTANDAR' : 'PENDIENTE',
        currentPtiProduct: plain.currentPtiProduct
          ? { ...plain.currentPtiProduct, net_unit_weight_kg: profile.configured ? Number(profile.netUnitWeightKg) : null }
          : null,
      };
    });
  }

  async setPtiTransferMode(mode, userId = null) {
    const normalizedMode = String(mode || '').trim().toUpperCase();
    if (!['RACK_PARTIAL', 'CART_FULL'].includes(normalizedMode)) {
      const error = new Error('El modo debe ser RACK_PARTIAL o CART_FULL.');
      error.statusCode = 400;
      throw error;
    }
    const transaction = await sequelize.transaction();
    try {
      let setting = await SystemSetting.findByPk('telares.pti_transfer_mode', { transaction, lock: transaction.LOCK.UPDATE });
      const previousMode = setting?.value || 'RACK_PARTIAL';
      if (!setting) {
        setting = await SystemSetting.create({ key: 'telares.pti_transfer_mode', value: normalizedMode, updated_by: userId }, { transaction });
      } else {
        await setting.update({ value: normalizedMode, updated_by: userId }, { transaction });
      }
      if (previousMode !== normalizedMode) {
        await AuditLog.create({
          user_id: userId || null,
          action: 'UPDATE',
          entity_type: 'SYSTEM_SETTING',
          entity_id: 'telares.pti_transfer_mode',
          module: 'TELARES',
          description: `Cambio del modo de transferencia de PTI de ${previousMode} a ${normalizedMode}.`,
          before_data: { transfer_mode: previousMode },
          after_data: { transfer_mode: normalizedMode },
          metadata: { setting_key: 'telares.pti_transfer_mode' },
        }, { transaction });
      }
      await transaction.commit();
      return { transfer_mode: normalizedMode };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  async debitRackTraceability(rack, quantityKg, transaction, referenceFolio, userId, notes, movementType = 'CONSUMO_PROCESO', movementContext = {}) {
    const qr = await QrCode.findOne({ where: { qr_code: rack.qr_code }, transaction, lock: transaction.LOCK.UPDATE });
    const traceable = qr && await TraceableItem.findOne({ where: { qr_code_id: qr.id }, transaction, lock: transaction.LOCK.UPDATE });
    if (!traceable) return null; // Legacy rack stock may predate QR traceable balances.
    const before = Number(traceable.quantity_current);
    const quantity = Number(quantityKg);
    if (!Number.isFinite(quantity) || quantity <= 0 || before + 0.001 < quantity) {
      throw Object.assign(new Error(`El saldo trazable del rack ${rack.rack_code} no cubre ${quantityKg} kg de consumo.`), { statusCode: 409 });
    }
    const after = Number((before - quantity).toFixed(3));
    traceable.quantity_current = after;
    traceable.status = after <= 0.001 ? 'CONSUMIDO' : 'DISPONIBLE';
    await traceable.save({ transaction });
    await TraceabilityMovement.create({
      traceable_item_id: traceable.id,
      qr_code_id: qr.id,
      movement_type: movementType,
      from_area_id: movementContext.from_area_id || null,
      to_area_id: movementContext.to_area_id || null,
      quantity,
      unit: 'KG',
      balance_after: after,
      reference_folio: referenceFolio || null,
      performed_by: userId || null,
      notes: notes || `Consumo de PTI del rack ${rack.rack_code} en Telares.`,
      metadata: { rack_id: rack.id, rack_code: rack.rack_code, ...movementContext },
    }, { transaction });
    return { balance_before: before, balance_after: after };
  }

  async getSubareas() {
    const area = await Area.findOne({ where: { code: 'TELARES' } });
    if (!area) return [];
    return Subarea.findAll({ where: { area_id: area.id, is_active: true }, attributes: ['id', 'name', 'nomenclature'], order: [['id', 'ASC']] });
  }

  async resolvePtiSubareaId(ptiProduct, transaction) {
    const area = await Area.findOne({ where: { code: 'TELARES' }, transaction });
    if (!area) throw Object.assign(new Error('No existe el área Telares para resolver el destino del PTI.'), { statusCode: 409 });
    const configuredSubarea = String(ptiProduct?.telares_subarea_code || '').toUpperCase();
    if (configuredSubarea === 'NO_APLICA') throw Object.assign(new Error(`El PTI ${ptiProduct?.code || ''} no tiene destino a Telares.`), { statusCode: 409 });
    const nomenclature = configuredSubarea === 'TELARES_BANDA'
      ? 'TB'
      : configuredSubarea === 'TELARES_ROLLO'
        ? 'TR'
        : Number(ptiProduct?.extrusion_machine_number) === 1
          ? 'TB'
          : [2, 4, 5].includes(Number(ptiProduct?.extrusion_machine_number)) ? 'TR' : null;
    if (!nomenclature) throw Object.assign(new Error(`El PTI ${ptiProduct?.code || ''} no tiene una subárea de Telares válida configurada.`), { statusCode: 409, code: 'PTI_TELARES_SUBAREA_UNRESOLVED' });
    const subarea = await Subarea.findOne({ where: { area_id: area.id, nomenclature, is_active: true }, transaction });
    if (!subarea) {
      const destination = nomenclature === 'TB' ? 'Telares Banda' : 'Telares Rollo';
      throw Object.assign(new Error(`No está configurada la subárea ${destination} requerida por el PTI ${ptiProduct?.code || ''}.`), { statusCode: 409 });
    }
    return subarea.id;
  }

  /**
   * Listar operadores y supervisores de Tejido / Telares (con número de nómina)
   */
  async getTejidoOperators(includeInactive = false) {
    const users = await User.findAll({
      include: [
        {
          model: Role,
          as: 'role',
          include: [{ model: Area, as: 'area' }],
        },
      ],
      where: includeInactive ? {} : { is_active: true },
      order: [['first_name', 'ASC']],
    });

    return users
      .filter((u) => {
        const areaId = u.role?.area_id;
        const roleCode = u.role?.code || '';
        const roleName = (u.role?.name || '').toLowerCase();
        const username = (u.username || '').toLowerCase();
        return (
          areaId === 3 ||
          roleCode.includes('TELARES') ||
          roleName.includes('telar') ||
          username.includes('tel') ||
          u.numero_nomina === '1200' ||
          u.numero_nomina === '1201' ||
          u.numero_nomina === '1202' ||
          u.numero_nomina === '1203' ||
          u.numero_nomina === '1150'
        );
      })
      .map((u) => ({
        id: u.id,
        first_name: u.first_name,
        last_name: u.last_name,
        full_name: `${u.first_name || ''} ${u.last_name || ''}`.trim() || u.username,
        username: u.username,
        email: u.email,
        telefono: u.telefono,
        numero_nomina: u.numero_nomina || null,
        role_id: u.role_id,
        role_name: u.role?.name || 'Operador de Telares',
        role_code: u.role?.code || 'OPERADOR_TELARES',
        area_name: u.role?.area?.name || 'Telares',
        is_active: u.is_active,
        created_at: u.created_at || u.createdAt,
      }));
  }

  /**
   * Registrar nuevo operador o supervisor de Tejido / Telares
   */
  async createTejidoOperator(payload) {
    const firstName = String(payload.first_name || '').trim();
    const lastName = String(payload.last_name || '').trim();
    const username = String(payload.username || '').trim().toLowerCase();
    const nomina = String(payload.numero_nomina || '').trim();

    if (!firstName || !username || !nomina) {
      throw new Error('Nombre, usuario y número de nómina son obligatorios.');
    }

    const existingUsername = await User.findOne({ where: { username } });
    if (existingUsername) {
      throw new Error(`El nombre de usuario "${username}" ya está registrado.`);
    }

    const existingNomina = await User.findOne({ where: { numero_nomina: nomina } });
    if (existingNomina) {
      throw new Error(`El número de nómina "${nomina}" ya pertenece al usuario ${existingNomina.first_name} ${existingNomina.last_name}.`);
    }

    const rawPassword = payload.password || 'Admin123!';
    const passwordHash = await bcrypt.hash(rawPassword, 10);

    const email = payload.email || `${username}@empresa.com`;
    const roleId = Number(payload.role_id) || 28; // Default: Operador de Telares (28)

    const newUser = await User.create({
      first_name: firstName,
      last_name: lastName,
      username,
      numero_nomina: nomina,
      telefono: payload.telefono || null,
      email,
      password: passwordHash,
      role_id: roleId,
      is_active: payload.is_active !== undefined ? Boolean(payload.is_active) : true,
    });

    return await User.findByPk(newUser.id, {
      include: [{ model: Role, as: 'role', include: [{ model: Area, as: 'area' }] }],
    });
  }

  /**
   * Actualizar datos de operador / supervisor de Telares
   */
  async updateTejidoOperator(id, payload) {
    const user = await User.findByPk(id, {
      include: [{ model: Role, as: 'role', include: [{ model: Area, as: 'area' }] }],
    });
    if (!user) throw new Error(`Operador ID ${id} no encontrado.`);

    const updates = {};
    if (payload.first_name !== undefined) updates.first_name = String(payload.first_name).trim();
    if (payload.last_name !== undefined) updates.last_name = String(payload.last_name).trim();
    if (payload.telefono !== undefined) updates.telefono = payload.telefono ? String(payload.telefono).trim() : null;
    if (payload.email !== undefined) updates.email = String(payload.email).trim().toLowerCase();
    if (payload.is_active !== undefined) updates.is_active = Boolean(payload.is_active);
    if (payload.role_id !== undefined) updates.role_id = Number(payload.role_id);

    if (payload.numero_nomina !== undefined) {
      const nomina = String(payload.numero_nomina).trim();
      if (nomina && nomina !== user.numero_nomina) {
        const existingNomina = await User.findOne({ where: { numero_nomina: nomina, id: { [Op.ne]: id } } });
        if (existingNomina) {
          throw new Error(`El número de nómina "${nomina}" ya está asignado a otro usuario.`);
        }
        updates.numero_nomina = nomina;
      }
    }

    if (payload.password) {
      updates.password = await bcrypt.hash(payload.password, 10);
    }

    await user.update(updates);
    return await User.findByPk(id, {
      include: [{ model: Role, as: 'role', include: [{ model: Area, as: 'area' }] }],
    });
  }

  /**
   * Desactivar o eliminar operador
   */
  async deleteTejidoOperator(id) {
    const user = await User.findByPk(id);
    if (!user) throw new Error(`Operador ID ${id} no encontrado.`);
    await user.update({ is_active: false });
    return { id: user.id, is_active: false, message: 'Operador desactivado exitosamente.' };
  }

  /**
   * Listar todos los telares con sus Racks Maestros activos, BOM actual y WIP interno de Creel (1800 bobinas)
   */
  async getLooms(includeInactive = false) {
    return await Loom.findAll({
      where: includeInactive ? {} : { is_active: true },
      include: [
        { model: Subarea, as: 'subarea', attributes: ['id', 'name', 'nomenclature'] },
        {
          model: PtiRack,
          as: 'warpRack',
          include: [{ model: PtiProduct, as: 'currentPtiProduct' }],
        },
        {
          model: PtiRack,
          as: 'weftRack',
          include: [{ model: PtiProduct, as: 'currentPtiProduct' }],
        },
        {
          model: ProductionBom,
          as: 'currentBom',
          include: [{ model: ProductionBomItem, as: 'items', include: ['ptiProduct'] }],
        },
        {
          model: LoomRun,
          as: 'runs',
          where: { status: 'EN_PROCESO' },
          required: false,
          include: [
            { model: ProductionBom, as: 'bom' },
            { model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'username', 'numero_nomina'] },
          ],
        },
      ],
      order: [
        [sequelize.literal('COALESCE("Loom"."loom_number", "Loom"."id")'), 'ASC'],
      ],
    });
  }

  /**
   * Listar recetas / BOMs de producción con especificaciones de tela
   */
  async getBoms(includeInactive = false) {
    const boms = await ProductionBom.findAll({
      where: includeInactive ? {} : { is_active: true },
      include: [
        { model: Subarea, as: 'subarea', attributes: ['id', 'name', 'nomenclature'], required: false },
        {
          model: ProductionBomItem,
          as: 'items',
          include: [
            { model: PtiProduct, as: 'ptiProduct' },
            { model: Material, as: 'material' },
          ],
        },
      ],
      order: [
        [sequelize.literal('COALESCE(ounces_yd2, 0)'), 'ASC'],
        ['id', 'ASC'],
      ],
    });
    return boms.map((bom) => ({ ...bom.toJSON(), catalog_qr_value: getTelaresPtiCatalogQr(bom) }));
  }

  /**
   * Crear o actualizar Telar (incluyendo número del 1 al 21, creel de 1800 bobinas y subárea)
   */
  async saveLoom(payload, id = null) {
    const t = await sequelize.transaction();
    try {
      let loom = id ? await Loom.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE }) : null;
      if (id && !loom) throw new Error(`Telar ID ${id} no encontrado.`);
      const code = String(payload.code ?? loom?.code ?? '').trim().toUpperCase();
      const name = String(payload.name ?? loom?.name ?? '').trim();
      if (!code || !name) throw new Error('El código y el nombre del telar son obligatorios.');

      const ptiIds = [...new Set((payload.supported_pti_types ?? loom?.supported_pti_types ?? []).map(Number))];
      if (ptiIds.some((value) => !Number.isInteger(value) || value <= 0)) throw new Error('La lista de PTI compatibles contiene un valor no válido.');
      if (ptiIds.length && (await PtiProduct.count({ where: { id: ptiIds }, transaction: t })) !== ptiIds.length) {
        throw new Error('Uno o más PTI compatibles no existen en el catálogo de Extrusión.');
      }

      const bomIds = [...new Set((payload.supported_bom_ids ?? loom?.supported_bom_ids ?? []).map(Number))];
      if (bomIds.some((value) => !Number.isInteger(value) || value <= 0)) throw new Error('La lista de rollos compatibles contiene un valor no válido.');
      if (bomIds.length && (await ProductionBom.count({ where: { id: bomIds }, transaction: t })) !== bomIds.length) {
        throw new Error('Uno o más rollos compatibles no existen en el catálogo de Telares.');
      }

      const loomNumber = payload.loom_number !== undefined
        ? (payload.loom_number ? Number(payload.loom_number) : null)
        : (loom?.loom_number ?? (parseInt(code.replace(/\D/g, ''), 10) || null));

      const requestedCreelCapacity = payload.creel_capacity_spools !== undefined
        ? (payload.creel_capacity_spools === null || payload.creel_capacity_spools === '' ? null : Number(payload.creel_capacity_spools))
        : (loom?.creel_capacity_spools == null ? null : Number(loom.creel_capacity_spools));

      const values = {
        code,
        name,
        loom_number: loomNumber,
        creel_capacity_spools: requestedCreelCapacity ?? 1800,
        current_spools_count: Number(payload.current_spools_count ?? loom?.current_spools_count ?? 0),
        current_wip_kg: Number(payload.current_wip_kg ?? loom?.current_wip_kg ?? 0),
        model: payload.model ?? loom?.model ?? 'LOHIA LSL-6',
        type: payload.type ?? loom?.type ?? 'CIRCULAR',
        rpm: Number(payload.rpm ?? loom?.rpm ?? 120),
        status: payload.status ?? loom?.status ?? 'DISPONIBLE',
        specifications: payload.specifications ?? loom?.specifications ?? null,
        supported_pti_types: ptiIds,
        supported_bom_ids: bomIds,
        is_active: payload.is_active ?? loom?.is_active ?? true,
        subarea_id: payload.subarea_id === undefined ? (loom?.subarea_id ?? null) : (payload.subarea_id ? Number(payload.subarea_id) : null),
      };

      if (values.subarea_id === null) throw new Error('Selecciona si este telar pertenece a Rollo o a Banda.');
      const subarea = await Subarea.findOne({
          where: { id: values.subarea_id, is_active: true },
          include: [{ model: Area, where: { code: 'TELARES' }, required: true }],
          transaction: t,
      });
      if (!subarea) throw new Error('La subárea seleccionada no pertenece al área de Telares.');
      const isBandSubarea = /banda/i.test(subarea.name);
      if ((String(values.type).toUpperCase() === 'BANDA') !== isBandSubarea) throw new Error('El tipo del telar no corresponde a la subárea seleccionada.');
      if (requestedCreelCapacity == null && isBandSubarea) {
        throw new Error('Indica la capacidad individual de bobinas del WIP para este telar Banda.');
      }
      const creelCapacity = requestedCreelCapacity ?? 1800;
      if (!Number.isInteger(creelCapacity) || creelCapacity <= 0) throw new Error('La capacidad individual del WIP debe ser un número entero mayor a cero.');
      if (Number(values.current_spools_count || 0) > creelCapacity) throw new Error('La capacidad individual no puede ser menor que las bobinas que ya están cargadas en el telar.');
      values.creel_capacity_spools = creelCapacity;
      const selectedPtis = ptiIds.length ? await PtiProduct.findAll({ where: { id: ptiIds }, transaction: t }) : [];
      if (selectedPtis.some((pti) => getExpectedPtiTelaresRoute(pti) !== (isBandSubarea ? 'TELARES_BANDA' : 'TELARES_ROLLO'))) {
        throw new Error('Las bobinas PTI de la Extrusora 1 solo pueden configurarse en Tejido Banda; las demás extrusoras corresponden a Tejido Tela.');
      }
      const selectedBoms = bomIds.length ? await ProductionBom.findAll({ where: { id: bomIds }, transaction: t }) : [];
      if (selectedBoms.some((bom) => Number(bom.subarea_id || 0) !== Number(values.subarea_id))) {
        throw new Error('Las fichas PTI seleccionadas deben pertenecer a la misma subárea que el telar.');
      }
      if (!Number.isFinite(values.rpm) || values.rpm <= 0) throw new Error('La velocidad RPM debe ser mayor a cero.');
      if (loom) await loom.update(values, { transaction: t });
      else loom = await Loom.create(values, { transaction: t });
      await t.commit();
      return loom;
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }

  async deactivateLoom(id) {
    const loom = await Loom.findByPk(id);
    if (!loom) throw new Error(`Telar ID ${id} no encontrado.`);
    const activeRun = await LoomRun.findOne({ where: { loom_id: id, status: 'EN_PROCESO' } });
    if (activeRun) throw new Error(`No se puede desactivar ${loom.name}: tiene una corrida activa.`);
    await loom.update({ is_active: false, status: 'DETENIDO' });
    return { id: loom.id, is_active: false };
  }

  /**
   * Cargar bobinas desde un Carrito de Transporte / Rack de Extrusión hacia el Creel/Fileta interna del Telar (hasta 1,800 bobinas).
   * La modalidad vigente define si se admite transferencia parcial desde rack o transferencia íntegra desde carrito.
   * En ambos modos el débito del origen, el ingreso al WIP del telar y el movimiento de trazabilidad son atómicos.
   */

  async saveBom(payload, id = null, currentUser = null) {
    const t = await sequelize.transaction();
    try {
      let bom = id ? await ProductionBom.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE }) : null;
      if (id && !bom) throw new Error(`Rollo/BOM ID ${id} no encontrado.`);
      const code = String(payload.code ?? bom?.code ?? '').trim().toUpperCase();
      const name = String(payload.name ?? bom?.name ?? '').trim();
      const items = payload.items ?? (bom ? await ProductionBomItem.findAll({ where: { bom_id: bom.id }, transaction: t }) : []);
      if (!code || !name) throw new Error('El código y el nombre del rollo son obligatorios.');
      const isProvisional = payload.is_provisional ?? bom?.is_provisional ?? false;
      const productKind = String(payload.product_kind ?? bom?.product_kind ?? 'ROLLO_TELA').trim().toUpperCase();
      if (!Array.isArray(items) || (!items.length && !isProvisional)) throw new Error('Agrega al menos un PTI de Extrusión o marca la ficha como provisional mientras se confirma su relación de consumo.');

      const routeSource = payload.default_route ?? bom?.default_route;
      if (!routeSource || (Array.isArray(routeSource) && routeSource.length === 0)) {
        throw Object.assign(new Error('Selecciona explícitamente la ruta autorizada para esta ficha.'), { statusCode: 400, code: 'PRODUCTION_ROUTE_REQUIRED' });
      }
      const route = this.normalizeProductionRoute(routeSource, productKind);
      const allowedRouteSources = payload.allowed_routes ?? bom?.allowed_routes ?? [route];
      if (!Array.isArray(allowedRouteSources) || allowedRouteSources.length === 0) {
        throw Object.assign(new Error('Autoriza al menos una ruta para esta ficha técnica.'), { statusCode: 400, code: 'ALLOWED_ROUTES_REQUIRED' });
      }
      const allowedRoutes = allowedRouteSources.map((allowedRoute) => this.normalizeProductionRoute(allowedRoute, productKind));
      assertRouteAllowedByCatalog(route, allowedRoutes);

      const ounces = payload.ounces_yd2 !== undefined && payload.ounces_yd2 !== ''
        ? Number(payload.ounces_yd2)
        : (bom?.ounces_yd2 ? Number(bom.ounces_yd2) : null);

      const weftDenierStr = String(payload.weft_denier ?? bom?.weft_denier ?? '').trim();
      const warpDenierStr = String(payload.warp_denier ?? bom?.warp_denier ?? '').trim();

      // RESTRICCIÓN TÉCNICA ESTRICTA (PDF Pág 1):
      // "CONSIDERAR COMO RESTRICCIÓN PARA LAS TELAS TUBULARES O PLANAS DE 6.5 OZ A 8.0 OZ NO SE PUEDE EMPLEAR TRAMA NI URDIMBRE DENIER 1800"
      const restrictDenier1800 = ounces !== null && ounces >= 6.5 && ounces <= 8.0;
      if (restrictDenier1800) {
        if (weftDenierStr.includes('1800')) {
          throw new Error('Restricción técnica: Para telas de 6.5 oz a 8.0 oz NO se puede emplear TRAMA de denier 1800.');
        }
        if (warpDenierStr.includes('1800')) {
          throw new Error('Restricción técnica: Para telas de 6.5 oz a 8.0 oz NO se puede emplear URDIMBRE de denier 1800.');
        }
      }

      const fabricType = String(payload.fabric_type ?? bom?.fabric_type ?? 'TUBULAR').trim().toUpperCase();
      const requestedTapeColor = payload.tape_color !== undefined
        ? String(payload.tape_color || 'N/A').trim().toUpperCase()
        : (fabricType === 'PLANA' ? 'N/A' : String(bom?.tape_color || 'N/A').trim().toUpperCase());
      if (productKind === 'ROLLO_TELA' && fabricType === 'PLANA' && requestedTapeColor !== 'N/A') {
        throw new Error('Restricción técnica (PDF Pág. 1): Todas las telas planas NO llevan cinta de identificación (debe ser N/A).');
      }

      const telaresArea = await Area.findOne({ where: { code: 'TELARES' }, transaction: t });
      const subareaId = payload.subarea_id === '' || payload.subarea_id === null || payload.subarea_id === undefined
        ? (bom?.subarea_id ?? null) : Number(payload.subarea_id);
      const outputSubarea = telaresArea && subareaId
        ? await Subarea.findOne({ where: { id: subareaId, area_id: telaresArea.id, is_active: true }, transaction: t })
        : null;
      if (!outputSubarea) throw new Error('Selecciona una subárea activa de Telares para esta ficha.');
      const isBandSubarea = /banda/i.test(outputSubarea.name);

      const normalizedItems = [];
      for (const item of items) {
        const ptiId = Number(item.pti_product_id);
        const pti = ptiId > 0 ? await PtiProduct.findByPk(ptiId, { transaction: t }) : null;
        if (!pti || !pti.is_active) throw new Error('Cada componente debe ser un PTI activo del catálogo de Extrusión.');
        if (getExpectedPtiTelaresRoute(pti) !== (isBandSubarea ? 'TELARES_BANDA' : 'TELARES_ROLLO')) {
          throw new Error(`El PTI ${pti.code} no corresponde a ${isBandSubarea ? 'Telares Banda (Extrusora 1)' : 'Telares Rollo (Extrusoras 2, 4, 5 o dinámicas)'}.`);
        }

        // Validar denier del PTI según restricción
        if (restrictDenier1800 && Number(pti.denier) === 1800) {
          throw new Error(`Restricción técnica violada: El PTI '${pti.code}' tiene denier 1800, el cual está estrictamente prohibido para telas de 6.5 oz a 8.0 oz.`);
        }

        const role = String(item.role || '').trim().toUpperCase();
        if (!['URDIMBRE', 'TRAMA', 'AMBOS', 'REFUERZO'].includes(role)) throw new Error(`Rol de componente no válido para el PTI ${pti.code}.`);
        const ratio = Number(item.ratio_percentage ?? 0);
        const consumption = Number(item.consumption_g_per_m ?? 0);
        const consumptionPerMeter = item.consumption_per_meter === '' || item.consumption_per_meter === null || item.consumption_per_meter === undefined
          ? null
          : Number(item.consumption_per_meter);
        const consumptionPerMeterUnit = String(item.consumption_per_meter_unit || 'KG').toUpperCase();
        const requiredQuantity = item.required_quantity === '' || item.required_quantity === null || item.required_quantity === undefined
          ? null
          : Number(item.required_quantity);
        const requiredUnit = String(item.required_unit || 'KG').toUpperCase();
        if (!Number.isFinite(ratio) || ratio < 0 || ratio > 100 || !Number.isFinite(consumption) || consumption < 0 || (consumptionPerMeter !== null && (!Number.isFinite(consumptionPerMeter) || consumptionPerMeter < 0))) throw new Error(`Consumo o proporción no válida para ${pti.code}.`);
        if (requiredQuantity !== null && (!Number.isFinite(requiredQuantity) || requiredQuantity <= 0)) throw new Error(`La cantidad de PTI por salida debe ser mayor a cero para ${pti.code}.`);
        if (!['KG', 'PIEZAS'].includes(consumptionPerMeterUnit)) throw new Error('La unidad de consumo por metro debe ser KG o PIEZAS.');
        if (!isProvisional && requiredQuantity === null && consumption <= 0 && !(consumptionPerMeter > 0)) throw new Error(`Completa el consumo por metro o por base del PTI ${pti.code}, o marca la ficha como provisional.`);
        if (!['KG', 'PIEZAS'].includes(requiredUnit)) throw new Error('La unidad requerida debe ser KG o PIEZAS.');
        normalizedItems.push({
          pti_product_id: pti.id,
          role,
          ratio_percentage: ratio,
          consumption_g_per_m: consumption,
          consumption_per_meter: consumptionPerMeter,
          consumption_per_meter_unit: consumptionPerMeterUnit,
          required_quantity: requiredQuantity,
          required_unit: requiredUnit,
          notes: item.notes || null,
        });
      }

      // El supervisor no puede alterar costos o índices de transformación
      let costIndex = 1.0000;
      if (currentUser && isSupervisor(currentUser)) {
        costIndex = bom?.cost_transformation_index ? Number(bom.cost_transformation_index) : 1.0000;
      } else {
        costIndex = Number(payload.cost_transformation_index ?? bom?.cost_transformation_index ?? 1.0000);
      }
      if (!Number.isFinite(costIndex) || costIndex <= 0) {
        throw new Error('El índice de transformación de costo debe ser mayor a cero.');
      }

      const values = {
        code,
        name,
        description: payload.description ?? bom?.description ?? null,
        target_width_cm: Number(payload.target_width_cm ?? bom?.target_width_cm ?? 0),
        target_weight_g_per_m: Number(payload.target_weight_g_per_m ?? bom?.target_weight_g_per_m ?? 0),
        weight_conversion_width_m: payload.weight_conversion_width_m === '' || payload.weight_conversion_width_m === null
          ? null : Number(payload.weight_conversion_width_m ?? bom?.weight_conversion_width_m ?? 0) || null,
        weight_conversion_factor: payload.weight_conversion_factor === '' || payload.weight_conversion_factor === null
          ? null : Number(payload.weight_conversion_factor ?? bom?.weight_conversion_factor ?? 0) || null,
        warp_density: Number(payload.warp_density ?? bom?.warp_density ?? 0),
        weft_density: Number(payload.weft_density ?? bom?.weft_density ?? 0),
        output_product_name: String(payload.output_product_name ?? bom?.output_product_name ?? name).trim(),
        subarea_id: payload.subarea_id === '' || payload.subarea_id === null || payload.subarea_id === undefined
          ? (bom?.subarea_id ?? null) : Number(payload.subarea_id),
        product_kind: productKind,
        output_color: payload.output_color ?? bom?.output_color ?? null,
        output_width_value: payload.output_width_value === '' || payload.output_width_value === null
          ? null : Number(payload.output_width_value ?? bom?.output_width_value ?? 0) || null,
        output_width_unit: String(payload.output_width_unit ?? bom?.output_width_unit ?? 'CM').toUpperCase(),
        output_denier: payload.output_denier === '' || payload.output_denier === null
          ? null : Number(payload.output_denier ?? bom?.output_denier ?? 0) || null,
        tensile_strength_lb: payload.tensile_strength_lb === '' || payload.tensile_strength_lb === null
          ? null : Number(payload.tensile_strength_lb ?? bom?.tensile_strength_lb ?? 0) || null,
        units_per_pallet: payload.units_per_pallet === '' || payload.units_per_pallet === null
          ? null : Number(payload.units_per_pallet ?? bom?.units_per_pallet ?? 0) || null,
        packaging_type: payload.packaging_type ?? bom?.packaging_type ?? null,
        output_weight_kg: payload.output_weight_kg === '' || payload.output_weight_kg === null
          ? null : Number(payload.output_weight_kg ?? bom?.output_weight_kg ?? 0) || null,
        is_provisional: isProvisional,
        expected_output_quantity: Number(payload.expected_output_quantity ?? bom?.expected_output_quantity ?? 1),
        expected_output_unit: String(payload.expected_output_unit ?? bom?.expected_output_unit ?? 'ROLLO').toUpperCase(),
        standard_output_meters: payload.standard_output_meters === '' || payload.standard_output_meters === null
          ? null
          : Number(payload.standard_output_meters ?? bom?.standard_output_meters ?? 0) || null,
        default_route: route.map((stage) => String(stage).toUpperCase()),
        allowed_routes: allowedRoutes.map((allowedRoute) => allowedRoute.map((stage) => String(stage).toUpperCase())),
        ounces_yd2: ounces,
        fabric_type: fabricType,
        tape_color: fabricType === 'PLANA' ? 'N/A' : requestedTapeColor,
        tape_denier: fabricType === 'PLANA' || !payload.tape_denier ? null : Number(payload.tape_denier),
        tape_width_mm: fabricType === 'PLANA' || !payload.tape_width_mm ? null : Number(payload.tape_width_mm),
        weft_denier: weftDenierStr || null,
        warp_denier: warpDenierStr || null,
        cost_transformation_index: costIndex,
        general_considerations: payload.general_considerations ?? bom?.general_considerations ?? null,
        is_active: isProvisional ? false : (payload.is_active ?? bom?.is_active ?? true),
      };

      if (!Number.isFinite(values.target_width_cm) || values.target_width_cm <= 0 || !Number.isFinite(values.expected_output_quantity) || values.expected_output_quantity <= 0) {
        throw new Error('El ancho y la cantidad de salida deben ser mayores a cero.');
      }
      if (!['ROLLO_TELA', 'BANDA', 'CINTA'].includes(values.product_kind)) throw new Error('El tipo de producto PTI de Telares no es válido.');
      if (values.subarea_id) {
        if (Number(values.subarea_id) !== Number(outputSubarea.id)) throw new Error('La subárea de la ficha cambió durante la validación. Vuelve a intentarlo.');
        if (['BANDA', 'CINTA'].includes(values.product_kind) !== isBandSubarea) {
          throw new Error('El tipo de producto no corresponde a la subárea seleccionada (Rollo o Banda).');
        }
      }
      if (values.standard_output_meters !== null && (!Number.isFinite(values.standard_output_meters) || values.standard_output_meters <= 0)) {
        throw new Error('Los metros de referencia de salida deben ser mayores a cero.');
      }
      if (values.weight_conversion_width_m !== null && (!Number.isFinite(values.weight_conversion_width_m) || values.weight_conversion_width_m <= 0)) {
        throw new Error('El ancho Manga para conversión debe ser mayor a cero metros.');
      }
      if (values.weight_conversion_factor !== null && (!Number.isFinite(values.weight_conversion_factor) || values.weight_conversion_factor <= 0)) {
        throw new Error('El factor de capas de conversión debe ser mayor a cero.');
      }

      if (bom) {
        await bom.update(values, { transaction: t });
        await ProductionBomItem.destroy({ where: { bom_id: bom.id }, transaction: t });
      } else {
        bom = await ProductionBom.create(values, { transaction: t });
      }
      await ProductionBomItem.bulkCreate(normalizedItems.map((item) => ({ ...item, bom_id: bom.id })), { transaction: t });
      await t.commit();
      return await ProductionBom.findByPk(bom.id, {
        include: [{ model: ProductionBomItem, as: 'items', include: [{ model: PtiProduct, as: 'ptiProduct' }] }],
      });
    } catch (error) {
      await t.rollback();
      throw error;
    }
  }

  async deactivateBom(id) {
    const bom = await ProductionBom.findByPk(id);
    if (!bom) throw new Error(`Rollo/BOM ID ${id} no encontrado.`);
    const activeRun = await LoomRun.findOne({ where: { bom_id: id, status: 'EN_PROCESO' } });
    if (activeRun) throw new Error('No se puede desactivar el rollo: está vinculado a una corrida activa.');
    await bom.update({ is_active: false });
    return { id: bom.id, is_active: false };
  }

  /**
   * Asignar un Rack Maestro a un Telar (Urdimbre o Trama)
   */
}

const methods = {};
for (const key of Object.getOwnPropertyNames(TelaresCatalogService.prototype)) {
  if (key !== 'constructor') methods[key] = TelaresCatalogService.prototype[key];
}

module.exports = methods;
