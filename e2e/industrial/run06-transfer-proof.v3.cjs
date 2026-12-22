'use strict';

function assertTransferPayload(payload, binding) {
  const refs = binding?.references || {};
  if (Number(payload?.queue_id) !== Number(refs.queueId) ||
      Number(payload?.from_extruder_id) !== Number(refs.sourceExtruderId) ||
      Number(payload?.to_extruder_id) !== Number(refs.destinationExtruderId) ||
      String(payload?.scanned_mixture_qr || '').toUpperCase() !== String(refs.mixtureQr).toUpperCase() ||
      !binding?.namespace || !String(payload?.notes || '').includes(binding.namespace)) {
    throw new Error('RUN-06 transfer payload differs from the sealed custody binding; dispatch was blocked.');
  }
}
function assertTransferGenealogy(genealogy, binding, balanceBefore) {
  const refs = binding?.references || {};
  if (String(genealogy?.scanned_code || '').toUpperCase() !== String(refs.mixtureQr).toUpperCase() ||
      genealogy?.traceable_item?.item_type !== 'PREPARED_MIX' ||
      Number(genealogy?.traceable_item?.metadata?.preparation_id) !== Number(refs.preparationId) ||
      Number(genealogy?.traceable_item?.quantity_current) !== Number(balanceBefore)) {
    throw new Error('RUN-06 genealogy readback does not retain the exact mixture, preparation and balance.');
  }
}
module.exports = { assertTransferPayload, assertTransferGenealogy };
