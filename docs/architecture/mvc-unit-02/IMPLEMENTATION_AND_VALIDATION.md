# MVC-02 — Implementación y validación

## Comportamiento caracterizado

`GET /racks` se declara en `backend/src/modules/extrusion/extrusion.routes.js`, protegido por autenticación y `requireExtrusionAccess`. No tiene middleware `requireActiveShift` ni parámetros de selección de extrusora/área. Antes del cambio, `getRacks` consultaba `ExtrusionShiftSession.findOne` con `where: { status: 'ABIERTO' }`, orden descendente por `opened_at`; si el resultado tenía `handoff_ready_at`, pasaba `null` a `getPtiRacks`; en otro caso pasaba el `id`. Respondía `200 { success: true, data: racks }` y propagaba errores con `next(error)`. La consulta era de solo lectura.

El servicio `getPtiRacks` aplica sus propios includes y orden `rack_code ASC`, construye los campos de disponibilidad/custodia y no se alteró.

## Cambio mínimo

- Añadido `findLatestOpenExtrusionShiftSession({ include } = {})` en `extrusion.service.js`. Conserva el filtro, el orden y el `findOne`; `include` solo se propaga cuando lo solicita el consumidor existente.
- Añadido `getPtiRacksForCurrentShift()`: resuelve la misma sesión y llama al método preexistente con el mismo id o `null` según `handoff_ready_at`.
- `getRacks` ahora delega esa operación y conserva su `try/catch`, respuesta HTTP y `next(error)`.
- `getActiveExtrusionShiftSession` reutiliza el lookup, conservando su include de supervisor y su secuencia de consulta de horario, sesión y resumen.
- Añadida `racksController.characterization.test.js` con 9 pruebas que ejercitan la ruta/controlador, errores, sesión, relevo, lista de racks y barrera de autenticación.

No se añadieron modelos, repositorios, dependencias ni transacciones.

## Contratos conservados

Endpoint/método, middleware, permiso, ausencia de parámetros, modelo, `where`, orden, include de supervisor en la operación preexistente, criterio de sesión más reciente, rama `handoff_ready_at`, paso de `id | null`, lista y forma JSON, status 200 y propagación de errores con `next(error)`.

## Riesgos no corregidos

La selección de la sesión más reciente solo filtra `status = ABIERTO`; no filtra área ni extrusora. Esto es comportamiento actual confirmado y no se alteró. La coexistencia de varias sesiones abiertas podría hacer que la custodia dependa de `opened_at`; no se modificó ni certificó como regla funcional. Las sesiones candidatas y el relevo requieren una QA aislada para cobertura de integración.

La validación HTTP GET de solo lectura antes/después produjo el mismo status, cantidad de 19 racks y hash de respuesta. La prueba se ejecutó contra la base local protegida y no realizó escrituras. La extracción no cambia la consulta de racks.

## Validaciones posteriores

Ver [TEST_EVIDENCE.md](TEST_EVIDENCE.md). No se ejecutaron pruebas E2E que cambian datos operativos. La equivalencia de Extrusión se certifica para la operación de consulta caracterizada; no para el ciclo completo de turnos, custodia o QR-First.
