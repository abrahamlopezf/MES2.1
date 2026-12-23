'use strict';
const crypto = require('node:crypto');
const REVIEWED_RACK_V1_SHA256 = 'e015379a56dfb2ab50eea14dffc81ce505993043497a1989a1a51aefd2ad1429';
function assertPriorRackJournal(raw, { namespace, instanceId, chainSha256 }) {
  const check = ok => { if (!ok) throw Object.assign(new Error('RUN-09 rack retry refused: prior journal is not the reviewed pre-dispatch checkpoint.'), { code: 'RUN09_RACK_RETRY_INVALID' }); };
  check(typeof raw === 'string' && crypto.createHash('sha256').update(raw).digest('hex') === REVIEWED_RACK_V1_SHA256);
  const events = raw.trim().split(/\r?\n/).map(JSON.parse);
  check(events.length === 1 && Object.keys(events[0]).sort().join('|') === ['event', 'namespace', 'instanceId', 'chainSha256'].sort().join('|') &&
    events[0].event === 'RUN_STARTED' && events[0].namespace === namespace && events[0].instanceId === instanceId && events[0].chainSha256 === chainSha256);
  return { sha256: REVIEWED_RACK_V1_SHA256, events: 1 };
}
module.exports = { assertPriorRackJournal, REVIEWED_RACK_V1_SHA256 };
