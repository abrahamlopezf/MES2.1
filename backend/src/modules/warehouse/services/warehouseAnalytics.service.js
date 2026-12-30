'use strict';

const { Op } = require('sequelize');
const { prioritizeLegacyLots, getWholePackageAvailable } = require('../consumptionPackageAllocator');
const { getActiveEquivalentMaterialIdsByName } = require('../../materials/materialEquivalence');
const { sequelize, Inventory, Material, Lote, User, Ranking, MaterialUnit, MaterialConsumption } = require('../../../database/models');
const { throwHttpError, canViewCosts, getUserAreaId, isAdmin } = require('../../../shared/security/accessRules');
const inventoryDomainService = require('../inventoryDomain.service');
const { hideCostsUnlessAuthorized, getAreaInventoryScope, applyMaterialCatalogFilters } = require('./warehouse.helpers');

const getDashboardMetrics = async (user) => {
  const { sequelize, Inventory, Material, InventoryMovement, Lote } = require('../../../database/models');
  const allowCosts = canViewCosts(user);

  // Financieros
  const [invValueResult] = await sequelize.query(`
    SELECT SUM(available_amount * unit_cost) as total_value 
    FROM lotes 
    WHERE is_active = true
  `);
  const inventoryValue = parseFloat(invValueResult[0]?.total_value || 0);

  const [silosValResult] = await sequelize.query(`
    SELECT COALESCE(SUM(current_stock_kg * unit_cost), 0) as silos_value,
           COALESCE(SUM(current_stock_kg), 0) as silos_stock
    FROM silos 
    WHERE is_active = true
  `);
  const silosValue = parseFloat(silosValResult[0]?.silos_value || 0);
  const silosStockKg = parseFloat(silosValResult[0]?.silos_stock || 0);
  const totalInventoryValue = Number((inventoryValue + silosValue).toFixed(2));
  const [stockMaterialCountResult] = await sequelize.query(`
    SELECT COUNT(DISTINCT material_id) AS count
    FROM (
      SELECT material_id FROM lotes WHERE is_active = true AND available_amount > 0
      UNION
      SELECT material_id FROM silos WHERE is_active = true AND current_stock_kg > 0 AND material_id IS NOT NULL
    ) active_stock
  `);
  const materialsWithStockCount = Number(stockMaterialCountResult[0]?.count || 0);

  const [lossBreakdownResult] = await sequelize.query(`
    SELECT 
      SUM(CASE WHEN type = 'MERMA' THEN COALESCE(NULLIF(total_cost, 0), ABS(quantity_change) * COALESCE(unit_cost, 0)) ELSE 0 END) as merma_loss,
      SUM(CASE WHEN type = 'SCRAP' THEN COALESCE(NULLIF(total_cost, 0), ABS(quantity_change) * COALESCE(unit_cost, 0)) ELSE 0 END) as scrap_loss,
      SUM(CASE WHEN type IN ('BAJA', 'DISPOSE') THEN COALESCE(NULLIF(total_cost, 0), ABS(quantity_change) * COALESCE(unit_cost, 0)) ELSE 0 END) as baja_loss,
      SUM(CASE WHEN type = 'MERMA' THEN ABS(quantity_change) ELSE 0 END) as merma_qty,
      SUM(CASE WHEN type = 'SCRAP' THEN ABS(quantity_change) ELSE 0 END) as scrap_qty,
      SUM(CASE WHEN type IN ('BAJA', 'DISPOSE') THEN ABS(quantity_change) ELSE 0 END) as baja_qty
    FROM inventory_movements 
    WHERE type IN ('MERMA', 'SCRAP', 'BAJA', 'DISPOSE')
  `);
  const mermaLoss = parseFloat(lossBreakdownResult[0]?.merma_loss || 0);
  const scrapLoss = parseFloat(lossBreakdownResult[0]?.scrap_loss || 0);
  const bajaLoss = parseFloat(lossBreakdownResult[0]?.baja_loss || 0);
  const lossValue = mermaLoss + scrapLoss + bajaLoss;

  const mermaQty = parseFloat(lossBreakdownResult[0]?.merma_qty || 0);
  const scrapQty = parseFloat(lossBreakdownResult[0]?.scrap_qty || 0);
  const bajaQty = parseFloat(lossBreakdownResult[0]?.baja_qty || 0);
  const totalLossQty = mermaQty + scrapQty + bajaQty;

  // 1. Total Entradas (Número de lotes recibidos reales)
  const entradasCount = await Lote.count();

  // 2. Bajas y Consumos (Número de transacciones)
  const bajasCount = await InventoryMovement.count({
    where: {
      type: {
        [sequelize.Sequelize.Op.in]: ['BAJA', 'DISPOSE', 'CONSUMPTION']
      }
    }
  });

  // 3. Merma / Scrap (Kilos totales)
  const mermaResult = await InventoryMovement.sum('quantity_change', {
    where: {
      type: {
        [sequelize.Sequelize.Op.in]: ['MERMA', 'SCRAP']
      }
    }
  });
  const mermaKg = Math.abs(parseFloat(mermaResult || 0));

  // 4. Materiales con Stock Bajo
  const inventoryItems = await Inventory.findAll({
    attributes: [
      'material_id',
      [sequelize.fn('SUM', sequelize.col('amount')), 'total_amount']
    ],
    include: [
      {
        model: Material,
        as: 'material',
        attributes: ['minimum_stock', 'reorder_point'],
      }
    ],
    group: ['material_id', 'material.id']
  });

  let stockBajoCount = 0;
  for (const item of inventoryItems) {
    const total = parseFloat(item.getDataValue('total_amount') || 0);
    const minStock = parseFloat(item.material?.minimum_stock || 0);
    const reorderPoint = parseFloat(item.material?.reorder_point || 0);
    // Rojo (<= minimo) o Amarillo (<= reorder)
    if ((minStock > 0 && total <= minStock) || (reorderPoint > 0 && total <= reorderPoint)) {
      stockBajoCount++;
    }
  }

  // Gráficas adaptativas: Combinando fechas de Lotes (Entradas) y Movimientos (Salidas)
  // Generamos un chartData con los últimos 7 días con datos agrupados por día
  const [chartDataResult] = await sequelize.query(`
    WITH RECURSIVE dates AS (
      SELECT CURRENT_DATE - INTERVAL '6 days' AS date
      UNION ALL
      SELECT date + INTERVAL '1 day'
      FROM dates
      WHERE date < CURRENT_DATE
    ),
    entradas AS (
      SELECT DATE(date_received) as date, COUNT(*) as count 
      FROM lotes 
      WHERE date_received >= CURRENT_DATE - INTERVAL '6 days'
      GROUP BY DATE(date_received)
    ),
    bajas AS (
      SELECT DATE(created_at) as date, COUNT(*) as count 
      FROM inventory_movements 
      WHERE created_at >= CURRENT_DATE - INTERVAL '6 days' 
        AND type IN ('BAJA', 'DISPOSE', 'MERMA', 'SCRAP')
      GROUP BY DATE(created_at)
    )
    SELECT 
      to_char(d.date, 'DY') as date_label,
      COALESCE(e.count, 0) as entradas,
      COALESCE(b.count, 0) as bajas
    FROM dates d
    LEFT JOIN entradas e ON d.date = e.date
    LEFT JOIN bajas b ON d.date = b.date
    ORDER BY d.date ASC
  `);

  // Transform labels like 'mon' to 'Lun'
  const dayMap = { 'mon': 'Lun', 'tue': 'Mar', 'wed': 'Mié', 'thu': 'Jue', 'fri': 'Vie', 'sat': 'Sáb', 'sun': 'Dom' };
  const chartData = chartDataResult.map(row => ({
    date: dayMap[row.date_label?.toLowerCase().trim()] || row.date_label,
    entradas: parseInt(row.entradas, 10),
    bajas: parseInt(row.bajas, 10)
  }));

  // Consumos Data
  const [mermaDataResult] = await sequelize.query(`
    WITH RECURSIVE dates AS (
      SELECT CURRENT_DATE - INTERVAL '6 days' AS date
      UNION ALL
      SELECT date + INTERVAL '1 day'
      FROM dates
      WHERE date < CURRENT_DATE
    ),
    consumos AS (
      SELECT DATE(created_at) as date, SUM(ABS(quantity_change)) as total 
      FROM inventory_movements 
      WHERE created_at >= CURRENT_DATE - INTERVAL '6 days' 
        AND type IN ('CONSUMPTION', 'MERMA', 'SCRAP')
      GROUP BY DATE(created_at)
    )
    SELECT 
      to_char(d.date, 'DY') as date_label,
      COALESCE(c.total, 0) as consumos
    FROM dates d
    LEFT JOIN consumos c ON d.date = c.date
    ORDER BY d.date ASC
  `);

  const mermaData = mermaDataResult.map(row => ({
    date: dayMap[row.date_label?.toLowerCase().trim()] || row.date_label,
    merma: parseFloat(row.consumos)
  }));

  const [pieDataResult] = await sequelize.query(allowCosts ? `
    SELECT r.name, SUM(stock_value.value) as value
    FROM (
      SELECT m.ranking_id, SUM(l.available_amount * l.unit_cost) as value
      FROM lotes l JOIN materials m ON l.material_id = m.id
      WHERE l.is_active = true
      GROUP BY m.ranking_id
      UNION ALL
      SELECT m.ranking_id, SUM(s.current_stock_kg * s.unit_cost) as value
      FROM silos s JOIN materials m ON s.material_id = m.id
      WHERE s.is_active = true
      GROUP BY m.ranking_id
    ) stock_value
    JOIN rankings r ON stock_value.ranking_id = r.id
    GROUP BY r.name
  ` : `
    SELECT r.name, COUNT(DISTINCT stock_material.material_id) as value
    FROM (
      SELECT l.material_id FROM lotes l WHERE l.is_active = true AND l.available_amount > 0
      UNION
      SELECT s.material_id FROM silos s WHERE s.is_active = true AND s.current_stock_kg > 0 AND s.material_id IS NOT NULL
    ) stock_material
    JOIN materials m ON stock_material.material_id = m.id
    JOIN rankings r ON m.ranking_id = r.id
    GROUP BY r.name
  `);
  
  const pieData = pieDataResult.map(r => ({
    name: r.name,
    value: parseFloat(r.value || 0)
  })).filter(r => r.value > 0);

  return {
    totalEntradas: entradasCount || 0,
    bajasRegistradas: bajasCount || 0, // Number of transactions for bajas/consumptions
    materialesStockBajo: stockBajoCount,
    mermaRegistrada: Math.abs(mermaKg || 0),
    financial: {
      inventoryValue: allowCosts ? totalInventoryValue : null,
      totalInventoryValue: allowCosts ? totalInventoryValue : null,
      warehouseInventoryValue: allowCosts ? inventoryValue : null,
      silosValue: allowCosts ? silosValue : null,
      silosStockKg,
      lossValue: allowCosts ? lossValue : null,
      mermaLoss: allowCosts ? mermaLoss : null,
      scrapLoss: allowCosts ? scrapLoss : null,
      bajaLoss: allowCosts ? bajaLoss : null,
      mermaQty,
      scrapQty,
      bajaQty,
      totalLossQty
    },
    materialsWithStockCount,
    chartData,
    mermaData,
    pieData
  };
};


