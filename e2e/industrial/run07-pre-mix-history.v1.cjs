'use strict';
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
function validatePreMixHistory({ previousBytes, events, initialEvent, proof }) {
  const refuse = () => { throw Object.assign(new Error('Only the exact linked preflight and fulfilled-order readback may resume.'),
    { code:'RUN07_PRE_MIX_RESUME_UNSAFE' }); };
  if (!Buffer.isBuffer(previousBytes) || !Array.isArray(events) || events.length !== 2 || !proof) refuse();
  const { timestamp, resumedFromSha256, fulfilledOrderProof, ...identity } = events[0] || {};
  const { timestamp: ignored, ...expectedIdentity } = initialEvent;
  const hash = createHash('sha256').update(previousBytes).digest('hex');
  if (events[0].event !== 'PREFLIGHT_VERIFIED' || !Number.isFinite(Date.parse(timestamp)) || resumedFromSha256 !== hash ||
      !isDeepStrictEqual(identity, expectedIdentity) || !isDeepStrictEqual(fulfilledOrderProof, proof) ||
      !isDeepStrictEqual(events[1], { event:'ODC_FULFILLED_READBACK_VERIFIED', uuid:proof.uuid, orderId:proof.orderId })) refuse();
  return true;
}
function validatePreMixChain({ previousBytes, journals, initialEvent, proof }) {
  if (!Array.isArray(journals) || journals.length < 1 || journals.length > 4) {
    throw Object.assign(new Error('Only the bounded pre-MIX recovery chain is authorized.'), { code:'RUN07_PRE_MIX_RESUME_UNSAFE' });
  }
  for (const journal of journals) {
    validatePreMixHistory({ previousBytes, events:journal.events, initialEvent, proof });
    previousBytes = journal.bytes;
  }
  return previousBytes;
}
function validateFailedMixHistory({ previousBytes, journal, initialEvent, proof, expectedArm }) {
  const refuse = () => { throw Object.assign(new Error('Only one exact failed source MIX may be recovered.'), { code:'RUN07_FAILED_MIX_UNSAFE' }); };
  if (!journal || !Array.isArray(journal.events) || journal.events.length !== 3 || !expectedArm ||
      expectedArm.event !== 'UI_WRITE_DISPATCH_ARMED' || expectedArm.operation !== 'MIX' ||
      !isDeepStrictEqual(journal.events[2], expectedArm)) refuse();
  try { validatePreMixHistory({ previousBytes, events:journal.events.slice(0,2), initialEvent, proof }); }
  catch { refuse(); }
  return true;
}
module.exports = { validatePreMixHistory, validatePreMixChain, validateFailedMixHistory };
