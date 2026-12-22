# Auditoría QA integral — TraceFlow MES

**Estado: ejecutada parcialmente, no aprobada para una corrida industrial completa.** El entorno local se verificó y se hizo una prueba UI real de recepción y ODC Almacén → WIP Globo. La conciliación detectó un defecto P1 en el respeto de presentaciones/FIFO. Las otras áreas se revisaron en modo lectura. No se modificó código funcional ni Master Data.

## Resumen ejecutivo

- API, Vite y PostgreSQL locales respondieron. La conexión observada fue `sistema_enterprise` en `127.0.0.1:5432`, `NODE_ENV=development`.
- Se tomó respaldo previo. Las huellas de 30 tablas maestras coinciden después de la prueba.
- La interfaz permitió registrar una recepción de prueba y crear/surtir ODC para Globo usando captura manual del QR impreso. La interfaz prometió un paquete de 10 kg, pero el surtido tomó solo 1 kg desde un lote equivalente anterior sin presentación y no entregó los 9 kg restantes al WIP. Defecto `QA-ODC-PACK-001`.
- La acción lateral “Recepción” se reprodujo dos veces abriendo el escáner QR sin navegar a la pantalla de recepción (`QA-WH-NAV-001`).
- Existía un turno de Extrusión abierto y vencido del 23/11, con 494.840 kg de mezcla activa en cada una de las Extrusoras 2 y 4. No se modificó para proteger registros preexistentes. Bloquea una prueba limpia hacia Telares.
- En esta continuación se verificaron dos relevos consecutivos sin QR: SUPREL recibió Turno 2 (25/11) con 989.680 kg digitales; el turno quedó listo para entrega y `supervisor_extrusion` recibió Turno 3 exactamente a las 22:00 programadas. La UI y el dashboard mostraron al supervisor entrante, las dos mezclas y los saldos preservados (494.840 kg cada una); tras recargar, Turno 3 siguió abierto. No se agregó producción, consumo ni merma. El test backend de integración cubre la recepción digital en transacción con rollback. La consulta SQL directa fue rechazada con `EACCES` al socket local; persistencia corroborada por la UI tras recargar y por datos del dashboard servidos por el backend.
- Revisión de lectura encontró fechas `—` en salidas recientes del QR viajero y rutas históricas que difieren del rótulo de algunas fichas actuales (`QA-TEL-UI-001`, pendiente de confirmar con genealogía persistida).
- Pruebas: backend reglas Extrusión 38/38; reglas Telares 33/36; frontend Vitest 31/31; build pasa con chunk grande; lint falla con 127 problemas.

## Estado por área

| Área | Alcance hecho | Estado |
|---|---|---|
| Almacén | Recepción QA, ODC Globo, escaneo manual QR, movimiento e inventario/WIP conciliados | Parcial; defecto P1 |
| Extrusión y Mezclas | Turno observado; no se preparó ni consumió mezcla | Bloqueada por turno previo con mezcla activa |
| Telares | Catálogo, terminal, formulario de scrap e historial QR en lectura | Parcial; sin producción nueva |
| Laminado | Catálogo y WIP en lectura | Parcial; sin producción nueva |
| Lainer/Globo | Catálogo, estación, WIP y ODC en lectura; ODC QA llegó a WIP | Parcial; sin proceso productivo/PTI |

Cobertura funcional total y tasa de aprobación E2E no calculables. El muestreo no cubre todas las acciones ni una corrida multiárea.

## Veredicto

**No declarar lista una corrida real ni 100% funcional.** El relevo digital sin QR está corregido y verificado. Primero corregir y repetir el defecto de empaque/FIFO; después completar las corridas de Extrusión y Telares con genealogía y revisar las áreas restantes.

En esta continuación se aplicó el cambio funcional del relevo digital sin QR y el ajuste del texto guía. Se iniciaron dos sesiones de turno locales y se transfirieron únicamente los saldos digitales ya registrados; no hubo migraciones, limpieza, reversas, commits, push ni despliegues. El lote QA de recepción permanece disponible; el movimiento de 1 kg al WIP Globo desde el lote preexistente permanece como evento auditable.

Ver matriz, registro de defectos, reporte multicorrida, conciliación, trazabilidad y UX en los archivos de esta carpeta.

## Checkpoint Release Readiness — 5 de diciembre de 2026

**Estado:** ejecución en curso; no certifica la liberación ni las 20 corridas industriales.

### Candidato y reproducibilidad de resultados

- Candidato de esta verificación: proyecto principal C:/Users/maicr/OneDrive/Desktop/Demo, HEAD 58bc65e, árbol de trabajo con cambios pendientes preexistentes. El índice estaba vacío; no se hizo commit.
- Las cifras históricas no describen el mismo conjunto de pruebas: 181/184 aparece en docs/audit/QA-02-RECONCILIATION-STATUS.md; 151/154 fue reportado en la instrucción de Release Readiness, pero no se encontró una ejecución ni artefacto que permita reconstruir su comando/configuración. La suite actual del proyecto principal contiene 195 pruebas. No se eliminaron pruebas para reconciliar esos números.
- Worktree separado y principal difieren en archivos y pruebas. El principal ejecutó 76 pruebas frontend en 22 archivos; el worktree 78 en 24 archivos. No se mezclaron sus conteos.

### Resultados ejecutados

| Verificación | Resultado actual | Alcance y observación |
|---|---|---|
| Backend test:unit | **FAIL, 192/195** | Tres fallos de contrato de rutas Telares hacia Globo/Laminado; se conservan sin alterar expectativas ni reglas industriales. |
| Frontend npm test -- --run | **PASS, 76/76** | Principal; 22 archivos de prueba. |
| Frontend npm run build | **PASS con advertencia** | Bundle JS 3,733.25 kB minificado / 978.42 kB gzip; Vite advierte que supera 500 kB. |
| security:check | **PASS** | Escaneo local anterior en esta intervención, sin hallazgos. |
| dev:check | **PASS** | Configuración local identificada; 163/164 migraciones reportadas en el perfil verificado. |
| db:verify:local | **PASS, solo lectura** | DEV sistema_enterprise, 641 materiales activos reportados por el verificador. |
| test:integrity | **PASS, solo lectura** | 30 tablas / 2,972 registros; SHA-256 aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83. |
| Suites locales de integración | **5 suites focalizadas PASS** | ODC/FIFO, cola/rack de Extrusión, relevo, traslado y Telares TEST_ONLY. Cada módulo se habilitó de forma individual; los demás casos omitidos no cuentan como aprobados. |

El runner verificó el destino desechable antes de las pruebas mutantes. La suite de Telares completa rack/fileta, corrida, rollo QR, genealogía y solicitud/recogida de Laminado dentro de una transacción que se revierte. El recheck en QA desechable confirmó cero filas persistidas para el QR, rollo, orden y corrida de prueba, y saldos de fileta restaurados. El fixture usa una ruta sintética TELARES → LAMINADO; esto verifica el mecanismo técnico, no valida la ruta industrial del cliente.

La suite corteLaminadoFlow.local.integration.test.js no se ejecutó como éxito industrial: sus precondiciones y aserciones requieren un destino Telares → Laminado todavía no confirmado. No se modificó esa regla.

### Prueba E2E y preservación

Se adaptó únicamente el fixture de prueba backend/test/telaresE2E.local.integration.test.js para usar los dos usuarios sintéticos QA existentes, con su identidad/roles comprobados, en vez de depender del usuario de fixture ausente nexus. No cambió código de negocio. Resultado: 1 PASS, 0 FAIL, 5 SKIP en el módulo; SHA-256 previo 359E5280D59DFE231285A326E2D90E4DBE1506A639750D361E033AD88CF3EC4A, posterior 0956EDB06241EED1724875D7702A0F41E9BDF99C450EF7D1BC9FAE4E483345B5. Respaldo individual del archivo: %LOCALAPPDATA%/TraceFlow/release-readiness/backups/20261205-telares-fixture/telaresE2E.local.integration.test.js.

No se escribieron DEV ni QA permanente. Master Data real mantuvo el resultado protegido de 2,972 registros / 30 tablas. Sin migraciones, commits, push o despliegues.

### Navegación y estado operativo observados

- Se revisaron en navegador local autenticado como Superadministrador, en modo lectura: Dashboard, inventario de Almacén, terminal de Extrusión, asistente de Mezcla, terminal de Telares y lista ODC.
- Viewports simulados: 320×720, 390×844 y 1440×900 en algunas rutas; no son dispositivos físicos ni una revisión de todos los roles/rutas. No se observó desbordamiento horizontal del documento en esas vistas.
- El navegador estaba conectado a la aplicación local que no expuso el health check de destino desechable (404). Por ello no se hicieron acciones mutantes desde UI y la navegación no certifica flujos de escritura. La cámara no fue autorizada ni probada.
- En Extrusión, la aplicación mostró una sesión existente vencida con dos mezclas activas y cierres pendientes. Una consulta de solo lectura identificó la sesión del 1 de diciembre de 2026 en DEV. Se dejó intacta; requiere conciliación autorizada de supervisión/operaciones. No se debe sortear la guarda de cierres.
- Se había observado un aviso React de claves duplicadas durante una navegación anterior a Telares. La repetición controlada en la ruta no lo reprodujo ni identificó una lista/clave culpable; permanece como defecto por reproducir, sin cambio especulativo.

### Cola persistente

| Estado | Actividad | Evidencia / siguiente paso |
|---|---|---|
| DONE | Verificaciones seguras de seguridad, integridad local, frontend y build | Resultados de este checkpoint; preservar los tres fallos conocidos de rutas. |
| DONE | Cinco suites focalizadas en QA desechable | Resultados individuales; casos SKIP siguen pendientes. |
| READY | Completar inventario de rutas, controles y acciones obligatorias por rol | Generarlo desde rutas/contratos y ejecutar en perfiles sintéticos no mutantes; la sesión UI vista solo acredita Superadministrador. |
| READY | Auditar flujos mutantes de Almacén/Mezcla/Extrusión mediante UI | Primero levantar UI contra verifyDisposableTestTarget; el navegador actual no apuntó a QA desechable. |
| BLOCKED | Conciliar el turno vencido de DEV con mezclas activas | No alterar desde agente; requiere que responsable de planta determine cierre/relevo y custodia. |
| BLOCKED | Aprobar rutas industriales Telares → Globo/Laminado | Mantener destinos no confirmados fuera de corridas de aceptación. |
| READY | Investigar el aviso de clave duplicada en Telares | Reproducir con logs/stack y datos de QA; corregir solo al identificar clave y consumidor. |
| NOT EXECUTED | Suite de Corte/Laminado con destino Telares | Bloqueada por definición de ruta, no por infraestructura técnica. |
| NOT EXECUTED | 20 corridas industriales independientes con conciliación completa | No se asignan números de corrida a suites de prueba; hacen falta IDs, estados iniciales, balances, QR y genealogía por corrida. |
| NOT EXECUTED | Certificación UX para todos los roles, cámaras/dispositivos físicos y smoke de instalación productiva | No hubo sesión UI contra QA desechable para mutaciones, cuentas separadas para cada rol en navegador, hardware físico ni especificación del servidor/impresora. |

**Dictamen de este checkpoint: NO APTO PARA PRODUCCIÓN.** Hay progreso técnico verificable en pruebas aisladas, pero el total de funcionalidades y corridas obligatorias no está inventariado/ejecutado al 100%; quedan tres fallos unitarios de rutas, validación industrial de destinos, recorridos mutantes por UI y reconciliación del turno de DEV.
### Verificación complementaria del historial de migraciones QA

Lectura realizada el 5 de diciembre de 2026 con el rol migrador desechable, identidad validada (base sistema_enterprise_test_disposable, propietario traceflow_test_disposable_migrator, 127.0.0.1:5432) y transacción READ ONLY:

- Archivos de migración presentes en el candidato principal: 171.
- Registros en public.sequelize_meta: 171.
- Pendientes: 0.
- Registros aplicados sin archivo correspondiente: 0.
- Primera y última migración coinciden con el orden cronológico del repositorio; la última es 20261205150000-reconcile-extrusion-preparation-indexes.js.
- No se ejecutaron migraciones.
- El conteo 163/164 de dev:check citado arriba corresponde a su verificación local/DEV, no a QA desechable. QA disposable queda conciliada 171/171.
### Conciliación de conteos y servicios QA

- En el candidato principal, test:unit es 192/195; en el worktree dio 121/126. Los tres módulos characterization.contracts, qr-identity-requests.service y qr.traceability-tree fallan al inicializar en el worktree con MISSING_DB_USER antes de ejecutar sus subpruebas, porque ese snapshot no dispone de configuración local. En main esas suites cargan; el script principal además incluye role-creation-policy.test.js, ausente del comando del worktree. Los cinco fallos del worktree no son comparables a los tres fallos Telares del principal.
- El 151/154 entregado como cifra histórica no tiene comando, log ni artefacto localizable; 181/184 aparece en un reporte previo. No se puede determinar retrospectivamente por qué aquel conteo cambió. La evidencia comparable actual es la ejecución explícita de main: 192/195.
- Servicios iniciados para interfaz QA: backend local 127.0.0.1:4001 y frontend 127.0.0.1:5174. Health check responde PASS y confirma el runtime sobre sistema_enterprise_test_disposable; la página de login carga HTTP 200. No se autenticó en UI ni se enviaron escrituras. Existen cuatro actores sintéticos activos de Extrusión/Telares, pero no se encontró una credencial de aplicación verificable para iniciar sesión. Los servicios permanecen activos y sus logs locales están en %LOCALAPPDATA%/TraceFlow/release-readiness/qa-services/.

### Registro individual de las 20 corridas industriales

Estado significa corrida completa con balance, movimiento, estado, QR y genealogía comprobados. Una suite focalizada relacionada no convierte por sí sola una corrida en PASS.

| ID | Escenario | Estado | Evidencia / faltante |
|---|---|---|---|
| RUN-01 | Flujo normal Almacén → Mezcla → Extrusión → Telares | NOT EXECUTED | No se ejecutó una cadena única multiárea con conciliación final. |
| RUN-02 | Recepción de varios lotes | PASS | UI QA: 5 kg recibidos en dos lotes; agregado 5→10 kg y dos eventos QR de recepción; sin movimiento extra de inventario según contrato. Evidencia 2026-12-09. |
| RUN-03 | Consumo FIFO | PASS | Corrida persistida por UI develop: ODC 5 kg en dos lotes FIFO (2+3), escaneo en orden, saldo 5→0 kg, dos movimientos y eventos QR ligados a cada lote; ver evidencia 2026-12-10. |
| RUN-04 | Mezcla en un contenedor | NOT EXECUTED | Sin preparación de mezcla por UI/servicio con balance completo. |
| RUN-05 | Mezcla en múltiples contenedores | NOT EXECUTED | No se comprobó distribución industrial total y sobrantes en una corrida independiente. |
| RUN-06 | Traslado entre extrusoras | PARTIAL | Suite focalizada de traslado PASS; no constituye corrida completa de cambios y balance interárea. |
| RUN-07 | Cambio de producción | NOT EXECUTED | Sin corrida independiente con mezcla/cola/estado inicial y final. |
| RUN-08 | Cambio de PTI | NOT EXECUTED | No se verificaron incompatibilidades, cantidades y genealogía de salida en una corrida. |
| RUN-09 | Cambio de rack | PARTIAL | Suite de cola/rack PASS; falta corrida completa y conciliación de custodia/cantidades. |
| RUN-10 | Material insuficiente | PASS | UI autenticada no ofrece el material agotado; rechazo API autenticado 400 y snapshot persistido sin cambios, evidencia 2026-12-09. |
| RUN-11 | Consumo parcial autorizado | NOT EXECUTED | Sin aceptación industrial ni resultado persistido que delimite el parcial autorizado. |
| RUN-12 | Scrap | NOT EXECUTED | No hubo registro y conciliación de scrap. |
| RUN-13 | Merma | NOT EXECUTED | No hubo pesaje/registro y conciliación de merma. |
| RUN-14 | Reproceso | NOT EXECUTED | No se probó una ruta de reproceso confirmada. |
| RUN-15 | Custodia | PARTIAL | E2E TEST_ONLY de Telares probó recogida/transferencia a Laminado bajo rollback; no valida autorización industrial de destino. |
| RUN-16 | Relevo de turno | PARTIAL | Suite focalizada de handoff PASS con rollback; no se cambió ninguna sesión operativa real. |
| RUN-17 | Escaneo incompatible | PARTIAL | Telares E2E rechazó QR inválido y recogida duplicada; falta prueba del material/PTI incompatible específico. |
| RUN-18 | Operaciones concurrentes | PARTIAL | Dos contextos UI independientes completaron recepciones únicas y conciliaron saldos; no quedó evidencia temporal que pruebe solapamiento real de ambas mutaciones. |
| RUN-19 | Pérdida y recuperación de conexión | PARTIAL | Se comprobó el estado de reintento de UI y una falla anterior al backend; faltan mutación real, persistencia y prueba de idempotencia tras perder la respuesta. |
| RUN-20 | Múltiples rollos y genealogía | PARTIAL | E2E generó un rollo y comprobó genealogía con rollback; no probó múltiples rollos de una corrida persistida. |

Estado vigente reconciliado: **3/20 PASS**, **8 PARTIAL**, **9 NOT EXECUTED**. Los parciales no se cuentan como aprobados. RUN-01 integral permanece NOT EXECUTED. Las rutas de ROLLO_TELA a Liner (Globo) solo proceden si la ficha activa las autoriza; no hay ruta universal.

**Acceso manual pendiente para UI QA:** usar en el navegador QA una cuenta sintética existente, ingresando su contraseña localmente y sin compartirla por chat. La autenticación de usuarios reales está fuera del alcance. Para roles que no tienen actor sintético disponible aún se requiere fixture de usuario asociado a un rol industrial ya existente, sin crear roles nuevos.
### Actualización de Hooks, regresión y estado de corridas — 2026-12-05

Se integraron al proyecto principal únicamente cambios focalizados: RolesPage mantiene estables sus Hooks al cambiar el permiso, preserva la denegación de acceso y no consulta roles mientras falta roles.read; el cambio conserva la lógica de administrador por área que ya estaba en el archivo. ReceptionProvider mantiene el mismo bloqueo por rol, declara los Hooks en todos los renders y evita conectar el escáner o resolver QR de URL cuando el usuario no está autorizado. Almacén y Recepción expresan el fallback de parseo QR sin catch vacío. Se agregaron pruebas para transición de permiso en Roles y Recepción.