const getMermaScrapReport = async (currentUser) => {
  const { sequelize } = require('../../../database/models');

  const [movements] = await sequelize.query(`
    SELECT 
      im.type,
      i.material_id,
      m.internal_code,
      m.name as material_name,
      SUM(ABS(im.quantity_change)) as total_quantity,
      SUM(COALESCE(NULLIF(im.total_cost, 0), ABS(im.quantity_change) * COALESCE(im.unit_cost, 0))) as total_cost
    FROM inventory_movements im
    JOIN inventories i ON im.inventory_id = i.id
    JOIN materials m ON i.material_id = m.id
    WHERE im.type IN ('MERMA', 'SCRAP', 'DISPOSE', 'BAJA')
    GROUP BY im.type, i.material_id, m.internal_code, m.name
  `);

  const materialsMap = {};
  
  movements.forEach(row => {
    const matId = row.material_id;
    if (!materialsMap[matId]) {
      materialsMap[matId] = {
        material_id: matId,
        internal_code: row.internal_code,
        name: row.material_name,
        merma: 0,
        merma_cost: 0,
        scrap: 0,
        scrap_cost: 0,
        baja: 0,
        baja_cost: 0,
        total_loss_qty: 0,
        total_loss_cost: 0
      };
    }
    const qty = parseFloat(row.total_quantity || 0);
    const cost = parseFloat(row.total_cost || 0);

    if (row.type === 'MERMA') {
      materialsMap[matId].merma += qty;
      materialsMap[matId].merma_cost += cost;
    } else if (row.type === 'SCRAP') {
      materialsMap[matId].scrap += qty;
      materialsMap[matId].scrap_cost += cost;
    } else {
      materialsMap[matId].baja += qty;
      materialsMap[matId].baja_cost += cost;
    }
    materialsMap[matId].total_loss_qty += qty;
    materialsMap[matId].total_loss_cost += cost;
  });

  const materialsList = Object.values(materialsMap);

  return hideCostsUnlessAuthorized(materialsList, currentUser);
};

