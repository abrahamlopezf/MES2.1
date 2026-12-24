'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildScrapSummary, weighScrapLog } = require('./areaProcessScrap.service');

test('buildScrapSummary calcula totales, porcentaje de merma y pendientes de pesar en backend', () => {
  const summary = buildScrapSummary(
    [
      { good_meters: 950, scrap_meters: 50, good_weight_kg: 120.5, scrap_weight_kg: 6.25 },
      { good_meters: 900, scrap_meters: 100, good_weight_kg: 115, scrap_weight_kg: null },
    ],
    [
      { scrap_meters: 15.5, estimated_weight_kg: 2.1 },
    ],
  );

  assert.deepEqual(summary, {
    logs_count: 2,
    unweighed_count: 1,
    total_scrap_meters: 150,
    total_scrap_weight_kg: 6.25,
    total_good_meters: 1850,
    total_good_weight_kg: 235.5,
    scrap_percentage_by_meters: 7.5,
    telares_observations_count: 1,
    telares_defect_meters: 15.5,
    telares_defect_weight_kg: 2.1,
  });
});

test('buildScrapSummary devuelve ceros seguros cuando no existen registros', () => {
  const summary = buildScrapSummary([], []);
  assert.equal(summary.scrap_percentage_by_meters, 0);
  assert.equal(summary.unweighed_count, 0);
  assert.equal(summary.total_scrap_weight_kg, 0);
});

test('weighScrapLog rechaza ID o peso inválido antes de abrir transacción', async () => {
  await assert.rejects(
    () => weighScrapLog({ id: 0, areaCode: 'LAMINADO', scrap_weight_kg: 5, userId: 1 }),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    () => weighScrapLog({ id: 10, areaCode: 'GLOBO', scrap_weight_kg: -1, userId: 1 }),
    (err) => err.statusCode === 400,
  );
});
