'use strict';

const { Op } = require('sequelize');
const { MAX_OUTPUTS_PER_INPUT } = require('./rollTransformationOutputs');
const { WipInventory, Lote, Material, MaterialUnit, QrCode, TraceableItem, TraceabilityMovement } = require('../../database/models');
const { normalizeMaterialIdentityName, getActiveEquivalentMaterialIdsByName } = require('../materials/materialEquivalence');

const requirementsFor = (spec, meters, { consolidateEquivalentMaterials = false } = {}) => {
  const standardMeters = Number(spec.standard_output_meters || 0);
  if (!(standardMeters > 0)) {
    throw Object.assign(new Error(`La especificación ${spec.code} requiere metros estándar mayores a cero.`), { statusCode: 400 });
  }
  const wastePct = Number(spec.standard_waste_percentage || 0);
  if (!Number.isFinite(wastePct) || wastePct < 0 || !Number.isFinite(Number(meters)) || Number(meters) <= 0) {
    throw Object.assign(new Error(`La receta ${spec.code} contiene merma o metros inválidos.`), { statusCode: 400 });
  }
  const aggregated = new Map();
  for (const material of spec.materials || []) {
    if (String(material.unit || 'KG').toUpperCase() !== 'KG') {
      throw Object.assign(new Error(`El material ${material.material_id} debe tener su unidad de receta expresada en KG.`), { statusCode: 400 });
    }
    const quantity = Number(material.quantity || 0);
    if (!Number.isFinite(quantity) || quantity < 0) {
      throw Object.assign(new Error(`La cantidad del material ${material.material_id} en ${spec.code} es inválida.`), { statusCode: 400 });
    }
    const recipeMaterial = material.material || {};
    const materialName = recipeMaterial.name || 'Insumo';
    const familyId = Number(recipeMaterial.family_id) || null;
    const baseUnitId = recipeMaterial.base_unit_id == null ? null : Number(recipeMaterial.base_unit_id);
    const normalizedName = normalizeMaterialIdentityName(materialName);
    const identityKey = consolidateEquivalentMaterials && familyId && normalizedName
      ? `${familyId}:${baseUnitId ?? 'NULL'}:${normalizedName}`
      : `MATERIAL:${Number(material.material_id)}`;
    const item = aggregated.get(identityKey) || {
      material_id: Number(material.material_id),
      material_ids: [],
      family_id: familyId,
      base_unit_id: baseUnitId,
      normalized_name: normalizedName,
      name: materialName,
      internal_code: recipeMaterial.internal_code || 'N/A',
      quantity: 0,
    };
    item.material_ids.push(Number(material.material_id));
    item.quantity += quantity;
    aggregated.set(identityKey, item);
  }
  return [...aggregated.values()].sort((left, right) => left.material_id - right.material_id).map((material) => {
    const quantity = material.quantity;
    const requiredKg = Number((quantity * Number(meters) / standardMeters * (1 + wastePct / 100)).toFixed(3));
    return {
      material_id: material.material_id,
      material_ids: [...new Set(material.material_ids)],
      family_id: material.family_id,
      base_unit_id: material.base_unit_id,
      normalized_name: material.normalized_name,
      name: material.name,
      internal_code: material.internal_code,
      consumption_per_unit: Number((quantity / standardMeters).toFixed(8)),
      waste_percentage: wastePct,
      required_kg: requiredKg,
    };
  });
};

const compatibility = (spec, roll, area) => {
  const requirements = spec.loom_roll_requirements || {};
  const allowedBomIds = (requirements.allowed_bom_ids || []).map(Number);
  if (!allowedBomIds.length || !allowedBomIds.includes(Number(roll.bom_id))) return false;
  if (area === 'LAMINADO') {
    const acceptedStages = Array.isArray(requirements.accepted_input_stages)
      ? requirements.accepted_input_stages.map((stage) => String(stage).toUpperCase())
      : ['TELARES', ...(requirements.accepts_from_globo === false ? [] : ['GLOBO'])];
    if (!acceptedStages.includes(String(roll.current_stage || '').toUpperCase())) return false;
  }
  if (!['LAMINADO', 'GLOBO'].includes(area)) {
    const minWidth = Number(requirements.min_width_cm || 0);
    const maxWidth = Number(requirements.max_width_cm || Infinity);
    const width = Number(roll.width_cm || roll.bom?.target_width_cm || 0);
    if (width && (width < minWidth || width > maxWidth)) return false;
    const requiredFabricType = String(requirements.fabric_type || '').toUpperCase();
    if (requiredFabricType && requiredFabricType !== 'CUALQUIERA' && roll.bom?.fabric_type && String(roll.bom.fabric_type).toUpperCase() !== requiredFabricType) return false;
  }
  return true;
};