const getMermaScrapDetails = async (material_id, currentUser) => {
  const { InventoryMovement, Inventory, User } = require('../../../database/models');
  const { Op } = require('sequelize');

  const inventory = await Inventory.findOne({
    where: { material_id },
    attributes: ['id']
  });

  if (!inventory) return [];

  const movements = await InventoryMovement.findAll({
    where: {
      inventory_id: inventory.id,
      type: { [Op.in]: ['MERMA', 'SCRAP', 'DISPOSE', 'BAJA'] }
    },
    order: [['created_at', 'DESC']],
    raw: true
  });

  const userIds = [...new Set(movements.map(m => m.performed_by).filter(Boolean))];
  const users = await User.findAll({
    where: { id: { [Op.in]: userIds } },
    attributes: ['id', 'first_name', 'last_name'],
    raw: true
  });
  
  const userMap = {};
  users.forEach(u => userMap[u.id] = u);

  const result = movements.map(m => {
    const qty = Math.abs(Number(m.quantity_change || 0));
    const unitCost = Number(m.unit_cost || 0);
    const totalCost = Number(m.total_cost || (qty * unitCost));
    return {
      ...m,
      calculated_cost: totalCost,
      user: userMap[m.performed_by] || null
    };
  });

  return hideCostsUnlessAuthorized(result, currentUser);
};