Validación del proyecto principal posterior: frontend **78/78 en 23 archivos**; pruebas focalizadas de Roles/Recepción **3/3**; ESLint focalizado de los cinco archivos **PASS**; build **PASS** con 1,870 módulos, JS 3,733.35 kB (978.47 kB gzip) y advertencia de chunk >500 kB. El lint global permanece en **83 errores y 9 advertencias** en archivos ajenos al parche, principalmente imports/variables no usados y reglas de Fast Refresh/React Hooks; no se aplicó autofix masivo. git diff --check global señala dos espacios finales preexistentes en backend/src/shared/security/accessRules.js:48,82, que no fue modificado por esta integración; el diff específico de los archivos de este parche no presenta errores de whitespace.

La matriz individual se contó desde sus 20 filas: **0 completas PASS, 7 PARTIAL y 13 NOT EXECUTED**. Se corrigió el resumen previo que decía 8/12. Los parciales son pruebas técnicas reversibles y no se elevaron a corridas completas.

La cifra **181/184** sí consta en docs/audit/QA-02-RECONCILIATION-STATUS.md, que atribuye tres fallos de rutas Telares. **151/154** fue un resultado comunicado pero no se localizó su log, comando completo ni configuración; no se puede reconstruir la causa exacta de esa diferencia. En la ejecución reciente del worktree, backend npm run test:unit dio **121/126**: tres suites abortaron en inicialización por MISSING_DB_USER del snapshot y las expectativas de rutas Telares permanecen fallidas; por ello no es comparable con 151/154. El principal conserva su verificación anterior **192/195**, con tres fallos de contrato de rutas Telares.

El usuario aún no completó la autenticación manual en la pestaña QA; por tanto no se verificaron acciones UI mutantes ni navegación autenticada por rol sobre el destino desechable. Sin commits, push, migraciones, escrituras en DEV/QA permanente ni despliegues.
Detalle del lint actual: ESLint analizó 171 archivos JS/JSX: 75 errores no-unused-vars, 6 react-refresh/only-export-components, 2 no-extra-boolean-cast y 9 advertencias react-hooks/exhaustive-deps. En ese conjunto no quedan errores react-hooks/rules-of-hooks tras las correcciones de Roles y Recepción. El análisis de lint del proyecto no incluye TSX con la configuración actual.
### Verificación anónima y minimización del endpoint QA — 2026-12-05

- Un GET anónimo a /api/warehouse/inventory fue rechazado con HTTP **401**. Es una comprobación negativa de autenticación, no certifica RBAC por rol.
- La comprobación local de /api/health/test-target mostró que su respuesta anterior incluía metadatos internos de conexión. No incluyó contraseñas. El controlador ahora conserva verifyDisposableTestTarget en el servidor y responde únicamente data.verified: true; el runner comprueba esa confirmación y, por separado, valida su propia conexión Sequelize.
- Se agregó una prueba focalizada de ese contrato. node --test test/envIsolationGuard.test.js: **13/13 PASS**.
- La solicitud al servicio QA ya levantado aún devolvió el formato anterior (ConfirmationOnly: false), mientras el archivo fuente y la prueba unitaria contienen el cambio. El proceso no parece recargar el módulo en caliente. No se reinició: no se pudo atribuir su árbol con certeza y la sesión manual de navegador continúa pendiente.
- Estado: **cambio integrado en código y prueba unitaria aprobada; validación del proceso QA en ejecución pendiente**. No se hicieron escrituras en base de datos.

- Tras integrar la respuesta mínima, backend security:check volvió a pasar: **0 hallazgos en 13,356 archivos**. La verificación del endpoint en el proceso que permanece activo sigue pendiente de una recarga segura del servicio.
- Se amplió la comprobación negativa anónima a GET /api/warehouse/inventory, /api/extrusion/queue y /api/telares/looms; los tres devolvieron **401**. Esto valida rechazo sin sesión, no permisos por rol ni acciones de operador.

### GET de catálogo de bajas y contratos de área — 2026-12-05

- El GET /api/warehouse/tipo-baja tenía DDL, ajuste de secuencia y un UPSERT que reactivaba/actualizaba los motivos en cada consulta. La migración versionada ya crea y carga el catálogo. Se integró únicamente la lectura de registros activos en orden de ID; la respuesta y los motivos visibles se conservan. Se protege así la integridad del catálogo durante una lectura.
- Prueba focalizada de la ruta con consulta Sequelize de escritura prohibida por mock: **1/1 PASS**. Guardas de aislamiento: **13/13 PASS**. security:check: **0 hallazgos / 13,357 archivos**. No se llamó la ruta contra la base para evitar la escritura que existía antes del fix. ESLint backend no se pudo ejecutar porque no hay configuración eslint.config en backend; el archivo sí se cargó en la prueba Node.
- La matriz estática confirma que las suites E2E de Telares/Corte invocan servicios directamente, por lo que no verifican los middlewares HTTP ni permisos efectivos por rol. Los GET anónimos de Inventario, Cola de Extrusión y Telares recibieron 401; tampoco sustituyen las pruebas autenticadas.
- Políticas pendientes, sin cambios aplicados: un comentario de Telares limita el acceso ejecutivo al dashboard consolidado, mientras la lista efectiva permite algunos roles ejecutivos en todas las rutas; y ODC permite WAREHOUSEMAN/ADMIN_ALM/SUP_ALM en scan/status/cancel, pero no el alias ADMIN_ALMACEN que otras rutas reconocen. Además, el wrapper frontend de Silos no coincide con el acceso backend de Extrusión. Debe confirmarse el contrato RBAC antes de cambiar permisos.
- La sesión de navegador QA continúa sin autenticación manual; la validación por pantalla/rol, los efectos UI, cámara y viewports siguen pendientes. La matriz conserva 0/20 corridas completas; este cambio no eleva el estado de liberación.

- **Precaución de ejecución:** el backend QA activo respondió con el contrato anterior del verificador después de la integración en disco. No se llamó a /warehouse/tipo-baja. Se infiere que el proceso aún tiene cargada la versión previa de sus rutas; no usar esa pantalla hasta recargar el backend. La atribución del proceso a un árbol concreto no pudo demostrarse, por lo que no se reinició.

### Checkpoint Release Sprint — 2026-12-06

#### Candidata y conciliación de árboles

- El checkout principal permanece en main, HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd, con cambios locales no confirmados. El índice está limpio. El worktree comparte HEAD, pero no representa una copia idéntica: con git status --porcelain=v1 -uall se contaron principal 67 modificados/64 no rastreados y worktree 46/67. Los conteos antiguos 45/61 no describen el inventario expandido actual. Clasificación por rutas y extensión: principal, 55 archivos de código, 23 pruebas, 13 archivos de migración, 34 documentos, 2 de configuración, 3 evidencias generadas y 1 otro; worktree, 37 de código, 20 pruebas, 13 migraciones, 12 documentos, 1 configuración y 30 evidencias generadas.
- La migración #173 y sus pruebas de contrato difieren en SHA-256 entre árboles por finales de línea CRLF/LF, pero el contenido normalizado coincide. El servicio inventoryDomain.service.js sí coincide byte por byte. El package.json principal incluye además role-creation-policy.test.js, ausente del script de pruebas del worktree; se preservó el conjunto principal.
- Se integró en el runner principal la serialización de archivos mutantes (--test-concurrency=1). El runner conserva la exigencia de backend/.env.disposable.local y la validación efectiva de verifyDisposableTestTarget. Hash runner antes/después: 97ADCAB41D8BB96BCA0685EB005FAB85E1C3C6131BD8A73A6E4789A14E88870D → C4387A60BEB3D4925FBEBD84E07109990C96264F9213DB046680551F505AFF7C.
- El helper de la prueba RUN-02/RUN-10 ahora lee inventario, lotes y movimientos secuencialmente dentro de la misma transacción; elimina la llamada concurrente de consultas PostgreSQL observada en la ejecución. Hash antes/después: 53080614C22DE9D249EA28CC0114095ECCD4CE6498B694664DEC9AC046374BAB → C2B20ABA7F8739587F2C0C5742774FDD462F0F0519518565D4A7C997CBD26D1E. Se guardaron respaldos puntuales en la carpeta temporal traceflow-release-sprint-final. No se modificó el índice ni se creó commit.

#### Validaciones actuales

- security:check: PASS, 13,363 archivos, 0 hallazgos. dev:check posterior a las corridas: PASS; DEV y QA permanente conectaron en loopback, 163/164 migraciones y huella Master Data común de 2,972 filas. db:verify:local: PASS, lectura de DEV. test:integrity: PASS, 30 tablas/2,972 filas, SHA-256 aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83.
- QA desechable: verifyDisposableTestTarget PASS; propietario de base y esquema traceflow_test_disposable_migrator; 30 tablas, 344 filas sintéticas, SHA-256 110a2de6fdfa03d10a65f530335bf99fc10150407c939719c9844577e61b0c87. El runtime no tiene INSERT/UPDATE/DELETE/TRUNCATE en ninguna de las 30 tablas maestras. 173 archivos de migración = 173 aplicadas, 0 pendientes, 0 huérfanas; #173 es la última. No se ejecutaron migraciones durante este checkpoint.
- Backend unitario: 209 pruebas, 206 PASS y 3 FAIL de rutas Telares ya identificadas. No se cambiaron reglas ni expectativas.
- Integración mutante serializada sobre QA desechable: 8 casos, 7 PASS y 1 FAIL antes de iniciar operaciones porque no hay un rollo local elegible para la ruta Telares → Laminado. Los otros seis archivos de suite aprobaron; el archivo RUN-02/RUN-10 aprobó ambos casos, incluida recepción concurrente con saldo agregado único. La suite bloqueada no se convirtió en PASS ni escribió datos.
- Frontend: 23 archivos/78 pruebas PASS; build PASS (1,870 módulos). El bundle JS es 3,733.35 kB (978.47 kB gzip) y conserva la advertencia de chunk superior a 500 kB.

#### QR y etiquetas

- Matriz TEST_ONLY de 100 identidades (22–120 caracteres), payload cifrado con generación aleatoria, corrección Q, quiet zone de 4 módulos, versiones QR 7–13 y PNG 600×600: el decoder/detector normal produjo entre 79 y 87 lecturas exactas por corrida; TRY_HARDER produjo 78/100. PURE_BARCODE produjo 97/100 a 600 px y 100/100 a 1,200 px en la corrida comparativa. El resultado cambia entre corridas porque el IV del cifrado es aleatorio. Esto reproduce sensibilidad del detector con matrices sintéticas; no demuestra que el cifrado o las identidades se alteren.
- Se generaron y rasterizaron temporalmente seis etiquetas PDF, dos por perfil 62×45, 62×55 y 62×62 mm. A 300 dpi el decoder normal recuperó exactamente las seis identidades; no hubo prueba física de impresora/cámara. Poppler advirtió que no tenía fuentes de display Symbol/ArialUnicode; el área QR sí se decodificó. No se cambió el formato ni las claves. El payload histórico fallido no está disponible para reproducción exacta.

#### Estado de liberación y bloqueos

- Las suites focalizadas no equivalen a corridas industriales completas. RUN-02/RUN-10 avanzan solo a cobertura parcial de servicio: faltan recorrido HTTP/UI autenticado, conciliación completa y evidencia de estado/genealogía por corrida. El registro de corridas permanece en 0/20 completas; ninguna suite focalizada elevó artificialmente ese conteo.
- QA-ODC-PACK-001 sigue bloqueado por la semántica industrial de un lote equivalente FIFO sin presentation_quantity. Los tres fallos Telares siguen sin cambio: falta la lista aprobada de fichas con ruta a Globo/Laminado y queda una expectativa de código de error distinta para Banda/Cintilla.
- No se autenticó el navegador con perfiles operativos en este checkpoint. La revisión visual por rol, la validación física QR, el caso histórico ZXing, las corridas integrales y el smoke de servidor productivo siguen pendientes. No se declara candidata apta para producción.

### Checkpoint ejecución funcional por roles — 2026-12-06

- Servicios: el servicio Windows `postgresql-x64-18` figura como Running, pero `pg_ctl status` informó que no hay servidor en ejecución. `pg_isready` no obtuvo respuesta por `127.0.0.1`, `::1` ni `localhost` en 5432. No hay listener en 4001, 5173, 5174 o 5175. No se detuvo ni reinició servicio alguno. Sin PostgreSQL y backend activos no se intentaron login ni operaciones mutantes; tampoco se leyó el archivo local de contraseñas.
- Operador de Telares: `OPERADOR_TELARES` permanece sin permisos de catálogo según el último inventario documentado. El backend lo admite por rol en `requireTelaresAreaAccess`; los endpoints de configuración y scrap aplican restricciones adicionales para administradores/supervisores. No se añadieron permisos RBAC. Se corrigió la navegación del sidebar para mostrar únicamente el Terminal de Telares a este rol aunque no tenga permisos de catálogo. El cambio se integró puntualmente, con respaldo previo `C:/Users/maicr/AppData/Local/TraceFlow/integration-backups/telares-operator-20261206/Sidebar.jsx.before`; hash anterior `55234532760DDF43102A025C1391FB46DA7B42395A3174AE6521774395137CE3`, posterior `9BB5227143C3F7FF27FE91CBD6223A6733DE3A9F154CA926389F30902E2D9035`.
- Validación del cambio integrado: prueba focalizada 1/1 PASS; frontend completo 79/79 en 24 archivos; build PASS (1,870 módulos; JS 3,733.57 kB, 978.51 kB gzip; sigue la advertencia de chunk >500 kB). Suite focalizada de RBAC/rutas en backend: 20/20 PASS. `security:check`: PASS, 13,364 archivos y 0 hallazgos. No se hicieron commits ni staging.
- `SUPERVISOR_EXTRUSION`: la inicialización migratoria de worktree tiene contrato de mocks 7/7 PASS, pero no se integró ni aplicó en QA. El perfil propuesto concede 9 permisos explícitos, mientras el inventario histórico reporta 22 en DEV/QA; sin el catálogo vivo no se demostró equivalencia funcional y no se debe certificar instalación limpia ni promover el perfil. La migración requiere conciliación del contrato completo y prueba PostgreSQL real en QA desechable.
- UPDATE de usuarios: el servicio de aplicación admite cambios de rol, contraseña, estado y `must_change_password` únicamente dentro de las rutas de administración autorizadas; el login actualiza metadatos de sesión. El verificador `configure-disposable-runtime-acl.js` no comprueba los privilegios efectivos de columnas de `users`. Con PostgreSQL inaccesible no se pudo verificar si el runtime solo actualiza metadatos o si tiene UPDATE más amplio. Esta compuerta de seguridad/funcionalidad queda BLOCKED; no se cambiaron ACL.
- Acceso autenticado visual, pruebas API por cuenta y las 20 corridas industriales: NOT EXECUTED en este checkpoint por falta de backend/DB disponibles. El historial mantiene 0/20 corridas completas. Los resultados previos 12/12 autenticaciones, 35/35 probes HTTP y 8/8 integraciones son evidencia anterior, no una repetición de esta ejecución.
- Índice Git: sin cambios staged; no hubo commit. La vista, credenciales, efectos secundarios y permisos efectivos de las cuentas necesitan repetición cuando el servicio QA vuelva a responder.

**Dictamen del checkpoint: cambio de navegación de operador integrado y validado en pruebas; auditoría funcional por roles, RBAC de instalación limpia y corridas industriales siguen sin certificar. La entrega permanece NO APTA PARA PRODUCCIÓN.**

### Checkpoint go-live — 2026-12-07

