const express = require('express');
const laminadoController = require('./laminado.controller');
const authMiddleware = require('../../middlewares/auth.middleware');
const corteController = require('../corte/corte.controller');

const router = express.Router();

router.use(authMiddleware);

// Catálogo de Especificaciones
// This area guard deliberately does not inherit the global-admin bypass in roleMiddleware.
const areaRoles = (...allowedRoles) => (req, res, next) => {
  const roleCode = (req.user?.role?.code || (typeof req.user?.role === 'string' ? req.user.role : '')).toUpperCase();
  if (['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN'].includes(roleCode) || allowedRoles.includes(roleCode)) return next();
  return res.status(403).json({ success: false, message: 'Acceso restringido al personal autorizado de Laminado.' });
};
const areaView = areaRoles('ADMIN_LAMINADO', 'SUPERVISOR_LAMINADO', 'OPERADOR_LAMINADO');
const catalogEditor = areaRoles('ADMIN_LAMINADO');
const areaProcess = areaRoles('ADMIN_LAMINADO', 'SUPERVISOR_LAMINADO', 'OPERADOR_LAMINADO');
const supervisorOrAdmin = areaRoles('ADMIN_LAMINADO', 'SUPERVISOR_LAMINADO');

router.get('/specifications', areaView, (req, res, next) => laminadoController.getSpecifications(req, res, next));
router.get('/specifications/:id', areaView, (req, res, next) => laminadoController.getSpecificationById(req, res, next));
router.post('/specifications', catalogEditor, (req, res, next) => laminadoController.createSpecification(req, res, next));
router.put('/specifications/:id', catalogEditor, (req, res, next) => laminadoController.updateSpecification(req, res, next));
router.patch('/specifications/:id/toggle', catalogEditor, (req, res, next) => laminadoController.toggleSpecification(req, res, next));

// WIP Interno y Trazabilidad Operativa
router.get('/wip-summary', areaView, (req, res, next) => laminadoController.getWipSummary(req, res, next));
router.post('/wip/telares-scrap-observations', areaProcess, (req, res, next) => laminadoController.reportTelaresScrap(req, res, next));
router.patch('/wip/scrap-logs/:id/weigh', areaProcess, (req, res, next) => laminadoController.weighScrapLog(req, res, next));
router.post('/wip/assess-roll', supervisorOrAdmin, (req, res, next) => laminadoController.assessRollMaterials(req, res, next));
router.post('/wip/create-odc', supervisorOrAdmin, (req, res, next) => laminadoController.createOdcForRoll(req, res, next));
router.post('/wip/verify-scan', areaProcess, (req, res, next) => laminadoController.verifyScan(req, res, next));
router.post('/wip/transform-roll', areaProcess, (req, res, next) => laminadoController.transformRoll(req, res, next));
router.get('/corte-orders', areaProcess, (req, res, next) => corteController.list(req, res, next));
router.post('/corte-orders/:id/pick', areaProcess, (req, res, next) => corteController.pick(req, res, next));

module.exports = router;
