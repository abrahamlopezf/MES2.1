const { Op } = require('sequelize');

const db = require('../../database/models');
const { throwHttpError } = require('../../shared/security/accessRules');

const { MaterialCategory, MaterialSubcategory, MaterialUnit, Material, User } = db;

const isAdminLike = (user) => {
  const roleCode = user?.role?.code;
  return ['SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN'].includes(roleCode);
};

const normalizeCode = (value = '') => {
  return String(value).trim().toUpperCase();
};

const buildActiveWhere = (currentUser, includeInactive) => {
  if (isAdminLike(currentUser) && includeInactive === 'true') {
    return {};
  }

  return {
    is_active: true,
  };
};

const getCategories = async ({ query = {}, currentUser }) => {
  const { search, is_active } = query;

  const where = {};
  if (is_active !== undefined) {
    where.is_active = is_active === 'true';
  }

  if (search) {
    where.name = { [Op.iLike]: `%${search}%` };
  }

  return MaterialCategory.findAll({
    where,
    order: [['name', 'ASC']],
    include: [
      {
        model: User,
        as: 'creator',
        attributes: ['id', 'first_name', 'last_name'],
      },
    ],
  });
};

const getSubcategories = async (params = {}, currentUser) => {
  const { search, category_id, is_active } = params;
  const where = {};
  if (is_active !== undefined) {
    where.is_active = is_active === 'true';
  }
  if (category_id) {
    where.material_category_id = category_id;
  }
  if (search) {
    where.name = { [Op.iLike]: `%${search}%` };
  }

  return MaterialSubcategory.findAll({
    where,
    order: [['name', 'ASC']],
    include: [
      {
        model: MaterialCategory,
        as: 'category',
        attributes: ['id', 'name'],
      }
    ]
  });
};

const createSubcategory = async (data, currentUser) => {
  return MaterialSubcategory.create({
    ...data,
    created_by: currentUser.id,
  });
};

const getUnits = async (params = {}, currentUser) => {
  const { search, is_active } = params;
  const where = {};
  if (is_active !== undefined) {
    where.is_active = is_active === 'true';
  }
  if (search) {
    where.name = { [Op.iLike]: `%${search}%` };
  }

  return MaterialUnit.findAll({
    where,
    order: [['name', 'ASC']],
  });
};

const createUnit = async (data, currentUser) => {
  return MaterialUnit.create(data);
};

const getCategoryById = async ({ id, currentUser }) => {
  const where = {
    id,
    ...buildActiveWhere(currentUser, 'false'),
  };

  const category = await MaterialCategory.findOne({ where });

  if (!category) {
    throwHttpError('Categoría de material no encontrada.', 404);
  }

  return category;
};

const createCategory = async ({ payload, currentUser }) => {
  const code = normalizeCode(payload.code);

  const existingCategory = await MaterialCategory.findOne({
    where: { code },
  });

  if (existingCategory) {
    throwHttpError('Ya existe una categoría con ese código.', 409);
  }

  return MaterialCategory.create({
    code,
    name: payload.name.trim(),
    description: payload.description || null,
    created_by: currentUser?.id || null,
    updated_by: currentUser?.id || null,
  });
};

const updateCategory = async ({ id, payload, currentUser }) => {
  const category = await MaterialCategory.findByPk(id);

  if (!category) {
    throwHttpError('Categoría de material no encontrada.', 404);
  }

  if (payload.code) {
    const code = normalizeCode(payload.code);

    const existingCategory = await MaterialCategory.findOne({
      where: {
        code,
        id: { [Op.ne]: id },
      },
    });

    if (existingCategory) {
      throwHttpError('Ya existe otra categoría con ese código.', 409);
    }

    category.code = code;
  }

  if (payload.name !== undefined) {
    category.name = payload.name.trim();
  }

  if (payload.description !== undefined) {
    category.description = payload.description || null;
  }

  if (payload.is_active !== undefined) {
    category.is_active = payload.is_active;
  }

  category.updated_by = currentUser?.id || null;

  await category.save();

  return category;
};

