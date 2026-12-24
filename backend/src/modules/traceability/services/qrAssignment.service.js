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

const assignQrCodesToArea = async ({ payload, user }) => {
    const qrCodeIds = Array.isArray(payload.qr_code_ids)
        ? payload.qr_code_ids
            .map((id) => Number(id))
            .filter((id) => Number.isInteger(id) && id > 0)
        : [];

    const qrCodes = Array.isArray(payload.qr_codes)
        ? payload.qr_codes
            .map((code) => String(code || '').trim())
            .filter(Boolean)
        : [];

    const areaId = Number(payload.area_id);
    const assignedToUserId = payload.assigned_to_user_id
        ? Number(payload.assigned_to_user_id)
        : null;

    const notes = payload.notes ? String(payload.notes).trim() : null;

    if ((!qrCodeIds.length && !qrCodes.length) || (qrCodeIds.length && qrCodes.length)) {
        const error = new Error(
            'Debes enviar qr_code_ids o qr_codes, pero no ambos.'
        );
        error.statusCode = 400;
        throw error;
    }

    if (!Number.isInteger(areaId) || areaId <= 0) {
        const error = new Error('Debes proporcionar un área válida.');
        error.statusCode = 400;
        throw error;
    }

    const userId = user?.id || null;
    const qrCodeField = getQrCodeFieldName();

    return db.sequelize.transaction(async (transaction) => {
        const area = await db.Area.findByPk(areaId, {
            transaction,
        });

        if (!area) {
            const error = new Error('Área no encontrada.');
            error.statusCode = 404;
            throw error;
        }

        if (area.is_active === false) {
            const error = new Error('No puedes asignar QR a un área inactiva.');
            error.statusCode = 400;
            throw error;
        }

        let assignedUser = null;

        if (assignedToUserId) {
            assignedUser = await db.User.findByPk(assignedToUserId, {
                transaction,
                attributes: ['id', 'username', 'email', 'area_id'],
            });

            if (!assignedUser) {
                const error = new Error('Usuario asignado no encontrado.');
                error.statusCode = 404;
                throw error;
            }
        }

        const where = qrCodeIds.length
            ? { id: { [Op.in]: [...new Set(qrCodeIds)] } }
            : { [qrCodeField]: { [Op.in]: [...new Set(qrCodes)] } };

        const qrRecords = await db.QrCode.findAll({
            where,
            transaction,
        });

        const expectedCount = qrCodeIds.length
            ? [...new Set(qrCodeIds)].length
            : [...new Set(qrCodes)].length;

        if (qrRecords.length !== expectedCount) {
            const foundIds = new Set(qrRecords.map((qr) => Number(qr.id)));
            const foundCodes = new Set(qrRecords.map((qr) => getQrDisplayValue(qr)));

            const missing = qrCodeIds.length
                ? [...new Set(qrCodeIds)].filter((id) => !foundIds.has(Number(id)))
                : [...new Set(qrCodes)].filter((code) => !foundCodes.has(code));

            const error = new Error(
                `Algunos QR no fueron encontrados: ${missing.join(', ')}`
            );
            error.statusCode = 404;
            throw error;
        }

        const blockedQrs = qrRecords.filter((qr) =>
            [QR_STATUS.CANCELADO, QR_STATUS.DANADO, QR_STATUS.FINALIZADO].includes(
                qr.status
            )
        );

        if (blockedQrs.length > 0) {
            const error = new Error(
                `No se pueden asignar QR cancelados, dañados o finalizados: ${blockedQrs
                    .map((qr) => getQrDisplayValue(qr))
                    .join(', ')}`
            );
            error.statusCode = 400;
            throw error;
        }

        const qrIds = qrRecords.map((qr) => qr.id);

        const traceableItems = await db.TraceableItem.findAll({
            where: {
                qr_code_id: {
                    [Op.in]: qrIds,
                },
            },
            transaction,
        });

        if (traceableItems.length > 0) {
            const usedQrIds = traceableItems.map((item) => item.qr_code_id);

            const usedQrs = qrRecords
                .filter((qr) => usedQrIds.includes(qr.id))
                .map((qr) => getQrDisplayValue(qr));

            const error = new Error(
                `Estos QR ya están vinculados a una unidad trazable y no deben reasignarse por este flujo: ${usedQrs.join(
                    ', '
                )}`
            );
            error.statusCode = 400;
            throw error;
        }

        await db.QrAreaAssignment.update(
            {
                status: QR_AREA_ASSIGNMENT_STATUS.CERRADA,
                released_at: new Date(),
                updated_by: userId,
            },
            {
                where: {
                    qr_code_id: {
                        [Op.in]: qrIds,
                    },
                    status: QR_AREA_ASSIGNMENT_STATUS.ACTIVA,
                },
                transaction,
            }
        );

        const assignmentsPayload = qrIds.map((qrCodeId) => ({
            qr_code_id: qrCodeId,
            area_id: areaId,
            assigned_to_user_id: assignedToUserId,
            status: QR_AREA_ASSIGNMENT_STATUS.ACTIVA,
            assigned_at: new Date(),
            notes,
            created_by: userId,
            updated_by: userId,
        }));

        const assignments = await db.QrAreaAssignment.bulkCreate(assignmentsPayload, {
            transaction,
            returning: true,
        });

        const generatedQrIds = qrRecords
            .filter((qr) => qr.status === QR_STATUS.GENERADO)
            .map((qr) => qr.id);

        if (generatedQrIds.length > 0) {
            await db.QrCode.update(
                {
                    status: QR_STATUS.DISPONIBLE,
                },
                {
                    where: {
                        id: {
                            [Op.in]: generatedQrIds,
                        },
                    },
                    transaction,
                }
            );
        }

        return {
            assigned_count: assignments.length,
            area: buildAreaDto(area),
            assigned_user: assignedUser
                ? {
                    id: assignedUser.id,
                    username: assignedUser.username,
                    email: assignedUser.email,
                    area_id: assignedUser.area_id,
                }
                : null,
            qr_codes: qrRecords.map((qr) => buildQrDto(qr)),
            assignments: assignments.map((assignment) => ({
                id: assignment.id,
                qr_code_id: assignment.qr_code_id,
                area_id: assignment.area_id,
                assigned_to_user_id: assignment.assigned_to_user_id,
                status: assignment.status,
                assigned_at: assignment.assigned_at,
                notes: assignment.notes,
            })),
        };
    });
};

