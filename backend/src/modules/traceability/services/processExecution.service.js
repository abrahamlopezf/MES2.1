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

const receiveInArea = async ({ payload, user, req }) => {
    const qrCodeId = payload.qr_code_id ? Number(payload.qr_code_id) : null;

    const qrCodeValue = payload.qr_code
        ? String(payload.qr_code).trim()
        : null;

    const notes = payload.notes ? String(payload.notes).trim() : null;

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

    const userId = user?.id || null;
    const qrCodeField = getQrCodeFieldName();

    return db.sequelize.transaction(async (transaction) => {
        const qr = await db.QrCode.findOne({
            where: qrCodeId ? { id: qrCodeId } : { [qrCodeField]: qrCodeValue },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!qr) {
            const error = new Error('QR no encontrado.');
            error.statusCode = 404;
            throw error;
        }

        if (qr.status !== QR_STATUS.TRANSFERIDO) {
            const error = new Error(
                `El QR no está pendiente de recepción. Estado actual: ${qr.status}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const traceableItem = await db.TraceableItem.findOne({
            where: {
                qr_code_id: qr.id,
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!traceableItem) {
            const error = new Error(
                'El QR no tiene una unidad trazable asociada para recibir.'
            );
            error.statusCode = 400;
            throw error;
        }

        if (traceableItem.status !== TRACEABLE_ITEM_STATUS.TRANSFERIDO) {
            const error = new Error(
                `La unidad trazable no está pendiente de recepción. Estado actual: ${traceableItem.status}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const currentArea = await db.Area.findByPk(traceableItem.current_area_id, {
            attributes: ['id', 'code', 'name', 'is_active'],
            transaction,
        });

        if (!currentArea) {
            const error = new Error('El área actual del material no existe.');
            error.statusCode = 404;
            throw error;
        }

        if (currentArea.is_active === false) {
            const error = new Error('El área actual del material está inactiva.');
            error.statusCode = 400;
            throw error;
        }

        const access = getBaseAccessContext({
            user,
            assignment: null,
            traceableItem,
        });

        if (!access.allowed_by_area) {
            const error = new Error(
                'No puedes recibir material asignado a otra área.'
            );
            error.statusCode = 403;
            throw error;
        }

        const preparation = await db.ProcessPreparation.findOne({
            where: {
                destination_traceable_item_id: traceableItem.id,
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (preparation && preparation.status === 'RECIBIDA') {
            const error = new Error('Esta preparación ya fue recibida anteriormente.');
            error.statusCode = 400;
            throw error;
        }

        await traceableItem.update(
            {
                status: TRACEABLE_ITEM_STATUS.RECIBIDO,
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

        const movement = await db.TraceabilityMovement.create(
            {
                traceable_item_id: traceableItem.id,
                qr_code_id: qr.id,
                movement_type: TRACEABILITY_MOVEMENT_TYPE.RECEPCION_AREA,
                from_area_id: traceableItem.origin_area_id,
                to_area_id: traceableItem.current_area_id,
                quantity: traceableItem.quantity_current,
                unit: traceableItem.unit,
                balance_after: traceableItem.quantity_current,
                reference_folio: traceableItem.reference_folio,
                notes:
                    notes ||
                    `Recepción confirmada en ${currentArea.name}.`,
                metadata: {
                    ...metadata,
                    received_area_id: currentArea.id,
                    received_area_code: currentArea.code,
                    preparation_id: preparation?.id || null,
                    preparation_folio: preparation?.folio || null,
                },
                performed_by: userId,
            },
            { transaction }
        );

        if (preparation) {
            await preparation.update(
                {
                    status: 'RECIBIDA',
                    received_by: userId,
                    received_at: new Date(),
                },
                { transaction }
            );
        }

        const updatedItem = await db.TraceableItem.findByPk(traceableItem.id, {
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
        });

        const result = {
            qr: {
                ...buildQrDto(qr),
                status: QR_STATUS.EN_USO,
            },
            traceable_item: buildTraceableItemDto(updatedItem),
            preparation: preparation
                ? {
                    id: preparation.id,
                    folio: preparation.folio,
                    status: 'RECIBIDA',
                    formula_id: preparation.formula_id,
                    from_area_id: preparation.from_area_id,
                    to_area_id: preparation.to_area_id,
                    total_quantity: preparation.total_quantity,
                    unit: preparation.unit,
                    received_at: new Date(),
                }
                : null,
            movement: {
                id: movement.id,
                movement_type: movement.movement_type,
                quantity: movement.quantity,
                unit: movement.unit,
                balance_after: movement.balance_after,
                reference_folio: movement.reference_folio,
                performed_at: movement.performed_at,
            },
            next_recommended_action: {
                key: 'START_PROCESS',
                label: 'Iniciar proceso de Extrusión',
                description:
                    'La preparación ya fue recibida y está lista para iniciar proceso interno.',
                priority: 'primary',
            },
        };

        await auditService.createAuditLog({
            user,
            action: 'RECEIVE_IN_AREA',
            entityType: 'TraceableItem',
            entityId: traceableItem.id,
            module: 'Traceability',
            description: `Recibió el QR ${qr[qrCodeField]} en ${currentArea.name}.`,
            beforeData: {
                qr_status: QR_STATUS.TRANSFERIDO,
                traceable_item_status: TRACEABLE_ITEM_STATUS.TRANSFERIDO,
                preparation_status: preparation?.status || null,
            },
            afterData: result,
            metadata: {
                qr_code_id: qr.id,
                qr_code: qr[qrCodeField],
                traceable_item_id: traceableItem.id,
                preparation_id: preparation?.id || null,
                area_id: currentArea.id,
            },
            req,
            transaction,
        });

        return result;
    });
};


const startProcessRun = async ({ payload, user, req }) => {
    const qrCodeId = payload.qr_code_id ? Number(payload.qr_code_id) : null;

    const qrCodeValue = payload.qr_code
        ? String(payload.qr_code).trim()
        : null;

    const quantity = payload.quantity !== undefined
        ? Number(payload.quantity)
        : null;

    const notes = payload.notes ? String(payload.notes).trim() : null;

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

    const userId = user?.id || null;
    const qrCodeField = getQrCodeFieldName();

    return db.sequelize.transaction(async (transaction) => {
        const qr = await db.QrCode.findOne({
            where: qrCodeId ? { id: qrCodeId } : { [qrCodeField]: qrCodeValue },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!qr) {
            const error = new Error('QR no encontrado.');
            error.statusCode = 404;
            throw error;
        }

        if (qr.status !== QR_STATUS.EN_USO) {
            const error = new Error(
                `El QR debe estar en uso para iniciar proceso. Estado actual: ${qr.status}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const traceableItem = await db.TraceableItem.findOne({
            where: {
                qr_code_id: qr.id,
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!traceableItem) {
            const error = new Error(
                'El QR no tiene una unidad trazable asociada.'
            );
            error.statusCode = 400;
            throw error;
        }

        if (traceableItem.status !== TRACEABLE_ITEM_STATUS.RECIBIDO) {
            const error = new Error(
                `La unidad trazable debe estar RECIBIDA para iniciar proceso. Estado actual: ${traceableItem.status}.`
            );
            error.statusCode = 400;
            throw error;
        }

        if (
            ![
                TRACEABLE_ITEM_TYPE.PREPARED_MIX,
                TRACEABLE_ITEM_TYPE.PROCESS_INPUT,
            ].includes(traceableItem.item_type)
        ) {
            const error = new Error(
                `El tipo ${traceableItem.item_type} no puede iniciar una corrida de proceso.`
            );
            error.statusCode = 400;
            throw error;
        }

        const processArea = await db.Area.findByPk(traceableItem.current_area_id, {
            attributes: ['id', 'code', 'name', 'is_active'],
            transaction,
        });

        if (!processArea) {
            const error = new Error('El área de proceso no existe.');
            error.statusCode = 404;
            throw error;
        }

        if (processArea.is_active === false) {
            const error = new Error('El área de proceso está inactiva.');
            error.statusCode = 400;
            throw error;
        }

        const access = getBaseAccessContext({
            user,
            assignment: null,
            traceableItem,
        });

        if (!access.allowed_by_area) {
            const error = new Error(
                'No puedes iniciar proceso con material asignado a otra área.'
            );
            error.statusCode = 403;
            throw error;
        }

        const currentQuantity = toNumber(traceableItem.quantity_current);
        const quantityToProcess = quantity || currentQuantity;

        if (!Number.isFinite(quantityToProcess) || quantityToProcess <= 0) {
            const error = new Error('La cantidad a procesar debe ser mayor a cero.');
            error.statusCode = 400;
            throw error;
        }

        if (quantityToProcess > currentQuantity) {
            const error = new Error(
                `Cantidad insuficiente. Disponible: ${currentQuantity} ${traceableItem.unit}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const existingOpenRun = await db.ProcessRun.findOne({
            where: {
                source_traceable_item_id: traceableItem.id,
                status: 'EN_PROCESO',
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (existingOpenRun) {
            const error = new Error(
                `Ya existe una corrida en proceso para este QR: ${existingOpenRun.folio}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const areaPart = processArea.code || `AREA-${processArea.id}`;
        const folio = `RUN-${areaPart}-${Date.now()}`;

        const processRun = await db.ProcessRun.create(
            {
                folio,
                process_area_id: processArea.id,
                station_id: null,
                status: 'EN_PROCESO',
                source_traceable_item_id: traceableItem.id,
                source_qr_code_id: qr.id,
                started_by: userId,
                started_at: new Date(),
                notes,
                metadata: {
                    ...metadata,
                    source_item_type: traceableItem.item_type,
                    source_reference_folio: traceableItem.reference_folio,
                    formula_id: traceableItem.metadata?.formula_id || null,
                    formula_code: traceableItem.metadata?.formula_code || null,
                    formula_name: traceableItem.metadata?.formula_name || null,
                    composition: traceableItem.metadata?.composition || null,
                },
            },
            { transaction }
        );

        await db.ProcessRunInput.create(
            {
                process_run_id: processRun.id,
                traceable_item_id: traceableItem.id,
                qr_code_id: qr.id,
                material_id: traceableItem.material_id || null,
                input_type: 'MAIN_INPUT',
                quantity_planned: quantityToProcess,
                quantity_used: null,
                unit: traceableItem.unit,
                balance_before: currentQuantity,
                balance_after: currentQuantity,
                created_by: userId,
            },
            { transaction }
        );

        await traceableItem.update(
            {
                status: TRACEABLE_ITEM_STATUS.EN_PROCESO,
                updated_by: userId,
                metadata: {
                    ...(traceableItem.metadata || {}),
                    current_process_run_id: processRun.id,
                    current_process_run_folio: processRun.folio,
                    process_started_at: new Date(),
                },
            },
            { transaction }
        );

        const movement = await db.TraceabilityMovement.create(
            {
                traceable_item_id: traceableItem.id,
                qr_code_id: qr.id,
                movement_type: TRACEABILITY_MOVEMENT_TYPE.CONSUMO_PROCESO,
                from_area_id: processArea.id,
                to_area_id: processArea.id,
                quantity: quantityToProcess,
                unit: traceableItem.unit,
                balance_after: currentQuantity,
                reference_folio: processRun.folio,
                notes:
                    notes ||
                    `Inicio de corrida de proceso en ${processArea.name}.`,
                metadata: {
                    process_run_id: processRun.id,
                    process_run_folio: processRun.folio,
                    movement_phase: 'START_PROCESS_RUN',
                },
                performed_by: userId,
            },
            { transaction }
        );

        const updatedItem = await db.TraceableItem.findByPk(traceableItem.id, {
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
        });

        const result = {
            process_run: {
                id: processRun.id,
                folio: processRun.folio,
                status: processRun.status,
                process_area: {
                    id: processArea.id,
                    code: processArea.code,
                    name: processArea.name,
                },
                started_at: processRun.started_at,
            },
            qr: {
                ...buildQrDto(qr),
                status: QR_STATUS.EN_USO,
            },
            traceable_item: buildTraceableItemDto(updatedItem),
            input: {
                traceable_item_id: traceableItem.id,
                qr_code_id: qr.id,
                quantity_planned: quantityToProcess,
                unit: traceableItem.unit,
                balance_before: currentQuantity,
                balance_after: currentQuantity,
            },
            movement: {
                id: movement.id,
                movement_type: movement.movement_type,
                quantity: movement.quantity,
                unit: movement.unit,
                balance_after: movement.balance_after,
                reference_folio: movement.reference_folio,
                performed_at: movement.performed_at,
            },
            next_recommended_action: {
                key: 'REGISTER_PROCESS_OUTPUT',
                label: 'Registrar salida de proceso',
                description:
                    'Registrar producto intermedio generado y merma asociada a la corrida.',
                priority: 'primary',
            },
        };

        await auditService.createAuditLog({
            user,
            action: 'START_PROCESS_RUN',
            entityType: 'ProcessRun',
            entityId: processRun.id,
            module: 'Traceability',
            description: `Inició la corrida ${processRun.folio} en ${processArea.name}.`,
            beforeData: {
                traceable_item_status: TRACEABLE_ITEM_STATUS.RECIBIDO,
            },
            afterData: result,
            metadata: {
                process_run_id: processRun.id,
                process_run_folio: processRun.folio,
                qr_code_id: qr.id,
                qr_code: qr[qrCodeField],
                traceable_item_id: traceableItem.id,
            },
            req,
            transaction,
        });

        return result;
    });
};

const registerProcessOutputToRack = async ({ payload, user, req }) => {
    const processRunId = payload.process_run_id
        ? Number(payload.process_run_id)
        : null;

    const intermediateMaterialId = payload.intermediate_material_id
        ? Number(payload.intermediate_material_id)
        : null;

    const rackId = payload.rack_id ? Number(payload.rack_id) : null;

    const quantityPrimary = Number(payload.quantity_primary);
    const quantitySecondary =
        payload.quantity_secondary === undefined ||
            payload.quantity_secondary === null ||
            payload.quantity_secondary === ''
            ? null
            : Number(payload.quantity_secondary);

    const notes = payload.notes ? String(payload.notes).trim() : null;

    const metadata =
        payload.metadata && typeof payload.metadata === 'object'
            ? payload.metadata
            : {};

    if (!processRunId || !intermediateMaterialId || !rackId) {
        const error = new Error(
            'process_run_id, intermediate_material_id y rack_id son obligatorios.'
        );
        error.statusCode = 400;
        throw error;
    }

    if (!Number.isFinite(quantityPrimary) || quantityPrimary <= 0) {
        const error = new Error('quantity_primary debe ser mayor a cero.');
        error.statusCode = 400;
        throw error;
    }

    if (
        quantitySecondary !== null &&
        (!Number.isFinite(quantitySecondary) || quantitySecondary < 0)
    ) {
        const error = new Error(
            'quantity_secondary debe ser mayor o igual a cero.'
        );
        error.statusCode = 400;
        throw error;
    }

    const userId = user?.id || null;

    return db.sequelize.transaction(async (transaction) => {
        const processRun = await db.ProcessRun.findByPk(processRunId, {
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!processRun) {
            const error = new Error('La corrida de proceso no existe.');
            error.statusCode = 404;
            throw error;
        }

        if (processRun.status !== 'EN_PROCESO') {
            const error = new Error(
                `La corrida no está en proceso. Estado actual: ${processRun.status}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const sourceTraceableItem = await db.TraceableItem.findByPk(
            processRun.source_traceable_item_id,
            {
                transaction,
                lock: transaction.LOCK.UPDATE,
            }
        );

        if (!sourceTraceableItem) {
            const error = new Error(
                'La corrida no tiene una unidad trazable origen válida.'
            );
            error.statusCode = 400;
            throw error;
        }

        if (sourceTraceableItem.status !== TRACEABLE_ITEM_STATUS.EN_PROCESO) {
            const error = new Error(
                `La unidad origen debe estar EN_PROCESO. Estado actual: ${sourceTraceableItem.status}.`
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
                'No puedes registrar salida de una corrida asignada a otra área.'
            );
            error.statusCode = 403;
            throw error;
        }

        const intermediateMaterial = await db.IntermediateMaterial.findByPk(
            intermediateMaterialId,
            {
                transaction,
            }
        );

        if (!intermediateMaterial) {
            const error = new Error('El MI/PTI no existe.');
            error.statusCode = 404;
            throw error;
        }

        if (intermediateMaterial.is_active === false) {
            const error = new Error('El MI/PTI está inactivo.');
            error.statusCode = 400;
            throw error;
        }

        if (intermediateMaterial.production_area_id !== processRun.process_area_id) {
            const error = new Error(
                'El MI/PTI no pertenece al área productiva de esta corrida.'
            );
            error.statusCode = 400;
            throw error;
        }

        const rack = await db.StorageRack.findByPk(rackId, {
            transaction,
        });

        if (!rack) {
            const error = new Error('El rack no existe.');
            error.statusCode = 404;
            throw error;
        }

        if (rack.is_active === false) {
            const error = new Error('El rack está inactivo.');
            error.statusCode = 400;
            throw error;
        }

        if (rack.area_id !== processRun.process_area_id) {
            const error = new Error(
                'El rack no pertenece al área de la corrida.'
            );
            error.statusCode = 400;
            throw error;
        }

        let stock = await db.IntermediateStock.findOne({
            where: {
                intermediate_material_id: intermediateMaterial.id,
                rack_id: rack.id,
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!stock) {
            stock = await db.IntermediateStock.create(
                {
                    intermediate_material_id: intermediateMaterial.id,
                    area_id: rack.area_id,
                    rack_id: rack.id,
                    quantity_primary: 0,
                    primary_unit: intermediateMaterial.primary_unit || 'CARRETE',
                    quantity_secondary: 0,
                    secondary_unit: intermediateMaterial.secondary_unit || 'KG',
                    min_stock_primary: intermediateMaterial.min_stock_primary || 0,
                    max_stock_primary: intermediateMaterial.max_stock_primary || null,
                    status: 'BAJO_MINIMO',
                    last_movement_at: null,
                    metadata: {
                        creado_automaticamente: true,
                        motivo: 'Registro de salida parcial de proceso.',
                    },
                },
                { transaction }
            );
        }

        const balanceBeforePrimary = toNumber(stock.quantity_primary);
        const balanceBeforeSecondary = toNumber(stock.quantity_secondary);

        const balanceAfterPrimary = balanceBeforePrimary + quantityPrimary;
        const balanceAfterSecondary =
            quantitySecondary === null
                ? balanceBeforeSecondary
                : balanceBeforeSecondary + quantitySecondary;

        const nextStatus = calculateIntermediateStockStatus({
            quantityPrimary: balanceAfterPrimary,
            minStockPrimary: stock.min_stock_primary,
            maxStockPrimary: stock.max_stock_primary,
        });

        const areaPart = intermediateMaterial.production_area_id
            ? `AREA-${intermediateMaterial.production_area_id}`
            : 'AREA';

        const outputFolio = `OUT-${areaPart}-${Date.now()}`;

        const output = await db.ProcessRunOutput.create(
            {
                folio: outputFolio,
                process_run_id: processRun.id,
                source_traceable_item_id: sourceTraceableItem.id,
                source_qr_code_id: processRun.source_qr_code_id,
                intermediate_material_id: intermediateMaterial.id,
                rack_id: rack.id,
                intermediate_stock_id: stock.id,
                output_type: 'GOOD_OUTPUT',
                quantity_primary: quantityPrimary,
                primary_unit: intermediateMaterial.primary_unit || 'CARRETE',
                quantity_secondary: quantitySecondary,
                secondary_unit: intermediateMaterial.secondary_unit || 'KG',
                status: 'REGISTRADO',
                produced_at: new Date(),
                notes,
                metadata: {
                    ...metadata,
                    process_run_folio: processRun.folio,
                    source_traceable_item_id: sourceTraceableItem.id,
                    source_qr_code_id: processRun.source_qr_code_id,
                    rack_code: rack.code,
                    intermediate_material_code: intermediateMaterial.code,
                },
                created_by: userId,
            },
            { transaction }
        );

        await stock.update(
            {
                quantity_primary: balanceAfterPrimary,
                quantity_secondary: balanceAfterSecondary,
                status: nextStatus,
                last_movement_at: new Date(),
            },
            { transaction }
        );

        const stockMovement = await db.IntermediateStockMovement.create(
            {
                intermediate_stock_id: stock.id,
                intermediate_material_id: intermediateMaterial.id,
                area_id: rack.area_id,
                rack_id: rack.id,
                movement_type: 'ENTRADA_PRODUCCION',
                quantity_primary: quantityPrimary,
                primary_unit: intermediateMaterial.primary_unit || 'CARRETE',
                quantity_secondary: quantitySecondary,
                secondary_unit: intermediateMaterial.secondary_unit || 'KG',
                balance_before_primary: balanceBeforePrimary,
                balance_after_primary: balanceAfterPrimary,
                balance_before_secondary: balanceBeforeSecondary,
                balance_after_secondary: balanceAfterSecondary,
                reference_type: 'PROCESS_RUN_OUTPUT',
                reference_id: output.id,
                reference_folio: output.folio,
                notes:
                    notes ||
                    `Entrada de producción al rack ${rack.code}.`,
                metadata: {
                    process_run_id: processRun.id,
                    process_run_folio: processRun.folio,
                    output_folio: output.folio,
                },
                created_by: userId,
            },
            { transaction }
        );

        const traceabilityMovement = await db.TraceabilityMovement.create(
            {
                traceable_item_id: sourceTraceableItem.id,
                qr_code_id: processRun.source_qr_code_id,
                movement_type: TRACEABILITY_MOVEMENT_TYPE.GENERACION_INTERMEDIA,
                from_area_id: processRun.process_area_id,
                to_area_id: processRun.process_area_id,
                quantity:
                    quantitySecondary === null
                        ? quantityPrimary
                        : quantitySecondary,
                unit:
                    quantitySecondary === null
                        ? intermediateMaterial.primary_unit || 'CARRETE'
                        : intermediateMaterial.secondary_unit || 'KG',
                balance_after: sourceTraceableItem.quantity_current,
                reference_folio: output.folio,
                notes:
                    notes ||
                    `Salida parcial de ${intermediateMaterial.name} hacia ${rack.code}.`,
                metadata: {
                    process_run_id: processRun.id,
                    process_run_folio: processRun.folio,
                    process_output_id: output.id,
                    process_output_folio: output.folio,
                    intermediate_material_id: intermediateMaterial.id,
                    intermediate_material_code: intermediateMaterial.code,
                    rack_id: rack.id,
                    rack_code: rack.code,
                    quantity_primary: quantityPrimary,
                    primary_unit: intermediateMaterial.primary_unit || 'CARRETE',
                    quantity_secondary: quantitySecondary,
                    secondary_unit: intermediateMaterial.secondary_unit || 'KG',
                    stock_balance_after_primary: balanceAfterPrimary,
                    stock_balance_after_secondary: balanceAfterSecondary,
                    stock_status: nextStatus,
                },
                performed_by: userId,
            },
            { transaction }
        );

        const updatedStock = await db.IntermediateStock.findByPk(stock.id, {
            include: [
                {
                    model: db.IntermediateMaterial,
                    as: 'intermediate_material',
                    required: false,
                },
                {
                    model: db.Area,
                    as: 'area',
                    attributes: ['id', 'code', 'name', 'is_active'],
                    required: false,
                },
                {
                    model: db.StorageRack,
                    as: 'rack',
                    required: false,
                },
            ],
            transaction,
        });

        const result = {
            process_run: {
                id: processRun.id,
                folio: processRun.folio,
                status: processRun.status,
            },
            output: {
                id: output.id,
                folio: output.folio,
                output_type: output.output_type,
                status: output.status,
                quantity_primary: output.quantity_primary,
                primary_unit: output.primary_unit,
                quantity_secondary: output.quantity_secondary,
                secondary_unit: output.secondary_unit,
                produced_at: output.produced_at,
            },
            intermediate_material: {
                id: intermediateMaterial.id,
                code: intermediateMaterial.code,
                name: intermediateMaterial.name,
                presentation: intermediateMaterial.presentation,
                primary_unit: intermediateMaterial.primary_unit,
                secondary_unit: intermediateMaterial.secondary_unit,
            },
            rack: {
                id: rack.id,
                code: rack.code,
                name: rack.name,
                area_id: rack.area_id,
            },
            stock: {
                id: updatedStock.id,
                quantity_primary: updatedStock.quantity_primary,
                primary_unit: updatedStock.primary_unit,
                quantity_secondary: updatedStock.quantity_secondary,
                secondary_unit: updatedStock.secondary_unit,
                min_stock_primary: updatedStock.min_stock_primary,
                max_stock_primary: updatedStock.max_stock_primary,
                status: updatedStock.status,
                last_movement_at: updatedStock.last_movement_at,
            },
            stock_movement: {
                id: stockMovement.id,
                movement_type: stockMovement.movement_type,
                balance_before_primary: stockMovement.balance_before_primary,
                balance_after_primary: stockMovement.balance_after_primary,
                balance_before_secondary: stockMovement.balance_before_secondary,
                balance_after_secondary: stockMovement.balance_after_secondary,
            },
            traceability_movement: {
                id: traceabilityMovement.id,
                movement_type: traceabilityMovement.movement_type,
                reference_folio: traceabilityMovement.reference_folio,
            },
            next_recommended_action: {
                key: 'REGISTER_MORE_OUTPUT_OR_SCRAP',
                label: 'Registrar otra salida o merma',
                description:
                    'La corrida sigue activa; puedes registrar más carretes o merma sin cerrar producción.',
                priority: 'primary',
            },
        };

        await auditService.createAuditLog({
            user,
            action: 'REGISTER_PROCESS_OUTPUT_TO_RACK',
            entityType: 'ProcessRunOutput',
            entityId: output.id,
            module: 'Traceability',
            description: `Registró salida parcial ${output.folio} hacia ${rack.code}.`,
            beforeData: {
                stock_quantity_primary: balanceBeforePrimary,
                stock_quantity_secondary: balanceBeforeSecondary,
            },
            afterData: result,
            metadata: {
                process_run_id: processRun.id,
                process_run_folio: processRun.folio,
                output_id: output.id,
                output_folio: output.folio,
                stock_id: stock.id,
                rack_id: rack.id,
                intermediate_material_id: intermediateMaterial.id,
            },
            req,
            transaction,
        });

        return result;
    });
};


module.exports = { receiveInArea, startProcessRun, registerProcessOutputToRack };
