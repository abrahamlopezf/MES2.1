'use strict';

// Offline integrity check. A positive result is eligibility for human review.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const EXCLUDED_FROM_GATE_STATUS = 'EXCLUDED FROM GATE — NOT CERTIFIED';
const APPROVED_EXCLUSION_IDS = new Set(['RUN-08', 'RUN-14']);

function readArtifact(root, reference) {
  if (!reference || typeof reference.file !== 'string' || !/^[a-f0-9]{64}$/i.test(reference.sha256 || '') ||
      path.isAbsolute(reference.file) || reference.file.split(/[\\/]/).includes('..')) throw new Error('Referencia inválida');
  const file = path.resolve(root, reference.file);
  const stat = fs.lstatSync(file);
  const real = fs.realpathSync(file);
  const relative = path.relative(root, real);
  if (!stat.isFile() || stat.isSymbolicLink() || !relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Archivo fuera del almacén autorizado');
  }
  const bytes = fs.readFileSync(real);
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== reference.sha256.toLowerCase()) throw new Error('Huella incorrecta');
  return bytes;
}

function validate(manifest, directory) {
  const root = fs.realpathSync(directory);
  const errors = [];
  const candidate = manifest?.candidate;
  const treeSha256 = manifest?.treeSha256;
  if (manifest?.version !== 1 || typeof candidate !== 'string' || !/^[a-f0-9]{40}$/i.test(candidate)) errors.push('Revisión de candidato inválida');
  if (typeof treeSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(treeSha256)) errors.push('Inventario del candidato inválido');
  function review(reference, purpose, decision) {
    try {
      const record = JSON.parse(readArtifact(root, reference).toString('utf8'));
      if (record.candidate !== candidate || record.treeSha256 !== treeSha256 || record.purpose !== purpose || record.decision !== decision ||
          typeof record.reviewer !== 'string' || !record.reviewer.trim() || typeof record.approvalRef !== 'string' || !record.approvalRef.trim()) {
        throw new Error('Revisión no vinculada o incompleta');
      }
      if (!Array.isArray(record.sources) || !record.sources.length) throw new Error('Falta evidencia fuente');
      for (const source of record.sources) readArtifact(root, source);
    } catch (error) { errors.push(`${purpose}: ${error.message}`); }
  }
  const runs = Array.isArray(manifest?.runs) ? manifest.runs : [];
  const byId = new Map(runs.map(run => [run?.id, run]));
  if (runs.length !== 20 || byId.size !== 20) errors.push('Se requieren veinte escenarios únicos en la matriz');
  for (let n = 1; n <= 20; n++) {
    const id = `RUN-${String(n).padStart(2, '0')}`;
    const run = byId.get(id);
    if (APPROVED_EXCLUSION_IDS.has(id)) {
      if (run?.status !== EXCLUDED_FROM_GATE_STATUS) {
        errors.push(`${id}: requiere la exclusión aprobada del gate y conserva estado no certificado`);
      } else {
        review(run.review, id, 'EXCLUDED');
      }
    } else if (run?.status === 'PASS') review(run.review, id, 'PASS');
    else if (run?.status === EXCLUDED_FROM_GATE_STATUS || run?.status === 'EXCLUDED') {
      if (!APPROVED_EXCLUSION_IDS.has(id)) errors.push(`${id}: exclusión del gate no aprobada`);
      else review(run.review, id, 'EXCLUDED');
    }
    else errors.push(`${id}: pendiente o sin aceptación`);
  }
  for (const purpose of ['BUILD', 'SECURITY', 'INTEGRATION', 'RBAC_CONCURRENCY', 'QA_IDENTITY_GUARDS_FINGERPRINT', 'CATALOG_DRY_RUN', 'UAT_APPROVAL', 'UAT_ACCEPTANCE', 'PRODUCTION_CHANGE_APPROVAL', 'RECOVERY_READINESS']) {
    review(manifest?.reviews?.[purpose], purpose, 'APPROVED');
  }
  return {
    eligibleForReview: errors.length === 0,
    authorizesDeployment: false,
    requiredRunCount: 18,
    excludedRuns: ['RUN-08', 'RUN-14'],
    errors,
  };
}

if (require.main === module) {
  try {
    const [manifestFile, directory] = process.argv.slice(2);
    if (!manifestFile || !directory || process.argv.length !== 4) throw new Error('Uso: manifiesto.json directorio-evidencias');
    const result = validate(JSON.parse(fs.readFileSync(manifestFile, 'utf8')), directory);
    console.log(JSON.stringify(result, null, 2));
    if (!result.eligibleForReview) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { validate };
