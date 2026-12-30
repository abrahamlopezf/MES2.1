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

const QR_STATUS = {
    GENERADO: 'GENERADO',
    DISPONIBLE: 'DISPONIBLE',
    EN_USO: 'EN_USO',
    TRANSFERIDO: 'TRANSFERIDO',
    FINALIZADO: 'FINALIZADO',
    CANCELADO: 'CANCELADO',
    DANADO: 'DANADO',
};

const getQrCodeFieldName = () => {
    const attributes = db.QrCode?.rawAttributes || {};

    const candidate = ['qr_code', 'code', 'value'].find((field) => attributes[field]);

    if (!candidate) {
        throw new Error(
            'No se encontró el campo del código QR en el modelo QrCode. Revisa si se llama qr_code, code o value.'
        );
    }

    return candidate;
};

const getQrDisplayValue = (qr) => {
    if (!qr) return null;

    return qr.qr_code || qr.code || qr.value || qr.id;
};

const toNumber = (value) => {
    const numberValue = Number(value);

    return Number.isNaN(numberValue) ? 0 : numberValue;
};

const getUserRoleName = (user) => {
    return (
        user?.role?.code ||
        user?.role?.name ||
        user?.role_name ||
        user?.role ||
        user?.type_user?.name ||
        user?.user_type ||
        ''
    ).toString().toUpperCase();
};

const getUserAreaId = (user) => {
    return (
        user?.area_id ||
        user?.area?.id ||
        user?.assigned_area_id ||
        user?.current_area_id ||
        null
    );
};

const isPrivilegedUser = (user) => {
    const roleName = getUserRoleName(user);

    return ['SUPERADMIN', 'ADMIN', 'ADMIN_GRAL', 'ADMIN_GENERAL'].includes(roleName);
};

const mapAction = (key, label, description, priority = 'secondary') => ({
    key,
    label,
    description,
    priority,
});

const getBaseAccessContext = ({ user, assignment, traceableItem }) => {
    const userAreaId = getUserAreaId(user);
    const privileged = isPrivilegedUser(user);

    const assignedAreaId = assignment?.area_id || null;
    const currentAreaId = traceableItem?.current_area_id || null;

    const belongsToAssignedArea =
        userAreaId && assignedAreaId && Number(userAreaId) === Number(assignedAreaId);

    const belongsToCurrentArea =
        userAreaId && currentAreaId && Number(userAreaId) === Number(currentAreaId);

    const allowedByArea =
        privileged ||
        belongsToAssignedArea ||
        belongsToCurrentArea ||
        (!assignedAreaId && !currentAreaId);
    const directExtrusionRoute = String(traceableItem?.metadata?.destination_route || '').toUpperCase();
    const routeRestricted = ['CORTE_BANDA', 'CORTE_CINTA', 'ALMACEN', 'VENTA'].includes(directExtrusionRoute);

    return {
        user_area_id: userAreaId,
        privileged,
        assigned_area_id: assignedAreaId,
        current_area_id: currentAreaId,
        allowed_by_area: Boolean(allowedByArea && !routeRestricted),
        restricted_destination_route: routeRestricted ? directExtrusionRoute : null,
    };
};

