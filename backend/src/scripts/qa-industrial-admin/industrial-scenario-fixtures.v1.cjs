'use strict';

// Offline, versioned TEST_ONLY fixture plans for RUN-11/13/14/17/20.
// These are deterministic payload descriptors only: they do not connect to
// PostgreSQL, create QRs, write fixtures, or represent executed industrial runs.

const { createHash } = require('node:crypto');
const { assertPtiIncludedInBom } = require('../../modules/telares/productionRules');
const { normalizeRollOutputs } = require('../../modules/wip/rollTransformationOutputs');

const FORMAT = 'traceflow-industrial-test-fixture-plan';
const VERSION = 1;
const RUNS = Object.freeze({
  'RUN-11': Object.freeze({ operation: 'authorized-partial-consumption' }),
  'RUN-13': Object.freeze({ operation: 'measured-merma' }),
  'RUN-14': Object.freeze({ operation: 'approved-reprocess-route' }),
  'RUN-17': Object.freeze({ operation: 'incompatible-pti-in-telares' }),
  'RUN-20': Object.freeze({ operation: 'multi-output-roll-transformation' }),
});

const EXECUTION_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const LAMINADO_ROUTE = Object.freeze(['TELARES', 'LAMINADO']);
const RUN20_COLUMN_LIMITS = Object.freeze({ productionBomCode: 50, laminatedSpecificationCode: 50, laminatedOutputPtiCode: 50 });

function ref(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 240;
}

function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function sameRoute(route, allowedRoutes) {
  if (!Array.isArray(route) || route.length < 2 || !Array.isArray(allowedRoutes)) return false;
  return allowedRoutes.some((candidate) => Array.isArray(candidate) &&
    candidate.length === route.length && candidate.every((stage, index) => stage === route[index]));
}

function buildFixtureIdentity(runId, executionKey) {
  if (!Object.prototype.hasOwnProperty.call(RUNS, runId)) throw new TypeError('Only RUN-11/13/14/17/20 are supported by this fixture contract.');
  if (typeof executionKey !== 'string' || !EXECUTION_KEY.test(executionKey)) {
    throw new TypeError('Execution key must be a stable, non-secret identifier.');
  }
  const fixtureId = `TF-${runId}-${executionKey}`;
  return Object.freeze({
    runId,
    executionKey,
    fixtureId,
    namespace: `TEST_ONLY:${fixtureId}`,
  });
}

function fixtureRef(identity, suffix) {
  return `${identity.namespace}:${suffix}`;
}

function fixtureQr(identity, suffix) {
  return `TEST_ONLY-${identity.fixtureId}-${suffix}`.toUpperCase();
}

function run20ColumnSafeCode(identity, suffix) {
  const token = createHash('sha256').update(identity.fixtureId).digest('hex').slice(0, 20).toUpperCase();
  return `TEST_ONLY-RUN20-${token}-${suffix}`;
}

