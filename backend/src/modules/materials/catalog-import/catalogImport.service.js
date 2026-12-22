'use strict';

const { createHash } = require('node:crypto');

const VALID_FIELDS = new Set([
  'sourceSheet', 'sourceRow', 'articleCode', 'familyCode', 'name', 'description',
  'brandCode', 'typeCode', 'baseUnitCode', 'stockUnitCode', 'sourceLocation',
]);

const key = (...parts) => JSON.stringify(parts);
const active = (item) => Boolean(item) && item.is_active !== false && !item.deleted_at;
const notDeleted = (item) => Boolean(item) && !item.deleted_at;
const values = (snapshot, collection) => Array.isArray(snapshot?.[collection]) ? snapshot[collection] : [];
const normalizeIdentityText = (value) => String(value ?? '')
  .replace(/<br\s*\/?\s*>/giu, ' ')
  .normalize('NFC')
  .trim()
  .replace(/\s+/gu, ' ');

const sourceIdentity = (row, familyCode) => key(
  familyCode,
  row.articleCode,
  normalizeIdentityText(row.name),
  row.brandCode ?? null,
  row.typeCode ?? null,
  row.baseUnitCode ?? null,
  row.stockUnitCode ?? null,
  row.sourceLocation ?? null,
);

function internalCodeFor(familyCode, articleCode, consecutive) {
  // internal_code is an MES technical key. Keep official articleCode unchanged in material_codes.
  const digest = createHash('sha256')
    .update(key(familyCode, articleCode), 'utf8')
    .digest('hex')
    .slice(0, 32)
    .toUpperCase();
  return `MAT-${digest}-${consecutive}`;
}

