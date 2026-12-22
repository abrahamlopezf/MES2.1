'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildCatalogImportPlan } = require('../modules/materials/catalog-import/catalogImport.service');
const { getInitializationPreparationStatus } = require('./masterDataInitializationPlan');
const { buildLoadPlan } = require('./masterDataInitializationRunner');

const PRIVATE_ROOT = 'C:/Users/maicr/AppData/Local/TraceFlow';
const CATALOG_ROOT = path.join(PRIVATE_ROOT, 'catalog-resolution-20261210');
const DELIVERY_ROOT = path.join(PRIVATE_ROOT, 'go-live-delivery-20261211');
const SOURCES = Object.freeze({
  masterData: {
    file: path.join(CATALOG_ROOT, 'production-master-data-candidate-20261220-v2.json'),
    sha256: 'EB1A38F936045FDCCA257710EB839C6D1D972A3B3708BDB58260037FB21D8998',
  },
  catalog: {
    file: path.join(DELIVERY_ROOT, 'catalog-import-input-final-20261213.NOT_AUTHORIZED.json'),
    sha256: '8B9279B4FEFA17455A5D8CB7F788DC2B637809682EB00E16C5515A00F898F602',
  },
  exclusions: {
    file: path.join(DELIVERY_ROOT, 'catalog-excluded-14-row-manifest-20261213.NOT_AUTHORIZED.json'),
    sha256: '3353C80D881226237BDB68073271F6CFD0C67F9550D08F6FB1E3A096EC960153',
  },
  resolution: {
    file: path.join(DELIVERY_ROOT, 'catalog-resolution-final-20261213.NOT_AUTHORIZED.json'),
    sha256: 'B9DEB93FA9FBAFD0723F8B0B7A409B15A615DB8F55A2A8E2111C311B9B59CDCB',
  },
  priorDryRun: path.join(CATALOG_ROOT, 'catalog-dry-run-1077-current-qa-20261215.json'),
});

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex').toUpperCase();
const sourceRef = (row) => `${String(row.sourceSheet || '')}!${String(row.sourceRow ?? '')}`;
const countBy = (items, key) => items.reduce((counts, item) => {
  const value = key(item) || 'UNCLASSIFIED';
  counts[value] = (counts[value] || 0) + 1;
  return counts;
}, {});

