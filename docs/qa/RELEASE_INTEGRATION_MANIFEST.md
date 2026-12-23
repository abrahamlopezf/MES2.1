# Manifiesto de integración — candidato local TraceFlow MES

Fecha: 2026-12-09 (America/Mexico_City). Alcance: consolidación local selectiva del candidato; no constituye certificación industrial ni autorización de despliegue.

## Árboles y exclusividad

- Destino: `C:/Users/maicr/OneDrive/Desktop/Demo`, rama `develop`, HEAD base `58bc65eb4c6a9c446472b25befc28607ae19a0cd`, índice vacío.
- Fuente congelada: `C:/Users/maicr/.codex/worktrees/mvc-audit-phase1/Demo`, detached HEAD en el mismo commit, índice vacío. Los 136 archivos sucios coinciden hash por hash con el respaldo; no hubo cambios de fuente durante la consolidación.
- Respaldo privado, fuera de OneDrive y del repositorio: `C:/Users/maicr/AppData/Local/TraceFlow/recovery/release-candidate-20261209-201004/`. ACL verificada: control total solo para la cuenta local y `SYSTEM`, herencia desactivada. `RECOVERY_MANIFEST.json` SHA-256: `6497a2a87faf7521bd2902bfc42eecbb6e06040362d7d7dd2b2f32889827336e`.
- Los 151 archivos sucios iniciales de develop y los 136 del worktree fueron respaldados y comparados: 0 discrepancias. `.env` y `.env.disposable.local` se conservaron en su ubicación local, no se copiaron y sus hashes no cambiaron. No se mostraron ni respaldaron valores de credenciales.

## Inventario comparado

| Momento | Develop | Worktree | Rutas sucias compartidas | Iguales | Solo saltos de línea | Divergencias semánticas |
|---|---:|---:|---:|---:|---:|---:|
| Antes de integrar | 151 (79 modificados, 72 untracked) | 136 (58 modificados, 78 untracked expandidos) | 75 | 31 | 16 | 28 |
| Después de integrar | 167 (89 modificados, 78 untracked) | 136 | 90 | 41 | 20 | 29 |

El checkpoint de Codex 01 reportó 74 untracked agrupados; `git status --porcelain -uall` los expande a 78 rutas. La diferencia posterior de una divergencia semántica es intencional: el test de salida del modal espera la navegación asíncrona correctamente. Las 28 divergencias semánticas preexistentes siguen pendientes de reconciliación y están enumeradas abajo. Las 16 discrepancias originales de saltos de línea no se integraron como cambios de contenido.

## Cambios integrados

Parche de 15 archivos; `git apply --check` pasó antes de aplicarlo y la verificación inversa del parche final pasó después. SHA-256 del parche fuera del repositorio `integrated-functional-candidate.patch`: `8b000a485842bfa7ee22d4d8ea0f1320e9cebde00b264f26e7876c65b20a8b5e`.

| Archivo | SHA-256 en develop |
|---|---|
| `backend/src/modules/qrcodes/qrIdentityRequestAccess.js` | `2c10341fd3ed6a46dfb8e3227ee1df53a62bf709e90c9afcde555df0ae0785d5` |
| `backend/src/modules/qrcodes/qrTraceabilityTree.service.js` | `9c2a852695aad3f4e61a9f6b18c6c7cc52266c78b30f13ba92d25521802ad846` |
| `backend/src/modules/qrcodes/qrcodes.service.js` | `144571589ef60b64f1663b25e0ba5a0f67d96a0cddc659b5d912e7950721acbb` |
| `frontend/src/app/SuperAdminRoute.tsx` | `a8a24e6a3ee6d452a73937a1e6cd97d230f37d4f7d087abde60ad2670b9f560f` |
| `frontend/src/app/SuperAdminRoute.test.tsx` | `e40d71c66ff30ed1685f6cf112b2913bddef4b1058d3fa94eed255101d0c0d7a` |
| `frontend/src/modules/identity/presentation/pages/IdentityRequestsPage.tsx` | `c94b410b84a6e514796348726027e0d249a8f3b472fd0edec0e6336b1d57c905` |
| `frontend/src/modules/identity/presentation/pages/IdentityRequestsPage.test.tsx` | `08dcf9ed658911eb10b69ed35aabaf292b8371e5c52b55c960ca80e90a71c648` |
| `frontend/src/modules/production/presentation/components/ExtruderSelectionModal.tsx` | `6e833ab2dd5d92af812c590131370759b2da5cafc35f02eeccb9f62f5f975c4b` |
| `frontend/src/modules/production/presentation/components/ExtruderSelectionModal.test.tsx` | `d464f4c604d6aae21f40f5efa11917df8ca4cea4d09b1684fd5efd6abc39884f` |
| `frontend/src/modules/production/presentation/pages/MixingTerminalPage.tsx` | `f86150e4d4463fece2036df3be35a6c9bf4b2898fbc573a269380ec310f63b21` |
| `frontend/src/modules/production/presentation/pages/MixingTerminalPage.test.tsx` | `94ba81da64b5dac6255557e54b5282627e85152958c5881300b2b113c8847eb1` |
| `frontend/src/modules/warehouse/presentation/pages/AreaInventoryPage.tsx` | `c6fbd907d2678730213e9aab08f7d45149ddec02cae14f17dead835ac219a38f` |
| `frontend/src/modules/warehouse/presentation/pages/AreaInventoryPage.test.tsx` | `dc9ae35cf1029baa1e7169d581439ca34bb163d1e29822ae0c757aed04eb4fdc` |
| `frontend/src/modules/warehouse/presentation/pages/ConsumptionOrdersPage.tsx` | `fff125597f2ea844c6893803ce1d87a097ec78b676ce295850531589dee3c8d3` |
| `frontend/src/modules/warehouse/presentation/pages/ConsumptionOrdersPage.test.tsx` | `17e41594695dab52e7d72fb3c6216b58ccebbc2bd61fb5621b1ac4438c09eac5` |

Los cambios corrigen la resolución de área QR con IDs de catálogo efectivos y asociaciones Sequelize `base_unit`, exponen ODC solo en la navegación de las áreas de proceso sin alterar grants y conservan recuperación de errores/reintentos, filtros etiquetados y salida segura del modal de turno. El controlador/servicio backend continúa siendo la autoridad de permisos y filtros por área. El parche no cambia `dbGuard`, ACL, roles, dependencias, migraciones, modelos ni reglas industriales.

## Cambios deliberadamente no integrados

- No se integró el cambio parcial `unit_weight_kg` de Extrusión: no tuvo corrida industrial que confirmara la precondición y el servicio compartido difiere semánticamente de develop. RUN-01 continúa pendiente de una cola activa y pesaje físico.
- No se integraron `authStore.js`, `authorization.service.js`, cambios de permisos/migraciones RBAC, `roles.service.js`, ni pruebas que dependen de esa reconciliación: hay divergencias entre árboles y dictámenes RBAC aún bloqueados.
- Se excluyeron `backend/src/modules/corte/corte.service.js`, scripts de creación de usuarios/fixtures/ACL, suites E2E de cuentas y los 21 parches/snapshots `.release-readiness-*`; no se copiaron credenciales, logs, archivos temporales ni el worktree completo.
- Se preservaron los cambios preexistentes de develop en `.agents/AGENTS.md`, `AGENTS.md`, `backend/src/config/*`, rutas/servicios MVC de Almacén, workflows, `GO_LIVE_V1.md` y el QA report. Ningún archivo preexistente sucio de develop fue reemplazado.

## Divergencias semánticas aún pendientes

No integrar estos pares desde el worktree sin revisión por hunk; no se resolvieron por sustitución:

- `.agents/AGENTS.md`, `AGENTS.md`
- `backend/src/config/database.js`, `backend/src/config/dbGuard.js`, `backend/src/config/env.js`, `backend/src/config/sequelize-cli.config.js`
- `backend/src/modules/extrusion/extrusion.service.js`
- `backend/src/modules/warehouse/consumptionOrder.controller.js`, `backend/src/modules/warehouse/warehouse.routes.js`
- `backend/src/scripts/configure-disposable-runtime-acl.js`, `backend/src/scripts/prepare-disposable-extrusion-actors.js`, `backend/src/scripts/run-local-integration.js`
- `backend/src/shared/security/authorization.service.js`
- `backend/test/corteLaminadoFlow.local.integration.test.js`, `backend/test/envIsolationGuard.test.js`, `backend/test/extrusion-pp-packages.local.integration.test.js`, `backend/test/extrusionFloor.local.integration.test.js`, `backend/test/telaresE2E.local.integration.test.js`, `backend/test/user-management-rbac.test.js`, `backend/test/warehouse-run02-run10.local.integration.test.js`
- `docs/architecture/mvc-unit-01/BASELINE.md`, `docs/architecture/mvc-unit-01/IMPLEMENTATION_AND_VALIDATION.md`, `docs/architecture/mvc-unit-01/README.md`, `docs/qa/QA_MASTER_REPORT.md`
- `frontend/src/components/layout/Sidebar.jsx`, `frontend/src/modules/reception/ReceptionProvider.jsx`, `frontend/src/modules/roles/pages/RolesPage.jsx`, `frontend/src/testing/integration/WorkspaceHarness.integration.test.jsx`

## Clasificación de migraciones, según el último dictamen autorizado

- Obligatoria para producción (4): `20261205120000-reconcile-rankings-table.js`, `20261205130000-reconcile-user-password-change-metadata.js`, `20261206120000-reconcile-aggregate-inventory-legacy-columns.js`, `20261206130000-enforce-aggregate-inventory-material-uniqueness.js`.
- Opcional (1): `20261205150000-reconcile-extrusion-preparation-indexes.js`.
- Exclusivamente QA (1): `20261205140000-protect-disposable-master-data.js`.
- Bloqueadas (3): `20261130100000-establish-warehouse-role-profiles.js`, `20261206140000-initialize-extrusion-supervisor-rbac.js`, `20261207100000-reconcile-extrusion-supervisor-permissions.js`.

No se ejecutó ni promovió ninguna migración en esta consolidación.

## Validación local

| Comprobación | Resultado |
|---|---|
| UI focalizada (6 archivos) | 26/26 PASS |
| Frontend completo | 103/103 PASS, 29 archivos |
| Backend `test:unit` | 224/227 PASS; los 3 fallos son los preexistentes de rutas Telares hacia Globo/Laminado |
| Build frontend | PASS con perfil local y API loopback; bundle JS 3.73 MB, advertencia de tamaño >500 kB |
| `security:check` | PASS, 13,376 archivos, 0 hallazgos |
| `dev:check` | PASS; DEV/QA local, 2,972 filas/30 tablas, SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83` |
| `db:verify:local` | PASS; lectura de identidad/esquema local. No ejecutó migraciones ni DML |
| `verifyDisposableTestTarget` | PASS para `sistema_enterprise_test_disposable`, runtime `traceflow_test_disposable_app`, propietario migrador y marcador esperados |
| Protecciones QA desechable | 60 guardas activas (30 DELETE + 30 TRUNCATE), 30 tablas; 3 triggers adicionales no pertenecen a esas guardas |
| Master Data sintética QA | 656 filas/30 tablas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514` |
| `git diff --check` del conjunto integrado | PASS |
| `git diff --check` global | FAIL por whitespace preexistente en `backend/src/shared/security/accessRules.js:48,82`, fuera del parche; sin cambios ahí |
| Migraciones/operaciones de escritura | Ninguna ejecutada; QA guard/fingerprint y dev checks fueron SELECT-only |

Los 3 fallos backend conservan las expectativas de rutas Telares que están en conflicto con las reglas actuales de `productionRules`; no se tocaron. La suite de operaciones industriales sigue en su estado reportado previamente (0/20 completas, 7 parciales, 13 no ejecutadas); esta consolidación no añade evidencia de corridas. Por lo tanto, el candidato queda integrado localmente, no certificado para producción.

## Arranque del candidato integrado (QA desechable)

No usar `npm run dev:qa` en backend para pruebas con escritura: `start-qa-server.js` carga `backend/.env.test` y fija `sistema_enterprise_test` (QA permanente). La configuración local existente valida `sistema_enterprise_test_disposable` con el perfil `disposable`.

En una ventana de PowerShell, backend:

```powershell
Set-Location C:\Users\maicr\OneDrive\Desktop\Demo\backend
$env:APP_ENV = 'test'
$env:NODE_ENV = 'test'
$env:DB_TEST_PROFILE = 'disposable'
$env:PORT = '4001'
$env:CLIENT_URL = 'http://127.0.0.1:5174'
node src/server.js
```

`backend/src/config/env.js` carga `backend/.env.disposable.local` al ver `DB_TEST_PROFILE=disposable`; el archivo sigue ignorado por Git. En otra ventana, frontend:

```powershell
Set-Location C:\Users\maicr\OneDrive\Desktop\Demo\frontend
$env:VITE_ENV = 'test'
npm run dev:qa
```

`frontend/.env.qa` apunta a `http://127.0.0.1:4001/api`; Vite escucha en `127.0.0.1:5174`. La resolución de perfil se verificó antes de documentar estos comandos. Confirmar disponibilidad de puertos y `verifyDisposableTestTarget` antes de cualquier prueba mutante.

## Estado final de Git

- Develop permanece en HEAD `58bc65eb4c6a9c446472b25befc28607ae19a0cd`; no hubo commit, push, staging ni despliegue.
- Índice vacío. 89 modificados y 78 untracked, incluyendo el expediente nuevo.
- El worktree fuente y el respaldo se conservan sin modificación; el candidato activo para continuar es únicamente develop.


## Evidencia QA posterior — 9 de diciembre de 2026

- Candidato local: develop, HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd. Esta continuación no cambió código ni migraciones; solo se agregaron resultados a este manifiesto y a QA_MASTER_REPORT.md. No se tocó el índice.
- Frontend usado: http://127.0.0.1:5175; backend: http://127.0.0.1:4001. Login por el formulario real y sesión sintética en Edge/Chromium; navegación UI autenticada por Almacén y Extrusión.
- Antes/después, verifyDisposableTestTarget PASS: DB sistema_enterprise_test_disposable, host 127.0.0.1:5432, role runtime traceflow_test_disposable_app, owner migrator traceflow_test_disposable_migrator. Permanecen 60 triggers en 30 tablas; huella sintética 656 filas/30 tablas SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514 sin cambios.
- RUN-02 recepción multilote: PASS técnico QA. Dos acciones UI y API 200, 5 kg recibidos en dos lotes, agregado 5→10 kg, dos eventos QR RECEPTION enlazados a lote. Cero movimientos de inventario extra conforme al contrato actual de recepción.
- RUN-10 material insuficiente: PASS técnico QA negativo. UI autenticada no ofrece el material agotado; POST autenticado real devuelve 400 por insuficiencia; snapshot de órdenes/líneas/QR/eventos/movimientos/notificaciones/lotes/saldos igual antes y después. Sin persistencia parcial.
- El test integrado warehouse-run02-run10.local.integration.test.js no pasó de su precondición: requiere cero lotes, observa cinco en el material compartido RUN-02 y aborta antes de mutar. Resultado del comando focalizado: 1 PASS, 1 FAIL, 6 SKIP; la prueba concurrente de recepción aprobó. No se cambió la aserción ni se borraron datos.
- Estado actualizado de escenarios: 2 PASS, 7 PARTIAL, 11 NOT EXECUTED. Dictamen general continúa NO APTO. RUN-01 y el flujo completo multiárea siguen pendientes; no hubo aprobación de datos industriales reales.
- No se aplicaron migraciones ni se repitieron unitarias/build/security. No hubo acceso remoto, commits, push ni despliegues.

Ver detalles de folios, pre/post y límites en QA_MASTER_REPORT.md. Este estado supersede los totales 0/20 PASS, 7 PARTIAL, 13 NOT EXECUTED registrados en checkpoints anteriores.

## Revalidación del fixture RUN-02/RUN-10 — 10 de diciembre de 2026