function buildCatalogImportPlan(rows, snapshot) {
  const conflicts = [];
  const warnings = [];
  const items = [];
  const seenIdentity = new Set();
  const claimedMaterialIds = new Set();
  const nextConsecutiveByIdentity = new Map();
  const plannedInternalCodes = new Set();

  if (!Array.isArray(rows)) return { items, conflicts: [{ code: 'ROWS_REQUIRED', message: 'rows debe ser un arreglo.' }], warnings };

  const inputRowsByFamilyAndArticleCode = new Map();
  for (const row of rows) {
    if (typeof row?.articleCode !== 'string') continue;
    let familyCode = row.familyCode;
    if (!familyCode) {
      const linkedFamilies = [...new Set(values(snapshot, 'materials')
        .filter((material) => material.articleCode === row.articleCode && notDeleted(material))
        .map((material) => material.familyCode)
        .filter(Boolean))];
      if (linkedFamilies.length === 1) familyCode = linkedFamilies[0];
    }
    if (!familyCode) continue;
    const pairKey = key(familyCode, row.articleCode);
    const group = inputRowsByFamilyAndArticleCode.get(pairKey) || [];
    group.push(row);
    inputRowsByFamilyAndArticleCode.set(pairKey, group);
  }

  for (const [index, row] of rows.entries()) {
    const source = { sheet: row?.sourceSheet || '', row: row?.sourceRow ?? index + 1, articleCode: row?.articleCode || '' };
    const invalidKeys = Object.keys(row || {}).filter((field) => !VALID_FIELDS.has(field));
    if (invalidKeys.length) {
      conflicts.push({ ...source, code: 'UNSUPPORTED_FIELDS', message: `Campos no permitidos: ${invalidKeys.join(', ')}` });
      continue;
    }

    const missing = ['articleCode', 'name'].filter((field) => typeof row?.[field] !== 'string' || !row[field].length);
    if (missing.length) {
      conflicts.push({ ...source, code: 'REQUIRED_FIELDS_MISSING', message: `Campos obligatorios: ${missing.join(', ')}` });
      continue;
    }
    if (row.articleCode.length > 50 || row.name.length > 200 || (row.description && row.description.length > 500)) {
      conflicts.push({ ...source, code: 'FIELD_LENGTH_EXCEEDED', message: 'El texto supera el límite del modelo MES.' });
      continue;
    }
    const normalizedName = normalizeIdentityText(row.name);
    if (row.familyCode !== undefined && (typeof row.familyCode !== 'string' || !row.familyCode)) {
      conflicts.push({ ...source, code: 'INVALID_FAMILY_CODE', message: 'familyCode debe ser una clave literal no vacía cuando se proporciona.' });
      continue;
    }

    const initialCandidates = values(snapshot, 'materials').filter((material) => material.articleCode === row.articleCode);
    let familyCode = row.familyCode;
    const linkedFamilies = [...new Set(initialCandidates.filter(notDeleted).map((material) => material.familyCode).filter(Boolean))];
    if (!familyCode) {
      if (linkedFamilies.length === 1) familyCode = linkedFamilies[0];
      else if (linkedFamilies.length > 1) {
        conflicts.push({ ...source, code: 'FAMILY_IDENTITY_AMBIGUOUS', message: 'La clave está relacionada con más de una familia vigente; no se elige automáticamente.' });
        continue;
      }
    }
    if (!familyCode) {
      conflicts.push({ ...source, code: 'FAMILY_REFERENCE_REQUIRED', message: 'No hay una familia inequívoca para esta alta; la familia es obligatoria en MES.' });
      continue;
    }

    const inputIdentity = sourceIdentity(row, familyCode);
    if (seenIdentity.has(inputIdentity)) {
      conflicts.push({ ...source, code: 'DUPLICATE_INPUT_IDENTITY', message: 'El lote repite la misma identidad compuesta de material.' });
      continue;
    }
    seenIdentity.add(inputIdentity);

    const families = values(snapshot, 'families').filter((item) => item.code === familyCode);
    if (families.length !== 1 || !active(families[0])) {
      conflicts.push({ ...source, code: 'FAMILY_REFERENCE_UNRESOLVED', message: `La familia ${familyCode} no existe como referencia activa única; no se crean familias automáticamente.` });
      continue;
    }
    const family = families[0];

    const codes = values(snapshot, 'materialCodes').filter((item) => item.code === row.articleCode);
    if (codes.length > 1 || (codes.length === 1 && !active(codes[0]))) {
      conflicts.push({ ...source, code: 'ARTICLE_CODE_REFERENCE_CONFLICT', message: 'El código de artículo está duplicado, inactivo o eliminado; no se restaura ni sustituye.' });
      continue;
    }
    const materialCode = codes[0] || null;

    const resolveOptional = (field, collection, label) => {
      const sourceValue = row[field];
      if (typeof sourceValue !== 'string' || sourceValue === '') return null;
      const matches = values(snapshot, collection).filter((item) => item.code === sourceValue || item.name === sourceValue);
      if (matches.length !== 1 || !active(matches[0])) {
        warnings.push({ ...source, code: `OPTIONAL_${label.toUpperCase()}_UNRESOLVED`, value: sourceValue, message: `${label} no tiene una referencia activa única exacta; se conserva el vínculo vigente o queda nulo.` });
        return null;
      }
      return matches[0];
    };
    const brand = resolveOptional('brandCode', 'brands', 'brand');
    const type = resolveOptional('typeCode', 'types', 'type');
    const baseUnit = resolveOptional('baseUnitCode', 'units', 'base unit');
    const stockUnit = resolveOptional('stockUnitCode', 'units', 'stock unit');
    const sourceLocation = resolveOptional('sourceLocation', 'locations', 'location');

    const materialCandidates = values(snapshot, 'materials').filter((item) => item.familyCode === familyCode && item.articleCode === row.articleCode);
    const activeCandidates = materialCandidates.filter(notDeleted);
    if (!activeCandidates.length && initialCandidates.some((item) => normalizeIdentityText(item.name) === normalizedName)) {
      conflicts.push({ ...source, code: 'CROSS_FAMILY_IDENTITY_REQUIRES_REVIEW', message: 'La clave y descripción ya identifican un material de otra familia; no se reasigna ni se duplica automáticamente.' });
      continue;
    }
    if (materialCandidates.some((item) => !notDeleted(item)) && !activeCandidates.length) {
      conflicts.push({ ...source, code: 'DELETED_MATERIAL_MATCH', message: 'Existe una identidad soft-deleted; el importador no la restaura ni crea un sustituto.' });
      continue;
    }

    const optionalFields = [
      ['brandCode', 'brand_id', brand], ['typeCode', 'type_id', type],
      ['baseUnitCode', 'base_unit_id', baseUnit], ['stockUnitCode', 'stock_unit_id', stockUnit],
    ];
    const mapped = {};
    for (const [sourceField, targetField, ref] of optionalFields) {
      if (Object.hasOwn(row, sourceField) && row[sourceField] && ref) mapped[targetField] = ref.id;
    }
    if (Object.hasOwn(row, 'sourceLocation') && row.sourceLocation && sourceLocation) {
      mapped.default_location_id = sourceLocation.id;
    }

    const referenceFields = Object.entries(mapped).filter(([field]) => field !== 'default_location_id');
    const matchesReferences = (candidate) => referenceFields.every(([field, id]) => Number(candidate[field]) === Number(id));
    const resolveSourceReference = (sourceRow, field, collection) => {
      const sourceValue = sourceRow?.[field];
      if (typeof sourceValue !== 'string' || !sourceValue) return null;
      const matches = values(snapshot, collection).filter((item) => item.code === sourceValue || item.name === sourceValue);
      return matches.length === 1 && active(matches[0]) ? matches[0] : null;
    };
    const canReferenceCandidate = (candidate, sourceRow) => {
      const refs = [
        ['brandCode', 'brands', 'brand_id'], ['typeCode', 'types', 'type_id'],
        ['baseUnitCode', 'units', 'base_unit_id'], ['stockUnitCode', 'units', 'stock_unit_id'],
      ].flatMap(([sourceField, collection, targetField]) => {
        const ref = resolveSourceReference(sourceRow, sourceField, collection);
        return ref ? [[targetField, ref.id]] : [];
      });
      const hasTypeAndBrand = Boolean(
        resolveSourceReference(sourceRow, 'typeCode', 'types')
        && resolveSourceReference(sourceRow, 'brandCode', 'brands'));
      const location = resolveSourceReference(sourceRow, 'sourceLocation', 'locations');
      const sufficientEvidence = hasTypeAndBrand || refs.length + (location ? 1 : 0) >= 3;
      return sufficientEvidence && refs.length > 0
        && refs.every(([field, id]) => Number(candidate[field]) === Number(id));
    };
    const isUniqueSourceClaim = (candidate) => {
      const group = inputRowsByFamilyAndArticleCode.get(key(familyCode, row.articleCode)) || [row];
      const exactNames = group.filter((sourceRow) => normalizeIdentityText(sourceRow.name) === normalizeIdentityText(candidate.name));
      let claimants = exactNames.length
        ? exactNames
        : group.filter((sourceRow) => canReferenceCandidate(candidate, sourceRow));
      if (!exactNames.length && candidate.default_location_id != null) {
        const exactLocations = claimants.filter((sourceRow) => {
          const location = resolveSourceReference(sourceRow, 'sourceLocation', 'locations');
          return location && Number(location.id) === Number(candidate.default_location_id);
        });
        if (exactLocations.length) claimants = exactLocations;
      }
      return claimants.length === 1 && claimants[0] === row;
    };
    const nameMatches = activeCandidates.filter((candidate) => normalizeIdentityText(candidate.name) === normalizedName);
    let existing = null;
    if (nameMatches.length === 1) existing = nameMatches[0];
    else if (nameMatches.length > 1) {
      const referenceMatches = nameMatches.filter(matchesReferences);
      if (referenceMatches.length === 1) existing = referenceMatches[0];
      else {
        const candidatesForLocation = referenceMatches.length > 1 ? referenceMatches : nameMatches;
        const locationMatches = sourceLocation
          ? candidatesForLocation.filter((candidate) => Number(candidate.default_location_id) === Number(sourceLocation.id))
          : [];
        if (locationMatches.length === 1) existing = locationMatches[0];
        else {
          conflicts.push({ ...source, code: 'MATERIAL_IDENTITY_AMBIGUOUS', message: 'Varias identidades MES tienen el mismo nombre normalizado y las referencias/localidad no resuelven un único ID.' });
          continue;
        }
      }
    }

    if (!existing && nameMatches.length === 0 && activeCandidates.length) {
      const hasTypeAndBrand = Object.hasOwn(mapped, 'type_id') && Object.hasOwn(mapped, 'brand_id');
      const sufficientEvidence = hasTypeAndBrand || referenceFields.length + (sourceLocation ? 1 : 0) >= 3;
      const referenceMatches = activeCandidates.filter(matchesReferences);
      let fallback = referenceMatches.length === 1 ? referenceMatches[0] : null;
      if (!fallback && referenceMatches.length > 1 && sourceLocation) {
        const locationMatches = referenceMatches.filter((candidate) => Number(candidate.default_location_id) === Number(sourceLocation.id));
        if (locationMatches.length === 1) fallback = locationMatches[0];
      }
      const clearlyDistinctTypeAndBrand = Boolean(brand && type) && activeCandidates.every((candidate) =>
        candidate.brand_id != null && candidate.type_id != null
        && Number(candidate.brand_id) !== Number(brand.id)
        && Number(candidate.type_id) !== Number(type.id));
      if (sufficientEvidence && fallback) existing = fallback;
      else if (!clearlyDistinctTypeAndBrand) {
        conflicts.push({ ...source, code: 'MATERIAL_IDENTITY_AMBIGUOUS', message: 'La familia y clave ya tienen candidatos, pero nombre y evidencia compuesta no justifican una actualización ni una nueva identidad automática.' });
        continue;
      }
    }
    if (existing && !isUniqueSourceClaim(existing)) {
      conflicts.push({ ...source, code: 'MATERIAL_IDENTITY_AMBIGUOUS', message: 'Otra fila del lote también puede reclamar la identidad histórica; no se asigna por orden de entrada.' });
      continue;
    }
    if (existing) {
      const identityReferenceChanges = Object.entries(mapped).filter(([field, id]) =>
        field !== 'default_location_id' && Number(existing[field]) !== Number(id));
      if (identityReferenceChanges.length) {
        conflicts.push({ ...source, code: 'MATERIAL_IDENTITY_REFERENCE_MISMATCH', message: 'La clave y el nombre coinciden, pero una o más referencias de identidad difieren; no se reasigna el material existente automáticamente.' });
        continue;
      }
    }
    if (existing && claimedMaterialIds.has(existing.id)) {
      conflicts.push({ ...source, code: 'MATERIAL_IDENTITY_AMBIGUOUS', message: 'Más de una fila de entrada resolvería al mismo ID MES; no se fusionan identidades.' });
      continue;
    }

    if (existing) {
      claimedMaterialIds.add(existing.id);
      const patch = {};
      if (existing.name !== row.name) patch.name = row.name;
      if (Object.hasOwn(row, 'description') && existing.description !== row.description) patch.description = row.description;
      for (const [field, id] of Object.entries(mapped)) if (existing[field] !== id) patch[field] = id;
      items.push({ ...source, action: Object.keys(patch).length ? 'update' : 'unchanged', materialId: existing.id, codeId: existing.materialCodeId, patch });
      continue;
    }

    if (!materialCode && row.name.length > 100) {
      conflicts.push({ ...source, code: 'MATERIAL_CODE_NAME_TOO_LONG', message: 'La descripción excede el límite de 100 caracteres de material_codes; no se trunca.' });
      continue;
    }
    const sequenceIdentity = key(familyCode, row.articleCode);
    const next = nextConsecutiveByIdentity.has(sequenceIdentity)
      ? nextConsecutiveByIdentity.get(sequenceIdentity) + 1
      : materialCandidates
        .map((item) => Number.parseInt(item.internal_consecutive, 10))
        .filter(Number.isFinite)
        .reduce((max, number) => Math.max(max, number), 0) + 1;
    const consecutive = String(next).padStart(3, '0');
    nextConsecutiveByIdentity.set(sequenceIdentity, next);
    const internalCode = internalCodeFor(familyCode, row.articleCode, consecutive);
    if (next > 999 || internalCode.length > 50 || !/^[A-Z0-9-]+-\d{3}$/.test(internalCode)) {
      conflicts.push({ ...source, code: 'GENERATED_INTERNAL_CODE_INVALID', message: 'No pudo generarse un internal_code técnico válido dentro de los límites del modelo.' });
      continue;
    }
    if (plannedInternalCodes.has(internalCode) || values(snapshot, 'materials').some((item) => item.internal_code === internalCode)) {
      conflicts.push({ ...source, code: 'GENERATED_INTERNAL_CODE_COLLISION', message: 'El internal_code derivado ya existe; no se reemplaza ni sobrescribe.' });
      continue;
    }
    plannedInternalCodes.add(internalCode);

    items.push({
      ...source, action: 'create', materialId: null, codeId: materialCode?.id ?? null,
      createMaterialCode: !materialCode, familyId: family.id,
      material: {
        family_id: family.id,
        material_code_id: materialCode?.id ?? null,
        internal_consecutive: consecutive,
        internal_code: internalCode,
        name: row.name,
        ...(Object.hasOwn(row, 'description') ? { description: row.description } : {}),
        brand_id: mapped.brand_id ?? null,
        type_id: mapped.type_id ?? null,
        base_unit_id: mapped.base_unit_id ?? null,
        stock_unit_id: mapped.stock_unit_id ?? null,
        ...(Object.hasOwn(mapped, 'default_location_id') ? { default_location_id: mapped.default_location_id } : {}),
        status: 'DRAFT',
        is_active: false,
      },
    });
  }

  return { items, warnings, conflicts, counts: {
    create: items.filter((item) => item.action === 'create').length,
    update: items.filter((item) => item.action === 'update').length,
    unchanged: items.filter((item) => item.action === 'unchanged').length,
    warnings: warnings.length,
    conflicts: conflicts.length,
  } };
}

