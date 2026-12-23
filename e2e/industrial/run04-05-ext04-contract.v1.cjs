'use strict';

const { makeMixPlan } = require('./run04-05-mix-contract.v3.cjs');
const { sealedRun06Machines } = require('./run06-sealed-machine-reference.v1.cjs');

function makeExt04MixPlan(args) {
  const plan = makeMixPlan(args);
  const chain = args.chain?.parent || args.chain;
  const catalog = chain.document.extensionEvidence.fixtureCatalog.run06;
  const machines = sealedRun06Machines(chain);
  if (!Array.isArray(catalog.allowedExtruderIds) ||
      !catalog.allowedExtruderIds.map(Number).includes(machines.destinationExtruderId) ||
      !Array.isArray(catalog.formula?.allowedExtruderMachineNumbers) ||
      !catalog.formula.allowedExtruderMachineNumbers.map(Number).includes(4)) {
    throw Object.assign(new Error('La fórmula C sellada no autoriza EXT-04.'), { code: 'RUN04_05_EXT04_NOT_ALLOWED' });
  }
  return Object.freeze({ ...plan, extruderId: machines.destinationExtruderId, extruderCode: machines.destinationExtruderCode });
}

function queueSnapshot(groups, machineId) {
  const matches = groups.filter(g => Number(g.machine?.id) === Number(machineId));
  if (matches.length !== 1 || matches[0].machine?.code !== 'EXT-04') throw new Error('EXT-04 no identificada inequívocamente.');
  const group = matches[0];
  return [group.active, ...(group.waiting || []), ...(group.paused || [])].filter(Boolean)
    .map(q => ({ id: Number(q.id), qr: String(q.consumption_order_qr_id || ''), status: String(q.status), priority: Number(q.priority) }))
    .sort((a, b) => a.id - b.id);
}

function assertExistingQueuesUnchanged(before, after, createdIds) {
  const created = new Set(createdIds.map(Number));
  const existing = after.filter(q => !created.has(q.id));
  if (JSON.stringify(before) !== JSON.stringify(existing)) throw Object.assign(
    new Error('Cambió una cola preexistente en EXT-04; no certificar sin conciliar el cambio.'), { code: 'RUN04_05_EXT04_CONCURRENT_QUEUE_CHANGE' });
}

module.exports = { makeExt04MixPlan, queueSnapshot, assertExistingQueuesUnchanged };
