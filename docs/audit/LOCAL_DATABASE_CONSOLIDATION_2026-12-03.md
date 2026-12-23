# Consolidación de bases locales TraceFlow

**Fecha:** 3 de diciembre de 2026  
**Alcance:** inventario y referencias de bases en la instancia local PostgreSQL 18.7 (`127.0.0.1:5432`), solo lectura.  
**Dictamen:** no se borró ni modificó ninguna base. No hay base QA desechable en esta instancia.

## Hallazgo de la discrepancia

Las once bases del inventario visual sí están en la instancia configurada. El reporte QA-01 anterior consultó una lista explícita de tres nombres (DEV, QA y el nombre desechable); por eso no enumeró los snapshots históricos. No fue evidencia de una instancia distinta. La enumeración completa muestra además `demo_trazabilidad`, `eca_erp`, `extrusion_roleplay_test` y `orbita`; estas quedan fuera de la limpieza TraceFlow. Los nombres de esas cuatro no aparecen como bases configuradas en el código/documentación revisados.

El catálogo tiene 15 bases no internas. En todas las candidatas listadas el propietario es `postgres`. En las bases antiguas, `datacl` es NULL: los privilegios efectivos de base permiten `CONNECT` y `TEMP` a los roles de runtime y migración por el ACL predeterminado de `PUBLIC`; `CREATE` a nivel de base es falso. Esto no concede acceso a tablas, pero sí permite conexiones cruzadas innecesarias. En las bases protegidas, el ACL explícito niega conexión cruzada DEV↔QA.

## Inventario y clasificación

Los tamaños son bytes observados con `pg_database_size`; pueden variar con actividad de PostgreSQL. Las estimaciones de filas provienen de estadísticas de catálogo y **no son conteos exactos**. El rol de aplicación no puede leer las tablas `sequelize_meta` de los snapshots, por lo que sus migraciones aplicadas y contenidos exactos quedan sin verificar. No se inspeccionaron filas operativas.

| Base | Tamaño aprox. | Tablas / maestras visibles | Conexiones al inventariar | Referencias / evidencia | Clasificación |
|---|---:|---:|---:|---|---|
| `sistema_enterprise` | No medido en esta lectura | 90 / 30 | Activa | DEV; huella protegida | PROTEGIDA |
| `sistema_enterprise_test` | 67,565,247 bytes | 90 / 30 | Activa | QA permanente; huella protegida | PROTEGIDA |
| `sistema_enterprise_codex_test_20261026` | 83,916,479 bytes | 76 / 30 | 0 | Sin referencias en código/documentación permitidos | PENDIENTE DE CONFIRMACIÓN; candidata condicionada a eliminación |
| `sistema_enterprise_ext_e2e_20261109` | 85,530,303 bytes | 86 / 30 | 0 | Mencionada en documentación histórica de E2E y baseline; candidata más completa para evaluar reutilización, aún 4 tablas por debajo de las protegidas | CANDIDATA A REUTILIZACIÓN, no aprobada |
| `sistema_enterprise_extrusion_e2e_20261101` | 63,329,983 bytes | 76 / 30 | 0 | Sin referencias en código/documentación permitidos | PENDIENTE DE CONFIRMACIÓN; candidata condicionada a eliminación |
| `sistema_enterprise_extrusion_e2e_current_20261101` | 84,776,639 bytes | 78 / 30 | 0 | Sin referencias encontradas; el sufijo `current` requiere confirmar su función antes de eliminar | PENDIENTE DE CONFIRMACIÓN |
| `sistema_enterprise_qa_20261026` | 83,752,639 bytes | 76 / 30 | 0 | Referencia histórica en `docs/engineering-readiness/00_BASELINE.md` | PENDIENTE DE CONFIRMACIÓN; candidata condicionada a eliminación |
| `sistema_enterprise_test_20261026` | 84,235,967 bytes | 76 / 30 | 0 | Sin referencias en código/documentación permitidos | PENDIENTE DE CONFIRMACIÓN; candidata condicionada a eliminación |
| `telares_integrity_test` | 63,354,559 bytes | 76 / 30 | 0 | Referencia ejecutable en `backend/src/scripts/test-warehouse-to-telares-integrity.js`; el script escribe datos | ACTIVA Y NECESARIA hasta migrar ese consumidor |
| `traceflow_extrusion_integrity_test` | 40,952,335 bytes | No verificable con el rol actual | 0 | Referencia histórica en baseline; el runtime no tiene `USAGE` en `public` | PENDIENTE DE CONFIRMACIÓN |
| `traceflow_migration_audit_20261028` | 14,907,071 bytes | 72 / 28 maestras presentes | 0 | Sin referencias en el código/documentación revisados; conserva un snapshot de auditoría parcial | PENDIENTE DE CONFIRMACIÓN; conservar hasta validar su valor de recuperación |