class CatalogImportConflictError extends Error {
  constructor(plan) {
    super(`Catálogo bloqueado: ${plan.conflicts.length} conflictos; no se aplicó ninguna fila.`);
    this.name = 'CatalogImportConflictError';
    this.plan = plan;
  }
}

async function runCatalogImport(rows, repository, { apply = false } = {}) {
  if (!apply) return repository.readOnly(async (transaction) => buildCatalogImportPlan(rows, await repository.snapshot(transaction)));
  return repository.transaction(async (transaction) => {
    await repository.lock(transaction);
    const plan = buildCatalogImportPlan(rows, await repository.snapshot(transaction));
    if (plan.conflicts.length) throw new CatalogImportConflictError(plan);

    const sourceNamesByCode = new Map();
    for (const row of rows) {
      const names = sourceNamesByCode.get(row.articleCode) || new Set();
      names.add(row.name);
      sourceNamesByCode.set(row.articleCode, names);
    }
    const codeIds = new Map();
    for (const item of plan.items) {
      if (item.action === 'unchanged') continue;
      if (item.action === 'update') {
        await repository.updateMaterial(item.materialId, item.patch, transaction);
        continue;
      }
      let materialCodeId = item.codeId || codeIds.get(item.articleCode);
      if (!materialCodeId) {
        const sourceNames = sourceNamesByCode.get(item.articleCode);
        const name = sourceNames?.size > 1
          ? item.articleCode
          : rows.find((row) => row.articleCode === item.articleCode).name;
        // A shared official code cannot truthfully own either of several product names.
        // The per-material names remain literal; use the official code as a neutral parent label.
        const code = await repository.createMaterialCode({ code: item.articleCode, name, is_active: true }, transaction);
        materialCodeId = code.id;
        codeIds.set(item.articleCode, materialCodeId);
      }
      await repository.createMaterial({ ...item.material, material_code_id: materialCodeId }, transaction);
    }
    return { ...plan, applied: true };
  });
}

module.exports = { buildCatalogImportPlan, runCatalogImport, CatalogImportConflictError };
