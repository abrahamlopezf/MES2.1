'use strict';

const normalizeName = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-zA-Z]/g, '')
  .toUpperCase();

async function resolveUsername(payload, isTaken) {
  if (typeof payload?.username === 'string' && payload.username.length > 0) {
    return payload.username;
  }

  const base = `${normalizeName(payload?.first_name).slice(0, 3)}${normalizeName(payload?.last_name).slice(0, 3)}`;
  if (base.length < 3) {
    const error = new Error('No se pudo generar el usuario. Verifica nombre y apellidos.');
    error.statusCode = 400;
    throw error;
  }

  let username = base;
  let sequence = 1;
  while (await isTaken(username)) {
    username = `${base}${String(sequence).padStart(3, '0')}`;
    sequence += 1;
  }
  return username;
}

module.exports = { resolveUsername };