function readPinnedJson(source) {
  const stat = fs.lstatSync(source.file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Catalog package source must be a regular file.');
  const bytes = fs.readFileSync(source.file);
  if (sha256(bytes) !== source.sha256) throw new Error(`Pinned source changed: ${path.basename(source.file)}.`);
  return { document: JSON.parse(bytes.toString('utf8')), bytes };
}

function buildCandidate() {
  const packageSource = readPinnedJson(SOURCES.masterData);
  const catalogSource = readPinnedJson(SOURCES.catalog);
  const exclusionSource = readPinnedJson(SOURCES.exclusions);
  const resolutionSource = readPinnedJson(SOURCES.resolution);
  const priorDryRun = JSON.parse(fs.readFileSync(SOURCES.priorDryRun, 'utf8'));
  const result = JSON.parse(JSON.stringify(packageSource.document));
  const sourceRows = catalogSource.document;
  const exclusions = exclusionSource.document;
  const resolutions = resolutionSource.document.rows;
  const masterData = result.snapshot.masterData;
  const byId = (rows, id) => rows.find((row) => Number(row.id) === Number(id));
  const snapshot = {
    families: masterData.material_families,
    materialCodes: masterData.material_codes,
    brands: masterData.material_brands,
    types: masterData.material_types,
    units: masterData.material_units,
    locations: masterData.material_locations,
    materials: masterData.materials.map((row) => ({
      ...row,
      familyCode: byId(masterData.material_families, row.family_id)?.code,
      articleCode: byId(masterData.material_codes, row.material_code_id)?.code,
      materialCodeId: row.material_code_id,
    })),
  };
  const plan = buildCatalogImportPlan(sourceRows, snapshot);
  const exceptionRefs = new Set(exclusions.rows.map((row) => String(row.sourceRowRef)));
  const candidateRefs = new Set(sourceRows.map(sourceRef));
  if (sourceRows.length !== 1077 || exclusions.rows.length !== 14 ||
      exclusions.rows.some((row) => candidateRefs.has(String(row.sourceRowRef)))) {
    throw new Error('The final catalog candidate overlaps the separately excluded 14-row manifest.');
  }
  if (priorDryRun.input?.sha256 !== SOURCES.catalog.sha256 || priorDryRun.input?.rowCount !== sourceRows.length ||
      priorDryRun.warnings?.length !== 3224 || priorDryRun.conflicts?.length !== 0) {
    throw new Error('The previous 1077-row dry-run evidence does not match its pinned candidate.');
  }

  const resolutionByRef = new Map(resolutions.map((row) => [String(row.sourceRowRef), row]));
  const deferredRefs = new Set(plan.conflicts.map((conflict) => `${conflict.sheet}!${conflict.row}`));
  if (deferredRefs.size !== plan.conflicts.length || plan.items.length + deferredRefs.size !== sourceRows.length) {
    throw new Error('Catalog import plan does not account for every final candidate row exactly once.');
  }
  const formulaMaterialIds = new Set(masterData.formula_ingredients.map((row) => String(row.material_id)));
  const historicalFormulaMaterials = new Set(masterData.materials
    .filter((row) => formulaMaterialIds.has(String(row.id))).map((row) => String(row.id)));
  if (historicalFormulaMaterials.size !== 17 ||
      masterData.formula_ingredients.some((row) => !masterData.materials.some((material) => Number(material.id) === Number(row.material_id)))) {
    throw new Error('The 17 historical formula materials or ingredient relationships are incomplete.');
  }

  const byCode = new Map(masterData.material_codes.map((row) => [String(row.code), row]));
  const sourceNamesByCode = new Map();
  for (const row of sourceRows) {
    const names = sourceNamesByCode.get(row.articleCode) || new Set();
    names.add(row.name);
    sourceNamesByCode.set(row.articleCode, names);
  }
  let nextCodeId = Math.max(0, ...masterData.material_codes.map((row) => Number(row.id) || 0));
  let nextMaterialId = Math.max(0, ...masterData.materials.map((row) => Number(row.id) || 0));
  const codeIds = new Map();
  const createdMaterialIds = [];
  for (const item of plan.items) {
    if (item.action === 'update') {
      const existing = masterData.materials.find((row) => Number(row.id) === Number(item.materialId));
      if (!existing) throw new Error('Resolved catalog update lost its historical material row.');
      const forbiddenIdentityFields = Object.keys(item.patch).filter((field) =>
        ['id', 'family_id', 'material_code_id', 'internal_code'].includes(field));
      if (forbiddenIdentityFields.length) throw new Error('Catalog update attempts to replace a historical identity.');
      Object.assign(existing, item.patch);
      continue;
    }
    if (item.action !== 'create') continue;

    let materialCodeId = item.codeId || codeIds.get(item.articleCode) || byCode.get(String(item.articleCode))?.id;
    if (!materialCodeId) {
      nextCodeId += 1;
      const names = sourceNamesByCode.get(item.articleCode);
      const codeName = names?.size > 1 ? item.articleCode : sourceRows.find((row) => row.articleCode === item.articleCode)?.name;
      const newCode = { id: nextCodeId, code: item.articleCode, name: codeName, is_active: true, deleted_at: null };
      masterData.material_codes.push(newCode);
      byCode.set(String(item.articleCode), newCode);
      codeIds.set(item.articleCode, nextCodeId);
      materialCodeId = nextCodeId;
    }

    nextMaterialId += 1;
    const material = {
      id: nextMaterialId,
      ...item.material,
      material_code_id: materialCodeId,
      deleted_at: null,
    };
    masterData.materials.push(material);
    createdMaterialIds.push(String(nextMaterialId));
  }

  const newCodeIds = new Set(masterData.material_codes.map((row) => String(row.id)));
  const familyIds = new Set(masterData.material_families.map((row) => String(row.id)));
  if (masterData.materials.some((row) => row.material_code_id != null && !newCodeIds.has(String(row.material_code_id))) ||
      masterData.materials.some((row) => row.family_id != null && !familyIds.has(String(row.family_id)))) {
    throw new Error('Merged catalog rows contain an unresolved family or material-code relation.');
  }
  if (masterData.formula_ingredients.some((row) => !masterData.materials.some((material) => Number(material.id) === Number(row.material_id)))) {
    throw new Error('Merged catalog changed a formula ingredient reference.');
  }
  const allMasterRows = Object.values(masterData).flat();
  if (allMasterRows.some((row) => JSON.stringify(row).includes('TEST_ONLY'))) throw new Error('TEST_ONLY material detected in production candidate.');

  const deferredRows = plan.conflicts.map((conflict) => {
    const ref = `${conflict.sheet}!${conflict.row}`;
    const resolution = resolutionByRef.get(ref);
    return {
      sourceSheet: conflict.sheet,
      sourceRow: conflict.row,
      articleCode: conflict.articleCode,
      conflictCode: conflict.code,
      resolutionDecision: resolution?.identity?.decision || 'NO_RESOLUTION',
      historicalPlanAction: resolution?.identity?.historicalPlanAction || null,
      category: exceptionRefs.has(ref) ? 'PREVIOUSLY_EXCLUDED' : 'UAT_IDENTITY_REVIEW_REQUIRED',
    };
  });
  const warningsByCause = countBy(plan.warnings, (warning) => warning.code);
  const deferredByCause = countBy(plan.conflicts, (conflict) => conflict.code);
  const previousWarningsByCause = countBy(priorDryRun.warnings, (warning) => warning.message);
  const counts = Object.fromEntries(Object.entries(masterData).map(([table, rows]) => [table, rows.length]));
  const totalRows = Object.values(counts).reduce((sum, count) => sum + count, 0);
  result.packageVersion = 3;
  result.packageStatus = 'CANDIDATE_NOT_AUTHORIZED_FOR_LOAD_WITH_DEFERRED_CATALOG_IDENTITIES';
  result.manifest.tableRowCounts = counts;
  result.masterDataValidation.tableRowCounts = counts;
  result.masterDataValidation.totalRows = totalRows;
  result.masterDataValidation.catalogIntegration = {
    sourceFinalCandidateSha256: SOURCES.catalog.sha256,
    sourceFinalCandidateRows: sourceRows.length,
    plannedCreate: plan.counts.create,
    plannedUpdate: plan.counts.update,
    unchanged: plan.counts.unchanged,
    deferred: plan.conflicts.length,
    deferredByCause,
    optionalReferenceWarningsByCause: warningsByCause,
    exceptionManifestSha256: SOURCES.exclusions.sha256,
    exceptionRowsKeptSeparate: exclusions.rows.length,
    formulaMaterialsPreserved: historicalFormulaMaterials.size,
  };
  result.warehouseCatalogIntegration = {
    version: 1,
    status: 'OFFLINE_MERGED_CANDIDATE_NOT_AUTHORIZED_FOR_LOAD',
    sourceFinalCandidateSha256: SOURCES.catalog.sha256,
    sourceFinalResolutionSha256: SOURCES.resolution.sha256,
    sourceExclusionManifestSha256: SOURCES.exclusions.sha256,
    sourceRows: sourceRows.length,
    importedRows: plan.items.length,
    importedActions: { create: plan.counts.create, update: plan.counts.update, unchanged: plan.counts.unchanged },
    deferredRows,
    deferredByCause,
    priorExcludedExceptions: exclusions.rows.map((row) => ({
      sourceRowRef: row.sourceRowRef,
      articleCode: row.articleCode,
      category: row.category,
    })),
    optionalReferenceWarningsByCause: warningsByCause,
    previousQaDryRun: {
      inputSha256: priorDryRun.input.sha256,
      sourceRows: priorDryRun.input.rowCount,
      actions: priorDryRun.counts,
      warningsByCause: previousWarningsByCause,
      conflicts: priorDryRun.conflicts.length,
      applied: priorDryRun.applied,
    },
    formulaMaterialIdsPreserved: [...historicalFormulaMaterials].sort((a, b) => Number(a) - Number(b)),
    createdMaterialSourceKeys: createdMaterialIds,
    pendingConfiguration: [...result.pendingConfiguration],
    connectedDryRun: 'NOT_RUN',
    applied: false,
  };
  const offlineStatus = getInitializationPreparationStatus(result);
  if (offlineStatus.status !== 'READY_FOR_OWNER_APPROVAL_WITH_PENDING_CONFIGURATION') {
    throw new Error(`Merged candidate failed the master-data gate: ${offlineStatus.code || offlineStatus.status}.`);
  }
  buildLoadPlan(result);
  return result;
}

function writeCandidate(outputPath) {
  const resolved = path.resolve(outputPath);
  const rel = path.relative(PRIVATE_ROOT, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel) || path.dirname(resolved) !== CATALOG_ROOT) {
    throw new Error('Candidate output must remain in the protected TraceFlow catalog folder.');
  }
  const candidate = buildCandidate();
  const bytes = Buffer.from(`${JSON.stringify(candidate, null, 2)}\n`, 'utf8');
  const descriptor = fs.openSync(resolved, 'wx', 0o600);
  try { fs.writeFileSync(descriptor, bytes); } finally { fs.closeSync(descriptor); }
  return { output: resolved, sha256: sha256(bytes), bytes: bytes.length, totalRows: candidate.masterDataValidation.totalRows };
}

if (require.main === module) {
  try {
    const output = process.argv[2];
    if (output) process.stdout.write(`${JSON.stringify(writeCandidate(output))}\n`);
    else {
      const candidate = buildCandidate();
      process.stdout.write(`${JSON.stringify({
        status: candidate.warehouseCatalogIntegration.status,
        totalRows: candidate.masterDataValidation.totalRows,
        importedRows: candidate.warehouseCatalogIntegration.importedRows,
        actions: candidate.warehouseCatalogIntegration.importedActions,
        deferredRows: candidate.warehouseCatalogIntegration.deferredRows.length,
        deferredByCause: candidate.warehouseCatalogIntegration.deferredByCause,
        optionalReferenceWarningsByCause: candidate.warehouseCatalogIntegration.optionalReferenceWarningsByCause,
        previousQaDryRun: candidate.warehouseCatalogIntegration.previousQaDryRun,
        formulaMaterialsPreserved: candidate.warehouseCatalogIntegration.formulaMaterialIdsPreserved.length,
      })}\n`);
    }
  } catch (failure) {
    process.stderr.write(`Candidate build stopped: ${failure.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { buildCandidate, writeCandidate };