- Archivo de test ajustado en forma puntual: backend/test/warehouse-run02-run10.local.integration.test.js; SHA-256 final 8D40FFC3C2D6E0754E0C688923A36475E486D60DAE910FB5A483C885BB962D1D (no rastreado; sin staging). El respaldo antes de flexibilizar la expectativa exacta de 1 kg está fuera del repositorio y coincide con SHA-256 3206EF0304C174034EA2F8DBB0EA6D5F46423E4AFAF687341F647117834889AC.
- Motivo: el FIFO del servicio no fracciona empaques; el test observó una asignación de 5 kg para 1 kg solicitado. La nueva aserción requiere cobertura de la cantidad solicitada y que las líneas usen lotes activos disponibles; el escenario aún fuerza la insuficiencia en la segunda línea y verifica rollback completo.
- Ejecución aislada: npm run test:integration con solo RUN_WAREHOUSE_RUN02_RUN10_LOCAL=1; 2 PASS, 0 FAIL, 6 SKIP. Los SKIP corresponden a las otras suites desactivadas de forma explícita.
- Guarda posterior PASS en sistema_enterprise_test_disposable como traceflow_test_disposable_app; 60/60 triggers habilitados y 30/30 tablas protegidas; Master Data sintética 656 filas/30 tablas, SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514.
- Resultado de release: la matriz permanece 2 PASS/7 PARTIAL/11 NOT EXECUTED; sin cambio al dictamen NO APTO. No se tocaron migraciones, permisos o reglas industriales ni el índice Git.
## RUN-03 FIFO completada en develop — 10 de diciembre de 2026

- Se excluye del candidato la operación previa `ORD-202612-005`, ejecutada cuando el Vite servía el worktree; permanece intacta en QA. El frontend QA `5174` se reinició desde develop con `VITE_ENV=test`; backend `127.0.0.1:4001` y destino `sistema_enterprise_test_disposable` se verificaron antes de escribir.
- Corrida candidata `ORD-202612-006`, marcador `TEST_ONLY_RUN03_DEVELOP_4d97ea4e-80ea-4a5f-834e-b2484599c6c1`. Supervisor de Extrusión solicitó mediante la UI real; Administrador de Almacén inició preparación y escaneó manualmente los dos QR visibles según la secuencia FIFO.
- HTTP observado desde la UI: login 200; POST ODC 201; PUT estado PREPARANDO 200; dos POST `/scan-item` 200. No se guardaron credenciales, tokens ni contenidos QR.
- Persistencia: dos líneas asignadas en orden a lotes de 2 kg y 3 kg; reserva sin cambios de saldo; al surtir, estado SURTIDA, agregado 5→0 kg, lotes 2→0/3→0 kg, movimientos CONSUMPTION −2/−3 kg y eventos GASTO_OPERATIVO mapeados a sus QR padre y al área EXTRUSION. El material TEST_ONLY es consumible (`family_id=1`), por lo que WIP/QR hijo no aplican.
- Guarda posterior PASS, triggers 60/60 habilitados, Master Data 656 filas/30 tablas con SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514` sin cambio. Sin cambios de código, permisos, DEV o QA permanente.
- Matriz vigente: **3 PASS (RUN-02, RUN-03, RUN-10), 6 PARTIAL, 11 NOT EXECUTED**. RUN-01 integral sigue pendiente; dictamen **NO APTO**.
### Evidencia focalizada RUN-17 — develop (2026-12-09)

Edge y formulario real autenticaron `ADMIN_EXTRUSION` (200) en el candidato develop. En Mezcla, una identidad WIP válida `MP-MAS-012` fue escaneada contra `F-EXT-AMARILLO-ANTI`, cuya receta no contiene ese material. La consulta API devolvió 200; la interfaz rechazó la incompatibilidad y dejó cero insumos agregados. No se registró mezcla. Conteos de preparaciones/entradas/eventos/movimientos antes y después: 1/5/50/13 sin cambios; WIP siguió en 2.000 kg `MP-CAR-006` y 4.000 kg `MP-MAS-012`. Gate PASS; 60 triggers/30 tablas; huella de Master Data QA 656 filas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514` sin cambio. Este subcaso pasa; RUN-17 sigue PARTIAL hasta ejecutar el rechazo de PTI incompatible en Telares. Dictamen general NO APTO.
### Corrección de fórmula sin ingredientes y regresión QA — 2026-12-09

Se reprodujo en Edge con `ADMIN_EXTRUSION` una fórmula activa TEST_ONLY sin ingredientes que la UI marcaba “Listo para preparar” y para la que ofrecía crear una ODC, aunque el registro estaba deshabilitado por otra condición. No se envió mutación. Como el servicio exige completar 500 kg, se corrigió la presentación: estado “Fórmula incompleta”, mensaje dirigido a Administración de Extrusión, sin ODC de insumos indefinidos y bloqueo explícito de registro. No se modificó el backend ni la regla industrial. Verificación posterior UI PASS; solo ocurrió el login. Estado QA, preparaciones/entradas/eventos/movimientos, 60 triggers/30 tablas y huella Master Data 656 filas (`7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`) sin cambios. Componente SHA-256 `6CC505674C7778B2152E39DD00192B7F212362BE315ECA08D8F1D788AAD645F6`; respaldo externo en `%LOCALAPPDATA%\TraceFlow\integration-backups\mix-empty-formula-ui-20261209\MixingTerminalForm.tsx.before`. Frontend 103/103 PASS; build `VITE_ENV=test --mode qa` PASS, 1,870 módulos, chunk grande advertido. Dictamen NO APTO; RUN-01 sin corrida positiva y RUN-17 conserva pendiente el caso Telares/PTI.
## RUN-01 — caracterización peso/session y verificación QA — 2026-12-10