const validateSpecificationPayload = (payload, area, { partial = false } = {}) => {
  const errors = [];
  const label = area === 'GLOBO' ? 'Globo' : 'Laminado';
  const requiredNumbers = [
    ...(['LAMINADO', 'GLOBO'].includes(area) ? [] : [['target_width_cm', 'El ancho de salida']]),
    [area === 'GLOBO' ? 'target_grammage_g_per_m' : 'coating_grammage_g_per_m2', area === 'GLOBO' ? 'El gramaje de salida' : 'El gramaje de recubrimiento'],
    ['expected_output_quantity', 'La cantidad de salida estándar'],
    ['standard_output_meters', 'Los metros de salida estándar'],
  ];

  for (const [field, description] of requiredNumbers) {
    const value = Number(payload[field]);
    if ((!partial || payload[field] !== undefined) && (!Number.isFinite(value) || value <= 0)) errors.push(`${description} debe ser mayor que cero.`);
  }
  const waste = Number(payload.standard_waste_percentage);
  if ((!partial || payload.standard_waste_percentage !== undefined) && (!Number.isFinite(waste) || waste < 0)) errors.push('La merma estándar no puede ser negativa.');
  if ((!partial || payload.code !== undefined) && !String(payload.code || '').trim()) errors.push(`El código de ${label} es obligatorio.`);
  if ((!partial || payload.output_pti_code !== undefined) && !String(payload.output_pti_code || '').trim()) errors.push('El código del PTI de salida es obligatorio.');
  if ((!partial || payload.name !== undefined) && !String(payload.name || '').trim()) errors.push(`El nombre de ${label} es obligatorio.`);
  if ((!partial || payload.output_product_name !== undefined) && !String(payload.output_product_name || '').trim()) errors.push('El nombre del producto de salida es obligatorio.');
  if ((!partial || payload.expected_output_unit !== undefined) && !String(payload.expected_output_unit || '').trim()) errors.push('La unidad de salida estándar es obligatoria.');
  const typeField = area === 'GLOBO' ? 'process_type' : 'lamination_type';
  if ((!partial || payload[typeField] !== undefined) && (!String(payload[typeField] || '').trim() || String(payload[typeField]).trim().length > 50)) errors.push(`Captura un tipo de ${label} válido (máximo 50 caracteres).`);
  if (payload.cost_transformation_index !== undefined && (!Number.isFinite(Number(payload.cost_transformation_index)) || Number(payload.cost_transformation_index) <= 0)) errors.push('El factor de costo debe ser mayor que cero.');

  const input = payload.loom_roll_requirements || {};
  const bomIds = Array.isArray(input.allowed_bom_ids) ? input.allowed_bom_ids : [];
  const maxOutputRolls = input.max_outputs_per_input == null ? 1 : Number(input.max_outputs_per_input);
  if ((!partial || input.max_outputs_per_input != null)
    && (!Number.isInteger(maxOutputRolls) || maxOutputRolls < 1 || maxOutputRolls > MAX_OUTPUTS_PER_INPUT)) {
    errors.push('El máximo de rollos de salida por entrada debe ser un entero entre 1 y ' + MAX_OUTPUTS_PER_INPUT + '.');
  }
  if ((!partial || payload.loom_roll_requirements !== undefined) && !bomIds.length) errors.push('Selecciona al menos un BOM de entrada compatible.');
  if (bomIds.some((id) => !Number.isInteger(Number(id)) || Number(id) <= 0)) errors.push('La selección de BOM contiene un identificador inválido.');
  const minWidth = Number(input.min_width_cm);
  const maxWidth = Number(input.max_width_cm);
  if (!['LAMINADO', 'GLOBO'].includes(area) && (!partial || payload.loom_roll_requirements !== undefined) && (!Number.isFinite(minWidth) || minWidth <= 0 || !Number.isFinite(maxWidth) || maxWidth <= 0 || minWidth > maxWidth)) {
    errors.push('Define un rango de ancho válido: el mínimo debe ser mayor que cero y no superar el máximo.');
  }
  if (!['LAMINADO', 'GLOBO'].includes(area) && (!partial || payload.loom_roll_requirements !== undefined) && !['TUBULAR', 'PLANA', 'CUALQUIERA'].includes(String(input.fabric_type || '').toUpperCase())) {
    errors.push('Selecciona el tipo de tela compatible con la receta.');
  }
  if (area === 'LAMINADO' && (!Array.isArray(input.accepted_input_stages) || !input.accepted_input_stages.length || input.accepted_input_stages.some((stage) => !['TELARES', 'GLOBO'].includes(String(stage).toUpperCase())))) {
    errors.push('Selecciona si esta receta acepta rollos directos de Telares, de Globo o de ambas etapas.');
  }

  if (Array.isArray(payload.materials)) {
    payload.materials.forEach((material, index) => {
      if (!material.material_id || !Number.isFinite(Number(material.quantity)) || Number(material.quantity) <= 0) {
        errors.push(`Completa el material y la cantidad en KG de la línea ${index + 1}, o elimínala.`);
      } else if (String(material.unit || 'KG').toUpperCase() !== 'KG') {
        errors.push(`La línea ${index + 1} debe expresar el consumo en KG.`);
      }
    });
  }

  if (errors.length) {
    throw Object.assign(new Error(errors.join(' ')), { statusCode: 400, code: 'INVALID_SPECIFICATION', details: errors });
  }
};

