'use strict';
const norm = v => String(v || '').trim().toUpperCase();
function check(ok, message) {
  if (!ok) throw Object.assign(new Error('RUN-01 drain refused: ' + message), { code: 'RUN01_DRAIN_REFUSED' });
}
function assertDrainAllocation(racks, fixtureIds, ptiId, sessionId, initialId) {
  const ids = fixtureIds.map(Number);
  check(Array.isArray(racks) && ids.length === 6 && new Set(ids).size === 6 && ids.every(i => i > 0), 'six distinct racks required');
  const selected = ids.map(id => racks.find(r => Number(r.id) === id));
  check(selected.every(Boolean) && selected.every(r => Number(r.max_capacity) === 100), 'exact 100-piece racks required');
  check(selected.every(r => Number(r.id) === Number(initialId)
    ? Number(r.current_quantity) === 8 && Number(r.current_pti_product_id) === Number(ptiId) &&
      Number(r.custody_shift_session_id) === Number(sessionId)
    : Number(r.current_quantity) === 0), 'unexpected fixture balance');
  const competing = racks.filter(r => !ids.includes(Number(r.id)) &&
    (r.custody_shift_session_id == null || Number(r.custody_shift_session_id) === Number(sessionId)) &&
    Number(r.current_quantity || 0) < Number(r.max_capacity || 100) &&
    (Number(r.current_quantity || 0) === 0 || Number(r.current_pti_product_id) === Number(ptiId)));
  check(!competing.length, 'another rack may receive automatic allocation');
  return true;
}
module.exports = { assertDrainAllocation, check, norm };