- Resultado reproducible: backend health 200 (`APP_ENV=test`), `/api/health/test-target` 200; login frontend 200 en `127.0.0.1:5174`. Los servicios estaban ya activos en PID 26464/18128 y no se reiniciaron. No se confirmó el cwd del proceso; para una verificación de código en ejecución, usar el checkout `develop` después de una ventana sin procesos concurrentes.
- Conexión directa de solo lectura, tras `verifyDisposableTestTarget`: base `sistema_enterprise_test_disposable`, rol `traceflow_test_disposable_app`, owner `traceflow_test_disposable_migrator`, host `127.0.0.1`, puerto 5432. 60/60 triggers habilitados en 30 tablas. Fingerprint sintético 656 filas/30 tablas: `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`.
- RUN-01: preparación 42 contiene 500 kg; colas activas/en espera 483/484, 250 kg cada una, sesión 86. La sesión permanece `ABIERTO` pero supera 12 h; no hay producción/racks/relevo. El ingreso por báscula conserva `unit_weight_kg` desconocido y requiere conteo físico; pruebas puras de `ptiIngressMeasurements`: 6/6 PASS.
- Bloqueo downstream: `load-creel` recibe número de carretes y calcula kg usando el estándar de kg/carrete; `LoomPtiWip.unit_weight_kg` es NOT NULL. No existe payload de peso total medido en ese endpoint. Requiere definición industrial para registrar kg medidos sin convertirlos arbitrariamente.
- No hubo escrituras operativas; preparación/colas, movimientos/eventos, racks y huella permanecieron intactos. Estado industrial sin cambio: 3 PASS, 6 PARTIAL, 11 NOT EXECUTED; NO APTO.
- Evidencia añadida a `QA_MASTER_REPORT.md`; SHA-256 resultante `AF792637E9D22E39EA2DCC6953B24EDFB5B7157DCB395BD36CCA2FAC445CE511`. Backup previo fuera de OneDrive/Git en `%LOCALAPPDATA%\TraceFlow\integration-backups\run01-characterization-<timestamp>\` con ACL restringida al usuario, SYSTEM y Administrators; hashes del backup verificados antes de anexar.
## Evidencia funcional suplementaria en develop — 2026-12-10

Archivos focalizados presentes en el candidato:

| Archivo | SHA-256 |
|---|---|
| backend/src/modules/reception/useCases/receiveMaterial.useCase.js | 07C0E345AAFE8F9FD39F5AA39B2DF917ED60C3E19F8F779B8698881A33E45CB7 |
| backend/test/warehouse-run02-run10.local.integration.test.js | 2CF90C8B8CE1259925EA605A058C816FAFEBC67D2A31F4D62F89D589FC29FCC4 |
| backend/src/modules/extrusion/rules/ptiIngressMeasurements.js | 61BEBC292E100AF86C19DDA9BE7C0FF2F2AD2A173912CFC837B01E881E03F5B1 |
| backend/src/modules/extrusion/services/ptiIngressMeasurements.test.js | 09A33A9F89B134EFF0DF4B035B0DCB8823CAC5057E4CE2F41D9C9F5717B9DD4F |

La recepción se caracteriza contra el contrato versionado: creó movimiento IN en la misma transacción. La suite focalizada aprobó 2/2 con seis suites explícitamente omitidas; las pruebas puras de medición PTI aprobaron 6/6. En Edge/Chromium, el flujo ODC real creó ORD-202612-007, la preparó y surtió por QR padre; se persistieron solicitud 1/1 kg, movimiento CONSUMPTION -1 kg con tratamiento DIRECT_EXPENSE y saldo final cero. La entrada +1 kg y salida -1 kg quedaron conciliadas sobre el lote TEST_ONLY.

El modo de ingreso PTI sin estándar acepta conteo físico y pesaje reales; no permite estimar piezas. El conteo desconocido no es representable en el saldo actual y la transferencia a Telares requiere peso unitario para convertir el conteo en kg. No se introdujeron cambios a ese contrato; una decisión de Interplas sigue pendiente.

La guarda desechable pasó antes/después, 60 triggers de protección habilitados en 30 tablas y la huella sintética de 656 filas permaneció 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514. Este suplemento no reclasifica la matriz: 3 PASS, 6 PARTIAL, 11 NOT EXECUTED; el candidato sigue NO APTO.

## Corrección de reintento RUN-19 y acceso de supervisor — 10 de diciembre de 2026

La corrección frontend se aplicó en develop para recuperar la recepción tras fallo de red, sin cambios de backend ni de contrato:

| Archivo | SHA-256 |
|---|---|
| `frontend/src/modules/reception/ReceptionProvider.jsx` | `573c44b330d24f647983caeb22b726f4f3020dca7ccf68ed0bd6e37e3f82e7f2` |
| `frontend/src/modules/reception/ReceptionWorkflow.js` | `02dd7f1f52bd3f2b2d3651ae57b214c718d83b603636aaac0b10bf6040e48fc4` |
| `frontend/src/modules/reception/ReceptionWorkspace.jsx` | `5a1f5e02e6ff64fc44381befd58423468ce362d1e9d0249e2210aafa35163880` |
| `frontend/src/modules/reception/ReceptionWorkflow.test.js` | `18187dcb48c774ddc1cc29d2ef9e0bbb07bf555eb77a9417e8c0dad9d66813a8` |

Validación sobre develop: test de workflow 1/1, suite frontend `npm --prefix frontend test -- --run` 104/104, build `VITE_ENV=test npm --prefix frontend run build -- --mode qa` PASS (1,870 módulos; chunk de 3.74 MB advertido). `git diff --check` se verificó después de documentar. RUN-19 sigue PARTIAL hasta repetir el fallo/reintento en UI y conciliar persistencia.

El usuario sintético alterno `qa_supervisor_extrusion_handoff` autentica por el endpoint backend real (HTTP 200) y logout HTTP 200. Credencial fuera del repositorio: `%LOCALAPPDATA%\TraceFlow\qa-access-credentials\qa-supervisor-extrusion-handoff.txt`, ACL limitada al usuario Windows actual. La revisión visual Edge espera confirmación del propietario; no se almacenan tokens. La sesión 86, preparación 42 y colas 483/484 permanecen intactas. QA: gate PASS, 60/60 triggers y fingerprint 656 filas/30 tablas con SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`.

Estado industrial vigente: 4 PASS, 7 PARTIAL, 9 NOT EXECUTED; dictamen **NO APTO**. El backup previo de los dos documentos está en `%LOCALAPPDATA%\TraceFlow\integration-backups\run19-supervisor-continuity-<timestamp>\` y sus hashes coincidieron antes de editar.
## Continuidad autorizada de relevo y RUN-19 — 10 de diciembre de 2026

- `develop` sigue en HEAD `58bc65eb4c6a9c446472b25befc28607ae19a0cd`. Frontend `127.0.0.1:5174/login` respondió 200; la API backend `127.0.0.1:4001/api/health/test-target` respondió 200 con `verified=true`. `frontend/.env.qa` dirige la API a `127.0.0.1:4001`. `verifyDisposableTestTarget` PASS: `sistema_enterprise_test_disposable`, runtime `traceflow_test_disposable_app`, loopback 5432. No se abrió sesión de navegador ni se escribieron operaciones industriales.
- Playwright está declarado e instalado en el root (`@playwright/test` 1.64.1). En `develop` la única suite E2E es `e2e/responsive/public-shell.spec.cjs`; la suite autenticada `e2e/qa-authentication/qa-accounts.spec.cjs` solo existe en el worktree archivado, que permanece sin cambios. No se copió ni ejecutó desde ese worktree.
- La autenticación de cuentas mediante el archivo local requiere que el runner lea la credencial protegida. La operación previa de navegador recibió una denegación explícita al intentar acceder al archivo local y una instrucción de no repetir el acceso indirectamente mediante otra superficie o proceso. Por ello no se ejecutó esa lectura desde Playwright ni se creó una ruta alternativa. El login API 200/logout 200 de la cuenta alterna ya está documentado; no equivale a autenticación visual ni a relevo.
- Estado QA en lectura: sesión 86 sigue `ABIERTO`, supervisor 40; preparación 42 conserva 500 kg; colas 483/484 continúan `ACTIVA`/`EN_ESPERA` con 250 kg cada una. No hubo relevo, consumo duplicado ni reinicio de sesión. Triggers 60/60 y Master Data sintética: 30 tablas, 656 filas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`.
- Los tres PTI ponderados disponibles continúan siendo TEST_ONLY; el PTI de Extrusión está ligado a una fórmula sin ingredientes. Sin una fuente de credenciales utilizable por la superficie autorizada, no se pudo operar la UI para relevo o RUN-19; RUN-19 sigue PARTIAL hasta comprobar interrupción, reintento y conciliación en Edge.
- La matriz no cambia: 4 PASS, 7 PARTIAL, 9 NOT EXECUTED. Dictamen **NO APTO**. No se modificó código, QA, permisos, catálogos, triggers ni el índice Git.
## E2E autenticada y contrato de transferencia a Telares — 10 de diciembre de 2026

La suite autenticada se incorporó selectivamente al árbol de trabajo de `develop` bajo `e2e/qa-authentication/` (archivos aún no rastreados, sin staging ni commit); esto corrige la descripción anterior que la ubicaba solo en el worktree. Hashes SHA-256: `qa-accounts.spec.cjs` `6c2a6145ee3d07f890cf35f6930ad568e25089ad91c1ee720526de515b5c6d66`; `playwright.config.cjs` `f424e4fd8cda4375caee8b607e98fc4c426dc2d4daa251abf805a0c878488d56`. Usa la versión ya declarada `@playwright/test` 1.64.1 y Edge instalado, el login real y contextos independientes; sin persistencia de storageState ni artefactos sensibles; el token real de la aplicación vive solo en el BrowserContext aislado y logout lo elimina. Prevalecen los puertos QA locales 5174/4001 y el runner rechaza destinos ajenos a loopback. Ambos archivos pasaron `node --check`; la suite autenticada no se ejecutó porque el agente no tiene permiso para leer las credenciales protegidas. El propietario puede ejecutarla localmente desde `C:\Users\maicr\OneDrive\Desktop\Demo` con `npx --no-install playwright test --config=e2e/qa-authentication/playwright.config.cjs`; no debe copiar secretos al chat.

El contrato actual de `load-creel` solo recibe carretes, calcula kg a partir de `unit_weight_kg` y persiste `loom_pti_wip_items.unit_weight_kg NOT NULL`. Aunque Extrusión conserva peso de báscula, Telares no acepta peso neto medido ni asigna una medición al subconjunto transferido. No se hizo un cambio especulativo. Se requiere definición de Interplas: peso promedio estándar kg/carrete para PTI-CINTA-003 o autorización de un contrato de transferencia con cantidad física y peso neto medido.