const deactivateCategory = async ({ id, action = 'deactivate', reason = 'Sin justificación', currentUser }) => {
  const category = await MaterialCategory.findByPk(id);

  if (!category) {
    throwHttpError('Categoría de material no encontrada.', 404);
  }

  const activeMaterialsCount = await Material.count({
    where: {
      material_category_id: id,
      is_active: true,
    },
  });

  if (activeMaterialsCount > 0) {
    throwHttpError(
      'No se puede desactivar esta categoría porque tiene materiales activos.',
      409
    );
  }

  if (action === 'delete') {
    if (typeof category.destroy === 'function') {
      await category.destroy();
    } else {
      category.deleted_at = new Date();
      category.is_active = false;
      await category.save();
    }
  } else {
    category.is_active = false;
    category.updated_by = currentUser?.id || null;
    await category.save();
  }

  if (db.AuditLog && currentUser) {
    await db.AuditLog.create({
      user_id: currentUser.id,
      action_type: action === 'delete' ? 'SOFT_DELETE' : 'DEACTIVATE',
      table_name: MaterialCategory.tableName || MaterialCategory.name,
      record_id: category.id,
      details: { reason, code: category.code, name: category.name }
    });
  }

  return category;
};

const getMaterials = async ({ query = {}, currentUser }) => {
  const where = {
    ...buildActiveWhere(currentUser, query.include_inactive),
  };

  if (query.search) {
    where[Op.or] = [
      { internal_code: { [Op.iLike]: `%${query.search}%` } },
      { name: { [Op.iLike]: `%${query.search}%` } },
      { description: { [Op.iLike]: `%${query.search}%` } }
    ];
  }

  if (query.family_uuid) {
    const family = await db.MaterialFamily.findOne({ where: { uuid: query.family_uuid } });
    if (family) where.family_id = family.id;
    else where.family_id = -1; // Force empty result if family UUID not found
  }

  const limit = query.limit === 'all' ? 10000 : Math.min(Number(query.limit) || 100, 5000);
  const offset = Number(query.offset) || 0;

  const result = await Material.findAndCountAll({
    where,
    include: [
      {
        model: db.MaterialFamily,
        as: 'family',
        attributes: ['id', 'uuid', 'code', 'name', 'is_active'],
      },
      {
        model: db.MaterialCode,
        as: 'material_code',
        attributes: ['id', 'uuid', 'code', 'name'],
      },
      {
        model: db.MaterialType,
        as: 'type',
        attributes: ['id', 'uuid', 'name'],
      },
      {
        model: db.MaterialBrand,
        as: 'brand',
        attributes: ['id', 'uuid', 'name'],
      },
      {
        model: db.Location,
        as: 'default_location',
        attributes: ['id', 'uuid', 'code', 'name'],
      }
    ],
    order: [
      ['is_active', 'DESC'],
      ['name', 'ASC'],
    ],
    limit,
    offset,
  });

  // Load tags separately to avoid Sequelize dropping many-to-many associations
  // when the paginated material query builds its count/subquery.
  if (result.rows.length > 0) {
    const taggedMaterials = await Material.findAll({
      where: { id: result.rows.map((material) => material.id) },
      include: [{
        model: db.Tag,
        as: 'tags',
        required: false,
        attributes: ['id', 'uuid', 'name', 'color'],
      }],
      order: [['name', 'ASC']],
    });
    const tagsByMaterialId = new Map(taggedMaterials.map((material) => [Number(material.id), material.tags || []]));
    for (const material of result.rows) {
      material.dataValues.tags = tagsByMaterialId.get(Number(material.id)) || [];
    }
  }

  return {
    items: result.rows,
    total: result.count,
    limit,
    offset,
  };
};

const getMaterialById = async ({ id, currentUser }) => {
  const where = {
    id,
    ...buildActiveWhere(currentUser, 'false'),
  };

  const material = await Material.findOne({
    where,
    include: [
      {
        model: db.MaterialFamily,
        as: 'family',
        attributes: ['id', 'uuid', 'code', 'name', 'is_active'],
      },
      {
        model: db.MaterialCode,
        as: 'material_code',
        attributes: ['id', 'uuid', 'code', 'name'],
      },
      {
        model: db.MaterialType,
        as: 'type',
        attributes: ['id', 'uuid', 'name'],
      },
      {
        model: db.MaterialBrand,
        as: 'brand',
        attributes: ['id', 'uuid', 'name'],
      },
      {
        model: db.Location,
        as: 'default_location',
        attributes: ['id', 'uuid', 'code', 'name'],
      }
    ],
  });

  if (!material) {
    throwHttpError('Material no encontrado.', 404);
  }

  return material;
};

