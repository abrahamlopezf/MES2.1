'use strict';

// The machine identities live in the sealed fixture catalog and its references.
// Consumers must first verify the v3 chain with readAndVerifyExtensionChainV3.
function sealedRun06Machines(chain) {
  const evidence = chain?.document?.extensionEvidence;
  const catalog = evidence?.fixtureCatalog?.run06;
  const references = evidence?.references;
  const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
  if (chain?.chainVersion !== 3 || chain.document?.status !== 'SEALED' ||
      evidence?.guards?.before !== 60 || evidence?.guards?.after !== 60 ||
      !catalog || !references || !positive(catalog.sourceExtruderId) || !positive(catalog.destinationExtruderId) ||
      Number(catalog.sourceExtruderId) === Number(catalog.destinationExtruderId) ||
      Number(catalog.sourceExtruderId) !== Number(references.sourceExtruderId) ||
      Number(catalog.destinationExtruderId) !== Number(references.destinationExtruderId) ||
      catalog.sourceExtruderCode !== 'EXT-02' || catalog.destinationExtruderCode !== 'EXT-04' ||
      catalog.sourceExtruderCode !== references.sourceExtruderCode ||
      catalog.destinationExtruderCode !== references.destinationExtruderCode) {
    throw Object.assign(new Error('The sealed RUN-06 machine references do not agree.'), { code: 'RUN06_MACHINE_REFERENCE_INVALID' });
  }
  return Object.freeze({ sourceExtruderId: Number(catalog.sourceExtruderId), destinationExtruderId: Number(catalog.destinationExtruderId),
    sourceExtruderCode: catalog.sourceExtruderCode, destinationExtruderCode: catalog.destinationExtruderCode });
}

module.exports = { sealedRun06Machines };
