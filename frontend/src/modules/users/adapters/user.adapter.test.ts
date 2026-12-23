import { describe, expect, it } from 'vitest';
import { userAdapter } from './user.adapter';

const userDto = (roleCode: string, area?: { id: number; name: string; code: string } | null) => ({
  id: 17,
  first_name: 'Supervisor',
  last_name: 'Extrusión',
  email: 'supervisor@example.local',
  username: 'SUPERVISOR',
  numero_nomina: 'TEST-17',
  is_active: true,
  role: {
    id: 4,
    name: 'Supervisor de Extrusión',
    code: roleCode,
    area,
  },
});

describe('userAdapter area display fallback', () => {
  it('classifies the legacy extrusion supervisor under Extrusión when the role has no area association', () => {
    expect(userAdapter.toDomain(userDto('SUPERVISOR_DE_EXTRUSION', null)).areaNombre).toBe('Extrusión');
  });

  it('prefers the persisted area name when the role has an area association', () => {
    expect(userAdapter.toDomain(userDto('SUPERVISOR_DE_EXTRUSION', {
      id: 2,
      name: 'Extrusión Operativa',
      code: 'EXTRUSION',
    })).areaNombre).toBe('Extrusión Operativa');
  });
});
