# MVC-02 — Manifiesto de recuperación

## Punto de recuperación inicial

Respaldo externo: `%TEMP%\traceflow-mvc02-recovery-20261203-1`.

Incluye copias puntuales de los dos archivos objetivo antes de MVC-02, copia de la versión concurrente WIP de `extrusion.service.js`, roadmap original, `git-status-before.txt`, `target-diff-before.patch` (diff del estado previo) y `hashes-before.json`. No contiene secretos.

Hashes de los objetivos iniciales:

- `extrusion.controller.js`: `CF241E15AF42FF90632AC9AA5F4629E7B63986B64FB2ED8D3B2E580AA57A193C`.
- `extrusion.service.js`: `C9B172896FE1C33AA3E5759D0B46BF6E85C47364CDBBC4D319975D5D8C697A63`.
- Roadmap: `9DB1B89762BA578B2F0FBD166FF3A93C9760465FB93FC333462500E03A581302`.

## Recuperación individual

No restaurar archivos completos ni aplicar el diff global. Si se demuestra una regresión atribuible a MVC-02, restaurar solo los hunks identificados de `getRacks`, el helper `findLatestOpenExtrusionShiftSession`, `getPtiRacksForCurrentShift` y el uso de helper en `getActiveExtrusionShiftSession`; conservar los demás hunks WIP actuales de `extrusion.service.js`. Eliminar la prueba nueva únicamente si la extracción se revierte. Revertir el párrafo MVC-02 del roadmap de manera puntual.

Antes de cualquier recuperación, volver a comparar los hashes y cambios actuales con este manifiesto. Si el servicio tuvo cambios posteriores, no aplicar copia completa: adaptar/revisar por hunks y repetir validaciones.

## Índice y Git

El índice estaba vacío y permanece vacío. No se ejecutaron `git add`, commit, push, reset, checkout, restore, stash ni clean. No se borraron archivos untracked. No se ejecutaron migraciones.

## Archivos MVC-02 finales

- `backend/src/modules/extrusion/extrusion.controller.js`
- `backend/src/modules/extrusion/extrusion.service.js` (hunks MVC-02 separados del WIP anterior)
- `backend/src/modules/extrusion/services/racksController.characterization.test.js`
- `docs/engineering-readiness/11_REFACTORING_ROADMAP.md`
- `docs/architecture/mvc-unit-02/*`

## Hashes finales

- `backend/src/modules/extrusion/extrusion.controller.js`: `505CDC9559BC70321D78555360AE40785487A14268452A02475882FEDB859E49`.
- `backend/src/modules/extrusion/extrusion.service.js`: `2B9141D97F8F0011A0616F4381AB0270AAB9EECEE53215087ED4D5F73EC8E922` (incluye los cambios concurrentes WIP que ya existían y los hunks MVC-02).
- `backend/src/modules/extrusion/services/racksController.characterization.test.js`: `9FA3F3DADD7F8BE002187857E33D0CCB298EF6D101CCDF66438035F15670E40D`.
- `docs/engineering-readiness/11_REFACTORING_ROADMAP.md`: `7C33AEFEDA4C5C4EAAC724BD376A625FFFFD5BF847B1DA1698289732E7DE3CF5`.

El hash físico final del controlador difiere del archivo del snapshot por normalización CRLF/LF del entorno Windows; la comparación con `--ignore-space-at-eol` no presenta diferencias y el diff Git registra únicamente las líneas de `getRacks` autorizadas.