'use strict';

const { sealedRun06Machines } = require('./run06-sealed-machine-reference.v1.cjs');

function sealedRun17Scenario(chain) {
  sealedRun06Machines(chain);
  const evidence = chain.document.extensionEvidence;
  const catalog = evidence.fixtureCatalog?.run17;
  const scenario = evidence.scenarios?.run17;
  const key = String(catalog?.executionKey || '');
  if (!catalog || !scenario || !/^[a-f0-9]{12}RUN17$/i.test(key) ||
      catalog.fixtureId !== `TF-RUN-17-${key}` || catalog.fixtureNamespace !== `TEST_ONLY:TF-RUN-17-${key}` ||
      scenario.fixtureId !== catalog.fixtureId || scenario.fixtureNamespace !== catalog.fixtureNamespace ||
      scenario.status !== 'FIXTURE_ONLY_NOT_EXECUTED') {
    throw Object.assign(new Error('The sealed RUN-17 scenario references do not agree.'), { code: 'RUN17_SCENARIO_REFERENCE_INVALID' });
  }
  return Object.freeze({ ...catalog, ...scenario });
}

module.exports = { sealedRun17Scenario };