const validateSpecificationDraftPayload = (payload, area) => {
  const label = area === 'GLOBO' ? 'Globo' : 'Laminado';
  const errors = [];
  if (!String(payload.code || '').trim()) errors.push(`El código de ${label} es obligatorio.`);
  if (!String(payload.name || '').trim()) errors.push(`El nombre de ${label} es obligatorio.`);
  if (!String(payload.output_pti_code || '').trim()) errors.push('El código del PTI de salida es obligatorio.');
  if (!String(payload.output_product_name || '').trim()) errors.push('El nombre del PTI de salida es obligatorio.');

  const typeField = area === 'GLOBO' ? 'process_type' : 'lamination_type';
  if (payload[typeField] && String(payload[typeField]).trim().length > 50) errors.push(`El tipo de ${label} no puede superar 50 caracteres.`);

  const positiveFields = area === 'GLOBO'
    ? ['target_grammage_g_per_m', 'expected_output_quantity', 'standard_output_meters']
    : ['coating_grammage_g_per_m2', 'expected_output_quantity', 'standard_output_meters'];
  for (const field of positiveFields) {
    if (payload[field] === undefined || payload[field] === null || payload[field] === '') continue;
    if (!Number.isFinite(Number(payload[field])) || Number(payload[field]) <= 0) errors.push(`${field} debe ser mayor que cero.`);
  }
  if (payload.standard_waste_percentage !== undefined && payload.standard_waste_percentage !== null && payload.standard_waste_percentage !== '' && (!Number.isFinite(Number(payload.standard_waste_percentage)) || Number(payload.standard_waste_percentage) < 0)) {
    errors.push('La merma estándar no puede ser negativa.');
  }
  if (payload.cost_transformation_index !== undefined && payload.cost_transformation_index !== null && payload.cost_transformation_index !== '' && (!Number.isFinite(Number(payload.cost_transformation_index)) || Number(payload.cost_transformation_index) <= 0)) {
    errors.push('El factor de costo debe ser mayor que cero.');
  }

  const flow = payload.loom_roll_requirements || {};
  const bomIds = Array.isArray(flow.allowed_bom_ids) ? flow.allowed_bom_ids : [];
  if (bomIds.some((id) => !Number.isInteger(Number(id)) || Number(id) <= 0)) errors.push('La selección de fichas de Telares contiene un identificador inválido.');
  const minWidth = flow.min_width_cm;
  const maxWidth = flow.max_width_cm;
  if (!['LAMINADO', 'GLOBO'].includes(area)) {
    if (minWidth !== undefined && minWidth !== null && minWidth !== '' && (!Number.isFinite(Number(minWidth)) || Number(minWidth) <= 0)) errors.push('El ancho mínimo debe ser mayor que cero.');
    if (maxWidth !== undefined && maxWidth !== null && maxWidth !== '' && (!Number.isFinite(Number(maxWidth)) || Number(maxWidth) <= 0)) errors.push('El ancho máximo debe ser mayor que cero.');
    if (minWidth && maxWidth && Number(minWidth) > Number(maxWidth)) errors.push('El ancho mínimo no puede superar el máximo.');
    if (flow.fabric_type && !['TUBULAR', 'PLANA', 'CUALQUIERA'].includes(String(flow.fabric_type).toUpperCase())) errors.push('El tipo de tela compatible no es válido.');
  }
  if (area === 'LAMINADO' && Array.isArray(flow.accepted_input_stages) && flow.accepted_input_stages.some((stage) => !['TELARES', 'GLOBO'].includes(String(stage).toUpperCase()))) {
    errors.push('La ficha puede aceptar rollos de Telares, Globo o ambas etapas.');
  }

  if (Array.isArray(payload.materials)) payload.materials.forEach((material, index) => {
    if (!material.material_id || !Number.isFinite(Number(material.quantity)) || Number(material.quantity) <= 0) errors.push(`Completa o elimina la línea de insumo ${index + 1}.`);
    else if (String(material.unit || 'KG').toUpperCase() !== 'KG') errors.push(`El insumo ${index + 1} debe usar KG.`);
  });

  if (errors.length) throw Object.assign(new Error(errors.join(' ')), { statusCode: 400, code: 'INVALID_SPECIFICATION_DRAFT', details: errors });
};

