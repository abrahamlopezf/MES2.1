# TraceFlow MES — QA-02 y QA-01: estado de reconciliación

**Fecha:** 5 de diciembre de 2026  
**Dictamen:** QA-02 parcialmente completada; QA-01 no certificada; MVC-03B/C/D/E no reanudadas.

## Alcance y protección

Se integraron al árbol de trabajo principal los artefactos QA-02 disponibles y se verificaron contra la base `sistema_enterprise_test_disposable`. La comparación de esquemas se generó en transacciones `READ ONLY`. Las migraciones 168–170 no se reaplicaron. No hubo cambios en DEV, QA permanente, UAT o Producción; no hubo commits, cambios al índice ni dependencias nuevas. El repositorio ya contenía numerosos cambios sin confirmar de otras intervenciones, que se conservaron.

## Rankings: reconciliación comprobada

La migración `20261205120000-reconcile-rankings-table.js` y su prueba tienen los mismos SHA-256 en el worktree y en el checkout principal:

- Migración: `6B862529B281B08867C973B58FFF2866AE197CBB379B3E2CB40BEC0A05B08C4F`.
- Prueba de contrato: `C48DA0110E74371B2EEFA899015C791E67B8C5088FB911D961572F2AE7BBE533`.

Una conexión de solo lectura como `traceflow_test_disposable_migrator` verificó instancia, puerto, propietario de base/esquema, privilegios no administrativos, marcador de ambiente e identidad UUID. En `sequelize_meta` aparecen las migraciones 168 (`rankings`), 169 (metadatos de cambio de contraseña) y 170 (protección Master Data). La tabla física `public.rankings` coincide con el contrato: siete columnas, PK `id`, restricciones únicas sobre `name` y `nomenclature`, secuencia propia, FK validada desde `materials.ranking_id` y marcador de propiedad de la migración. La tabla conserva sus cero filas actuales. No se volvió a ejecutar la migración.

Las pruebas contractuales puras de las tres migraciones QA-02 terminaron **15/15 PASS**; rankings, en particular, **7/7 PASS**. Esto verifica sus contratos simulados y el estado físico actual, pero no certifica por sí solo una reconstrucción limpia completa.

## Comparación estructural actual

La matriz inicial de [comparación de esquemas](QA-02-schema-matrix-final.json) se generó antes de la migración #171, con el comparador existente y lecturas `READ ONLY` a los tres perfiles. SHA-256: `0B3C7246491B176E31B38292157A025DA3FF741084F173930F42B9FB17AC2060`. Registró 79 modelos Sequelize y 275 asociaciones. La matriz vigente posterior a #171 está en [QA-02-schema-matrix-post-index-migration.json](QA-02-schema-matrix-post-index-migration.json), SHA-256 `A84025DB5C23B46A171FEA93D3FD67D5D388210F2E19524AE98DFC96E1C11E35`.

| Perfil | Tablas | Columnas | Restricciones | Índices | ENUM | Secuencias | Funciones | Triggers | Migraciones |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| DEV | 90 | 1,243 | 459 | 2,263 | 107 | 83 | 42 | 4 | 163 |
| QA permanente | 90 | 1,247 | 459 | 2,264 | 112 | 83 | 43 | 64 | 164 |
| QA desechable | 93 | 1,283 | 437 | 297 | 114 | 86 | 43 | 64 | 171 |

Diferencias registradas:

- DEV → QA: tablas iguales; 4 columnas, 5 restricciones y 5 ENUM adicionales, un cambio de función y 60 triggers adicionales, junto con diferencias menores de índices y una migración.
- QA → desechable: 4 tablas añadidas y 1 retirada; 37 columnas añadidas, 1 retirada y 94 cambiadas; 35 restricciones añadidas, 57 retiradas y 58 con cantidad/definición distinta; 12 índices añadidos, 1,979 retirados y 1 distinto según comparación por tabla/nombre; 3 ENUM añadidos, 1 retirado y 6 distintos; 3 secuencias y 7 migraciones adicionales.
- Las tablas exclusivas de QA desechable incluyen `_20261028200000_pti_cleanup_backup`, `qr_identity_requests`, `qr_identity_request_items` y `traceflow_test_environment`; `sequelize_data` aparece en QA permanente y no en desechable. No se determinó aún el contrato/consumidor de todos esos objetos.
- Entre las columnas diferentes están `consumption_order_items.lote_id` (nulabilidad), `lotes.folio` (varchar 255 frente a 100), `formulas.cost_index` (nulabilidad) y defaults de timestamps. Son diferencias potencialmente funcionales y no se alteraron.
- La comparación por nombre sobrerrepresenta duplicados históricos de índices: tras #171 reporta 1,979 nombres de índice menos en desechable. La comparación canónica directa encontró 276 firmas compartidas, 11 firmas solo en QA permanente y 13 solo en desechable; QA permanente tiene 1,980 copias excedentes frente a las firmas canónicas. Muchos duplicados históricos usan sufijos `_keyN`. Las diferencias restantes requieren clasificación semántica, especialmente índices globales frente a parciales en catálogos con soft delete; no se deben igualar por conteo.

