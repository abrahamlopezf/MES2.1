# MVC-02 — Informe de integración

## Dictamen

**MVC-02 INTEGRADA CON RESTRICCIONES NO BLOQUEANTES.** La consulta directa del controlador se trasladó al servicio, el contrato HTTP se conserva y no se detectaron regresiones nuevas. Quedan pendientes pruebas E2E con turnos/racks sobre una QA descartable y los tres fallos preexistentes de Telares.

## Estado inicial y estrategia

- Rama `main`, HEAD `58bc65eb4c6a9c446472b25befc28607ae19a0cd`, índice vacío.
- Antes de esta intervención había 29 archivos rastreados modificados y 10 no rastreados. La mayoría son trabajo funcional concurrente ajeno a MVC-02 y se preservó.
- El controlador de Extrusión estaba limpio; `extrusion.service.js` ya tenía WIP concurrente de equivalencias/WIP. Se registró su hash y se produjo un parche comparando contra esa versión exacta, no contra HEAD.
- Snapshot separado, mismo HEAD más copias del workspace vigente y dependencias locales; no secretos ni `.env` copiados.
- La reconstrucción fue necesaria porque el diff global previo tropezó con un PDF modificado. No se forzó el parche ni se tocó ese PDF.

## Integración

`git apply --check` sin opciones no aplicó por diferencias de finales de línea en Windows. `git apply --check --ignore-space-change` pasó; antes de aplicar se revalidaron los hashes objetivo. El parche puntual se aplicó sin `--index`, sin opciones de fuerza y sin tocar el índice. El único aviso fue whitespace asociado a finales de línea del parche; no cambió el contenido del archivo. Las pruebas posteriores pasaron para la unidad.

## Archivos propios de MVC-02

1. `backend/src/modules/extrusion/extrusion.controller.js`
2. `backend/src/modules/extrusion/extrusion.service.js` (solo los hunks descritos; preserva el WIP existente)
3. `backend/src/modules/extrusion/services/racksController.characterization.test.js` (nuevo)
4. `docs/engineering-readiness/11_REFACTORING_ROADMAP.md`
5. Los ocho entregables en esta carpeta.

No se modificaron rutas, frontend, modelos, base de datos ni lockfiles.

## Contrato preservado

`GET /racks`, autenticación y acceso Extrusión, consulta de `ExtrusionShiftSession` por estado `ABIERTO` con orden `opened_at DESC`, rama de `handoff_ready_at`, paso del id o null a `getPtiRacks`, respuesta `200 { success, data }`, y propagación de errores a `next(error)`. La llamada a racks continúa secuencial.

## Resultados

- Caracterización: 9/9 antes y después.
- Unitarias: 136/139 antes; 145/148 después. Los mismos tres fallos de Telares; nueve pruebas nuevas aprobadas.
- `security:check`, `dev:check`, `db:verify:local`, `test:integrity`: PASS antes y después.
- Master Data: 30 tablas, 2,972 registros, hash sin cambios `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83`.
- Consulta GET local antes/después: mismo HTTP 200, 19 racks y hash de respuesta.
- E2E con escritura: no ejecutado; falta instancia QA aislada/desechable. No se alteraron turnos, racks ni mezclas.
- Imports y carga: sin fallos observados; caracterización monta la ruta HTTP protegida.

## Inventario reproducible de ORM en controladores

Se enumeraron `backend/src/**/*controller.js` con `rg --files` (43 archivos) y se buscaron imports/referencias a `database/models`, `sequelize`, `Op` y `.transaction(`. Después de MVC-02 se observaron marcadores en `consumptionOrder.controller.js` y `scrap.controller.js`; el controlador de Extrusión ya no tiene acceso directo en su flujo de racks. El conteo es estático por marcadores y no afirma que toda referencia sea consulta ejecutada. No se encontraron otros controladores con esos patrones en este escaneo.

## QA-WH-CONSUMPTION-SEQUENCE-001

Permanece fuera de alcance: `count + 1` puede colisionar concurrentemente y reutilizar folios si hay eliminaciones; no se añade secuencia, lock, índice, cambio de algoritmo ni migración en MVC-02.

## Estado final

HEAD continúa igual, índice vacío y cambios concurrentes preservados. No hubo commit, push, despliegue, migración ni escritura de datos operativos. La huella de Master Data no cambió. MVC-03 no se implementó; ver [MVC-03_PROPOSAL.md](MVC-03_PROPOSAL.md).

## Huellas y diff

Hashes finales: controller `505CDC9559BC70321D78555360AE40785487A14268452A02475882FEDB859E49`; service `2B9141D97F8F0011A0616F4381AB0270AAB9EECEE53215087ED4D5F73EC8E922`; test `9FA3F3DADD7F8BE002187857E33D0CCB298EF6D101CCDF66438035F15670E40D`; roadmap `7C33AEFEDA4C5C4EAAC724BD376A625FFFFD5BF847B1DA1698289732E7DE3CF5`. El hash de servicio incluye WIP concurrente preexistente; la revisión del diff MVC-02 se cotejó aparte contra el backup de esa versión. El hash físico del controlador difiere del snapshot por finales de línea Windows; la comparación ignorando EOL coincide.

El parche almacenado contiene solo el controlador, los hunks MVC-02 del servicio y la prueba. `git apply --reverse --check --ignore-space-change` pasó sobre el árbol integrado; el índice continúa vacío.