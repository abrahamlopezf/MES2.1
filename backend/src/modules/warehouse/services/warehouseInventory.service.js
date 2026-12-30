'use strict';

const { Op } = require('sequelize');
const { prioritizeLegacyLots, getWholePackageAvailable } = require('../consumptionPackageAllocator');
const { getActiveEquivalentMaterialIdsByName } = require('../../materials/materialEquivalence');
const { sequelize, Inventory, Material, Lote, User, Ranking, MaterialUnit, MaterialConsumption } = require('../../../database/models');
const { throwHttpError, canViewCosts, getUserAreaId, isAdmin } = require('../../../shared/security/accessRules');
const inventoryDomainService = require('../inventoryDomain.service');
const {
  hideCostsUnlessAuthorized, getAreaInventoryScope, applyMaterialCatalogFilters, parseIntList, parseUuidList,
} = require('./warehouse.helpers');

const getInventory = async (query = {}, currentUser) => {
  const { material_id } = query;
  const requestedMaterialIds = parseIntList(query.material_ids);
  const allowCosts = canViewCosts(currentUser);
  const limit = Math.min(Number(query.limit) || 100, 1000);
  const offset = Math.max(0, Number(query.offset) || 0);
  // Lot balances are the stock that FIFO can actually fulfill. Reading the
  // aggregate Inventory snapshot here can show stock that the ODC service
  // cannot pick (or hide stock while its asynchronous reconciliation catches up).
  const conditions = ["m.is_active = true", "m.deleted_at IS NULL"];
  const replacements = {};

  if (material_id) {
    conditions.push('m.id = :materialId');
    replacements.materialId = material_id;
  }
  if (query.material_ids) {
    if (!requestedMaterialIds.length) conditions.push('1 = 0');
    else {
      conditions.push('m.id IN (:materialIds)');
      replacements.materialIds = requestedMaterialIds;
    }
  }

  // Targeted formula lookups must return the requested catalog rows even when
  // their own code has zero stock. That lets the backend attach stock held by
  // an equivalent same-name material code instead of dropping the formula's
  // canonical row before equivalence is resolved.
  if (!requestedMaterialIds.length) conditions.push('COALESCE(l.amount, 0) > 0');

  const tags = parseUuidList(query.tag);
  if (query.tag) {
    if (!tags.length) conditions.push('1 = 0');
    else conditions.push(`m.id IN (SELECT mt.material_id FROM material_tags mt JOIN tags t ON t.id = mt.tag_id WHERE t.uuid IN (${tags.map((_, index) => `:tag${index}`).join(', ')}))`);
    tags.forEach((tag, index) => { replacements[`tag${index}`] = tag; });
  }

  const families = parseUuidList(query.family);
  if (query.family) {
    if (!families.length) conditions.push('1 = 0');
    else conditions.push(`m.family_id IN (SELECT f.id FROM material_families f WHERE f.uuid IN (${families.map((_, index) => `:family${index}`).join(', ')}))`);
    families.forEach((family, index) => { replacements[`family${index}`] = family; });
  }

  const rankings = parseIntList(query.ranking);
  if (query.ranking) {
    if (!rankings.length) conditions.push('1 = 0');
    else conditions.push(`m.ranking_id IN (${rankings.map((_, index) => `:ranking${index}`).join(', ')})`);
    rankings.forEach((ranking, index) => { replacements[`ranking${index}`] = ranking; });
  }

  if (query.search) {
    conditions.push(`(
      m.name ILIKE :search OR m.internal_code ILIKE :search OR COALESCE(m.description, '') ILIKE :search
      OR m.id IN (SELECT l.material_id FROM lotes l LEFT JOIN qr_codes q ON l.qr_id = q.id WHERE l.folio ILIKE :search OR q.qr_code ILIKE :search)
    )`);
    replacements.search = `%${String(query.search).trim()}%`;
  }

  const fromAndWhere = `
    FROM materials m
    LEFT JOIN (
      SELECT material_id, SUM(available_amount) AS amount, MAX(updated_at) AS updated_at
      FROM lotes
      WHERE is_active = true AND available_amount > 0
      GROUP BY material_id
    ) l ON l.material_id = m.id
    WHERE ${conditions.join(' AND ')}
  `;
  const [rows] = await sequelize.query(`
    SELECT m.id AS material_id,
      COALESCE(l.amount, 0) AS warehouse_amount,
      0::numeric AS silo_stock_kg,
      COALESCE(l.amount, 0) AS amount,
      COALESCE((SELECT SUM(l.available_amount * l.unit_cost) FROM lotes l WHERE l.material_id = m.id AND l.is_active = true), 0) AS warehouse_value,
      0::numeric AS silo_value,
      COALESCE((SELECT SUM(l.available_amount * l.unit_cost) FROM lotes l WHERE l.material_id = m.id AND l.is_active = true), 0) AS total_value,
      l.updated_at AS updated_at
    ${fromAndWhere}
    ORDER BY l.updated_at DESC NULLS LAST, m.id
  `, { replacements });

  const materialIds = rows.map((row) => Number(row.material_id));
  const materialRows = materialIds.length ? await Material.findAll({
    where: { id: { [Op.in]: materialIds } },
    attributes: ['id', 'internal_code', 'name', 'description', 'base_unit_id'],
    include: [
      { model: Ranking, as: 'ranking', attributes: ['name', 'nomenclature'] },
      { model: MaterialUnit, as: 'base_unit', attributes: ['id', 'code'] }
    ]
  }) : [];
  const materialById = new Map(materialRows.map((material) => [Number(material.id), material]));
  const fifoPackagesByMaterial = new Map();
  if (String(query.include_fifo_packages || '').toLowerCase() === 'true' && materialIds.length > 0) {
    const fifoLots = await Lote.findAll({
      where: {
        material_id: { [Op.in]: materialIds },
        is_active: true,
        available_amount: { [Op.gt]: 0 },
      },
      attributes: ['id', 'material_id', 'available_amount', 'presentation_quantity', 'presentation_unit', 'created_at'],
      order: [['created_at', 'ASC'], ['id', 'ASC']],
      raw: true,
    });
    for (const lot of prioritizeLegacyLots(fifoLots)) {
      const materialId = Number(lot.material_id);
      const rows = fifoPackagesByMaterial.get(materialId) || [];
      rows.push({
        available_quantity: Number(lot.available_amount) || 0,
        presentation_quantity: lot.presentation_quantity == null ? null : Number(lot.presentation_quantity),
        presentation_unit: lot.presentation_unit || null,
        fifo_created_at: lot.created_at || null,
      });
      fifoPackagesByMaterial.set(materialId, rows);
    }
  }

  // ODC from a formula must see the full stock behind duplicate catalog rows
  // that share the same normalized material name. Keep inventory rows
  // separate for audit, while exposing the canonical group availability for
  // planning; the reservation service still allocates the actual FIFO lots.
  const equivalentInventoryById = new Map();
  if (requestedMaterialIds.length) {
    const equivalentGroups = new Map();
    for (const material of materialRows) {
      const materialId = Number(material.id);
      const equivalentIds = await getActiveEquivalentMaterialIdsByName(material);
      equivalentGroups.set(materialId, equivalentIds);
    }
    const allEquivalentIds = [...new Set([...equivalentGroups.values()].flat())];
    const equivalentLots = allEquivalentIds.length ? await Lote.findAll({
      where: { material_id: { [Op.in]: allEquivalentIds }, is_active: true, available_amount: { [Op.gt]: 0 } },
      attributes: ['id', 'material_id', 'available_amount', 'presentation_quantity', 'presentation_unit', 'created_at'],
      order: [['created_at', 'ASC'], ['id', 'ASC']],
      raw: true,
    }) : [];
    for (const [materialId, equivalentIds] of equivalentGroups) {
      const groupIdSet = new Set(equivalentIds.map(Number));
      const fifoLots = prioritizeLegacyLots(equivalentLots.filter((lot) => groupIdSet.has(Number(lot.material_id))));
      equivalentInventoryById.set(materialId, {
        equivalent_material_ids: equivalentIds,
        equivalent_available_amount: Number(fifoLots.reduce((sum, lot) => sum + Number(lot.available_amount || 0), 0).toFixed(3)),
        equivalent_fifo_packages: fifoLots.map((lot) => ({
          available_quantity: Number(lot.available_amount) || 0,
          presentation_quantity: lot.presentation_quantity == null ? null : Number(lot.presentation_quantity),
          presentation_unit: lot.presentation_unit || null,
          fifo_created_at: lot.created_at || null,
        })),
        equivalent_package_available_amount: getWholePackageAvailable(fifoLots),
      });
    }
  }

  const items = rows.map((row) => ({
      inventory_source: 'WAREHOUSE',
      material_id: Number(row.material_id),
      warehouse_amount: Number(row.warehouse_amount || 0),
      amount: Number(row.amount || 0),
      fifo_packages: fifoPackagesByMaterial.get(Number(row.material_id)) || [],
      ...(equivalentInventoryById.get(Number(row.material_id)) || {}),
      warehouse_value: allowCosts ? Number(row.warehouse_value || 0) : null,
      total_value: allowCosts ? Number(row.total_value || 0) : null,
      updated_at: row.updated_at,
      material: materialById.get(Number(row.material_id)) || null
    }));

  const { Silo, Tag, MaterialFamily } = require('../../../database/models');
  const silos = await Silo.findAll({
    where: { is_active: true, current_stock_kg: { [Op.gt]: 0 } },
    include: [
      { model: Material, as: 'material', required: false, include: [{ model: MaterialFamily, as: 'family', attributes: ['uuid'], required: false }] },
      { model: Tag, as: 'materialTag', attributes: ['id', 'uuid', 'name'], required: false }
    ]
  });
  const requestedTags = parseUuidList(query.tag);
  const tagIds = requestedTags.length
    ? new Set((await Tag.findAll({ where: { uuid: { [Op.in]: requestedTags } }, attributes: ['id'] })).map((tag) => Number(tag.id)))
    : null;
  for (const siloModel of silos) {
    const silo = siloModel.toJSON ? siloModel.toJSON() : siloModel;
    if (material_id && Number(silo.material_id) !== Number(material_id)) continue;
    if (query.material_ids && (!requestedMaterialIds.length || !requestedMaterialIds.includes(Number(silo.material_id)))) continue;
    if (query.tag && (!tagIds || !tagIds.has(Number(silo.material_tag_id)))) continue;
    if (query.family && (!families.length || !silo.material || !families.includes(String(silo.material.family?.uuid || '')))) continue;
    if (query.ranking && (!rankings.length || !rankings.includes(Number(silo.material?.ranking_id)))) continue;
    if (query.search) {
      const searchTerm = String(query.search).trim().toLocaleLowerCase();
      const searchable = [silo.code, silo.name, silo.current_lot_number, silo.material?.name, silo.material?.internal_code].filter(Boolean).join(' ').toLocaleLowerCase();
      if (!searchable.includes(searchTerm)) continue;
    }

    const siloStockKg = Number(silo.current_stock_kg || 0);
    const siloValue = Number((siloStockKg * Number(silo.unit_cost || 0)).toFixed(2));
    items.push({
      inventory_source: 'SILO',
      material_id: silo.material_id || null,
      silo_id: silo.id,
      silo_stock_kg: siloStockKg,
      warehouse_amount: 0,
      amount: siloStockKg,
      warehouse_value: allowCosts ? 0 : null,
      silo_value: allowCosts ? siloValue : null,
      total_value: allowCosts ? siloValue : null,
      updated_at: silo.updated_at || silo.updatedAt || null,
      silo: { id: silo.id, code: silo.code, name: silo.name, current_lot_number: silo.current_lot_number },
      material: {
        name: `Polipropileno a granel · ${silo.name}`,
        internal_code: silo.code,
        description: `Existencia bajo custodia de Almacén, consumida directamente desde el silo ${silo.code}.`,
        ranking: { name: 'Silos de PP', nomenclature: 'SILO' },
        base_unit: { code: 'KG' }
      }
    });
  }

  items.sort((a, b) => new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime());
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    limit,
    offset,
  };
};

