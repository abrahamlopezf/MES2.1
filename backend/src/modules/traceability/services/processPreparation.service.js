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

const prepareProcessFormula = async ({ payload, user, req }) => {
    const formulaId = Number(payload.formula_id);

    const destinationQrCodeId = payload.destination_qr_code_id
        ? Number(payload.destination_qr_code_id)
        : null;

    const destinationQrCodeValue = payload.destination_qr_code
        ? String(payload.destination_qr_code).trim()
        : null;

    const referenceFolio = payload.reference_folio
        ? String(payload.reference_folio).trim()
        : null;

    const totalQuantity = Number(payload.total_quantity);
    const unit = payload.unit ? String(payload.unit).trim().toUpperCase() : null;
    const notes = payload.notes ? String(payload.notes).trim() : null;

    const metadata =
        payload.metadata && typeof payload.metadata === 'object'
            ? payload.metadata
            : {};

    const inputs = Array.isArray(payload.inputs) ? payload.inputs : [];

    if (!Number.isInteger(formulaId) || formulaId <= 0) {
        const error = new Error('Debes proporcionar una fórmula válida.');
        error.statusCode = 400;
        throw error;
    }

    if (
        (!destinationQrCodeId && !destinationQrCodeValue) ||
        (destinationQrCodeId && destinationQrCodeValue)
    ) {
        const error = new Error(
            'Debes enviar destination_qr_code_id o destination_qr_code, pero no ambos.'
        );
        error.statusCode = 400;
        throw error;
    }

    if (!inputs.length) {
        const error = new Error('Debes proporcionar al menos un material de entrada.');
        error.statusCode = 400;
        throw error;
    }

    if (!Number.isFinite(totalQuantity) || totalQuantity <= 0) {
        const error = new Error('La cantidad total preparada debe ser mayor a cero.');
        error.statusCode = 400;
        throw error;
    }

    if (!unit) {
        const error = new Error('Debes proporcionar la unidad de la preparación.');
        error.statusCode = 400;
        throw error;
    }

    const userId = user?.id || null;
    const qrCodeField = getQrCodeFieldName();

    return db.sequelize.transaction(async (transaction) => {
        const formula = await db.ProcessFormula.findByPk(formulaId, {
            include: [
                {
                    model: db.Area,
                    as: 'target_area',
                    attributes: ['id', 'code', 'name', 'is_active'],
                    required: false,
                },
                {
                    model: db.ProcessFormulaItem,
                    as: 'items',
                    required: false,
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
                    ],
                },
            ],
            transaction,
        });

        if (!formula) {
            const error = new Error('Fórmula no encontrada.');
            error.statusCode = 404;
            throw error;
        }

        if (!formula.is_active || formula.status !== 'ACTIVA') {
            const error = new Error('La fórmula no está activa.');
            error.statusCode = 400;
            throw error;
        }

        if (!formula.target_area || formula.target_area.is_active === false) {
            const error = new Error('El área destino de la fórmula no está activa.');
            error.statusCode = 400;
            throw error;
        }

        const toAreaId = Number(formula.target_area_id);

        const destinationQr = await db.QrCode.findOne({
            where: destinationQrCodeId
                ? { id: destinationQrCodeId }
                : { [qrCodeField]: destinationQrCodeValue },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!destinationQr) {
            const error = new Error('QR destino no encontrado.');
            error.statusCode = 404;
            throw error;
        }

        if (![QR_STATUS.GENERADO, QR_STATUS.DISPONIBLE].includes(destinationQr.status)) {
            const error = new Error(
                `El QR destino no está disponible para usarse. Estado actual: ${destinationQr.status}.`
            );
            error.statusCode = 400;
            throw error;
        }

        const existingDestinationItem = await db.TraceableItem.findOne({
            where: {
                qr_code_id: destinationQr.id,
            },
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (existingDestinationItem) {
            const error = new Error('El QR destino ya está vinculado a una unidad trazable.');
            error.statusCode = 400;
            throw error;
        }

        const destinationAssignment = await db.QrAreaAssignment.findOne({
            where: {
                qr_code_id: destinationQr.id,
                status: QR_AREA_ASSIGNMENT_STATUS.ACTIVA,
            },
            order: [['assigned_at', 'DESC']],
            transaction,
            lock: transaction.LOCK.UPDATE,
        });

        if (!destinationAssignment) {
            const error = new Error(
                'El QR destino debe estar asignado al área destino antes de usarse.'
            );
            error.statusCode = 400;
            throw error;
        }

        if (Number(destinationAssignment.area_id) !== toAreaId) {
            const error = new Error(
                'El QR destino debe pertenecer al pool de QRs del área destino de la fórmula.'
            );
            error.statusCode = 400;
            throw error;
        }

        const formulaItems = formula.items || [];

        const requiredFormulaItems = formulaItems.filter((item) => item.is_required);

        const inputMaterialTotals = new Map();

        for (const input of inputs) {
            const materialId = Number(input.material_id);
            const quantity = Number(input.quantity);
            const inputUnit = input.unit ? String(input.unit).trim().toUpperCase() : null;

            if (!Number.isInteger(materialId) || materialId <= 0) {
                const error = new Error('Cada entrada debe tener un material válido.');
                error.statusCode = 400;
                throw error;
            }

            if (!Number.isFinite(quantity) || quantity <= 0) {
                const error = new Error('Cada entrada debe tener una cantidad mayor a cero.');
                error.statusCode = 400;
                throw error;
            }

            if (!inputUnit) {
                const error = new Error('Cada entrada debe tener unidad.');
                error.statusCode = 400;
                throw error;
            }

            const previous = inputMaterialTotals.get(materialId) || {
                quantity: 0,
                unit: inputUnit,
            };

            if (previous.unit !== inputUnit) {
                const error = new Error(
                    `El material ${materialId} tiene unidades mezcladas en la preparación.`
                );
                error.statusCode = 400;
                throw error;
            }

            inputMaterialTotals.set(materialId, {
                quantity: previous.quantity + quantity,
                unit: inputUnit,
            });
        }

        for (const requiredItem of requiredFormulaItems) {
            if (!inputMaterialTotals.has(Number(requiredItem.material_id))) {
                const error = new Error(
                    `Falta capturar el material requerido ${requiredItem.material?.code || requiredItem.material_id}.`
                );
                error.statusCode = 400;
                throw error;
            }
        }

        for (const [materialId, total] of inputMaterialTotals.entries()) {
            const formulaItem = formulaItems.find(
                (item) => Number(item.material_id) === Number(materialId)
            );

            if (!formulaItem) {
                const error = new Error(
                    `El material ${materialId} no pertenece a la fórmula seleccionada.`
                );
                error.statusCode = 400;
                throw error;
            }

            if (String(formulaItem.unit).toUpperCase() !== total.unit) {
                const error = new Error(
                    `La unidad del material ${formulaItem.material?.code || materialId} no coincide con la fórmula.`
                );
                error.statusCode = 400;
                throw error;
            }

            if (formulaItem.calculation_type === 'FIXED_QUANTITY') {
                const expectedQuantity = toNumber(formulaItem.quantity);
                const toleranceMin = toNumber(formulaItem.tolerance_min);
                const toleranceMax = toNumber(formulaItem.tolerance_max);

                const minAllowed = Number((expectedQuantity - toleranceMin).toFixed(3));
                const maxAllowed = Number((expectedQuantity + toleranceMax).toFixed(3));

                if (total.quantity < minAllowed || total.quantity > maxAllowed) {
                    const error = new Error(
                        `La cantidad del material ${formulaItem.material?.code || materialId} está fuera de tolerancia. Esperado: ${expectedQuantity} ${formulaItem.unit}. Capturado: ${total.quantity} ${total.unit}.`
                    );
                    error.statusCode = 400;
                    throw error;
                }
            }
        }

        const inputsTotal = Array.from(inputMaterialTotals.values()).reduce(
            (sum, item) => sum + item.quantity,
            0
        );

        if (Number(inputsTotal.toFixed(3)) !== Number(totalQuantity.toFixed(3))) {
            const error = new Error(
                `La suma de entradas (${inputsTotal.toFixed(3)} ${unit}) no coincide con el total preparado (${totalQuantity.toFixed(3)} ${unit}).`
            );
            error.statusCode = 400;
            throw error;
        }

        let fromAreaId = null;

        const sourceRecords = [];

        for (const input of inputs) {
            const sourceQrCodeId = input.source_qr_code_id
                ? Number(input.source_qr_code_id)
                : null;

            const sourceQrCodeValue = input.source_qr_code
                ? String(input.source_qr_code).trim()
                : null;

            const materialId = Number(input.material_id);
            const quantity = Number(input.quantity);
            const inputUnit = String(input.unit).trim().toUpperCase();

            if (
                (!sourceQrCodeId && !sourceQrCodeValue) ||
                (sourceQrCodeId && sourceQrCodeValue)
            ) {
                const error = new Error(
                    'Cada entrada debe enviar source_qr_code_id o source_qr_code, pero no ambos.'
                );
                error.statusCode = 400;
                throw error;
            }

            const sourceQr = await db.QrCode.findOne({
                where: sourceQrCodeId
                    ? { id: sourceQrCodeId }
                    : { [qrCodeField]: sourceQrCodeValue },
                transaction,
                lock: transaction.LOCK.UPDATE,
            });

            if (!sourceQr) {
                const error = new Error(`QR origen no encontrado: ${sourceQrCodeValue || sourceQrCodeId}`);
                error.statusCode = 404;
                throw error;
            }

            const sourceItem = await db.TraceableItem.findOne({
                where: {
                    qr_code_id: sourceQr.id,
                },
                transaction,
                lock: transaction.LOCK.UPDATE,
            });

            if (!sourceItem) {
                const error = new Error(
                    `El QR origen ${sourceQrCodeValue || sourceQrCodeId} no tiene material trazable asociado.`
                );
                error.statusCode = 400;
                throw error;
            }

            if (sourceItem.status !== TRACEABLE_ITEM_STATUS.DISPONIBLE) {
                const error = new Error(
                    `El material origen ${sourceQrCodeValue || sourceQrCodeId} no está disponible. Estado actual: ${sourceItem.status}.`
                );
                error.statusCode = 400;
                throw error;
            }

            if (Number(sourceItem.material_id) !== materialId) {
                const error = new Error(
                    `El material capturado no coincide con el material del QR origen ${sourceQrCodeValue || sourceQrCodeId}.`
                );
                error.statusCode = 400;
                throw error;
            }

            if (String(sourceItem.unit).toUpperCase() !== inputUnit) {
                const error = new Error(
                    `La unidad capturada no coincide con la unidad del QR origen ${sourceQrCodeValue || sourceQrCodeId}.`
                );
                error.statusCode = 400;
                throw error;
            }

            if (!fromAreaId) {
                fromAreaId = Number(sourceItem.current_area_id);
            }

            if (Number(sourceItem.current_area_id) !== fromAreaId) {
                const error = new Error(
                    'Todos los materiales de la preparación deben salir de la misma área.'
                );
                error.statusCode = 400;
                throw error;
            }

            if (Number(sourceItem.current_area_id) === toAreaId) {
                const error = new Error(
                    'El área origen y el área destino no pueden ser la misma en esta preparación.'
                );
                error.statusCode = 400;
                throw error;
            }

            const access = getBaseAccessContext({
                user,
                assignment: null,
                traceableItem: sourceItem,
            });

            if (!access.allowed_by_area) {
                const error = new Error(
                    `No puedes preparar material desde un QR que pertenece a otra área: ${sourceQrCodeValue || sourceQrCodeId}.`
                );
                error.statusCode = 403;
                throw error;
            }

            const balanceBefore = toNumber(sourceItem.quantity_current);

            if (quantity > balanceBefore) {
                const error = new Error(
                    `Cantidad insuficiente en QR ${sourceQrCodeValue || sourceQrCodeId}. Disponible: ${balanceBefore} ${sourceItem.unit}.`
                );
                error.statusCode = 400;
                throw error;
            }

            sourceRecords.push({
                input,
                sourceQr,
                sourceItem,
                quantity,
                unit: inputUnit,
                balanceBefore,
            });
        }

        const baseFormulaItem =
            formulaItems.find((item) => item.material_role === 'BASE') || formulaItems[0];

        const destinationTraceableItem = await db.TraceableItem.create(
            {
                qr_code_id: destinationQr.id,
                item_type: TRACEABLE_ITEM_TYPE.PREPARED_MIX,
                material_id: baseFormulaItem?.material_id || null,
                product_name: formula.name,
                origin_area_id: fromAreaId,
                current_area_id: toAreaId,
                quantity_initial: totalQuantity,
                quantity_current: totalQuantity,
                unit,
                status: TRACEABLE_ITEM_STATUS.TRANSFERIDO,
                reference_folio: referenceFolio,
                supplier_lot: null,
                supplier_reference: null,
                location: null,
                metadata: {
                    ...metadata,
                    formula_id: formula.id,
                    formula_code: formula.code,
                    formula_name: formula.name,
                    formula_version: formula.version,
                    formula_items: formulaItems.map((item) => ({
                        formula_item_id: item.id,
                        material_id: item.material_id,
                        material_code: item.material?.code || null,
                        material_role: item.material_role,
                        calculation_type: item.calculation_type,
                        quantity: item.quantity,
                        percentage: item.percentage,
                        unit: item.unit,
                    })),
                    composition: sourceRecords.map((record) => ({
                        source_qr_code_id: record.sourceQr.id,
                        source_qr_code: record.sourceQr[qrCodeField],
                        source_traceable_item_id: record.sourceItem.id,
                        material_id: record.sourceItem.material_id,
                        quantity: record.quantity,
                        unit: record.unit,
                    })),
                },
                notes: notes || `Preparación de fórmula ${formula.code}.`,
                created_by: userId,
                updated_by: userId,
            },
            { transaction }
        );

        const preparation = await db.ProcessPreparation.create(
            {
                folio: referenceFolio || `PREP-${Date.now()}`,
                formula_id: formula.id,
                from_area_id: fromAreaId,
                to_area_id: toAreaId,
                destination_qr_code_id: destinationQr.id,
                destination_traceable_item_id: destinationTraceableItem.id,
                target_intermediate_material_id:
                    formula.target_intermediate_material_id || null,
                total_quantity: totalQuantity,
                unit,
                status: 'TRANSFERIDA',
                notes,
                metadata,
                prepared_by: userId,
                prepared_at: new Date(),
            },
            { transaction }
        );

        const inputResults = [];

        for (const record of sourceRecords) {
            const formulaItem = formulaItems.find(
                (item) => Number(item.material_id) === Number(record.sourceItem.material_id)
            );

            const balanceAfter = Number(
                (record.balanceBefore - record.quantity).toFixed(3)
            );

            const sourceNewStatus =
                balanceAfter <= 0
                    ? TRACEABLE_ITEM_STATUS.CONSUMIDO
                    : TRACEABLE_ITEM_STATUS.DISPONIBLE;

            await record.sourceItem.update(
                {
                    quantity_current: balanceAfter,
                    status: sourceNewStatus,
                    updated_by: userId,
                },
                { transaction }
            );

            await db.ProcessPreparationInput.create(
                {
                    preparation_id: preparation.id,
                    formula_item_id: formulaItem?.id || null,
                    source_traceable_item_id: record.sourceItem.id,
                    source_qr_code_id: record.sourceQr.id,
                    material_id: record.sourceItem.material_id,
                    quantity: record.quantity,
                    unit: record.unit,
                    balance_before: record.balanceBefore,
                    balance_after: balanceAfter,
                },
                { transaction }
            );

            const sourceMovement = await db.TraceabilityMovement.create(
                {
                    traceable_item_id: record.sourceItem.id,
                    qr_code_id: record.sourceQr.id,
                    movement_type: TRACEABILITY_MOVEMENT_TYPE.PREPARACION_FORMULA,
                    from_area_id: fromAreaId,
                    to_area_id: toAreaId,
                    quantity: record.quantity,
                    unit: record.unit,
                    balance_after: balanceAfter,
                    reference_folio: preparation.folio,
                    notes:
                        notes ||
                        `Salida de material para preparación de fórmula ${formula.code}.`,
                    metadata: {
                        preparation_id: preparation.id,
                        formula_id: formula.id,
                        formula_code: formula.code,
                        destination_traceable_item_id: destinationTraceableItem.id,
                        destination_qr_code_id: destinationQr.id,
                    },
                    performed_by: userId,
                },
                { transaction }
            );

            await db.TraceabilityLink.create(
                {
                    parent_traceable_item_id: record.sourceItem.id,
                    child_traceable_item_id: destinationTraceableItem.id,
                    parent_qr_code_id: record.sourceQr.id,
                    child_qr_code_id: destinationQr.id,
                    link_type: TRACEABILITY_LINK_TYPE.PREPARACION_FORMULA,
                    quantity_used: record.quantity,
                    quantity_generated: totalQuantity,
                    scrap_quantity: 0,
                    unit: record.unit,
                    process_area_id: toAreaId,
                    notes: `Componente usado en preparación ${preparation.folio}.`,
                    metadata: {
                        preparation_id: preparation.id,
                        formula_id: formula.id,
                        formula_code: formula.code,
                        source_movement_id: sourceMovement.id,
                    },
                    created_by: userId,
                },
                { transaction }
            );

            if (balanceAfter <= 0) {
                await db.QrCode.update(
                    {
                        status: QR_STATUS.FINALIZADO,
                    },
                    {
                        where: {
                            id: record.sourceQr.id,
                        },
                        transaction,
                    }
                );
            }

            inputResults.push({
                source_qr: {
                    id: record.sourceQr.id,
                    code: record.sourceQr[qrCodeField],
                    status: balanceAfter <= 0 ? QR_STATUS.FINALIZADO : record.sourceQr.status,
                },
                source_traceable_item_id: record.sourceItem.id,
                material_id: record.sourceItem.material_id,
                quantity_used: record.quantity,
                unit: record.unit,
                balance_before: record.balanceBefore,
                balance_after: balanceAfter,
            });
        }

        const destinationMovement = await db.TraceabilityMovement.create(
            {
                traceable_item_id: destinationTraceableItem.id,
                qr_code_id: destinationQr.id,
                movement_type: TRACEABILITY_MOVEMENT_TYPE.PREPARACION_FORMULA,
                from_area_id: fromAreaId,
                to_area_id: toAreaId,
                quantity: totalQuantity,
                unit,
                balance_after: totalQuantity,
                reference_folio: preparation.folio,
                notes: notes || `Preparación transferida hacia ${formula.target_area?.name}.`,
                metadata: {
                    preparation_id: preparation.id,
                    formula_id: formula.id,
                    formula_code: formula.code,
                    movement_side: 'DESTINATION',
                },
                performed_by: userId,
            },
            { transaction }
        );

        await destinationAssignment.update(
            {
                status: QR_AREA_ASSIGNMENT_STATUS.CERRADA,
                released_at: new Date(),
                updated_by: userId,
            },
            { transaction }
        );

        await db.QrCode.update(
            {
                status: QR_STATUS.TRANSFERIDO,
            },
            {
                where: {
                    id: destinationQr.id,
                },
                transaction,
            }
        );

        const createdDestinationItem = await db.TraceableItem.findByPk(
            destinationTraceableItem.id,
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

        const result = {
            preparation: {
                id: preparation.id,
                folio: preparation.folio,
                status: preparation.status,
                formula: {
                    id: formula.id,
                    code: formula.code,
                    name: formula.name,
                    version: formula.version,
                },
                from_area_id: fromAreaId,
                to_area: {
                    id: formula.target_area.id,
                    code: formula.target_area.code,
                    name: formula.target_area.name,
                },
                total_quantity: preparation.total_quantity,
                unit: preparation.unit,
                prepared_at: preparation.prepared_at,
            },
            destination: {
                qr: {
                    ...buildQrDto(destinationQr),
                    status: QR_STATUS.TRANSFERIDO,
                },
                traceable_item: buildTraceableItemDto(createdDestinationItem),
                movement: {
                    id: destinationMovement.id,
                    movement_type: destinationMovement.movement_type,
                    quantity: destinationMovement.quantity,
                    unit: destinationMovement.unit,
                    balance_after: destinationMovement.balance_after,
                    performed_at: destinationMovement.performed_at,
                },
            },
            inputs: inputResults,
            next_recommended_action: {
                key: TRACEABILITY_ALLOWED_ACTION.RECEIVE_IN_AREA,
                label: 'Recibir preparación en área destino',
                description:
                    'Extrusión debe escanear el QR destino y confirmar la recepción física.',
                priority: 'primary',
            },
        };

        await auditService.createAuditLog({
            user,
            action: 'PREPARE_PROCESS_FORMULA',
            entityType: 'ProcessPreparation',
            entityId: preparation.id,
            module: 'Traceability',
            description: `Preparó fórmula ${formula.code} para ${formula.target_area?.name}.`,
            beforeData: null,
            afterData: result,
            metadata: {
                preparation_id: preparation.id,
                preparation_folio: preparation.folio,
                formula_id: formula.id,
                formula_code: formula.code,
                destination_qr_code_id: destinationQr.id,
                destination_traceable_item_id: destinationTraceableItem.id,
            },
            req,
            transaction,
        });

        return result;
    });
};


module.exports = { prepareProcessFormula };