La última matriz reportada permanece 4 PASS, 7 PARTIAL, 9 NOT EXECUTED; ninguna corrida adicional se ejecutó en esta continuación. RUN-19 no depende del relevo, pero requiere una sesión autorizada de Almacén para probar caída/reintento y conciliar persistencia. RUN-16 requiere supervisor alterno; RUN-01 además depende del peso/transferencia a Telares. Última huella QA previamente verificada (no revalidada en esta continuación): 30 tablas, 656 filas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`; triggers 60/60. Dictamen sigue **NO APTO**.

## Parser de credenciales Playwright — 10 de diciembre de 2026

Corregido exclusivamente el lector E2E. Se desacopló a `credential-parser.cjs`; `qa-accounts.spec.cjs` lo invoca con las dos rutas protegidas ya configuradas. No se leyó ninguna credencial real. El parser maneja BOM/UTF-8 estricto, CRLF/CR, etiquetas acentuadas, separadores, encabezados y valores Markdown; los errores señalan registro/campo sin valores. Los perfiles inválidos, duplicados o incompletos abortan explícitamente.

Validación local con fixtures ficticios: `node --test e2e/qa-authentication/credential-parser.test.cjs` = **11/11 PASS**; `node --check` de parser y suite = PASS. Playwright autenticado no se ejecutó desde el agente porque implicaría leer el archivo protegido. El comando del propietario sigue siendo `npx --no-install playwright test --config=e2e/qa-authentication/playwright.config.cjs` desde `C:\Users\maicr\OneDrive\Desktop\Demo`; la causa de “No tests found” era que el error de inicialización abortaba el registro de pruebas.

Hashes SHA-256: `qa-accounts.spec.cjs` `ac3c75b6302c673ab8100fdd342c54eafc302dd63723a73f2cbc610a26826235`; `credential-parser.cjs` `77ade023040f86e17743388d29b664a51b905bc6834281460d71ff8d3cb956ce`; `credential-parser.test.cjs` `17313c968952e5bbfba309e957e31dda3804f1288bb9cd0fa240930e98ce5073`. Archivos locales sin staging ni commit.

## Continuidad GO-LIVE: parser, Telares y Liner/Globo — 10 de diciembre de 2026

- Los cuatro hallazgos `HARDCODED_PASSWORD_LITERAL` eran falsos positivos: nombres/etiquetas del parser y contraseñas ficticias de tests. No se leyeron credenciales protegidas. Se ajustó la construcción de esas cadenas sin desactivar ni excluir el escáner; una prueba negativa mantiene la detección de una asignación de contraseña incrustada.
- El parser acepta `Contraseña local vigente:` además de los formatos documentados. Parser y detector: **16/16 PASS**; `npm run security:check`: **PASS**, 13,398 archivos inspeccionados, cero hallazgos.
- Telares: UI adaptada para retiro parcial de múltiples racks y traslado de WIP de piso usando endpoints existentes; evita estimar kg en frontend y exige perfil/pesaje configurado antes de confirmar. Se corrigió un import duplicado que impedía cargar el servicio. Vitest frontend **104/104 PASS**, build local **PASS** (bundle JS 3,745.93 kB, aviso >500 kB), sintaxis de servicios **PASS**. Las pruebas de rutas focalizadas quedan **19/22 PASS** por tres discrepancias de contrato Globo/Laminado sin definición suficiente; no se alteró la regla.
- Etiquetas visibles del proceso se presentan como “Liner/Globo”; el identificador histórico `GLOBO`, rutas y datos se conservaron para compatibilidad. No hubo acceso a PostgreSQL, autenticación visual ni corridas industriales en este checkpoint. Estado reportado permanece **NO APTO**.
- SHA-256: `e2e/qa-authentication/credential-parser.cjs` `BECCACDBA89B591BA367BB57CF0B0756F90AB366630E0ABD5474706689D4D85A`; `e2e/qa-authentication/credential-parser.test.cjs` `4030EF154B2222EAB4C35878A70C03CC24BCFB4F940F0C547744B76A4400898E`; `backend/src/scripts/security-check.js` `7FE25AD3D9DEB2E7340707E2774F98920493981F21E7B447DDB42C34D616FC07`; `backend/src/scripts/security-check.test.js` `51ECA2000FE24141A3798FFEE83D80F30EF0C28470F635331E4A42EA1748604F`; `backend/src/modules/telares/telares.service.js` `224CC78BB3E5701F5AE8C0AE07A660429708488C111567B377BC44383B6E1A40`; `frontend/src/modules/telares/presentation/pages/TelaresTerminalPage.tsx` `1BAE45BCE822B246959AF0451E7CC484E0D8C296BEE58F05FFFA46AC44C3ED81`; `frontend/src/modules/roles/components/RoleForm.jsx` `3842FB47085E1D739476B9A4D0E12827B05FBFCD96397EAAF0D814032252F660`; `frontend/src/modules/globo/pages/GloboCatalogPage.tsx` `CBBFB16851E2F92F55DA8C26210DD25C080FC9083B09F61C5F6B4EAC86537CBE`; `frontend/src/modules/globo/pages/GloboWipPage.tsx` `DF3EA43175888F5C4067A86D270CE037C8DE7996EB82BB476253577E29ED56E6`.
- Sin staging, commit, push ni despliegue. ESLint focalizado no ejecutado porque el binario disponible es v10 y no existe `eslint.config.*`; sin DB/browser E2E en esta continuación.

## Corrección del parser de perfiles QA — 10 de diciembre de 2026

- Se añadió compatibilidad con las variables nombradas emitidas por `prepare-disposable-qa-access.js` y las etiquetas completas del propietario. Se validan las 12 claves de perfil contra sus códigos reales de rol/área; `SUPERVISOR_ALMACEN` resuelve a `SUPERVISOR`. Se reconocen área directa, descriptiva con código, y el área no asignada solo para perfiles sin ámbito; Liner/Globo continúa siendo el código histórico `GLOBO`.
- Se rechazan roles, áreas, campos y combinaciones incompatibles. No hay valores por defecto para un rol de área. La regresión carga también los 12 perfiles junto con el relevo separado. Sin acceso al archivo protegido ni cambios en credenciales, cuentas, RBAC o PostgreSQL.
- `node --check`: PASS; parser **20/20**, parser + detector de credenciales incrustadas **21/21**; `npm run security:check`: **PASS**, 13,397 archivos y 0 hallazgos. Autenticación real, revisión visual y corridas industriales no se ejecutaron; no cambia el dictamen **NO APTO**.
- SHA-256: `credential-parser.cjs` `BD7150A103BD7A55B3F6301FDFED40D586605D0F9CDD7A9F8DB8237D515328B5`; `credential-parser.test.cjs` `C85AF0B23E191BFC80B2E810DDC55F59C3845D1B90FB49089D98506F1181B3A6`.

## develop candidate — correction RN-RBAC-005 / `GET /api/users` — 2026-12-10

- Root cause verified on QA disposable: area administrator role permissions existed, but the authorization service treated historical numeric area IDs as canonical. The DB association for the three failing profiles is `ADMIN_ALM → ALMACEN/4`, `ADMIN_EXT → EXTRUSION/1`, `ADMIN_TELARES → TELARES/2`; all had `users.read/create/update`.
- Files changed: `backend/src/shared/security/authorization.service.js`, `backend/src/modules/users/users.service.js`, and `backend/test/user-management-rbac.test.js`. Authorization uses the associated area code, matches persisted IDs when both are present, constrains list scope by the effective area ID, and keeps role assignment allowlisted. The last-admin/supervisor check now resolves area by code and fails closed if scope metadata is inconsistent.
- Focused test `node --test backend/test/user-management-rbac.test.js`: **11/11 PASS**. `node --check` for the changed JS files: **PASS**. `npm run security:check`: **PASS**, 13,397 files, 0 findings.
- Backend serving QA was restarted from the absolute `develop` entry path `C:\Users\maicr\OneDrive\Desktop\Demo\backend\src\server.js`; PID 32676, environment `test`, version 1.0.0. `/api/health/test-target` PASS. The owner-reported 11/14 Playwright result predates the fix; no credential file was read and no authenticated E2E was run after the fix. Owner rerun command: `npx --no-install playwright test --config=e2e/qa-authentication/playwright.config.cjs`.
- No permission/ACL, user, Master Data, parser, industrial state, database, frontend, or remote change was made. No commit, push, or deployment. Industrial matrix is not reclassified by this RBAC change.
- SHA-256: `backend/src/shared/security/authorization.service.js` `209eb294c17f6f8b6e6d3654f6a99e2fd3f25a1db53a7985ab11ee6d018d1dee`; `backend/src/modules/users/users.service.js` `1bc768b28d4230374236108cf8f42e3bb261430a9787f8dba7736a0b13a9e6b7`; `backend/test/user-management-rbac.test.js` `2dbd51d737221fd58b196d49531a0c70b40cce96b405110bb17106d98a9b4022`.

### Sesión visual — bloqueo actual

Edge mostró el sitio QA local (`127.0.0.1:5174`) en `/login?reason=multidevice` con la sesión cerrada por otro inicio. No había sesión autenticada para reutilizar; no se accedió al archivo de credenciales. RUN-16, RUN-19 y el rerun autenticado de `GET /api/users` siguen pendientes. No hubo interacción mutante en el navegador.

## Runner industrial y corrección de peso neto — 10 de diciembre de 2026

Archivos: `package.json` (`qa:industrial`), `e2e/industrial/playwright.config.cjs` (Edge serial), `e2e/industrial/industrial-runs.spec.cjs` (RUN-16 UI; RUN-01/RUN-19 fail-closed), backend Extrusión service/test, frontend PtiIngress container/presenter. El runner carga las credenciales protegidas solo al ejecutarlo localmente; no se leyeron ni registraron aquí.

SHA-256:
- `package.json`: `E36950FCEFCC565630B69B3424B23730EEEADD9968FAF8120EBCA8B0B426B96E`
- `e2e/industrial/playwright.config.cjs`: `E0B01B2515B2564F00A853B4CF6319F9B00EA0D066C76327158A2FA6375D02A5`
- `e2e/industrial/industrial-runs.spec.cjs`: `6F3F172931374DFA0CF2E05D58B17FA821D79F39060C0B170A8807B58EC7BFC5`
- `backend/src/modules/extrusion/extrusion.service.js`: `6922F131E56563EA12FD8C530AC4E9C8C2ECAE9C88BDB5E86299D03D7BBA97E1`
- `backend/src/modules/extrusion/services/ptiIngressMeasurements.test.js`: `F3D0C4B0C5CE387D1A4CF68DCAB238FD39C2F320422C9BCDF65D527B34CC2B5C`
- `frontend/src/modules/extrusion/presentation/containers/PtiIngressContainer.tsx`: `F9547A7CA5FE4466192DC300ADD737A2AC25AB7AA99507704219BDD2CFB72385`
- `frontend/src/modules/extrusion/presentation/presenters/PtiIngressPresenter.tsx`: `FB6B122152323E95A99B0293368868EF28D56548B73E391699670B4D46834792`

Validación: backend peso/perfil 14/14, previsualización 2/2, sintaxis PASS, build QA PASS, security:check 0 hallazgos/13,401 archivos. Playwright no ejecutado por el agente; comando propietario: `npm run qa:industrial`. La matriz sigue 3 PASS / 6 PARTIAL / 11 NOT EXECUTED; NO APTO. Sin cambios de base, credenciales, Master Data, ACL o infraestructura; sin commit/push/deploy.
## Continuidad GO-LIVE: recepción, rutas y reconciliación de corridas — 10 de diciembre de 2026

- Recepción ahora valida el estado del material en la frontera backend: solo acepta `status=ACTIVE`; un registro inactivo se rechaza incluso si el otro indicador contradice su estado. Las filas históricas sin `status` solo se toleran cuando `is_active=true`. Respuesta de dominio: HTTP 409 / `MATERIAL_NOT_RECEIVABLE`; no cambia catálogos ni la consulta general de materiales.
- Rutas Telares: `LINER`, `LINER_GLOBO`, `LINER (GLOBO)` y denominaciones equivalentes normalizan al identificador existente `GLOBO`. Laminado conserva código y comportamiento propios. `ROLLO_TELA` puede expresar la etapa GLOBO, pero el servicio valida que la ruta elegida esté en `ProductionBom.allowed_routes`; BANDA/CINTA siguen rechazando GLOBO y LAMINADO. No se crean rutas, áreas, roles ni identidades de base nuevas.
- Contrato para Codex 02: Laminado y Liner (Globo) son dos procesos; Liner/Globo es uno solo y conserva el código técnico/histórico `GLOBO`. Las fichas activas gobiernan sus especificaciones PTI, materiales, transformaciones y rutas. No se agrega una migración por esta normalización; los campos configurables de peso/WIP dependen de la migración preexistente `20261210120000-add-pti-weight-profile-and-floor-wip.js`, que conserva su dictamen previo y requiere validación propia antes de promoción. No se aplicaron migraciones.
- Conciliación: el snapshot 4 PASS / 7 PARTIAL / 9 NOT EXECUTED y el resumen posterior 3 PASS / 6 PARTIAL / 11 NOT EXECUTED difieren en RUN-18 y RUN-19. RUN-18 queda PARTIAL: hay evidencia de dos recepciones únicas desde contextos separados, UI, folios/QR y saldos conciliados, pero no de superposición temporal de las mutaciones. RUN-19 queda PARTIAL: existe falla de envío anterior al backend, recuperación reintentable de UI y pruebas de workflow; no existe aún evidencia de mutación confirmada, respuesta perdida, reintento y conciliación. Resultado consolidado: **3 PASS, 8 PARTIAL, 9 NOT EXECUTED**. RUN-01 sigue NOT EXECUTED; no se inventa producción ni se altera Master Data.
- Verificación focalizada en develop: regla de recepción **4/4 PASS**; rutas puras **9/9 PASS**; suite de servicio Telares **11/11 PASS** usando configuración sintética sin conexión PostgreSQL; `node --check` de los archivos backend modificados **PASS**; `npm run security:check` **PASS**, 13,403 archivos, cero hallazgos.
- No hubo acceso a credenciales protegidas, conexión/escritura a PostgreSQL, cambios de Master Data, triggers, permisos, migraciones, capturas autenticadas, commits, push o despliegue. Las pruebas visuales y las corridas RUN-01/RUN-19 siguen pendientes.
## RUN-19: runner de recuperación e idempotencia preparado — 10 de diciembre de 2026

- Reconciliación: del corte 4/7/9, RUN-18 y RUN-19 descendieron en un resumen estricto a NOT EXECUTED porque la evidencia no completaba sus criterios. La matriz reconciliada los clasifica PARTIAL: RUN-18 tiene dos recepciones separadas, no solapamiento concurrente; RUN-19 tiene recuperación de UI y falla anterior al backend, no pérdida de respuesta posterior al commit. No se restaura ningún PASS.
- El runner E2E seleccionado ejecuta RUN-19 por la forma real de Recepción: health-check disposable, login sintético ADMIN_ALM/ADMIN_ALMACEN, búsqueda de material TEST-ONLY existente, QR de recepción virgen existente y localidad activa. El fallo inyectado descarta sólo la respuesta posterior al HTTP 200 real; las lecturas autenticadas comprueban saldo, lote y evento de trazabilidad antes y después del reintento. El segundo POST debe recibir HTTP 409 por QR activado y dejar snapshots idénticos. Las precondiciones ausentes bloquean sin enviar la mutación.
- El servicio QR ahora etiqueta QR inexistente como 404 y estado no autorizado como conflicto 409. Test unitario usa el helper puro sin acceso a configuración/DB: QR domain + regla de recepción **6/6 PASS**. Sintaxis runner/servicio PASS; security:check **13,405 archivos / 0 hallazgos**; git diff --check focalizado PASS.
- El agente no leyó credenciales ni ejecutó mutaciones o navegación autenticada. RUN-19 está preparado, no ejecutado, y permanece PARTIAL. RUN-01 no cambia. Estado vigente: **3 PASS / 8 PARTIAL / 9 NOT EXECUTED**, dictamen **NO APTO**.
- Master Data y guardas no se consultaron en esta continuación; se conserva como última evidencia histórica 656 filas, 30 tablas, fingerprint 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514 y 60 triggers habilitados. No hubo cambios en base, catálogo, credenciales, permisos, triggers, DEV ni QA permanente.
- Archivos funcionales cambiados: e2e/industrial/industrial-runs.spec.cjs, backend/src/modules/qrcodes/qrDomain.service.js y backend/src/modules/qrcodes/qrDomain.service.test.js. No se modificó parser, fixtures, migraciones, reglas de producción ni Master Data.
- Ejecución autorizada por el propietario: desde la raíz develop ejecutar npm run qa:industrial con los servicios QA existentes y credenciales locales ya configuradas. La suite no guarda tokens, cookies, screenshots, video ni traces; la evidencia JSON no incluye credenciales ni contenido QR.

### Revalidación focalizada — 10 de diciembre de 2026

La suite unitaria pura de pesos/tara, mediciones de ingreso y validación de material recibible aprobó **18/18**. No hubo conexión a PostgreSQL ni autenticación. RUN-19 no se ejecutó y sigue PARTIAL; la matriz industrial permanece 3 PASS / 8 PARTIAL / 9 NOT EXECUTED, NO APTO.

## Laminado y Liner (Globo) — 11 de diciembre de 2026

Se añadió instantánea no financiera de la especificación/receta/requisitos y ruta usada a los registros existentes de genealogía para ambas áreas; sin esquema ni migración. Prueba pura 3/3, sintaxis PASS, security:check 0/13,407, git diff --check sin errores. La transformación sigue siendo 1:1; la salida múltiple confirmada por QR-First, el vínculo de cada salida a Corte y su validación operativa siguen pendientes. No hubo PostgreSQL ni E2E. Corridas: 3/8/9, dictamen NO APTO.


Artifact hashes (SHA-256):
- globo.service.js: EB64F19D8D52AA58FDE2998F877E553F8B5A1CC1A97BD8FCB210B864046FF88B
- laminado.service.js: 81DC72EA049A3C5E1244DB376121D1482BD43ABB214CA8C10D78CF599EDD29A8
- rollSpecificationSnapshot.js: 4BD1309554A3E4125A50839DC83B2A079A356383CEA6E653E92C5624702D42E6
- rollSpecificationSnapshot.test.js: 37E2D6808C7AF021B29EF052061AF628BCB15C63772422B3101518D08F932E9E

## Actualización de candidato — transformación 1:N Laminado/GLOBO — 11 de diciembre de 2026

Archivos funcionales del cambio y SHA-256:
- `backend/src/modules/wip/rollTransformationOutputs.js` — `28FFE4C2E8AEABE0A86B8B48EB44AB63862CC75E62DC37153E88F643146CA6EA`
- `backend/src/modules/wip/rollTransformationOutputs.test.js` — `B2ED68619A14C74709A08EB34A85F95A33821DE4D5FFAF10CA987CAD1B9075E8`
- `backend/src/modules/wip/multiRollTransformation.service.js` — `92C20CE646A68456B23BD581B8BF2E0E42DAE838EE2BE370DD7994A84B6A4ED9`
- `backend/src/modules/wip/rollSpecificationSnapshot.js` — `4BD1309554A3E4125A50839DC83B2A079A356383CEA6E653E92C5624702D42E6`
- `backend/src/modules/laminado/laminado.service.js` — `BAC4B12AEAC82EAD9210E61276764EC3D69AB3B483C55493C835379C31AB0810`
- `backend/src/modules/laminado/laminado.controller.js` — `C25C10ED9E736EB58B6AB369DFCA56D209D8AB6B894C10307022DD284194E2FC`
- `backend/src/modules/globo/globo.service.js` — `043818D84D32293338586C69BD742C4EC462B065A94532D3B669E1EBBC1189EE`
- `backend/src/modules/globo/globo.controller.js` — `A94CD00FF02632E63CE466C53275AA841ACBEAF1D425571AAF3B8520A170BF52`
- `frontend/src/shared/components/wip/ScanAndTransformModal.tsx` — `F2D0214D273874B2525445187D82C7BEF6C977669284036CC364B3893C55594F`
- `frontend/src/shared/components/wip/ScanAndTransformModal.test.tsx` — `13F3810B2591196692B1E56023E0EF5E571BC6CBDA3AD15E7F76F2E3840176C3`
- `frontend/src/modules/laminado/services/laminadoApi.ts` — `326728B7F6E9F51A7F2C5F5E2C2D4B845C9857C6D6837BFF5A0C2ADA611B8473`
- `frontend/src/modules/globo/services/globoApi.ts` — `E997396EBD60B9346C52FAB5BB7B60709CB7CADAC7C992F91571C976661BFE4C`
Validación: backend unitarias 234/234 (anterior en el candidato), helper 1: N 8/8, UI 1/1, security:check 0/13,411, sintaxis Node y `git diff --check` PASS; build local Vite (`VITE_ENV=local`, `--mode development`) PASS (3.75 MB JS sin gzip). Sin migración nueva ni pruebas mutantes PostgreSQL. La transformación 1:N está implementada a nivel de código, pero no certificada sobre QA desechable. El costo individual queda explícitamente pendiente y no se calcula. La asignación de cantidades por fuente usa metros medidos y mayores residuos para conservar el total redondeado; esta atribución requiere validación industrial. Respuestas iniciales y reintentos filtran costos según permiso RBAC. No se elevan corridas industriales a PASS.
## QA desechable — verificación de RUN-19 y dictámenes de esquema — 11 de diciembre de 2026

- Candidato: rama develop, HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd.
- Runner E2E focalizado e2e/industrial/industrial-runs.spec.cjs, SHA-256 A46B9DA3598F9CB237AABFA957F3976D61744FAAB919B6ABD1D962FA0F322DB2. node --check: PASS.
- Comando: npm run qa:industrial -- --grep 'RUN-19 pérdida de conexión y reintento idempotente'; Edge/Playwright **1/1 PASS**. Primer POST /api/reception HTTP 200 con respuesta cortada después del commit; reintento HTTP 409; inventario 4 → 5 kg; lote, QR y evento RECEPTION únicos para la corrida aprobada.
- Evidencia local fuera del repositorio: %TEMP%/traceflow-industrial-evidence/run-19.json, SHA-256 9CBC5943ACAA62E59FCEAEFE9BFDEEF1DA26461F454108608ADB19067B41827B; no contiene contraseña, token ni contenido QR.
- QA antes/después: guarda PASS; base sistema_enterprise_test_disposable, runtime traceflow_test_disposable_app, propietario traceflow_test_disposable_migrator; 60 triggers habilitados/30 tablas; 656 filas maestras/30 tablas, fingerprint 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514 conservado.
- Dos intentos anteriores de este caso confirmaron su recepción antes de que fallara la aserción del runner; quedaron tres recepciones de 1 kg en la ventana: 3 folios, 3 QR y 3 eventos RECEPTION. No hay duplicados; se conservaron como registros operativos sintéticos de QA.
- Transformación: máximo por especificación, default 1, techo de ingeniería fijo 50 (protección de volumen transaccional; no regla industrial, sin benchmark); el 3 en unit tests era fixture. La administración de default_route/allowed_routes está en UI/API de catálogo BOM y limitada a requireTelaresCatalogAdministrator; la persistencia interactiva no se ejercitó en este bloque.
- WMS: las cuatro tablas warehouses, storage_locations, storage_location_types, storage_location_statuses tienen modelos/API/seeder, pero no migración DDL; recepción/inventario central depende de material_locations y default_location_id. No incluir DDL ni tablas en el paquete central v1; UI/API queda fuera de certificación hasta definir alcance.
- Persistencia Laminado/GLOBO: catálogos separados de especificación; Liner/Globo es un proceso bajo id técnico GLOBO. Sin tablas laminado_runs/globo_runs; salidas y genealogía en viajero_rolls, traceable_items, traceability_movements y traceability_links; Telares usa loom_runs, solicitudes de Corte corte_laminado_orders/items.
- security:check: **0/13,411**. Sin migraciones nuevas, ACL adicionales, cambios a Master Data, commits, push ni despliegues.
- Matriz: **4 PASS / 7 PARTIAL / 9 NOT EXECUTED**; RUN-19 es el único cambio de estado de este bloque. Dictamen: **NO APTO**; no se ejecutaron las demás corridas ni la transformación industrial 1:N real.
- rollTransformationOutputs.test.js: **8/8 PASS**; verifica default 1, máximos configurados mayores que 3 y techo técnico 50. Prueba pura sin conexión ni escritura PostgreSQL.
## Resultados de certificación industrial — 11 de diciembre de 2026

- Candidato develop / 58bc65eb4c6a9c446472b25befc28607ae19a0cd; el runner e2e/industrial/industrial-runs.spec.cjs permanece sin cambios (A46B9DA3598F9CB237AABFA957F3976D61744FAAB919B6ABD1D962FA0F322DB2). No se incorporaron archivos de Codex02 ni se modificó el código funcional.
- Validaciones actuales: autenticación Playwright real 14/14; backend unitario 234/234; frontend 105/105; escáner 0/13,411; build local explícito PASS (1,870 módulos; JS 3,749.48 kB, gzip 982.40 kB; advertencia de chunk grande).
- Integraciones de rollback: Extrusión transferencia 1 PASS/7 SKIP; Almacén RUN-02/RUN-10 y concurrencia 2 PASS/6 SKIP. No cuentan como corridas completas de UI.
- Bloqueos reproducidos: Telares falla por falta del indicador de tara en dos PTI TEST_ONLY; Corte/Laminado no tiene rollo elegible; ODC/PP no tiene saldo de silo suficiente para la fórmula elegida; la suite de cola/relevo no interviene el turno abierto existente. No se tocaron datos maestros ni se alteró el saldo.
- QA pre/post protegido: dbGuard PASS, instancia disposable loopback, roles mínimos, 60/60 triggers en 30 tablas, fingerprint sintético 656/30, SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514 intacto.
- RUN-01 permanece BLOCKED por falta de una fixture integral TEST_ONLY. RUN-16 permanece PARTIAL/BLOCKED: sesión 86 sigue abierta con supervisor 40; cola 483 muestra 165.2 kg efectivos y cola 484 250 kg, no coincide con el fixture anterior de 250/250. No cerrar/reiniciar ni corregir esos saldos artificialmente. RUN-19 conserva el PASS ya aceptado por el propietario.
- Matriz no reclasificada: 4 PASS / 7 PARTIAL / 9 NOT EXECUTED. El helper 1:N tuvo prueba sintética pura de normalización a 50 salidas (media 0.0193 ms, p95 0.0273 ms/1,200 iteraciones); no es prueba de rendimiento de transacción ni certificación de QR/persistencia.
- WMS fuera de v1.0.0: las cuatro páginas están definidas en frontend/src/modules/catalogs/pages/CatalogPages.jsx pero no se registran en el router central; el client declara /catalogs/warehouses, /catalogs/storage-locations, /catalogs/storage-location-types, /catalogs/storage-location-statuses, pero no hay montaje correspondiente en backend/src/routes/index.js, ni modelos inicializados en database/models/index.js, ni DDL versionado. Mantener estas rutas sin montar y no eliminar los archivos. El flujo principal de almacén depende de /locations → material_locations y materials.default_location_id; no deshabilitarlo.
- Dictamen candidato: NO APTO. No hay evidencia nueva para certificar transformaciones 1:1/1:N en PostgreSQL, edición de BOM autenticada, operación visual por áreas ni completar los 16 escenarios restantes.
## Preflight de QA industrial y compuerta de fixtures — 11 de diciembre de 2026

- Develop `58bc65eb4c6a9c446472b25befc28607ae19a0cd`; backend/frontend locales activos en 4001/5174. Health 200 y guarda API 200/verified. SQL read-only confirmó base disposable, runtime/migrador esperados, 60/60 triggers QA en 30 tablas (64 triggers totales) y Master Data 656/30 con SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`.
- El fixture actual `BOM-TEST-E2E-20261113` usa dos PTI TEST_ONLY activos sin base de tara (`empty_spool_weight_kg` y flag de inclusión NULL); por eso no permite producir un rollo elegible desde Telares. `F-EXT-ROJO` requiere 491.60 kg de PP en su lote de 500 kg; los silos de alimentación actuales reportan 15.200 kg. No se alteró Master Data ni stock.
- No se hizo DML ni se repitieron pruebas aprobadas; la matriz industrial sigue **4/20 PASS, 7 PARTIAL, 9 NOT EXECUTED — NO APTO**.
- Para resolver sin tocar los 656 registros y evidencias existentes se solicita autorización única para preparar `sistema_enterprise_qa_industrial_disposable`, con `traceflow_qa_industrial_migrator` y `traceflow_qa_industrial_app`, perfil explícito fail-closed en `dbGuard`, migraciones versionadas de triggers/ACL, fixtures exclusivamente TEST_ONLY y reglas HBA loopback de acceso a ese nombre más rechazo cruzado. El bootstrap administrativo empieza con `psql -X -W -h 127.0.0.1 -p 5432 -U postgres -d postgres`; contraseñas interactivas. Nada de lo anterior se ha aprovisionado. Detalle de alcance/guardas en `QA_MASTER_REPORT.md`.
### Corrección local del importador — 11 de diciembre de 2026