const validateRecipeMaterialUnits = async (materials = []) => {
  if (!materials.length) return;
  const ids = [...new Set(materials.map((material) => Number(material.material_id)).filter(Number.isInteger))];
  const rows = await Material.findAll({
    where: { id: { [Op.in]: ids } },
    attributes: ['id', 'base_unit_id', 'status', 'is_active'],
    include: [{ model: MaterialUnit, as: 'base_unit', attributes: ['code', 'name'], required: false }],
  });
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  for (const id of ids) {
    const material = byId.get(id);
    if (!material || material.status !== 'ACTIVE' || material.is_active === false) {
      throw Object.assign(new Error(`El material ${id} no existe o no está activo en el catálogo.`), { statusCode: 400, code: 'INVALID_RECIPE_MATERIAL' });
    }
    const unitCode = String(material.base_unit?.code || '').toUpperCase();
    const unitName = String(material.base_unit?.name || '').toUpperCase();
    if (unitCode !== 'KG' && !['KILOGRAMO', 'KILOGRAMOS'].includes(unitName)) {
      throw Object.assign(new Error(`El material ${material.name || id} no tiene unidad base en KG. La receta/WIP de esta área solo opera en kilogramos.`), { statusCode: 400, code: 'RECIPE_UNIT_UNSUPPORTED' });
    }
  }
};

const assessWip = async ({ spec, meters, areaId }) => {
  const consolidateEquivalentMaterials = [4, 5].includes(Number(areaId));
  const requirements = requirementsFor(spec, meters, { consolidateEquivalentMaterials });
  const materials = [];
  for (const requirement of requirements) {
    const materialIds = consolidateEquivalentMaterials
      ? await getActiveEquivalentMaterialIdsByName({
        id: requirement.material_id,
        family_id: requirement.family_id,
        base_unit_id: requirement.base_unit_id,
        name: requirement.name,
      })
      : requirement.material_ids;
    const rows = await WipInventory.findAll({
      where: { area_id: areaId, material_id: { [Op.in]: materialIds }, amount: { [Op.gt]: 0 } },
    });
    const available = Number(rows.reduce((sum, row) => sum + Number(row.amount), 0).toFixed(3));
    const missing = Number(Math.max(0, requirement.required_kg - available).toFixed(3));
    materials.push({
      ...requirement,
      equivalent_material_ids: materialIds,
      available_wip_kg: available,
      missing_kg: missing,
      is_sufficient: missing <= 0.001,
      status: missing <= 0.001 ? 'SUFICIENTE' : 'FALTANTE',
    });
  }
  const missingMaterials = materials.filter((material) => !material.is_sufficient);
  return {
    materials,
    all_materials_sufficient: missingMaterials.length === 0,
    missing_materials: missingMaterials,
    total_missing_kg: Number(missingMaterials.reduce((sum, material) => sum + material.missing_kg, 0).toFixed(3)),
  };
};