La presencia de los nombres de 30 tablas maestras en los snapshots no confirma sus filas ni su huella. `traceflow_migration_audit_20261028` solo presenta 28 de 30. Las cifras de filas estimadas varían y no deben usarse para certificar contenido.

### Otras bases del catálogo, fuera de alcance

`demo_trazabilidad`, `eca_erp`, `extrusion_roleplay_test` y `orbita`. No se inspeccionaron sus esquemas o datos ni se midió su tamaño; no se recomienda alterarlas. `orbita` solo tuvo una coincidencia textual parcial dentro de `exorbitant` en un mensaje de lockfile, no una configuración de base.

## Dependencias y riesgos de prueba

- `backend/src/scripts/test-warehouse-to-telares-integrity.js` referencia directamente `telares_integrity_test`; ejecuta operaciones que crean órdenes, BOM, producción, transferencia, corridas y genealogía. La base no debe eliminarse hasta redirigir y verificar ese script.
- `backend/src/scripts/test-odc-fifo-fulfillment.js` crea y surte una ODC con movimientos y QR WIP, pero su guardia solo verifica que el nombre contenga `test`; no hace rollback/limpieza. Su ejemplo permite apuntar a QA permanente. No ejecutarlo contra DEV o QA permanente.
- `backend/src/scripts/run-local-integration.js` usa `DB_TEST_NAME` y cae por defecto en `sistema_enterprise_test`; habilita seis suites locales. Aunque algunas aíslan fixtures con rollback, el destino predeterminado no cumple la política solicitada para pruebas con escrituras.
- `sistema_enterprise_ext_e2e_20261109` aparece en documentación con procedimientos E2E históricos en otro perfil/puerto; esas referencias son documentación, no configuración activa del runtime.

Estos runners deben quedar bloqueados para escrituras hasta que usen la identidad QA desechable exacta y la verifiquen antes de mutar. La base desechable y sus roles todavía no aparecen en esta instancia.

## Respaldos, recuperación y espacio

No existe respaldo verificado de ninguna candidata. Los dumps locales existentes corresponden a DEV/QA protegidas y están en `backend/tmp`, dentro del repositorio aunque el directorio esté ignorado por Git. Se corrigió el destino predeterminado de `db:backup:local` a `%USERPROFILE%/AppData/Local/TraceFlow/db-backups`; solo se verificó sintaxis y no se ejecutó `pg_dump`. No se generó ni restauró ningún dump durante esta auditoría. Por tanto, **ninguna candidata está hoy en estado OBSOLETA Y ELIMINABLE**.

### Lista recomendada para eliminación, sujeta a compuertas

1. `sistema_enterprise_codex_test_20261026` — 83,916,479 bytes; sin referencias localizadas; dependencia ejecutable no encontrada.
2. `sistema_enterprise_extrusion_e2e_20261101` — 63,329,983 bytes; sin referencias localizadas.
3. `sistema_enterprise_qa_20261026` — 83,752,639 bytes; solo referencia de baseline histórica.
4. `sistema_enterprise_test_20261026` — 84,235,967 bytes; sin referencias localizadas.

**Espacio potencial:** aproximadamente 315 MB, antes de verificar respaldo/restauración y sin considerar archivos compartidos/WAL. La lista es una recomendación condicionada, no una certificación de obsolescencia. Riesgo actual: medio-alto, porque el runtime no puede verificar sus filas, migraciones o recuperación.

No incluyo en la lista `sistema_enterprise_extrusion_e2e_current_20261101` (función no aclarada), `sistema_enterprise_ext_e2e_20261109` (candidata a reutilización y evidencia histórica), `telares_integrity_test` (consumidor ejecutable) ni los dos snapshots `traceflow_*` (contenido/valor de recuperación no verificados).

