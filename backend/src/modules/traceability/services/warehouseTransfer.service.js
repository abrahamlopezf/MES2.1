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

const warehouseTransfer = async ({ payload, user }) => {
    const sourceQrCodeId = payload.source_qr_code_id
        ? Number(payload.source_qr_code_id)
        : null;

    const sourceQrCodeValue = payload.source_qr_code
        ? String(payload.source_qr_code).trim()
        : null;

    const childQrCodeId = payload.child_qr_code_id
        ? Number(payload.child_qr_code_id)
        : null;

    const childQrCodeValue = payload.child_qr_code
        ? String(payload.child_qr_code).trim()
        : null;

    const toAreaId = Number(payload.to_area_id);
    const quantity = Number(payload.quantity);
    const unit = payload.unit ? String(payload.unit).trim().toUpperCase() : null;

    const referenceFolio = payload.reference_folio
        ? String(payload.reference_folio).trim()
        : null;

    const location = payload.location ? String(payload.location).trim() : null;
    const notes = payload.notes ? String(payload.notes).trim() : null;

    const metadata =
        payload.metadata && typeof payload.metadata === 'object'
            ? payload.metadata
            : {};

    if ((!sourceQrCodeId && !sourceQrCodeValue) || (sourceQrCodeId && sourceQrCodeValue)) {
        const error = new Error(
            'Debes enviar source_qr_code_id o source_qr_code, pero no ambos.'
        );
        error.statusCode = 400;
        throw error;
    }

    if ((!childQrCodeId && !childQrCodeValue) || (childQrCodeId && childQrCodeValue)) {
        const error = new Error(
            'Debes enviar child_qr_code_id o child_qr_code, pero no ambos.'
        );
        error.statusCode = 400;
        throw error;
    }

    if (!Number.isInteger(toAreaId) || toAreaId <= 0) {
        const error = new Error('Debes proporcionar un área destino válida.');
        error.statusCode = 400;
        throw error;
    }

    if (!Number.isFinite(quantity) || quantity <= 0) {
        const error = new Error('La cantidad a transferir debe ser mayor a cero.');
        error.statusCode = 400;
        throw error;
    }

    if (!unit) {
        const error = new Error('Debes proporcionar la unidad de medida.');
        error.statusCode = 400;
        throw error;
    }

    const userId = user?.id || null;
    const qrCodeField = getQrCodeFieldName();

    return db.sequelize.transaction(async (transaction) => {
        const sourceQr = await db.QrCode.findOne({
            where: sourceQrCodeId
                ? { id: sourceQrCodeId }
                : { [qrCodeField]: sourceQrCodeValue },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!sourceQr) {
            const error = new Error('QR origen no encontrado.');
            error.statusCode = 404;
            throw error;
        }

        const childQr = await db.QrCode.findOne({
            where: childQrCodeId
                ? { id: childQrCodeId }
                : { [qrCodeField]: childQrCodeValue },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!childQr) {
            const error = new Error('QR hijo no encontrado.');
            error.statusCode = 404;
            throw error;
        }

        if (sourceQr.id === childQr.id) {
            const error = new Error('El QR origen y el QR hijo no pueden ser el mismo.');
            error.statusCode = 400;
            throw error;
        }

        const sourceTraceableItem = await db.TraceableItem.findOne({
            where: {
                qr_code_id: sourceQr.id,
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!sourceTraceableItem) {
            const error = new Error('El QR origen no tiene una unidad trazable asociada.');
            error.statusCode = 400;
            throw error;
        }

        if (sourceTraceableItem.item_type !== TRACEABLE_ITEM_TYPE.RAW_MATERIAL_LOT) {
            const error = new Error(
                'Por ahora, Almacén solo puede transferir unidades tipo RAW_MATERIAL_LOT.'
            );
            error.statusCode = 400;
            throw error;
        }

        if (sourceTraceableItem.status !== TRACEABLE_ITEM_STATUS.DISPONIBLE) {
            const error = new Error(
                `El material origen no está disponible. Estado actual: ${sourceTraceableItem.status}.`
            );
            error.statusCode = 400;
            throw error;
        }

        if (String(sourceTraceableItem.unit).toUpperCase() !== unit) {
            const error = new Error(
                `La unidad enviada (${unit}) no coincide con la unidad del material origen (${sourceTraceableItem.unit}).`
            );
            error.statusCode = 400;
            throw error;
        }

        const sourceCurrentQuantity = toNumber(sourceTraceableItem.quantity_current);

        if (quantity > sourceCurrentQuantity) {
            const error = new Error(
                `Cantidad insuficiente. Disponible: ${sourceCurrentQuantity} ${sourceTraceableItem.unit}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const toArea = await db.Area.findByPk(toAreaId, {
            attributes: ['id', 'code', 'name', 'is_active'],
            transaction,
        });

        if (!toArea) {
            const error = new Error('Área destino no encontrada.');
            error.statusCode = 404;
            throw error;
        }

        if (toArea.is_active === false) {
            const error = new Error('No puedes transferir material a un área inactiva.');
            error.statusCode = 400;
            throw error;
        }

        if (Number(sourceTraceableItem.current_area_id) === Number(toAreaId)) {
            const error = new Error(
                'El área destino debe ser diferente al área actual del material.'
            );
            error.statusCode = 400;
            throw error;
        }

        const access = getBaseAccessContext({
            user,
            assignment: null,
            traceableItem: sourceTraceableItem,
        });

        if (!access.allowed_by_area) {
            const error = new Error(
                'No puedes transferir material que pertenece a otra área.'
            );
            error.statusCode = 403;
            throw error;
        }

        if (![QR_STATUS.GENERADO, QR_STATUS.DISPONIBLE].includes(childQr.status)) {
            const error = new Error(
                `El QR hijo no está disponible para usarse. Estado actual: ${childQr.status}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const existingChildTraceableItem = await db.TraceableItem.findOne({
            where: {
                qr_code_id: childQr.id,
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (existingChildTraceableItem) {
            const error = new Error(
                'El QR hijo ya está vinculado a una unidad trazable.'
            );
            error.statusCode = 400;
            throw error;
        }

        const childAssignment = await db.QrAreaAssignment.findOne({
            where: {
                qr_code_id: childQr.id,
                status: QR_AREA_ASSIGNMENT_STATUS.ACTIVA,
            },
            order: [['assigned_at', 'DESC']],
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!childAssignment) {
            const error = new Error(
                'El QR hijo debe estar asignado al área origen antes de usarse.'
            );
            error.statusCode = 400;
            throw error;
        }

        if (Number(childAssignment.area_id) !== Number(sourceTraceableItem.current_area_id)) {
            const error = new Error(
                'El QR hijo debe pertenecer al pool de QRs disponibles del área origen.'
            );
            error.statusCode = 400;
            throw error;
        }

        const sourceNewBalance = Number(
            (sourceCurrentQuantity - quantity).toFixed(3)
        );

        const sourceNewStatus =
            sourceNewBalance <= 0
                ? TRACEABLE_ITEM_STATUS.CONSUMIDO
                : TRACEABLE_ITEM_STATUS.DISPONIBLE;

        await sourceTraceableItem.update(
            {
                quantity_current: sourceNewBalance,
                status: sourceNewStatus,
                updated_by: userId,
            },
            { transaction }
        );

        const childTraceableItem = await db.TraceableItem.create(
            {
                qr_code_id: childQr.id,
                item_type: TRACEABLE_ITEM_TYPE.PROCESS_INPUT,
                material_id: sourceTraceableItem.material_id,
                product_name: sourceTraceableItem.product_name,
                origin_area_id: sourceTraceableItem.current_area_id,
                current_area_id: toAreaId,
                quantity_initial: quantity,
                quantity_current: quantity,
                unit,
                status: TRACEABLE_ITEM_STATUS.TRANSFERIDO,
                reference_folio: referenceFolio,
                supplier_lot: sourceTraceableItem.supplier_lot,
                supplier_reference: sourceTraceableItem.supplier_reference,
                location,
                metadata: {
                    ...metadata,
                    transferred_from_traceable_item_id: sourceTraceableItem.id,
                    transferred_from_qr_code_id: sourceQr.id,
                    source_reference_folio: sourceTraceableItem.reference_folio,
                },
                notes,
                created_by: userId,
                updated_by: userId,
            },
            { transaction }
        );

        const sourceMovement = await db.TraceabilityMovement.create(
            {
                traceable_item_id: sourceTraceableItem.id,
                qr_code_id: sourceQr.id,
                movement_type: TRACEABILITY_MOVEMENT_TYPE.TRANSFERENCIA_AREA,
                from_area_id: sourceTraceableItem.current_area_id,
                to_area_id: toAreaId,
                quantity,
                unit,
                balance_after: sourceNewBalance,
                reference_folio: referenceFolio,
                notes: notes || 'Salida parcial de material desde Almacén.',
                metadata: {
                    ...metadata,
                    movement_side: 'SOURCE',
                    child_traceable_item_id: childTraceableItem.id,
                    child_qr_code_id: childQr.id,
                },
                performed_by: userId,
            },
            { transaction }
        );

        const childMovement = await db.TraceabilityMovement.create(
            {
                traceable_item_id: childTraceableItem.id,
                qr_code_id: childQr.id,
                movement_type: TRACEABILITY_MOVEMENT_TYPE.TRANSFERENCIA_AREA,
                from_area_id: sourceTraceableItem.current_area_id,
                to_area_id: toAreaId,
                quantity,
                unit,
                balance_after: quantity,
                reference_folio: referenceFolio,
                notes: notes || 'Entrada transferida hacia proceso.',
                metadata: {
                    ...metadata,
                    movement_side: 'CHILD',
                    parent_traceable_item_id: sourceTraceableItem.id,
                    parent_qr_code_id: sourceQr.id,
                },
                performed_by: userId,
            },
            { transaction }
        );

        const traceabilityLink = await db.TraceabilityLink.create(
            {
                parent_traceable_item_id: sourceTraceableItem.id,
                child_traceable_item_id: childTraceableItem.id,
                parent_qr_code_id: sourceQr.id,
                child_qr_code_id: childQr.id,
                link_type: TRACEABILITY_LINK_TYPE.TRANSFERENCIA_PARCIAL,
                quantity_used: quantity,
                quantity_generated: quantity,
                scrap_quantity: 0,
                unit,
                process_area_id: toAreaId,
                notes: notes || 'Transferencia parcial desde Almacén hacia proceso.',
                metadata: {
                    ...metadata,
                    reference_folio: referenceFolio,
                },
                created_by: userId,
            },
            { transaction }
        );

        await childAssignment.update(
            {
                status: QR_AREA_ASSIGNMENT_STATUS.CERRADA,
                released_at: new Date(),
                updated_by: userId,
            },
            { transaction }
        );

        await db.QrCode.update(
            {
                status:
                    sourceNewBalance <= 0
                        ? QR_STATUS.FINALIZADO
                        : QR_STATUS.EN_USO,
            },
            {
                where: {
                    id: sourceQr.id,
                },
                transaction,
            }
        );

        await db.QrCode.update(
            {
                status: QR_STATUS.TRANSFERIDO,
            },
            {
                where: {
                    id: childQr.id,
                },
                transaction,
            }
        );

        const updatedSourceItem = await db.TraceableItem.findByPk(
            sourceTraceableItem.id,
            {
                include: [
                    {
                        model: db.Material,
                        as: 'material',
                        attributes: [
                            'id',
                            'code',
                            'name',
                            'material_type',
                            'default_unit',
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
                transaction,
            }
        );

        const createdChildItem = await db.TraceableItem.findByPk(
            childTraceableItem.id,
            {
                include: [
                    {
                        model: db.Material,
                        as: 'material',
                        attributes: [
                            'id',
                            'code',
                            'name',
                            'material_type',
                            'default_unit',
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
                transaction,
            }
        );

        return {
            source: {
                qr: {
                    ...buildQrDto(sourceQr),
                    status:
                        sourceNewBalance <= 0
                            ? QR_STATUS.FINALIZADO
                            : QR_STATUS.EN_USO,
                },
                traceable_item: buildTraceableItemDto(updatedSourceItem),
                movement: {
                    id: sourceMovement.id,
                    movement_type: sourceMovement.movement_type,
                    quantity: sourceMovement.quantity,
                    unit: sourceMovement.unit,
                    balance_after: sourceMovement.balance_after,
                    reference_folio: sourceMovement.reference_folio,
                    performed_at: sourceMovement.performed_at,
                },
            },
            child: {
                qr: {
                    ...buildQrDto(childQr),
                    status: QR_STATUS.TRANSFERIDO,
                },
                traceable_item: buildTraceableItemDto(createdChildItem),
                movement: {
                    id: childMovement.id,
                    movement_type: childMovement.movement_type,
                    quantity: childMovement.quantity,
                    unit: childMovement.unit,
                    balance_after: childMovement.balance_after,
                    reference_folio: childMovement.reference_folio,
                    performed_at: childMovement.performed_at,
                },
            },
            link: {
                id: traceabilityLink.id,
                link_type: traceabilityLink.link_type,
                parent_traceable_item_id: traceabilityLink.parent_traceable_item_id,
                child_traceable_item_id: traceabilityLink.child_traceable_item_id,
                quantity_used: traceabilityLink.quantity_used,
                quantity_generated: traceabilityLink.quantity_generated,
                unit: traceabilityLink.unit,
            },
            next_recommended_action: {
                key: TRACEABILITY_ALLOWED_ACTION.RECEIVE_IN_AREA,
                label: 'Recibir en área destino',
                description:
                    'El área destino debe confirmar la recepción física del material.',
                priority: 'primary',
            },
        };
    });
};


module.exports = { warehouseTransfer };
