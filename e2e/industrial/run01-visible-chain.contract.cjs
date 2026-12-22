'use strict';

const FIXTURE_MARKER = 'TEST_ONLY';
const MEASUREMENT_PROVENANCE = 'TEST_ONLY_SYNTHETIC';
const RUN_ID = 'RUN-01';
const APPROVED_FIXTURE = Object.freeze({
  formulaCode: 'F-EXT-CUSTOM-TESTONLY-9D78D4B2D3DE',
  extruderCode: 'EXT-02',
  formulaBatchKg: 500,
  formulaExpectedPieces: 500,
  ptiNetUnitWeightKg: 1,
  loomBomCode: 'ROLLO_TELA',
  loomWidthCm: 50,
  loomTargetWeightGM: 65,
  loomStandardMeters: 100,
  route: Object.freeze(['TELARES', 'LAMINADO', 'CORTE']),
});
const REQUIRED_VISIBLE_STEPS = Object.freeze([
  'receive_material',
  'prepare_mix',
  'activate_mix',
  'record_pti_to_rack',
  'reconcile_and_release_extrusion_rack',
  'load_telares_creel',
  'start_loom_run',
  'finish_roll',
  'read_roll_genealogy',
]);

function block(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function uuid(value, field) {
  const text = String(value || '').toUpperCase();
  if (!/^[A-F0-9]{8}-[A-F0-9]{4}-[1-8][A-F0-9]{3}-[89A-B][A-F0-9]{3}-[A-F0-9]{12}$/.test(text)) {
    block('RUN01_EXECUTION_UUID_INVALID', `${field} debe ser un UUID de ejecución válido.`);
  }
  return text;
}

function positiveId(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) block('RUN01_REFERENCE_INVALID', `${field} debe ser un ID persistido positivo.`);
  return number;
}

function positiveNumber(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) block('RUN01_REFERENCE_INVALID', `${field} debe ser un valor TEST_ONLY positivo explícito.`);
  return number;
}

function requireString(value, field) {
  const text = String(value || '').trim();
  if (!text) block('RUN01_REFERENCE_MISSING', `Falta la referencia TEST_ONLY ${field}.`);
  return text;
}

function isRun01RawMaterialEligible(material) {
  return Number(material?.familyId ?? material?.family_id) === 43
    || String(material?.internalCode ?? material?.internal_code ?? material?.materialCode ?? '').toUpperCase().startsWith('MP-');
}

function requireMarkedMeasurement(measurement, kind, unit, field) {
  if (!measurement || measurement.kind !== kind || String(measurement.unit || '').toLowerCase() !== unit
      || measurement.marker !== FIXTURE_MARKER || measurement.provenance !== MEASUREMENT_PROVENANCE
      || measurement.physicalMeasurement !== false) {
    block('RUN01_SYNTHETIC_MEASUREMENT_INVALID', `${field} requiere un valor explícito TEST_ONLY_SYNTHETIC, no físico, en ${unit}.`);
  }
  positiveNumber(measurement.value, `${field}.value`);
  return measurement;
}