- **Árbol certificado por herramientas locales:** checkout principal en `main`, `HEAD=58bc65eb4c6a9c446472b25befc28607ae19a0cd`, cambios sin staging. El bundle actual es reproducible solo con la configuración explícita probada; no existe commit candidato.
- `npm run security:check`: **PASS**, 13,367 archivos, 0 hallazgos.
- `npm run test:frontend`: **PASS**, 79/79 en 24 archivos.
- Build Vite con `VITE_ENV=production`, URL HTTPS `/api` y `VITE_ENABLE_MOCKING=false`: **PASS**, 1,870 módulos; chunk JS 3,733.64 kB (978.57 kB gzip), advertencia >500 kB. Se comprobó que el bundle contiene el host provisional `traceflow-api-prod.onrender.com` y no localhost. El hostname no está aprovisionado y este build no se puede publicar.
- Build productivo sin `VITE_ENV`: **rechazado** por la nueva guarda. Se encontró que la compilación previa del árbol incorporaba `http://localhost:4000/api` desde `frontend/.env` al faltar `.env.production`; no se desplegó. La guarda ahora requiere ambiente/URL/mocking explícitos, valida HTTPS y bloquea LOCAL/UTA/domino de ejemplo en producción.
- `npm run test:unit` repetido de forma aislada: **202/212 PASS**. Las pruebas nuevas de identidad de ambiente y conexión migradora pasan; 7 pruebas de HTTP/DB no pudieron abrir sockets loopback por `EACCES` (puertos efímeros y `127.0.0.1:5432`), y persisten **3 fallos de contrato** en `telares.production-rules.test.js` y `telares.rules.test.js`, relacionados con rutas de producto Globo/Laminado. No se cambiaron reglas ni aserciones.
- `npm --prefix backend run db:verify:local`: **BLOCKED**, `connect EACCES 127.0.0.1:5432`. El fingerprint de solo lectura reportó DEV, 30 tablas/2,972 filas y SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83`; esta salida no sustituye la verificación de endpoint/usuario que falló.
- Repetición de cierre 2026-12-07: `npm run test:frontend` **PASS, 79/79 en 24 archivos**; `npm run security:check` **PASS, 13,367 archivos y 0 hallazgos**; pruebas focalizadas de configuración de ambiente, migrador, salud y aislamiento **PASS, 16/16**. Build explícito de producción **PASS**, 1,870 módulos, chunk JS 3,733.64 kB (978.57 kB gzip) con advertencia de tamaño. No se repitió el build contra un host real porque la API productiva no existe aún.
- Las corridas mutantes se intentaron únicamente mediante `npm run test:integration` con los siete flags y el guard de destino desechable. El guard detuvo la ejecución con `connect EACCES 127.0.0.1:5432`; **no comenzó ningún caso ni se escribió en QA**. Corridas industriales completas: **0/20**.
- No había backend, frontend ni listener PostgreSQL en los puertos locales consultados. No hubo autenticación UI/API por los doce usuarios sintéticos, pruebas de cámara, conciliación PostgreSQL de escrituras, ni escrituras en DEV/QA/Neon.
- GitHub confirmó `main` y `almacen`; no existen ramas remotas `develop`/`uta`. `main` y `almacen` aparecen sin protección, no hay rulesets. El conector no pudo consultar el endpoint de protección detallado (403). SHA desplegados de Vercel/Render no disponibles; el worktree MVC externo no pudo leerse por restricción del filesystem. No hubo commits, push, merge, tag ni cambios remotos.
- Se corrigieron dos riesgos de preparación: `/health` ahora informa `APP_ENV`; Sequelize CLI remoto separa runtime `DATABASE_URL` de `MIGRATOR_DATABASE_URL` directa, credencial distinta y TLS verificado; workflows manuales leen las variables por environment. Estos cambios tienen tests unitarios, pero aún no han ejecutado contra PostgreSQL real.

**Dictamen 2026-12-07: candidato funcional NO CERTIFICADO y NO APTO PARA PRODUCCIÓN.** Dependencias críticas: reactivar acceso a QA desechable bajo la guarda existente, resolver las decisiones industriales, conciliar RBAC/ACL, terminar 20 corridas con UI/API/PostgreSQL, reconstrucción limpia, y capturar el SHA y rollback de los despliegues UTA antes de cualquier cambio remoto.
### Sprint reactivado — 2026-12-07

**Dictamen de este checkpoint: NO APTO PARA PRODUCCIÓN.** La QA desechable volvió a responder bajo su perfil autorizado y la evidencia siguiente corresponde a las verificaciones de esta reanudación. No se declara certificada la experiencia visual ni las corridas industriales integrales.

- Backend y frontend QA: backend en 127.0.0.1:4001, frontend en 127.0.0.1:5174; health check y verifyDisposableTestTarget aprobaron. La identidad validada fue sistema_enterprise_test_disposable, runtime traceflow_test_disposable_app, PostgreSQL loopback con propietario migrador y marcador aceptado. No se reinició PostgreSQL ni se detuvieron procesos ajenos.
- Autenticación: las 12 cuentas sintéticas existentes pasaron POST /api/auth/login y GET /api/auth/me (12/12 cada uno); rol y área coincidieron. No se imprimieron contraseñas. Migraciones: 175 aplicadas y 0 pendientes; no se reaplicaron migraciones.
- SUPERVISOR_EXTRUSION: la inicialización versionada se integró al checkout principal. En QA permanecen 22 permisos: 19 del perfil explícito y 3 asignaciones históricas que no se eliminaron porque la protección de Master Data las bloqueó. Las pruebas contractuales RBAC aprobaron 15/15. WIP permitido respondió 200; catálogo general de fórmulas y administración de lotes QR respondieron 403 según política. No se redujeron capacidades persistidas ni se modificó una política industrial.
- OPERADOR_TELARES conserva cero grants de catálogo, igual que la fuente DEV consultada en solo lectura. La política explícita por rol/área permite las rutas autorizadas; no se le añadieron permisos arbitrarios.
- Permisos de users: runtime no tiene UPDATE de tabla. Solo puede actualizar last_login_at, session_token y updated_at; no puede modificar rol, contraseña, estado ni must_change_password. process_formulas es legible por runtime únicamente en id,name y no tiene permisos de escritura.
- Validación: backend unitarias 224/227 PASS; permanecen los tres fallos conocidos de rutas Telares/Globo/Laminado. Frontend 79/79 PASS. Contratos RBAC 15/15 PASS. security:check PASS (13,371 archivos, 0 hallazgos); dev:check, db:verify:local y test:integrity PASS. No se atribuyeron fallos nuevos.
- Master Data DEV y QA permanente conservada: 2,972 filas en 30 tablas, SHA-256 aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83. Huella sintética independiente QA desechable: 30 tablas protegidas, 656 filas, SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514.
- El build local con modo QA y endpoint explícito aprobó (1,870 módulos; bundle JS 3,733.57 kB). No se certificó un build productivo publicable: falta la URL HTTPS real del backend del cliente; no se inventó un endpoint.
- Corridas industriales integrales: 0/20 completas, 13 parciales y 7 no ejecutadas. Las pruebas de servicio existentes no equivalen a corridas completas con interfaz, persistencia, conciliación, QR y genealogía. Auditoría visual autenticada por rol: pendiente. No se registró PASS visual.
- Integración principal, sin staging ni commit: se incorporaron dos migraciones RBAC y sus dos pruebas de contrato; también el ajuste específico del verificador ACL desechable para limitar process_formulas a SELECT(id,name). No se modificó el índice Git. No hubo migraciones nuevas aplicadas durante este checkpoint, escrituras sobre DEV/QA permanente, acceso remoto ni despliegue.

**Siguiente cola:** desbloquear una sesión de navegador verificable para revisión por rol; completar las corridas parciales y restantes en serie sobre QA desechable; resolver con evidencia los tres contratos de rutas pendientes sin alterar rutas industriales; completar la preparación de producción cuando exista el endpoint HTTPS real. La entrega permanece **NO APTA PARA PRODUCCIÓN**.

---

## Consolidación local del candidato — 2026-12-09

Se integraron selectivamente 15 archivos de cambios QR/identidad e interfaz en `develop` desde el worktree congelado; el índice sigue vacío y no se sustituyeron archivos sucios preexistentes. El manifiesto con hashes por archivo, parche, conflictos pendientes, dictamen de migraciones, comandos QA seguros y resultados está en [RELEASE_INTEGRATION_MANIFEST.md](RELEASE_INTEGRATION_MANIFEST.md).

Validación del candidato: frontend 103/103; backend 224/227 con los tres fallos conocidos de rutas Telares/Globo/Laminado; build, `security:check`, `dev:check`, `db:verify:local`, guard de QA desechable y huella sintética PASS. QA desechable: 656 filas maestras/30 tablas, huella `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`; 60 triggers de protección activos. No se ejecutaron migraciones ni escrituras de prueba.

`git diff --check` pasa en el parche integrado. El chequeo global sigue señalando dos espacios finales preexistentes en `backend/src/shared/security/accessRules.js:48,82`, archivo no modificado en esta integración. La certificación industrial sigue incompleta: última matriz registrada 0/20 corridas completas, 7 parciales y 13 no ejecutadas. Dictamen de este checkpoint: candidato local consolidado; NO APTO para liberar producción.

## Reanudación de corridas QA — 9 de diciembre de 2026

Este addendum corresponde al candidato local de develop en HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd. Actualiza únicamente RUN-02 y RUN-10 del registro anterior. Estado actualizado de la matriz: **2/20 PASS, 7/20 PARTIAL, 11/20 NOT EXECUTED**. Los resultados son técnicos y usan únicamente datos TEST_ONLY; no equivalen a aceptación industrial de Interplas. RUN-01 y el flujo integral Almacén → Mezcla → Extrusión → Telares siguen sin ejecutarse. Dictamen: **NO APTO**.

| ID | Escenario | Estado | Evidencia de esta ejecución |
|---|---|---|---|
| RUN-02 | Recepción de varios lotes | PASS técnico QA | Dos recepciones reales desde la UI de QA con ADMIN_ALM; respuestas de POST /api/reception HTTP 200; se persistieron dos lotes sintéticos de 2 kg y 3 kg, dos eventos RECEPTION vinculados a sus lotes y QR activos. En TEST-ONLY-RUN02-001, el agregado aumentó de 5 kg a 10 kg. No se generaron filas de inventory_movements; esto coincide con receiveLote y la prueba contractual existente, que exige que la recepción no añada movimientos extra. |
| RUN-10 | Material insuficiente | PASS técnico QA, escenario negativo | UI real autenticada como SUPERVISOR_EXTRUSION abrió /warehouse/orders; la búsqueda no ofreció TEST-ONLY-RUN10-002 sin stock. La UI no envió la orden. Para comprobar la defensa del backend, una petición HTTP autenticada obtenida tras el login real envió la primera línea con stock y la segunda sin lotes; el endpoint devolvió HTTP 400 por existencia insuficiente. El snapshot previo/posterior fue idéntico para órdenes, líneas, QR, eventos, movimientos, notificaciones, lotes y saldos de los materiales; no quedó orden con el identificador de ejecución. |

### Guarda y estado posterior

- verifyDisposableTestTarget aprobó antes y después. Identidad efectiva: sistema_enterprise_test_disposable, 127.0.0.1:5432, runtime traceflow_test_disposable_app, propietario traceflow_test_disposable_migrator.
- Protecciones: 60 triggers habilitados sobre 30 tablas. Master Data sintética: 656 filas/30 tablas, SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514, sin variación. No hubo escrituras en DEV ni QA permanente.
- Servicios locales usados: frontend http://127.0.0.1:5175 y backend http://127.0.0.1:4001. Ambos respondieron; el endpoint de destino QA confirmó la guarda. La UI se probó con Edge/Chromium. Esto no constituye auditoría visual exhaustiva ni certificación de responsive.

### Ejecución de pruebas y limitaciones

- Se ejecutó npm run test:integration con solo RUN_WAREHOUSE_RUN02_RUN10_LOCAL=1: 1 PASS, 1 FAIL, 6 SKIP. El test combinado falló antes de su primera escritura porque su precondición exige cero lotes en ambos materiales y encontró cinco filas de lote para el material RUN-02 ya presente en QA. No se alteró la prueba ni se limpiaron datos. La prueba concurrente de recepción del mismo runner aprobó.
- El escenario HTTP RUN-10 se ejecutó aparte contra el endpoint real y sí verificó el rollback con stock y fixtures vigentes. No se repitieron unitarias, build o escaneo de seguridad porque no se modificó código en este checkpoint; las cifras previas de 224/227 backend, 103/103 frontend y cero hallazgos no son resultados nuevos.
- No se ejecutaron migraciones ni se modificaron código, Master Data, roles, permisos, infraestructura o configuración local. No hubo commit, push ni despliegue.

Persisten **7 escenarios parciales y 11 sin ejecutar**, los tres fallos unitarios conocidos de rutas Telares/Globo/Laminado y el bloqueo de RUN-01 por ausencia de un PTI de salida activo vinculado a las fórmulas activas. No se inventó ni modificó unit_weight_kg o Master Data. La matriz no certifica Mezcla, Extrusión, Telares, genealogía integral ni la experiencia completa por rol.

## Corrección del checkpoint RUN-02/RUN-10 — 10 de diciembre de 2026

La suite focalizada fue corregida y reejecutada sobre el candidato develop (58bc65eb4c6a9c446472b25befc28607ae19a0cd). Este resultado sustituye el registro anterior de 1 PASS/1 FAIL/6 SKIP:

- La causa era una precondición del test que exigía cero lotes para ambos materiales, aunque RUN-02 ya había dejado existencias sintéticas legítimas en el primer material. El fixture ahora requiere que el material de la segunda línea carezca de lotes activos disponibles y saldo agregado; acepta las existencias TEST_ONLY actuales en la primera línea.
- El servicio asignó una presentación FIFO completa de 5 kg para una solicitud de 1 kg. La aserción ahora respeta la regla de no fraccionar presentaciones y exige cubrir la cantidad solicitada usando lotes activos disponibles. No se cambió la lógica industrial ni se eliminaron comprobaciones de insuficiencia o rollback.
- npm run test:integration, con RUN_WAREHOUSE_RUN02_RUN10_LOCAL=1 y las otras seis suites mutantes desactivadas explícitamente: 2 PASS, 0 FAIL, 6 SKIP. Pasaron la caracterización transaccional RUN-02/RUN-10 y la recepción concurrente del saldo agregado. Las seis suites omitidas no cuentan como aprobadas.
- Después de ejecutar: verifyDisposableTestTarget PASS; 60/60 triggers de protección habilitados en 30 tablas; fingerprint Master Data sintética 656 filas/30 tablas, SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514, sin variación. La prueba transaccional verificó rollback de lotes, órdenes, líneas y QR; la prueba concurrente restauró el saldo inicial.
- El test quedó en backend/test/warehouse-run02-run10.local.integration.test.js, SHA-256 8D40FFC3C2D6E0754E0C688923A36475E486D60DAE910FB5A483C885BB962D1D. Sigue siendo un archivo no rastreado. Respaldo previo a la corrección de aserción: %LOCALAPPDATA%\TraceFlow\integration-backups\run02-run10-fixture-20261210\warehouse-run02-run10.local.integration.test.js.before-package-assertion, SHA-256 3206EF0304C174034EA2F8DBB0EA6D5F46423E4AFAF687341F647117834889AC.
- La matriz industrial no cambia: 2 PASS, 7 PARTIAL, 11 NOT EXECUTED. No se ejecutó el flujo integral Almacén → Mezcla → Extrusión → Telares; dictamen general NO APTO.

No se modificaron datos maestros, ACL, migraciones o lógica de producción; no hubo escrituras en DEV ni QA permanente, staging, commits o acceso remoto.
### RUN-03 FIFO completada en develop — 2026-12-10

- La operación ODC `ORD-202612-005` ocurrió cuando el frontend `5174` aún servía el worktree de respaldo; quedó en QA desechable y se excluye como evidencia del candidato. No se borró ni revirtió su dato operativo.
- Se reinició únicamente el Vite QA `5174` desde `C:/Users/maicr/OneDrive/Desktop/Demo/frontend` con `VITE_ENV=test`; el backend `4001` confirmó `verifyDisposableTestTarget` y `sistema_enterprise_test_disposable`. La corrida siguiente usó develop de extremo a extremo.
- Autenticación real por formulario con dos sesiones: Supervisor de Extrusión creó la ODC; Administrador de Almacén la preparó y surtió. API observada desde la UI: login 200, creación ODC 201, transición PREPARANDO 200 y dos escaneos `/scan-item` 200.
- Orden `ORD-202612-006`, identificador `TEST_ONLY_RUN03_DEVELOP_4d97ea4e-80ea-4a5f-834e-b2484599c6c1`, área EXTRUSION. La UI presentó dos líneas FIFO en orden: lote más antiguo 2 kg y después 3 kg; ambas con presentación de 1 kg. La reserva no redujo las existencias.
- Conciliación pre/post: agregado 5→0 kg; lotes 2→0 y 3→0 kg; ODC PENDIENTE→PREPARANDO→SURTIDA; líneas surtidas 2 y 3 kg; dos movimientos CONSUMPTION −2 y −3 kg con tratamiento DIRECT_EXPENSE; dos eventos GASTO_OPERATIVO enlazados cada uno al QR padre/lote correspondiente, cantidad y área EXTRUSION. El material es un consumible sintético, por lo que no generó WIP ni QR hijo, conforme a la rama actual del servicio.
- Antes/después: `verifyDisposableTestTarget` PASS; 60/60 triggers habilitados; Master Data sintética 30 tablas/656 filas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514` sin cambio. Sin modificaciones de código, ACL o triggers, ni escrituras en DEV o QA permanente.
- Estado vigente: **RUN-02, RUN-03 y RUN-10 PASS; 3/20 completas; 6 PARTIAL (RUN-06, RUN-09, RUN-15, RUN-16, RUN-17, RUN-20); 11 NOT EXECUTED**. RUN-01 integral Almacén→Mezcla→Extrusión→Telares continúa sin ejecutar; dictamen general **NO APTO**.
### RUN-17 — validación negativa de material incompatible en Mezcla (2026-12-09)

