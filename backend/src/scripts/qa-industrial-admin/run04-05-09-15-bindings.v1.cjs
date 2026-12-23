'use strict';

// Read-only planning contract. References must come from authenticated application
// readbacks. This module has no database, HTTP, credential or write capability.
const { validateIndustrialRunFixtureBlueprint } = require('./industrial-run-fixtures.v1');

const REQUIREMENTS = Object.freeze({
  'RUN-04': Object.freeze(['formula', 'stockCoverage', 'shift', 'mixActor', 'virginQrPool']),
  'RUN-05': Object.freeze(['formula', 'stockCoverage', 'shift', 'mixActor', 'virginQrPool']),
  'RUN-09': Object.freeze(['formula', 'stockCoverage', 'shift', 'mixActor', 'extruder', 'pti', 'rackQrPool', 'measurements']),
  'RUN-15': Object.freeze(['destinationContract', 'roll', 'orderActor', 'receivingActor']),
});

function planBindings(blueprint, evidence) {
  const fixture = validateIndustrialRunFixtureBlueprint(blueprint);
  const required = REQUIREMENTS[fixture.runId];
  if (!required) throw new Error('Run is outside this provisioning contract.');
  const blockers = [];
  if (!evidence || evidence.namespace !== fixture.namespace || evidence.source !== 'APPLICATION_READBACK' ||
      evidence.targetVerified !== true || evidence.operationalSealVerified !== true || evidence.namespaceUnused !== true) {
    blockers.push('Fresh namespace, exact target and operational seal need verified application readback.');
  }
  const bindings = {};
  for (const key of required) {
    const ref = evidence?.bindings?.[key];
    if (!ref || typeof ref.id !== 'string' || !ref.id.trim() || ref.verified !== true || ref.authorized !== true ||
        ref.source !== 'APPLICATION_READBACK' || ref.existingOperationalRecord === true) {
      blockers.push(`Missing authorized application reference: ${key}.`);
      continue;
    }
    bindings[key] = ref.id;
  }
  if (fixture.runId === 'RUN-15' && evidence?.bindings?.destinationContract?.activeBomAuthorized !== true) {
    blockers.push('An active BOM must authorize the selected destination.');
  }
  if (['RUN-04', 'RUN-05'].includes(fixture.runId) &&
      !(Number(evidence?.bindings?.virginQrPool?.distinctVirginCount) >= fixture.containerCount)) {
    blockers.push('Insufficient verified distinct virgin container QR identities.');
  }
  if (fixture.runId === 'RUN-09' && !(Number(evidence?.bindings?.rackQrPool?.distinctVirginCount) >= 2)) {
    blockers.push('Insufficient verified distinct virgin rack QR identities.');
  }
  return Object.freeze({ runId: fixture.runId, namespace: fixture.namespace,
    status: blockers.length ? 'BLOCKED' : 'READY_FOR_APPROVED_UI',
    bindings: Object.freeze(bindings), blockers: Object.freeze(blockers),
    databaseWrites: false, fixturePersisted: false });
}

module.exports = { REQUIREMENTS, planBindings };
