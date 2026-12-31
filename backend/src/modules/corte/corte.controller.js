'use strict';
const service = require('./corte.service');
const catalogService = require('./services/corteCatalog.service');
const bundleService = require('./services/corteBundle.service');
const areaProcessScrapService = require('../wip/areaProcessScrap.service');

class CorteController {
  async eligible(req, res, next) { try { res.json({ success: true, data: await service.getEligibleRolls() }); } catch (error) { next(error); } }
  async laminatedWip(req, res, next) { try { res.json({ success: true, data: await service.getLaminatedWip() }); } catch (error) { next(error); } }
  async demandOptions(req, res, next) { try { res.json({ success: true, data: await service.getDemandOptions() }); } catch (error) { next(error); } }
  async list(req, res, next) { try { res.json({ success: true, data: await service.listOrders({ includeClosed: req.query.include_closed === 'true' }) }); } catch (error) { next(error); } }
  async create(req, res, next) { try { res.status(201).json({ success: true, data: await service.createOrder({ specificationId: req.body.specification_id, requestedRollCount: req.body.requested_roll_count, requestedBy: req.user.id, notes: req.body.notes }) }); } catch (error) { next(error); } }
  async cancel(req, res, next) { try { res.json({ success: true, data: await service.cancelOrder(Number(req.params.id), req.user.id) }); } catch (error) { next(error); } }
  async pick(req, res, next) { try { res.json({ success: true, data: await service.pickRoll({ orderId: Number(req.params.id), qrCode: req.body.qr_code, pickedBy: req.user.id }) }); } catch (error) { next(error); } }
  async processOptions(req, res, next) { try { res.json({ success: true, data: await service.getProcessDemandOptions(req.query.destination_area_code) }); } catch (error) { next(error); } }
  async processOrders(req, res, next) {
    try {
      const area = processAreaForUser(req.user);
      const destination = area || req.query.destination_area_code;
      res.json({ success: true, data: await service.listProcessOrders({ destinationAreaCode: destination, includeClosed: req.query.include_closed === 'true' }) });
    } catch (error) { next(error); }
  }
  async createProcessOrder(req, res, next) {
    try {
      const roleCode = String(req.user?.role?.code || req.user?.role || '').toUpperCase();
      if (req.body.is_urgent === true && !['SUPERADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL', 'ADMIN', 'ADMIN_CORTE', 'SUPERVISOR_CORTE'].includes(roleCode)) {
        return res.status(403).json({ success: false, message: 'Solo Admin o Supervisor de Corte puede marcar una orden como urgente.' });
      }
      res.status(201).json({ success: true, data: await service.createProcessOrder({
        destinationAreaCode: req.body.destination_area_code,
        specificationId: req.body.specification_id,
        requestedRollCount: req.body.requested_roll_count,
        requestedBy: req.user.id,
        notes: req.body.notes,
        isUrgent: req.body.is_urgent === true,
        urgentReason: req.body.urgent_reason,
      }) });
    } catch (error) { next(error); }
  }
  async processPickupScan(req, res, next) {
    try {
      const destinationAreaCode = processAreaForUser(req.user) || req.body.destination_area_code;
      res.json({ success: true, data: await service.pickupProcessRoll({ qrCode: req.body.qr_code, pickedBy: req.user.id, destinationAreaCode }) });
    } catch (error) { next(error); }
  }
  async dispatchLaminatedOutput(req, res, next) {
    try { res.json({ success: true, data: await service.dispatchLaminatedOutput({ qrCode: req.body.qr_code, dispatchedBy: req.user.id }) }); } catch (error) { next(error); }
  }
  async receiveLaminatedOutput(req, res, next) {
    try { res.json({ success: true, data: await service.receiveLaminatedOutput({ qrCode: req.body.qr_code, receivedBy: req.user.id }) }); } catch (error) { next(error); }
  }
  async laminatedOutputTransfers(req, res, next) {
    try { res.json({ success: true, data: await service.listProcessOrders({ destinationAreaCode: 'LAMINADO' }) }); } catch (error) { next(error); }
  }
  async corteWip(req, res, next) {
    try { res.json({ success: true, data: await service.getCorteWip() }); } catch (error) { next(error); }
  }
  async directPickupScan(req, res, next) {
    try { res.json({ success: true, data: await service.directPickupFromTelares({ qrCode: req.body.qr_code, pickedBy: req.user.id }) }); } catch (error) { next(error); }
  }
  async listCutParts(req, res, next) {
    try { res.json({ success: true, data: await catalogService.listCutParts({ includeInactive: req.query.include_inactive === 'true' }) }); } catch (error) { next(error); }
  }
  async createCutPart(req, res, next) {
    try { res.status(201).json({ success: true, data: await catalogService.saveCutPart(req.body, req.user.id) }); } catch (error) { next(error); }
  }
  async updateCutPart(req, res, next) {
    try { res.json({ success: true, data: await catalogService.saveCutPart(req.body, req.user.id, req.params.id) }); } catch (error) { next(error); }
  }
  async toggleCutPart(req, res, next) {
    try { res.json({ success: true, data: await catalogService.toggleCutPart(req.params.id, req.user.id) }); } catch (error) { next(error); }
  }
  async listBigBagModels(req, res, next) {
    try { res.json({ success: true, data: await catalogService.listBigBagModels({ includeInactive: req.query.include_inactive === 'true' }) }); } catch (error) { next(error); }
  }
  async createBigBagModel(req, res, next) {
    try { res.status(201).json({ success: true, data: await catalogService.saveBigBagModel(req.body, req.user.id) }); } catch (error) { next(error); }
  }
  async updateBigBagModel(req, res, next) {
    try { res.json({ success: true, data: await catalogService.saveBigBagModel(req.body, req.user.id, req.params.id) }); } catch (error) { next(error); }
  }
  async toggleBigBagModel(req, res, next) {
    try { res.json({ success: true, data: await catalogService.toggleBigBagModel(req.params.id, req.user.id) }); } catch (error) { next(error); }
  }
  async warehouseWip(req, res, next) {
    try { res.json({ success: true, data: await service.getWarehouseWip() }); } catch (error) { next(error); }
  }
  async createCorteOdc(req, res, next) {
    try {
      res.status(201).json({
        success: true,
        data: await service.createCorteOdc({
          items: req.body.items,
          userId: req.user.id,
          notes: req.body.notes,
          cutPartCode: req.body.cut_part_code || null,
        }),
      });
    } catch (error) { next(error); }
  }
  async listBundles(req, res, next) {
    try { res.json({ success: true, data: await bundleService.listBundles({ limit: req.query.limit, status: req.query.status }) }); } catch (error) { next(error); }
  }
  async createBundle(req, res, next) {
    try {
      res.status(201).json({
        success: true,
        data: await bundleService.createBundle({
          sourceRollId: req.body.source_roll_id,
          cutPartSpecId: req.body.cut_part_spec_id,
          bigbagModelId: req.body.bigbag_model_id || null,
          virginQrCode: req.body.virgin_qr_code,
          piecesCount: req.body.pieces_count,
          metersConsumed: req.body.meters_consumed,
          weightKg: req.body.weight_kg,
          scrapWeightKg: req.body.scrap_weight_kg,
          keepRollRemnant: req.body.keep_roll_remnant !== false,
          shiftNumber: req.body.shift_number,
          notes: req.body.notes,
          operatorId: req.user.id,
        }),
      });
    } catch (error) { next(error); }
  }
  async scrapSummary(req, res, next) {
    try {
      const data = await bundleService.getScrapSummary();
      res.json({ success: true, data });
    } catch (error) { next(error); }
  }
  async weighScrapLog(req, res, next) {
    try {
      const data = await areaProcessScrapService.weighScrapLog({
        id: Number(req.params.id),
        areaCode: 'CORTE',
        scrap_weight_kg: req.body.scrap_weight_kg,
        reason: req.body.reason,
        notes: req.body.notes,
        userId: req.user.id,
      });
      res.json({ success: true, data, message: 'Peso de merma/scrap de Corte actualizado.' });
    } catch (error) { next(error); }
  }
}

function processAreaForUser(user) {
  const areaCode = String(user?.area?.code || user?.role?.area?.code || '').toUpperCase();
  const roleCode = String(user?.role?.code || user?.role || '').toUpperCase();
  if (areaCode === 'LAMINADO' || roleCode.includes('LAMINADO')) return 'LAMINADO';
  if (areaCode === 'GLOBO' || roleCode.includes('GLOBO') || roleCode.includes('LINER')) return 'GLOBO';
  return null;
}
module.exports = new CorteController();
