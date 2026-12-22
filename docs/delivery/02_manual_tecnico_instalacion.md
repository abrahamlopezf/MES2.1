# Manual técnico e instalación — TraceFlow MES

**Estado:** procedimiento de preparación, no constituye autorización de liberación. El checkout debe ser el SHA certificado por Codex 01. No contiene secretos; no se ejecutaron migraciones ni cargas.

## Arquitectura y requisitos

- Backend: Node.js + Express + Sequelize en `backend/`.
- Frontend: React + Vite en `frontend/`.
- Base: PostgreSQL 18.
- Para igualar CI: Node.js 22; los `package.json` no declaran `engines`, así que confirmar compatibilidad final con el candidato certificado.
- Perfiles explícitos: `APP_ENV=local|test|uat|production`. `NODE_ENV=production` por sí solo no identifica el ambiente.

## Instalación LOCAL

Desde PowerShell, en la raíz del repositorio:

```powershell
npm ci --prefix backend
npm ci --prefix frontend
```

Configurar archivos locales ignorados por Git desde los ejemplos existentes. Como mínimo, el backend local debe usar `APP_ENV=local`, la base `sistema_enterprise` en loopback `127.0.0.1:5432` y variables de autenticación configuradas localmente. No copiar cadenas de UTA ni Producción. No colocar valores reales en este manual.

Verificar identidad local antes de operar:

```powershell
npm --prefix backend run dev:check
npm --prefix backend run db:verify:local
```

`db:verify:local` no es sustituto de un respaldo y debe terminar correctamente antes de cambios de datos autorizados. No se afirma verificación de base local en esta sesión.

## Arranque local

Terminal 1 — backend:

```powershell
npm --prefix backend run dev
```

Terminal 2 — frontend:

```powershell
npm --prefix frontend run dev
```

El frontend Vite local escucha en `127.0.0.1:5173`; el backend usa `PORT` o fallback local `4000`. El health check definido en Express es `/health`.

`npm --prefix backend start` ejecuta `node src/server.js`; el script de arranque espera una conexión de base, pero no invoca `db:migrate`, seeders ni fixtures. Mantener migraciones y carga de catálogos como procedimientos separados y autorizados.

## Variables por ambiente

### Backend

Plantillas existentes: `backend/.env.uat.example` y `backend/.env.production.example`.

