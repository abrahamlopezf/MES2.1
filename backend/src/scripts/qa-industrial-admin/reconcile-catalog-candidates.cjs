'use strict';

// Reconciles two protected catalog candidates without copying customer values
// or authorizing an import. The output is a hash-only row crosswalk.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BASE = path.join('C:/Users/maicr/AppData/Local/TraceFlow');
const AUTO_PATH = path.join(BASE, 'catalog-resolution-20261210', 'catalogo_candidato_automatico.json');
const DELIVERY = path.join(BASE, 'go-live-delivery-20261211');
const FINAL_PATH = path.join(DELIVERY, 'catalog-import-input-final-20261213.NOT_AUTHORIZED.json');
const EXCLUSION_PATH = path.join(DELIVERY, 'catalog-excluded-14-row-manifest-20261213.NOT_AUTHORIZED.json');
const RESOLUTION_PATH = path.join(DELIVERY, 'catalog-resolution-final-20261213.NOT_AUTHORIZED.json');
const OUTPUT_PATH = path.join(BASE, 'catalog-resolution-20261210', 'catalog-reconciliation-20261214.v1.json');

const EXPECTED = Object.freeze({
  [AUTO_PATH]: '039D143DD787074291B1FBF61C83FDD20963FF6C2D5DAC63AEAF872B43207F6A',
  [FINAL_PATH]: '8B9279B4FEFA17455A5D8CB7F788DC2B637809682EB00E16C5515A00F898F602',
  [EXCLUSION_PATH]: '3353C80D881226237BDB68073271F6CFD0C67F9550D08F6FB1E3A096EC960153',
  [RESOLUTION_PATH]: 'B9DEB93FA9FBAFD0723F8B0B7A409B15A615DB8F55A2A8E2111C311B9B59CDCB',
});

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex').toUpperCase();
}

function readPinnedJson(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Catalog source must be a regular file.');
  const bytes = fs.readFileSync(file);
  const digest = sha256(bytes);
  if (digest !== EXPECTED[file]) throw new Error('Catalog source SHA-256 differs from its pinned candidate.');
  return { digest, document: JSON.parse(bytes.toString('utf8')) };
}

function sourceKey(row) {
  const sheet = String(row?.sourceSheet || '').normalize('NFC').trim();
  const number = Number(row?.sourceRow);
  if (!sheet || !Number.isSafeInteger(number) || number < 1) throw new Error('Catalog row has no stable source reference.');
  return `${sheet}\u0000${number}`;
}

function sourceKeyFromResolution(row) {
  return sourceKey(row?.source);
}

function hashReference(key) {
  return sha256(Buffer.from(key, 'utf8'));
}

