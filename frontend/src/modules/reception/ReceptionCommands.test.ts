import { describe, expect, it } from 'vitest';
import { SubmitReceptionCommand, toReceptionApiPayload } from './commands';

describe('reception API payload', () => {
  it('sends the selected material base unit instead of assuming unit id 1', () => {
    const command = new SubmitReceptionCommand({
      qrCode: 'TEST_ONLY_RECEIPT_QR',
      materialId: 1825,
      unitId: 2,
      quantity: 250,
      presentationQuantity: 5,
      presentationUnit: 'KG',
      folio: 'TEST_ONLY_RECEIPT_FOLIO',
      rack: 2,
      observations: 'TEST_ONLY',
      unitCost: 0,
      totalCost: 0,
    });

    expect(toReceptionApiPayload(command.payload)).toMatchObject({
      material_id: 1825,
      unit_id: 2,
      quantity: 250,
      presentation_unit: 'KG',
    });
  });
});