Antes de cada futura eliminación se requiere un dump `pg_dump -Fc` guardado fuera del repositorio, verificación `pg_restore --list`, restauración comprobada en un destino aislado autorizado, SHA-256, propietario/ACL, dependencias y cero conexiones activas. La cuenta de aplicación actual no puede completar esas operaciones sobre los candidatos. No usar `DROP DATABASE FORCE` ni terminar conexiones.

## Master Data y estado de QA-01

DEV y QA permanente se midieron antes y después de esta revisión: ambos mantienen 2,972 registros maestros en 30 tablas y SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83`. No hubo DDL/DML ni cambio de ACL.

QA-01 continúa bloqueada: no existen `sistema_enterprise_test_disposable` ni sus roles. No se puede retomar MVC-03B/C/D/E. PostgreSQL 18 nativo y las herramientas existentes son suficientes; no se requieren herramientas ni dependencias nuevas.

## Política permanente aplicada

Se añadió la política de ciclo de vida PostgreSQL local a `AGENTS.md` y `.agents/AGENTS.md`: bases canónicas, prohibición de una base por corrida, destino desechable para escrituras, identidad comprobada, separación de roles, respaldos externos al repo y compuertas de autorización/recuperación antes de borrar.

## Autorización pendiente

La única lista que recomiendo someter a autorización global de eliminación —**solo después** de completar y verificar los respaldos y las restauraciones aisladas— es la de las cuatro bases enumeradas arriba. Ninguna fue borrada en esta intervención. El script administrativo de solo lectura adjunto permite al Product Owner obtener inventario privilegiado, migraciones, propietario y permisos sin ejecutar DDL/DML.
## Actualización 2026-12-04 — recuperación e integración

### Entorno recuperado

- Proyecto principal usado para validaciones: `C:\Users\maicr\OneDrive\Desktop\Demo`; worktree aislado: `C:\Users\maicr\.codex\worktrees\mvc-audit-phase1\Demo`. HEAD de ambos al inicio: `58bc65eb4c6a9c446472b25befc28607ae19a0cd`; principal en `main`; índice limpio.
- El worktree no tenía `.env` ni `node_modules`; no se copiaron archivos ignorados ni credenciales. En el principal sí están la configuración local y las dependencias ya declaradas. No se instalaron herramientas ni paquetes.
- PostgreSQL no falta: PostgreSQL, `psql`, `pg_dump`, `pg_restore` y `pg_isready` son versión 18.7 en `C:\Program Files\PostgreSQL\18\bin`; esa ruta no está en el `PATH` del proceso. Las verificaciones se hicieron con rutas absolutas y `127.0.0.1:5432`; el servidor acepta conexiones. No se reinstaló ni reinició el servicio.
- El resultado previo 84/91 del worktree se explica por seis fallos de carga de dependencias (`pg`, `sequelize` y `qrcode`) al faltar `node_modules`, más una falla de Telares. Son siete fallos; el conteo sí cierra. No es comparable con el principal, cuya línea base fue 164/167.

### Guardas integradas

- Se revisó el parche específico y `git apply --check` pasó contra el árbol principal actual antes de integrarlo. Se aplicaron 28 archivos: configuración de dbGuard y Sequelize, runner de integración, guardas previas a mutaciones de ODC/Extrusión/Telares/Globo/Laminado, endpoint local de identidad QA y pruebas. El parche final contiene 423 inserciones y 51 eliminaciones.
- El perfil desechable exige nombre exacto, `127.0.0.1:5432`, rol runtime exacto, UUID de instancia y coincidencia con el marcador leído de PostgreSQL; comprueba owner, flags y memberships, `CONNECT` efectivo de DEV/QA/migrador, privilegios PUBLIC y escrituras sobre las 30 tablas maestras, incluida `extrusoras_formulas`. El endpoint `/api/health/test-target` responde solo en socket loopback y perfil test/disposable y no devuelve credenciales.
- Los runners de escritura ahora fallan cerrados antes de mutar si no verifican el destino desechable. La integración es opt-in: sin flags de mutación, el runner terminó con 6 suites SKIP y 0 fallos. Se añadió una prohibición de Sequelize CLI en `APP_ENV=test` cuando el perfil no es disposable; la prueba de carga demuestra que QA permanente se rechaza antes de cargar credenciales del migrador.
- La configuración de migración desechable se validó en un proceso aislado con marcadores de credenciales ficticios, sin conexión. El `backend/.env.disposable.local.example` es plantilla; `backend/.env.disposable.local` no existe y `.env.*` está ignorado por Git.
- `AGENTS.md` y `.agents/AGENTS.md` se ajustaron puntualmente para quitar la autorización contradictoria de escrituras en QA permanente y describir la guarda. Se preservó el resto de su contenido concurrente.
- Respaldo previo a la integración: `%LOCALAPPDATA%\TraceFlow\recovery\qa01-guards-20261204-182219\RECOVERY_MANIFEST.json`; contiene hashes SHA-256 y estado inicial. Se creó respaldo incremental de los dos archivos del bloqueo CLI en `POST_BASE_PRE_CLI_GUARD`. El índice Git permanece limpio; no hubo commit.

### Validación comparable

| Verificación | Antes | Después |
| --- | --- | --- |
| `npm run test:unit` | 164/167; 3 fallos de Telares | 166/169; los mismos 3 fallos; 2 pruebas nuevas de guardas aprobaron |
| `node --test test/envIsolationGuard.test.js` | — | 12/12 aprobadas |
| `npm run security:check` | 0 hallazgos | 0 hallazgos; 13,338 archivos inspeccionados |
| `npm run dev:check` | — | PASS; DEV/QA locales, aislamiento, migraciones y paridad Master Data |
| `npm run db:verify:local` | — | PASS; solo lecturas; 641 materiales activos |
| `npm run test:integrity` | — | PASS; DEV: 30 tablas, 2,972 filas, SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83` |

