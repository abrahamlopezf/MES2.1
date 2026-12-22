# MVC-03 — Informe de avance e integración

## Dictamen

MVC-03 PARCIALMENTE INTEGRADA. MVC-03A está integrada y validada para el listado/visibilidad de solo lectura. MVC-03B/C/D no iniciadas ni integradas porque requieren escrituras y no se dispone de una base QA desechable. MVC-03E (validación integral) no completa. MVC-04 solo propuesta.

## Implementación

Se trasladó la construcción de filtros RBAC de GET /consumption-orders a ConsumptionOrderService.getOrdersForUser. El controller delega y conserva respuesta/error. getOrders(filters), su query Sequelize, includes y orden quedan intactos. Se añadió caracterización.

Sin cambios a negocio, API, rutas, permisos, FIFO, equivalencias, presentaciones, cantidades, inventario, QR, estados, transacciones, notificaciones, modelos, datos o frontend.

## Aislamiento e integración

Snapshot worktree detached en el HEAD vigente y sincronizado con cambios no secretos. El parche se produjo desde respaldos puntuales. Se revalidaron hashes iniciales del controller/service antes de aplicar. git apply --check --ignore-space-change pasó; el check simple falló por CRLF/LF. No se usó fuerza ni --index. El reverse check pasa. El parche incluye solo controller, método del servicio y test.

## Validación

- Caracterización: 19/19 antes y después.
- Unitarias: 145/148 antes, 164/167 después. Los mismos tres fallos de Telares; cero nuevos.
- dev:check, security:check, db:verify:local, test:integrity: PASS antes y después.
- Master Data: 30 tablas, 2,972 filas, SHA-256 aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83.
- No se ejecutaron pruebas ODC/FIFO con escritura.
- Escaneo reproducible: 43 controllers, marcadores ORM en ODC y Scrap (2 archivos); MVC-03A solo quita Op del controller.

## Bloqueos

sistema_enterprise_test pasa dev:check pero no se ha demostrado que sea desechable con restauración aislada. No se ejecutaron tests de surtido ODC. Para MVC-03B/C/D se requiere QA descartable loopback, rol dedicado, esquema compatible, guardas Master Data y restauración. Mocks no certifican atomicidad, locks ni rollback PostgreSQL.

QA-ODC-PACK-001 sigue P1. No se alteró el comportamiento de lotes equivalentes legacy sin presentation_quantity.

## Estado final

- main, HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd; índice vacío.
- MVC-03A: integrada.
- MVC-03B: BLOCKED — creación y gestión escribe órdenes/QR.
- MVC-03C: BLOCKED — estado/surtido/cancelación modifica inventario, trazabilidad y estado transaccionalmente.
- MVC-03D: BLOCKED — persistencia/temporalidad de notificaciones requiere integración.
- MVC-03E: NOT COMPLETE.
- Scrap permanece como el otro controller con marcadores ORM; no se modificó.

No hubo commit/push/merge, migración, despliegue ni escritura de datos.
