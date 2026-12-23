# MVC-03 — Fronteras transaccionales previas

Las llamadas de escritura no se modificaron. sequelize.transaction() no pasa isolationLevel explícito; verificar el valor efectivo antes de pruebas concurrentes. No se ejecutaron pruebas PostgreSQL con escritura.

## POST /consumption-orders

1. El controller abre transacción manual antes del try.
2. Valida usuario/área; si falla, rollback y 403.
3. Llama createOrder(data, t).
4. Servicio: cuenta para order_number; crea orden; consulta área; encuentra/crea QR batch; itera materiales y equivalencias; consulta lotes FIFO; planifica presentaciones; crea QR hijos reservados cuando aplica; crea ítems; crea QR de la orden y la enlaza.
5. Controller hace commit.
6. Después del commit consulta admins ADMIN_ALM y hace Notification.bulkCreate best-effort; falla sin revertir la orden.
7. Respuesta 201; errores principales rollback/400.

createOrder puede abrir su propia transacción si otro caller no pasa una; el endpoint actual sí pasa la transacción externa.

## POST /consumption-orders/:uuid/scan-item

1. Controller abre transacción manual, valida QR y descifra AGY si aplica.
2. Llama scanFulfillmentItem(uuid, qr, user, t).
3. Servicio usa locks UPDATE sobre orden, ítem y lote; modifica cantidades/inventario; registra movimientos/relaciones de trazabilidad y QR hijo/WIP según flujo; al completar cambia la orden a SURTIDA dentro de la misma transacción.
4. Commit y JSON; error rollback y HTTP 400.

El servicio tiene fallback de transacción propia si se llama sin t. No probar cambios de saldo contra QA persistente.

## PUT /consumption-orders/:uuid/status

Controller abre transacción; pasa t al servicio. PREPARANDO puede crear QR hijos. El servicio guarda estado/resolved_by/resolved_at dentro de t. Commit JSON; error rollback/400. El findOne no muestra lock explícito; no añadir locks durante MVC.

## PUT /consumption-orders/:uuid/cancel

Controller llama servicio sin t. El servicio abre transacción propia, consulta orden/items, invalida QR hijo, actualiza estado/notas/resolución, crea notificación al solicitante dentro de t, commit; rollback ante error. Luego el controller intenta notificar admins best-effort fuera de t y responde JSON. No consolidar notificaciones ni cambiar destinatarios.

## Consultas

getOrders es lectura sin transacción. getOrderDetails puede recibir transaction en llamadas desde surtido y pasa esa opción a lecturas; en GET se llama sin transacción. printOrder obtiene detalle y emite PDF. MVC-03A no cambia estos flujos.

## Riesgos previos, no corregidos

- createOrder calcula número con count + 1. Posible colisión bajo concurrencia; falta comprobar constraint único para determinar efecto exacto.
- updateOrderStatus lee sin lock explícito visible.
- En create, aviso a admins no es atómico con la orden. En cancel, aviso al solicitante sí participa y el aviso de admins es posterior.
- QA-ODC-PACK-001 mantiene discrepancia FIFO/equivalencia/presentación sin decisión funcional confirmada.

## Gate de escrituras

La QA local sistema_enterprise_test pasa dev:check, pero no se confirmó como instancia desechable con restauración aislada. No se ejecutó el test local que surte ODC/FIFO. Antes de MVC-03B/C/D se requiere instancia desechable loopback, rol dedicado, esquema compatible, guardas Master Data completas y capacidad de restaurar. Los mocks no certifican atomicidad, locks ni rollback.