const consumeWip = async ({ spec, meters, areaId, transaction, performedBy }) => {
  const consolidateEquivalentMaterials = [4, 5].includes(Number(areaId));
  const requirements = requirementsFor(spec, meters, { consolidateEquivalentMaterials });
  const lockedRowsByMaterial = new Map();
  const equivalentIdsByMaterial = new Map();

  // Lock every required material first, then check the full recipe before changing balances.
  for (const requirement of requirements) {
    const materialIds = consolidateEquivalentMaterials
      ? await getActiveEquivalentMaterialIdsByName({
        id: requirement.material_id,
        family_id: requirement.family_id,
        base_unit_id: requirement.base_unit_id,
        name: requirement.name,
      }, transaction)
      : requirement.material_ids;
    const rows = await WipInventory.findAll({
      where: { area_id: areaId, material_id: { [Op.in]: materialIds }, amount: { [Op.gt]: 0 } },
      include: [
        { model: Lote, as: 'lote' },
        { model: QrCode, as: 'qr_code' },
      ],
      order: [['created_at', 'ASC'], ['id', 'ASC']],
      transaction,
      lock: { level: transaction.LOCK.UPDATE, of: WipInventory },
    });
    const available = Number(rows.reduce((sum, row) => sum + Number(row.amount), 0).toFixed(3));
    if (available + 0.001 < requirement.required_kg) {
      throw Object.assign(new Error(`WIP insuficiente para ${requirement.name}: requiere ${requirement.required_kg} kg y hay ${available} kg.`), {
        statusCode: 409,
        code: 'WIP_INSUFFICIENT',
        details: { material_id: requirement.material_id, equivalent_material_ids: materialIds, required_kg: requirement.required_kg, available_wip_kg: available, missing_kg: Number((requirement.required_kg - available).toFixed(3)) },
      });
    }
    equivalentIdsByMaterial.set(requirement.material_id, materialIds);
    lockedRowsByMaterial.set(requirement.material_id, rows);
  }

  const consumed = [];
  const sourceQrConsumptions = [];
  let materialCost = 0;
  for (const requirement of requirements) {
    let remaining = requirement.required_kg;
    let lineCost = 0;
    for (const row of lockedRowsByMaterial.get(requirement.material_id) || []) {
      if (remaining <= 0.001) break;
      const take = Number(Math.min(Number(row.amount), remaining).toFixed(3));
      const traceable = row.qr_code_id
        ? await TraceableItem.findOne({ where: { qr_code_id: row.qr_code_id }, transaction, lock: { level: transaction.LOCK.UPDATE, of: TraceableItem } })
        : null;
      if (!row.qr_code_id || !traceable) {
        throw Object.assign(new Error(`El lote WIP de ${requirement.name} no tiene un QR hijo trazable. No se realizó ningún consumo.`), { statusCode: 409, code: 'WIP_CHILD_QR_REQUIRED' });
      }
      const traceableBefore = Number(traceable.quantity_current || 0);
      if (traceableBefore + 0.001 < take) {
        throw Object.assign(new Error(`El saldo del QR hijo ${row.qr_code.qr_code} no coincide con el WIP de ${requirement.name}.`), { statusCode: 409, code: 'WIP_QR_BALANCE_MISMATCH' });
      }
      row.amount = Number((Number(row.amount) - take).toFixed(3));
      await row.save({ transaction });
      const traceableAfter = Number((traceableBefore - take).toFixed(3));
      traceable.quantity_current = traceableAfter;
      if (traceableAfter <= 0.001) traceable.status = 'CONSUMIDO';
      await traceable.save({ transaction });
      if (traceableAfter <= 0.001) await row.qr_code.update({ status: 'CONSUMED', is_active: false }, { transaction });
      await TraceabilityMovement.create({
        traceable_item_id: traceable.id,
        qr_code_id: row.qr_code_id,
        movement_type: 'CONSUMO_PROCESO',
        from_area_id: areaId,
        to_area_id: areaId,
        quantity: take,
        unit: 'KG',
        balance_after: Math.max(0, traceableAfter),
        reference_folio: spec.code,
        notes: `Consumo de receta para PTI ${spec.output_pti_code || spec.output_product_name}`,
        metadata: { specification_code: spec.code, recipe_material_id: requirement.material_id, consumed_material_id: Number(row.material_id), equivalent_material_ids: equivalentIdsByMaterial.get(requirement.material_id) || requirement.material_ids, wip_inventory_id: row.id },
        performed_by: performedBy || null,
      }, { transaction });
      sourceQrConsumptions.push({ qr_code_id: row.qr_code_id, traceable_item_id: traceable.id, qr_code: row.qr_code.qr_code, material_id: Number(row.material_id), recipe_material_id: requirement.material_id, quantity_used_kg: take });
      const unitCost = Number(row.lote?.unit_cost || 0);
      lineCost += take * unitCost;
      remaining = Number((remaining - take).toFixed(3));
    }
    materialCost += lineCost;
    consumed.push({
      material_id: requirement.material_id,
      name: requirement.name,
      consumed_kg: requirement.required_kg,
      remaining_needed_kg: 0,
      material_cost: Number(lineCost.toFixed(4)),
    });
  }
  return { consumed, sourceQrConsumptions, materialCost: Number(materialCost.toFixed(4)) };
};

module.exports = { requirementsFor, compatibility, validateSpecificationPayload, validateSpecificationDraftPayload, validateRecipeMaterialUnits, assessWip, consumeWip };