function validateRun01Binding(document, expectedInstanceId) {
  const expectedId = uuid(expectedInstanceId, 'instanceId autorizado');
  if (!document || document.formatVersion !== 1 || document.testOnly !== true || document.marker !== FIXTURE_MARKER
      || document.targetDatabase !== 'sistema_enterprise_qa_industrial_disposable'
      || String(document.instanceId || '').toUpperCase() !== expectedId) {
    block('RUN01_TARGET_BINDING_MISMATCH', 'El archivo protegido debe coincidir con la base disposable industrial, instance_id verificado y marcador TEST_ONLY.');
  }

  const binding = document.runs?.[RUN_ID];
  const executionKey = uuid(binding?.executionKey, 'runs.RUN-01.executionKey');
  const namespace = `TFQA-ORCH-V1-RUN01-${executionKey}`;
  if (!binding || binding.runId !== RUN_ID || binding.testOnly !== true || binding.marker !== FIXTURE_MARKER || binding.namespace !== namespace) {
    block('RUN01_BINDING_INVALID', 'Falta un binding RUN-01 versionado y aislado por namespace de ejecución.');
  }

  const refs = binding.references || {};
  const receipt = refs.receipt || {};
  const mix = refs.mix || {};
  const extrusion = refs.extrusion || {};
  const loom = refs.loom || {};
  const genealogy = refs.genealogy || {};

  requireString(receipt.qrCode, 'references.receipt.qrCode');
  requireString(receipt.folio, 'references.receipt.folio');
  if (!receipt.folio.includes(namespace)) block('RUN01_FIXTURE_SCOPE_MISMATCH', 'El folio de recepción no pertenece al namespace RUN-01.');
  positiveId(receipt.materialId, 'references.receipt.materialId');
  positiveId(receipt.locationId, 'references.receipt.locationId');
  positiveId(receipt.unitId, 'references.receipt.unitId');
  positiveNumber(receipt.quantity, 'references.receipt.quantity');
  positiveNumber(receipt.presentationQuantity, 'references.receipt.presentationQuantity');
  requireString(receipt.presentationUnit, 'references.receipt.presentationUnit');
  requireString(receipt.materialCode, 'references.receipt.materialCode');
  if (receipt.unitId !== 1 || String(receipt.unitCode || '').toUpperCase() !== 'KG') {
    block('RUN01_RECEIPT_UNIT_UNSUPPORTED', 'La recepción usa unit_id=1; el catálogo leído por UI debe confirmar unidad KG antes de escribir.');
  }
  if (receipt.materialEvidence?.verified !== true || receipt.materialEvidence.marker !== FIXTURE_MARKER
      || receipt.materialEvidence.namespace !== namespace || Number(receipt.materialEvidence.materialId) !== Number(receipt.materialId)
      || receipt.materialEvidence.source !== 'AUTHORIZED_TEST_ONLY_SEEDER'
      || String(receipt.materialEvidence.internalCode || '').toUpperCase() !== String(receipt.materialCode).toUpperCase()
      || !isRun01RawMaterialEligible({
        familyId: receipt.materialEvidence.familyId,
        internalCode: receipt.materialEvidence.internalCode,
      })) {
    block('RUN01_MATERIAL_PROVENANCE_MISSING', 'La materia prima debe tener procedencia TEST_ONLY comprobada y cumplir el clasificador raw vigente (family_id=43 o internal_code MP-*).');
  }

  const odc = refs.odc || {};
  if (String(odc.requestedAreaCode || '').toUpperCase() !== 'EXTRUSION'
      || Number(odc.quantityKg) !== APPROVED_FIXTURE.formulaBatchKg
      || !String(odc.notes || '').includes(namespace) || !String(odc.notes || '').includes(FIXTURE_MARKER)) {
    block('RUN01_ODC_BINDING_INCOMPLETE', 'La ODC visible debe solicitar el material exacto a Extrusión por la cantidad del lote y quedar marcada TEST_ONLY con su namespace.');
  }

  if (Number(mix.formulaId) <= 0 || Number(mix.extruderId) <= 0 || !Array.isArray(mix.containerQrCodes)
      || mix.containerQrCodes.length !== 1 || !Array.isArray(mix.inputs) || mix.inputs.length !== 1) {
    block('RUN01_MIX_BINDING_INCOMPLETE', 'Faltan fórmula activa, extrusora, un QR de contenedor o el único insumo FIFO TEST_ONLY previsto por el contrato RUN-01.');
  }
  positiveId(mix.formulaId, 'references.mix.formulaId');
  positiveId(mix.extruderId, 'references.mix.extruderId');
  if (String(mix.formulaCode || '').toUpperCase() !== APPROVED_FIXTURE.formulaCode
      || String(mix.extruderCode || '').toUpperCase() !== APPROVED_FIXTURE.extruderCode
      || Number(mix.batchSizeKg) !== APPROVED_FIXTURE.formulaBatchKg
      || Number(mix.expectedYieldPieces) !== APPROVED_FIXTURE.formulaExpectedPieces
      || Number(mix.preparationTotalKg) !== APPROVED_FIXTURE.formulaBatchKg) {
    block('RUN01_APPROVED_FORMULA_MISMATCH', 'El binding RUN-01 debe referir la fórmula aprobada de 500 kg / 500 piezas, únicamente vinculada a EXT-02, por códigos exactos.');
  }
  const containerQr = requireString(mix.containerQrCodes[0], 'references.mix.containerQrCodes[0]');
  if (!containerQr.includes(namespace)) block('RUN01_FIXTURE_SCOPE_MISMATCH', 'El QR del contenedor de mezcla no pertenece al namespace RUN-01.');
  const preparationQr = requireString(mix.preparationQr, 'references.mix.preparationQr');
  if (!preparationQr.includes(namespace)) block('RUN01_FIXTURE_SCOPE_MISMATCH', 'El QR de preparación no pertenece al namespace RUN-01.');
  mix.inputs.forEach((input, index) => {
    if (input?.qrCode != null && String(input.qrCode).trim()) {
      block('RUN01_WIP_CHILD_QR_MUST_BE_READ_BACK', 'El QR hijo de WIP se genera al surtir la ODC; el runner lo debe leer de la UI, no inferirlo desde el seeder.');
    }
    requireString(input?.sourceLotQr, `references.mix.inputs[${index}].sourceLotQr`);
    positiveId(input?.materialId, `references.mix.inputs[${index}].materialId`);
    positiveNumber(input?.quantity, `references.mix.inputs[${index}].quantity`);
    if (String(input.sourceLotQr).toUpperCase() !== String(receipt.qrCode).toUpperCase()
        || Number(input.materialId) !== Number(receipt.materialId)) {
      block('RUN01_ODC_LOT_MISMATCH', 'El único insumo de la ODC debe corresponder al lote TEST_ONLY recibido y al material exacto aprobado.');
    }
  });

  positiveId(extrusion.shiftSessionId, 'references.extrusion.shiftSessionId');
  positiveId(extrusion.machineId, 'references.extrusion.machineId');
  positiveId(extrusion.ptiId, 'references.extrusion.ptiId');
  positiveNumber(extrusion.ptiNetUnitWeightKg, 'references.extrusion.ptiNetUnitWeightKg');
  if (String(extrusion.ptiCode || '').trim() === '' || Number(extrusion.ptiNetUnitWeightKg) !== APPROVED_FIXTURE.ptiNetUnitWeightKg) {
    block('RUN01_APPROVED_PTI_MISMATCH', 'El binding debe referir por código exacto el PTI activo de 1 kg indicado por el seeder.');
  }
  positiveNumber(extrusion.outputPieces, 'references.extrusion.outputPieces');
  if (!Number.isInteger(Number(extrusion.outputPieces))) block('RUN01_REFERENCE_INVALID', 'references.extrusion.outputPieces debe ser un entero explícito.');
  requireMarkedMeasurement(extrusion.outputMeasurement, 'output', 'kg', 'references.extrusion.outputMeasurement');
  positiveNumber(extrusion.rackMaxCapacity, 'references.extrusion.rackMaxCapacity');
  requireString(extrusion.rackQr, 'references.extrusion.rackQr');
  if (!String(extrusion.rackQr).includes(namespace)) block('RUN01_FIXTURE_SCOPE_MISMATCH', 'El QR del rack debe estar ligado al namespace RUN-01.');
  requireMarkedMeasurement(extrusion.rackGrossMeasurement, 'rack_gross', 'kg', 'references.extrusion.rackGrossMeasurement');
  requireMarkedMeasurement(extrusion.rackTareMeasurement, 'rack_tare', 'kg', 'references.extrusion.rackTareMeasurement');
  requireString(extrusion.shiftClosure?.date, 'references.extrusion.shiftClosure.date');
  requireString(extrusion.shiftClosure?.code, 'references.extrusion.shiftClosure.code');
  if (extrusion.shiftClosure?.additionalScrap !== 'NO') block('RUN01_SHIFT_CLOSURE_DECISION_MISSING', 'El seeder debe declarar explícitamente el fixture de merma adicional de extrusión.');
  if (Number(extrusion.shiftClosure?.actualPtiWeightKg) <= 0) block('RUN01_SHIFT_CLOSURE_MEASUREMENT_MISSING', 'Falta el pesaje sintético explícito de PTI para conciliar el turno.');

  positiveId(loom.loomId, 'references.loom.loomId');
  positiveId(loom.bomId, 'references.loom.bomId');
  positiveId(loom.shiftSupervisorId, 'references.loom.shiftSupervisorId');
  positiveId(loom.operatorId, 'references.loom.operatorId');
  requireString(loom.operatorNomina, 'references.loom.operatorNomina');
  requireString(loom.shift, 'references.loom.shift');
  positiveNumber(loom.spoolsToLoad, 'references.loom.spoolsToLoad');
  if (!Number.isInteger(Number(loom.spoolsToLoad))) block('RUN01_REFERENCE_INVALID', 'references.loom.spoolsToLoad debe ser un entero explícito.');
  positiveNumber(loom.plannedMeters, 'references.loom.plannedMeters');
  positiveNumber(loom.rollMeters, 'references.loom.rollMeters');
  positiveNumber(loom.rollWeightKg, 'references.loom.rollWeightKg');
  requireMarkedMeasurement(loom.rollMetersMeasurement, 'output_meters', 'm', 'references.loom.rollMetersMeasurement');
  requireMarkedMeasurement(loom.rollWeightMeasurement, 'output_weight', 'kg', 'references.loom.rollWeightMeasurement');
  requireString(loom.finishedQr, 'references.loom.finishedQr');
  if (String(loom.bomCode || '').toUpperCase() !== APPROVED_FIXTURE.loomBomCode
      || Number(loom.bomWidthCm) !== APPROVED_FIXTURE.loomWidthCm
      || Number(loom.bomTargetWeightGM) !== APPROVED_FIXTURE.loomTargetWeightGM
      || Number(loom.bomStandardMeters) !== APPROVED_FIXTURE.loomStandardMeters
      || Number(loom.plannedMeters) !== APPROVED_FIXTURE.loomStandardMeters
      || Number(loom.rollMeters) !== APPROVED_FIXTURE.loomStandardMeters
      || JSON.stringify((loom.route || []).map((stage) => String(stage).toUpperCase())) !== JSON.stringify(APPROVED_FIXTURE.route)) {
    block('RUN01_APPROVED_BOM_MISMATCH', 'El binding debe usar el BOM ROLLO_TELA aprobado (50 cm, 65 g/m, 100 m) y su ruta TELARES→LAMINADO→CORTE.');
  }
  if (!loom.finishedQr.includes(namespace)) block('RUN01_FIXTURE_SCOPE_MISMATCH', 'El QR virgen del rollo debe pertenecer al namespace RUN-01.');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(loom.idempotencyKey || '')) || !String(loom.idempotencyKey).includes(executionKey.replaceAll('-', '').slice(0, 12))) {
    block('RUN01_IDEMPOTENCY_BINDING_INVALID', 'El idempotency key del rollo debe ser único y estar ligado al UUID de ejecución.');
  }

  if (String(genealogy.finishedQr || '').toUpperCase() !== String(loom.finishedQr).toUpperCase()) {
    block('RUN01_GENEALOGY_BINDING_MISMATCH', 'El QR de genealogía debe ser exactamente el QR del rollo terminado.');
  }
  for (const [name, value] of Object.entries({
    receipt: receipt.qrCode,
    preparation: mix.preparationQr,
    mixContainer: containerQr,
    ptiRack: extrusion.rackQr,
    finishedRoll: loom.finishedQr,
  })) {
    requireString(value, `references.${name}`);
    if (!String(value).includes(namespace)) block('RUN01_FIXTURE_SCOPE_MISMATCH', `La identidad ${name} no pertenece al namespace RUN-01.`);
  }

  return Object.freeze({ ...binding, runId: RUN_ID, executionKey, namespace, references: refs });
}