const getAreaInventory = async (query = {}, currentUser) => {
  const { WipInventory, QrCode } = require('../../../database/models');
  
  const where = {
    amount: { [Op.gt]: 0 },
    ...getAreaInventoryScope(currentUser),
  };

  const limit = Math.min(Number(query.limit) || 100, 300);
  const offset = Number(query.offset) || 0;

  applyMaterialCatalogFilters(where, query);

  const result = await WipInventory.findAndCountAll({
    where,
    include: [
      {
        model: Material,
        as: 'material',
        attributes: ['id', 'internal_code', 'name', 'description'],
        include: [
          { model: Ranking, as: 'ranking', attributes: ['name', 'nomenclature'] },
          { model: MaterialUnit, as: 'base_unit', attributes: ['code'] }
        ]
      },
      {
        model: Lote,
        as: 'lote',
        attributes: canViewCosts(currentUser)
          ? ['id', 'folio', 'is_active', 'unit_cost']
          : ['id', 'folio', 'is_active']
      },
      {
        model: QrCode,
        as: 'qr_code',
        attributes: ['id', 'qr_code', 'status']
      }
    ],
    order: [['updated_at', 'DESC']],
    limit,
    offset,
  });

  return {
    items: result.rows,
    total: result.count,
    limit,
    offset,
  };
};