const getLowStockReport = async () => {
  const { sequelize, Inventory, Material, MaterialFamily, MaterialCode, MaterialType, MaterialBrand, InventoryMovement } = require('../../../database/models');
  const { Op } = require('sequelize');

  const inventoryItems = await Inventory.findAll({
    attributes: [
      'material_id',
      [sequelize.fn('SUM', sequelize.col('amount')), 'total_amount']
    ],
    include: [
      {
        model: Material,
        as: 'material',
        attributes: ['id', 'name', 'minimum_stock', 'reorder_point', 'internal_code'],
        include: [
          { model: MaterialFamily, as: 'family', attributes: ['name'] },
          { model: MaterialCode, as: 'material_code', attributes: ['code'] },
          { model: MaterialType, as: 'type', attributes: ['name'] },
          { model: MaterialBrand, as: 'brand', attributes: ['name'] },
        ]
      }
    ],
    group: [
      'material_id', 
      'material.id', 
      'material->family.id', 
      'material->material_code.id',
      'material->type.id',
      'material->brand.id'
    ]
  });

  const lowStockItems = [];

  for (const item of inventoryItems) {
    const total = parseFloat(item.getDataValue('total_amount') || 0);
    const minStock = parseFloat(item.material?.minimum_stock || 0);
    const reorderPoint = parseFloat(item.material?.reorder_point || 0);
    
    // Check if it's yellow or red alert
    if ((minStock > 0 && total <= minStock) || (reorderPoint > 0 && total <= reorderPoint)) {
      // It is in low stock, calculate weekly consumption
      const materialId = item.material.id;
      
      const lastWeekDate = new Date();
      lastWeekDate.setDate(lastWeekDate.getDate() - 7);

      // Find all consumption in the last 7 days for this material's inventories
      const [consumptionResult] = await sequelize.query(`
        SELECT SUM(ABS(im.quantity_change)) as total_consumed
        FROM inventory_movements im
        INNER JOIN inventories i ON im.inventory_id = i.id
        WHERE i.material_id = :materialId
          AND im.type = 'CONSUMPTION'
          AND im.created_at >= :lastWeek
      `, {
        replacements: { materialId, lastWeek: lastWeekDate }
      });

      const weeklyConsumption = parseFloat(consumptionResult[0]?.total_consumed || 0);
      
      // Calculate amount to buy: (Weekly * 4 weeks) - current stock
      // If result is negative or less than minimum package, recommend at least enough to reach minimum_stock or 0 if they don't want any
      let toBuy = (weeklyConsumption * 4) - total;
      
      // If consumption is very low but it's under minimum stock, suggest buying at least enough to reach reorder point
      if (toBuy <= 0) {
        toBuy = Math.max(0, reorderPoint - total, minStock - total);
      }

      lowStockItems.push({
        material_id: materialId,
        familia_articulo: `${item.material.family?.name || ''} - ${item.material.material_code?.code || item.material.internal_code || ''}`,
        descripcion: item.material.name,
        tipo: item.material.type?.name || 'N/A',
        marca: item.material.brand?.name || 'N/A',
        stock_actual: total,
        estado: (minStock > 0 && total <= minStock) ? 'Rojo (Crítico)' : 'Amarillo (Alerta)',
        cantidad_a_comprar: Math.ceil(toBuy)
      });
    }
  }

  return lowStockItems;
};


module.exports = {
  getDashboardMetrics,
  getMermaScrapReport,
  getMermaScrapDetails,
  getLowStockReport,
};
