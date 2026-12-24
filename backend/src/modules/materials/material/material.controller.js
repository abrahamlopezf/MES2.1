const crudService = require('./material.crud.service');
const searchService = require('./material.search.service');
const { sendSuccess } = require('../../../utils/apiResponse');

const search = async (req, res) => {
  const result = await searchService.search(req.query);
  return sendSuccess(res, result.data, result.meta);
};

const getByUuid = async (req, res) => {
  const record = await searchService.getByUuid(req.params.uuid);
  return sendSuccess(res, record);
};

const getRankings = async (req, res) => {
  const rankings = await searchService.getActiveRankings();
  return res.status(200).json({ success: true, data: rankings });
};

const create = async (req, res) => {
  const record = await crudService.create(req.body);
  const createdCatalogs = record.created_catalogs || [];
  return sendSuccess(res, record, { created_catalogs: createdCatalogs }, 201);
};

const update = async (req, res) => {
  const record = await crudService.update(req.params.uuid, req.body, { user: req.user });
  return sendSuccess(res, record);
};

const remove = async (req, res) => {
  const result = await crudService.delete(req.params.uuid, { action: req.body?.action, reason: req.body?.reason, user: req.user });
  return sendSuccess(res, result);
};

const restore = async (req, res) => {
  const result = await crudService.restore(req.params.uuid);
  return sendSuccess(res, result);
};

module.exports = {
  search,
  getByUuid,
  getRankings,
  create,
  update,
  remove,
  restore
};