function buildSyntheticFixtureInput(runId, executionKey) {
  const identity = buildFixtureIdentity(runId, executionKey);
  const ns = (suffix) => fixtureRef(identity, suffix);

  if (runId === 'RUN-11') {
    // Current scanFulfillmentItem path takes min(pending quantity, available
    // lot balance) when the lot has no package size. These values deliberately
    // exercise that existing branch; they are synthetic test values.
    return {
      testOnly: true,
      ownerAuthorizedTestOnlyFixture: true,
      operationRef: 'POST /api/warehouse/consumption-orders/:uuid/scan-item',
      actor: { role: 'WAREHOUSEMAN', sourceRef: ns('actor') },
      partialConsumption: {
        authorizationRef: 'owner-authorization:TEST_ONLY-fixtures',
        policyRef: 'backend/src/modules/warehouse/consumptionOrder.service.js:scanFulfillmentItem:min(pendingQty,scannedLotAvailable)',
        inputRef: ns('odc-line'),
        materialRef: ns('material'),
        lotRef: ns('lot'),
        qrRef: fixtureQr(identity, 'LOT-QR'),
        presentationQuantity: 0,
        requestedQuantity: 10,
        initialFulfilledQuantity: 0,
        availableLotQuantity: 3,
        expectedConsumedQuantity: 3,
        expectedLotBalance: 0,
        expectedFulfilledQuantity: 3,
        expectedOrderPendingQuantity: 7,
        unit: 'KG',
        preSnapshotRef: ns('inventory-and-order-before'),
        postSnapshotExpectationRef: ns('inventory-and-order-after'),
      },
    };
  }

  if (runId === 'RUN-13') {
    // Direct synthetic observation exercises POST /api/extrusion/scrap. It is
    // explicitly not a scale reading or a claim about physical production.
    return {
      testOnly: true,
      ownerAuthorizedTestOnlyFixture: true,
      operationRef: 'POST /api/extrusion/scrap',
      actor: { role: 'OPERADOR_EXTRUSION', sourceRef: ns('actor') },
      activeShiftRef: ns('active-extrusion-shift'),
      extruderRef: ns('extruder'),
      activeQueueRef: ns('active-mixture-queue'),
      processPreparationRef: ns('process-preparation'),
      sourceMix: {
        testOnly: true,
        qrRef: fixtureQr(identity, 'MIX-QR'),
        balanceSource: 'ProcessPreparation.remaining_quantity_kg',
        initialBalanceKg: 10,
        expectedBalanceKg: 9.75,
      },
      measurement: {
        testOnly: true,
        source: 'TEST_ONLY_SYNTHETIC',
        kind: 'MERMA',
        quantityKg: 0.25,
        measurementRef: ns('synthetic-merma-observation'),
      },
      servicePayload: {
        mixture_qr_id: fixtureQr(identity, 'MIX-QR'),
        scrap_weight_kg: 0.25,
        estimated_weight_kg: null,
        actual_weight_kg: 0.25,
        reason: 'DESPERDICIO_OPERATIVO',
        category: 'OPERATIVA',
        shift_code: 'TURNO_1',
        notes: `${identity.namespace}: synthetic measurement only`,
      },
      reconciliationRef: ns('mixture-balance-before-after'),
    };
  }

  if (runId === 'RUN-14') {
    // The scrap service has a reprocessScrap method, but scrap.routes.js does
    // not mount an application endpoint for it. Keep RUN-14 fail-closed.
    return {
      testOnly: true,
      reprocessCapability: {
        serviceMethodRef: 'backend/src/modules/scrap/scrap.service.js:reprocessScrap',
        routeFileRef: 'backend/src/modules/scrap/scrap.routes.js',
        routeMounted: false,
        blocker: 'No mounted API route for the existing scrap reprocess method.',
      },
    };
  }

  if (runId === 'RUN-17') {
    const scannedPtiCode = ns('PTI-SCANNED');
    const compatiblePtiCode = ns('PTI-IN-BOM');
    return {
      testOnly: true,
      ownerAuthorizedTestOnlyFixture: true,
      operationRef: 'POST /api/telares/looms/:id/load-creel',
      actor: { role: 'OPERADOR_TELARES', sourceRef: ns('actor') },
      inputQr: {
        testOnly: true,
        qrRef: fixtureQr(identity, 'RACK-QR'),
        assignedEntityRef: ns('pti-rack'),
        virgin: false,
        active: true,
      },
      scannedPti: {
        testOnly: true,
        code: scannedPtiCode,
        isActive: true,
        extrusionMachineNumber: 2,
        telaresSubareaCode: 'TELARES_ROLLO',
        unitWeightKg: 0.5,
        emptySpoolWeightKg: 0.05,
        unitWeightIncludesSpoolTare: false,
        sourceRef: ns('scanned-pti'),
      },
      compatiblePti: {
        testOnly: true,
        code: compatiblePtiCode,
        isActive: true,
        extrusionMachineNumber: 2,
        telaresSubareaCode: 'TELARES_ROLLO',
        sourceRef: ns('bom-member-pti'),
      },
      bom: {
        testOnly: true,
        code: ns('bom'),
        isActive: true,
        isProvisional: false,
        subareaCode: 'TELARES_ROLLO',
        ptiProductCodes: [compatiblePtiCode],
        sourceRef: ns('bom'),
      },
      access: {
        testOnly: true,
        rackEligible: true,
        loomEligible: true,
        routeEligible: true,
        loomSupportsScannedPti: true,
        loomSupportsBom: true,
        rackRef: ns('pti-rack'),
        loomRef: ns('loom'),
        actorRef: ns('actor'),
        actorRole: 'OPERADOR_TELARES',
      },
      compatibilityProjection: {
        testOnly: true,
        notDatabaseIds: true,
        scannedPtiId: 17171,
        bomMemberPtiIds: [17172],
        expectedErrorCode: 'PTI_NOT_IN_SELECTED_BOM',
      },
      inputQrRef: fixtureQr(identity, 'RACK-QR'),
      preSnapshotRef: ns('rack-loom-wip-before'),
      postSnapshotExpectationRef: ns('rack-loom-wip-unchanged-after-rejection'),
    };
  }

  if (runId === 'RUN-20') {
    const materialInternalCode = `${identity.fixtureId}-001`;
    const sourcePtiCode = ns('PTI-SOURCE');
    const compatibleBomCode = run20ColumnSafeCode(identity, 'BOM');
    const outputPtiCode = run20ColumnSafeCode(identity, 'OUTPUT-PTI');
    return {
      testOnly: true,
      ownerAuthorizedTestOnlyFixture: true,
      operationRef: 'POST /api/laminado/wip/transform-roll',
      actor: { role: 'OPERADOR_LAMINADO', sourceRef: ns('actor') },
      sourceRoll: {
        testOnly: true,
        underCustody: true,
        sourceRef: ns('source-roll'),
        qrRef: fixtureQr(identity, 'SOURCE-ROLL-QR'),
        custodyAreaCode: 'LAMINADO',
        custodyEvidenceRef: ns('laminado-custody'),
        currentStage: 'TELARES',
        nextAllowedStage: 'LAMINADO',
        route: [...LAMINADO_ROUTE],
        bomRef: compatibleBomCode,
        widthCm: 150,
        pickedOrderRef: ns('picked-corte-order-item'),
        pickedOrderDestination: 'LAMINADO',
        meters: 100,
        weightKg: 20,
        measurementSource: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
      },
      inputBom: {
        testOnly: true,
        isActive: true,
        code: compatibleBomCode,
        ptiProductCode: sourcePtiCode,
        productKind: 'ROLLO_TELA',
        targetWidthCm: 150,
        subareaCode: 'TELARES_ROLLO',
        defaultRoute: [...LAMINADO_ROUTE],
        allowedRoutes: [[...LAMINADO_ROUTE]],
      },
      specification: {
        testOnly: true,
        isActive: true,
        sourceRef: ns('active-laminado-specification'),
        code: ns('SPEC-LAM-1N'),
        outputPtiCode,
        outputProductName: `${identity.namespace} Laminado output`,
        laminationType: 'TEST_ONLY',
        coatingGrammageGPerM2: 1,
        coatingGrammageProvenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
        expectedOutputQuantity: 1,
        expectedOutputUnit: 'ROLLO',
        standardOutputMeters: 100,
        standardWastePercentage: 0,
        allowedBomRef: compatibleBomCode,
        acceptedInputStages: ['TELARES'],
        maxOutputsPerInput: 2,
        selectedRoute: [...LAMINADO_ROUTE],
        allowedRoutes: [[...LAMINADO_ROUTE]],
        materials: [{ testOnly: true, materialRef: materialInternalCode, quantity: 0.15, unit: 'KG',
          quantitySource: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' }],
      },
      sourcePti: {
        testOnly: true,
        isActive: true,
        code: sourcePtiCode,
        extrusionMachineNumber: 4,
        telaresSubareaCode: 'TELARES_ROLLO',
        unitWeightKg: 0.5,
        emptySpoolWeightKg: 0.05,
        unitWeightIncludesSpoolTare: false,
        weightProvenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
        formulaRef: 'PARENT_V8.RUN12.formula.code',
        formulaIdRef: 'PARENT_V8.RUN12.formula.id',
        parentPtiCodeRef: 'PARENT_V8.RUN12.pti.code',
        parentPtiIdRef: 'PARENT_V8.RUN12.pti.id',
      },
      outputs: [
        { testOnly: true, virgin: true, qrRef: fixtureQr(identity, 'OUTPUT-QR-1'), measurementRef: ns('output-measurement-1'), metersOut: 60, weightKg: 12.09, measurementSource: 'TEST_ONLY_SYNTHETIC', measurementProvenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' },
        { testOnly: true, virgin: true, qrRef: fixtureQr(identity, 'OUTPUT-QR-2'), measurementRef: ns('output-measurement-2'), metersOut: 40, weightKg: 8.06, measurementSource: 'TEST_ONLY_SYNTHETIC', measurementProvenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' },
      ],
      recipeWip: {
        testOnly: true,
        materialInternalCode,
        materialFamilyCode: ns('MAT-FAM'),
        materialCatalogCode: ns('MAT-CODE'),
        qrRef: fixtureQr(identity, 'LAMINADO-MATERIAL-QR'),
        initialKg: 0.15,
        expectedRemainingKg: 0,
        quantitySource: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
      },
      idempotencyKey: ns('transform-idempotency-key'),
      scrapMeters: 0,
      scrapWeightKg: 0,
      scrapMetersSource: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
      scrapWeightProvenance: 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING',
      notes: `${identity.namespace}: synthetic 1:N fixture only`,
      preSnapshotRef: ns('roll-and-genealogy-before'),
      postSnapshotExpectationRef: ns('two-output-genealogy-and-custody-after'),
    };
  }

  throw new TypeError(`No fixture builder is defined for ${runId}.`);
}

function validateRunInput(runId, input) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return ['Fixture input must be an object.'];
  if (input.testOnly !== true) errors.push('Fixture must be explicitly marked TEST_ONLY.');

  if (runId === 'RUN-11') {
    const partial = input.partialConsumption;
    if (input.ownerAuthorizedTestOnlyFixture !== true || !partial || !ref(partial.authorizationRef) || !ref(partial.policyRef)) {
      errors.push('RUN-11 requires the owner-authorized TEST_ONLY fixture and exact current partial-consumption policy reference.');
    }
    if (!partial || !ref(partial.inputRef) || !ref(partial.materialRef) || !ref(partial.lotRef) || !ref(partial.qrRef)) {
      errors.push('RUN-11 requires run-scoped ODC-line, material, lot and lot-QR references.');
    }
    const expectedConsumed = partial && Number(partial.requestedQuantity) - Number(partial.initialFulfilledQuantity);
    if (!partial || !positive(partial.requestedQuantity) || !Number.isFinite(Number(partial.initialFulfilledQuantity)) ||
        !positive(partial.availableLotQuantity) || !positive(partial.expectedConsumedQuantity) ||
        partial.expectedConsumedQuantity >= partial.requestedQuantity || partial.presentationQuantity !== 0 || partial.unit !== 'KG' ||
        partial.expectedConsumedQuantity !== Math.min(expectedConsumed, partial.availableLotQuantity) ||
        partial.expectedLotBalance !== partial.availableLotQuantity - partial.expectedConsumedQuantity ||
        partial.expectedFulfilledQuantity !== Number(partial.initialFulfilledQuantity) + partial.expectedConsumedQuantity ||
        partial.expectedOrderPendingQuantity !== partial.requestedQuantity - partial.expectedFulfilledQuantity) {
      errors.push('RUN-11 requires explicit quantities matching the current no-package partial scan path and both persisted balances.');
    }
    if (!ref(partial?.preSnapshotRef) || !ref(partial?.postSnapshotExpectationRef)) {
      errors.push('RUN-11 requires pre/post persistence reconciliation references.');
    }
    if (input.operationRef !== 'POST /api/warehouse/consumption-orders/:uuid/scan-item' || input.actor?.role !== 'WAREHOUSEMAN') {
      errors.push('RUN-11 requires the current scan-item route and an allowed warehouse operator role.');
    }
  }

  if (runId === 'RUN-13') {
    const measurement = input.measurement;
    const sourceMix = input.sourceMix;
    if (input.ownerAuthorizedTestOnlyFixture !== true || !measurement || measurement.testOnly !== true ||
        measurement.source !== 'TEST_ONLY_SYNTHETIC' || measurement.kind !== 'MERMA' || !positive(measurement.quantityKg) ||
        !ref(measurement.measurementRef)) {
      errors.push('RUN-13 requires an explicit TEST_ONLY synthetic merma measurement in kg; it is not physical weighing evidence.');
    }
    if (!sourceMix || sourceMix.testOnly !== true || !ref(sourceMix.qrRef) ||
        !positive(sourceMix.initialBalanceKg) || sourceMix.expectedBalanceKg !== sourceMix.initialBalanceKg - measurement?.quantityKg ||
        sourceMix.balanceSource !== 'ProcessPreparation.remaining_quantity_kg') {
      errors.push('RUN-13 requires an explicit prepared-mix balance fixture matching the existing scrap debit path.');
    }
    const payload = input.servicePayload;
    if (!payload || payload.mixture_qr_id !== sourceMix?.qrRef || payload.actual_weight_kg !== measurement?.quantityKg ||
        payload.scrap_weight_kg !== measurement?.quantityKg || payload.estimated_weight_kg !== null ||
        payload.category !== 'OPERATIVA' || !ref(input.activeShiftRef) || !ref(input.extruderRef) ||
        !ref(input.activeQueueRef) || !ref(input.processPreparationRef) || !ref(input.reconciliationRef)) {
      errors.push('RUN-13 requires the exact current POST /scrap payload shape and active shift/queue/preparation references.');
    }
    if (input.operationRef !== 'POST /api/extrusion/scrap' || input.actor?.role !== 'OPERADOR_EXTRUSION') {
      errors.push('RUN-13 requires the current extrusion scrap endpoint and an authorized extrusion actor.');
    }
  }

  if (runId === 'RUN-14') {
    if (input.reprocessCapability?.routeMounted !== true) {
      errors.push('RUN-14 blocked: scrap.service.js has reprocessScrap, but scrap.routes.js mounts no reprocess API endpoint.');
    } else if (!ref(input.operationRef)) {
      errors.push('RUN-14 requires an existing mounted application reprocess operation path.');
    }
  }

  if (runId === 'RUN-17') {
    const { scannedPti, compatiblePti, bom, access, compatibilityProjection } = input;
    if (input.ownerAuthorizedTestOnlyFixture !== true || !scannedPti || scannedPti.testOnly !== true ||
        scannedPti.isActive !== true || !ref(scannedPti.code) || !ref(scannedPti.sourceRef)) {
      errors.push('RUN-17 requires an active TEST_ONLY scanned PTI.');
    }
    if (!compatiblePti || compatiblePti.testOnly !== true || compatiblePti.isActive !== true ||
        !ref(compatiblePti.code) || !ref(compatiblePti.sourceRef) || compatiblePti.code === scannedPti?.code) {
      errors.push('RUN-17 requires a distinct active TEST_ONLY PTI that is included in the test BOM.');
    }
    if (!bom || bom.testOnly !== true || bom.isActive !== true || bom.isProvisional !== false ||
        !Array.isArray(bom.ptiProductCodes) || !bom.ptiProductCodes.includes(compatiblePti?.code) ||
        bom.ptiProductCodes.includes(scannedPti?.code) || !ref(bom.sourceRef)) {
      errors.push('RUN-17 requires an active nonprovisional TEST_ONLY BOM containing the control PTI but excluding the scanned PTI.');
    }
    if (!access || access.testOnly !== true || access.rackEligible !== true || access.loomEligible !== true ||
        access.routeEligible !== true || access.loomSupportsScannedPti !== true || access.loomSupportsBom !== true ||
        !ref(access.rackRef) || !ref(access.loomRef) || !ref(access.actorRef) || access.actorRole !== 'OPERADOR_TELARES') {
      errors.push('RUN-17 requires otherwise eligible TEST_ONLY rack, loom, route, BOM and Telares operator fixtures.');
    }
    if (!input.inputQr || input.inputQr.testOnly !== true || input.inputQr.virgin !== false ||
        input.inputQr.active !== true || !ref(input.inputQr.qrRef) || !ref(input.inputQr.assignedEntityRef) ||
        input.inputQrRef !== input.inputQr.qrRef || !ref(input.preSnapshotRef) || !ref(input.postSnapshotExpectationRef)) {
      errors.push('RUN-17 requires a TEST_ONLY active rack QR and pre/post snapshots for the expected unchanged state.');
    }
    if (input.operationRef !== 'POST /api/telares/looms/:id/load-creel') {
      errors.push('RUN-17 requires the current Telares load-creel application path.');
    }
    if (!compatibilityProjection || compatibilityProjection.testOnly !== true || compatibilityProjection.notDatabaseIds !== true ||
        !Number.isInteger(compatibilityProjection.scannedPtiId) || !Array.isArray(compatibilityProjection.bomMemberPtiIds) ||
        compatibilityProjection.bomMemberPtiIds.includes(compatibilityProjection.scannedPtiId)) {
      errors.push('RUN-17 requires explicitly non-database numeric IDs for offline projection of the current BOM guard.');
    } else {
      try {
        assertPtiIncludedInBom(compatibilityProjection.scannedPtiId, {
          items: compatibilityProjection.bomMemberPtiIds.map((pti_product_id) => ({ pti_product_id })),
        });
        errors.push('RUN-17 current backend contract did not reject the supplied PTI/BOM pair.');
      } catch (error) {
        if (error.code !== 'PTI_NOT_IN_SELECTED_BOM' || compatibilityProjection.expectedErrorCode !== error.code) {
          errors.push('RUN-17 mismatch did not resolve to PTI_NOT_IN_SELECTED_BOM.');
        }
      }
    }
  }

  if (runId === 'RUN-20') {
    const { sourceRoll, specification, outputs } = input;
    if (input.ownerAuthorizedTestOnlyFixture !== true || !sourceRoll || sourceRoll.testOnly !== true ||
        sourceRoll.underCustody !== true || !ref(sourceRoll.sourceRef) || !ref(sourceRoll.custodyEvidenceRef) ||
        !positive(sourceRoll.meters) || !positive(sourceRoll.weightKg) ||
        sourceRoll.measurementSource !== 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' ||
        sourceRoll.currentStage !== 'TELARES' || sourceRoll.nextAllowedStage !== 'LAMINADO' ||
        !sameRoute(sourceRoll.route, [LAMINADO_ROUTE]) || sourceRoll.custodyAreaCode !== 'LAMINADO' ||
        sourceRoll.pickedOrderDestination !== 'LAMINADO' || !ref(sourceRoll.pickedOrderRef) ||
        !ref(sourceRoll.bomRef) || !positive(sourceRoll.widthCm)) {
      errors.push('RUN-20 requires a TEST_ONLY source roll in Laminado custody through a picked Corte order on the current approved route.');
    }
    const inputBom = input.inputBom;
    const columnBoundCodes = [
      ['production_boms.code', inputBom?.code, RUN20_COLUMN_LIMITS.productionBomCode],
      ['laminado_specifications.code', specification?.code, RUN20_COLUMN_LIMITS.laminatedSpecificationCode],
      ['laminado_specifications.output_pti_code', specification?.outputPtiCode, RUN20_COLUMN_LIMITS.laminatedOutputPtiCode],
    ];
    const oversizedCodes = columnBoundCodes.filter(([, value, limit]) => typeof value === 'string' && value.length > limit);
    if (oversizedCodes.length) {
      errors.push(`RUN-20 synthetic code exceeds its database varchar limit: ${oversizedCodes.map(([column, value, limit]) => `${column}=${value.length}/${limit}`).join(', ')}.`);
    }
    if (!inputBom || inputBom.testOnly !== true || inputBom.isActive !== true ||
        inputBom.productKind !== 'ROLLO_TELA' || !positive(inputBom.targetWidthCm) ||
        !ref(inputBom.code) || sourceRoll?.bomRef !== inputBom.code || !ref(inputBom.ptiProductCode) ||
        !sameRoute(inputBom.defaultRoute, inputBom.allowedRoutes) || !sameRoute(sourceRoll?.route, [inputBom.allowedRoutes?.[0]])) {
      errors.push('RUN-20 requires an active TEST_ONLY ROLLO_TELA BOM with an explicitly approved compatible Laminado route.');
    }
    const sourcePti = input.sourcePti;
    if (!sourcePti || sourcePti.testOnly !== true || sourcePti.isActive !== true ||
        sourcePti.code !== inputBom?.ptiProductCode || !(sourcePti.formulaRef === 'PARENT_V8.RUN12.formula.code' || /^F-EXT-CUSTOM-TESTONLY-V8-[A-F0-9]+$/i.test(String(sourcePti.formulaRef || ''))) ||
        !(sourcePti.formulaIdRef === 'PARENT_V8.RUN12.formula.id' || (Number.isSafeInteger(Number(sourcePti.formulaIdRef)) && Number(sourcePti.formulaIdRef) > 0)) ||
        !ref(sourcePti.parentPtiCodeRef) ||
        !(sourcePti.parentPtiIdRef === 'PARENT_V8.RUN12.pti.id' || (Number.isSafeInteger(Number(sourcePti.parentPtiIdRef)) && Number(sourcePti.parentPtiIdRef) > 0)) ||
        sourcePti.weightProvenance !== 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' ||
        sourcePti.telaresSubareaCode !== 'TELARES_ROLLO' || !positive(sourcePti.unitWeightKg) ||
        !positive(sourcePti.emptySpoolWeightKg) || sourcePti.unitWeightIncludesSpoolTare !== false) {
      errors.push('RUN-20 source PTI must be unique TEST_ONLY catalog output linked by code to the new BOM and sealed parent formula.');
    }
    if (!specification || specification.testOnly !== true || specification.isActive !== true || !ref(specification.sourceRef) ||
        !Number.isInteger(Number(specification.maxOutputsPerInput)) || Number(specification.maxOutputsPerInput) < 2 ||
        !ref(specification.allowedBomRef) || specification.allowedBomRef !== inputBom?.code || !Array.isArray(specification.acceptedInputStages) ||
        !specification.acceptedInputStages.includes('TELARES') || !sameRoute(specification.selectedRoute, specification.allowedRoutes) ||
        specification.selectedRoute?.[0] !== 'TELARES' || specification.selectedRoute?.[1] !== 'LAMINADO' ||
        !ref(specification.outputPtiCode) || !ref(specification.outputProductName) || !ref(specification.laminationType) ||
        !positive(specification.coatingGrammageGPerM2) ||
        specification.coatingGrammageProvenance !== 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' ||
        !positive(specification.expectedOutputQuantity) ||
        !ref(specification.expectedOutputUnit) || !positive(specification.standardOutputMeters) ||
        typeof specification.standardWastePercentage !== 'number' || !Number.isFinite(specification.standardWastePercentage) ||
        specification.standardWastePercentage < 0 ||
        !Array.isArray(specification.materials) || specification.materials.length === 0 ||
        specification.materials.some((material) => material?.testOnly !== true || !ref(material.materialRef) ||
          !positive(material.quantity) || material.unit !== 'KG' ||
          material.quantitySource !== 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING')) {
      errors.push('RUN-20 requires an active TEST_ONLY Laminado spec compatible with the approved route, BOM and current recipe contract, allowing 1:N.');
    }
    if (!Array.isArray(outputs) || outputs.length < 2 || outputs.some((output) => output?.testOnly !== true ||
        output?.virgin !== true || output?.measurementSource !== 'TEST_ONLY_SYNTHETIC' || !ref(output.qrRef) ||
        !ref(output.measurementRef) || !positive(output.metersOut) || !positive(output.weightKg) ||
        output.measurementProvenance !== 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING')) {
      errors.push('RUN-20 requires two or more unique virgin TEST_ONLY output QR identities and explicit synthetic measurements.');
    }
    if (input.operationRef !== 'POST /api/laminado/wip/transform-roll' || input.actor?.role !== 'OPERADOR_LAMINADO' || !ref(input.idempotencyKey)) {
      errors.push('RUN-20 requires the current Laminado multi-output path, an authorized operator and a retry key.');
    }
    if (typeof input.scrapMeters !== 'number' || !Number.isFinite(input.scrapMeters) || input.scrapMeters < 0 ||
        input.scrapMetersSource !== 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' ||
        typeof input.scrapWeightKg !== 'number' || !Number.isFinite(input.scrapWeightKg) || input.scrapWeightKg < 0 ||
        input.scrapWeightProvenance !== 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING') {
      errors.push('RUN-20 requires explicit nonnegative scrap meters; no default is supplied.');
    }
    if (!ref(input.preSnapshotRef) || !ref(input.postSnapshotExpectationRef)) {
      errors.push('RUN-20 requires pre/post genealogy reconciliation references.');
    }
    if (sourceRoll && specification && Array.isArray(outputs) && outputs.length >= 2 &&
        Number.isInteger(Number(specification.maxOutputsPerInput))) {
      try {
        normalizeRollOutputs({
          specification: { loom_roll_requirements: { max_outputs_per_input: Number(specification.maxOutputsPerInput) } },
          outputs: outputs.map((output) => ({
            virgin_qr_code: output.qrRef,
            meters_out: Number(output.metersOut),
            weight_out_kg: Number(output.weightKg),
          })),
          input_meters: Number(sourceRoll.meters),
          input_weight_kg: Number(sourceRoll.weightKg),
          scrap_meters: input.scrapMeters,
        });
      } catch (error) {
        errors.push(`RUN-20 measurements fail the existing backend output contract (${error.code || 'INVALID_OUTPUT'}).`);
      }
    }
    if (sourceRoll && specification && Array.isArray(outputs) && outputs.length >= 2) {
      const processedMeters = outputs.reduce((sum, output) => sum + Number(output.metersOut || 0), 0) + Number(input.scrapMeters || 0);
      const recipeInputKg = (specification.materials || []).reduce((sum, material) =>
        sum + Number(material.quantity || 0) * processedMeters / Number(specification.standardOutputMeters || 0) *
          (1 + Number(specification.standardWastePercentage || 0) / 100), 0);
      const coatingKg = processedMeters * Number(sourceRoll.widthCm || 0) / 100 *
        Number(specification.coatingGrammageGPerM2 || 0) / 1000;
      const measuredOutputKg = outputs.reduce((sum, output) => sum + Number(output.weightKg || 0), 0) + Number(input.scrapWeightKg || 0);
      const expectedInputKg = Number(sourceRoll.weightKg) + recipeInputKg;
      const recipeWip = input.recipeWip || {};
      if (!recipeWip.testOnly || recipeWip.quantitySource !== 'TEST_ONLY_SYNTHETIC; NOT A PHYSICAL SCALE READING' ||
          recipeWip.materialInternalCode !== specification.materials?.[0]?.materialRef ||
          !ref(recipeWip.materialFamilyCode) || !ref(recipeWip.materialCatalogCode) ||
          !ref(recipeWip.qrRef) || Number(recipeWip.initialKg) !== recipeInputKg ||
          Number(recipeWip.expectedRemainingKg) !== 0 || Number(input.scrapWeightKg) !== 0 ||
          Math.abs(recipeInputKg - coatingKg) > 0.0005 || Math.abs(expectedInputKg - measuredOutputKg) > 0.0005) {
        errors.push('RUN-20 synthetic material recipe, coating geometry, WIP consumption and measured output mass do not reconcile.');
      }
    }
    if (Array.isArray(outputs)) {
      const qrRefs = outputs.map((output) => output?.qrRef).filter(Boolean);
      if (new Set(qrRefs).size !== qrRefs.length) errors.push('RUN-20 output QR references must be unique.');
    }
  }

  return errors;
}

function buildFixturePlan(runId, executionKey, input = buildSyntheticFixtureInput(runId, executionKey)) {
  const identity = buildFixtureIdentity(runId, executionKey);
  const errors = validateRunInput(runId, input);
  return Object.freeze({
    format: FORMAT,
    formatVersion: VERSION,
    runId,
    executionKey,
    fixtureId: identity.fixtureId,
    namespace: identity.namespace,
    testOnly: true,
    fixturePersisted: false,
    mode: 'PLAN_ONLY',
    databaseWrites: false,
    status: errors.length ? 'BLOCKED' : 'READY_FOR_TARGET_PREFLIGHT',
    blockers: errors,
    fixtureValues: input,
    inputFields: input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input).sort() : [],
  });
}

module.exports = {
  FORMAT,
  VERSION,
  RUNS,
  RUN20_COLUMN_LIMITS,
  buildFixtureIdentity,
  fixtureRef,
  fixtureQr,
  buildSyntheticFixtureInput,
  validateRunInput,
  buildFixturePlan,
};
