'use strict';

const { sequelize, CutPartSpec, BigBagModel, BigBagModelPart } = require('../../../database/models');

const ALLOWED_PART_CATEGORIES = new Set([
  'CUERPO',
  'FONDO',
  'TAPA',
  'VALVULA_CARGA',
  'VALVULA_DESCARGA',
  'ASA_ESLINGA',
  'LINER',
  'OTRO',
]);

const ALLOWED_MATERIAL_ROUTES = new Set([
  'CUALQUIERA',
  'TELARES_DIRECTO',
  'LAMINADO',
  'GLOBO',
]);

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function normalizeCode(raw, label) {
  const code = String(raw || '').trim().toUpperCase().replace(/\s+/g, '-');
  if (!code || code.length > 60) {
    throw httpError(400, `${label} es obligatorio (máx. 60 caracteres).`);
  }
  return code;
}

function parseOptionalNumber(val, label) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) throw httpError(400, `${label} debe ser un número válido >= 0.`);
  return Number(n.toFixed(2));
}

function isUndefinedTableError(error) {
  const code = error?.original?.code || error?.parent?.code || error?.code;
  return code === '42P01';
}

function normalizeOptionalMaterials(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const normalized = [];
  for (const item of raw) {
    const materialId = Number(item?.material_id);
    const qty = Number(item?.quantity_per_bundle);
    if (!Number.isInteger(materialId) || materialId <= 0) {
      throw httpError(400, 'Cada insumo opcional de Almacén debe seleccionar un material válido.');
    }
    if (!Number.isFinite(qty) || qty <= 0) {
      throw httpError(400, 'Cada insumo opcional de Almacén debe tener una cantidad mayor a 0.');
    }
    if (seen.has(materialId)) {
      throw httpError(400, 'No repitas el mismo material de Almacén dentro de la misma pieza.');
    }
    seen.add(materialId);
    normalized.push({
      material_id: materialId,
      material_name: String(item?.material_name || '').trim() || null,
      quantity_per_bundle: Number(qty.toFixed(3)),
      unit: String(item?.unit || 'KG').trim().toUpperCase().slice(0, 20) || 'KG',
      notes: String(item?.notes || '').trim() || null,
    });
  }
  return normalized;
}

