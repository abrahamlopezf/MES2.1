# MVC-02 — Línea base

Fecha de ejecución: 3 de diciembre de 2026 (hora local del cliente).

## Repositorio principal antes de integrar

- Rama: `main`.
- HEAD: `58bc65eb4c6a9c446472b25befc28607ae19a0cd`.
- Índice: vacío; no se modificó durante la unidad.
- Estado: 29 rutas rastreadas modificadas y 10 rutas no rastreadas antes de MVC-02, todas ajenas a esta unidad. Entre ellas ya estaba modificado `backend/src/modules/extrusion/extrusion.service.js` por trabajo concurrente sobre WIP/equivalencias.
- `extrusion.controller.js` estaba limpio antes de la unidad. El servicio estaba modificado; se capturó su hash exacto y se usó esa versión como base de integración.
- No se copiaron secretos ni archivos `.env` al snapshot. Las dependencias disponibles se reutilizaron desde el `node_modules` local; no se actualizaron lockfiles ni instalaron paquetes.

## Aislamiento

Se preparó un worktree Git local separado, en detached HEAD del mismo commit, y se sincronizaron por copia los cambios rastreados y no rastreados existentes para reproducir el estado funcional vigente. Código relevante, documentación funcional, rutas y configuraciones fueron cotejados por SHA-256. La extracción se desarrolló y caracterizó ahí antes de generar el parche específico.

No se repitió la investigación histórica de la copia defectuosa. El snapshot final tenía metadatos Git y dependencias disponibles, permitía pruebas y generaba diff. La reconstrucción se hizo porque el diff global anterior no aplicaba limpiamente a un PDF concurrente; no se forzó ni descartó ese archivo.

## Hashes iniciales de archivos objetivo

- `backend/src/modules/extrusion/extrusion.controller.js`: `CF241E15AF42FF90632AC9AA5F4629E7B63986B64FB2ED8D3B2E580AA57A193C`.
- `backend/src/modules/extrusion/extrusion.service.js` (incluía WIP concurrente): `C9B172896FE1C33AA3E5759D0B46BF6E85C47364CDBBC4D319975D5D8C697A63`.
- `backend/src/modules/extrusion/extrusion.routes.js`: `E1BD81ABD8EA64889A1F4082198C9E056F57F7E667FEB31AEDDB5A065986616A`.
- `backend/src/modules/extrusion/services/shiftPolicy.js`: `C00C259EA2CE42910A261D46EB27091F3DEFE7465F85582D83C79CBDDA2406DA`.
- `docs/engineering-readiness/11_REFACTORING_ROADMAP.md`: `9DB1B89762BA578B2F0FBD166FF3A93C9760465FB93FC333462500E03A581302`.

## Resultados antes del cambio

- `npm run dev:check`: PASS.
- `npm run security:check`: PASS, 13,317 archivos, 0 hallazgos.
- `npm run db:verify:local`: PASS; loopback `sistema_enterprise`, 641 materiales activos.
- `npm run test:integrity`: PASS; 2,972 filas maestras, 30 tablas, SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83`.
- `npm run test:unit`: 136/139 PASS; tres fallos conocidos de Telares.
- Pruebas puras de turnos/saldos: 30/30 PASS.
- Caracterización nueva, antes de extraer: 9/9 PASS.
- `GET /racks` local de solo lectura: HTTP 200, 19 racks, SHA-256 de respuesta `191b898756410970c9a15f174591dbb65b6140a757a4b7a8c0c0bad86d555a5d`.
- E2E con escrituras: NOT EXECUTED, sin QA descartable autorizada.

El registro de QA-EXT-SHIFT-001 indica una sesión abierta antigua con mezclas activas; por eso no se iniciaron operaciones industriales para preparar pruebas.
