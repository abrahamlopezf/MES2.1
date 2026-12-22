# MVC-01 — implementación y validación integrada

**Estado:** MVC-01 INTEGRADA CON RESTRICCIONES  
**Riesgo funcional pendiente:** `QA-WH-CONSUMPTION-SEQUENCE-001`

## Comportamiento preservado

La consulta usa fecha local de JavaScript, prefijo `VAL-MNL-YYYYMM-`, `MaterialConsumption.count` filtrado con `order_number LIKE '<prefijo>%'`, y folio `count + 1` con relleno mínimo de tres dígitos. El controlador conserva `try/catch`, HTTP 200, `{ success: true, order_number }` y `next(error)`. Ruta, middleware/permisos, tipos de dato y endpoint no cambiaron.

El servicio existente `warehouse.service.js` es la capa natural para esta operación: ya concentra casos de aplicación de Almacén y el cambio no requiere nuevo módulo, repositorio o abstracción.

## Archivos de código de la unidad

- `backend/src/modules/warehouse/warehouse.controller.js`: sustituye la consulta ORM inline por llamada al servicio.
- `backend/src/modules/warehouse/warehouse.service.js`: importa el modelo existente y expone `getNextConsumptionOrderNumber` con consulta/cálculo idénticos.
- `backend/src/modules/warehouse/warehouse.controller.consumption-number.test.js`: cubre filtro/prefijo y respuesta vacía, `count + 1`/padding, y propagación de errores usando mocks.

No se cambiaron rutas, RBAC, modelos, asociaciones, schema, migraciones, datos, frontend, scripts ni dependencias.

## Resultados post-integración

| Validación | Resultado |
|---|---|
| Caracterización nueva | PASS 3/3 |
| Suite focalizada `src/modules/warehouse/*.test.js` | PASS 6/6; selección ampliada Almacén 13/13 |
| `envIsolationGuard.test.js` | PASS 10/10 |
| `npm run test:unit` | FAIL 3/139; 136 PASS. Los tres fallos son de Telares y ya estaban en baseline. La prueba QR que falló en baseline pasó en esta corrida. |
| `security:check` | PASS; 13,310 archivos, 0 hallazgos |
| `dev:check` | PASS; PostgreSQL local DEV y QA, 163/164 migraciones reportadas por el check; master data parity 2,972 filas/hash idéntico |
| `db:verify:local` | PASS; 641 materiales activos; validación solo lectura |
| `test:integrity` | PASS; 2,972 filas/30 tablas, SHA-256 idéntico al baseline |
| Carga de controller y rutas | PASS |
| `git apply --check` en árbol principal actual | PASS antes de integrar |
| `git diff --check` | Sin errores en los archivos de MVC-01; advierte trailing whitespace en dos líneas preexistentes de `backend/src/shared/security/accessRules.js` y avisos CRLF en archivos concurrentes |
| Índice / commit / migraciones / escrituras | Índice vacío; no hubo commit, migración ni escritura de datos |

No se declara aprobada certificación funcional completa mientras la suite incluya fallos previos de Telares.

## Riesgo de concurrencia — `QA-WH-CONSUMPTION-SEQUENCE-001`

Confirmado y pendiente por alcance. Dos GET concurrentes pueden observar el mismo count y devolver el mismo folio. El borrado de filas puede provocar reutilización. Esta extracción no añade restricción única, lock o mecanismo de secuencia. Posibles soluciones (secuencia/contador transaccional/índice único y estrategia de conflicto) requieren diseño y aprobación funcional/schema independientes. Pruebas futuras: solicitudes concurrentes, colisión, eliminación, compatibilidad con datos históricos y contrato del cliente.

## Inventario estático de ORM al cierre

Se repitió la misma búsqueda estática sobre los 43 archivos `*.controller.js` bajo `backend/src/modules`, con marcadores `database/models`, `sequelize` y `Op.`. Se encontraron 3 controladores: `extrusion/extrusion.controller.js`, `warehouse/consumptionOrder.controller.js` y `scrap/scrap.controller.js`. Es un inventario por coincidencias de texto reproducible, no una certificación semántica de cada acceso ORM. MVC-01 elimina el acceso de la operación extraída en Almacén; no intervino los otros controladores enlistados.


