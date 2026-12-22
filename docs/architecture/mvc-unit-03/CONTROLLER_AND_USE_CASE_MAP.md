# Mapa de consumptionOrder.controller.js

La base de rutas es /api/warehouse. El router aplica autenticación global. El cambio concurrente de warehouse.routes.js que añadió SUP_ALM a scan-item y status se preservó.

| Método | Ruta y middleware | Tipo | Contrato/efecto actual |
|---|---|---|---|
| createOrder | POST /consumption-orders; consumptionOrderSchema | Escritura, transaccional, efectos secundarios | Valida alcance de área; inicia transacción antes del try; invoca servicio; commit; notificación best-effort a ADMIN_ALM después del commit; status 201. Área no permitida 403; error 400. |
| getOrders | GET /consumption-orders; autenticación global | Consulta/RBAC | Filtros status y area_id; usuarios no globales ven órdenes propias o de su área. Servicio consulta requester/resolver/area y ordena created_at DESC. HTTP implícito 200; error 500. MVC-03A mueve el armado de filtros al servicio. |
| getOrderDetails | GET /consumption-orders/:uuid | Consulta y autorización | Detalle; 404 si no existe o no es accesible; JSON; error 500. El servicio prepara presentación virtual FIFO para filas legacy, admin_alm y QR cifrado; no se observaron escrituras en GET. |
| printOrder | GET /consumption-orders/:uuid/print | Consulta + PDF | Mismo 404 de ocultamiento; encabezados Content-Type/Disposition y streaming PDF; error genérico 500. |
| scanItem | POST /consumption-orders/:uuid/scan-item; WAREHOUSEMAN, ADMIN_ALM, SUP_ALM en ruta vigente | Escritura transaccional | QR requerido, descifrado AGY o código crudo; servicio de surtido; commit; rollback/error 400. El servicio bloquea entidades y cambia inventario/trazabilidad. |
| updateOrderStatus | PUT /consumption-orders/:uuid/status; mismos roles de scanItem | Escritura transaccional | Servicio actualiza estado; PREPARANDO asegura QR hijos; los estados indicados setean resolved_by/resolved_at. Commit JSON; rollback/error 400. |
| cancelOrder | PUT /consumption-orders/:uuid/cancel; WAREHOUSEMAN, ADMIN_ALM | Escritura transaccional + notificaciones | Motivo obligatorio; servicio revoca QR hijo, cancela orden y notifica al solicitante dentro de su transacción; el controller notifica admins best-effort luego del commit. Error 400. |

## Acceso ORM y dependencias

Antes de MVC-03A el controller importaba sequelize para transacciones manuales y Op para scope del listado, además de requerir Notification/User/Role en notificaciones. notifyAdmins estaba importado sin uso visible. Tras MVC-03A se eliminó Op del controller; permanecen sequelize.transaction y ORM dinámico en operaciones de escritura. El controlador no está completamente desacoplado.

El servicio ya implementaba getOrders(filters): findAll con includes de requester, resolver y requesting_area, orden created_at DESC. Se conserva y no se añadió repositorio.

## Consumidores

ConsumptionOrdersPage consulta /warehouse/consumption-orders con filtros status/area_id; AreaInventoryPage usa area_id. Detalle, creación y PDF usan endpoints correspondientes. No hubo cambios frontend ni payloads.