class CorteCatalogService {
  async listCutParts({ includeInactive = false } = {}) {
    const where = includeInactive ? {} : { is_active: true };
    let rows;
    try {
      rows = await CutPartSpec.findAll({
        where,
        order: [['is_universal', 'DESC'], ['part_category', 'ASC'], ['code', 'ASC']],
      });
    } catch (error) {
      if (isUndefinedTableError(error)) return [];
      throw error;
    }
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      part_category: r.part_category,
      is_universal: Boolean(r.is_universal),
      required_material_route: r.required_material_route,
      width_cm: r.width_cm != null ? Number(r.width_cm) : null,
      length_cm: r.length_cm != null ? Number(r.length_cm) : null,
      tolerance_cm: r.tolerance_cm != null ? Number(r.tolerance_cm) : null,
      default_bundle_size: Number(r.default_bundle_size || 50),
      destination_area_code: r.destination_area_code || 'CONFECCION',
      optional_materials: Array.isArray(r.optional_materials) ? r.optional_materials : [],
      notes: r.notes || null,
      is_active: Boolean(r.is_active),
    }));
  }

  async saveCutPart(payload, userId, id = null) {
    const code = normalizeCode(payload.code, 'El código de pieza');
    const name = String(payload.name || '').trim();
    if (!name) throw httpError(400, 'El nombre de la pieza es obligatorio.');

    const partCategory = String(payload.part_category || 'OTRO').trim().toUpperCase();
    if (!ALLOWED_PART_CATEGORIES.has(partCategory)) {
      throw httpError(400, `Categoría inválida: ${partCategory}.`);
    }

    const requiredRoute = String(payload.required_material_route || 'CUALQUIERA').trim().toUpperCase();
    if (!ALLOWED_MATERIAL_ROUTES.has(requiredRoute)) {
      throw httpError(400, `Ruta de material inválida: ${requiredRoute}.`);
    }

    const bundleSize = Number(payload.default_bundle_size ?? 50);
    if (!Number.isInteger(bundleSize) || bundleSize < 1 || bundleSize > 10000) {
      throw httpError(400, 'El tamaño estándar de atado debe ser un entero entre 1 y 10000.');
    }

    const destinationAreaCode = String(payload.destination_area_code || 'CONFECCION')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, '_')
      .slice(0, 40) || 'CONFECCION';

    const values = {
      code,
      name,
      part_category: partCategory,
      is_universal: Boolean(payload.is_universal),
      required_material_route: requiredRoute,
      width_cm: parseOptionalNumber(payload.width_cm, 'Ancho (cm)'),
      length_cm: parseOptionalNumber(payload.length_cm, 'Largo (cm)'),
      tolerance_cm: parseOptionalNumber(payload.tolerance_cm, 'Tolerancia (cm)'),
      default_bundle_size: bundleSize,
      destination_area_code: destinationAreaCode,
      optional_materials: normalizeOptionalMaterials(payload.optional_materials),
      notes: String(payload.notes || '').trim() || null,
      is_active: payload.is_active !== false,
      updated_by: userId || null,
    };

    if (id) {
      const existing = await CutPartSpec.findByPk(Number(id));
      if (!existing) throw httpError(404, 'Especificación de pieza no encontrada.');
      await existing.update(values);
      return existing;
    }

    return CutPartSpec.create({ ...values, created_by: userId || null });
  }

  async toggleCutPart(id, userId) {
    const existing = await CutPartSpec.findByPk(Number(id));
    if (!existing) throw httpError(404, 'Especificación de pieza no encontrada.');
    await existing.update({ is_active: !existing.is_active, updated_by: userId || null });
    return existing;
  }

  async listBigBagModels({ includeInactive = false } = {}) {
    const where = includeInactive ? {} : { is_active: true };
    let models;
    try {
      models = await BigBagModel.findAll({
        where,
        include: [
          {
            model: BigBagModelPart,
            as: 'parts',
            include: [{ model: CutPartSpec, as: 'partSpec' }],
          },
        ],
        order: [['code', 'ASC']],
      });
    } catch (error) {
      if (isUndefinedTableError(error)) return [];
      throw error;
    }

    return models.map((m) => ({
      id: m.id,
      code: m.code,
      name: m.name,
      capacity_kg: m.capacity_kg != null ? Number(m.capacity_kg) : null,
      dimensions_label: m.dimensions_label || null,
      customer_name: m.customer_name || null,
      notes: m.notes || null,
      is_active: Boolean(m.is_active),
      parts: (m.parts || []).map((p) => ({
        id: p.id,
        cut_part_spec_id: p.cut_part_spec_id,
        quantity_per_bag: Number(p.quantity_per_bag || 1),
        is_optional: Boolean(p.is_optional),
        notes: p.notes || null,
        part_spec: p.partSpec ? {
          id: p.partSpec.id,
          code: p.partSpec.code,
          name: p.partSpec.name,
          part_category: p.partSpec.part_category,
          is_universal: Boolean(p.partSpec.is_universal),
          required_material_route: p.partSpec.required_material_route,
          width_cm: p.partSpec.width_cm != null ? Number(p.partSpec.width_cm) : null,
          length_cm: p.partSpec.length_cm != null ? Number(p.partSpec.length_cm) : null,
          default_bundle_size: Number(p.partSpec.default_bundle_size || 50),
        } : null,
      })),
    }));
  }

  async saveBigBagModel(payload, userId, id = null) {
    const code = normalizeCode(payload.code, 'El código del modelo BigBag');
    const name = String(payload.name || '').trim();
    if (!name) throw httpError(400, 'El nombre del modelo BigBag es obligatorio.');

    const rawParts = Array.isArray(payload.parts) ? payload.parts : [];
    const seenParts = new Set();
    const normalizedParts = rawParts.map((item) => {
      const partId = Number(item.cut_part_spec_id);
      const qty = Number(item.quantity_per_bag ?? 1);
      if (!Number.isInteger(partId) || partId <= 0) {
        throw httpError(400, 'Cada línea del BOM debe seleccionar una pieza válida del catálogo de Corte.');
      }
      if (seenParts.has(partId)) {
        throw httpError(400, 'No repitas la misma pieza en el mismo modelo BigBag; ajusta su cantidad por bolsa.');
      }
      seenParts.add(partId);
      if (!Number.isInteger(qty) || qty < 1 || qty > 500) {
        throw httpError(400, 'La cantidad por BigBag debe ser un entero entre 1 y 500.');
      }
      return {
        cut_part_spec_id: partId,
        quantity_per_bag: qty,
        is_optional: Boolean(item.is_optional),
        notes: String(item.notes || '').trim() || null,
      };
    });

    const values = {
      code,
      name,
      capacity_kg: parseOptionalNumber(payload.capacity_kg, 'Capacidad (kg)'),
      dimensions_label: String(payload.dimensions_label || '').trim() || null,
      customer_name: String(payload.customer_name || '').trim() || null,
      notes: String(payload.notes || '').trim() || null,
      is_active: payload.is_active !== false,
      updated_by: userId || null,
    };

    return sequelize.transaction(async (transaction) => {
      let model;
      if (id) {
        model = await BigBagModel.findByPk(Number(id), { transaction, lock: transaction.LOCK.UPDATE });
        if (!model) throw httpError(404, 'Modelo BigBag no encontrado.');
        await model.update(values, { transaction });
        await BigBagModelPart.destroy({ where: { bigbag_model_id: model.id }, transaction });
      } else {
        model = await BigBagModel.create({ ...values, created_by: userId || null }, { transaction });
      }

      if (normalizedParts.length > 0) {
        await BigBagModelPart.bulkCreate(
          normalizedParts.map((p) => ({ ...p, bigbag_model_id: model.id })),
          { transaction },
        );
      }

      return model;
    });
  }

  async toggleBigBagModel(id, userId) {
    const existing = await BigBagModel.findByPk(Number(id));
    if (!existing) throw httpError(404, 'Modelo BigBag no encontrado.');
    await existing.update({ is_active: !existing.is_active, updated_by: userId || null });
    return existing;
  }
}

module.exports = new CorteCatalogService();
