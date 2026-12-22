const express = require('express');
const healthController = require('./health.controller');

const router = express.Router();

router.get('/', healthController.checkHealth);
router.get('/test-target', healthController.checkDisposableTestTarget);

module.exports = router;
