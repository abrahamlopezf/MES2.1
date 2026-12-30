'use strict';

const { Op } = require('sequelize');
const {
  sequelize,
  Area,
  Subarea,
  Extruder,
  Formula,
  PtiProduct,
  PtiRack,
  ExtruderQueue,
  ProcessPreparation,
  ProcessFormula,
  Loom,
  ProductionBom,
  LoomPtiWip,
  LoomRun,
  ViajeroRoll,
  ViajeroRoutingLog,
  QrCode,
  TraceableItem,
  TraceabilityMovement,
  AuditLog,
} = require('../../database/models');
const { isClientFormulaAllowedOnMachine } = require('../extrusion/services/formulaMachinePolicy');
const { normalizeProductionRoute, calculateFabricWeightKg } = require('../telares/productionRules');
const { decryptQrData } = require('../../shared/utils/crypto.utils');

const GLOBAL_ADMIN_ROLES = new Set(['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN']);
const EXTRUSION_SYNC_ROLES = new Set(['ADMIN_EXT', 'ADMIN_EXTRUSION', 'SUPERVISOR_EXT', 'SUPERVISOR_EXTRUSION']);
const TELARES_SYNC_ROLES = new Set(['ADMIN_TELARES', 'ADMIN_TEL', 'SUPERVISOR_TELARES', 'SUPERVISOR_TEL']);
const ROLL_AREA_SYNC_ROLES = new Set(['ADMIN_LAMINADO', 'SUPERVISOR_LAMINADO', 'ADMIN_GLOBO', 'SUPERVISOR_GLOBO']);

const getRoleCode = (user) => String(
  typeof user?.role === 'string' ? user.role : (user?.role?.code || user?.role?.name || '')
).toUpperCase().trim();

const getAllowedTabsForUser = (user) => {
  const roleCode = getRoleCode(user);
  if (GLOBAL_ADMIN_ROLES.has(roleCode)) {
    return ['pti-rack', 'extruder-run', 'loom-creel', 'viajero-roll'];
  }
  const tabs = new Set();
  if (EXTRUSION_SYNC_ROLES.has(roleCode)) {
    tabs.add('pti-rack');
    tabs.add('extruder-run');
  }
  if (TELARES_SYNC_ROLES.has(roleCode)) {
    tabs.add('pti-rack');
    tabs.add('loom-creel');
    tabs.add('viajero-roll');
  }
  if (ROLL_AREA_SYNC_ROLES.has(roleCode)) {
    tabs.add('viajero-roll');
  }
  return [...tabs];
};

const httpError = (message, statusCode = 400, code = 'PLANT_SYNC_VALIDATION_ERROR') => {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
};

const normalizeScannedQr = (raw) => {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('AGY:')) {
    try {
      const decrypted = decryptQrData(trimmed);
      try {
        const parsed = JSON.parse(decrypted);
        return String(parsed.code || parsed.qr_code || decrypted).trim();
      } catch {
        return String(decrypted).trim();
      }
    } catch {
      throw httpError('El código QR escaneado no es válido o no pudo descifrarse.', 400, 'INVALID_QR');
    }
  }
  return trimmed;
};