Las tres fallas preexistentes siguen en `test/telares.production-rules.test.js` y `test/telares.rules.test.js` (restricciones de rutas hacia Globo/Laminado). No se modificaron reglas industriales ni pruebas para ocultarlas. `dev:check` volvió a leer DEV y QA permanente; la huella quedó idéntica antes/después.

### PostgreSQL, QA-01 y eliminación de candidatas

- La consulta dirigida desde el rol local confirmó que el destino `sistema_enterprise_test_disposable` y los roles `traceflow_test_disposable_app` / `traceflow_test_disposable_migrator` no existen. Las otras 11 bases TraceFlow consultadas continúan presentes y sus owners reportados son `postgres`.
- Los roles de aplicación existentes no tienen `SUPERUSER`, `CREATEDB` ni `CREATEROLE`. `traceflow_app_local` no tiene CONNECT a QA permanente y `traceflow_app_test` no tiene CONNECT a DEV; ambos sí tienen CONNECT efectivo a varios snapshots de pruebas. La causa ACL/PUBLIC no se atribuye sin la sesión administrativa. No se revocó ningún permiso.
- El intento no interactivo de autenticación administrativa con `psql -w` terminó en `fe_sendauth: no password supplied`. No se buscó, cambió ni expuso ninguna contraseña. `.env.migrator.local` existe, pero no es una sesión administrativa; no se leyó su contenido.
- No se creó la base, no se ejecutaron migraciones, no se generaron fixtures, no se hicieron escrituras PostgreSQL, no se generaron dumps y no se eliminó ninguna base. Las cuatro candidatas autorizadas siguen sin respaldo ni restauración comprobada; por tanto, se conservaron.
- DEV y QA permanente mantienen 2,972 filas maestras / 30 tablas y el SHA-256 histórico `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83`. No hubo DDL/DML ni cambio de permisos.

### Acción administrativa necesaria

El único bloqueo externo es autenticar localmente como administrador PostgreSQL. En PowerShell, introducir la contraseña solo en el prompt local:

```powershell
& 'C:\Program Files\PostgreSQL\18\bin\psql.exe' -X -h 127.0.0.1 -p 5432 -U postgres -d postgres -W
```

En `postgres=#`, ejecutar el inventario existente, de solo lectura:

```psql
\i 'C:/Users/maicr/OneDrive/Desktop/Demo/docs/audit/LOCAL_DATABASE_CONSOLIDATION_ADMIN_AUDIT.psql'
```

Después de ejecutar el inventario, aprovisionar solo la base canónica autorizada con este procedimiento. Las contraseñas se establecen interactivamente mediante `\password`; no se escriben en el script ni se comparten:

```psql
CREATE ROLE traceflow_test_disposable_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
\password traceflow_test_disposable_migrator
CREATE ROLE traceflow_test_disposable_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
\password traceflow_test_disposable_app
CREATE DATABASE sistema_enterprise_test_disposable OWNER traceflow_test_disposable_migrator TEMPLATE template0 ENCODING 'UTF8';
REVOKE CONNECT, TEMPORARY ON DATABASE sistema_enterprise_test_disposable FROM PUBLIC;
GRANT CONNECT ON DATABASE sistema_enterprise_test_disposable TO traceflow_test_disposable_migrator, traceflow_test_disposable_app;
\connect sistema_enterprise_test_disposable
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO traceflow_test_disposable_migrator;
GRANT USAGE ON SCHEMA public TO traceflow_test_disposable_app;
CREATE TABLE public.traceflow_test_environment (marker_key text PRIMARY KEY, marker_value text NOT NULL);
ALTER TABLE public.traceflow_test_environment OWNER TO traceflow_test_disposable_migrator;
REVOKE ALL ON TABLE public.traceflow_test_environment FROM PUBLIC;
GRANT SELECT ON TABLE public.traceflow_test_environment TO traceflow_test_disposable_app;
\set qa_instance_id 'PEGAR_UUID_GENERADO_LOCALMENTE'
INSERT INTO public.traceflow_test_environment (marker_key, marker_value) VALUES
  ('profile', 'traceflow-qa-disposable-v1'),
  ('instance_id', :'qa_instance_id');
```

Antes de ese bloque, generar un UUID local en otra consola PowerShell: `[guid]::NewGuid().ToString()`. Usar el mismo valor en `\set qa_instance_id` y `DB_TEST_INSTANCE_ID` dentro de `backend/.env.disposable.local`. Copiar `backend/.env.disposable.local.example` a ese nombre local ignorado por Git y completar allí los dos secretos nuevos. Para el proceso de pruebas, establecer `APP_ENV=test`, `NODE_ENV=test` y `DB_TEST_PROFILE=disposable` en la sesión PowerShell para que la configuración lea ese archivo. No ejecutar migraciones todavía: primero confirmaré la identidad, privilegios y guardas.

El runtime queda sin permisos DDL, TEMP ni DML general. No conceder permisos mediante `GRANT ALL`, `ON ALL TABLES` o privilegios por defecto; después de migrar se autorizarán únicamente las tablas operativas que requieran las pruebas, siempre excluyendo las 30 maestras.

Al disponer del destino configurado continuaré con migraciones, ACL mínimas, fixtures sintéticos, huella desechable, pruebas de escritura/commit/rollback/concurrencia, respaldo/restauración y ODC. Hasta completar esas compuertas, QA-01 y MVC-03B/C/D/E siguen bloqueadas. MVC-04 no se inició.
## Actualización 2026-12-04 — Revalidación del aprovisionamiento QA-01

### Hechos comprobados en la instancia local

- Desde `sistema_enterprise`, conectado como `traceflow_app_local`, la instancia respondió PostgreSQL 18.7 en `127.0.0.1:5432`; `system_identifier` coincide con `7613877304938191132`.
- `sistema_enterprise_test_disposable` existe y pertenece a `traceflow_test_disposable_migrator`. La ACL efectiva de esa base muestra `CONNECT` y `TEMPORARY` para el migrador, `CONNECT` para el runtime y ninguna entrada para `PUBLIC`.
- Los roles runtime y migrador tienen LOGIN y no tienen SUPERUSER, CREATEDB, CREATEROLE, REPLICATION ni BYPASSRLS. La consulta de membresías no encontró roles heredados.
- `has_database_privilege` confirma que ambos roles no tienen CONNECT SQL a DEV ni a QA permanente. Sí lo tienen a snapshots locales, otras bases TraceFlow y bases fuera del alcance TraceFlow. No se atribuye el origen a PUBLIC sin inspeccionar cada ACL administrativa.
- El propietario y el comentario de la base coinciden con el destino QA desechable previsto. El comentario se registró solo como dato descriptivo, no como control de seguridad.
- El intento de leer `pg_hba_file_rules` desde el rol de aplicación fue rechazado con SQLSTATE `42501`; no se modificó `pg_hba.conf`. Según la evidencia aportada por el Product Owner, el archivo tiene 11 reglas sin errores y se probaron runtime→`orbita` y migrador→`eca_erp` con rechazo explícito de HBA. Las demás combinaciones aún requieren intentos reales con ambos roles.
- El worktree principal tiene 167 archivos de migración vigentes. No se ejecutaron migraciones en esta actualización.

