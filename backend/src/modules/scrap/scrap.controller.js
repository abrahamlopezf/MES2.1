const { successResponse, errorResponse } = require('../../shared/responses/apiResponse');
const scrapService = require('./scrap.service');

const createContainer = async (req, res) => {
  try {
    const { code, name, container_type, capacity, unit, area_id } = req.body;
    const container = await scrapService.createContainer({
      code,
      name,
      container_type,
      capacity,
      unit,
      area_id,
    });
    return successResponse(res, 'Contenedor creado correctamente.', container, 201);
  } catch (error) {
    return errorResponse(res, error.message || 'Error al crear el contenedor.', [], 400);
  }
};

const listContainers = async (req, res) => {
  try {
    const { status, scrap_catalog_id } = req.query;
    const containers = await scrapService.listContainers({ status, scrap_catalog_id });
    return successResponse(res, 'Contenedores de scrap listados correctamente.', containers, 200);
  } catch (error) {
    return errorResponse(res, error.message || 'Error al obtener los contenedores.', [], 500);
  }
};

const getContainer = async (req, res) => {
  try {
    const { id } = req.params;
    const container = await scrapService.getContainer(id);

    if (!container) {
      return errorResponse(res, 'El contenedor no existe.', [], 404);
    }

    return successResponse(res, 'Detalle del contenedor obtenido correctamente.', container, 200);
  } catch (error) {
    return errorResponse(res, error.message || 'Error al obtener detalle del contenedor.', [], 500);
  }
};

const createMovement = async (req, res) => {
  try {
    const { container_id, quantity, movement_type, process_run_id, traceable_item_id, notes, reference_folio } = req.body;
    const user_id = req.user.id;

    const container = await scrapService.createMovement({
      container_id,
      quantity,
      movement_type,
      process_run_id,
      traceable_item_id,
      notes,
      reference_folio,
      performed_by: user_id
    });

    return successResponse(res, 'Movimiento registrado correctamente.', container, 201);
  } catch (error) {
    return errorResponse(res, error.message || 'Error al registrar el movimiento.', [], 400);
  }
};

const transfer = async (req, res) => {
  try {
    const { origin_container_id, destination_container_id, quantity, notes } = req.body;
    const user_id = req.user.id;

    const result = await scrapService.transferBetweenContainers({
      origin_container_id,
      destination_container_id,
      quantity,
      notes,
      performed_by: user_id
    });

    return successResponse(res, 'Transferencia realizada correctamente.', result, 200);
  } catch (error) {
    return errorResponse(res, error.message || 'Error al realizar la transferencia.', [], 400);
  }
};

const recycle = async (req, res) => {
  try {
    const { container_id, quantity, reference_folio, notes } = req.body;
    const user_id = req.user.id;

    const container = await scrapService.recycleFromContainer({
      container_id,
      quantity,
      reference_folio,
      notes,
      performed_by: user_id
    });

    return successResponse(res, 'Salida a reciclaje registrada correctamente.', container, 200);
  } catch (error) {
    return errorResponse(res, error.message || 'Error al registrar la salida a reciclaje.', [], 400);
  }
};

module.exports = {
  listContainers,
  getContainer,
  createContainer,
  createMovement,
  transfer,
  recycle
};
