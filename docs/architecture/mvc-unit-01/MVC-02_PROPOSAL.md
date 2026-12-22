# Propuesta técnica MVC-02 — Extrusión / consulta de turno para racks

**Estado:** propuesta, sin cambios implementados. Su ejecución requiere autorización expresa.

## Comportamiento observado

- Ruta: `GET /racks` en `backend/src/modules/extrusion/extrusion.routes.js:169`, controlador `getRacks`.
- El controlador consulta `ExtrusionShiftSession.findOne` con `{ status: 'ABIERTO' }`, orden `opened_at DESC` (`extrusion.controller.js:245-249`).
- Si no hay turno, o el último turno abierto tiene `handoff_ready_at`, pasa `null` a `extrusionService.getPtiRacks`; en los demás casos pasa `activeShift.id`.
- El servicio mapea `available_for_active_shift` y `locked_until_shift_close` a partir del id/custodia (`extrusion.service.js:4024-4043`). La respuesta es HTTP 200 `{ success: true, data: racks }`; los errores se pasan a `next(error)`.
- `/racks` no incluye `requireActiveShift()` en su ruta; conservar ese hecho. El router/stack global debe verificarse al abrir la futura unidad antes de concluir el contrato RBAC.
- `requireActiveShift()` en `extrusion.routes.js:115-140` tiene semántica adicional (owner, relevo, expiración, enriquecimiento de req.body) y no debe reutilizarse para esta consulta GET: alteraría comportamiento.

## Propuesta mínima

Mover la resolución exacta de sesión dentro del servicio de Extrusión, que ya es responsable de la consulta de racks, evitando ORM en controller. Preferencia: un método de aplicación pequeño que encapsule “resolver el id de turno que afecta disponibilidad de racks” y que el controller use antes de `getPtiRacks`, salvo que al inspeccionar consumidores resulte más claro añadir un método de servicio `getRacksForCurrentShift()` que mantenga consulta y listado coordinados. No llamar ciegamente a `getActiveExtrusionShiftSession()`: puede incluir enriquecimiento de agenda/resumen y tener filtros/semántica distintos.

No cambiar status, orden, fallback null, lógica handoff, disponibilidad, shape JSON, endpoint, RBAC, custodia, WIP, mezclas, turnos ni cálculos. No tocar el servicio industrial grande fuera de esta extracción puntual.

## Consumidores y dependencias a mapear antes del cambio

Frontend/API client de racks, `getPtiRacks`, modelos `ExtrusionShiftSession`/`PtiRack`, asociaciones y middleware global de Extrusión. Verificar si otros controladores llaman a `getRacks` y si el método de servicio es consumido en otras rutas. La consulta recibe no parámetros del request; el servicio hoy recibe id de sesión opcional.

## Caracterización requerida

1. Sin sesión abierta: servicio recibe `null`, conserva la lista y estados de disponibilidad correspondientes.
2. Una sesión abierta sin relevo: recibe su id.
3. Varias sesiones abiertas: selecciona la de `opened_at DESC`.
4. Sesión abierta con `handoff_ready_at`: recibe `null`.
5. Respuesta 200 y estructura `{success,data}` sin transformación.
6. Error ORM: llega a `next(error)` y no se cambia status/payload.
7. Acceso sin permiso/autenticación según middleware global: mismo status/contrato actual.
8. Comportamiento de custodia/racks permanece en getPtiRacks; mocks deterministas, sin DB ni cambios a mezclas/WIP.

## Riesgos y compuertas

El filtro del turno abierto puede reflejar una regla de relevo/custodia. Cambiar a la sesión “actual”, quitar `handoff_ready_at` o sustituirla por `requireActiveShift()` puede liberar o bloquear racks incorrectamente. Antes de editar, documentar el estado actual, obtener consumidores y probar baseline. Si falta certeza de la regla operational de handoff, detener y pedir definición funcional. Solo una operación por cambio; sin crear un repositorio o interfaz genérica.

Pruebas posteriores: caracterización, suites de Extrusión y Almacén, contratos/rutas, imports/load, aislamiento/security e integridad de Master Data si existe conexión DB. No ejecutar escrituras operativas ni migraciones.
