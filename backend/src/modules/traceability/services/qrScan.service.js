'use strict';

const { Op } = require('sequelize');

const db = require('../../../database/models');
const auditService = require('../../../modules/audit/audit.service');
const { decryptQrData } = require('../../../shared/utils/crypto.utils');

const {
    QR_AREA_ASSIGNMENT_STATUS,
    TRACEABLE_ITEM_STATUS,
    TRACEABLE_ITEM_TYPE,
    TRACEABILITY_ALLOWED_ACTION,
    TRACEABILITY_MOVEMENT_TYPE,
    TRACEABILITY_LINK_TYPE,
} = require('../traceability.constants');

const {
  QR_STATUS,
  getQrCodeFieldName,
  getQrDisplayValue,
  toNumber,
  getUserRoleName,
  getUserAreaId,
  isPrivilegedUser,
  mapAction,
  getBaseAccessContext,
  getAllowedActions,
  buildQrDto,
  buildAreaDto,
  buildMaterialDto,
  buildTraceableItemDto,
  calculateIntermediateStockStatus,
} = require('./traceability.helpers');

const scanQrCode = async ({ scannedCode, user }) => {
    let cleanCode = String(scannedCode || '').trim();

    if (!cleanCode) {
        const error = new Error('Debes proporcionar un código QR.');
        error.statusCode = 400;
        throw error;
    }

    try {
        if (cleanCode.startsWith('AGY:')) {
            cleanCode = decryptQrData(cleanCode);
        }
    } catch (e) {
        const error = new Error('Código QR inválido o dañado.');
        error.statusCode = 400;
        throw error;
    }

    const qrCodeField = getQrCodeFieldName();

    const qr = await db.QrCode.findOne({
        where: {
            [qrCodeField]: cleanCode,
        },
    });

    if (!qr) {
        const error = new Error('QR no encontrado.');
        error.statusCode = 404;
        throw error;
    }

    const assignment = await db.QrAreaAssignment.findOne({
        where: {
            qr_code_id: qr.id,
            status: QR_AREA_ASSIGNMENT_STATUS.ACTIVA,
        },
        include: [
            {
                model: db.Area,
                as: 'area',
                attributes: ['id', 'code', 'name', 'is_active'],
                required: false,
            },
            {
                model: db.User,
                as: 'assigned_user',
                attributes: ['id', 'username', 'email'],
                required: false,
            },
        ],
        order: [['assigned_at', 'DESC']],
    });

    const traceableItem = await db.TraceableItem.findOne({
        where: {
            qr_code_id: qr.id,
        },
        include: [
            {
                model: db.Material,
                as: 'material',
                attributes: [
                    'id',
                    'internal_code',
                    'name',
                    'is_active',
                ],
                required: false,
            },
            {
                model: db.Area,
                as: 'origin_area',
                attributes: ['id', 'code', 'name', 'is_active'],
                required: false,
            },
            {
                model: db.Area,
                as: 'current_area',
                attributes: ['id', 'code', 'name', 'is_active'],
                required: false,
            },
        ],
    });

    const movements = traceableItem
        ? await db.TraceabilityMovement.findAll({
            where: {
                traceable_item_id: traceableItem.id,
            },
            include: [
                {
                    model: db.Area,
                    as: 'from_area',
                    attributes: ['id', 'code', 'name'],
                    required: false,
                },
                {
                    model: db.Area,
                    as: 'to_area',
                    attributes: ['id', 'code', 'name'],
                    required: false,
                },
                {
                    model: db.User,
                    as: 'performer',
                    attributes: ['id', 'username', 'email'],
                    required: false,
                },
            ],
            order: [['performed_at', 'DESC']],
            limit: 10,
        })
        : [];

    const genealogyLinkInclude = (direction) => [
        {
            model: db.TraceableItem,
            as: direction === 'parents' ? 'parent_traceable_item' : 'child_traceable_item',
            attributes: ['id', 'item_type', 'status', 'quantity_current', 'unit', 'product_name', 'reference_folio'],
            required: false,
        },
        {
            model: db.QrCode,
            as: direction === 'parents' ? 'parent_qr_code' : 'child_qr_code',
            attributes: ['id', 'qr_code', 'status'],
            required: false,
        },
    ];
    const genealogyType = (type) => ({
        RAW_MATERIAL_LOT: 'Materia Prima',
        PREPARED_MIX: 'Mezcla Preparada',
        INTERMEDIATE_PRODUCT: 'Producto Intermedio',
        FINISHED_PRODUCT: 'Producto Terminado',
        SCRAP: 'Merma/Scrap',
    }[type] || type || 'Producto');
    const buildGenealogyNode = async (link, direction, depth = 0, ancestry = new Set()) => {
        const isParent = direction === 'parents';
        const item = link[isParent ? 'parent_traceable_item' : 'child_traceable_item'];
        const code = link[isParent ? 'parent_qr_code' : 'child_qr_code'];
        const itemId = Number(item?.id || (isParent ? link.parent_traceable_item_id : link.child_traceable_item_id));
        const path = new Set(ancestry);
        if (itemId) path.add(itemId);
        const nestedLinks = depth >= 8 || !itemId ? [] : await db.TraceabilityLink.findAll({
            where: isParent
                ? { child_traceable_item_id: itemId }
                : { parent_traceable_item_id: itemId },
            include: genealogyLinkInclude(isParent ? 'parents' : 'children'),
            order: [['created_at', 'ASC']],
            limit: 100,
        });
        const nestedNodes = [];
        for (const nestedLink of nestedLinks) {
            const nestedItem = nestedLink[isParent ? 'parent_traceable_item' : 'child_traceable_item'];
            const nestedId = Number(nestedItem?.id || (isParent ? nestedLink.parent_traceable_item_id : nestedLink.child_traceable_item_id));
            if (!path.has(nestedId)) nestedNodes.push(await buildGenealogyNode(nestedLink, direction, depth + 1, path));
        }
        return {
            id: String(link.id),
            qrId: code?.qr_code || `QR #${isParent ? link.parent_qr_code_id : link.child_qr_code_id}`,
            type: genealogyType(item?.item_type),
            status: item?.status || code?.status || 'DESCONOCIDO',
            quantity: `${Number(link.quantity_used || 0).toFixed(3)} ${link.unit || item?.unit || 'KG'}`,
            children: nestedNodes,
            link_type: link.link_type,
            quantity_generated: link.quantity_generated,
            scrap_quantity: link.scrap_quantity,
        };
    };

    const parentLinks = traceableItem
        ? await db.TraceabilityLink.findAll({
            where: {
                child_traceable_item_id: traceableItem.id,
            },
            include: genealogyLinkInclude('parents'),
            order: [['created_at', 'DESC']],
            limit: 10,
        })
        : [];

    const childLinks = traceableItem
        ? await db.TraceabilityLink.findAll({
            where: {
                parent_traceable_item_id: traceableItem.id,
            },
            include: genealogyLinkInclude('children'),
            order: [['created_at', 'DESC']],
            limit: 10,
        })
        : [];

    const traceabilityEvents = await db.TraceabilityEvent.findAll({
        where: { qr_code_id: qr.id },
        include: [
            {
                model: db.User,
                as: 'performedByUser',
                attributes: ['id', 'username', 'email', 'first_name', 'last_name'],
                required: false,
            }
        ],
        order: [['created_at', 'ASC']],
    });

    const actionContext = getAllowedActions({
        qr,
        assignment,
        traceableItem,
        user,
    });

    const primaryAction =
        actionContext.actions.find((action) => action.priority === 'primary') ||
        actionContext.actions[0] ||
        null;

    return {
        scanned_code: cleanCode,
        qr: buildQrDto(qr),
        assignment: assignment
            ? {
                id: assignment.id,
                status: assignment.status,
                area: buildAreaDto(assignment.area),
                assigned_user: assignment.assigned_user
                    ? {
                        id: assignment.assigned_user.id,
                        username: assignment.assigned_user.username,
                        email: assignment.assigned_user.email,
                    }
                    : null,
                assigned_at: assignment.assigned_at,
                released_at: assignment.released_at,
                notes: assignment.notes,
            }
            : null,
        traceable_item: buildTraceableItemDto(traceableItem),
        movements: movements.map((movement) => ({
            id: movement.id,
            movement_type: movement.movement_type,
            quantity: movement.quantity,
            unit: movement.unit,
            balance_after: movement.balance_after,
            from_area: buildAreaDto(movement.from_area),
            to_area: buildAreaDto(movement.to_area),
            reference_folio: movement.reference_folio,
            notes: movement.notes,
            performed_by: movement.performer
                ? {
                    id: movement.performer.id,
                    username: movement.performer.username,
                    email: movement.performer.email,
                }
                : null,
            performed_at: movement.performed_at,
        })),
        traceability_links: {
            parents: await Promise.all(parentLinks.map((link) => buildGenealogyNode(link, 'parents'))),
            children: await Promise.all(childLinks.map((link) => buildGenealogyNode(link, 'children'))),
        },
        traceability_events: traceabilityEvents.map(evt => ({
            id: evt.id,
            event_type: evt.event_type,
            entity_type: evt.entity_type,
            entity_id: evt.entity_id,
            notes: evt.notes,
            metadata: evt.metadata,
            created_at: evt.created_at || evt.createdAt,
            performed_by: evt.performedByUser ? {
                id: evt.performedByUser.id,
                name: (evt.performedByUser.first_name && evt.performedByUser.last_name) ? `${evt.performedByUser.first_name} ${evt.performedByUser.last_name}` : evt.performedByUser.username,
                username: evt.performedByUser.username,
            } : null
        })),
        mobile_context: {
            access: actionContext.access,
            primary_action: primaryAction,
            allowed_actions: actionContext.actions,
            warning: actionContext.warning,
        },
    };
};


module.exports = { scanQrCode };
