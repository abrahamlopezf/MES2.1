'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveUsername } = require('./usernamePolicy');

test('preserves an explicitly supplied username and leaves uniqueness validation to the caller', async () => {
  let checked = false;
  const username = 'sup_tel_1150';
  assert.equal(await resolveUsername({ username, first_name: 'Eduardo', last_name: 'Vargas' }, async () => { checked = true; return true; }), username);
  assert.equal(checked, false);
});

test('generates the legacy username only when none was supplied and skips collisions', async () => {
  const checked = [];
  const username = await resolveUsername({ username: '', first_name: 'María', last_name: 'López' }, async (candidate) => {
    checked.push(candidate);
    return candidate === 'MARLOP';
  });
  assert.equal(username, 'MARLOP001');
  assert.deepEqual(checked, ['MARLOP', 'MARLOP001']);
});

test('rejects generated usernames when source names cannot produce a usable base', async () => {
  await assert.rejects(resolveUsername({ first_name: '李王', last_name: '山海' }, async () => false), /No se pudo generar/);
});
