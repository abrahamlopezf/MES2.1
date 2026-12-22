const express = require('express');
const router = express.Router();

const tagController = require('./tag.controller');
const authMiddleware = require('../../../middlewares/auth.middleware');
const permissionMiddleware = require('../../../middlewares/permission.middleware');

router.use(authMiddleware);

router.get('/', tagController.getAllTags);
router.get('/active', tagController.getActiveTags);
router.get('/:id', tagController.getTagById);

// Las etiquetas clasifican materiales; se protegen con los permisos acotados
// de catálogo de materiales, sin conceder permisos generales de Master Data.
router.post('/', permissionMiddleware('materials.create'), tagController.createTag);
router.put('/:id', permissionMiddleware('materials.update'), tagController.updateTag);
router.delete('/:id', permissionMiddleware('materials.delete'), tagController.deleteTag);

module.exports = router;