const getMaterialLotes = async (material_id, currentUser) => {
  if (!material_id) {
    throwHttpError('Falta el material_id', 400);
  }

  const { User, Location, Material, MaterialUnit, QrCode } = require('../../../database/models');
  const lotes = await Lote.findAll({
    where: { material_id },
    include: [
      { model: User, as: 'user', attributes: ['id', 'first_name', 'last_name'] },
      { model: Location, as: 'location', attributes: ['id', 'name', 'code'] },
      { model: QrCode, as: 'qr_code', attributes: ['id', 'qr_code', 'uuid'] },
      { 
        model: Material, 
        as: 'material', 
        attributes: ['id', 'name'],
        include: [{ model: MaterialUnit, as: 'base_unit', attributes: ['code'] }]
      }
    ],
    order: [['date_received', 'DESC']]
  });

  return hideCostsUnlessAuthorized(lotes, currentUser);
};


const getLoteDetails = async (id, currentUser) => {
  const { Material, User, Location, QrCode, TraceabilityEvent } = require('../../../database/models');
  
  const lote = await Lote.findByPk(id, {
    include: [
      { model: Material, as: 'material', attributes: ['id', 'internal_code', 'name'] },
      { model: User, as: 'user', attributes: ['id', 'first_name', 'last_name'] },
      { model: Location, as: 'location', attributes: ['id', 'name', 'code'] },
      { model: QrCode, as: 'qr_code', attributes: ['id', 'qr_code'] }
    ]
  });

  if (!lote) {
    throwHttpError('Lote no encontrado', 404);
  }

  // Get traceability events associated with this lote's QR
  let events = [];
  if (lote.qr_id) {
    events = await TraceabilityEvent.findAll({
      where: { qr_code_id: lote.qr_id },
      order: [['created_at', 'ASC']],
      include: [
        { model: User, as: 'user', attributes: ['id', 'first_name', 'last_name'] }
      ]
    });
  }

  // Get consumption events associated with this lote
  const { MaterialConsumptionItem, MaterialConsumption } = require('../../../database/models');
  const consumptions = await MaterialConsumption.findAll({
    include: [
      { 
        model: MaterialConsumptionItem, 
        as: 'items', 
        where: { lote_id: id },
        required: true
      },
      { model: User, as: 'user', attributes: ['id', 'first_name', 'last_name'] }
    ],
    order: [['created_at', 'ASC']]
  });

  return hideCostsUnlessAuthorized({
    lote,
    events,
    consumptions
  }, currentUser);
};