La matriz confirma divergencias estructurales amplias, pero todavía no distingue exhaustivamente qué diferencias son evolución versionada, seguridad por ambiente, duplicación histórica o contrato funcional. Por eso no se generaron migraciones correctivas masivas ni se afirma que el esquema completo esté reconciliado.

## QA desechable y datos de prueba

- `verifyDisposableTestTarget`: **PASS** después de las suites.
- 30 tablas maestras; 60 triggers de protección; el runtime conserva lectura y no puede escribir en las tablas protegidas, incluida `extrusoras_formulas`.
- Huella sintética actual: 30 tablas, 329 filas, SHA-256 `4cfe982122a1ad611fc7d05913f861eedf4c24d0c72fd25e5238cacfc350c445`. La referencia previa era 328 filas (`7116a89f…f540`); la diferencia es el rol sintético `SUPERVISOR_EXTRUSION` autorizado para pruebas. No se modificaron las otras 29 tablas maestras.
- DEV y QA permanente conservaron la referencia verificada de 30 tablas, 2,972 filas y SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83`.
- Las herramientas existentes de ACL y preparación de actor sintético quedaron en el checkout principal. Las comprobaciones dry-run/aplicación y privilegios mínimos fueron verificadas en QA desechable; no se otorgaron permisos de escritura generales sobre catálogos.
- Tras las suites se comprobó que no quedaron turnos abiertos, colas activas, registros de scrap, cierres de turno ni órdenes Corte/Laminado residuales.

## Pruebas

| Comprobación | Resultado | Alcance |
|---|---|---|
| Contratos migraciones QA-02 | PASS 15/15 | Pruebas puras; rankings 7/7 |
| `dev:check` | PASS | Perfiles y migraciones locales |
| `security:check` | PASS, 0 hallazgos | Escaneo de seguridad del repo |
| `db:verify:local` | PASS | Verificación de DEV |
| `test:integrity` | PASS | Fingerprint protegido de DEV |
| `test:unit` | FAIL 181/184 | Los tres fallos conocidos de rutas Telares → Globo/Laminado siguen presentes |
| ODC FIFO/PP | PASS 1; 5 SKIP | Ejecución transaccional aislada |
| Traslado entre extrusoras | PASS 1; 5 SKIP | Ejecución transaccional aislada |
| Cola/rack/cambio de mezcla | FAIL | `PTI-CINTA-008` no tiene `unit_weight_kg`; el servicio rechaza con `PTI_STANDARD_WEIGHT_REQUIRED` |
| Relevo de turno | FAIL antes de escribir | No existe turno abierto con mezclas activas |
| Corte/Laminado | FAIL antes de escribir | No hay rollo elegible para Laminado |
| E2E Telares | FAIL antes de escribir | No existe BOM activa, no provisional, con los PTI ponderados requeridos ni actores QA completos |
| Residuo operativo posterior | PASS | Contadores relevantes en cero |

La consulta de catálogos confirmó que todos los PTI vigentes de la base desechable tienen `unit_weight_kg` nulo. Las BOM activas y no provisionales no tienen items ponderados; las BOM con items detectadas son provisionales/inactivas. No se asignó un peso ni una receta inventada y no se relajó ninguna validación industrial.

La evidencia anterior de aislamiento **72/72** y guardas **12/12** permanece como evidencia histórica recibida; no se repitió en esta intervención.

## Archivos y estado Git

Checkout principal: rama `main`, HEAD `58bc65eb4c6a9c446472b25befc28607ae19a0cd`; índice sin cambios al revisar. No se creó commit.

Artefactos QA-02 presentes en el árbol principal como cambios sin confirmar:

- `backend/src/database/migrations/20261205120000-reconcile-rankings-table.js` y `backend/src/database/tests/rankingsMigrationContract.test.js`.
- Migraciones/pruebas de metadatos de contraseña y protección Master Data QA-02.
- `backend/src/scripts/configure-disposable-runtime-acl.js` y `backend/src/scripts/prepare-disposable-extrusion-actors.js`.
- `backend/test/extrusionFloor.local.integration.test.js` con fixtures reversibles basados en catálogos existentes.
- Esta matriz y este informe.

Las migraciones/pruebas/scripts nuevos permanecen sin rastrear hasta que el Product Owner consolide los cambios; el test de Extrusión está modificado. No se alteró el índice ni se hizo commit. El repositorio conserva otros cambios preexistentes fuera del alcance.

## Dictamen y compuertas pendientes

**QA-02 PARCIAL; QA-01 NO CERTIFICADA. MVC-03B/C/D/E NO REANUDADAS.** Rankings está reconciliada en QA desechable y las tres migraciones tienen contratos automatizados, pero no se ha demostrado reconstrucción limpia integral ni se han clasificado las diferencias restantes. Cuatro suites industriales de integración no pasaron (una por peso estándar ausente y tres por precondiciones faltantes); no deben reportarse como aprobadas.

Para continuar sin cambiar reglas, hace falta:

1. Fuente aprobada de pesos estándar para los PTI sintéticos de prueba o aprobación explícita de valores de catálogo para QA desechable.
2. BOM de prueba aprobada, activa y no provisional, con sus PTI, consumo por metro, subárea y ruta; no inferir estos parámetros desde nombres.
3. Fixture reversible de turno/mezclas, rollo elegible y actores sintéticos de Telares/Corte que use esos catálogos aprobados.
4. Clasificación por tabla/objeto de las diferencias de esquema restantes, especialmente columnas, constraints, ENUM e índices, contrastando modelos, migraciones y consultas SQL.
5. Tras corregir los fixtures conforme a esos contratos, reconstrucción limpia versionada, restauración reproducible y repetición completa de las seis suites de escritura.

No se eliminó ninguna base histórica. La limpieza de snapshots sigue siendo independiente y condicionada a respaldo y restauración verificados.

## Addendum — migración #171 de índices de fórmulas

La lectura del historial identificó que `20260709080000-create-process-formulas.js` y `20260709080100-create-process-formula-items.js` habían definido los índices `process_formulas.status`, `process_formulas.is_active` y `process_formula_items.material_role`. La migración `20261024160000-restore-extrusion-preparation-schema.js` recreó esas tablas después del retiro histórico, pero no restableció esos tres índices. El comparador y los catálogos físicos de QA desechable confirmaron su ausencia; no había que alterar filas ni reglas.

Se agregó `20261205150000-reconcile-extrusion-preparation-indexes.js`. Preflight comprobó el destino exacto, propietario, marcador, rol migrador y que #171 era la única migración pendiente (170 aplicadas). La migración se aplicó únicamente en `sistema_enterprise_test_disposable`; el registro ahora muestra 171 migraciones. Los tres índices existen con sus definiciones previstas y marcador de propiedad. La reversión solo elimina índices creados por esta migración. Su prueba contractual pasó **6/6** antes y después de aplicarla.

Verificaciones posteriores: `verifyDisposableTestTarget` PASS; huella desechable sin cambio (30 tablas, 329 filas, SHA-256 `4cfe982122a1ad611fc7d05913f861eedf4c24d0c72fd25e5238cacfc350c445`); `test:integrity` PASS en DEV (30 tablas, 2,972 filas, SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83`). QA permanente no recibió conexiones de escritura.

La matriz vigente registra 297 índices y 171 migraciones en QA desechable; los otros perfiles permanecen en 2,263/163 (DEV) y 2,264/164 (QA permanente). QA → desechable ahora marca 12 índices añadidos, 1,979 retirados por nombre y 1 definición cambiada. La comparación canónica explica que muchos nombres `_keyN` de QA son duplicados. Permanecen diferencias estructurales de columnas, constraints y ENUM sin clasificación completa.

La incorporación al checkout principal sigue sin commit ni `git add`; la migración y su prueba están como archivos nuevos sin rastrear. El índice Git permanece intacto. QA-02 sigue parcial y QA-01 no está certificada: faltan datos industriales aprobados para PTI/BOM y tres suites continúan bloqueadas por precondiciones, además del peso estándar PTI ausente.