const getAllowedActions = ({ qr, assignment, traceableItem, user }) => {
    const actions = [];
    const qrStatus = qr?.status;
    const access = getBaseAccessContext({ user, assignment, traceableItem });

    if (!access.allowed_by_area) {
        return {
            access,
            actions: [
                mapAction(
                    TRACEABILITY_ALLOWED_ACTION.VIEW_DETAIL,
                    'Ver detalle',
                    'Puedes consultar el QR, pero no operarlo porque pertenece a otra área.'
                ),
            ],
            warning:
                'Este QR no pertenece a tu área actual. Solo puedes consultarlo.',
        };
    }

    actions.push(
        mapAction(
            TRACEABILITY_ALLOWED_ACTION.VIEW_DETAIL,
            'Ver detalle',
            'Consultar información general del QR y su trazabilidad.'
        )
    );

    actions.push(
        mapAction(
            TRACEABILITY_ALLOWED_ACTION.VIEW_HISTORY,
            'Ver historial',
            'Consultar movimientos registrados para este QR.'
        )
    );

    if ([QR_STATUS.CANCELADO, QR_STATUS.DANADO, QR_STATUS.FINALIZADO].includes(qrStatus)) {
        return {
            access,
            actions,
            warning: `Este QR está en estado ${qrStatus}; no permite operaciones nuevas.`,
        };
    }

    if (!traceableItem) {
        if (qrStatus === QR_STATUS.DISPONIBLE || qrStatus === QR_STATUS.GENERADO) {
            if (assignment?.area_id) {
                actions.unshift(
                    mapAction(
                        TRACEABILITY_ALLOWED_ACTION.REGISTER_RAW_MATERIAL_ENTRY,
                        'Registrar entrada de materia prima',
                        'Vincular este QR con material recibido en almacén.',
                        'primary'
                    )
                );
            }

            if (access.privileged && !assignment?.area_id) {
                actions.unshift(
                    mapAction(
                        TRACEABILITY_ALLOWED_ACTION.ASSIGN_QR_TO_AREA,
                        'Asignar QR a área',
                        'Entregar este QR a un área operativa.',
                        'primary'
                    )
                );
            }

            if (access.privileged && assignment?.area_id) {
                actions.push(
                    mapAction(
                        TRACEABILITY_ALLOWED_ACTION.ASSIGN_QR_TO_AREA,
                        'Reasignar QR a otra área',
                        'Cambiar este QR a otra área operativa antes de utilizarlo.'
                    )
                );
            }

            actions.push(
                mapAction(
                    TRACEABILITY_ALLOWED_ACTION.MARK_QR_DAMAGED,
                    'Marcar QR dañado',
                    'Indicar que la etiqueta no puede utilizarse.'
                )
            );

            actions.push(
                mapAction(
                    TRACEABILITY_ALLOWED_ACTION.CANCEL_QR,
                    'Cancelar QR',
                    'Cancelar este QR para que no sea usado.'
                )
            );
        }

        return {
            access,
            actions,
            warning: assignment?.area_id
                ? null
                : 'Este QR aún no tiene área asignada.',
        };
    }

    const itemType = traceableItem.item_type;
    const itemStatus = traceableItem.status;
    const quantityCurrent = toNumber(traceableItem.quantity_current);

    if (quantityCurrent <= 0 || itemStatus === TRACEABLE_ITEM_STATUS.CONSUMIDO) {
        return {
            access,
            actions,
            warning: 'Esta unidad trazable ya no tiene cantidad disponible para operar.',
        };
    }

    if (itemStatus === TRACEABLE_ITEM_STATUS.TRANSFERIDO) {
        actions.unshift(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.RECEIVE_IN_AREA,
                'Recibir en área destino',
                'Confirmar recepción física de este QR en tu área.',
                'primary'
            )
        );

        return {
            access,
            actions,
            warning: null,
        };
    }

    if (itemStatus === TRACEABLE_ITEM_STATUS.EN_PROCESO) {
        actions.unshift(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.GENERATE_INTERMEDIATE_PRODUCT,
                'Registrar salida de proceso',
                'Registrar producto intermedio generado por la corrida.',
                'primary'
            )
        );

        actions.push(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.REGISTER_SCRAP,
                'Registrar merma',
                'Registrar merma asociada al proceso en curso.'
            )
        );

        return {
            access,
            actions,
            warning: null,
        };
    }

    if (itemType === TRACEABLE_ITEM_TYPE.RAW_MATERIAL_LOT) {
        actions.unshift(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.TRANSFER_TO_AREA,
                'Enviar a proceso',
                'Transferir una cantidad de materia prima a otra área.',
                'primary'
            )
        );

        actions.push(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.SPLIT_TRACEABLE_ITEM,
                'Dividir lote',
                'Crear un nuevo QR hijo con parte de la cantidad disponible.'
            )
        );

        actions.push(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.ADJUST_QUANTITY,
                'Ajustar cantidad',
                'Registrar ajuste autorizado de inventario físico.'
            )
        );
    }

    if (itemType === TRACEABLE_ITEM_TYPE.PROCESS_INPUT) {
        actions.unshift(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.CONSUME_IN_PROCESS,
                'Consumir en proceso',
                'Registrar consumo de material dentro del área.',
                'primary'
            )
        );

        actions.push(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.GENERATE_INTERMEDIATE_PRODUCT,
                'Generar producto intermedio',
                'Crear QR hijo para la salida productiva del proceso.'
            )
        );

        actions.push(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.REGISTER_SCRAP,
                'Registrar merma',
                'Crear QR o registro de merma asociado al proceso.'
            )
        );
    }

    if (itemType === TRACEABLE_ITEM_TYPE.PREPARED_MIX) {
        actions.unshift(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.CONSUME_IN_PROCESS,
                'Iniciar mezcla/proceso',
                'Usar esta preparación como entrada del proceso de Extrusión.',
                'primary'
            )
        );

        actions.push(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.REGISTER_SCRAP,
                'Registrar merma',
                'Registrar merma asociada a esta preparación.'
            )
        );
    }

    if (itemType === TRACEABLE_ITEM_TYPE.INTERMEDIATE_PRODUCT) {
        actions.unshift(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.TRANSFER_TO_AREA,
                'Transferir a siguiente área',
                'Mover este producto intermedio al siguiente proceso.',
                'primary'
            )
        );

        actions.push(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.CONSUME_IN_PROCESS,
                'Procesar',
                'Usar este producto intermedio como entrada del proceso actual.'
            )
        );
    }

    if (itemType === TRACEABLE_ITEM_TYPE.SCRAP) {
        actions.push(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.FINALIZE_ITEM,
                'Finalizar merma',
                'Cerrar el registro de merma cuando ya no tendrá movimientos.'
            )
        );
    }

    if (itemType === TRACEABLE_ITEM_TYPE.FINISHED_PRODUCT) {
        actions.unshift(
            mapAction(
                TRACEABILITY_ALLOWED_ACTION.TRANSFER_TO_AREA,
                'Enviar a embarque',
                'Mover producto terminado hacia embarque.',
                'primary'
            )
        );
    }

    return {
        access,
        actions,
        warning: null,
    };
};

