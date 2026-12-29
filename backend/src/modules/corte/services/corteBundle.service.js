'use strict';

const { randomUUID } = require('crypto');
const {
  sequelize,
  CorteBundle,
  CutPartSpec,
  BigBagModel,
  ViajeroRoll,
  ViajeroRoutingLog,
  QrCode,
  TraceableItem,
  TraceabilityMovement,
  Area,
  AreaProcessScrapLog,
  TelaresScrapObservation,
  User,
} = require('../../../database/models');
const { buildScrapSummary } = require('../../wip/areaProcessScrap.service');

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

class CorteBundleService {
  async getScrapSummary() {
    const corteArea = await Area.findOne({ where: { code: 'CORTE' } });
    if (!corteArea) throw httpError(500, 'No está configurada el área de Corte.');
    const [scrapLogs, telaresObservations] = await Promise.all([
      AreaProcessScrapLog.findAll({
        where: { area_id: corteArea.id },
        include: [
          { model: ViajeroRoll, as: 'roll', attributes: ['id', 'roll_code', 'qr_code'] },
          { model: User, as: 'recorder', attributes: ['id', 'first_name', 'last_name', 'username'] },
        ],
        order: [['created_at', 'DESC']],
        limit: 100,
      }),
      TelaresScrapObservation.findAll({
        where: { detecting_area_id: corteArea.id },
        include: [
          { model: ViajeroRoll, as: 'roll', attributes: ['id', 'roll_code', 'qr_code'] },
          { model: User, as: 'recorder', attributes: ['id', 'first_name', 'last_name', 'username'] },
        ],
        order: [['created_at', 'DESC']],
        limit: 100,
      }),
    ]);
    return {
      scrap_summary: buildScrapSummary(scrapLogs, telaresObservations),
      scrap_logs: scrapLogs,
      telares_scrap_observations: telaresObservations,
    };
  }

  async listBundles({ limit = 100, status = null } = {}) {
    const where = {};
    if (status) where.status = String(status).toUpperCase();
    let rows;
    try {
      rows = await CorteBundle.findAll({
        where,
        include: [
          { model: CutPartSpec, as: 'partSpec', attributes: ['id', 'code', 'name', 'part_category', 'is_universal', 'width_cm', 'length_cm'] },
          { model: BigBagModel, as: 'bigBagModel', attributes: ['id', 'code', 'name'] },
          { model: ViajeroRoll, as: 'sourceRoll', attributes: ['id', 'roll_code', 'qr_code', 'current_stage', 'meters'] },
          { model: User, as: 'operator', attributes: ['id', 'first_name', 'last_name', 'username'] },
        ],
        order: [['created_at', 'DESC']],
        limit: Math.min(Math.max(Number(limit) || 100, 1), 300),
      });
    } catch (error) {
      const code = error?.original?.code || error?.parent?.code || error?.code;
      if (code === '42P01') return [];
      throw error;
    }

    return rows.map((b) => ({
      id: b.id,
      bundle_code: b.bundle_code,
      qr_code: b.qr_code,
      pieces_count: Number(b.pieces_count),
      meters_consumed: Number(b.meters_consumed),
      weight_kg: b.weight_kg != null ? Number(b.weight_kg) : null,
      scrap_weight_kg: Number(b.scrap_weight_kg || 0),
      roll_remnant_meters: b.roll_remnant_meters != null ? Number(b.roll_remnant_meters) : null,
      status: b.status,
      shift_number: b.shift_number,
      notes: b.notes || null,
      created_at: b.created_at,
      is_universal_stock: !b.bigbag_model_id,
      part_spec: b.partSpec || null,
      bigbag_model: b.bigBagModel || null,
      source_roll: b.sourceRoll || null,
      operator: b.operator ? `${b.operator.first_name || ''} ${b.operator.last_name || ''}`.trim() || b.operator.username : '—',
    }));
  }