const claimOptionalVirginQr = async ({ rawQr, fallbackPrefix, targetStatus, areaId, userId, transaction }) => {
  const normalized = normalizeScannedQr(rawQr);
  if (!normalized) {
    return {
      qrRecord: null,
      codeValue: `${fallbackPrefix}-${Date.now()}`,
      isVirginQrBound: false,
    };
  }

  const qrRecord = await QrCode.findOne({
    where: { qr_code: normalized },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  if (!qrRecord) {
    throw httpError(`El QR "${normalized}" no existe en el sistema. Genera/imprime un QR virgen o deja el campo vacío para folio inicial.`, 404, 'QR_NOT_FOUND');
  }

  const reusableStatuses = new Set(['UNASSIGNED', 'ASSIGNED', 'VIRGEN', 'GENERATED', 'AVAILABLE', 'ASIGNADO_AREA', 'DISPONIBLE']);
  if (!reusableStatuses.has(String(qrRecord.status || '').toUpperCase())) {
    throw httpError(`El QR "${normalized}" ya está en uso (estado: ${qrRecord.status}). Escanea un QR virgen disponible.`, 409, 'QR_ALREADY_USED');
  }

  await qrRecord.update({
    status: targetStatus === 'IN_WIP' ? 'ACTIVE' : targetStatus,
    assigned_area_id: areaId || qrRecord.assigned_area_id,
    current_area_id: areaId || qrRecord.current_area_id,
    used_by: userId || qrRecord.used_by,
    used_at: new Date(),
    is_active: true,
  }, { transaction });

  return {
    qrRecord,
    codeValue: qrRecord.qr_code,
    isVirginQrBound: true,
  };
};

class PlantSyncService {
  getAllowedTabsForUser(user) {
    return getAllowedTabsForUser(user);
  }

  async getCatalogs(user) {
    const allowedTabs = getAllowedTabsForUser(user);
    if (!allowedTabs.length) {
      throw httpError('Tu rol no tiene acceso a la sincronización inicial de planta.', 403, 'FORBIDDEN');
    }

    const [extruders, formulas, ptiProducts, emptyRacks, subareas, looms, boms] = await Promise.all([
      Extruder.findAll({
        where: { is_active: true },
        order: [['id', 'ASC']],
        attributes: ['id', 'code', 'name', 'status'],
      }),
      Formula.findAll({
        where: { is_active: true },
        order: [['code', 'ASC']],
        attributes: ['id', 'code', 'name', 'allowed_extruders', 'extruder_assignment_mode'],
      }),
      PtiProduct.findAll({
        where: { is_active: true },
        order: [['code', 'ASC']],
        attributes: ['id', 'code', 'name', 'color', 'denier', 'tape_width_mm', 'net_unit_weight_kg', 'formula_id', 'extrusion_machine_id'],
      }),
      PtiRack.findAll({
        where: { status: 'VACIO' },
        order: [['rack_code', 'ASC']],
        attributes: ['id', 'rack_code', 'qr_code', 'max_capacity', 'container_type', 'location_name'],
      }),
      Subarea.findAll({
        where: { is_active: true },
        order: [['name', 'ASC']],
        attributes: ['id', 'nomenclature', 'name', 'area_id'],
      }),
      Loom.findAll({
        where: { is_active: true },
        order: [['code', 'ASC']],
        attributes: ['id', 'code', 'name', 'status', 'subarea_id', 'current_bom_id'],
      }),
      ProductionBom.findAll({
        where: { is_active: true },
        order: [['code', 'ASC']],
        attributes: ['id', 'code', 'name', 'product_kind', 'target_width_cm', 'ounces_yd2', 'target_weight_g_per_m', 'subarea_id'],
      }),
    ]);

    return {
      allowed_tabs: allowedTabs,
      extruders,
      formulas,
      pti_products: ptiProducts,
      empty_racks: emptyRacks,
      subareas,
      looms,
      boms,
    };
  }

  async syncPtiRack(payload, user) {
    const allowedTabs = getAllowedTabsForUser(user);
    if (!allowedTabs.includes('pti-rack')) {
      throw httpError('No tienes permiso para sincronizar racks PTI.', 403, 'FORBIDDEN');
    }

    const {
      rack_id = null,
      virgin_qr_code = null,
      container_type = 'RACK',
      pti_product_id,
      quantity_spools,
      net_weight_kg = null,
      max_capacity = 100,
      destination_subarea_id = null,
      destination_route = null,
      notes = '',
    } = payload || {};

    const qty = Number(quantity_spools);
    if (!pti_product_id || !Number.isFinite(qty) || qty <= 0) {
      throw httpError('Debes seleccionar un producto PTI y capturar una cantidad de bobinas mayor a 0.', 400);
    }

    const netKg = net_weight_kg != null && net_weight_kg !== '' ? Number(net_weight_kg) : null;
    if (netKg != null && (!Number.isFinite(netKg) || netKg <= 0)) {
      throw httpError('Si capturas peso neto, debe ser mayor a 0 kg.', 400);
    }

    return sequelize.transaction(async (transaction) => {
      const ptiProduct = await PtiProduct.findByPk(pti_product_id, { transaction });
      if (!ptiProduct || ptiProduct.is_active === false) {
        throw httpError('El producto PTI seleccionado no existe o está inactivo.', 404);
      }

      const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION' }, transaction });
      let rack;
      let claimed = { qrRecord: null, codeValue: null, isVirginQrBound: false };

      if (rack_id) {
        rack = await PtiRack.findByPk(rack_id, { transaction, lock: transaction.LOCK.UPDATE });
        if (!rack) throw httpError('El rack seleccionado no existe.', 404);
        if (Number(rack.current_quantity || 0) > 0) {
          throw httpError(`El rack ${rack.rack_code} ya tiene ${rack.current_quantity} bobinas. Selecciona un rack vacío o registra uno nuevo.`, 409);
        }
        claimed.codeValue = rack.qr_code;
      } else {
        claimed = await claimOptionalVirginQr({
          rawQr: virgin_qr_code,
          fallbackPrefix: container_type === 'CARRITO' ? 'INIT-CART' : 'INIT-RACK',
          targetStatus: 'IN_WIP',
          areaId: extrusionArea?.id || null,
          userId: user.id,
          transaction,
        });

        const capacity = Number(max_capacity) > 0 ? Number(max_capacity) : Math.max(100, qty);
        rack = await PtiRack.create({
          rack_code: claimed.codeValue.slice(0, 50),
          qr_code: claimed.codeValue,
          container_type: container_type === 'CARRITO' ? 'CARRITO' : 'RACK',
          max_capacity: capacity,
          status: 'VACIO',
          location_name: 'Sincronización Inicial de Planta',
        }, { transaction });
      }

      const effectiveCapacity = Math.max(Number(rack.max_capacity || 100), qty);
      const nextStatus = qty >= effectiveCapacity ? 'LLENO' : 'DISPONIBLE';
      const unitWeightKg = netKg != null
        ? Number((netKg / qty).toFixed(3))
        : (ptiProduct.net_unit_weight_kg ? Number(ptiProduct.net_unit_weight_kg) : null);

      await rack.update({
        current_pti_product_id: ptiProduct.id,
        current_pti_type_id: ptiProduct.material_id || null,
        current_quantity: qty,
        max_capacity: effectiveCapacity,
        status: nextStatus,
        custody_shift_session_id: null,
        destination_subarea_id: destination_subarea_id || null,
        destination_route: destination_route || null,
        unit_weight_kg: unitWeightKg,
        weighed_material_net_weight_kg: netKg,
        weighed_quantity_spools: netKg != null ? qty : null,
        weighed_at: netKg != null ? new Date() : null,
        weighed_by: netKg != null ? user.id : null,
      }, { transaction });

      if (claimed.qrRecord && extrusionArea) {
        const traceable = await TraceableItem.create({
          qr_code_id: claimed.qrRecord.id,
          item_type: 'INTERMEDIATE_PRODUCT',
          material_id: ptiProduct.material_id || null,
          product_name: ptiProduct.name,
          origin_area_id: extrusionArea.id,
          current_area_id: extrusionArea.id,
          quantity_initial: netKg != null ? netKg : qty,
          quantity_current: netKg != null ? netKg : qty,
          unit: netKg != null ? 'KG' : 'BOBINAS',
          status: 'DISPONIBLE',
          reference_folio: rack.rack_code,
          metadata: { source: 'PLANT_INITIAL_SYNC', entity: 'PTI_RACK', pti_product_id: ptiProduct.id },
          created_by: user.id,
        }, { transaction });

        await TraceabilityMovement.create({
          traceable_item_id: traceable.id,
          qr_code_id: claimed.qrRecord.id,
          movement_type: 'AJUSTE_ENTRADA',
          from_area_id: null,
          to_area_id: extrusionArea.id,
          quantity: netKg != null ? netKg : qty,
          unit: netKg != null ? 'KG' : 'BOBINAS',
          balance_after: netKg != null ? netKg : qty,
          reference_folio: rack.rack_code,
          performed_by: user.id,
          notes: notes || 'Carga inicial de rack PTI en piso (Arranque en Vivo).',
          metadata: { source: 'PLANT_INITIAL_SYNC', pti_product_id: ptiProduct.id, quantity_spools: qty, net_weight_kg: netKg },
        }, { transaction });
      }

      await AuditLog.create({
        module: 'PLANT_SYNC',
        action: 'PLANT_INITIAL_SYNC_PTI_RACK',
        entity_type: 'PTI_RACK',
        entity_id: String(rack.id),
        user_id: user.id,
        description: `Sincronización inicial de rack ${rack.rack_code} con ${qty} bobinas de ${ptiProduct.code}.`,
        after_data: { rack_id: rack.id, rack_code: rack.rack_code, pti_product_id: ptiProduct.id, quantity_spools: qty, net_weight_kg: netKg, status: nextStatus },
        metadata: { notes, virgin_qr_bound: claimed.isVirginQrBound },
      }, { transaction });

      return {
        rack,
        pti_product: { id: ptiProduct.id, code: ptiProduct.code, name: ptiProduct.name },
        virgin_qr_bound: claimed.isVirginQrBound,
      };
    });
  }

  async syncExtruderRun(payload, user) {
    const allowedTabs = getAllowedTabsForUser(user);
    if (!allowedTabs.includes('extruder-run')) {
      throw httpError('No tienes permiso para sincronizar corridas de Extrusión.', 403, 'FORBIDDEN');
    }

    const {
      extruder_id,
      formula_id,
      remaining_kg,
      output_pti_product_id = null,
      output_pti_color = null,
      virgin_qr_code = null,
      notes = '',
    } = payload || {};

    const kg = Number(remaining_kg);
    if (!extruder_id || !formula_id || !Number.isFinite(kg) || kg <= 0) {
      throw httpError('Debes seleccionar extrusora, fórmula y kilogramos remanentes mayores a 0.', 400);
    }

    return sequelize.transaction(async (transaction) => {
      const [extruder, formula] = await Promise.all([
        Extruder.findByPk(extruder_id, { transaction, lock: transaction.LOCK.UPDATE }),
        Formula.findByPk(formula_id, { transaction }),
      ]);
      if (!extruder || extruder.is_active === false) throw httpError('La extrusora seleccionada no existe o está inactiva.', 404);
      if (!formula || formula.is_active === false) throw httpError('La fórmula seleccionada no existe o está inactiva.', 404);

      if (!isClientFormulaAllowedOnMachine(formula.code, extruder)) {
        throw httpError(`La fórmula ${formula.code} no está autorizada para la máquina ${extruder.code}.`, 409, 'FORMULA_MACHINE_MISMATCH');
      }

      const activeQueue = await ExtruderQueue.findOne({
        where: { extruder_id: extruder.id, status: 'ACTIVA' },
        transaction,
      });
      if (activeQueue) {
        throw httpError(`La extrusora ${extruder.code} ya tiene una corrida ACTIVA (cola #${activeQueue.id}).`, 409, 'EXTRUDER_ALREADY_ACTIVE');
      }

      let outputPti = null;
      if (output_pti_product_id) {
        outputPti = await PtiProduct.findByPk(output_pti_product_id, { transaction });
        if (!outputPti) throw httpError('El producto PTI de salida seleccionado no existe.', 404);
      }

      const extrusionArea = await Area.findOne({ where: { code: 'EXTRUSION' }, transaction });
      const claimed = await claimOptionalVirginQr({
        rawQr: virgin_qr_code,
        fallbackPrefix: `INIT-${extruder.code}`,
        targetStatus: 'IN_WIP',
        areaId: extrusionArea?.id || null,
        userId: user.id,
        transaction,
      });

      let processFormula = await ProcessFormula.findOne({
        where: { code: formula.code },
        transaction,
      });
      if (!processFormula) {
        processFormula = await ProcessFormula.findOne({
          where: { is_active: true },
          order: [['id', 'ASC']],
          transaction,
        });
      }

      let preparation = null;
      if (processFormula) {
        preparation = await ProcessPreparation.create({
          folio: claimed.codeValue.slice(0, 80),
          formula_id: processFormula.id,
          prepared_by: user.id,
          total_weight: kg,
          status: 'EN_EXTRUSORA',
          notes: `[ARRANQUE_INICIAL_PLANTA] ${notes || `Sincronización en vivo en ${extruder.code}`}`.trim(),
        }, { transaction });
      }

      const queue = await ExtruderQueue.create({
        extruder_id: extruder.id,
        consumption_order_qr_id: claimed.codeValue,
        formula_id: formula.id,
        process_preparation_id: preparation?.id || null,
        mixture_balance_initial_kg: kg,
        output_pti_product_id: outputPti?.id || null,
        output_pti_color: output_pti_color || outputPti?.color || formula.color || null,
        priority: 1,
        status: 'ACTIVA',
        is_silo_kit: false,
        notes: `[ARRANQUE_INICIAL_PLANTA] ${notes || ''}`.trim(),
      }, { transaction });

      await AuditLog.create({
        module: 'PLANT_SYNC',
        action: 'PLANT_INITIAL_SYNC_EXTRUDER_RUN',
        entity_type: 'EXTRUDER_QUEUE',
        entity_id: String(queue.id),
        user_id: user.id,
        description: `Sincronización inicial en ${extruder.code}: fórmula ${formula.code}, remanente ${kg} kg.`,
        after_data: { queue_id: queue.id, extruder_id: extruder.id, formula_id: formula.id, remaining_kg: kg, qr_code: claimed.codeValue },
        metadata: { notes, virgin_qr_bound: claimed.isVirginQrBound },
      }, { transaction });

      return {
        queue,
        extruder: { id: extruder.id, code: extruder.code, name: extruder.name },
        formula: { id: formula.id, code: formula.code, name: formula.name },
        virgin_qr_bound: claimed.isVirginQrBound,
      };
    });
  }

  async syncLoomCreel(payload, user) {
    const allowedTabs = getAllowedTabsForUser(user);
    if (!allowedTabs.includes('loom-creel')) {
      throw httpError('No tienes permiso para sincronizar filetas o corridas de Telares.', 403, 'FORBIDDEN');
    }

    const {
      loom_id,
      pti_product_id,
      quantity_spools,
      unit_weight_kg = null,
      location_type = 'LOOM',
      source_qr_code = null,
      open_run = false,
      bom_id = null,
      meters_planned = 1500,
      meters_produced = 0,
      shift = 'TURNO_1',
      notes = '',
    } = payload || {};

    const qty = Number(quantity_spools);
    if (!loom_id || !pti_product_id || !Number.isFinite(qty) || qty <= 0) {
      throw httpError('Debes seleccionar telar, producto PTI y cantidad de bobinas mayor a 0.', 400);
    }

    return sequelize.transaction(async (transaction) => {
      const [loom, ptiProduct] = await Promise.all([
        Loom.findByPk(loom_id, { transaction, lock: transaction.LOCK.UPDATE }),
        PtiProduct.findByPk(pti_product_id, { transaction }),
      ]);
      if (!loom || loom.is_active === false) throw httpError('El telar seleccionado no existe o está inactivo.', 404);
      if (!ptiProduct || ptiProduct.is_active === false) throw httpError('El producto PTI seleccionado no existe o está inactivo.', 404);

      const resolvedUnitWeight = unit_weight_kg != null && unit_weight_kg !== '' && Number(unit_weight_kg) > 0
        ? Number(unit_weight_kg)
        : (Number(ptiProduct.net_unit_weight_kg) > 0 ? Number(ptiProduct.net_unit_weight_kg) : 1);

      const normalizedLoc = String(location_type || 'LOOM').toUpperCase() === 'FLOOR' ? 'FLOOR' : 'LOOM';
      const wipItem = await LoomPtiWip.create({
        loom_id: normalizedLoc === 'LOOM' ? loom.id : null,
        pti_product_id: ptiProduct.id,
        destination_subarea_id: loom.subarea_id || null,
        source_qr_code: normalizeScannedQr(source_qr_code) || `INIT-CREEL-${loom.code}-${Date.now()}`,
        color_snapshot: ptiProduct.color || null,
        denier_snapshot: ptiProduct.denier || null,
        tape_width_mm_snapshot: ptiProduct.tape_width_mm || null,
        quantity_received_spools: qty,
        quantity_remaining_spools: qty,
        unit_weight_kg: resolvedUnitWeight,
        location_type: normalizedLoc,
        weight_source: 'ARRANQUE_INICIAL',
        received_by: user.id,
        received_at: new Date(),
      }, { transaction });

      let loomRun = null;
      if (open_run) {
        if (!bom_id) throw httpError('Para abrir la corrida en curso en el telar debes seleccionar su ficha/BOM.', 400);
        const bom = await ProductionBom.findByPk(bom_id, { transaction });
        if (!bom || bom.is_active === false) throw httpError('La ficha/BOM seleccionada no existe o está inactiva.', 404);

        const activeRun = await LoomRun.findOne({
          where: { loom_id: loom.id, status: 'EN_PROCESO' },
          transaction,
        });
        if (activeRun) {
          throw httpError(`El telar ${loom.code} ya tiene una corrida EN_PROCESO (${activeRun.folio}).`, 409, 'LOOM_RUN_ALREADY_ACTIVE');
        }

        const planned = Number(meters_planned) > 0 ? Number(meters_planned) : 1500;
        const produced = Number(meters_produced) >= 0 ? Number(meters_produced) : 0;

        loomRun = await LoomRun.create({
          folio: `INIT-RUN-${loom.code}-${Date.now()}`,
          loom_id: loom.id,
          bom_id: bom.id,
          operator_id: user.id,
          shift: String(shift || 'TURNO_1'),
          status: 'EN_PROCESO',
          meters_planned: planned,
          meters_produced: produced,
          started_at: new Date(),
          notes: `[ARRANQUE_INICIAL_PLANTA] ${notes || ''}`.trim(),
        }, { transaction });

        await loom.update({
          status: 'EN_PROCESO',
          current_bom_id: bom.id,
        }, { transaction });
      }

      await AuditLog.create({
        module: 'PLANT_SYNC',
        action: 'PLANT_INITIAL_SYNC_LOOM_CREEL',
        entity_type: 'LOOM_PTI_WIP',
        entity_id: String(wipItem.id),
        user_id: user.id,
        description: `Sincronización inicial en ${loom.code}: ${qty} bobinas de ${ptiProduct.code}${loomRun ? ` + corrida activa ${loomRun.folio}` : ''}.`,
        after_data: { wip_item_id: wipItem.id, loom_id: loom.id, pti_product_id: ptiProduct.id, quantity_spools: qty, loom_run_id: loomRun?.id || null },
        metadata: { notes },
      }, { transaction });

      return {
        wip_item: wipItem,
        loom_run: loomRun,
        loom: { id: loom.id, code: loom.code, name: loom.name },
      };
    });
  }

  async syncViajeroRoll(payload, user) {
    const allowedTabs = getAllowedTabsForUser(user);
    if (!allowedTabs.includes('viajero-roll')) {
      throw httpError('No tienes permiso para sincronizar rollos o bandas ya tejidos.', 403, 'FORBIDDEN');
    }

    const {
      loom_id,
      bom_id,
      meters,
      weight_kg = null,
      current_stage = 'TELARES',
      route = null,
      virgin_qr_code = null,
      notes = '',
    } = payload || {};

    const metersNum = Number(meters);
    if (!loom_id || !bom_id || !Number.isFinite(metersNum) || metersNum <= 0) {
      throw httpError('Debes seleccionar telar, ficha/BOM y metros mayores a 0.', 400);
    }

    const allowedStages = ['TELARES', 'LAMINADO', 'GLOBO', 'CORTE'];
    const stage = String(current_stage || 'TELARES').toUpperCase().trim();
    if (!allowedStages.includes(stage)) {
      throw httpError(`Etapa actual inválida (${stage}). Valores permitidos: ${allowedStages.join(', ')}.`, 400);
    }

    return sequelize.transaction(async (transaction) => {
      const [loom, bom] = await Promise.all([
        Loom.findByPk(loom_id, { transaction }),
        ProductionBom.findByPk(bom_id, { transaction }),
      ]);
      if (!loom || loom.is_active === false) throw httpError('El telar seleccionado no existe o está inactivo.', 404);
      if (!bom || bom.is_active === false) throw httpError('La ficha/BOM seleccionada no existe o está inactiva.', 404);

      const productKind = bom.product_kind || 'ROLLO_TELA';
      const defaultRoute = stage === 'TELARES'
        ? ['TELARES', 'CORTE']
        : (stage === 'CORTE' ? ['TELARES', 'CORTE'] : ['TELARES', stage, 'CORTE']);
      const normalizedRoute = normalizeProductionRoute(route && route.length ? route : defaultRoute, productKind);
      const stageIdx = normalizedRoute.indexOf(stage);
      const nextStage = stageIdx >= 0 && stageIdx + 1 < normalizedRoute.length
        ? normalizedRoute[stageIdx + 1]
        : 'COMPLETADO';

      const widthCm = Number(bom.target_width_cm) > 0 ? Number(bom.target_width_cm) : 100;
      const ouncesYd2 = Number(bom.ounces_yd2) > 0 ? Number(bom.ounces_yd2) : null;
      let resolvedWeightKg = weight_kg != null && weight_kg !== '' ? Number(weight_kg) : null;
      let grammageGPerM = Number(bom.target_weight_g_per_m) > 0 ? Number(bom.target_weight_g_per_m) : 0;

      if (resolvedWeightKg == null || !Number.isFinite(resolvedWeightKg) || resolvedWeightKg <= 0) {
        if (ouncesYd2 && widthCm) {
          const calc = calculateFabricWeightKg({
            meters: metersNum,
            widthMeters: widthCm / 100,
            ouncesYd2,
            layerFactor: String(bom.name || '').toUpperCase().includes('TUB') ? 2 : 1,
          });
          resolvedWeightKg = calc.weight_kg;
          grammageGPerM = calc.grams_per_meter;
        } else if (grammageGPerM > 0) {
          resolvedWeightKg = Number(((metersNum * grammageGPerM) / 1000).toFixed(2));
        } else {
          throw httpError('Captura el peso real en kg del rollo/banda (esta ficha no tiene gramaje/onzas para estimarlo).', 400);
        }
      } else if (grammageGPerM <= 0) {
        grammageGPerM = Number(((resolvedWeightKg * 1000) / metersNum).toFixed(2));
      }

      const targetArea = await Area.findOne({ where: { code: stage }, transaction });
      const claimed = await claimOptionalVirginQr({
        rawQr: virgin_qr_code,
        fallbackPrefix: `INIT-ROLL-${loom.code}`,
        targetStatus: 'IN_WIP',
        areaId: targetArea?.id || null,
        userId: user.id,
        transaction,
      });

      const roll = await ViajeroRoll.create({
        qr_code: claimed.codeValue,
        virgin_qr_code_id: claimed.qrRecord?.id || null,
        roll_code: claimed.codeValue,
        loom_id: loom.id,
        bom_id: bom.id,
        product_kind: productKind,
        output_product_name: bom.name,
        operator_id: user.id,
        meters: metersNum,
        weight_kg: resolvedWeightKg,
        width_cm: widthCm,
        grammage_g_per_m: grammageGPerM,
        ounces_yd2: ouncesYd2,
        route: normalizedRoute,
        current_stage: stage,
        next_allowed_stage: nextStage,
        stages_history: [{
          stage,
          action: 'PLANT_INITIAL_SYNC',
          at: new Date().toISOString(),
          by: user.id,
          notes: notes || 'Rollo/banda registrado en arranque inicial de planta.',
        }],
      }, { transaction });

      await ViajeroRoutingLog.create({
        viajero_roll_id: roll.id,
        from_stage: 'ARRANQUE_INICIAL',
        to_stage: stage,
        action: 'PLANT_INITIAL_SYNC',
        meters_out: metersNum,
        weight_out_kg: resolvedWeightKg,
        operator_id: user.id,
        area_id: targetArea?.id || null,
        notes: notes || 'Sincronización inicial de rollo/banda en piso.',
      }, { transaction });

      if (claimed.qrRecord && targetArea) {
        const traceable = await TraceableItem.create({
          qr_code_id: claimed.qrRecord.id,
          item_type: 'INTERMEDIATE_PRODUCT',
          product_name: bom.name,
          origin_area_id: targetArea.id,
          current_area_id: targetArea.id,
          quantity_initial: resolvedWeightKg,
          quantity_current: resolvedWeightKg,
          unit: 'KG',
          status: 'DISPONIBLE',
          reference_folio: roll.roll_code,
          metadata: { source: 'PLANT_INITIAL_SYNC', entity: 'VIAJERO_ROLL', roll_id: roll.id, bom_id: bom.id },
          created_by: user.id,
        }, { transaction });

        await TraceabilityMovement.create({
          traceable_item_id: traceable.id,
          qr_code_id: claimed.qrRecord.id,
          movement_type: 'GENERACION_INTERMEDIA',
          from_area_id: null,
          to_area_id: targetArea.id,
          quantity: resolvedWeightKg,
          unit: 'KG',
          balance_after: resolvedWeightKg,
          reference_folio: roll.roll_code,
          performed_by: user.id,
          notes: notes || 'Registro inicial de rollo/banda tejido en piso.',
          metadata: { source: 'PLANT_INITIAL_SYNC', roll_id: roll.id, meters: metersNum, stage },
        }, { transaction });
      }

      await AuditLog.create({
        module: 'PLANT_SYNC',
        action: 'PLANT_INITIAL_SYNC_VIAJERO_ROLL',
        entity_type: 'VIAJERO_ROLL',
        entity_id: String(roll.id),
        user_id: user.id,
        description: `Sincronización inicial de rollo ${roll.roll_code} (${metersNum} m, ${resolvedWeightKg} kg) en etapa ${stage}.`,
        after_data: { roll_id: roll.id, roll_code: roll.roll_code, meters: metersNum, weight_kg: resolvedWeightKg, current_stage: stage, next_allowed_stage: nextStage },
        metadata: { notes, virgin_qr_bound: claimed.isVirginQrBound },
      }, { transaction });

      return {
        roll,
        virgin_qr_bound: claimed.isVirginQrBound,
      };
    });
  }
}

module.exports = new PlantSyncService();
