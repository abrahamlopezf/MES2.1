# Propuesta MVC-03 — `consumptionOrder.controller.js`

## Dictamen de alcance

No iniciar implementación hasta autorización expresa. El controlador tiene responsabilidades HTTP, política de acceso, transacciones, descifrado/normalización QR, notificaciones, consultas Sequelize y streaming de PDF mezcladas. El servicio existente también administra operaciones transaccionales y escrituras industriales. Una extracción única grande tendría riesgo alto de alterar atomicidad, notificaciones, inventario o contratos ODC. Se propone dividir MVC-03 en subunidades y caracterizar cada una.

## Inventario actual confirmado

Archivos principales:

- `backend/src/modules/warehouse/consumptionOrder.controller.js`
- `backend/src/modules/warehouse/consumptionOrder.service.js` (aprox. 1,019 líneas)
- `backend/src/modules/warehouse/warehouse.routes.js`
- `backend/src/modules/warehouse/warehouse.validator.js`
- `backend/src/modules/notifications/notification.service.js`
- `backend/src/modules/warehouse/printer/consumptionOrderPdf.js`

Rutas observadas:

- `POST /consumption-orders`: validador `consumptionOrderSchema`, controlador `createOrder`.
- `GET /consumption-orders`: `getOrders`.
- `GET /consumption-orders/:uuid`: `getOrderDetails`.
- `GET /consumption-orders/:uuid/print`: `printOrder`.
- `POST /consumption-orders/:uuid/scan-item`: roles `WAREHOUSEMAN`, `ADMIN_ALM`, `SUP_ALM`.
- `PUT /consumption-orders/:uuid/status`: mismos tres roles.
- `PUT /consumption-orders/:uuid/cancel`: roles `WAREHOUSEMAN`, `ADMIN_ALM`.

La definición de router aplica autenticación común; conservarla y todos los middleware de ruta.

## Responsabilidades/casos de riesgo comprobados

- `createOrder` abre transacción en el controlador y la pasa al servicio. El servicio también puede abrir transacción si no recibe una. El controlador hace commit antes de notificar por `Notification.bulkCreate`; ese aviso best-effort no forma parte de la transacción de creación.
- `scanItem` descifra sobres AGY o admite códigos crudos existentes, pasa el resultado al servicio con una transacción del controlador. El servicio bloquea orden, item y lote, descuenta inventario, registra movimientos/trazabilidad, maneja QR hijo/WIP y cambia el estado a surtida al completar. Propaga `transaction` a sus escrituras.
- `updateOrderStatus` abre transacción y llama el servicio con ella; `updateOrderStatus` guarda el estado, pero la ruta exacta de efectos necesita caracterización antes de mover la frontera.
- `cancelOrder` llama servicio sin pasar transacción. El servicio abre y confirma su propia transacción e inserta una notificación interna; el controlador además intenta una notificación best-effort a administradores tras el retorno. No consolidar ni eliminar ninguna sin contrato funcional.
- `getOrders` construye filtros de estado/área y alcance RBAC usando `Op.or` en el controlador antes de delegar al servicio.
- `getOrderDetails` y `printOrder` aplican `canAccessOrder`; responden 404 para ocultar órdenes fuera de alcance. El print transmite PDF y fija encabezados.
- `notifyAdmins` está importado en el controlador, pero no se observó su uso en el código revisado.
- La extracción SQL/ORM directa incluye `sequelize.transaction`, `Op`, `Notification`, `User` y `Role`; los dos endpoints de notificación consultan usuarios `ADMIN_ALM` y usan `bulkCreate`.

## Subunidades propuestas

### MVC-03A — Caracterización/contratos y política de lectura

Mapear los siete endpoints, contratos JSON/status, autorización por rol/área, filtros y casos de acceso oculto 404. Solo pruebas/mapeo, sin cambio de producción. Añadir tests unitarios con mocks para query shapes y middleware.

### MVC-03B — Lecturas y autorización de órdenes

Extraer la construcción de filtros/RBAC de `getOrders` a la operación de servicio existente; decidir si `canAccessOrder` es política de aplicación reutilizable o se mantiene controller-local tras medir consumidores. No cambiar los campos aceptados ni el alcance. Tests para admin global, almacén, solicitante, área, área nula, filtro status/area y 404.

### MVC-03C — Transacciones de create/status

Una operación por vez. Caracterizar transacción externa, commits/rollbacks y respuesta. Revisar primero las capacidades de auto-transacción que ya tiene `createOrder`; para `updateOrderStatus` comprobar todos los callers antes de decidir dónde vive la transacción. No eliminar ni duplicar transacciones en una misma ruta.

### MVC-03D — Surtido QR / inventario / genealogía

Unidad independiente de alto riesgo. Mantener descifrado AGY/código crudo, validación de QR, bloqueos `UPDATE`, FIFO, lote, cantidades, WIP, trazabilidad, QR hijo, estado de orden y propagación transaccional. No comenzar hasta disponer de QA descartable que pase íntegramente la compuerta Master Data y tests actuales de ODC.

### MVC-03E — Cancelación y notificaciones

Caracterizar el commit interno de `cancelOrder`, notificación interna transaccional y aviso posterior best-effort a ADMIN_ALM; analizar posible duplicidad funcional antes de moverla. No cambiar destinatarios, texto, cantidad ni atomicidad.

### MVC-03F — PDF

Mantener acceso 404, headers, nombre de archivo, tipo de contenido y streaming. Separar la presentación PDF únicamente si el contrato actual y el servicio lo justifican.

## Pruebas y bloqueos previos

- Inventariar y ejecutar tests existentes de ODC, FIFO, equivalencias de materiales, movimientos, QR, WIP y RBAC; caracterización HTTP para los siete endpoints.
- Pruebas sintéticas/mocks antes y después; pruebas de rollback, lock concurrente y deducción atómica solo en QA aislada.
- Verificar contratos de códigos HTTP y JSON, ocultamiento 404, notificaciones best-effort, PDF y middleware.
- Antes/después: `test:integrity`, `test:unit`, `security:check`, `dev:check`, `db:verify:local`, huella Master Data.
- Resolver o documentar `QA-ODC-PACK-001` y confirmar regla de materiales equivalentes antes de probar flujos que los consumen; no cambiar esas reglas mediante MVC.
- No usar `sistema_enterprise` para pruebas con escritura. No conectar a Neon/UAT/prod.

## Riesgo y secuencia

Riesgo global alto, con pico crítico en surtido QR/inventario por atomicidad, locks y genealogía. Orden sugerido: 03A (solo caracterización), 03B, 03C por endpoint, 03D aislada, 03E y 03F. Cada subunidad requiere aprobación explícita propia, diff pequeño y gate de rollback. El servicio existente se conserva como fachada; no se crea repositorio genérico ni se descompone todo el servicio.
