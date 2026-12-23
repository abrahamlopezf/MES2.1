'use strict';

// Offline inspection only. The caller must obtain `chain` from the v3 verifier.
const v2 = require('../../backend/src/scripts/qa-industrial-admin/industrial-certification-baseline-extension.v2.cjs');
const { getFormulaOutputColorLabel, normalizeOutputColor } = require('../../backend/src/modules/extrusion/services/formulaColorRules');

function inspectRun01V3(chain, expectedInstanceId) {
  const document = chain?.document;
  const parent = chain?.parent;
  const e = parent?.document?.extensionEvidence;
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(String(expectedInstanceId || '')) ||
      chain?.chainVersion !== 3 || chain?.version !== 3 || document?.status !== 'SEALED' ||
      document?.target?.instanceId !== expectedInstanceId || document?.target?.database !== 'sistema_enterprise_qa_industrial_disposable' ||
      document?.target?.host !== '127.0.0.1' || Number(document?.target?.port) !== 5432 || document?.target?.marker !== 'traceflow-qa-industrial-disposable-v1' ||
      document?.extensionEvidence?.guards?.before !== 60 || document?.extensionEvidence?.guards?.after !== 60 ||
      parent?.chainVersion !== 2 || document?.parentSeal?.fileSha256 !== parent.fileSha256 ||
      !/^[a-f0-9]{64}$/i.test(String(chain.fileSha256 || '')) || !/^[a-f0-9]{64}$/i.test(String(parent.fileSha256 || ''))) {
    throw new Error('RUN01 requires the independently verified v3 chain and exact v2 parent with 60 guards.');
  }
  v2.assertFixtureCatalog(e?.fixtureCatalog);
  const catalog = e.fixtureCatalog;
  const scope = e.catalogScope;
  const ids = scope?.insertedRecordIds;
  if (scope?.run01?.status !== 'FIXTURE_ONLY_NOT_EXECUTED' || !ids || ids.materialIds?.length !== 6 ||
      Number(scope.run01.formulaId) !== Number(ids.formulaIds?.[0]) ||
      Number(scope.run01.ptiProductId) !== Number(ids.ptiProductIds?.[0]) || Number(scope.run01.bomId) !== Number(ids.bomId)) {
    throw new Error('RUN01 sealed v2 formula, PTI, BOM and six material references are required.');
  }
  const formula = catalog.records.formula;
  const pti = catalog.records.pti;
  const label = getFormulaOutputColorLabel(formula);
  const blockers = [];
  if (!label || normalizeOutputColor(label) !== normalizeOutputColor(pti.color)) {
    blockers.push('FORMULA_PTI_COLOR_NOT_RESOLVABLE');
  }
  // The legacy visible gate still stops before operational execution. A
  // successful catalog inspection cannot certify a completed industrial run.
  blockers.push('VISIBLE_OPERATIONAL_CHAIN_AND_GENERATED_IDENTITIES_NOT_BOUND');
  return Object.freeze({ status: 'BLOCKED', chainSha256: chain.fileSha256, parentSha256: parent.fileSha256,
    formulaId: Number(ids.formulaIds[0]), ptiId: Number(ids.ptiProductIds[0]), bomId: Number(ids.bomId),
    materialIds: Object.freeze(ids.materialIds.map(Number)), formulaCode: formula.code, formulaOutputColor: label,
    ptiColor: pti.color, ptiNetUnitWeightKg: Number(pti.net_unit_weight_kg), blockers: Object.freeze(blockers), writes: false });
}

module.exports = { inspectRun01V3 };