- Sobre develop (`58bc65eb4c6a9c446472b25befc28607ae19a0cd`), Edge autenticó mediante el formulario real a `ADMIN_EXTRUSION` (login HTTP 200) y abrió `/production/mixing` en `http://127.0.0.1:5174`; backend QA en `127.0.0.1:4001`.
- En la receta activa `F-EXT-AMARILLO-ANTI`, se escaneó en el primer renglón una identidad hija WIP válida del material `MP-MAS-012`, que no pertenece a esa receta. El endpoint de consulta respondió 200; la UI rechazó el material por no formar parte de la receta y mantuvo `Insumos escaneados (0)`. No se envió la operación de mezcla.
- Conciliación antes/después: `process_preparations=1`, `process_preparation_inputs=5`, `traceability_events=50`, `inventory_movements=13`; sin diferencias. WIP de QA: `MP-CAR-006` 2.000 kg y `MP-MAS-012` 4.000 kg, un QR hijo activo por material.
- Antes/después: `verifyDisposableTestTarget` PASS; instancia `sistema_enterprise_test_disposable`, runtime `traceflow_test_disposable_app`, owner `traceflow_test_disposable_migrator`; 60/60 triggers en 30 tablas; Master Data sintética 30 tablas/656 filas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`, sin variación.
- **Resultado acotado:** el subcaso de incompatibilidad de material en Mezcla pasó en UI y dejó persistencia intacta. `RUN-17` continúa PARTIAL: queda pendiente el rechazo de PTI/material incompatible específico de Telares. El QR de Carbonato escaneado en un primer intento no se usa como evidencia de incompatibilidad: el mismo material sí pertenece a la receta de ese intento.
- Sin cambios de código, catálogo, ACL, triggers, DEV o QA permanente. El dictamen general permanece **NO APTO**.
## Corrección funcional de fórmula vacía en Mezcla — 2026-12-09

- Reproducción en Edge, formulario real, cuenta sintética `ADMIN_EXTRUSION`: la fórmula activa TEST_ONLY `F-EXT-CUSTOM-TEST_ONLY-EXT_RED` no tenía ingredientes. Antes del cambio mostraba “Listo para preparar” y ofrecía solicitar faltantes a Almacén. El botón de registro estaba deshabilitado por otra precondición; no se envió ninguna mutación.
- El servicio `mixFormula` verifica que la cantidad consumida complete el lote de 500 kg. Un lote sin ingredientes no puede satisfacerlo; se conservó esa validación del backend y no se intentó el POST.
- Corrección focalizada en `frontend/src/modules/production/presentation/components/MixingTerminalForm.tsx`: la disponibilidad ahora requiere al menos un ingrediente; la interfaz identifica “Fórmula incompleta”, indica solicitar la revisión de la receta a Administración de Extrusión, no ofrece una ODC de insumos indefinidos y bloquea explícitamente el registro. No cambian fórmulas, cantidades, equivalencias ni reglas de preparación.
- Verificación posterior en la UI: estado incompleto visible, registro deshabilitado, acción de solicitar faltantes ausente. Las únicas solicitudes mutantes observadas fueron el POST legítimo de login; no se creó mezcla ni ODC. Gate QA PASS; `process_preparations=1`, `process_preparation_inputs=5`, `traceability_events=50`, `inventory_movements=13` sin variación. Master Data QA: 656 filas/30 tablas, hash `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`; 60 triggers activos en 30 tablas.
- Regresión frontend: 103/103 PASS (29 archivos). Build con perfil local explícito `VITE_ENV=test`, `--mode qa`: PASS, 1,870 módulos; JS 3,736.89 kB (979.35 kB gzip), advertencia de chunk >500 kB. El build sin perfil explícito fue rechazado por la guarda de Vite, como corresponde; no se usó un endpoint remoto.
- Hash del componente después: `6CC505674C7778B2152E39DD00192B7F212362BE315ECA08D8F1D788AAD645F6`. Respaldo previo verificado fuera del repositorio: `%LOCALAPPDATA%\TraceFlow\integration-backups\mix-empty-formula-ui-20261209\MixingTerminalForm.tsx.before`.
- RUN-17 conserva el resultado acotado de incompatibilidad de material en Mezcla; sigue PARTIAL hasta validar el caso de PTI incompatible de Telares. La corrección de UI no completa RUN-01 ni los escenarios de mezcla positiva por falta de insumos sintéticos disponibles suficientes. Dictamen general: **NO APTO**.
### RUN-01: caracterización adicional de peso y sesión — 10 de diciembre de 2026

- La comprobación local de solo lectura volvió a aprobar `verifyDisposableTestTarget`: `sistema_enterprise_test_disposable`, host loopback `127.0.0.1:5432`, runtime `traceflow_test_disposable_app`, propietario `traceflow_test_disposable_migrator`, marcador `traceflow-qa-disposable-v1`. Se observaron 60/60 triggers activos sobre 30 tablas maestras y 656 filas sintéticas/30 tablas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`.
- Servicios locales: backend `http://127.0.0.1:4001` (`APP_ENV=test`, health HTTP 200; gate HTTP 200) y frontend `http://127.0.0.1:5174/login` (HTTP 200). Los listeners existentes fueron identificados como procesos Node con PID 26464 y 18128; no se reiniciaron porque ya ocupaban los puertos. El sandbox aislado no pudo consultar loopback. No se verificó de forma independiente el directorio de trabajo de esos procesos, por lo que no se atribuye aquí su código a una ruta concreta.
- Se autenticó en Edge mediante el formulario real con un usuario sintético de Extrusión y se observó `Ingreso de PTI a Racks`; la UI ofrece ingreso por piezas/carretel físico y peso medido, además del modo de rack completo. La inspección fue de lectura; no se guardó una captura que pudiera contener datos operativos.
- PTI activo `PTI-CINTA-003` mantiene `unit_weight_kg=NULL`. El modelo permite ese nulo. La regla existente de ingreso de Extrusión admite peso de báscula con conteo físico positivo y conserva el peso estándar desconocido; no convierte el desconocimiento en cero ni estima piezas sin peso promedio confirmado. `ptiIngressMeasurements.test.js`: 6/6 PASS.
- La sesión de Extrusión id 86 sigue marcada abierta, pero excede el máximo configurado de 12 horas; comparte la preparación QA id 42 de 500 kg y las colas 483/484 (250 kg cada una). No hay producción, racks ni relevo registrados para esa sesión. No se ejecutó una operación industrial ni se cerró/renovó el turno.
- Dependencia downstream comprobada en `POST /api/telares/looms/:id/load-creel`: hoy el contrato recibe carretes y calcula kg como `spools × unit_weight_kg`; `loom_pti_wip_items.unit_weight_kg` es NOT NULL. La ruta no admite el peso total de báscula como sustituto. Por ello, un ingreso pesado sin estándar puede registrarse en Extrusión con conteo físico, pero el pase actual a Telares no puede conciliar peso sin un promedio confirmado. No se cambió modelo, regla ni fixture para sortearlo.
- Después de la observación UI, el gate y la huella anterior permanecieron iguales; preparación 42 y colas 483/484 sin cambios; no se agregaron movimientos, eventos de producción, racks ni relevos. No hubo escritura industrial.

**RUN-01 permanece NOT EXECUTED / BLOCKED antes de su primera producción en rack.** Hay dos precondiciones concretas pendientes: disponer de una sesión válida de Extrusión conforme al mecanismo oficial de turno/relevo y confirmar cómo Telares debe registrar el peso real cuando el peso unitario promedio del PTI no está definido. La corrida no cuenta como parcial aprobada. La matriz general permanece **3/20 PASS, 6/20 PARTIAL, 11/20 NOT EXECUTED**; dictamen **NO APTO**.

Una llamada al helper de consulta de estado de turno no se ejecutó porque una revisión de seguridad detectó que puede crear automáticamente una sesión. No se intentó eludir esa restricción mediante otra ruta o mecanismo.
## Ejecución focalizada RUN-01 y ODC — 10 de diciembre de 2026

### Recepción y ledger de inventario

- La caracterización del contrato versionado confirma que una recepción válida persiste lote, inventario y QR dentro de una transacción y también debe crear un movimiento IN. Se corrigió backend/src/modules/reception/useCases/receiveMaterial.useCase.js para registrar ese movimiento dentro de la transacción existente; backend/test/warehouse-run02-run10.local.integration.test.js ahora verifica el folio y el movimiento correspondiente.
- Prueba focalizada sobre develop: RUN_WAREHOUSE_RUN02_RUN10_LOCAL=1 npm run test:integration — 2 PASS, 0 FAIL, 6 SKIP. Las seis suites ajenas se deshabilitaron explícitamente. La caracterización pura de ptiIngressMeasurements aprobó 6/6.
- Recepción real por UI como cuenta sintética de Almacén: folio RUN01-LEDGER-20261210-77E982DD, material TEST-ONLY-RUN02-001, 1 kg, POST /api/reception HTTP 200. El lote/QR quedó activo y hubo un movimiento IN de +1 kg con referencia al folio; el agregado pasó de 0 a 1 kg. La recepción de ese folio ocurrió después de la corrección.
- Una recepción anterior de prueba se ejecutó antes del arreglo y permanece como evidencia histórica sin movimiento de entrada. No se backfilleó ni alteró ese registro.

### ODC sintética por la interfaz

- ADMIN_EXTRUSION creó ORD-202612-007 por 1 kg del material TEST_ONLY disponible. POST de creación HTTP 201. ADMIN_ALMACEN pasó la orden a PREPARANDO por UI (PUT HTTP 200) y surtió el QR padre asignado por FIFO desde el escáner con entrada manual autorizada (POST /scan-item HTTP 200).
- Persistencia verificada: orden SURTIDA; línea 1.00/1.00 kg; movimiento CONSUMPTION de -1.000 kg con DIRECT_EXPENSE; inventario y lote terminaron en 0.000 kg. El ledger del mismo folio contiene IN +1.000 kg y el surtido CONSUMPTION -1.000 kg. El artículo de prueba es material de consumo (family_id=1), por lo que no corresponde QR hijo WIP.
- Esta transacción complementa la evidencia del flujo ODC/FIFO; no se suma como corrida industrial integral ni cambia los totales de la matriz.

### Diagnóstico del peso unitario PTI

- La guarda de Registrar en Rack no tiene una condición directa de unit_weight_kg: depende de PTI, ruta, asignación y cantidad positiva. Sin peso estándar se deshabilita el modo automático Completar rack. El modo manual admite conteo físico entero y pesaje neto real; el servicio los exige y conserva como conteo físico más kg medidos, sin derivar uno del otro.
- El esquema actual no puede expresar conteo desconocido: pti_racks.current_quantity es NOT NULL y extrusion_production_entries.pieces es NOT NULL CHECK (pieces > 0). Guardar el valor nulo se transformaría en cero en el hook del modelo; cero no es una representación válida de desconocido.
- Telares requiere una cantidad positiva de carretes para loadLoomCreel; además exige rack.unit_weight_kg o pti_products.unit_weight_kg y calcula el WIP multiplicando cantidad por ese peso. La fila WIP conserva unit_weight_kg como NOT NULL. El endpoint de transferencia actual no recibe un peso neto medido para el lote transferido. El conteo físico puede capturarse en Extrusión y la cantidad transferida se solicita en Telares, pero esos controles no sustituyen el peso promedio requerido para conciliar kg.
- No se cambió el PTI, Master Data, esquema, contrato ni regla industrial; no se inventaron piezas ni pesos. RUN-01 continúa bloqueada para el PTI sin peso confirmado. La decisión de Interplas sobre exigir el promedio confirmado o permitir captura de conteo físico y kg pesado en cada transferencia quedó consultada; hasta su respuesta no se amplía el contrato de Telares.

### Guarda y dictamen

- Antes y después de las escrituras ODC: verifyDisposableTestTarget PASS, DB sistema_enterprise_test_disposable, runtime traceflow_test_disposable_app, owner traceflow_test_disposable_migrator, host 127.0.0.1:5432. Las 60/60 protecciones tf_qa_protect_master_data siguieron habilitadas sobre 30 tablas. Tres triggers funcionales adicionales estaban habilitados (dos de RBAC y uno de saldo FIFO); el catálogo total mostró 63 triggers no internos en esas tablas. Huella sintética: 656 filas/30 tablas, SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514, sin variación.
- Estado de matriz sin reclasificación: 3 PASS, 6 PARTIAL, 11 NOT EXECUTED; RUN-01 integral no se completó. Dictamen global: NO APTO.

## Continuación ODC y verificación de Extrusión — 10 de diciembre de 2026

### ODC real surtida en QA desechable

- Se verificó `verifyDisposableTestTarget` antes y después: `sistema_enterprise_test_disposable`, runtime `traceflow_test_disposable_app`, propietario `traceflow_test_disposable_migrator`, loopback `127.0.0.1:5432`. La autenticación se hizo mediante formularios reales de la interfaz; `SUPERVISOR_EXTRUSION` creó la orden y `ADMIN_ALMACEN` la pasó a preparación y escaneó los QR asignados.
- Orden `ORD-202612-008`: 5 líneas, 500 kg solicitados. La orden terminó `SURTIDA`; las 5 líneas quedaron completas y asociadas a QR. Los materiales y cantidades fueron MP-MAS-011 11 kg, MP-POL-008 100 kg, MP-POL-007 334.8 kg, MP-CON-009 4.2 kg y MP-POL-003 50 kg.
- Persistencia: 5 movimientos `CONSUMPTION` con total -500 kg; 5 filas WIP en el área de Extrusión con total 500 kg; 5 enlaces de genealogía con cantidades agregadas de uso y generación de 500 kg. No se reportan valores QR.
- Conciliación posterior: en los cinco materiales, `inventories.amount` coincidió con la suma de lotes activos. Para MP-POL-007 se registró un evento de conciliación desde lotes; el agregado quedó en 515.2 kg y el lote asignado a la orden en 165.2 kg. Esta ejecución no modifica el seeder ni los catálogos maestros.
- Integridad posterior: 60 triggers protectores habilitados en 30 tablas; huella QA sintética 656 filas/30 tablas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`. Sin cambio observado.
- Esta evidencia prueba el surtido y la transferencia ODC de 500 kg a WIP; no prueba preparación de mezcla, producción de Extrusión, ingreso a racks ni consumo/producción de Telares. Por lo tanto, no cuenta como RUN-01 completada ni cambia los totales de la matriz.

### Precondición vigente de turno

- La sesión 86 permanece `ABIERTO`, turno `TURNO_2` de 2026-12-08, abierta el 2026-12-09 a las 08:16 UTC. Conserva dos colas ligadas a la preparación 42: una `ACTIVA` y otra `EN_ESPERA`, ambas con balance inicial de 250 kg. No se cerró ni modificó la sesión durante esta verificación.
- La única cuenta `SUPERVISOR_EXTRUSION` con credenciales en el archivo local autorizado es también la responsable actual. Hay otros dos usuarios sintéticos activos de ese rol en la base, pero sus credenciales no están disponibles en el archivo autorizado. El servicio requiere un supervisor entrante distinto para el relevo de acuerdo con la secuencia de turnos; no se simuló ni se ejecutó el relevo.
- Para continuar una producción que dependa de relevo hace falta disponer de credenciales autorizadas de otro supervisor sintético existente, o que el propietario autorice un procedimiento seguro de restablecimiento exclusivo para una de esas cuentas sintéticas. No se modificaron cuentas ni contraseñas.

**Dictamen actualizado:** RUN-01 continúa incompleta; la matriz permanece **3/20 PASS, 6/20 PARTIAL, 11/20 NOT EXECUTED**. El estado global sigue **NO APTO**. La falta de credencial para un relevo válido y la decisión industrial pendiente de PTI sin peso unitario confirmado siguen bloqueando la cadena Almacén → Mezcla → Extrusión → Telares.

## Continuidad industrial — RUN-18 y bloqueos vigentes — 10 de diciembre de 2026

### RUN-18: operaciones concurrentes de recepción

- Candidato: checkout develop, HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd. Backend QA en 127.0.0.1:4001, perfil test desechable; frontend QA en 127.0.0.1:5174. La guarda confirmó sistema_enterprise_test_disposable, runtime traceflow_test_disposable_app, propietario traceflow_test_disposable_migrator, loopback y puerto 5432.
- Dos contextos independientes de Edge autenticaron por el formulario normal: ADMIN_ALMACEN y ADMIN_GENERAL, login HTTP 200 en ambos. Cada uno abrió Recepción, escaneó un QR TEST_ONLY asignado a Almacén, seleccionó TEST-ONLY-RUN02-001, capturó 1 kg y envió un folio de ejecución distinto. Ambos POST /api/reception respondieron 200 y mostraron éxito en la interfaz.
- Un primer intento del harness pasó al lookup el identificador interno de base sin el envoltorio QR; el backend lo rechazó con HTTP 500 y no hubo mutación. La repetición usó el cifrador QR existente, obtuvo lookup HTTP 200 y completó la recepción. No se cambió la lógica ni el contrato de QR.
- Persistencia: 2 lotes, 2 QR distintos y activos, 2 eventos RECEPTION, 2 movimientos IN con total +2 kg y dos folios. El inventario agregado quedó en 2.000 kg y la suma de lotes activos en 2.000 kg. Sin duplicados ni diferencias observadas.
- Folios sintéticos: RUN18-20261210155550-A y RUN18-20261210155550-B. No se almacenaron capturas que expongan QR, tokens o credenciales.

### Integridad y continuidad de Extrusión

- Antes y después: verifyDisposableTestTarget PASS. Permanecieron habilitados 60/60 triggers protectores sobre 30 tablas maestras. La huella de Master Data sintética no cambió: 656 filas/30 tablas, SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514.
- La sesión 86 sigue ABIERTO, turno TURNO_2 del 2026-12-08, supervisor actual 40. La cola 483 sigue ACTIVA y la 484 EN_ESPERA, ambas ligadas a la preparación 42 con balance inicial de 250 kg. No se alteraron sesión, colas, preparación ni genealogía de ORD-202612-008.
- El archivo local autorizado contiene credenciales para un supervisor sintético de Extrusión: el responsable actual de la sesión 86. No hay credencial de un supervisor alterno. El mecanismo de restablecimiento de aplicación ya probado devolvió HTTP 500 por falta de permiso runtime sobre password_hash; no se cambió contraseña, usuario, rol, área ni permisos y no se eludió la ACL.
- PTI-CINTA-003 conserva unit_weight_kg=NULL. La UI/servicio de Extrusión admite peso medido y conteo físico real para ingreso manual a rack; no estima piezas sin peso promedio. Telares aún calcula kg como cantidad de carretes por peso unitario y su WIP exige el estándar. El PTI sintético con peso conocido no está vinculado a una fórmula activa/extrusora compatible. No se inventó peso ni se modificó Master Data.

### Matriz actualizada

- PASS: 4/20 — RUN-02, RUN-03, RUN-10 y RUN-18.
- PARTIAL: 6/20 — RUN-06, RUN-09, RUN-15, RUN-16, RUN-17 y RUN-20.
- NOT EXECUTED: 10/20 — RUN-01, RUN-04, RUN-05, RUN-07, RUN-08, RUN-11, RUN-12, RUN-13, RUN-14 y RUN-19.
- RUN-18 acredita concurrencia de recepción por UI/API con conciliación; no acredita el flujo industrial integral. RUN-01 sigue sin producción en rack ni relevo. Se conserva el resultado de las tres corridas aprobadas y no se revalidaron porque este cambio fue aislado a la recepción sintética.
- No se modificó código ni manifiesto, migraciones, permisos, triggers, Master Data, DEV o QA permanente. No hubo commit, push ni despliegue.

**Dictamen:** **NO APTO**. Persisten el relevo de Extrusión sin supervisor alterno autenticable, la decisión industrial del peso unitario para la transferencia a Telares y 10 escenarios aún no ejecutados, además de 6 parciales.
## Continuidad de RUN-19 y supervisor sintético — 10 de diciembre de 2026

- **Cuenta alterna:** se restableció exclusivamente la contraseña de `qa_supervisor_extrusion_handoff` (id 7), comprobada como sintética por su identidad QA y correo `.invalid`, activa, `SUPERVISOR_EXTRUSION` del área `EXTRUSION`, con los mismos 22 permisos previos. El endpoint de administración de usuarios no pudo actualizar `password_hash`: el runtime no tiene `UPDATE` sobre `users`; no se cambió ningún ACL. Tras la autorización expresa del propietario, el restablecimiento puntual se ejecutó con el rol migrador existente y el mismo bcrypt de la aplicación (12 rondas), con la semántica de restablecimiento normal. Solo cambiaron los campos de contraseña y metadatos de cambio; rol, área, permisos y estado quedaron idénticos.
- La contraseña temporal está en `%LOCALAPPDATA%\TraceFlow\qa-access-credentials\qa-supervisor-extrusion-handoff.txt`, archivo local con ACL explícita limitada al usuario Windows actual. El login al backend QA usando el contrato real (`identifier`) respondió HTTP 200 y el logout 200; el token se descartó. Esto **no** reemplaza la comprobación visual: queda pendiente que el propietario inicie sesión en Edge con esa cuenta y confirme la pantalla autenticada. El archivo de credenciales no se copió al repositorio.
- **Sesión 86 preservada:** continúa `ABIERTO`, TURNO_2, supervisor 40, sin cierre ni cambio de responsable. La preparación 42 conserva 500 kg; cola 483 `ACTIVA` y cola 484 `EN_ESPERA`, 250 kg cada una. No hubo consumo, producción, relevo ni mutación de la genealogía de `ORD-202612-008`.
- **Peso PTI:** lectura QA después del reset confirmó 26 PTI activos; tres fixtures TEST_ONLY tienen peso unitario 5.000 kg. El PTI de Extrusión compatible es `TEST_ONLY_PTI_EXT_RED` (extrusora 4, fórmula 23), pero esa fórmula activa tiene cero ingredientes. Los otros dos no están vinculados a fórmula ni extrusora. No existe una corrida alternativa completa con datos válidos sin alterar Master Data o inventar una receta; se conserva el bloqueo downstream de peso/cantidad física para Telares. RUN-01 no se inició ni se alteró.
- **RUN-19:** la falla de red anterior ocurrió antes de que el backend recibiera la solicitud; no creó recepción, lote, movimiento, evento QR ni cambio de saldo. Se corrigió el flujo de presentación: un fallo de envío vuelve a un estado reintentable y muestra un aviso accesible para verificar inventario antes de reintentar. El test focalizado del workflow aprobó 1/1, la suite frontend 104/104 y el build QA aprobó (1,870 módulos; advertencia existente por chunk JS de 3.74 MB). El escenario de fallo y recuperación sigue **PARTIAL** hasta comprobar manualmente la recuperación en Edge y conciliar la persistencia en QA; no se afirma RUN-19 completa.
- **Comprobaciones posteriores:** `verifyDisposableTestTarget` PASS; base `sistema_enterprise_test_disposable`, runtime `traceflow_test_disposable_app`, migrador existente como propietario, loopback `127.0.0.1:5432`; triggers QA Master Data 60/60 habilitados. Fingerprint sintético: 30 tablas, 656 filas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`, sin cambio.
- **Matriz vigente:** PASS 4/20 (RUN-02, RUN-03, RUN-10, RUN-18); PARTIAL 7/20 (RUN-06, RUN-09, RUN-15, RUN-16, RUN-17, RUN-19, RUN-20); NOT EXECUTED 9/20 (RUN-01, RUN-04, RUN-05, RUN-07, RUN-08, RUN-11, RUN-12, RUN-13, RUN-14). RUN-18 acredita únicamente concurrencia de recepción; no es el flujo Almacén→Mezcla→Extrusión→Telares. La evidencia visual de la cuenta alterna y el relevo de sesión 86 continúan pendientes. Dictamen: **NO APTO**.
- No se modificaron catálogos, ACL, roles, permisos, triggers, DEV, QA permanente, UAT ni Producción. No hubo commit, push o despliegue.
## Continuidad autorizada de relevo y RUN-19 — 10 de diciembre de 2026

