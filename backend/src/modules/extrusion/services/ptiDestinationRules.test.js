'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getMachinePtiIngressDestination, validatePtiDestination } = require('./ptiDestinationRules');

test('queue readback uses the ingress destination resolver for each machine', () => {
  const machines = [
    { id: 42, code: 'EXT-02', telares_subarea_code: 'TR' },
    { id: 42, code: 'EXT-01', telares_subarea_code: null },
    { id: 2, code: 'EXT-02', telares_subarea_code: 'TELARES_BANDA' },
    { id: 2, code: 'EXT-02', telares_subarea_code: 'NO_APLICA' },
    { id: 99, code: 'EXT-99', telares_subarea_code: 'TR' },
    { id: 4, code: null, telares_subarea_code: null },
  ];
  const expected = ['TELARES_ROLLO', 'TELARES_BANDA', 'TELARES_BANDA', null, null, 'TELARES_ROLLO'];
  machines.forEach((machine, index) => {
    assert.equal(getMachinePtiIngressDestination(machine), expected[index]);
    const number = Number(String(machine.code || '').match(/(\d+)$/)?.[1] || machine.id);
    if (expected[index]) assert.equal(validatePtiDestination({ extruderNumber: number, telaresSubareaCode: machine.telares_subarea_code }), expected[index]);
    else assert.throws(() => validatePtiDestination({ extruderNumber: number, telaresSubareaCode: machine.telares_subarea_code }),
      { code: 'PTI_TELARES_SUBAREA_UNRESOLVED' });
  });
});
