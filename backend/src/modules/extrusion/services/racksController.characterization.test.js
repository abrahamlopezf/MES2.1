'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const models = require('../../../database/models');
const extrusionService = require('../extrusion.service');
const extrusionController = require('../extrusion.controller');
const extrusionRoutes = require('../extrusion.routes');
const { DEFAULT_SHIFT_SCHEDULE } = require('./shiftPolicy');

test('GET racks preserves the active shift, handoff and HTTP contracts', async (t) => {
  const originalFindOne = models.ExtrusionShiftSession.findOne;
  const originalGetPtiRacks = extrusionService.getPtiRacks;
  const originalGetSchedule = extrusionService.getExtrusionShiftSchedule;
  const originalGetSummary = extrusionService.getExtrusionShiftSessionSummary;
  let activeSession;
  let findError;
  let rackError;
  let rackRows = [];
  let queryOptions;
  const shiftIds = [];
  models.ExtrusionShiftSession.findOne = async (options) => {
    queryOptions = options;
    if (findError) throw findError;
    return activeSession;
  };
  extrusionService.getPtiRacks = async (shiftId) => {
    shiftIds.push(shiftId);
    if (rackError) throw rackError;
    return rackRows;
  };

  const invoke = async (req = {}) => {
    const response = {
      statusCode: undefined,
      body: undefined,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    let forwardedError;
    await extrusionController.getRacks(req, response, (error) => { forwardedError = error; });
    return { response, forwardedError };
  };

  try {
    await t.test('selects the latest open session and preserves the rack list response', async () => {
      activeSession = { id: 712, status: 'ABIERTO', handoff_ready_at: null };
      rackRows = [{ rack_code: 'RACK-A' }, { rack_code: 'RACK-B' }];
      findError = undefined;
      rackError = undefined;
      queryOptions = undefined;
      const { response, forwardedError } = await invoke({ query: { extruder_id: 999 }, params: { id: 'invalid' } });
      assert.equal(forwardedError, undefined);
      assert.deepEqual(queryOptions, { where: { status: 'ABIERTO' }, order: [['opened_at', 'DESC']] });
      assert.deepEqual(shiftIds.at(-1), 712);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.body, { success: true, data: rackRows });
    });

    await t.test('passes null when no open session exists and retains an empty rack list', async () => {
      activeSession = null;
      rackRows = [];
      queryOptions = undefined;
      const { response } = await invoke();
      assert.deepEqual(queryOptions, { where: { status: 'ABIERTO' }, order: [['opened_at', 'DESC']] });
      assert.equal(shiftIds.at(-1), null);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.body, { success: true, data: [] });
    });

    await t.test('does not select a session marked ready for handoff', async () => {
      activeSession = { id: 713, status: 'ABIERTO', handoff_ready_at: new Date() };
      queryOptions = undefined;
      await invoke();
      assert.deepEqual(queryOptions, { where: { status: 'ABIERTO' }, order: [['opened_at', 'DESC']] });
      assert.equal(shiftIds.at(-1), null);
    });

    await t.test('limits selection to open sessions and orders multiple candidates newest first', async () => {
      const sessionsNewestFirst = [
        { id: 720, opened_at: new Date('2026-12-03T12:00:00Z'), status: 'ABIERTO', handoff_ready_at: null },
        { id: 719, opened_at: new Date('2026-12-02T12:00:00Z'), status: 'ABIERTO', handoff_ready_at: null },
      ];
      activeSession = sessionsNewestFirst[0];
      queryOptions = undefined;
      await invoke();
      assert.equal(queryOptions.where.status, 'ABIERTO');
      assert.deepEqual(queryOptions.order, [['opened_at', 'DESC']]);
      assert.equal(shiftIds.at(-1), sessionsNewestFirst[0].id);
    });

    await t.test('forwards a Sequelize lookup error through next(error)', async () => {
      const error = new Error('shift lookup failed');
      findError = error;
      rackError = undefined;
      const { response, forwardedError } = await invoke();
      assert.strictEqual(forwardedError, error);
      assert.equal(response.statusCode, undefined);
      findError = undefined;
    });

    await t.test('forwards a rack service error through next(error)', async () => {
      const error = new Error('rack lookup failed');
      activeSession = { id: 721, status: 'ABIERTO', handoff_ready_at: null };
      rackError = error;
      const { response, forwardedError } = await invoke();
      assert.strictEqual(forwardedError, error);
      assert.equal(response.statusCode, undefined);
      rackError = undefined;
    });

    await t.test('keeps the router authentication and Extrusion access guards on GET /racks', async () => {
      const route = extrusionRoutes.stack.find((layer) => layer.route?.path === '/racks' && layer.route.methods.get);
      assert.ok(route);
      assert.strictEqual(route.route.stack.at(-1).handle, extrusionController.getRacks);
      const app = express();
      app.use('/api/extrusion', extrusionRoutes);
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const { port } = server.address();
        const response = await fetch(`http://127.0.0.1:${port}/api/extrusion/racks`);
        assert.equal(response.status, 401);
      } finally {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    });

    await t.test('shares the same latest-open-session query with the active-shift service API', async () => {
      activeSession = {
        id: 722,
        status: 'ABIERTO',
        shift_code: 'TURNO_1',
        opened_at: new Date(),
        handoff_ready_at: null,
        toJSON() { return { id: this.id, status: this.status, shift_code: this.shift_code, opened_at: this.opened_at, handoff_ready_at: this.handoff_ready_at }; },
      };
      const originalSession = activeSession;
      extrusionService.getExtrusionShiftSchedule = async () => DEFAULT_SHIFT_SCHEDULE;
      extrusionService.getExtrusionShiftSessionSummary = async () => ({ active_mixes_to_transfer: [] });
      queryOptions = undefined;
      const result = await extrusionService.getActiveExtrusionShiftSession();
      assert.deepEqual(queryOptions, {
        where: { status: 'ABIERTO' },
        include: [{ model: models.User, as: 'supervisor', attributes: ['id', 'username', 'first_name', 'last_name'] }],
        order: [['opened_at', 'DESC']],
      });
      assert.equal(result.id, originalSession.id);
      assert.equal(result.status, originalSession.status);
      assert.deepEqual(result.summary, { active_mixes_to_transfer: [] });
    });
  } finally {
    models.ExtrusionShiftSession.findOne = originalFindOne;
    extrusionService.getPtiRacks = originalGetPtiRacks;
    extrusionService.getExtrusionShiftSchedule = originalGetSchedule;
    extrusionService.getExtrusionShiftSessionSummary = originalGetSummary;
  }
});