const changeLocation = async (payload, currentUser) => {
  const idsToProcess = payload.lote_ids ? payload.lote_ids : (payload.lote_id ? [payload.lote_id] : []);
  if (idsToProcess.length === 0 || !payload.new_location_id) {
    throwHttpError('Faltan datos para el cambio de localidad.', 400);
  }

  return await sequelize.transaction(async (t) => {
    const { Location, TraceabilityEvent, User, Role, Notification, Material } = require('../../../database/models');
    
    // Obtener localidades anteriores para el log
    const lotesActuales = await Lote.findAll({ where: { id: idsToProcess }, include: [{ model: Material, as: 'material' }], transaction: t });
    const oldLocationsMap = {};
    let materialName = 'Desconocido';
    lotesActuales.forEach(l => {
      oldLocationsMap[l.id] = l.location_id;
      if (l.material && l.material.name) materialName = l.material.name;
    });

    const result = await inventoryDomainService.changeLocation(payload, t);

    const newLocation = await Location.findByPk(payload.new_location_id, { transaction: t });
    const locationStr = newLocation ? `${newLocation.name} (${newLocation.code})` : `ID ${payload.new_location_id}`;

    // Crear eventos de trazabilidad
    for (const lote of result.lotes) {
      if (lote.qr_id) {
        await TraceabilityEvent.create({
          qr_code_id: lote.qr_id,
          event_type: 'CAMBIO_LOCALIDAD',
          entity_type: 'LOTE',
          entity_id: lote.id.toString(),
          performed_by: currentUser.id,
          notes: `Localidad actualizada a: ${locationStr}`,
          metadata: { old_location_id: oldLocationsMap[lote.id], new_location_id: payload.new_location_id }
        }, { transaction: t });
      }
    }

    // Crear notificación para admin_alm
    const adminAlms = await User.findAll({
      include: [{ model: Role, as: 'role', where: { code: 'ADMIN_ALM' } }],
      transaction: t
    });

    if (adminAlms.length > 0) {
      const message = `${result.lotes.length} lote(s) del material "${materialName}" fueron movidos a la localidad ${locationStr}.`;
      const notifications = adminAlms.map(admin => ({
        recipient_id: admin.id,
        type: 'SYSTEM_INFO',
        title: 'Cambio de Localidad',
        message: message,
      }));
      await Notification.bulkCreate(notifications, { transaction: t });
    }

    return result;
  });
};


const getActiveTipoBaja = async () => {
  const { TipoBaja } = require('../../../database/models');
  return TipoBaja.findAll({ where: { is_active: true }, order: [['id', 'ASC']] });
};

module.exports = {
  getInventory,
  getAreaInventory,
  getMaterialLotes,
  getLoteDetails,
  changeLocation,
  getActiveTipoBaja,
};