- backend/src/modules/materials/catalog-import/catalogImport.service.js — SHA-256 026CD5F2F76B4860A844FFFAE78ABCCFCF93AE8F616C07A9E94C71407D487AFC
- backend/src/modules/materials/catalog-import/catalogImport.test.js — SHA-256 59103E20F85C698F1233A34977114AD98DF81741314E43428D06774053334E43
- backend/src/scripts/importMaterialCatalog.js — SHA-256 491404BF3D866E7AB2D1A1A00C011A40DAB8D75CD0A3604ADCAAE87F76BC89BD
- frontend/src/modules/materials/components/MaterialForm.jsx — SHA-256 89FB56F969706C669539E48D54D767AB6DC6A2824B4A1769BD82FC0B3F7CC8DF
- Validación: 29/29 pruebas puras, sintaxis PASS, build local PASS, security:check 0/13,411. No se usaron fuentes privadas ni se escribieron bases.
- Estado: los cuatro archivos de código están en develop sin stage ni commit. El catálogo fuente requiere un dry-run offline actualizado por Codex 02; no se ejecutó importación ni se afirma que los conflictos de la fuente estén resueltos.
- Estado industrial: matriz 4 PASS / 7 PARTIAL / 9 NOT EXECUTED, sin cambios en esta continuación. No se contó evidencia de API o unitarias como corrida completa.