  async createBundle({
    sourceRollId,
    cutPartSpecId,
    bigbagModelId = null,
    virginQrCode,
    piecesCount,
    metersConsumed,
    weightKg = null,
    scrapWeightKg = 0,
    keepRollRemnant = true,
    shiftNumber = null,
    notes = null,
    operatorId,
  }) {
    const cleanQr = String(virginQrCode || '').trim().toUpperCase();
    if (!cleanQr) throw httpError(400, 'Escanea un QR virgen asignado a Corte para etiquetar el atado/paquete.');

    const pieces = Number(piecesCount);
    if (!Number.isInteger(pieces) || pieces < 1 || pieces > 50000) {
      throw httpError(400, 'La cantidad de piezas en el atado debe ser un entero >= 1.');
    }

    const meters = Number(metersConsumed);
    if (!Number.isFinite(meters) || meters <= 0) {
      throw httpError(400, 'Los metros consumidos del rollo deben ser mayores a 0.');
    }

    const scrap = Number(scrapWeightKg || 0);
    if (!Number.isFinite(scrap) || scrap < 0) {
      throw httpError(400, 'La merma/retazo (kg) debe ser un número >= 0.');
    }

    const weight = weightKg !== null && weightKg !== undefined && weightKg !== '' ? Number(weightKg) : null;
    if (weight !== null && (!Number.isFinite(weight) || weight <= 0)) {
      throw httpError(400, 'El peso del atado (kg) debe ser mayor a 0 si se captura.');
    }

    return sequelize.transaction(async (transaction) => {
      const corteArea = await Area.findOne({ where: { code: 'CORTE' }, transaction });
      if (!corteArea) throw httpError(500, 'No está configurada el área de Corte.');

      const roll = await ViajeroRoll.findByPk(Number(sourceRollId), {
        transaction,
        lock: { level: transaction.LOCK.UPDATE, of: ViajeroRoll },
      });
      if (!roll || !roll.is_active || roll.status !== 'DISPONIBLE') {
        throw httpError(409, 'El rollo origen no está disponible en WIP de Corte.');
      }

      const sourceQr = roll.virgin_qr_code_id
        ? await QrCode.findByPk(roll.virgin_qr_code_id, { transaction, lock: transaction.LOCK.UPDATE })
        : null;
      const sourceTraceable = sourceQr
        ? await TraceableItem.findOne({ where: { qr_code_id: sourceQr.id }, transaction, lock: transaction.LOCK.UPDATE })
        : null;

      if (sourceTraceable && Number(sourceTraceable.current_area_id) !== Number(corteArea.id)) {
        throw httpError(409, `El rollo ${roll.roll_code} no está bajo custodia de Corte.`);
      }

      const availableMeters = Number(roll.meters || 0);
      if (meters > availableMeters + 0.01) {
        throw httpError(409, `Metros consumidos (${meters} m) superan el saldo disponible del rollo (${availableMeters} m).`);
      }

      const partSpec = await CutPartSpec.findByPk(Number(cutPartSpecId), { transaction });
      if (!partSpec || !partSpec.is_active) {
        throw httpError(400, 'Selecciona una pieza de corte activa.');
      }

      let bigBagModel = null;
      if (bigbagModelId) {
        bigBagModel = await BigBagModel.findByPk(Number(bigbagModelId), { transaction });
        if (!bigBagModel || !bigBagModel.is_active) {
          throw httpError(400, 'El modelo BigBag seleccionado no está activo.');
        }
      }

      const qr = await QrCode.findOne({
        where: { qr_code: cleanQr },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!qr) throw httpError(404, `El QR ${cleanQr} no existe en el sistema.`);
      if (qr.status !== 'DISPONIBLE' && qr.status !== 'ENTREGADO') {
        throw httpError(409, `El QR ${cleanQr} ya fue utilizado o no está disponible (estado: ${qr.status}).`);
      }
      if (qr.current_area_id && Number(qr.current_area_id) !== Number(corteArea.id)) {
        throw httpError(409, `El QR ${cleanQr} pertenece a otra área; usa un QR virgen entregado a Corte.`);
      }

      const remnantMeters = Number(Math.max(0, availableMeters - meters).toFixed(2));
      const now = new Date();
      const tempCode = `ATD-${randomUUID().slice(0, 12)}`;

      const bundle = await CorteBundle.create({
        bundle_code: tempCode,
        qr_code: qr.qr_code,
        virgin_qr_code_id: qr.id,
        cut_part_spec_id: partSpec.id,
        bigbag_model_id: bigBagModel ? bigBagModel.id : null,
        source_roll_id: roll.id,
        pieces_count: pieces,
        meters_consumed: Number(meters.toFixed(2)),
        weight_kg: weight !== null ? Number(weight.toFixed(2)) : null,
        scrap_weight_kg: Number(scrap.toFixed(2)),
        roll_remnant_meters: keepRollRemnant ? remnantMeters : 0,
        status: 'DISPONIBLE',
        shift_number: shiftNumber ? Number(shiftNumber) : null,
        operator_id: operatorId,
        notes: String(notes || '').trim() || null,
        metadata: {
          source_roll_code: roll.roll_code,
          source_roll_qr: roll.qr_code,
          source_stage: roll.current_stage,
          is_universal_stock: !bigBagModel,
        },
      }, { transaction });

      const finalCode = `ATD-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${String(bundle.id).padStart(6, '0')}`;
      await bundle.update({ bundle_code: finalCode }, { transaction });

      await qr.update({
        status: 'EN_USO',
        current_area_id: corteArea.id,
        used_by: operatorId,
        used_at: now,
      }, { transaction });

      const bundleTraceable = await TraceableItem.create({
        qr_code_id: qr.id,
        item_type: 'ATADO_CORTE',
        product_name: `${partSpec.code} · ${partSpec.name} (${pieces} pzas)`,
        quantity_initial: pieces,
        quantity_current: pieces,
        unit: 'PZA',
        current_area_id: corteArea.id,
        status: 'DISPONIBLE',
        location: 'WIP de Corte (Atados)',
        created_by: operatorId,
        updated_by: operatorId,
        metadata: {
          bundle_id: bundle.id,
          bundle_code: finalCode,
          cut_part_spec_id: partSpec.id,
          bigbag_model_id: bigBagModel ? bigBagModel.id : null,
          source_roll_id: roll.id,
          source_roll_code: roll.roll_code,
          meters_consumed: Number(meters.toFixed(2)),
        },
      }, { transaction });

      await TraceabilityMovement.create({
        traceable_item_id: bundleTraceable.id,
        qr_code_id: qr.id,
        movement_type: 'PRODUCCION_CORTE',
        from_area_id: corteArea.id,
        to_area_id: corteArea.id,
        quantity: pieces,
        unit: 'PZA',
        balance_after: pieces,
        reference_folio: finalCode,
        notes: `Atado de ${pieces} pzas de ${partSpec.code} cortado desde rollo ${roll.roll_code} (${meters} m).`,
        metadata: {
          bundle_id: bundle.id,
          source_roll_id: roll.id,
          source_qr_code_id: sourceQr ? sourceQr.id : null,
          bigbag_model_code: bigBagModel ? bigBagModel.code : 'STOCK_UNIVERSAL',
        },
        performed_by: operatorId,
      }, { transaction });

      // Update source roll remnant or mark consumed
      const nextRollStatus = (!keepRollRemnant || remnantMeters <= 0) ? 'CONSUMIDO' : 'DISPONIBLE';
      await roll.update({
        meters: keepRollRemnant ? remnantMeters : 0,
        status: nextRollStatus,
      }, { transaction });

      if (sourceTraceable && nextRollStatus === 'CONSUMIDO') {
        await sourceTraceable.update({
          status: 'CONSUMIDO',
          quantity_current: 0,
          updated_by: operatorId,
        }, { transaction });
      }

      await ViajeroRoutingLog.create({
        viajero_roll_id: roll.id,
        from_stage: roll.current_stage,
        to_stage: 'CORTE',
        area_id: corteArea.id,
        operator_id: operatorId,
        action: nextRollStatus === 'CONSUMIDO' ? 'CONSUMO_TOTAL_CORTE' : 'CORTE_PARCIAL_REMANENTE',
        meters_in: availableMeters,
        meters_out: keepRollRemnant ? remnantMeters : 0,
        notes: `Generado atado ${finalCode} (${pieces} pzas de ${partSpec.code}). Remanente: ${keepRollRemnant ? remnantMeters : 0} m.`,
      }, { transaction });

      if (scrap > 0) {
        await AreaProcessScrapLog.create({
          area_id: corteArea.id,
          viajero_roll_id: roll.id,
          source_qr_code_id: sourceQr ? sourceQr.id : null,
          output_qr_code_id: qr.id,
          scrap_weight_kg: Number(scrap.toFixed(2)),
          reason: `Retazo/merma de corte en atado ${finalCode} (${partSpec.code})`,
          recorded_by: operatorId,
        }, { transaction });
      }

      return {
        id: bundle.id,
        bundle_code: finalCode,
        qr_code: qr.qr_code,
        pieces_count: pieces,
        meters_consumed: Number(meters.toFixed(2)),
        roll_remnant_meters: keepRollRemnant ? remnantMeters : 0,
        source_roll_status: nextRollStatus,
        scrap_weight_kg: Number(scrap.toFixed(2)),
        is_universal_stock: !bigBagModel,
        message: `Atado ${finalCode} (${pieces} pzas) etiquetado con QR ${qr.qr_code}. Remanente del rollo: ${keepRollRemnant ? remnantMeters : 0} m.`,
      };
    });
  }
}

module.exports = new CorteBundleService();