### Configuración local y compuertas pendientes

- `backend/.env.disposable.local` no existía. Se creó desde `backend/.env.disposable.local.example` después de verificar que Git lo ignora mediante `.gitignore` (`.env.*`). Solo contiene placeholders; no contiene credenciales reales.
- El Product Owner debe completar localmente `DB_TEST_PASSWORD`, `DB_TEST_INSTANCE_ID` y `TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD`. `DB_TEST_USER` y `TRACEFLOW_DISPOSABLE_MIGRATOR_USER` ya están fijados por la plantilla a los roles desechables previstos. No compartir valores en chat.
- Falta conectar con esos roles para verificar el propietario y ACL del esquema `public`, permisos runtime/migrador, tabla y UUID marcador, huella independiente, permisos de tablas/secuencias y los rechazos efectivos de HBA para todas las bases. Sin esas comprobaciones no se ejecutarán migraciones, fixtures ni suites de escritura.
- La matriz SQL indica CONNECT heredado a varias bases. No se modificaron permisos ni reglas HBA de DEV, QA permanente, snapshots u otros proyectos. La verificación de HBA que falta es de conectividad efectiva; no se asumirá que `has_database_privilege` equivale a conexión posible.

### Baseline de esta intervención

- `test:unit`: 166/169; siguen los tres fallos conocidos en `test/telares.production-rules.test.js` y `test/telares.rules.test.js` sobre rutas a Globo/Laminado.
- `node --test test/envIsolationGuard.test.js`: 12/12 aprobadas.
- `security:check`: 13,338 archivos, 0 hallazgos.
- `dev:check`: PASS; DEV y QA permanente conectan a sus bases locales, 163/164 migraciones aplicadas, Master Data igual en ambos ambientes.
- `db:verify:local`: PASS, 641 materiales activos.
- `test:integrity`: PASS; DEV con 30 tablas maestras, 2,972 registros y SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83`.
- Las tres bases protegidas permanecieron sin escrituras. No hubo DDL/DML, dumps, restauraciones, eliminaciones ni cambios de ACL. Índice Git limpio; se preservaron las modificaciones concurrentes existentes.

### Dictamen

QA-01 permanece **BLOQUEADA PARA CERTIFICACIÓN** hasta que el archivo local tenga el runtime, migrador y UUID válidos y se puedan ejecutar las comprobaciones contra la base desechable. Las operaciones ODC y las seis suites de escritura no se iniciaron. MVC-03B/C/D/E no se reanudaron; MVC-04 no se inició. No se requiere otro aprovisionamiento administrativo de la base o roles.

## Actualización 2026-12-04 — autenticación y matriz HBA

- `backend/.env.disposable.local` se carga con `APP_ENV=test`, `NODE_ENV=test`, perfil `disposable`, host `127.0.0.1:5432`, base y roles esperados. El archivo está excluido de Git. Los valores de password están presentes y el parser no los truncó; no se imprimieron ni copiaron. PostgreSQL rechazó ambos con SQLSTATE `28P01` al intentar autenticar contra la base desechable. No se ejecutaron operaciones con esos valores.
- `DB_TEST_INSTANCE_ID` no tiene el formato UUID exigido por `dbGuard.js`. La guarda espera una tabla `public.traceflow_test_environment` con las filas `profile=traceflow-qa-disposable-v1` e `instance_id=<UUID>` y compara el UUID configurado con el almacenado. El `system_identifier` de PostgreSQL es una identidad distinta. No fue posible leer la tabla marcador porque ninguno de los dos roles pudo autenticarse; por tanto, no se presume que esté ausente ni se generó otro UUID.
- Matriz efectiva HBA: **72/72** rechazos explícitos con SQLSTATE `28000` y referencia a `pg_hba.conf`: ambos roles × IPv4/IPv6 × 18 bases no autorizadas (16 bases no-template del inventario y `template0`/`template1`). Ningún intento conectó ni quedó en error de contraseña. Las credenciales inválidas no impidieron esta verificación porque HBA rechazó antes del intercambio de contraseña.
- No se cambiaron ACL, `pg_hba.conf`, contraseñas, DEV, QA permanente ni bases de otros proyectos. No se ejecutaron migraciones, fixtures, escrituras, dumps/restauraciones ni eliminaciones.
- Se conserva el baseline de esta intervención: unitarias 166/169 con los tres fallos preexistentes de Telares; guardas 12/12; `dev:check`, `db:verify:local`, `test:integrity` y `security:check` aprobados. La última ejecución del escáner cubrió 13,339 archivos y encontró cero hallazgos. Master Data permanece en 2,972 registros / 30 tablas con su SHA-256 esperado.

### Dictamen actualizado

La conectividad hacia todos los destinos no autorizados está **verificada por HBA** en IPv4 e IPv6. QA-01 continúa **no certificada**: ambos logins autorizados al destino fallan con `28P01`, el UUID local no es válido y no se pudo comprobar el marcador, permisos del esquema `public`, migraciones, privilegios operativos, respaldo/restauración ni ODC. La siguiente acción necesaria es corregir localmente la correspondencia entre los passwords del archivo ignorado y los passwords vigentes de los roles, y dejar el UUID en su estado de plantilla hasta que el marcador pueda leerse. No enviar esos valores al chat. MVC-03B/C/D/E no se reanudaron; MVC-04 no se inició.

## Actualización 2026-12-04 — reanudación en la compuerta de autenticación

- La plantilla local está cargada y Git ignora `backend/.env.disposable.local`. `.env.local` no existe; `.env.test` sí existe, pero `env.js` y `sequelize-cli.config.js` llaman a `dotenv.config()` sin seleccionar ese archivo. No hay `NODE_OPTIONS` ni `DOTENV_CONFIG_PATH` que precargue otro archivo.
- Precedencia verificada: `.env` se carga primero; si `DB_TEST_PROFILE=disposable` ya está presente al iniciar el proceso, `.env.disposable.local` se carga después con `override: true`. Por ello los comandos de perfil desechable deben iniciar con `APP_ENV=test`, `NODE_ENV=test` y `DB_TEST_PROFILE=disposable` definidos en el proceso. La configuración Sequelize toma runtime desde `DB_TEST_USER`/`DB_TEST_PASSWORD`; CLI selecciona `TRACEFLOW_DISPOSABLE_MIGRATOR_USER`/`TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD`. El archivo `.env.migrator.local` se carga después sin override y no sustituye las claves desechables ya cargadas.
- Las comprobaciones directas de autenticación contra `sistema_enterprise_test_disposable` devolvieron `28P01` para runtime y migrador. Son rechazos de contraseña, no de HBA. Las variables están presentes y dotenv no truncó sus valores. No se imprimieron ni reprodujeron secretos.
- `DB_TEST_INSTANCE_ID` no es un UUID válido según el formato exigido por `dbGuard`. No se consultó el marcador ni se generó otro UUID: las autenticaciones fallidas impiden leerlo o realizar el aprovisionamiento autorizado mediante migrador. No se llamó a `verifyDisposableTestTarget` ni al CLI con un marcador inventado.
- Se conserva como evidencia independiente la matriz anterior de HBA: 72/72 rechazos explícitos en 18 destinos no autorizados para ambos roles por IPv4 e IPv6. No se repitió ni alteró `pg_hba.conf`.
- No se ejecutaron migraciones, cambios de ACL, creación del marcador, fixtures, operaciones de escritura, respaldos, restauraciones ni pruebas ODC. No se modificaron código, roles ni bases protegidas; el índice Git permanece limpio.

### Siguiente compuerta

QA-01 sigue bloqueada exclusivamente por la autenticación directa de ambos roles y el UUID aún no configurado. El Product Owner debe corregir localmente `DB_TEST_PASSWORD` y `TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD` para que coincidan con las contraseñas vigentes de los roles. No enviar sus valores. Una vez que ambas conexiones directas pasen, se podrá leer y reutilizar el UUID marcador existente o aprovisionarlo mediante el migrador si falta, y continuar con las validaciones.