const registerRawMaterialEntry = async ({ payload, user }) => {
    const qrCodeId = payload.qr_code_id ? Number(payload.qr_code_id) : null;
    const qrCodeValue = payload.qr_code
        ? String(payload.qr_code).trim()
        : null;

    const materialId = Number(payload.material_id);
    const quantity = Number(payload.quantity);
    const unit = payload.unit ? String(payload.unit).trim().toUpperCase() : null;

    const supplierLot = payload.supplier_lot
        ? String(payload.supplier_lot).trim()
        : null;

    const supplierReference = payload.supplier_reference
        ? String(payload.supplier_reference).trim()
        : null;

    const referenceFolio = payload.reference_folio
        ? String(payload.reference_folio).trim()
        : null;

    const location = payload.location
        ? String(payload.location).trim()
        : null;

    const notes = payload.notes
        ? String(payload.notes).trim()
        : null;

    const metadata =
        payload.metadata && typeof payload.metadata === 'object'
            ? payload.metadata
            : {};

    if ((!qrCodeId && !qrCodeValue) || (qrCodeId && qrCodeValue)) {
        const error = new Error(
            'Debes enviar qr_code_id o qr_code, pero no ambos.'
        );
        error.statusCode = 400;
        throw error;
    }

    if (!Number.isInteger(materialId) || materialId <= 0) {
        const error = new Error('Debes proporcionar un material válido.');
        error.statusCode = 400;
        throw error;
    }

    if (!Number.isFinite(quantity) || quantity <= 0) {
        const error = new Error('La cantidad recibida debe ser mayor a cero.');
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
        const qr = await db.QrCode.findOne({
            where: qrCodeId
                ? { id: qrCodeId }
                : { [qrCodeField]: qrCodeValue },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!qr) {
            const error = new Error('QR no encontrado.');
            error.statusCode = 404;
            throw error;
        }

        if (![QR_STATUS.DISPONIBLE, QR_STATUS.GENERADO].includes(qr.status)) {
            const error = new Error(
                `Este QR no puede registrar una entrada porque está en estado ${qr.status}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const activeAssignment = await db.QrAreaAssignment.findOne({
            where: {
                qr_code_id: qr.id,
                status: QR_AREA_ASSIGNMENT_STATUS.ACTIVA,
            },
            order: [['assigned_at', 'DESC']],
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!activeAssignment) {
            const error = new Error(
                'Este QR debe estar asignado a un área antes de registrar materia prima.'
            );
            error.statusCode = 400;
            throw error;
        }

        const assignedArea = await db.Area.findByPk(activeAssignment.area_id, {
            attributes: ['id', 'code', 'name', 'is_active'],
            transaction,
        });

        if (!assignedArea) {
            const error = new Error('El área asignada al QR no existe.');
            error.statusCode = 404;
            throw error;
        }

        if (assignedArea.is_active === false) {
            const error = new Error('El área asignada a este QR está inactiva.');
            error.statusCode = 400;
            throw error;
        }

        activeAssignment.area = assignedArea;

        const access = getBaseAccessContext({
            user,
            assignment: activeAssignment,
            traceableItem: null,
        });

        if (!access.allowed_by_area) {
            const error = new Error(
                'No puedes registrar entrada con un QR asignado a otra área.'
            );
            error.statusCode = 403;
            throw error;
        }

        const existingTraceableItem = await db.TraceableItem.findOne({
            where: {
                qr_code_id: qr.id,
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (existingTraceableItem) {
            const error = new Error(
                'Este QR ya está vinculado a una unidad trazable.'
            );
            error.statusCode = 400;
            throw error;
        }

        const material = await db.Material.findByPk(materialId, {
            transaction,
        });

        if (!material) {
            const error = new Error('Material no encontrado.');
            error.statusCode = 404;
            throw error;
        }

        if (material.is_active === false) {
            const error = new Error(
                'No puedes registrar entrada de un material inactivo.'
            );
            error.statusCode = 400;
            throw error;
        }

        const traceableItem = await db.TraceableItem.create(
            {
                qr_code_id: qr.id,
                item_type: TRACEABLE_ITEM_TYPE.RAW_MATERIAL_LOT,
                material_id: material.id,
                product_name: null,
                origin_area_id: activeAssignment.area_id,
                current_area_id: activeAssignment.area_id,
                quantity_initial: quantity,
                quantity_current: quantity,
                unit,
                status: TRACEABLE_ITEM_STATUS.DISPONIBLE,
                reference_folio: referenceFolio,
                supplier_lot: supplierLot,
                supplier_reference: supplierReference,
                location,
                metadata: {
                    ...metadata,
                    registered_from: 'RAW_MATERIAL_ENTRY',
                    material_default_unit: material.default_unit,
                },
                notes,
                created_by: userId,
                updated_by: userId,
            },
            { transaction }
        );

        const movement = await db.TraceabilityMovement.create(
            {
                traceable_item_id: traceableItem.id,
                qr_code_id: qr.id,
                movement_type: TRACEABILITY_MOVEMENT_TYPE.RECEPCION_MP,
                from_area_id: null,
                to_area_id: activeAssignment.area_id,
                quantity,
                unit,
                balance_after: quantity,
                reference_folio: referenceFolio,
                notes: notes || 'Recepción inicial de materia prima.',
                metadata: {
                    supplier_lot: supplierLot,
                    supplier_reference: supplierReference,
                    location,
                },
                performed_by: userId,
            },
            { transaction }
        );

        await activeAssignment.update(
            {
                status: QR_AREA_ASSIGNMENT_STATUS.CERRADA,
                released_at: new Date(),
                updated_by: userId,
            },
            { transaction }
        );

        await db.QrCode.update(
            {
                status: QR_STATUS.EN_USO,
            },
            {
                where: {
                    id: qr.id,
                },
                transaction,
            }
        );

        const createdItem = await db.TraceableItem.findByPk(traceableItem.id, {
            include: [
                {
                    model: db.QrCode,
                    as: 'qr_code',
                    required: false,
                },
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
        });

        return {
            qr: {
                ...buildQrDto(qr),
                status: QR_STATUS.EN_USO,
            },
            traceable_item: buildTraceableItemDto(createdItem),
            movement: {
                id: movement.id,
                movement_type: movement.movement_type,
                quantity: movement.quantity,
                unit: movement.unit,
                balance_after: movement.balance_after,
                reference_folio: movement.reference_folio,
                notes: movement.notes,
                performed_at: movement.performed_at,
            },
            next_recommended_action: {
                key: TRACEABILITY_ALLOWED_ACTION.TRANSFER_TO_AREA,
                label: 'Enviar a proceso',
                description:
                    'La materia prima ya está disponible para transferirse a un proceso.',
                priority: 'primary',
            },
        };
    });
};


module.exports = { assignQrCodesToArea, registerRawMaterialEntry };
