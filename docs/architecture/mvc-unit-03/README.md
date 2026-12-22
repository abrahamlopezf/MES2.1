# MVC-03 — Órdenes de consumo (avance parcial)

**Dictamen actual:** MVC-03 PARCIALMENTE INTEGRADA. Solo MVC-03A, lectura de listado, está integrada. No se intervino ninguna operación de escritura ni se inició MVC-04.

## Resultado MVC-03A

Se trasladó la construcción de filtros de GET /consumption-orders desde el controlador a ConsumptionOrderService.getOrdersForUser. Se preservan status, area_id, roles con visibilidad global/Almacén, resolución de área, Op.or, respuesta y error HTTP. No se cambiaron rutas, permisos, lógica FIFO, presentación, inventario ni transacciones.

Caracterización: 19/19 antes y después. Unitarias: 145/148 antes y 164/167 después, con los mismos tres fallos previos de Telares.

## Bloqueos

MVC-03B (creación), MVC-03C (estado/surtido/cancelación) y MVC-03D (notificaciones) involucran escrituras. La QA existente no es desechable; no hay evidencia suficiente de rollback, atomicidad ni concurrencia. Por eso no se prepararon ni integraron cambios de escritura. MVC-03E (validación integral) no está completa.

## Documentos

- BASELINE.md
- CONTROLLER_AND_USE_CASE_MAP.md
- TRANSACTION_BOUNDARIES.md
- IMPLEMENTATION_AND_VALIDATION.md
- TEST_EVIDENCE.md
- RECOVERY_MANIFEST.md
- INTEGRATION_REPORT.md
- MVC-04_PROPOSAL.md
- odc-mvc-03a.patch

No hubo pruebas con escritura, migraciones ni cambios de datos maestros u operativos. El índice Git permanece vacío.
