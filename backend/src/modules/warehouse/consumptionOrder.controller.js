const consumptionOrderService = require('./consumptionOrder.service');
const { generateConsumptionOrderPdf } = require('./printer/consumptionOrderPdf');
const { decryptQrData } = require('../../shared/utils/crypto.utils');
const { getUserAreaId, getUserAreaCode, isAdmin } = require('../../shared/security/accessRules');
const { verifyIndustrialDisposableTestTarget } = require('../../config/dbGuard');
const { createIndustrialOrderNotificationPolicy, capturedNotificationProof } = require('./industrialOrderNotificationPolicy');

const prepareOrderNotificationPolicy = createIndustrialOrderNotificationPolicy({ verifyTarget: verifyIndustrialDisposableTestTarget });

const WAREHOUSE_ADMIN_ROLES = ['ADMIN_ALM', 'ADMIN_ALMACEN'];
const PROCESS_AREA_CODES = new Set([
  'EXTRUSION', 'TELARES', 'LAMINADO', 'GLOBO', 'CORTE', 'CONFECCION',
  'IMPRENTA', 'PEGADO', 'ENSAMBLADO', 'ETIQUETADO', 'DOBLADO', 'PRENSADO',
]);

const canManageAllOrders = (user) => {
  const roleCode = String(user?.role?.code || '').toUpperCase();
  return isAdmin(user) || WAREHOUSE_ADMIN_ROLES.includes(roleCode);
};

const canAccessOrder = (user, order) => {
  if (canManageAllOrders(user)) return true;
  const userAreaId = getUserAreaId(user);
  return Number(order.requested_by) === Number(user.id)
    || (userAreaId != null && Number(order.requesting_area_id) === Number(userAreaId));
};

const denyOrderAccess = (res) => res.status(404).json({ error: 'Orden no encontrada' });

exports.createOrder = async (req, res) => {
  try {
    const { items, notes, requesting_area_id } = req.body;
    const requested_by = req.user.id; // from auth middleware

    const areaCode = getUserAreaCode(req.user);
    const userAreaId = getUserAreaId(req.user);
    const canRequestAnyArea = isAdmin(req.user);
    if (!canRequestAnyArea && (!PROCESS_AREA_CODES.has(areaCode)
      || userAreaId == null
      || Number(requesting_area_id) !== Number(userAreaId))) {
      return res.status(403).json({ error: 'Solo puedes solicitar consumos para tu propia área de producción.' });
    }

    const { order, notificationProof } = await consumptionOrderService.createOrderWithNotifications({
      requested_by,
      requesting_area_id,
      items,
      notes,
      user: req.user,
      body: req.body,
      prepareOrderNotificationPolicy,
      capturedNotificationProof,
    });

    res.status(201).json(notificationProof ? { ...order.toJSON(), test_only_notification: notificationProof } : order);
  } catch (error) {
    console.error('[Create Order Error]', error);
    res.status(error.code === 'TEST_ONLY_ODC_NOTIFICATION_SCOPE_INVALID' ? 403 : 400).json({ error: error.message });
  }
};

exports.getOrders = async (req, res) => {
  try {
    const orders = await consumptionOrderService.getOrdersForUser(req.query, req.user);
    res.json(orders);
  } catch (error) {
    console.error('[Get Orders Error]', error);
    res.status(500).json({ error: error.message });
  }
};

exports.scanItem = async (req, res) => {
  try {
    const { uuid } = req.params;
    const { qr_code } = req.body;
    const resolved_by = req.user.id;

    if (!qr_code) {
      throw new Error('El código QR es requerido.');
    }

    // Accept both signed AGY envelopes and the raw codes printed on existing
    // warehouse lot labels. Raw values are not trusted here: the service must
    // resolve them to an active, non-empty inventory lot before any stock moves.
    const scannedQrValue = String(qr_code).trim();
    const resolvedQrValue = scannedQrValue.startsWith('AGY:')
      ? decryptQrData(scannedQrValue)
      : scannedQrValue;

    const order = await consumptionOrderService.scanFulfillmentItemTransactional(uuid, resolvedQrValue, resolved_by);
    res.json(order);
  } catch (error) {
    console.error('[Scan Item Error]', error);
    res.status(400).json({ error: error.message });
  }
};

exports.getOrderDetails = async (req, res) => {
  try {
    const { uuid } = req.params;
    const order = await consumptionOrderService.getOrderDetails(uuid);
    
    if (!order) {
      return res.status(404).json({ error: 'Orden no encontrada' });
    }

    if (!canAccessOrder(req.user, order)) return denyOrderAccess(res);

    res.json(order);
  } catch (error) {
    console.error('[Get Order Details Error]', error);
    res.status(500).json({ error: error.message });
  }
};

exports.updateOrderStatus = async (req, res) => {
  const { status } = req.body || {};
  if (status !== 'PREPARANDO') {
    return res.status(400).json({
      error: 'Para surtir o cancelar una orden, utiliza el flujo correspondiente.',
    });
  }

  try {
    const { uuid } = req.params;
    const resolved_by = req.user.id;

    const order = await consumptionOrderService.updateOrderStatusTransactional(uuid, status, resolved_by);
    res.json(order);
  } catch (error) {
    console.error('[Update Order Error]', error);
    res.status(400).json({ error: error.message });
  }
};

exports.printOrder = async (req, res) => {
  try {
    const { uuid } = req.params;
    const order = await consumptionOrderService.getOrderDetails(uuid);
    
    if (!order) {
      return res.status(404).json({ error: 'Orden no encontrada' });
    }

    if (!canAccessOrder(req.user, order)) return denyOrderAccess(res);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=ORD-${order.order_number}.pdf`);

    await generateConsumptionOrderPdf(order, res);
  } catch (error) {
    console.error('[Print Order Error]', error);
    res.status(500).json({ error: 'Error al generar PDF' });
  }
};

exports.cancelOrder = async (req, res) => {
  try {
    const { uuid } = req.params;
    const { reason } = req.body;
    const operatorId = req.user.id;

    if (!reason) {
      return res.status(400).json({ error: 'El motivo de cancelación es obligatorio.' });
    }

    const order = await consumptionOrderService.cancelOrder(uuid, reason, operatorId);
    await consumptionOrderService.notifyWarehouseAdminsOnCancel(order, reason);

    res.json(order);
  } catch (error) {
    console.error('[Cancel Order Error]', error);
    res.status(400).json({ error: error.message });
  }
};
