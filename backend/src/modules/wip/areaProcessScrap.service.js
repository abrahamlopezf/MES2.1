'use strict';

const { sequelize, Area, AreaProcessScrapLog, AuditLog } = require('../../database/models');

const round = (n, decimals = 3) => Number(Number(n || 0).toFixed(decimals));

function buildScrapSummary(scrapLogs = [], telaresObservations = []) {
  let totalScrapMeters = 0;
  let totalScrapWeightKg = 0;
  let totalGoodMeters = 0;
  let totalGoodWeightKg = 0;
  let unweighedCount = 0;

  for (const log of scrapLogs) {
    totalScrapMeters += Number(log.scrap_meters || 0);
    totalGoodMeters += Number(log.good_meters || 0);
    totalGoodWeightKg += Number(log.good_weight_kg || 0);
    if (log.scrap_weight_kg == null) {
      unweighedCount += 1;
    } else {
      totalScrapWeightKg += Number(log.scrap_weight_kg || 0);
    }
  }

  let telaresDefectMeters = 0;
  let telaresDefectWeightKg = 0;
  for (const row of telaresObservations) {
    telaresDefectMeters += Number(row.scrap_meters || 0);
    telaresDefectWeightKg += Number(row.estimated_weight_kg || 0);
  }

  const totalProcessedMeters = totalGoodMeters + totalScrapMeters;
  const scrapPercentageByMeters = totalProcessedMeters > 0
    ? round((totalScrapMeters / totalProcessedMeters) * 100, 2)
    : 0;

  return {
    logs_count: scrapLogs.length,
    unweighed_count: unweighedCount,
    total_scrap_meters: round(totalScrapMeters, 2),
    total_scrap_weight_kg: round(totalScrapWeightKg, 3),
    total_good_meters: round(totalGoodMeters, 2),
    total_good_weight_kg: round(totalGoodWeightKg, 3),
    scrap_percentage_by_meters: scrapPercentageByMeters,
    telares_observations_count: telaresObservations.length,
    telares_defect_meters: round(telaresDefectMeters, 2),
    telares_defect_weight_kg: round(telaresDefectWeightKg, 3),
  };
}

async function weighScrapLog({ id, areaCode, scrap_weight_kg, reason, notes, userId }) {
  const numericId = Number(id);
  const weightKg = Number(scrap_weight_kg);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw Object.assign(new Error('Identificador de registro de merma inválido.'), { statusCode: 400 });
  }
  if (!Number.isFinite(weightKg) || weightKg < 0) {
    throw Object.assign(new Error('El peso de merma debe ser un número mayor o igual a 0 kg.'), { statusCode: 400 });
  }

  const normalizedAreaCode = String(areaCode || '').toUpperCase().trim();
  return sequelize.transaction(async (transaction) => {
    const area = await Area.findOne({ where: { code: normalizedAreaCode }, transaction });
    if (!area) {
      throw Object.assign(new Error(`El área ${normalizedAreaCode} no está configurada.`), { statusCode: 404 });
    }

    const log = await AreaProcessScrapLog.findOne({
      where: { id: numericId, area_id: area.id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!log) {
      throw Object.assign(new Error('Registro de merma no encontrado en esta área.'), { statusCode: 404 });
    }

    const beforeData = {
      scrap_weight_kg: log.scrap_weight_kg == null ? null : Number(log.scrap_weight_kg),
      reason: log.reason,
      notes: log.notes,
    };

    const nextReason = reason !== undefined && String(reason).trim() !== '' ? String(reason).trim().slice(0, 80) : log.reason;
    const nextNotes = notes !== undefined ? String(notes).trim() : log.notes;

    await log.update({
      scrap_weight_kg: round(weightKg, 3),
      reason: nextReason,
      notes: nextNotes,
    }, { transaction });

    await AuditLog.create({
      module: normalizedAreaCode,
      action: 'AREA_PROCESS_SCRAP_WEIGHED',
      entity_type: 'AREA_PROCESS_SCRAP_LOG',
      entity_id: String(log.id),
      user_id: userId || null,
      description: `Peso de merma actualizado en ${normalizedAreaCode} (registro #${log.id}): ${round(weightKg, 3)} kg.`,
      before_data: beforeData,
      after_data: {
        scrap_weight_kg: round(weightKg, 3),
        reason: nextReason,
        notes: nextNotes,
      },
    }, { transaction });

    return {
      id: Number(log.id),
      scrap_weight_kg: round(weightKg, 3),
      reason: nextReason,
      notes: nextNotes,
    };
  });
}

module.exports = {
  buildScrapSummary,
  weighScrapLog,
};