Variables: `APP_ENV`, `NODE_ENV`, `PORT`, `TZ`, `TIMEZONE`, `TIMEZONE_STANDARD_CODE`, `UTC_OFFSET`, `CLIENT_URL`, `DATABASE_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `QR_ENCRYPTION_KEY`. Para UTA puede aplicar `QR_LEGACY_DECRYPTION_KEY`. `MIGRATOR_DATABASE_URL` pertenece solo al proceso de migración y nunca al servicio web/runtime.

En UTA y Producción, separar conexiones y secretos por proyecto. La conexión runtime debe usar rol de mínimo privilegio; la conexión del migrador debe usar usuario separado, endpoint directo y `sslmode=verify-full`. El backend valida `APP_ENV`, host, nombre de base y rol. No desactivar `dbGuard.js`.

### Frontend

Plantillas existentes en `frontend/.env.uat.example` y `frontend/.env.production.example`:

- `VITE_ENV`: `local`, `uat` o `production` según el destino.
- `VITE_API_URL`: URL pública HTTPS de API con `/api` en ambientes remotos.
- `VITE_ENABLE_MOCKING=false` para aceptación/producción.

Todo `VITE_*` se incorpora al bundle visible al navegador. Nunca guardar JWT, URL de PostgreSQL, QR encryption key, correo secreto u otra credencial en estas variables.

## Migraciones y datos

Comando versionado existente:

```powershell
npm --prefix backend run db:migrate
```

No ejecutarlo al arrancar el API. En un ambiente remoto requiere autorización de liberación, `APP_ENV` concordante, `DATABASE_URL`, `MIGRATOR_DATABASE_URL` directa con usuario distinto, y variables de destino esperadas en el GitHub Environment. Se ejecuta desde un único runner/control manual; no desde varias instancias del API.

Lista de migraciones del candidato documentada por Codex 01: obligatorias, sujetas al dictamen final del candidato: `20261205120000-reconcile-rankings-table.js`, `20261205130000-reconcile-user-password-change-metadata.js`, `20261206120000-reconcile-aggregate-inventory-legacy-columns.js`, `20261206130000-enforce-aggregate-inventory-material-uniqueness.js`. Opcional: `20261205150000-reconcile-extrusion-preparation-indexes.js`. Mantener bloqueadas las migraciones de perfiles RBAC de Almacén y de inicialización/reconciliación RBAC Supervisor Extrusión hasta resolución funcional. `20261205140000-protect-disposable-master-data.js` es exclusiva de QA y el workflow la excluye. No establecer una lista productiva hasta que Codex 01 confirme el SHA certificado.

No usar `db:seed`, `db:seed:catalog` ni fixtures como mecanismo de inicialización productiva sin clasificar explícitamente cada seeder y obtener aprobación. La matriz, el libro de resolución, el snapshot y el paquete candidato contienen información industrial confidencial y permanecen fuera del repositorio, bajo `%LOCALAPPDATA%\TraceFlow\go-live-delivery-20261211`; no copiarlos a documentación pública. No se reconecta a UTA.

### Importador de catálogo de materiales

El CLI requiere un arreglo JSON normalizado; no acepta directamente el paquete de conciliación. El archivo privado `catalog-import-input-20261212.NOT_AUTHORIZED.json` se preparó para el contrato actual con 1,077 filas: deja fuera seis excepciones de identidad y dos filas sin clasificación autorizada. Los IDs históricos no se copian al destino. La entrada y el candidato de referencias permanecen privados y no autorizados para carga.

El CLI de dry-run consulta PostgreSQL para capturar identidad y snapshot actuales y luego planifica sin escribir. No es offline ni acepta un snapshot JSON como sustituto. Ejecutarlo únicamente cuando Codex 01 confirme el checkpoint del importador y el destino local haya pasado la guarda de identidad. No apuntar a UTA ni Producción para esta validación. Comando preparado para LOCAL:

```powershell
Set-Location backend
$report = Join-Path $env:LOCALAPPDATA ("TraceFlow\go-live-delivery-20261211\catalog-dry-run-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".json")
node src/scripts/importMaterialCatalog.js `
  --input "$env:LOCALAPPDATA\TraceFlow\go-live-delivery-20261211\catalog-import-input-20261212.NOT_AUTHORIZED.json" `
  --report $report
```

El comando queda retenido hasta el checkpoint y la validación de destino; la entrada ya existe. El CLI registra SHA-256 de entrada, snapshot e importador, identidad/ambiente/base y `applied=false`. El reporte debe revisarse por conflictos, advertencias e idempotencia. La cobertura fuente de 1,091 filas se reconcilia con las filas importables y las excepciones separadas; no se describe como 1,091 filas cargables.

Requiere que el perfil y conexión existentes identifiquen el destino de forma inequívoca. UTA/Producción requieren las variables no secretas `DATABASE_EXPECTED_APP_ENV`, `DATABASE_EXPECTED_HOST` y `DATABASE_EXPECTED_NAME`, además de runtime con TLS validado. Los secretos de conexión se obtienen solo del gestor aprobado; nunca se copian a la consola, Git o al reporte.

El importador rechaza el lote ante conflictos obligatorios, no debe fusionar por clave sola, y no desactiva materiales vigentes ausentes. `sourceLocation` es evidencia documental y no se convierte en `default_location_id`: siete valores aún necesitan nombre y área aprobados. Tipos y marcas se vinculan solo a referencias activas inequívocas; candidatos nuevos se derivan de valores explícitos del Excel y requieren comprobar colisiones del catálogo destino. N/A, vacíos y referencias inactivas no se crean/reactivan automáticamente. No ejecutar `--apply` hasta resolver bloqueantes, obtener dry-run del destino final, aprobación expresa y respaldo recuperable.

La carga productiva no usa la credencial runtime ni `MIGRATOR_DATABASE_URL`: requiere `CATALOG_IMPORT_DATABASE_URL` directo al mismo proyecto/base TLS y `CATALOG_IMPORT_EXPECTED_USER` como identidad no secreta. El rol debe ser distinto de runtime y migrador, sin superusuario, propiedad, membresías, DDL, DELETE/TRUNCATE ni escrituras fuera de `materials`/`material_codes`; el CLI verifica estos privilegios antes de aplicar. También exige `CATALOG_IMPORT_APPLY_ENABLED=true`, `CATALOG_IMPORT_PRODUCTION_APPROVED=true`, y que `--approval-ref` coincida con `CATALOG_IMPORT_APPROVAL_REF`. Nunca aplicar en LOCAL, UTA o DEV.

Validación actual: la entrada privada normalizada registrada contiene 1,077 filas; su validación estructural no consulta PostgreSQL ni valida relaciones contra el destino. El gate industrial de solo lectura verificó identidad/instancia/marcador/owner, aislamiento de destinos QA y las 60 guardas el 13-dic. El fingerprint íntegro aún falla por la diferencia `subareas.code`/`nomenclature`; por eso el CLI de dry-run conectado no se ejecutó. No se consultó Neon Producción ni se ejecutaron escrituras.

Orden de inicialización: (1) verificar identidad exacta y respaldo; (2) migraciones aprobadas por lista permitida; (3) áreas y subáreas aprobadas (Laminado y Liner/Globo son dos procesos; Liner/Globo uno); (4) roles/permisos aprobados; (5) tipos, marcas, unidades y localidades con relación aprobada; (6) familias activas autorizadas; (7) materiales; (8) máquinas, PTI/especificaciones, fórmulas/BOM/rutas aprobadas; (9) usuarios autorizados, con credenciales nuevas entregadas privadamente. No incluir inventario, operaciones, QR usados, históricos UTA ni cuentas QA. Existencias físicas proceden únicamente de conteo firmado de Interplas; no inferir cero ni copiar saldos de Excel/UTA.

### Cuentas productivas autorizadas

El padrón privado tiene 12 cuentas aprobadas para provisión después del gate y seis diferidas. La aprobación no crea las cuentas ni sustituye el nombre legal/correo corporativo de cada persona. Mantener los accesos fuera de este manual; entregar credenciales por un canal corporativo de un solo uso, únicas por cuenta y separadas de UTA, QA y LOCAL. Activar `must_change_password=true`; la interfaz muestra `ForceChangePasswordModal` cuando ese indicador es verdadero y `POST /auth/change-password` lo desactiva después del cambio.

El servicio conserva el username explícito; solo lo deriva del nombre cuando no se envía uno. Genera contraseñas temporales con `node:crypto`, las devuelve una sola vez al administrador creador y bloquea las demás operaciones hasta el cambio obligatorio, con excepción de cierre de sesión y lectura del usuario actual. La prueba E2E preparada verifica username, cambio forzado y desactivación, pero no se ejecutó porque muta usuarios. No aprovisionar cuentas hasta completar la validación QA y recibir la autorización de liberación. La migración `20261025000000-enhance-telares-spec-wip-rolls.js` aún requiere instalarse desde cero en QA desechable compatible para confirmar que no crea cuentas sintéticas; no modificarla ni ejecutarla en Producción.

Los perfiles previstos son `ADMIN_GENERAL` global, `ADMIN_ALM` limitado a Almacén, `WAREHOUSEMAN` operativo, `ADMIN_EXT` área Extrusión, `SUPERVISOR_EXTRUSION`, `SUPERVISOR_TELARES` y `OPERADOR_TELARES`. Verificar `role_permissions` efectivos solo sobre el candidato limpio después de aplicar migraciones/seeders aprobados. Los global admins y el admin de Almacén pueden administrar usuarios desde la UI según el servicio y las rutas; no certificarlo hasta probar con esos roles. Extrusión permanece bloqueada por inicialización/permisos pendientes. Un supervisor de Telares no puede administrar usuarios; no hay administrador de Telares aprobado.

Faltan responsables autorizados para Supervisor de Almacén, Administrador de Telares, ambos roles de Laminado y ambos roles de Liner/Globo. No crear usuarios ficticios ni promover roles operativos; dejar el aprovisionamiento de responsables pendiente de asignaciones reales de Interplas.

## Build y publicación

Build local del frontend:

```powershell
npm --prefix frontend run build
```

No publicar desde un checkout sucio ni usar un SHA distinto al candidato certificado. Configuración de Render/Vercel/Neon y límites gratuitos vigentes: [GO_LIVE_V1.md](../qa/GO_LIVE_V1.md). Los servicios productivos no tienen URL confirmada ni despliegue certificado al corte de este manual.

### Secuencia controlada de liberación

1. Codex 01 entrega SHA certificado y evidencia de gate. No promover si falta alguna corrida obligatoria o hay defectos críticos.
2. Desde GitHub, abrir PR `develop → uat`; revisar CI y aprobar. Validar ese mismo SHA en UTA y registrar el resultado. Después abrir PR `uat → main`; exigir revisión independiente y conservar el SHA certificado.
3. En GitHub Actions → `CI Verification & Controlled Database Migrations` → `Run workflow`, seleccionar `production`, escribir literalmente `EJECUTAR_MIGRACION` solo tras autorización específica; confirmar que `CERTIFIED_RELEASE_SHA` coincide y que `APPROVED_CANDIDATE_MIGRATIONS` enumera solo migraciones aprobadas. El workflow valida destino, serializa la ejecución y excluye la migración QA. No correr migraciones desde el arranque de Render.
4. Con autorización de liberación, desplegar manualmente ese mismo SHA en Render y Vercel. Mantener Auto-Deploy apagado antes de esa autorización. Confirmar `/health`, origen CORS exacto, TLS verificado y login/RBAC de lectura; no realizar escrituras industriales como smoke test.
5. Si un smoke test falla, detener la liberación. Revertir el servicio al último SHA aprobado; no ejecutar `db:migrate:undo` automáticamente. Restaurar base solo con respaldo recuperable, destino aislado y aprobación.

No se proporciona un comando de publicación local: el despliegue productivo debe conservar aprobaciones, SHA y Environment protegidos en GitHub/proveedores.

## Respaldos y recuperación

Usar solo almacenamiento cifrado fuera del repositorio autorizado por Interplas. No copiar URLs con contraseñas al historial de PowerShell. Obtener la conexión desde el gestor seguro y respaldar en formato custom:

```powershell
pg_dump --format=custom --no-owner --file=<RUTA_PROTEGIDA> <CONEXION_AUTORIZADA>
pg_restore --list <RUTA_PROTEGIDA>
```

Ensayar la restauración en un destino aislado autorizado. Nunca restaurar sobre UTA o Producción sin autorización expresa y verificación independiente de destino. Para recuperación de producción, detener escrituras con el responsable de planta, conservar copia forense, restaurar primero en entorno aislado, validar y aprobar el cambio de conexión. No hay RPO/RTO certificado en el plan gratuito.

## Diagnóstico

- Si el backend no inicia, revisar `APP_ENV`, identidad de host/base/rol y disponibilidad de PostgreSQL; no relajar `dbGuard.js`.
- `/health` informa estado del servicio. No exponer endpoints `/api/health/test-target` en producción.
- Para fallas de autenticación, no solicitar ni compartir contraseñas por chat; usar el flujo aprobado de restablecimiento y credenciales temporales individuales.
- Si se agotan cuotas de servicios gratuitos, detener pruebas/cargas y escalar al propietario; no crear servicios, add-ons ni planes de pago para evadir el límite.

## Evidencia pendiente antes de liberar

Build/pruebas sobre SHA final, matriz de 20 corridas firmada, compatibilidad de migraciones desde cero en QA desechable, privilegios efectivos, roles por área, smoke tests autorizados, backup/restauración ensayados, variables reales configuradas por el propietario y evaluación del riesgo de disponibilidad $0. Este manual debe actualizarse solo contra el candidato certificado.

## Corte de entrega Codex 02 — 14 de diciembre de 2026

- La partición privada del paquete y el plan del snapshot son artefactos distintos: el paquete normalizado registrado contiene 1,077 filas candidatas y mantiene excluidas seis aclaraciones de familia, seis excepciones de identidad y dos filas fuera de alcance. El reporte offline archivado en el expediente GO_LIVE registra 1,085 decisiones: **614 altas propuestas DRAFT/inactivas, 384 actualizaciones, 55 sin cambio y 32 conflictos `MATERIAL_IDENTITY_AMBIGUOUS`**. Ese plan suma 1,085, no prueba que las 1,077 filas de la entrada sean el mismo archivo/snapshot y no autoriza carga. SHA-256 del plan reportado: `00C2204A03446402B06864A7FE5809ED7E82DD13136DB3A8F462B32F91F56A9D`.
- El mismo plan registra **858 advertencias opcionales**: tipo 514 (452 sin referencia exacta, 60 contra seis referencias inactivas, 2 con referencias activas duplicadas); marca 263 (259 sin exacta, 4 contra una inactiva); localidad 81 (siete sin exacta). Los campos de tipo, marca y localidad aceptan nulo; no se crearon/reactivaron referencias ni se cambiaron relaciones para quitar estas advertencias. El plan fue offline sobre un snapshot UTA incompleto/revocado, `applied=false`, con cero escrituras; no es dry-run CLI conectado, no valida Producción y no autoriza `--apply`. Los archivos privados fuente/reporte no están disponibles en este checkout para recalcular esos conteos aquí.
- La prueba API de aprovisionamiento en `e2e/qa-authentication/qa-user-provisioning.spec.cjs` contiene un preflight antes de login/POST: consulta `/api/health/test-target` y contrasta perfil, base, host/puerto, runtime, owner, marcador e instance UUID contra la configuración protegida local. No se ejecutó el E2E mutante. La prueba nueva `provisioning-preflight.test.cjs` ejercita solo el parser y la validación en memoria; no consulta API, DB ni provisión. Esta prevalidación no sustituye el gate de huella completo.
- La evidencia más reciente de solo lectura en QA industrial verifica identidad/instancia/marcador/owner, aislamiento de los destinos autorizados y 60 guardas. Sigue bloqueado antes de toda escritura porque el fingerprint no puede calcularse por `subareas.code` requerido frente a `nomenclature` físico. No se aplicó ACL/RBAC, no se corrió dry-run conectado ni prueba mutante, migración, provisión, despliegue o publicación.
- La matriz conserva la secuencia `3 PASS` antes de RUN-19 y `4 PASS` después de incluir RUN-19; RUN-18 sigue `PARTIAL` hasta verificar concurrencia. Total vigente documentado: `4 PASS / 7 PARTIAL / 9 NOT EXECUTED`, dictamen **NO APTO**.
- El runbook UAT–Producción está preparado, no ejecutado. UTA conserva sus recursos/alias y no se redeployó; no existe aún frontend/API productivo. Con presupuesto actual de `$0`, Vercel Hobby no es comercialmente válido para INTERPLAS. No se creó infraestructura, no se contrataron planes y no hubo migraciones, commits, push ni publicación.

## Revalidación industrial — 13 de diciembre de 2026

- El acceso local aprobado con `SSL=false` autenticó en el destino industrial exacto. El gate de solo lectura confirmó instancia, marcador, owner, los dos destinos QA permitidos, handshakes HBA rechazados para las demás bases conectables y 60 guardas. El total de filas de las 30 tablas protegidas fue 187.
- No ejecutar operaciones mutantes todavía: el fingerprint completo falla de forma cerrada por el contrato `subareas.code` frente a la columna física `nomenclature`. El baseline histórico permanece intacto y no se infiere equivalencia ni se recalcula una huella.
- RUN-18 sigue PARTIAL hasta contar con tiempos que prueben dos mutaciones realmente solapadas. La matriz conserva 4 PASS, 7 PARTIAL y 9 NOT EXECUTED; los resultados E2E y el dictamen final quedan pendientes de resolver el contrato de huella y completar evidencia industrial.

### Cierre de validación del código — 13 de diciembre de 2026

- Pruebas puras de matriz/gate/huella: 20/20; transformación Laminado/Liner-Globo: 8/8; `security:check`: 0 hallazgos en 13,442 archivos. El `ACL_PLAN` de RUN-16 quedó preparado, sin aplicar permisos.
- `backend test:unit`: 240 PASS, 7 FAIL, 5 SKIP; incluye bloqueos `EACCES` al abrir sockets loopback. No se contó como suite aprobada.
- Sin E2E industrial, corrida, DML, GRANT, migración, importación conectada, aprovisionamiento mutante, despliegue o publicación. No continuar a escrituras hasta resolver el fingerprint de `subareas.code` contra el esquema físico y preservar la huella histórica.
- Estado de evidencia: 4 PASS / 7 PARTIAL / 9 NOT EXECUTED; RUN-18 continúa PARTIAL sin tiempos concurrentes; GO-LIVE no apto.

## Revalidación final del QA industrial — 14 de diciembre de 2026

- El baseline original permanece sin cambios: SHA de archivo `7dc2cdb1977036295ccfdf6895fa81fa920f42b8af40af040f8eeb3aa993c361`, huella global `992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d`, 187 filas/30 tablas. La transición v2→v3 se verificó sobre el destino industrial en una transacción de solo lectura. El candidato sellado separado tiene SHA `1ff35138ebc68d071a55cb2c57525af85e9fa06917617047707adf47738c1293` y huella `39d4ffb007ba18e9caf294dd93d12e5ee270feb367c7863be8afe9dd267e314d`; conserva íntegramente las columnas históricas y añade solo `subareas.nomenclature`.
- El gate efectivo aprobó la identidad de instancia, marcador, ACL/HBA y 60 guardas. El ACL allowlist de RUN-16 se aplicó y verificó en el QA autorizado (91 tablas, 1,295 columnas, 86 secuencias); no cambió la huella de Master Data. La validación corrigió `material_locations` como nombre físico, mantuvo lecturas de Master Data ya concedidas por migración y limitó la escritura de sesión de usuario a `last_login_at` y `session_token`.
- El dry-run conectado del catálogo fue de solo lectura y no se aplicó: el snapshot contiene cero familias, códigos, marcas, tipos, unidades, localidades y materiales. Las 1,077 filas de entrada resultaron `FAMILY_REFERENCE_UNRESOLVED`; `applied=false`. Reporte privado: `%LOCALAPPDATA%\TraceFlow\qa-industrial\catalog-dry-run-industrial-20261214.json`, SHA-256 `e591d15a7473f9985200ab94baa549782a0de8c64ab97d783c9b904653d0b6bd`. Esto no coincide ni reemplaza el plan offline previo.
- RBAC no se modificó: falta `ADMIN_ALM` y solo existe `SUP_ALM` en Almacén. El verificador se detuvo sin escrituras; crear/activar otro rol alteraría Master Data y requiere decisión específica. El fixture operativo exacto de RUN-16 tampoco está disponible, y no se ejecutaron corridas industriales mutantes.
- Validación final focalizada: 109/109 pruebas puras PASS; agenda RUN-16, 3/3 PASS con el perfil industrial protegido. `npm run security:check` reportó cero hallazgos en 13,447 archivos. `git diff --check` pasó para fingerprint, ACL, runners, preflight y documentación del corte.
- La matriz sigue **4 PASS / 7 PARTIAL / 9 NOT EXECUTED**, RUN-18 incluido en PARTIAL por falta de evidencia temporal de concurrencia. El runbook UAT–Producción queda preparado, no liberado. Dictamen actual: **NO APTO PARA PRODUCCIÓN**.
- El artefacto privado `%LOCALAPPDATA%\TraceFlow\qa-industrial\industrial-runner-contract-20261214.json` (SHA-256 `6f718dd6f76a20d0ed6f283540ff2559f64c79250222c3c77b0d4d185c6a8c0c`) es de contrato, no de ejecución: enumera 20 escenarios y marca cero corridas ejecutadas.

### Actualización operativa de evidencia — 14 de diciembre de 2026

- La sección más reciente de [QA_MASTER_REPORT.md](../qa/QA_MASTER_REPORT.md) y la sección 24 de [GO_LIVE_V1.md](../qa/GO_LIVE_V1.md) contienen los conteos consolidados y los artefactos privados del QA industrial. Esas secciones sustituyen los conteos anteriores del manual para este corte.
- Suite backend: **256 PASS / 0 FAIL / 5 SKIP**; frontend: **105/105 PASS**; contratos E2E: **10/10 PASS**; escaneo de seguridad: **0 hallazgos / 13,468 archivos**. El build QA terminó con advertencia de bundle grande.
- El catálogo obtuvo un dry-run conectado y `applied=false`; hay 4 conflictos y 1,514 advertencias de referencias sin resolución exacta. Mantener las excepciones separadas y no activar `--apply`.
- La matriz industrial está en **5 PASS / 6 PARTIAL / 9 NOT EXECUTED**. RUN-16 continúa PARTIAL hasta la aceptación entrante a partir de las 18:00 CDMX. El dictamen sigue **NO APTO PARA PRODUCCIÓN** y no autoriza migración, aprovisionamiento productivo ni despliegue.