function buildReconciliation() {
  const auto = readPinnedJson(AUTO_PATH);
  const final = readPinnedJson(FINAL_PATH);
  const exclusions = readPinnedJson(EXCLUSION_PATH);
  const resolution = readPinnedJson(RESOLUTION_PATH);
  const autoRows = auto.document;
  const finalRows = final.document;
  const resolutionRows = resolution.document.rows;
  const excludedRows = exclusions.document.rows;
  if (!Array.isArray(autoRows) || autoRows.length !== 507 || !Array.isArray(finalRows) || finalRows.length !== 1077 ||
      !Array.isArray(resolutionRows) || resolutionRows.length !== 1085 || !Array.isArray(excludedRows) || excludedRows.length !== 14 ||
      resolution.document.status !== 'FINAL_CANDIDATE_NOT_AUTHORIZED_FOR_LOAD' ||
      ![false, 0].includes(exclusions.document.productionWrites)) {
    throw new Error('Pinned catalog candidate counts or non-executable status differ from the approved reconciliation scope.');
  }

  const resolutionByKey = new Map();
  for (const row of resolutionRows) {
    const key = sourceKeyFromResolution(row);
    if (resolutionByKey.has(key)) throw new Error('Duplicate source row in final resolution.');
    resolutionByKey.set(key, row);
  }
  const excludedByRef = new Map(excludedRows.map((row) => [String(row.sourceRowRef), row]));
  if (excludedByRef.size !== excludedRows.length) throw new Error('Duplicate source references in exclusion manifest.');
  const autoByKey = new Map(autoRows.map((row) => [sourceKey(row), row]));
  const finalByKey = new Map(finalRows.map((row) => [sourceKey(row), row]));
  if (autoByKey.size !== autoRows.length || finalByKey.size !== finalRows.length) throw new Error('Duplicate source references in candidate input.');

  const keys = [...new Set([...autoByKey.keys(), ...finalByKey.keys()])].sort();
  const crosswalk = keys.map((key) => {
    const autoRow = autoByKey.get(key);
    const finalRow = finalByKey.get(key);
    const resolved = resolutionByKey.get(key);
    if (finalRow && !resolved) throw new Error('A later candidate row has no final resolution evidence.');
    const changedFields = autoRow && finalRow
      ? [...new Set([...Object.keys(autoRow), ...Object.keys(finalRow)])]
        .filter((field) => JSON.stringify(autoRow[field]) !== JSON.stringify(finalRow[field])).sort()
      : [];
    const excluded = resolved ? excludedByRef.get(String(resolved.sourceRowRef)) : undefined;
    return {
      sourceReferenceSha256: hashReference(key),
      inAutomatic507: Boolean(autoRow),
      inFinal1077: Boolean(finalRow),
      differingFields: changedFields,
      finalIdentityDecision: resolved?.identity?.decision || null,
      historicalPlanAction: resolved?.identity?.historicalPlanAction || null,
      excludedCategory: excluded?.category || null,
    };
  });

  const overlapRows = keys.filter((key) => autoByKey.has(key) && finalByKey.has(key));
  const changedRows = crosswalk.filter((row) => row.inAutomatic507 && row.inFinal1077 && row.differingFields.length);
  const differingFieldCounts = {};
  for (const row of changedRows) for (const field of row.differingFields) differingFieldCounts[field] = (differingFieldCounts[field] || 0) + 1;
  const automaticOnly = crosswalk.filter((row) => row.inAutomatic507 && !row.inFinal1077);
  const finalOnly = crosswalk.filter((row) => !row.inAutomatic507 && row.inFinal1077);
  if (keys.length !== 1080 || overlapRows.length !== 504 || changedRows.length !== 3 ||
      JSON.stringify(Object.fromEntries(Object.entries(differingFieldCounts).sort())) !== JSON.stringify({ brandCode: 1, familyCode: 2 }) ||
      automaticOnly.length !== 3 || automaticOnly.some((row) => !row.excludedCategory) || finalOnly.length !== 573 ||
      finalRows.some((row) => !resolutionByKey.has(sourceKey(row)))) {
    throw new Error('Catalog reconciliation does not match the independently verified 507/1,077 overlap and exception counts.');
  }

  const excludedManifestCrosswalk = excludedRows.map((excluded) => {
    const reference = String(excluded.sourceRowRef || '');
    if (!reference || !excluded.category) throw new Error('Exclusion manifest row is missing its source reference or category.');
    const resolved = resolutionRows.find((row) => String(row.sourceRowRef) === reference);
    const key = resolved ? sourceKeyFromResolution(resolved) : null;
    return {
      sourceReferenceSha256: sha256(Buffer.from(reference, 'utf8')),
      category: String(excluded.category),
      linkedToFinalResolution: Boolean(resolved),
      inAutomatic507: Boolean(key && autoByKey.has(key)),
      inFinal1077: Boolean(key && finalByKey.has(key)),
    };
  });
  const exclusionCategoryCounts = {};
  for (const row of excludedManifestCrosswalk) exclusionCategoryCounts[row.category] = (exclusionCategoryCounts[row.category] || 0) + 1;
  if (excludedManifestCrosswalk.length !== 14 ||
      exclusionCategoryCounts.FAMILY_CLARIFICATION !== 6 ||
      exclusionCategoryCounts.IDENTITY_EVIDENCE_REQUIRED !== 6 ||
      exclusionCategoryCounts.OUT_OF_SCOPE_OTR !== 2 ||
      excludedManifestCrosswalk.filter((row) => row.inAutomatic507).length !== 3 ||
      excludedManifestCrosswalk.some((row) => row.inFinal1077)) {
    throw new Error('The exact 14-row exception manifest is not reconciled to the candidate sets.');
  }

  const decisionCounts = {};
  for (const row of crosswalk) {
    if (row.finalIdentityDecision) decisionCounts[row.finalIdentityDecision] = (decisionCounts[row.finalIdentityDecision] || 0) + 1;
  }
  const payload = {
    format: 'traceflow-catalog-candidate-reconciliation',
    version: 1,
    generatedAt: new Date().toISOString(),
    status: 'RECONCILED_CANDIDATES_NOT_AUTHORIZED_FOR_LOAD',
    applied: false,
    productionWrites: false,
    qaCatalogImportPerformed: false,
    sourcePackages: {
      automaticCandidate: { sha256: auto.digest, rows: autoRows.length },
      finalCandidate: { sha256: final.digest, rows: finalRows.length, status: resolution.document.status },
      exclusionManifest: { sha256: exclusions.digest, rows: excludedRows.length },
      finalResolution: { sha256: resolution.digest, rows: resolutionRows.length },
    },
    reconciliation: {
      uniqueSourceRows: keys.length,
      officialSourceRows: 1091,
      overlappingRows: overlapRows.length,
      identicalOverlaps: overlapRows.length - changedRows.length,
      overlappingRowsWithDifferentFields: changedRows.length,
      differingFieldNames: Object.keys(differingFieldCounts).sort(),
      differingFieldCounts,
      automaticOnlyRows: automaticOnly.length,
      automaticOnlyRowsExcludedByManifest: automaticOnly.filter((row) => row.excludedCategory).length,
      finalOnlyRows: finalOnly.length,
      excludedManifestRows: excludedRows.length,
      excludedManifestCategoryCounts: exclusionCategoryCounts,
      excludedRowsLinkedToResolution: excludedManifestCrosswalk.filter((row) => row.linkedToFinalResolution).length,
      excludedRowsWithoutCandidateMembership: excludedManifestCrosswalk.filter((row) => !row.inAutomatic507 && !row.inFinal1077).length,
      identityDecisionCounts: decisionCounts,
    },
    decisionsPreservedAtRowLevel: true,
    rowCrosswalk: crosswalk,
    excludedManifestCrosswalk,
    authorization: 'The later package remains explicitly NOT_AUTHORIZED_FOR_LOAD; this artifact reconciles decisions and does not authorize import.',
  };
  return payload;
}

function writeOnce(file, payload) {
  const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
  return { file, sha256: sha256(bytes), bytes: bytes.length };
}

if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== '--write-protected-reconciliation') {
    process.stderr.write('Usage: node reconcile-catalog-candidates.cjs --write-protected-reconciliation\n');
    process.exitCode = 2;
  } else {
    try {
      const payload = buildReconciliation();
      const output = writeOnce(OUTPUT_PATH, payload);
      process.stdout.write(`${JSON.stringify({ ...output, ...payload.reconciliation, status: payload.status, applied: payload.applied })}\n`);
    } catch (error) {
      process.stderr.write(`Catalog reconciliation failed closed: ${error.message}\n`);
      process.exitCode = 1;
    }
  }
}

module.exports = { buildReconciliation, OUTPUT_PATH };
