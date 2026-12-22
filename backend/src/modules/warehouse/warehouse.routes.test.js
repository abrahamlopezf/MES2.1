'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const router = require('./warehouse.routes');
const models = require('../../database/models');

const route = router.stack.find((layer) => layer.route?.path === '/tipo-baja');
const handler = route?.route?.stack?.at(-1)?.handle;

test('GET /tipo-baja solo consulta motivos activos y no inicializa ni reescribe el catálogo', async (t) => {
  assert.equal(typeof handler, 'function');
  const originalFindAll = models.TipoBaja.findAll;
  const originalQuery = models.sequelize.query;
  const expected = [{ id: 3, name: 'Caducidad', is_active: true }];
  let options;
  models.TipoBaja.findAll = async (queryOptions) => {
    options = queryOptions;
    return expected;
  };
  models.sequelize.query = async () => {
    throw new Error('La consulta de motivos de baja no debe ejecutar SQL directo.');
  };
  t.after(() => {
    models.TipoBaja.findAll = originalFindAll;
    models.sequelize.query = originalQuery;
  });

  let statusCode;
  let responseBody;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      responseBody = body;
      return this;
    },
  };
  let propagatedError;
  await handler({}, res, (error) => { propagatedError = error; });

  assert.equal(propagatedError, undefined);
  assert.equal(statusCode, 200);
  assert.deepEqual(responseBody, { success: true, data: expected });
  assert.deepEqual(options, { where: { is_active: true }, order: [['id', 'ASC']] });
});
