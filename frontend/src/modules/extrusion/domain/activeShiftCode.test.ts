import { describe, expect, it } from 'vitest';
import { getActiveShiftCode } from './activeShiftCode';

describe('getActiveShiftCode', () => {
  it('uses the shift code returned by the active backend session', () => {
    expect(getActiveShiftCode({ shift_code: 'TURNO_2' })).toBe('TURNO_2');
  });

  it('fails closed when there is no active session shift code', () => {
    expect(getActiveShiftCode(null)).toBeNull();
    expect(getActiveShiftCode({ shift_code: '  ' })).toBeNull();
  });
});
