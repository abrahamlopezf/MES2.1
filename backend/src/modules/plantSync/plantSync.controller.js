'use strict';

const { successResponse, errorResponse } = require('../../shared/responses/apiResponse');
const plantSyncService = require('./plantSync.service');

const handleControllerError = (res, error, fallbackMessage) => {
  const status = Number(error?.statusCode) || 400;
  return errorResponse(res, error?.message || fallbackMessage, [], status);
};

exports.getCatalogs = async (req, res) => {
  try {
    const data = await plantSyncService.getCatalogs(req.user);
    return successResponse(res, 'Catálogos de sincronización inicial obtenidos correctamente.', data, 200);
  } catch (error) {
    return handleControllerError(res, error, 'Error al cargar catálogos de sincronización inicial.');
  }
};

exports.syncPtiRack = async (req, res) => {
  try {
    const result = await plantSyncService.syncPtiRack(req.body, req.user);
    return successResponse(res, 'Rack/carrito PTI sincronizado correctamente en planta.', result, 201);
  } catch (error) {
    return handleControllerError(res, error, 'Error al sincronizar el rack PTI.');
  }
};

exports.syncExtruderRun = async (req, res) => {
  try {
    const result = await plantSyncService.syncExtruderRun(req.body, req.user);
    return successResponse(res, 'Corrida inicial de extrusora sincronizada correctamente.', result, 201);
  } catch (error) {
    return handleControllerError(res, error, 'Error al sincronizar la corrida de extrusora.');
  }
};

exports.syncLoomCreel = async (req, res) => {
  try {
    const result = await plantSyncService.syncLoomCreel(req.body, req.user);
    return successResponse(res, 'Fileta/telar sincronizado correctamente.', result, 201);
  } catch (error) {
    return handleControllerError(res, error, 'Error al sincronizar la fileta del telar.');
  }
};

exports.syncViajeroRoll = async (req, res) => {
  try {
    const result = await plantSyncService.syncViajeroRoll(req.body, req.user);
    return successResponse(res, 'Rollo/banda existente registrado correctamente.', result, 201);
  } catch (error) {
    return handleControllerError(res, error, 'Error al registrar el rollo/banda existente.');
  }
};