function assertRun01LiveReadbacks(binding, readbacks) {
  const expected = binding.references;
  const facts = [
    ['TEST_ONLY material code', readbacks?.warehouse?.material?.internal_code || readbacks?.warehouse?.material?.code, expected.receipt.materialCode],
    ['TEST_ONLY material by exact ID', readbacks?.warehouse?.material?.id, expected.receipt.materialId],
    ['active Almacén location by exact ID', readbacks?.warehouse?.location?.id, expected.receipt.locationId],
    ['virgin Almacén QR and seeder batch', readbacks?.warehouse?.receiptQr?.qr_code, expected.receipt.qrCode],
    ['active formula code', readbacks?.mix?.formula?.code, APPROVED_FIXTURE.formulaCode],
    ['active mix formula by exact ID', readbacks?.mix?.formula?.id, expected.mix.formulaId],
    ['authorized extrusion machine code', readbacks?.extrusion?.machine?.code, APPROVED_FIXTURE.extruderCode],
    ['active PTI by exact ID', readbacks?.extrusion?.pti?.id, expected.extrusion.ptiId],
    ['approved loom BOM code', readbacks?.loom?.bom?.code, APPROVED_FIXTURE.loomBomCode],
    ['active extrusion machine by exact ID', readbacks?.extrusion?.machine?.id, expected.extrusion.machineId],
    ['authorized loom by exact ID', readbacks?.loom?.machine?.id, expected.loom.loomId],
    ['active loom BOM by exact ID', readbacks?.loom?.bom?.id, expected.loom.bomId],
  ];
  const missing = facts.filter(([label, actual, wanted]) => {
    if (actual == null) return true;
    if (label.includes('code')) return String(actual).toUpperCase() !== String(wanted).toUpperCase();
    return Number(actual) !== Number(wanted);
  }).map(([label]) => label);
  if (missing.length) block('RUN01_LIVE_PREFLIGHT_MISMATCH', `Preflight UI de solo lectura no confirmó: ${missing.join('; ')}. Ningún write UI fue enviado.`);
  if (readbacks?.mix?.formula?.is_active === false || readbacks?.extrusion?.pti?.is_active === false
      || readbacks?.extrusion?.machine?.is_active === false || readbacks?.loom?.bom?.is_active === false
      || readbacks?.warehouse?.material?.is_active === false || readbacks?.warehouse?.location?.is_active === false) {
    block('RUN01_LIVE_CATALOG_INACTIVE', 'El preflight UI encontró material, fórmula, PTI, máquina, ubicación o BOM inactivos. Ningún write UI fue enviado.');
  }
  if (!isRun01RawMaterialEligible(readbacks?.warehouse?.material)) {
    block('RUN01_RAW_CLASSIFIER_MISMATCH', 'El material del catálogo no cumple el clasificador raw de ODC; no iniciar recepción ni consumo.');
  }
  if (readbacks?.extrusion?.shift?.status !== 'ABIERTO'
      || Number(readbacks.extrusion.shift.id) !== Number(expected.extrusion.shiftSessionId)) {
    block('RUN01_SHIFT_NOT_READY', 'La pantalla de Extrusión no confirmó el turno abierto TEST_ONLY requerido; no se envió ningún write.');
  }
  if (!readbacks?.loom?.bom?.items?.some((item) => Number(item.pti_product_id || item.ptiProduct?.id) === Number(expected.extrusion.ptiId))) {
    block('RUN01_BOM_PTI_MISMATCH', 'El BOM activo no declara el PTI producido en esta corrida; no se envió ningún write.');
  }
  if (Number(readbacks?.mix?.formula?.batch_size_kg) !== APPROVED_FIXTURE.formulaBatchKg
      || Number(readbacks?.mix?.formula?.expected_yield_pieces) !== APPROVED_FIXTURE.formulaExpectedPieces
      || Number(readbacks?.extrusion?.pti?.net_unit_weight_kg) !== APPROVED_FIXTURE.ptiNetUnitWeightKg) {
    block('RUN01_APPROVED_CATALOG_VALUES_MISMATCH', 'La lectura de fórmula/PTI no coincide con los valores aprobados del fixture; no se enviaron escrituras.');
  }
  const bom = readbacks?.loom?.bom;
  if (Number(bom?.target_width_cm) !== APPROVED_FIXTURE.loomWidthCm
      || Number(bom?.target_weight_g_per_m) !== APPROVED_FIXTURE.loomTargetWeightGM
      || Number(bom?.standard_output_meters) !== APPROVED_FIXTURE.loomStandardMeters
      || JSON.stringify((bom?.default_route || []).map((stage) => String(stage).toUpperCase())) !== JSON.stringify(APPROVED_FIXTURE.route)) {
    block('RUN01_APPROVED_BOM_VALUES_MISMATCH', 'El BOM activo no confirma la anchura, gramaje, longitud y ruta del fixture aprobado; no se enviaron escrituras.');
  }
  if (readbacks?.extrusion?.eligibleUnboundRacks?.length) {
    block('RUN01_RACK_ISOLATION_MISMATCH', 'Hay otro rack con capacidad que podría recibir la salida; el fixture no está aislado y no se enviaron writes.');
  }
  const odc = readbacks?.warehouse?.odc;
  if (!odc || odc.status !== 'SURTIDA' || String(odc.requesting_area?.code || '').toUpperCase() !== 'EXTRUSION'
      || !Array.isArray(odc.items) || odc.items.length !== 1
      || Number(odc.items[0]?.material_id) !== Number(expected.receipt.materialId)
      || String(odc.items[0]?.lote?.qr_code?.qr_code || '').toUpperCase() !== String(expected.receipt.qrCode).toUpperCase()
      || !(Number(odc.items[0]?.fulfilled_quantity) >= Number(odc.items[0]?.requested_quantity))
      || !odc.items[0]?.child_qr?.qr_code) {
    block('RUN01_ODC_WIP_READBACK_MISMATCH', 'La lectura UI de la ODC no confirmó material/lote TEST_ONLY, destino Extrusión, surtido completo y QR hijo WIP persistido.');
  }
  const childQr = String(odc.items[0].child_qr.qr_code);
  const wip = readbacks?.warehouse?.wip;
  if (!wip || !JSON.stringify(wip).toUpperCase().includes(childQr.toUpperCase())) {
    block('RUN01_WIP_CHILD_NOT_PERSISTED', 'El inventario WIP visible no confirmó el QR hijo producido por el surtido de ODC.');
  }
  return true;
}

module.exports = {
  FIXTURE_MARKER,
  MEASUREMENT_PROVENANCE,
  APPROVED_FIXTURE,
  REQUIRED_VISIBLE_STEPS,
  isRun01RawMaterialEligible,
  validateRun01Binding,
  assertRun01LiveReadbacks,
};