const buildQrDto = (qr) => {
    if (!qr) return null;

    return {
        id: qr.id,
        code: getQrDisplayValue(qr),
        status: qr.status,
        batch_id: qr.qr_batch_id || qr.batch_id || null,
        created_at: qr.created_at || qr.createdAt || null,
        updated_at: qr.updated_at || qr.updatedAt || null,
    };
};

const buildAreaDto = (area) => {
    if (!area) return null;

    return {
        id: area.id,
        code: area.code || null,
        name: area.name,
        is_active: area.is_active,
    };
};

const buildMaterialDto = (material) => {
    if (!material) return null;

    return {
        id: material.id,
        code: material.internal_code || material.code,
        name: material.name,
        material_type: material.material_type,
        default_unit: material.default_unit,
        is_active: material.is_active,
    };
};

const buildTraceableItemDto = (item) => {
    if (!item) return null;

    return {
        id: item.id,
        qr_code_id: item.qr_code_id,
        item_type: item.item_type,
        material_id: item.material_id,
        material: buildMaterialDto(item.material),
        product_name: item.product_name,
        origin_area: buildAreaDto(item.origin_area),
        current_area: buildAreaDto(item.current_area),
        quantity_initial: item.quantity_initial,
        quantity_current: item.quantity_current,
        unit: item.unit,
        status: item.status,
        reference_folio: item.reference_folio,
        supplier_lot: item.supplier_lot,
        supplier_reference: item.supplier_reference,
        location: item.location,
        metadata: item.metadata || {},
        notes: item.notes,
        created_at: item.created_at || item.createdAt || null,
        updated_at: item.updated_at || item.updatedAt || null,
    };
};


const calculateIntermediateStockStatus = ({
    quantityPrimary,
    minStockPrimary,
    maxStockPrimary,
}) => {
    const quantity = toNumber(quantityPrimary);
    const min = toNumber(minStockPrimary);
    const max =
        maxStockPrimary === null || maxStockPrimary === undefined
            ? null
            : toNumber(maxStockPrimary);

    if (min > 0 && quantity <= min) {
        return 'BAJO_MINIMO';
    }

    if (max !== null && max > 0 && quantity >= max) {
        return 'SOBRE_MAXIMO';
    }

    return 'OK';
};


module.exports = {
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
};