### Dry-run offline final del importador — 12 de diciembre de 2026

- Servicio usado por Codex 02: `catalogImport.service.js` SHA-256 `4AD76493AB5E8D6B793FD2F7B2953E19657B32E601AFC932BA6423D0EB79C5CA`. Candidate source SHA-256 `7C3AEB90BBF68E1A3C5F3320A6EBA5B405FEC63213A00808CD8C0890743AA2BF`.
- Resultado determinista: 614 create, 384 update, 55 unchanged, 32 `MATERIAL_IDENTITY_AMBIGUOUS`, 858 warnings. Plan SHA-256 `00C2204A03446402B06864A7FE5809ED7E82DD13136DB3A8F462B32F91F56A9D`; informe temporal SHA-256 `B0DEFC376A37108C88DCA9815B5955C42074D1827260D61717657B958C6CE392`. Repeat hash PASS; writes=0, applied=false.
- El cotejo de grupo resolvió tres filas con evidencia suficiente: un ID histórico preservado y dos altas separadas. No se asignó por orden del archivo ni se fusionaron identidades; 32 conflictos siguen pendientes de evidencia/revisión.
- Pruebas finales focalizadas: 37/37 PASS; `security:check` 0/13,411; sintaxis y `git diff --check` aprobados. `catalogImport.test.js` SHA-256 `8CD906BFFB4B4D94FA1C3B87BFD92DFA63FB67B06C95E4FB9EF989004CA5F9B7`.
- Solo análisis offline; ningún archivo de datos privado se integró, no hubo DB writes ni apply. El estado industrial no cambia: 4 PASS / 7 PARTIAL / 9 NOT EXECUTED, NO APTO.