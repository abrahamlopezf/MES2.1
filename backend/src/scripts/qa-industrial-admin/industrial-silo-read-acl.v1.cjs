'use strict';

// getSilos returns FIFO layers, with costs only for users allowed to view costs.
// Applied exclusively through apply-admin's target, ACL, guard and fingerprint gates.
const SILO_READ_ACL_PLAN = Object.freeze({
  select: [], insert: [], update: [], namedSequences: [],
  selectColumns: Object.freeze({
    silo_receipt_lots: ['id', 'silo_id', 'invoice_folio', 'invoice_date', 'received_at', 'lot_kind',
      'material_id', 'quantity_received_kg', 'remaining_quantity_kg', 'invoice_currency',
      'invoice_unit_cost', 'unit_cost_mxn', 'unit_cost_usd', 'exchange_rate_mxn_per_usd'],
  }),
});

module.exports = { SILO_READ_ACL_PLAN };