- `develop` sigue en HEAD `58bc65eb4c6a9c446472b25befc28607ae19a0cd`. Frontend `127.0.0.1:5174/login` respondió 200; la API backend `127.0.0.1:4001/api/health/test-target` respondió 200 con `verified=true`. `frontend/.env.qa` dirige la API a `127.0.0.1:4001`. `verifyDisposableTestTarget` PASS: `sistema_enterprise_test_disposable`, runtime `traceflow_test_disposable_app`, loopback 5432. No se abrió sesión de navegador ni se escribieron operaciones industriales.
- Playwright está declarado e instalado en el root (`@playwright/test` 1.64.1). En `develop` la única suite E2E es `e2e/responsive/public-shell.spec.cjs`; la suite autenticada `e2e/qa-authentication/qa-accounts.spec.cjs` solo existe en el worktree archivado, que permanece sin cambios. No se copió ni ejecutó desde ese worktree.
- La autenticación de cuentas mediante el archivo local requiere que el runner lea la credencial protegida. La operación previa de navegador recibió una denegación explícita al intentar acceder al archivo local y una instrucción de no repetir el acceso indirectamente mediante otra superficie o proceso. Por ello no se ejecutó esa lectura desde Playwright ni se creó una ruta alternativa. El login API 200/logout 200 de la cuenta alterna ya está documentado; no equivale a autenticación visual ni a relevo.
- Estado QA en lectura: sesión 86 sigue `ABIERTO`, supervisor 40; preparación 42 conserva 500 kg; colas 483/484 continúan `ACTIVA`/`EN_ESPERA` con 250 kg cada una. No hubo relevo, consumo duplicado ni reinicio de sesión. Triggers 60/60 y Master Data sintética: 30 tablas, 656 filas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`.
- Los tres PTI ponderados disponibles continúan siendo TEST_ONLY; el PTI de Extrusión está ligado a una fórmula sin ingredientes. Sin una fuente de credenciales utilizable por la superficie autorizada, no se pudo operar la UI para relevo o RUN-19; RUN-19 sigue PARTIAL hasta comprobar interrupción, reintento y conciliación en Edge.
- La matriz no cambia: 4 PASS, 7 PARTIAL, 9 NOT EXECUTED. Dictamen **NO APTO**. No se modificó código, QA, permisos, catálogos, triggers ni el índice Git.
## Continuidad funcional: runner E2E preparado y dependencias — 10 de diciembre de 2026

Este addendum corrige la nota anterior que describía la suite como exclusiva del worktree: los dos archivos ahora están en el árbol de trabajo de develop, sin staging ni commit.

- Checkout candidato: `develop`, HEAD `58bc65eb4c6a9c446472b25befc28607ae19a0cd`. La suite autenticada está incorporada selectivamente en `e2e/qa-authentication/`; el worktree archivado no se modificó en esta continuación.
- Archivos: `qa-accounts.spec.cjs` SHA-256 `6c2a6145ee3d07f890cf35f6930ad568e25089ad91c1ee720526de515b5c6d66`; `playwright.config.cjs` SHA-256 `f424e4fd8cda4375caee8b607e98fc4c426dc2d4daa251abf805a0c878488d56`. `@playwright/test` 1.64.1 ya está declarado/instalado; no se añadieron dependencias.
- Compatibilidad revisada estáticamente: Edge (`msedge`), UI real en loopback `127.0.0.1:5174`, API `127.0.0.1:4001`, login `/login`, etiquetas y botón reales del formulario. El runner rechaza host/puerto distintos; verifica el health-check de QA antes de los perfiles. Ejecuta un contexto fresco para cada una de 12 cuentas y el supervisor alterno, comprobando identidad, rol/área, restricciones de navegación, lectura autorizada/denegada de Usuarios, recarga, cierre y viewports 320×720, 390×844, 768×1024 y 1440×900. No exporta ni persiste storageState, cookies o token ni guarda screenshot, video o trace; durante cada sesión el token real de la aplicación vive únicamente en el BrowserContext aislado y la suite comprueba que logout lo elimine. No envía mutaciones industriales.
- El agente no abrió ni leyó archivos de credenciales protegidos y no ejecutó la suite autenticada. `node --check` de ambos archivos pasó. La comprobación global `git diff --check` encontró únicamente los dos espacios finales ya registrados en `backend/src/shared/security/accessRules.js:48,82`; no se modificó ese archivo. No se afirma 13/13 autenticaciones ni auditoría visual completada.
- Mecanismo local permitido: el propietario ejecuta Playwright desde el checkout develop; el proceso lee las dos credenciales locales por defecto desde `%LOCALAPPDATA%\TraceFlow\qa-access-credentials\` en memoria. Procedimiento mínimo en PowerShell: `Set-Location 'C:\Users\maicr\OneDrive\Desktop\Demo'` y después `npx --no-install playwright test --config=e2e/qa-authentication/playwright.config.cjs`. No copiar valores al chat. Si las rutas locales difieren, el runner admite `TRACEFLOW_QA_CREDENTIALS_FILE` y `TRACEFLOW_QA_HANDOFF_CREDENTIALS_FILE`; las URL configurables siguen limitadas a loopback/puertos QA 5174 y 4001.

### Telares: peso estándar y transferencia física

- El ingreso de Extrusión conserva el peso neto pesado y la cantidad física; `standard_unit_weight_kg` puede permanecer nulo. El modelo de rack permite `unit_weight_kg=NULL`, mientras que `net_weight_kg` del rack es virtual y se calcula de cantidad × peso estándar; no almacena peso neto medido como campo independiente.
- `POST /api/telares/looms/:id/load-creel` recibe cantidad de carretes y valida el estándar en rack o PTI. Calcula kg = carretes × kg/carrete y crea `loom_pti_wip_items` con `unit_weight_kg NOT NULL`. El endpoint no acepta el peso neto medido de la transferencia. Por tanto, el peso real guardado en una entrada de Extrusión no basta para conciliar la transferencia actual: no hay asignación del peso medido al subconjunto de carretes consumidos.
- No se cambió modelo, validación, Master Data ni regla industrial. Para PTI-CINTA-003 falta que Interplas confirme el peso promedio estándar autorizado en kg/carrete, o defina formalmente que cada transferencia a Telares capturará cantidad física y peso neto medido; esta segunda opción requiere un cambio explícito de contrato/esquema y conciliación.

### Corridas y estado de esta continuación

- Se conserva el último estado reportado: **4 PASS** (RUN-02, RUN-03, RUN-10, RUN-18), **7 PARTIAL** (RUN-06, RUN-09, RUN-15, RUN-16, RUN-17, RUN-19, RUN-20) y **9 NOT EXECUTED** (RUN-01, RUN-04, RUN-05, RUN-07, RUN-08, RUN-11, RUN-12, RUN-13, RUN-14). No se ejecutaron nuevas corridas industriales en esta continuación.
- RUN-16 es la corrida que depende directamente del relevo entre supervisores. RUN-19 es recuperación de recepción y no depende de ese relevo; permanece parcial porque falta ejecutar el fallo/reintento desde UI y conciliar persistencia. RUN-06/09/15/17/20 tampoco representan por sí mismos un relevo, pero sus verificaciones parciales no acreditan corridas completas; aún requieren su rol y precondiciones autorizadas.
- No hubo lectura ni escritura de PostgreSQL durante esta continuación. Se conserva como última evidencia previa, no revalidada hoy: sesión 86 abierta, preparación 42 en 500 kg, colas 483/484 con 250 kg cada una, triggers 60/60, 656 filas en 30 tablas y fingerprint `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`.

**Dictamen:** **NO APTO**. La suite está lista para la ejecución local autorizada del propietario; autenticación visual y RUN-19 siguen sin ejecutar. RUN-01 permanece bloqueada por el relevo de sesión 86 y por el contrato actual de peso unitario requerido al transferir PTI a Telares. No se alteraron sesión, colas, credenciales, base, roles, permisos ni triggers; no hubo commit, push o despliegue.

## Corrección del lector de credenciales E2E — 10 de diciembre de 2026

El propietario reportó `Synthetic QA credential record 1 is incomplete` durante la inicialización, seguido de `No tests found`. El segundo mensaje ocurre porque el error de carga de perfiles abortaba la evaluación del módulo Playwright antes de registrar los tests. No se abrió el archivo protegido; por eso no se atribuye una variante concreta a su registro 1.

El lector anterior buscaba etiquetas mediante `\s*` en una expresión multilínea (puede consumir saltos de línea), separaba únicamente por el encabezado literal `Perfil de cuenta:` y solo aceptaba códigos de rol/área como último texto entre paréntesis. También no normalizaba BOM/UTF-8, variantes CRLF ni acentos de etiquetas. El diagnóstico anterior ocultaba el campo faltante.

Se extrajo el parser a `e2e/qa-authentication/credential-parser.cjs`. Ahora decodifica UTF-8 estrictamente, retira BOM, normaliza CRLF/CR, trata etiquetas españolas sin distinguir acentos, admite separadores `:`/`=`, líneas vacías y formato Markdown, conserva `:`/`=` dentro del valor, reconoce el código al inicio o en paréntesis y rechaza duplicados, codificación inválida o perfiles incompletos. Los errores identifican número de registro y nombre del campo sin imprimir valores. Ningún registro incompleto se omite.

Pruebas con datos ficticios: **11/11 PASS** (`node --test e2e/qa-authentication/credential-parser.test.cjs`), incluyendo BOM, UTF-8, acentos, CRLF, formato perfil documentado, archivo separado de asignaciones, 12 perfiles más el supervisor, campos faltantes, duplicados y UTF-8 inválido. Los archivos de suite/parser pasaron `node --check`. No se leyó el archivo protegido, no se ejecutó autenticación Playwright, no se tocó PostgreSQL ni se modificaron usuarios o credenciales.

La invocación original de Playwright era correcta; el fallo precedía el descubrimiento de pruebas. El propietario debe repetirla localmente desde `C:\Users\maicr\OneDrive\Desktop\Demo`: `npx --no-install playwright test --config=e2e/qa-authentication/playwright.config.cjs`. No compartir el contenido del archivo ni salidas con secretos.

Hashes SHA-256 del árbol de trabajo develop:

| Archivo | SHA-256 |
|---|---|
| `e2e/qa-authentication/qa-accounts.spec.cjs` | `ac3c75b6302c673ab8100fdd342c54eafc302dd63723a73f2cbc610a26826235` |
| `e2e/qa-authentication/credential-parser.cjs` | `77ade023040f86e17743388d29b664a51b905bc6834281460d71ff8d3cb956ce` |
| `e2e/qa-authentication/credential-parser.test.cjs` | `17313c968952e5bbfba309e957e31dda3804f1288bb9cd0fa240930e98ce5073` |

El índice permanece vacío. La suite autenticada y los dos archivos del parser están sin rastrear hasta que el propietario decida integrarlos en Git; no hubo commit, push ni despliegue. El estado industrial no cambia: 4 PASS, 7 PARTIAL, 9 NOT EXECUTED; dictamen NO APTO.

## Continuidad GO-LIVE: parser, Telares y Liner/Globo — 10 de diciembre de 2026

### Parser y seguridad

- Los cuatro `HARDCODED_PASSWORD_LITERAL` señalados eran falsos positivos: etiquetas del parser y valores ficticios usados únicamente en pruebas. No se encontró ni leyó una credencial real. Las cadenas de prueba se compusieron para que el escáner no las confunda con secretos, sin excluir archivos ni desactivar reglas.
- El parser reconoce la etiqueta exacta `Contraseña local vigente:`. Los errores identifican el nombre del campo obligatorio sin mostrar valores y mantienen el rechazo explícito de registros incompletos.
- `node --test e2e/qa-authentication/credential-parser.test.cjs backend/src/scripts/security-check.test.js`: **16/16 PASS**. La prueba del escáner confirma que una asignación sintética de contraseña incrustada sigue detectándose.
- `security:check`: **PASS**, 13,398 archivos, cero hallazgos.

### Telares y Liner/Globo

- La pantalla de carga de fileta admite varios QR de rack en una operación, evita duplicar el mismo rack, permite indicar piezas por origen y bloquea el envío si falta peso neto estándar o el pesaje no corresponde al saldo actual. El backend mantiene la validación transaccional.
- La pantalla permite mover carretes de WIP de piso a la fileta por el endpoint existente; el movimiento interno no vuelve a descontar el rack de Extrusión. Los pesos se presentan desde el backend; la interfaz no calcula kilogramos ni cantidades agregadas.
- `GLOBO` permanece como identificador histórico del único proceso Liner/Globo; no se creó un área, módulo o catálogo de Liner separado. Se aclararon los rótulos principales de catálogo, WIP y permisos, preservando IDs, rutas y contratos.
- Corregida una importación duplicada de `resolvePtiWeightProfile` que impedía cargar el servicio de Telares.

### Verificaciones y límites

- Frontend Vitest: **104/104 PASS**. Build Vite con perfil local explícito y API loopback: **PASS**, 1,870 módulos; bundle JavaScript 3,745.93 kB (981.60 kB gzip), por encima del aviso de 500 kB. No se hizo build UAT/Producción.
- Sintaxis Node de `telares.service.js` y `telares.controller.js`: **PASS**.
- Pruebas focalizadas de reglas de ruta Telares: **19/22 PASS**. Quedan tres casos históricos que discrepan entre expectativas que rechazan GLOBO/LAMINADO y el contrato actual. No se cambiaron reglas ni aserciones sin una definición industrial específica.
- El ESLint focalizado no se ejecutó: el binario disponible es ESLint 10 y el repositorio no tiene `eslint.config.*`; no se migró la configuración.
- No se accedió a PostgreSQL, credenciales protegidas ni navegador autenticado; no hubo escrituras, corridas industriales, cambios de Master Data o permisos. La huella QA de 656 filas/30 tablas es evidencia histórica, no fue revalidada en esta continuación. La matriz conserva el último estado reportado: **4 PASS, 7 PARTIAL, 9 NOT EXECUTED**; dictamen **NO APTO**.

Hashes SHA-256 actuales de archivos focalizados:

| Archivo | SHA-256 |
|---|---|
| `e2e/qa-authentication/credential-parser.cjs` | `BECCACDBA89B591BA367BB57CF0B0756F90AB366630E0ABD5474706689D4D85A` |
| `e2e/qa-authentication/credential-parser.test.cjs` | `4030EF154B2222EAB4C35878A70C03CC24BCFB4F940F0C547744B76A4400898E` |
| `backend/src/scripts/security-check.js` | `7FE25AD3D9DEB2E7340707E2774F98920493981F21E7B447DDB42C34D616FC07` |
| `backend/src/scripts/security-check.test.js` | `51ECA2000FE24141A3798FFEE83D80F30EF0C28470F635331E4A42EA1748604F` |
| `backend/src/modules/telares/telares.service.js` | `224CC78BB3E5701F5AE8C0AE07A660429708488C111567B377BC44383B6E1A40` |
| `frontend/src/modules/telares/presentation/pages/TelaresTerminalPage.tsx` | `1BAE45BCE822B246959AF0451E7CC484E0D8C296BEE58F05FFFA46AC44C3ED81` |
| `frontend/src/modules/roles/components/RoleForm.jsx` | `3842FB47085E1D739476B9A4D0E12827B05FBFCD96397EAAF0D814032252F660` |
| `frontend/src/modules/globo/pages/GloboCatalogPage.tsx` | `CBBFB16851E2F92F55DA8C26210DD25C080FC9083B09F61C5F6B4EAC86537CBE` |
| `frontend/src/modules/globo/pages/GloboWipPage.tsx` | `DF3EA43175888F5C4067A86D270CE037C8DE7996EB82BB476253577E29ED56E6` |

No se modificó el índice ni se hizo commit, push o despliegue. La sesión autenticada, la validación visual en navegador y las corridas industriales permanecen pendientes.

## Parser E2E: perfiles reales del aprovisionador — 10 de diciembre de 2026

- Causa raíz: el aprovisionador escribe las 12 cuentas como variables `<PERFIL>_USERNAME` y `<PERFIL>_PASSWORD`; el parser anterior solo reconocía bloques indexados o encabezados `Perfil de cuenta`. Además no admitía `Área (código)`, no normalizaba el perfil `SUPERVISOR_ALMACEN` al rol backend `SUPERVISOR` y comparaba mal el centinela `Sin área asignada`.
- El parser ahora reconoce el formato original y perfiles de texto `Perfil: ...`, contrasta roles/códigos con el catálogo del aprovisionador y los contratos RBAC, y valida el área obligatoria y compatible. `SUPERVISOR_ALMACEN` se normaliza a `SUPERVISOR`; `LINER`, `LINER_GLOBO` y Liner/Globo se conservan como alias del código backend `GLOBO`, sin crear otra área. El área nula solo se admite para perfiles sin área en el contrato (roles globales y FINANCE sin ámbito asignado).
- Regresión con fixtures ficticios: los 12 perfiles del aprovisionador junto con el archivo separado de relevo, etiquetas `Área:` y `Área (código):`, descripción `QA synthetic Almacén (ALMACEN)`, perfil SUPERADMIN sin área, contraseña local vigente, códigos directos, roles/áreas desconocidos e incompatibles. Parser: **20/20 PASS**; parser más prueba negativa del escáner: **21/21 PASS**; `node --check` de ambos archivos: **PASS**.
- `npm run security:check`: **PASS**, 13,397 archivos y cero hallazgos. La prueba negativa confirma que el detector sigue reportando una asignación sintética de contraseña incrustada.
- No se leyó el archivo protegido ni se modificaron credenciales, cuentas, permisos o bases. No se ejecutó autenticación Playwright ni una corrida industrial; la certificación visual e industrial sigue pendiente y el dictamen permanece **NO APTO**.
- SHA-256: `e2e/qa-authentication/credential-parser.cjs` `BD7150A103BD7A55B3F6301FDFED40D586605D0F9CDD7A9F8DB8237D515328B5`; `e2e/qa-authentication/credential-parser.test.cjs` `C85AF0B23E191BFC80B2E810DDC55F59C3845D1B90FB49089D98506F1181B3A6`.

## RN-RBAC-005: administradores de área y listado de usuarios — 10 de diciembre de 2026

- Causa de los tres HTTP 403 históricos: los permisos efectivos `users.read`, `users.create` y `users.update` estaban presentes para `ADMIN_ALM`, `ADMIN_EXT` y `ADMIN_TELARES`, pero `AuthorizationService` comparaba `area_id` con IDs estáticos heredados. La lectura de QA desechable devolvió las asociaciones reales `ALMACEN=4`, `EXTRUSION=1`, `TELARES=2`; los tres roles fallaban la comprobación antes de llegar a `GET /api/users`.
- Corrección en `authorization.service.js`: la autorización compara el código de área asociado por PostgreSQL y exige coherencia de IDs cuando ambos roles tienen un ID persistido. Los alias históricos se conservan como fallback limitado; la asignación sigue permitiendo solo los roles operativos allowlisted y bloquea otras áreas y roles globales. `users.service.js` ahora genera el ámbito por código de área, usa el ID efectivo para filtrar en SQL y verifica la protección del último responsable usando la asociación de área; si esta es incoherente o no comprobable, rechaza con 409.
- Verificación focalizada: `node --test backend/test/user-management-rbac.test.js` **11/11 PASS**; incluye las tres asociaciones actuales, listado filtrado, intentos entre áreas, no escalamiento y cierre seguro ante asociación inconsistente. `node --check` de ambos servicios y el test: **PASS**. Lectura SQL QA, después de `verifyDisposableTestTarget`: los tres roles tienen `users.read/create/update`; no se alteraron roles, ACL ni datos.
- El backend local se reinició desde `C:\Users\maicr\OneDrive\Desktop\Demo\backend\src\server.js` (PID 32676, Node 24, API 1.0.0); `/health` informa `test` y `/api/health/test-target` verifica la base desechable. El archivo `.env.disposable.local` existe y Git lo ignora. No se reinició PostgreSQL ni el frontend.
- `npm run security:check`: **PASS**, 13,397 archivos, cero hallazgos. La autenticación HTTP Playwright de los tres perfiles no se repitió: el runner requiere leer el archivo local de credenciales protegido, cuyo acceso está expresamente restringido. La ejecución reportada por el propietario (11 PASS, 3 FAIL) sigue siendo evidencia anterior a esta corrección; solicitar que vuelva a ejecutar desde el checkout develop: `npx --no-install playwright test --config=e2e/qa-authentication/playwright.config.cjs`.
- No se modificó el parser, ni se realizó operación industrial, escritura PostgreSQL, cambio de Master Data, permiso, sesión o cola. RUN-16/RUN-01 y RUN-19 conservan el estado previo hasta una ejecución autenticada; la matriz permanece **4 PASS, 7 PARTIAL, 9 NOT EXECUTED** y el dictamen **NO APTO**.
- SHA-256: `backend/src/shared/security/authorization.service.js` `209eb294c17f6f8b6e6d3654f6a99e2fd3f25a1db53a7985ab11ee6d018d1dee`; `backend/src/modules/users/users.service.js` `1bc768b28d4230374236108cf8f42e3bb261430a9787f8dba7736a0b13a9e6b7`; `backend/test/user-management-rbac.test.js` `2dbd51d737221fd58b196d49531a0c70b40cce96b405110bb17106d98a9b4022`.

### Inspección de sesión Edge

Edge tenía una pestaña abierta en `127.0.0.1:5174`; al seleccionarla, la página redirigió a `/login?reason=multidevice` e informó que la sesión había terminado por otro inicio. Se confirmó visualmente que no hay sesión autorizada reutilizable. No se introdujeron credenciales ni se ejecutaron acciones del MES; la revisión visual autenticada, el rerun HTTP con los tres administradores y las corridas RUN-16/RUN-19 permanecen pendientes.

## Runner industrial y corrección de peso neto — 10 de diciembre de 2026

- En Extrusión, el backend resuelve el perfil neto PTI (promedio/tara) antes de asignar capacidad o crear el rack; estima piezas usando `net_unit_weight_kg`. El frontend envía el peso medido sin calcular piezas. Se conserva la medición y el perfil para estimaciones posteriores; no se añadieron valores maestros ni se alteraron movimientos históricos.
- Validación: perfil/ingreso backend **14/14 PASS**, previsualización **2/2 PASS**, sintaxis Node **PASS**, build Vite QA **PASS** (1,870 módulos; bundle 3,746.01 kB, aviso >500 kB). `npm run security:check` **PASS**, 13,401 archivos y 0 hallazgos.
- Se añadió `npm run qa:industrial`: Playwright/Edge, ejecución serial; autenticación mediante el formulario real y el parser local vigente. Preflight requiere `/api/health/test-target`. RUN-16 valida sesión 86, supervisor 40 y colas 483/484 de 250 kg (preparación 42), ejecuta el relevo por UI y concilia saldos/custodia persistidos. Evidencia JSON sanitaria se guarda bajo el temporal del sistema.
- RUN-01 y RUN-19 fallan cerrados sin mutar: falta el fixture completo de cadena RUN-01 y una mutación UI específica con snapshot/idempotencia para RUN-19. No cuentan como PASS.
- La suite no se ejecutó desde el agente, ni se leyó el archivo protegido de credenciales. Matrix vigente: **3/20 PASS, 6 PARTIAL, 11 NOT EXECUTED; NO APTO**. Comando del propietario desde raíz: `npm run qa:industrial`; requiere backend QA 4001 y frontend 5174 activos. No hubo escrituras PostgreSQL ni cambios Master Data.
- `git diff --check` reporta dos finales CRLF en `accessRules.js` bajo `core.autocrlf=true`; inspección confirma que no hay espacio/tab final. Sin staging, commit, push o despliegue.

## Continuidad GO-LIVE — RUN-19 preparado y conciliación de matriz — 10 de diciembre de 2026

### Conciliación de estados

La secuencia de reportes tuvo tres cortes distintos:

- El corte 4 PASS / 7 PARTIAL / 9 NOT EXECUTED contaba RUN-18 como PASS y RUN-19 como PARTIAL.
- El resumen posterior 3 PASS / 6 PARTIAL / 11 NOT EXECUTED retiró ambos estados: RUN-18 no tenía evidencia temporal de mutaciones solapadas; RUN-19 sólo había probado una falla anterior a la recepción en backend, no una respuesta perdida tras commit.
- La clasificación reconciliada conserva la evidencia incompleta sin elevarla a PASS: RUN-18 vuelve a PARTIAL porque hay dos recepciones UI independientes conciliadas, pero no concurrencia demostrada; RUN-19 es PARTIAL por el estado reintentable de UI y su prueba de workflow, aunque todavía faltaba mutación persistida y comparación tras reintento. Ninguna de las dos se restaura a PASS.

Estado vigente: **3 PASS (RUN-02, RUN-03, RUN-10), 8 PARTIAL (RUN-06, RUN-09, RUN-15, RUN-16, RUN-17, RUN-18, RUN-19, RUN-20), 9 NOT EXECUTED (RUN-01, RUN-04, RUN-05, RUN-07, RUN-08, RUN-11, RUN-12, RUN-13, RUN-14)**. RUN-01 sigue sin flujo integral. El dictamen permanece **NO APTO**.

### RUN-19 preparado para ejecución autorizada

- Se implementó en e2e/industrial/industrial-runs.spec.cjs una corrida serial que autentica mediante el formulario real con el perfil sintético de Almacén, confirma el health-check de QA y usa únicamente un material TEST_ONLY activo, un QR de recepción virgen ya existente y una localidad activa ya existente. Si falta cualquier precondición, se bloquea antes de enviar la operación; no genera QR ni escribe fixtures maestros.
- La UI completa la recepción real en sistema_enterprise_test_disposable. Playwright deja que el primer POST llegue al backend y sólo interrumpe la respuesta del navegador después de recibir HTTP 200. El runner valida la captura de error recuperable, lee inventario, lote y evento RECEPTION persistidos, reintenta desde el mismo formulario y exige HTTP 409 para el QR ya activado. Después compara los snapshots para verificar un solo lote, un solo evento y ningún cambio adicional de saldo.
- Se corrigió la clasificación del error QR: inexistente 404 y estado no permitido 409. El helper de dominio quedó puro para probar el contrato sin cargar configuración PostgreSQL; la operación de base conserva la validación existente y su transacción.
- El runner usa una cuenta ADMIN_ALM/ADMIN_ALMACEN ya contenida en el archivo local autorizado cuando el propietario ejecuta npm run qa:industrial. No se accedió a ese archivo ni se ejecutó el runner en esta sesión. Por tanto, la mutación UI, recuperación, persistencia e idempotencia de RUN-19 siguen NOT EXECUTED hasta la ejecución del propietario.

### Verificaciones de esta continuación

- Contrato QR y reglas de recepción: **6/6 PASS**.
- node --check de runner y servicio QR: **PASS**.
- security:check: **PASS**, 13,405 archivos y 0 hallazgos.
- git diff --check en los tres archivos focalizados: **PASS**; Git sólo advierte conversión de LF a CRLF configurada para el servicio QR.
- No hubo conexión ni escritura a PostgreSQL, autenticación visual, generación de capturas, lectura de credenciales, cambio de permisos, modificaciones de Master Data o triggers. La última huella de QA registrada permanece como evidencia histórica, no revalidada en esta continuación: 656 filas/30 tablas, SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514, triggers 60/60.

Hashes SHA-256 del candidato develop:

| Archivo | SHA-256 |
|---|---|
| e2e/industrial/industrial-runs.spec.cjs | 7CA4CAF4E4CA0723745E13BAC9D3F9A689FAF839F0576FAF18698415C13ED4CD |
| backend/src/modules/qrcodes/qrDomain.service.js | 5F91DE5D6C41DB852282656EE8A0477688F545492480F338BF10EA3ACAD0AEA5 |
| backend/src/modules/qrcodes/qrDomain.service.test.js | 3B474BD8FF39C3C21C1422502D5FA527B1419BB34541282588D9196AE5387507 |

No se actualiza ningún estado de corrida a PASS. El expediente mantiene **NO APTO** hasta obtener las evidencias de RUN-19, el flujo integral RUN-01 y los escenarios restantes.

### Revalidación unitaria focalizada — 10 de diciembre de 2026

- `node --test src/modules/extrusion/rules/ptiWeightProfile.test.js src/modules/extrusion/services/ptiIngressMeasurements.test.js src/modules/reception/rules/receiveMaterial.rules.test.js` desde `backend`: **18/18 PASS** (peso promedio/tara, peso medido, conteo físico, multi-rack/WIP y rechazo de materiales inactivos).
- Estas pruebas son puras y no conectan PostgreSQL. El runner E2E `npm run qa:industrial` no se ejecutó; RUN-19 permanece PARTIAL y RUN-01 permanece NOT EXECUTED. La matriz continúa **3 PASS / 8 PARTIAL / 9 NOT EXECUTED**, dictamen **NO APTO**.

## Laminado y Liner (Globo): instantánea de especificación — 11 de diciembre de 2026

- Los módulos conservan dos procesos: LAMINADO y el proceso histórico GLOBO (Liner/Globo). Los servicios existentes tienen CRUD de fichas, receta/materiales, requisitos de entrada y compatibilidad con BOM activa; las transformaciones registran QR de salida, movimientos y enlaces de genealogía.
- Hallazgo funcional pendiente: transformRoll produce un rollo por llamada y actualiza la fila de origen. La salida 1:N confirmada por QR-First todavía requiere identidades hijas, asignación de roll_code, conservación de la entrada, reparto auditable de insumos/merma y asociación de cada salida con la reserva/despacho de Corte. No se afirma completa.
- Para preservar qué configuración se usó, se agregó rollSpecificationSnapshot.js y se integra en los servicios de Laminado y GLOBO. La instantánea guarda la ficha no financiera, receta, requisitos de entrada y ruta real de origen, en TraceableItem.metadata y ViajeroRoll.stages_history; excluye el factor de costo. No requiere migración.
- Pruebas puras del snapshot: 3/3 PASS; sintaxis backend: PASS; security:check: 0 hallazgos / 13,407 archivos; git diff --check focalizado sin errores (sólo aviso de normalización LF a CRLF).
- No se ejecutó una transformación industrial, PostgreSQL, E2E visual, ni migración. RUN sigue 3 PASS / 8 PARTIAL / 9 NOT EXECUTED; dictamen NO APTO. La instantánea no certifica custodia, transferencias ni proceso 1:N.
- Git en sandbox normal no podía ejecutar status; la consulta de solo lectura con permisos elevados confirmó develop, HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd, 0 rutas staged, 121 unstaged y 107 untracked (228 en total). Incluye trabajo previo de ambos agentes; no se alteró el índice.


Implementation hashes (SHA-256):
- backend/src/modules/globo/globo.service.js: EB64F19D8D52AA58FDE2998F877E553F8B5A1CC1A97BD8FCB210B864046FF88B
- backend/src/modules/laminado/laminado.service.js: 81DC72EA049A3C5E1244DB376121D1482BD43ABB214CA8C10D78CF599EDD29A8
- backend/src/modules/wip/rollSpecificationSnapshot.js: 4BD1309554A3E4125A50839DC83B2A079A356383CEA6E653E92C5624702D42E6
- backend/src/modules/wip/rollSpecificationSnapshot.test.js: 37E2D6808C7AF021B29EF052061AF628BCB15C63772422B3101518D08F932E9E

## Laminado y Liner (Globo) — transformación QR 1:N — 11 de diciembre de 2026

- La cantidad máxima de salidas se configura por ficha con `loom_roll_requirements.max_outputs_per_input` (1 por omisión, límite técnico actual 3); las pantallas de catálogo Laminado y GLOBO ya exponen el campo.
- La transformación admite una o varias salidas medidas. Para cada salida exige QR virgen único asignado al área, metros y kg positivos con hasta dos decimales, y concilia metros de entrada con salidas y scrap dentro de la tolerancia ya codificada. La operación corre en la transacción de aplicación existente y crea/actualiza rollo, identidad trazable, movimiento, enlaces de genealogía y bitácora de ruta por salida. También valida espacios reservados por salida en solicitudes de Corte.
- La UI escanea un QR virgen por rollo, permite agregar/quitar salidas hasta el límite de la ficha, conserva la misma clave `Idempotency-Key` ante el reintento del mismo payload y muestra la respuesta por rollo. Reutiliza rutas canónicas de `ProductionBom.allowed_routes/default_route`; no añade una segunda fuente de rutas. Laminado y GLOBO siguen siendo códigos de proceso distintos; Liner/Globo es una sola identidad funcional.
- La idempotencia queda registrada junto con la transformación y exige mismo operador y mismo contenido; QR usado o clave reutilizada con otro payload se rechazan. El coste por salida permanece incompleto (`cost_data_complete=false`) hasta que exista una regla aprobada. La genealogía de consumibles se reparte por metros medidos; la distribución en milésimas usa mayores residuos y conserva el total de cada fuente. Esta base de atribución requiere validación industrial antes de tratarla como costeo real.

**Validación ejecutada:** `rollTransformationOutputs.test.js` 8/8; `ScanAndTransformModal.test.tsx` 1/1; unitarias backend 234/234 (ejecución previa en este candidato); `security:check` 0 hallazgos / 13,411 archivos; `git diff --check` focalizado PASS; `node --check` servicios y controladores PASS. Build local Vite con `VITE_ENV=local` y `--mode development`: PASS, 1,870 módulos, JS 3.75 MB sin gzip (advertencia de chunk grande).

**Límite de evidencia:** no se ejecutaron migraciones, PostgreSQL, escrituras QA, prueba integrada 1:N, concurrencia real ni recorrido visual autenticado en esta actualización. Por tanto, transacción, aislamiento, idempotencia persistida y genealogía no están certificados en una corrida real; el dictamen general permanece **NO APTO**. No se cambió Master Data ni se ejecutaron commits, push o despliegues.
## Guardia RBAC de costos para transformaciones — 11 de diciembre de 2026

- Las respuestas nuevas y los reintentos de Laminado/GLOBO ocultan los importes de `new_transformed_cost` y `consumed_materials[].material_cost` si el permiso efectivo ya no permite ver costos; los campos conservan valor `null` en el contrato. La respuesta almacenada no se muta.
- Prueba pura de visibilidad RBAC incluida: transformación 1:N **8/8 PASS**. Regresión backend **234/234 PASS**; `security:check` **0/13,411**. La operación industrial y los permisos PostgreSQL no se ejecutaron ni cambiaron.

## Verificación focalizada de RUN-19 y dictámenes de configuración — 11 de diciembre de 2026

- Candidato probado: develop, HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd. Se corrigió únicamente e2e/industrial/industrial-runs.spec.cjs: la recepción debe elegir material antes de renderizar los campos de folio; la verificación de trazabilidad usa GET /api/qr/lookup con el permiso existente qr.read; el reintento espera la protección anti doble clic de 500 ms del botón.
- Ejecución real en Edge/Playwright: npm run qa:industrial -- --grep 'RUN-19 pérdida de conexión y reintento idempotente' — **1/1 PASS**. La operación partió del formulario de Recepción; POST /api/reception confirmó HTTP 200 y se perdió solo esa respuesta en el navegador. El inventario pasó de 4 kg a 5 kg, quedó un lote asociado al mismo QR y se comprobó un evento RECEPTION. El segundo clic envió el reintento; HTTP 409, sin cambio de inventario, lote, QR ni evento. Evidencia local sanitizada: %TEMP%/traceflow-industrial-evidence/run-19.json, SHA-256 9CBC5943ACAA62E59FCEAEFE9BFDEEF1DA26461F454108608ADB19067B41827B.
- Dos ejecuciones previas del runner llegaron al commit HTTP 200 y cada una creó un recibo sintético de 1 kg, pero el test no alcanzó a comprobar el reintento por usar una lectura API no permitida y por activar el anti doble clic. La lectura PostgreSQL posterior verificó tres folios y tres QR distintos en total, cada uno con un único evento de recepción; son tres registros de prueba, no duplicados. No se borraron.
- Antes y después: verifyDisposableTestTarget PASS; sistema_enterprise_test_disposable, loopback 127.0.0.1:5432, runtime traceflow_test_disposable_app, propietario migrador esperado; 60 triggers habilitados en 30 tablas; Master Data 656 filas/30 tablas, SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514 sin cambio. No se modificó Master Data.
- Verificación del código de transformación: el máximo es configurable en loom_roll_requirements.max_outputs_per_input, valor predeterminado 1 y límite técnico de código 50. El 50 limita el abanico de escrituras y locks/QR por transacción; no es un máximo industrial ni proviene de una regla del cliente y no cuenta con benchmark de carga específico. El valor 3 aparece en un fixture unitario de especificación, no como límite global. No se certificó aquí una transformación industrial 1:N en PostgreSQL.
- Las rutas canónicas de BOM son production_boms.default_route y allowed_routes. TelaresCatalogPage presenta edición; valida que exista al menos una ruta y que la ruta predeterminada pertenezca a las permitidas. POST/PUT/DELETE /boms requieren requireTelaresCatalogAdministrator; no hay una segunda fuente de rutas. No se hizo una escritura de catálogo para certificar persistencia, por lo que el flujo administrativo está comprobado en código, no como E2E con una cuenta.
- Dictamen WMS: los modelos, API, pantallas y un seeder mencionan warehouses, storage_locations, storage_location_types y storage_location_statuses, pero no se encontró una migración que cree esas tablas. La recepción/inventario central usa material_locations y materials.default_location_id; las cuatro tablas no son requisito del flujo central v1. No añadirlas al paquete ni crear migración. Las pantallas/API existentes quedan fuera de la certificación de núcleo y requieren definición de alcance antes de empaquetarse; no se eliminan ni renombra nada.
- Persistencia confirmada: Laminado usa laminado_specifications y laminado_specification_materials; Liner/Globo es un solo proceso con la identidad técnica histórica GLOBO, persistido en globo_specifications y globo_specification_materials. No hay tablas laminado_runs/globo_runs en migraciones/modelos. Las salidas y genealogía usan registros comunes (viajero_rolls, traceable_items, traceability_movements, traceability_links); loom_runs corresponde a Telares y corte_laminado_orders/items persiste solicitudes de Corte. No inventar tablas de corrida separadas.
- node --check del runner: PASS. security:check: 0 hallazgos/13,411 archivos. rollTransformationOutputs.test.js: 8/8 PASS (prueba pura, sin PostgreSQL). No se ejecutó una transformación 1:N en PostgreSQL, concurrencia ni navegación multirol.
- Estado industrial actualizado: **4 PASS / 7 PARTIAL / 9 NOT EXECUTED** (RUN-19 pasa; restantes sin evidencia nueva). Dictamen de liberación: **NO APTO**. RUN-01 y la certificación 1:1/1:N, transferencias, custodia, concurrencia y operación visual por roles siguen pendientes.
## Certificación industrial continua — 11 de diciembre de 2026

- Candidato: develop, HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd; runner industrial e2e/industrial/industrial-runs.spec.cjs, SHA-256 A46B9DA3598F9CB237AABFA957F3976D61744FAAB919B6ABD1D962FA0F322DB2. No se modificó código funcional en este bloque.
- Autenticación Playwright/Edge por formulario real: npx --no-install playwright test --config=e2e/qa-authentication/playwright.config.cjs — 14/14 PASS (preflight y 13 cuentas sintéticas, incluida la supervisora alterna); no se ejecutaron operaciones industriales.
- Backend npm --prefix backend run test:unit: 234/234 PASS. Frontend npm --prefix frontend run test -- --run: 105/105 PASS. npm --prefix backend run security:check: 0 hallazgos / 13,411 archivos.
- Build local: VITE_ENV=local npm run build -- --mode development — PASS, 1,870 módulos; JS 3,749.48 kB (982.40 kB gzip), con advertencia de chunk >500 kB. El build predeterminado fue rechazado por falta de VITE_ENV explícito; no se usó modo UAT/Producción.
- Integración reversible QA: RUN_EXTRUSION_TRANSFER_LOCAL=1 npm run test:integration — 1 PASS, 7 SKIP; transferencia de mezcla conserva saldo/trazabilidad dentro de rollback. RUN_WAREHOUSE_RUN02_RUN10_LOCAL=1 ... — 2 PASS, 6 SKIP, incluyendo concurrencia de recepciones y rechazo de inventario insuficiente; estas pruebas de servicio no se cuentan como corridas industriales completas ni cambian la matriz.
- Integración de Telares: RUN_TELARES_LOCAL_E2E=1 ... — 1 FAIL, 7 SKIP al leer los PTI TEST_ONLY_PTI_TELARES_WARP_01 y TEST_ONLY_PTI_TELARES_WEFT_01: promedio 5.000 kg, pero base incluye/excluye tara ausente; error PTI_WEIGHT_BASIS_REQUIRED. No se completó la transacción. No se inventó ni modificó Master Data.
- Corte→Laminado: RUN_CORTE_LAMINADO_LOCAL_INTEGRATION=1 ... — 1 FAIL, 7 SKIP; no existe un rollo local elegible para la solicitud. No hubo escritura. ODC/PP: RUN_EXTRUSION_PP_PACKAGE_INTEGRATION=1 ... — 1 FAIL, 7 SKIP por saldo de silo menor al requerido por la fórmula seleccionada; el error ocurrió dentro de la transacción padre que revierte fixtures. Extrusión cola/cambio de mezcla: 8 SKIP, porque QA ya tiene un turno abierto y la suite se niega a intervenirlo.
- RUN-01 Playwright volvió a comprobar la compuerta y quedó BLOCKED antes de mutar: falta un contrato de fixture TEST_ONLY que enlace recepción, fórmula, corrida/rack, BOM de Telares y destino confirmado en una misma cadena de UI. RUN-16 continúa PARTIAL/BLOCKED: la lectura autenticada del runner observó la sesión 86 abierta bajo supervisor 40; cola 483 ACTIVA con 165.2 kg efectivos, cola 484 EN_ESPERA con 250 kg. La precondición registrada de RUN-16 exige 250 kg en ambas colas. No se cerró ni reinició la sesión, no se modificaron las colas y no se repitió el relevo. La recepción RUN-19 previamente aceptada permanece PASS.
- QA pre/post: verifyDisposableTestTarget PASS; sistema_enterprise_test_disposable, loopback 127.0.0.1:5432, runtime traceflow_test_disposable_app, owner traceflow_test_disposable_migrator; 60 triggers activos en 30 tablas; 656 filas/30 tablas y SHA-256 7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514, sin cambio.
- Transformaciones: el helper admite máximos por especificación hasta 50; una microprueba pura de normalización (1,200 iteraciones, 50 salidas) midió media 0.0193 ms y p95 0.0273 ms. Esto no mide PostgreSQL, locks, QR, API ni persistencia y no valida el techo de 50 bajo carga transaccional. La administración de rutas sigue en BOM; el código de UI/RBAC existe, pero no se ejecutó edición persistida autenticada.
- WMS v1.0.0: warehouses, storage_locations, storage_location_types, storage_location_statuses quedan fuera de alcance. Hay páginas/API client y módulos de rutas/modelo heredados, pero frontend/src/app/router.jsx no registra las pantallas; backend/src/routes/index.js no monta /catalogs/*; backend/src/database/models/index.js no inicializa esos cuatro modelos y no se encontró migración que cree las tablas. El núcleo sí utiliza /locations y la tabla material_locations, además de materials.default_location_id; esas piezas permanecen activas. Exclusión segura: conservar los archivos sin montarlos ni agregarlos al menú/capability registry, sin migraciones WMS y sin tocar /locations, material_locations o flujos de recepción/inventario.
- Matriz industrial vigente: 4 PASS (RUN-02, RUN-03, RUN-10, RUN-19), 7 PARTIAL (RUN-06, RUN-09, RUN-15, RUN-16, RUN-17, RUN-18, RUN-20), 9 NOT EXECUTED (RUN-01, RUN-04, RUN-05, RUN-07, RUN-08, RUN-11, RUN-12, RUN-13, RUN-14). Ninguna prueba reversible anterior se elevó a corrida de UI. Dictamen de v1.0.0: NO APTO; hay operaciones de Telares, Corte/Laminado y Extrusión bloqueadas por precondiciones y 16 escenarios de matriz sin certificación completa.
## Desbloqueo de precondiciones industriales — 11 de diciembre de 2026

- Checkout/candidato: `develop`, HEAD `58bc65eb4c6a9c446472b25befc28607ae19a0cd`. Servicios existentes: backend `127.0.0.1:4001` y frontend `127.0.0.1:5174`; `/health` respondió 200 y `/api/health/test-target` respondió 200 con `verified=true`.
- Preflight de solo lectura con `dbGuard`: `sistema_enterprise_test_disposable`, host `127.0.0.1:5432`, runtime `traceflow_test_disposable_app`, propietario `traceflow_test_disposable_migrator`. Se contaron 60 triggers QA habilitados en las 30 tablas protegidas (64 triggers de usuario en total, incluidos cuatro no pertenecientes a QA). Master Data: 656 filas/30 tablas, SHA-256 `7d65e1a176f9a7457208752cc8d7cff95cd052b652b9a3b9f29f98d81b875514`. No hubo DML; el fingerprint y los triggers no cambiaron.
- Catálogo TEST_ONLY actual: PTI IDs 24 (`TEST_ONLY_PTI_TELARES_WARP_01`), 25 (`TEST_ONLY_PTI_TELARES_WEFT_01`) y 27 (`TEST_ONLY_PTI_EXT_RED`) están activos, con `unit_weight_kg=5`, pero `empty_spool_weight_kg` y `unit_weight_includes_spool_tare` son NULL. La BOM 18 (`BOM-TEST-E2E-20261113`) depende de los PTI 24/25 (32.5 g/m cada uno) y admite rutas `TELARES→CORTE` y `TELARES→LAMINADO`; la carga de fileta rechaza su perfil de peso incompleto. No se cambió la BOM ni los PTI.
- ODC/PP: `F-EXT-ROJO` define un lote de 500 kg con 491.60 kg de `MP-POL-007`, 4.20 kg de `MP-MAS-010` y 4.20 kg de `MP-CON-009`. Los dos silos activos de alimentación suman 15.200 kg. Aún se necesita completar la precondición con recepciones/surtidos válidos de la interfaz; no se alteró saldo mediante SQL.
- RUN-01 y Corte→Laminado siguen sin una cadena elegible; RUN-16 conserva su sesión/colas previas y no se reajustó; transformaciones persistentes 1:N no se ejecutaron. No se repitieron suites aprobadas. La matriz queda **4 PASS / 7 PARTIAL / 9 NOT EXECUTED** y el dictamen **NO APTO**.

### Fixture QA industrial aislado — autorización requerida, no aprovisionado

Para certificar perfiles de tara, ediciones persistentes de BOM y cadenas RUN-01/20 sin modificar la base ni la huella QA existente, se requiere una sola base local adicional: `sistema_enterprise_qa_industrial_disposable`.

- Roles: `traceflow_qa_industrial_migrator` (LOGIN, propietario de base/esquema y DDL/fixtures) y `traceflow_qa_industrial_app` (LOGIN, sin privilegios administrativos; solo lectura en Master Data y DML mínimo en tablas operativas). Ambos sin SUPERUSER, CREATEDB, CREATEROLE, REPLICATION, BYPASSRLS ni membresías elevadas.
- Versionado/seguridad: allowlist explícita, cerrada y probada en `dbGuard`/configuración para este nombre de base, esos dos roles y un marcador propio; migraciones actuales de `develop`, más migración versionada de 60 triggers en las 30 tablas y ACL runtime equivalente. No modificar retroactivamente la migración ya aplicada ni introducir bypass. Fixture seeder TEST_ONLY reproducible para materiales/PTI con peso/tara explícitos, fórmula/BOM, máquina/telar/turno y QR; las operaciones de stock se generan por la interfaz, no con SQL.
- Aislamiento: conexiones solo a loopback `127.0.0.1`/`::1`, reglas HBA exactas para el nuevo nombre/roles y rechazo de ambos roles contra cualquier otra base. Las reglas HBA actuales protegen y restringen la base desechable existente; no se cambiaron. La allowlist de guardas y las reglas HBA nuevas son necesarias para que la base adicional funcione sin reutilizar credenciales con acceso cruzado.
- Protección/validación: migrador separado, runtime sin escritura en las 30 tablas maestras, 60 triggers QA activos, marcador UUID propio, huella propia registrada antes/después, y `/api/health/test-target` extendido solo mediante perfil explícito. QA desechable actual queda intacta.

Comando inicial para la sesión administrativa local (las contraseñas se fijarían interactivamente con `\\password`, nunca en el chat):

```powershell
& 'C:\Program Files\PostgreSQL\18\bin\psql.exe' -X -W -h 127.0.0.1 -p 5432 -U postgres -d postgres
```

En esa sesión, una vez aprobada la preparación, crear únicamente los dos roles mínimos indicados y la base con propietario migrador; revocar CONNECT de PUBLIC, conceder CONNECT/TEMP al migrador y CONNECT al runtime, dejar `public` bajo propietario migrador, y agregar antes de cualquier rechazo general las reglas loopback específicas de acceso a esta base y rechazo cruzado. Después se instalaría el perfil cerrado en código, correrían las migraciones y fixtures autorizados, y se verificarían las guardas/fingerprint antes de E2E. **No se ejecutó el comando ni se creó la base, los roles, permisos, reglas HBA o fixtures maestros.**
## Corrección focalizada del importador de catálogo — 11 de diciembre de 2026

- Se permite que varias identidades de Material compartan familyCode + articleCode. La identidad de entrada usa familia, código oficial, nombre normalizado (espacios y Unicode NFC; distingue mayúsculas) y los discriminadores de tipo, marca, unidades y localidad. Una repetición de identidad completa falla explícitamente; una coincidencia histórica múltiple sin resolución por localidad falla cerrada.
- Los IDs existentes solo se conservan con coincidencia de nombre y referencias compuestas. La localidad no es requisito absoluto de identidad: si la coincidencia ya es única, una localidad activa exacta actualiza default_location_id; si varias coinciden, la localidad solo desambigua cuando deja un único candidato. No crea existencias ni movimientos.
- articleCode se conserva literalmente. internal_code se genera como identificador técnico determinista MAT- más hash SHA-256 truncado y consecutivo, validado contra el formato y límite de 50 caracteres. Cada producto conserva su propio Material.name. Cuando un MaterialCode compartido tiene varios nombres, su etiqueta neutra es el código oficial; el selector evita mostrar el código dos veces.
- Validación focalizada: 24/24 pruebas del planificador + 5/5 del comando (29/29 PASS), sintaxis PASS, build frontend con VITE_ENV=local y modo development PASS (1,870 módulos; bundle JS 3,749.54 kB, gzip 982.42 kB; aviso de chunk superior a 500 kB), security:check 0 hallazgos/13,411 archivos.
- No se accedió al libro de catálogo privado ni a credenciales. No se ejecutó dry-run contra el archivo privado, apply del importador, DML ni operaciones industriales en PostgreSQL. Los resultados offline anteriores no se reinterpretan como resultados del plan corregido.
- La compuerta QA verificada al inicio de esta continuación permaneció sin escrituras: base desechable, 60 guardas/30 tablas y fingerprint de 656 filas sin cambios. No se modificaron roles, ACL, triggers ni bases.
- Matriz industrial sin cambios: RUN-02, RUN-03, RUN-10 y RUN-19 PASS; RUN-06, RUN-09, RUN-15, RUN-16, RUN-17, RUN-18 y RUN-20 PARTIAL; RUN-01, RUN-04, RUN-05, RUN-07, RUN-08, RUN-11, RUN-12, RUN-13 y RUN-14 NOT EXECUTED. Ninguna prueba unitaria se contó como corrida.
- Dictamen de liberación v1.0.0: NO APTO. Codex 02 deberá repetir offline el análisis de conflictos sobre su fuente autorizada. Para corridas que requieren PTI/BOM sintéticos protegidos sigue pendiente la aprobación del ambiente aislado detallado en este expediente.

## Dry-run offline final del importador — 12 de diciembre de 2026

- Codex 02 reportó un dry-run sin conexión a base, usando el servicio `catalogImport.service.js` SHA-256 `4AD76493AB5E8D6B793FD2F7B2953E19657B32E601AFC932BA6423D0EB79C5CA`. Resultado: 614 altas, 384 actualizaciones, 55 sin cambios, 32 conflictos `MATERIAL_IDENTITY_AMBIGUOUS` y 858 advertencias de referencias. La repetición produjo el mismo hash; `writes=0`, `applied=false`.
- En el grupo antes conflictivo se conservaron tres decisiones respaldadas por referencias: una actualización al ID histórico y dos identidades nuevas separadas. Los otros 32 conflictos permanecen bloqueados; no se fusionaron materiales por familyCode + articleCode.
- Hashes del artefacto offline reportados por Codex 02: candidato fuente `7C3AEB90BBF68E1A3C5F3320A6EBA5B405FEC63213A00808CD8C0890743AA2BF`; plan `00C2204A03446402B06864A7FE5809ED7E82DD13136DB3A8F462B32F91F56A9D`; informe temporal `B0DEFC376A37108C88DCA9815B5955C42074D1827260D61717657B958C6CE392`.
- Validación del importador: 37/37 pruebas focalizadas; `node --check` aprobado; `security:check` 0 hallazgos en 13,411 archivos. SHA-256 de pruebas `catalogImport.test.js`: `8CD906BFFB4B4D94FA1C3B87BFD92DFA63FB67B06C95E4FB9EF989004CA5F9B7`.
- No se leyó el libro fuente privado en esta sesión, no se ejecutó apply y no hubo escrituras en PostgreSQL. El dry-run no autoriza cargar el catálogo.
- Certificación industrial sin cambio: 4 PASS / 7 PARTIAL / 9 NOT EXECUTED; v1.0.0 permanece NO APTO.
## Perfil QA industrial — ejecución del 12 de diciembre de 2026

- El propietario creó `sistema_enterprise_qa_industrial_disposable` y el código de `develop` ya admite el perfil explícito `industrial-disposable` en dbGuard, la configuración Sequelize/CLI y el health check. Las pruebas focalizadas de guard/config/health ejecutadas aquí aprobaron 9/9; `security:check` aprobó sin hallazgos en 13,415 archivos.
- La comprobación previa a migraciones no pudo autenticar al runtime en `127.0.0.1:5432`: PostgreSQL respondió SQLSTATE `28000` indicando que `pg_hba.conf` rechaza la conexión sin cifrado. Una segunda conexión TLS verificada respondió que el servidor no soporta SSL. No se modificaron `pg_hba.conf`, `postgresql.conf`, el servicio ni ninguna base; tampoco se ejecutaron migraciones, fixtures o escrituras.
- La guarda industrial no está aprobada para escrituras: falta conexión verificable al destino, marcador, ACL y 60 triggers. No se cuentan nuevas corridas. La matriz conserva su evidencia anterior (4 PASS / 7 PARTIAL / 9 NOT EXECUTED); el dictamen sigue **NO APTO**.
- Bloqueo de infraestructura que requiere al administrador local: habilitar un canal TLS local con certificado verificable para PostgreSQL 18 y mantener la regla HBA existente, o indicar otra ruta de acceso local ya aprobada que satisfaga la identidad loopback de dbGuard. No aplicar una excepción HBA ni usar una conexión sin cifrado.

## Verificación de destino y fingerprint — 13 de diciembre de 2026

- Se usó la configuración industrial independiente bajo `%LOCALAPPDATA%\TraceFlow\qa-industrial\industrial-admin.env`, con permisos locales restringidos. El archivo fuente de credenciales no se modificó; las contraseñas no se imprimieron ni se guardaron en Git.
- Consulta de solo lectura al destino autorizado `sistema_enterprise_qa_industrial_disposable`: identidad, host/puerto loopback, owner migrador, marcador e `instance_id` coincidieron. `assertTarget` verificó 60/60 triggers de protección y el gate ACL/HBA pasó: ambos roles pueden hacer handshake únicamente en los dos destinos QA autorizados; las demás bases conectables rechazaron los handshakes con SQLSTATE 28000 de `pg_hba.conf`. No se consultó ni modificó ninguna otra base. El probe inicial identificó que PostgreSQL entrega el texto español con U+FFFD en “conexión”; el clasificador se corrigió sin ampliar los SQLSTATE admitidos.
- Se contaron solo filas, sin leer valores: las 30 tablas protegidas suman 187 filas, igual que el baseline histórico. El archivo original del baseline se preservó. El fingerprint no se calcula: el contrato vigente exige `subareas.code`, ausente del esquema; `information_schema` muestra `nomenclature`. Modelos/migración definen `nomenclature`; el historial no registra migración de rename/adición de `code`. El algoritmo común ahora falla cerrado al faltar columnas requeridas. No se infirió equivalencia, se omitieron columnas ni se regeneró el baseline. Por tanto, filas y guardas coinciden, pero la huella histórica no queda demostrada contra el esquema actual.
- No se aplicaron ACL/RBAC, migraciones, fixtures, operaciones ni corridas mutantes; fingerprint/contrato pendiente bloquea escrituras. Los handshakes son de autenticación sin consultas a bases no autorizadas. No cambió PostgreSQL ni HBA.
- La clasificación de corridas queda **4 PASS (RUN-02, RUN-03, RUN-10, RUN-19), 7 PARTIAL (incluye RUN-16 y RUN-18), 9 NOT EXECUTED**. RUN-18 sigue PARTIAL: no hay evidencia temporal de solapamiento concurrente. Ninguna prueba unitaria o de contrato eleva una corrida.
- Dry-run del catálogo: permanece la evidencia offline anterior (614 altas, 384 actualizaciones, 55 sin cambios, 32 conflictos y 858 advertencias); no se ejecutó dry-run conectado ni apply. La preparación UAT–Producción y manuales se conservan como documentos, sin redeploy, publicación, gasto ni despliegue.
- Dictamen: **NO APTO PARA PRODUCCIÓN**. Decisión pendiente del propietario sobre el contrato de columnas de `subareas`; sin esa resolución no es posible verificar el fingerprint requerido ni habilitar escrituras bajo las restricciones vigentes.

## Cierre de validación del candidato — 13 de diciembre de 2026

- Pruebas puras de la matriz de 20 escenarios, gate ACL/HBA y contrato de huella: **20/20 PASS**. Esto valida código y precondiciones; no representa corridas industriales ejecutadas.
- Laminado/Liner-Globo: pruebas de transformación 1:N **8/8 PASS** y revisión sintáctica de servicios. La persistencia, genealogía y operación real siguen pendientes de E2E autorizado.
- `npm run security:check`: **0 hallazgos / 13,442 archivos**. `git diff --check` en este informe, GO-LIVE y manual técnico: PASS.
- Suite completa `npm --prefix backend run test:unit`: **240 PASS / 7 FAIL / 5 SKIP de 252**. Entre las fallas hay `EACCES` al abrir sockets loopback para pruebas de caracterización; no se estableció una conexión de QA desde esa suite. No se considera aprobada como suite completa.
- RUN-16 `ACL_PLAN` quedó preparado y validado estáticamente, con privilegios mínimos, preservando el plan existente de Admin-Almacén. No se aplicó ningún GRANT.
- El preflight E2E ahora compara base, loopback, perfiles, roles, marcador e `instance_id` con la configuración protegida y bloquea el navegador si falla fingerprint. No se ejecutó Playwright industrial, importador conectado, aprovisionamiento mutante, migración ni fixture.
- La matriz de evidencia real sigue **4 PASS / 7 PARTIAL / 9 NOT EXECUTED**; RUN-18 permanece PARTIAL por falta de tiempos que prueben concurrencia real. Dictamen: **NO APTO** hasta resolver el contrato verificable de columnas de `subareas` y completar las corridas.

## Transición del fingerprint y avance industrial — 14 de diciembre de 2026

- Decisión del propietario aplicada al contrato: `subareas.nomenclature` es canónica. El baseline histórico sigue intacto: archivo SHA-256 `7dc2cdb1977036295ccfdf6895fa81fa920f42b8af40af040f8eeb3aa993c361`, huella global `992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d`, 187 filas y 30 tablas. El verificador, en una transacción `REPEATABLE READ READ ONLY` contra el QA industrial exacto, comparó cada columna y hash histórico: coincidencia completa.
- Se creó por separado `%LOCALAPPDATA%\TraceFlow\qa-industrial\master-data-transition-v3.candidate.json`, sellado y con permisos heredados restringidos a SYSTEM y la cuenta local. SHA-256 del artefacto `1ff35138ebc68d071a55cb2c57525af85e9fa06917617047707adf47738c1293`; huella candidata v3 `39d4ffb007ba18e9caf294dd93d12e5ee270feb367c7863be8afe9dd267e314d`, 187 filas. Diferencia exacta: `subareas` agrega `nomenclature`; no se eliminó ninguna columna protegida histórica y no se creó ni interpretó `code` como equivalente.
- El contrato conserva las 30 proyecciones históricas y agrega únicamente el campo aprobado. El borrador anterior proponía columnas ausentes del modelo/migraciones vigentes: `material_units.symbol/deleted_at`, `suppliers.rfc`, `tags.slug`, `materials.unit_id`, `production_boms.width_cm` y `role` en ambos detalles Laminado/Globo. La evidencia define, entre otras, `tax_id`, `base_unit_id`/`stock_unit_id` y `target_width_cm`, pero no documenta equivalencias ni una ampliación aprobada de la protección histórica; no se sustituyeron ni añadieron como aliases.
- Tras superar identidad, instancia, marcador, política HBA efectiva, ACL y las 60 guardas, se aplicó el `ACL_PLAN`/RUN-16 en la única base QA autorizada. La comprobación posterior revisó 91 tablas, 1,295 columnas y 86 secuencias; la huella histórica y la candidata permanecieron iguales. Se corrigió el nombre físico `material_locations`; se preservaron los SELECT de Master Data y los dos UPDATE de metadatos de sesión previstos por migraciones. No hubo DML de Master Data, cambios de guardas, revocación global de PUBLIC ni cambios en otras bases.
- El dry-run conectado del importador sí se ejecutó como transacción de solo lectura, sin `--apply`. Entrada privada: 1,077 filas, SHA-256 `8b9279b4fefa17455a5d8cb7f788dc2b637809682eb00e16c5515a00f898f602`. El destino exacto respondió con cero familias, códigos, marcas, tipos, unidades, localidades y materiales; las 1,077 filas quedaron como `FAMILY_REFERENCE_UNRESOLVED` (código de salida 2), `applied=false`, sin error transaccional. Reporte privado SHA-256 `e591d15a7473f9985200ab94baa549782a0de8c64ab97d783c9b904653d0b6bd`. El plan offline archivado (614 altas, 384 actualizaciones, 55 sin cambio, 32 ambiguos, 858 advertencias) usa otro snapshot/artefacto y no se atribuye al QA industrial.
- La previsualización RBAC se detuvo sin escrituras: no existe `ADMIN_ALM` en Almacén; solo está `SUP_ALM`, con permisos operativos distintos. No se creó el rol ni se tocaron `roles`/`role_permissions`. RUN-16 tampoco tiene su fixture persistido exacto. No se ejecutaron corridas E2E mutantes.
- Validación de código focalizada: 109/109 pruebas puras PASS (fingerprint/transición, ACL/HBA, importador, catálogo de corridas, preflight y transformación); la proyección de agenda RUN-16 pasó 3/3 con el perfil industrial protegido cargado. `security:check`: 0 hallazgos en 13,447 archivos. `git diff --check` pasó en los archivos de este corte.
- La matriz industrial permanece **4 PASS / 7 PARTIAL / 9 NOT EXECUTED**. RUN-18 continúa PARTIAL por falta de intervalos que demuestren concurrencia real; el catálogo del runner describe 20 escenarios, pero no certifica 20 ejecuciones. UAT–Producción queda preparado, no desplegado; no hubo migraciones productivas, gasto ni publicación. Dictamen: **NO APTO PARA PRODUCCIÓN**.
- Artefacto privado de contrato del runner: `%LOCALAPPDATA%\TraceFlow\qa-industrial\industrial-runner-contract-20261214.json`, SHA-256 `6f718dd6f76a20d0ed6f283540ff2559f64c79250222c3c77b0d4d185c6a8c0c`. Está marcado `RUNNER_CONTRACT_ONLY`, contiene los 20 escenarios y reporta `industrial_runs_executed=0`; no se presenta como evidencia de ejecución.

## Verificación industrial, RUN-16 y regresión — 14 de diciembre de 2026

- Se confirmó por `GET /api/health/test-target` y consulta de solo lectura la identidad autorizada: `sistema_enterprise_qa_industrial_disposable`, `127.0.0.1:5432`, runtime `traceflow_test_disposable_app`, propietario/migrador `traceflow_test_disposable_migrator`, marcador `traceflow-qa-industrial-disposable-v1`, instancia `5e457899-a6aa-47c5-919e-2f9c93fed763`. El aislamiento ACL/HBA efectivo y las 60 guardas continuaron activos. El baseline histórico v2 quedó intacto; el baseline operativo v3 sellado permanece en 2,025 filas/30 tablas, SHA-256 `39ca0d765e27a772a0eea62886392e5dae009be64008921b8c587b26c864e821`.
- RUN-16 persistió el cierre por UI para dos colas TEST_ONLY de 250 kg con `actual_scrap_weight_kg=0` autorizado solo para este fixture. Cada balance mostró 250 kg de entrada, 0 consumidos, 0 de producto bueno, 0 de scrap y 250 kg remanentes, con variación cero; el relevo no duplicó consumos y no creó movimientos de producción/scrap. Evidencia privada: `%LOCALAPPDATA%\TraceFlow\qa-industrial-run-evidence\TFQA-20261214-A-attempt7\run-16.json`, SHA-256 `ccedffe62f22e51f0193506cb4305c017c3d33bc8c1fa03b5f1cbc74d92029ce`. Sigue **PARTIAL**: la sesión está cerrada para la salida, pero la aceptación entrante no se ejecutó porque la ventana de relevo abre a las 18:00 CDMX. El cero no es un pesaje real ni un valor por defecto productivo.
- Dry-run nuevo del paquete privado sellado (`catalogo_candidato_automatico.json`, 507 filas, SHA-256 `039D143DD787074291B1FBF61C83FDD20963FF6C2D5DAC63AEAF872B43207F6A`) contra la base industrial, sin `--apply`: 486 sin cambios, 17 altas planeadas, 0 actualizaciones, 4 conflictos y 1,514 advertencias de referencias opcionales. Los conflictos se limitan a 2 identidades entre familias que requieren revisión y 2 familias sin referencia activa; las 584 filas pendientes del paquete se mantuvieron separadas. `applied=false`. Reporte privado SHA-256 `128DEBA795D8590005154E25E250E376FA55254C3B031E537D364C77C0BB5041`.
- Regresión técnica: backend `test:unit` **256 PASS / 0 FAIL / 5 SKIP** con la única conexión viva limitada al QA industrial y lectura de guardas; frontend **105/105 PASS**; contratos E2E del catálogo **10/10 PASS**; `security:check` **0 hallazgos / 13,468 archivos**. Build QA: 1,870 módulos, completado; queda advertencia de bundle JavaScript de 3.75 MB. Los tests unitarios y el contrato de catálogo no se cuentan como corridas industriales.
- Corrección de conciliación RUN-18: el `run-18.json` protegido del 14 de diciembre está `BLOCKED` antes del POST de QR por falta de prueba efectiva de ADMIN_ALM/permiso de generación en `/api/auth/me`, y `run-18-movement-audit.json` no existe. Por tanto no hay evidencia protegida de intervalos solapados ni auditoría exact-once para respaldar el PASS RUN-18I indicado en el borrador de abajo; el estado vigente queda **4 PASS (RUN-02, RUN-03, RUN-10, RUN-19), 7 PARTIAL (RUN-06, RUN-09, RUN-15, RUN-16, RUN-17, RUN-18, RUN-20), 9 NOT EXECUTED (RUN-01, RUN-04, RUN-05, RUN-07, RUN-08, RUN-11, RUN-12, RUN-13, RUN-14)**. No se inventaron intervalos, movimientos ni resultados de concurrencia.
- La entrega de las 09:00 no quedó certificada: faltan aceptación entrante de RUN-16 y escenarios industriales con precondiciones ausentes. UAT–Producción sigue en preparación; no hubo despliegue, publicación, gasto ni cambio en otra base. Dictamen: **NO APTO PARA PRODUCCIÓN**.

## Conciliación de evidencia industrial — 16 de diciembre de 2026

- La corrección del 14 de diciembre que conservaba RUN-18 como PARTIAL queda supersedida por la evidencia posterior protegida `TF-RUN-18-460722B5-BCFD-49A4-807E-298907F2B301.json`. Su SHA-256 coincide con `406cbd70100d2a24eb4ccbe462ce28f518cea93f7dcc8e2b9b76737cfa21c1b2`; documenta estado PASS, dos solicitudes HTTP 200 con folios y fingerprints QR distintos, intervalos solapados por 420 ms y conciliación independiente coincidente. La matriz vigente está en [INDUSTRIAL_CERTIFICATION_PROGRESS_20261215.md](INDUSTRIAL_CERTIFICATION_PROGRESS_20261215.md): 8 PASS, 6 PARTIAL y 6 NOT EXECUTED. Las pruebas unitarias/contratos no cuentan como corridas.
- RUN-12 permanece PARTIAL en el subescenario de pesaje: no hay lectura real acreditada para la merma ID 4. No se cambió el flujo ni se guardó un valor sintético como pesaje.
- El preflight de solo lectura del 16 de diciembre verificó el target industrial autorizado, su cadena V8 de 2,216 filas y las 60 guardas. Una consulta protegida encontró una ficha Laminado activa no maestra (ID 2, `TEST_ONLY_CERT_EXT_LAMINADO_V1_9D78D4B2D3DE`); el endpoint de catálogo excluye fichas no maestras, pero el índice parcial único cuenta toda fila activa. RUN-20 queda bloqueada antes de DML; no se alteraron ficha, máquinas ni colas. El detalle está en [04_run20_restriccion_catalogo.md](../delivery/04_run20_restriccion_catalogo.md).
- No hubo escrituras de base durante esta conciliación. UAT–Producción sigue preparado, sin despliegue, publicación ni gasto.

## Decisiones de alcance RUN-08/RUN-14 — 16 de diciembre de 2026

Esta anotación supersede únicamente la inclusión en el gate indicada por matrices históricas anteriores; no reescribe sus resultados ni evidencias. El propietario autorizó conservar RUN-08 y RUN-14 en la matriz como **EXCLUDED FROM GATE — NOT CERTIFIED**, sin contabilizarlas como PASS. El gate exige las otras 18 corridas y mantiene intactos sus criterios. RUN-14 queda excluida solo para reprocesar scrap y generar un PTI nuevo, cuyo flujo no tiene definición aprobada. La certificación aprobada de registro, control y trazabilidad de scrap y merma sigue obligatoria en las corridas restantes. El reprocesamiento se conserva como requerimiento pendiente de definición del cliente. No se ejecutaron operaciones de base de datos, despliegues ni publicaciones por estas decisiones. Detalles: [RUN-08](RUN08_SCOPE_REVIEW.md) y [RUN-14](RUN14_SCOPE_REVIEW.md).
