const test = require('node:test');
const assert = require('node:assert/strict');
const models = require('../src/database/models');
const controller = require('../src/modules/qrcodes/qrcodes.controller');
const { encryptQrData, decryptQrData } = require('../src/shared/utils/crypto.utils');

const replace = (object, key, value) => {
  const original = object[key];
  object[key] = value;
  return () => { object[key] = original; };
};

test('GET QR lookup decrypts the URL scan payload and returns an unlinked virgin QR without production joins', async () => {
  const canonicalCode = 'TF-QA-RUN18-000000001';
  const qrRecord = {
    id: 987654,
    qr_code: canonicalCode,
    batch_id: 123,
    status: 'UNASSIGNED',
    entity_type: null,
    entity_id: null,
    is_active: true,
    created_at: new Date('2026-12-14T08:00:00.000Z'),
    batch: { id: 123, batch_code: 'RUN18-QR', quantity: 1, status: 'ASSIGNED' },
    assignedArea: { id: 1, name: 'Almacén', code: 'ALM', is_active: true },
    creator: { id: 42, first_name: 'QA', last_name: 'Actor', username: 'qa_actor' },
  };
  let findQrOptions;
  let findEventsOptions;
  let forbiddenProductionLookup = false;
  const restores = [
    replace(models.QrCode, 'findOne', async (options) => { findQrOptions = options; return qrRecord; }),
    replace(models.TraceabilityEvent, 'findAll', async (options) => { findEventsOptions = options; return []; }),
    replace(models.ViajeroRoll, 'findOne', async () => { forbiddenProductionLookup = true; throw new Error('unexpected production-table lookup'); }),
  ];

  try {
    const scanPayload = encryptQrData(canonicalCode);
    assert.match(scanPayload, /^AGY:v2:/);
    assert.equal(decryptQrData(decodeURIComponent(encodeURIComponent(scanPayload))), canonicalCode);

    const response = {
      statusCode: null,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return body; },
    };
    let nextError;
    await controller.lookup({ params: { qrCode: decodeURIComponent(encodeURIComponent(scanPayload)) }, user: {
      id: 42,
      role: { code: 'ADMIN_ALM', area: { code: 'ALM' } },
    } }, response, (error) => { nextError = error; });

    assert.equal(nextError, undefined);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.data.qr.qr_code, canonicalCode);
    assert.equal(response.body.data.operational_routing.scanned_code, canonicalCode);
    assert.ok(findQrOptions, 'canonical QR lookup must execute');
    assert.ok(findEventsOptions, 'the virgin QR timeline must be read');
    assert.equal(forbiddenProductionLookup, false, 'virgin QR lookup must not join production tables such as loom_runs');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});
