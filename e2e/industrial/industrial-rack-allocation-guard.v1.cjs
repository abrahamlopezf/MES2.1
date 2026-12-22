'use strict';

// The ingress endpoint can allocate other compatible racks automatically.
// Refuse when any non-fixture rack could receive even one piece.
function assertIsolatedRackAllocation({ racks, fixtureRackIds, ptiProductId, shiftSessionId }) {
  const ids = new Set((fixtureRackIds || []).map(Number));
  const validId = (id) => Number.isSafeInteger(Number(id)) && Number(id) > 0;
  if (!Array.isArray(racks) || !ids.size || ![...ids].every(validId) || !validId(ptiProductId) || !validId(shiftSessionId)) {
    throw Object.assign(new Error('Rack allocation isolation evidence is incomplete.'), { code: 'RACK_ALLOCATION_UNVERIFIED' });
  }
  const fixture = racks.filter((rack) => ids.has(Number(rack.id)));
  if (fixture.length !== ids.size || fixture.some((rack) => Number(rack.current_quantity) !== 0 || Number(rack.max_capacity) < 1)) {
    throw Object.assign(new Error('The exact empty fixture racks were not verified.'), { code: 'RACK_FIXTURE_INVALID' });
  }
  const candidates = racks.filter((rack) => {
    if (ids.has(Number(rack.id))) return false;
    const custody = rack.custody_shift_session_id;
    if (custody != null && Number(custody) !== Number(shiftSessionId)) return false;
    const quantity = Number(rack.current_quantity || 0);
    const capacity = Number(rack.max_capacity || 100);
    return quantity < capacity && (quantity <= 0 || Number(rack.current_pti_product_id) === Number(ptiProductId));
  });
  if (candidates.length) throw Object.assign(new Error('A non-fixture rack may be selected automatically; ingress is blocked.'),
    { code: 'RACK_ALLOCATION_NOT_ISOLATED' });
  return true;
}

module.exports = { assertIsolatedRackAllocation };
