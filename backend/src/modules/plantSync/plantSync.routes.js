'use strict';

const express = require('express');
const router = express.Router();
const authMiddleware = require('../../middlewares/auth.middleware');
const roleMiddleware = require('../../middlewares/role.middleware');
const plantSyncController = require('./plantSync.controller');

const ALL_SYNC_ROLES = [
  'SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN',
  'ADMIN_EXT', 'ADMIN_EXTRUSION', 'SUPERVISOR_EXT', 'SUPERVISOR_EXTRUSION',
  'ADMIN_TELARES', 'ADMIN_TEL', 'SUPERVISOR_TELARES', 'SUPERVISOR_TEL',
  'ADMIN_LAMINADO', 'SUPERVISOR_LAMINADO', 'ADMIN_GLOBO', 'SUPERVISOR_GLOBO',
];

const EXTRUSION_SYNC_ROLES = [
  'SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN',
  'ADMIN_EXT', 'ADMIN_EXTRUSION', 'SUPERVISOR_EXT', 'SUPERVISOR_EXTRUSION',
];

const TELARES_SYNC_ROLES = [
  'SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN',
  'ADMIN_TELARES', 'ADMIN_TEL', 'SUPERVISOR_TELARES', 'SUPERVISOR_TEL',
];

const ROLL_SYNC_ROLES = [
  ...TELARES_SYNC_ROLES,
  'ADMIN_LAMINADO', 'SUPERVISOR_LAMINADO', 'ADMIN_GLOBO', 'SUPERVISOR_GLOBO',
];

router.use(authMiddleware);

router.get('/catalogs', roleMiddleware(...ALL_SYNC_ROLES), plantSyncController.getCatalogs);
router.post('/pti-rack', roleMiddleware(...ALL_SYNC_ROLES), plantSyncController.syncPtiRack);
router.post('/extruder-run', roleMiddleware(...EXTRUSION_SYNC_ROLES), plantSyncController.syncExtruderRun);
router.post('/loom-creel', roleMiddleware(...TELARES_SYNC_ROLES), plantSyncController.syncLoomCreel);
router.post('/viajero-roll', roleMiddleware(...ROLL_SYNC_ROLES), plantSyncController.syncViajeroRoll);

module.exports = router;