const assertCategoryExistsAndActive = async (categoryId) => {
  const category = await MaterialCategory.findOne({
    where: {
      id: categoryId,
      is_active: true,
    },
  });

  if (!category) {
    throwHttpError('La categoría seleccionada no existe o está inactiva.', 400);
  }

  return category;
};

const createMaterial = async ({ payload, currentUser }) => {
  await assertCategoryExistsAndActive(payload.material_category_id);

  const code = normalizeCode(payload.code);

  const existingMaterial = await Material.findOne({
    where: { code },
  });

  if (existingMaterial) {
    throwHttpError('Ya existe un material con ese código.', 409);
  }

  return Material.create({
    material_category_id: payload.material_category_id,
    subcategory_id: payload.subcategory_id || null,
    unit_id: payload.unit_id || null,
    code,
    name: payload.name.trim(),
    description: payload.description || null,
    technical_notes: payload.technical_notes || null,
    min_stock: payload.min_stock ?? null,
    created_by: currentUser?.id || null,
    updated_by: currentUser?.id || null,
  });
};

const updateMaterial = async ({ id, payload, currentUser }) => {
  const material = await Material.findByPk(id);

  if (!material) {
    throwHttpError('Material no encontrado.', 404);
  }

  if (payload.material_category_id !== undefined) {
    await assertCategoryExistsAndActive(payload.material_category_id);
    material.material_category_id = payload.material_category_id;
  }

  if (payload.code) {
    const code = normalizeCode(payload.code);

    const existingMaterial = await Material.findOne({
      where: {
        code,
        id: { [Op.ne]: id },
      },
    });

    if (existingMaterial) {
      throwHttpError('Ya existe otro material con ese código.', 409);
    }

    material.code = code;
  }

  if (payload.name !== undefined) {
    material.name = payload.name.trim();
  }

  if (payload.subcategory_id !== undefined) {
    material.subcategory_id = payload.subcategory_id;
  }

  if (payload.unit_id !== undefined) {
    material.unit_id = payload.unit_id;
  }

  if (payload.description !== undefined) {
    material.description = payload.description || null;
  }

  if (payload.technical_notes !== undefined) {
    material.technical_notes = payload.technical_notes || null;
  }

  if (payload.min_stock !== undefined) {
    material.min_stock = payload.min_stock;
  }

  if (payload.is_active !== undefined) {
    material.is_active = payload.is_active;
  }

  material.updated_by = currentUser?.id || null;

  await material.save();

  return getMaterialById({ id, currentUser });
};

const deactivateMaterial = async ({ id, action = 'deactivate', reason = 'Sin justificación', currentUser }) => {
  const requestedDelete = action === 'delete';
  const material = await Material.findByPk(id);

  if (!material) {
    throwHttpError('Material no encontrado.', 404);
  }

  // Materiales forman parte de fórmulas, existencias, movimientos y genealogías.
  // La ruta materials.delete conserva su identidad histórica y solo los desactiva.
  material.is_active = false;
  material.updated_by = currentUser?.id || null;
  await material.save();

  if (db.AuditLog && currentUser) {
    await db.AuditLog.create({
      user_id: currentUser.id,
      action_type: 'DEACTIVATE',
      table_name: Material.tableName || Material.name,
      record_id: material.id,
      details: { reason, code: material.code, name: material.name }
    });
  }

  if (requestedDelete) {
    return {
      success: true,
      message: 'Material desactivado y conservado para trazabilidad.',
      material: { id: material.id, uuid: material.uuid, internal_code: material.internal_code, is_active: false },
    };
  }

  return getMaterialById({ id, currentUser });
};

module.exports = {
  getCategories,
  getCategoryById,
  createCategory,
  updateCategory,
  deactivateCategory,
  getMaterials,
  getMaterialById,
  createMaterial,
  updateMaterial,
  deactivateMaterial,
  getSubcategories,
  createSubcategory,
  getUnits,
  createUnit,
};
