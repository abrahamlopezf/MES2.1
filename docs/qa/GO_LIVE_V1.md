# TRACEFLOW MES — Preparación GO-LIVE v1.0.0

**Fecha de corte:** 13 de diciembre de 2026  
**Dictamen:** **NO LISTO PARA LIBERACIÓN**. No hay certificación 20/20. La verificación de solo lectura más reciente pasó identidad, marcador, owner, ACL de ambos destinos QA, handshakes HBA y las 60 guardas. El conteo de las 30 tablas coincide con las 187 filas del baseline histórico, pero no se puede calcular un fingerprint válido: el contrato requiere `subareas.code` y el esquema físico solo ofrece `nomenclature`. No se ejecutaron corridas mutantes ni dry-run conectado.  
**Candidato observado:** checkout local en `develop`, `HEAD=58bc65eb4c6a9c446472b25befc28607ae19a0cd` más cambios locales sin commit. El cambio de rama conservó las mismas rutas modificadas/no rastreadas; la evidencia de QA corresponde a este árbol. No existe SHA de liberación porque no se crearon commits.

**Validación de cierre del código:** seguridad `0/13,442`; pruebas puras de runner/gate/huella `20/20`; suite backend completa `240 PASS / 7 FAIL / 5 SKIP` (incluye fallas `EACCES` de sockets loopback); no se ejecutaron corridas, escrituras, ACL, importación conectada ni despliegues. La matriz real permanece `4 PASS / 7 PARTIAL / 9 NOT EXECUTED`, con RUN-18 PARTIAL hasta evidenciar solapamiento concurrente. Detalle en [QA_MASTER_REPORT.md](QA_MASTER_REPORT.md).

## 1. Arquitectura objetivo

```text
develop -- PR --> uat -- aceptación firmada / PR --> main
   |                 |                                |
   | local           | Vercel UTA + Render UTA         | Vercel independiente + Render API + Neon Producción (preparados, no activados)
   | PostgreSQL 18   | Neon UTA existente              | Neon Producción nuevo
```

Cada ambiente debe tener su propio proyecto/servicio, URL, credenciales, JWT, llave QR, cuentas, almacenamiento y datos. El proyecto Vercel y servicio Render actuales conservan el enlace del cliente y siguen `uat`; los recursos productivos nuevos se conectarían solo a `main`. El proyecto Vercel y el servicio Render productivos no están creados ni desplegados. El presupuesto de $0 y las condiciones comerciales pendientes impiden declararlos habilitados para uso del cliente.

## 2. Inventario real de Git y despliegues

| Elemento | Estado comprobado |
|---|---|
| Remoto | `origin=https://github.com/abrahamlopezf/MES2.1.git`, público, rama predeterminada `main` |
| Ramas locales | Checkout local en `develop` en `58bc65eb4c6a9c446472b25befc28607ae19a0cd`; `origin/main` conserva ese SHA. Sin fetch ni upstream configurado. |
| Ramas remotas GitHub | Owner verificó `main=58bc65eb4c6a9c446472b25befc28607ae19a0cd`, `develop` y `uat` creadas desde ese SHA; `almacen=fca996bb129e2ad10f9ecbfc7efc7c45a0ea516d` permanece intacta. |
| Protección | Owner verificó ruleset activo `28995172` para `main` y `uat`; no se repitió la creación ni configuración. |
| Cambios locales | Índice sin staging; modificaciones y archivos nuevos preservados. No se hizo commit, push, merge, tag ni despliegue. |
| Worktrees | Principal ahora en `develop`; el worktree MVC aparece detached en el mismo SHA. Su carpeta está fuera de los permisos de lectura de esta sesión, por lo que no se comparó su `git status`. Dos worktrees temporales aparecen prunables y su gitdir ya no existe. |
| Referencia de recuperación | `origin/main` sigue apuntando al commit base; la rama local `develop` se creó sobre el mismo SHA, sin modificar archivos de trabajo. |
| SHA desplegado frontend/backend | Owner confirmó Vercel UTA `mes-2-1-z7wm.vercel.app` y Render `mes-backend-3oux.onrender.com` en `58bc65eb4c6a9c446472b25befc28607ae19a0cd`. Ambos siguen `uat`; Render permanece Live y Vercel no se redeployó. |

No se usa `main` como prueba de producción certificada. El branch `almacen` se conserva intacto y no se reutiliza como `develop` ni `uat`.

## 3. Estado de certificación y release gate

La corrida de hoy obtuvo: seguridad `0` hallazgos; frontend `79/79`; build Vite de 1,870 módulos con configuración explícita; backend `202/212` en la repetición aislada. Siete pruebas no pudieron abrir sockets loopback por `EACCES` y tres contratos de rutas Telares requieren decisión industrial. Las pruebas nuevas de identidad de ambiente y separación runtime/migrador pasan. El detalle está en `QA_MASTER_REPORT.md`.

El build anterior a la guarda Vite sí incorporó `http://localhost:4000/api` desde `frontend/.env` porque faltaba `.env.production`. Se añadió ahora un rechazo de builds remotos sin `VITE_ENV`, URL HTTPS `/api` y `VITE_ENABLE_MOCKING=false`; el bundle explícitamente configurado contiene el host provisional `traceflow-api-prod.onrender.com` y ya no localhost. Ese hostname no existe aún y solo valida la compuerta de build; no constituye un frontend listo para publicar.

Los blockers de liberación funcional siguen siendo `QA-ODC-PACK-001` (semántica FIFO/presentaciones), las tres expectativas industriales de rutas Telares, lista de fichas aprobadas Globo/Laminado, conciliación de 9 vs 22 permisos de `SUPERVISOR_EXTRUSION`, privilegios efectivos por columna en `users`, cuentas autorizadas y evidencia de genealogía. No se deben cambiar reglas industriales para hacer pasar pruebas sin aprobación del responsable funcional de INTERPLAS.

## 4. Ambientes y variables

### LOCAL

- PostgreSQL 18 en loopback, `APP_ENV=local`, `NODE_ENV=development`, DB `sistema_enterprise`.
- API local: `PORT=4000`, frontend Vite en `127.0.0.1:5173`, `VITE_ENV=local`, URL API loopback.
- Mantener `.env` local fuera de Git. `dbGuard.js` prohíbe URLs remotas. El perfil `disposable` y `sistema_enterprise_test_disposable` se conservan para sus suites existentes; las corridas industriales mutantes usan exclusivamente `DB_TEST_PROFILE=industrial-disposable` y `sistema_enterprise_qa_industrial_disposable` tras verificar la guarda.
- Node local observado: `v24.22.3`. El CI y workflows existentes fijan Node 22; usar Node 22 en los despliegues hasta certificar compatibilidad de runtime Node 24.

### UTA

- Conservar el servicio Render y proyecto Vercel actuales, su dominio del cliente y su proyecto Neon existente.
- Configurar explícitamente `APP_ENV=uat`, `NODE_ENV=production`, `CLIENT_URL=<origen HTTPS UTA>`, `DATABASE_URL=<runtime UTA>` y secretos solo UTA.
- Vercel debe usar `VITE_ENV=uat`, `VITE_API_URL=<API HTTPS UTA>/api`, `VITE_ENABLE_MOCKING=false` para ramas preview/UTA. El ejemplo actual contiene `.example.com`, que se rechaza deliberadamente y debe sustituirse por la URL real capturada del panel.
- Las ramas seguidas ya son `uat`; el SHA Live anterior, URL y alias están registrados abajo. Mantener el redeploy pendiente hasta certificación. No imprimir/exportar secretos al reporte.

### PRODUCCIÓN

- Nuevo proyecto Vercel `traceflow-prod`, nuevo servicio Render `traceflow-api-prod`, nuevo proyecto Neon dedicado. No clonar Neon UTA.
- `APP_ENV=production`, `NODE_ENV=production`, `CLIENT_URL=<origen HTTPS productivo>`, `DATABASE_URL=<runtime de Neon Prod>`, `MIGRATOR_DATABASE_URL=<directa de Neon Prod, usuario distinto>`, `JWT_SECRET` y `QR_ENCRYPTION_KEY` independientes y de al menos 32 bytes. UTA legado puede requerir `QR_LEGACY_DECRYPTION_KEY`; Producción debe iniciar sin QR de prueba/legado.
- Frontend: `VITE_ENV=production`, `VITE_API_URL=<URL HTTPS real de Render>/api`, `VITE_ENABLE_MOCKING=false`. Solo URLs públicas no secretas pueden tener prefijo `VITE_`.
- No compartir variables entre proyectos ni agregar URLs de base o secretos al build del navegador.

El código ahora exige perfil `APP_ENV` explícito en runtime remoto, `CLIENT_URL` compuesto solo de orígenes HTTPS y rol runtime distinto del owner, sin `SUPERUSER`, `CREATEDB` o `CREATEROLE`. La etiqueta `/health` ahora refleja `APP_ENV` para distinguir UTA de producción aunque ambos usen `NODE_ENV=production`.

## 5. Base de datos Neon

- PostgreSQL 18 es compatible con las migraciones PostgreSQL/Sequelize existentes a nivel de tipos, ENUM, índices, DDL y triggers observados. Las migraciones sí usan funciones SQL/PLpgSQL y `pgcrypto` aparece en una migración con `CREATE EXTENSION IF NOT EXISTS`; la disponibilidad de esa extensión, el conjunto de migraciones y permisos deben validarse en un Neon QA limpio antes de migrar Producción. El historial local reporta 173 archivos de migración, pero la DB local no estuvo accesible por `db:verify:local` en este checkpoint.
- Neon anunció disponibilidad de PostgreSQL 18; antes de elegir región/proyecto confirmar en consola la versión exacta y extensiones habilitadas. [Anuncio de Neon PostgreSQL 18](https://neon.com/blog/postgres-18), [extensiones de Neon](https://neon.com/docs/extensions/pg-extensions).
- Usar endpoint pooler para el runtime persistente si la carga/prueba de conexión confirma sus límites y compatibilidad Sequelize. `backend/src/config/database.js` conserva pool `max=10` por proceso. Usar conexión **directa** para migraciones. El nuevo `sequelize-cli.config.js` requiere `MIGRATOR_DATABASE_URL`, usuario distinto, mismo host de proyecto/base y rechaza el hostname pooler; TLS verifica certificado.
- El owner Neon crea roles separados: migrator con solo DDL necesario y runtime con permisos efectivos explícitos de lectura/escritura por tabla/columna. Nunca usar owner como runtime. La verificación de la sesión real debe incluir `current_database()`, `current_user`, owner, rol efectivo y privilegios de `users`.
- **Mandato vigente: $0 MXN/USD mensuales.** Neon Free es la única opción autorizada. No activar pruebas pagadas, add-ons, créditos prepagados ni excedentes. Free incluye 100 CU-h/mes/proyecto, hasta 2 CU (8 GB RAM), 1 GB de PostgreSQL, 5 GB egress y escala a cero tras 5 minutos; al alcanzar cuotas suspende el cómputo hasta el siguiente periodo. Tiene restore limitado a 6 horas o 1 GB de cambios y un snapshot. Esas cuotas no acreditan capacidad para MES industrial ni recuperación suficiente.
- Comparativa informativa, no autorización de compra: Launch ofrece $0.106/CU-h, hasta 16 CU y restore hasta 7 días; Scale $0.222/CU-h, hasta 56 CU, SLA y restore hasta 30 días. Ambos son incompatibles con el techo actual de $0. Free y los planes pagos publican almacenamiento/HA multi-AZ y PgBouncer hasta 10,000 conexiones por compute; ese límite de conexiones no es capacidad transaccional garantizada. [Precios y cuotas Neon](https://neon.com/pricing).
- Escenarios de Free (un solo compute y sin escalar por encima del tamaño indicado): 0.25 CU consume 100 CU-h en 400 horas activas; 0.5 CU en 200 h; 1 CU en 100 h. Un patrón de 8 h/día por 21 días consume 42, 84 y 168 CU-h, respectivamente. Operación continua de 30 días consume aproximadamente 180, 360 y 720 CU-h; ninguno cabe en Free. Son cálculos de escenario, no métricas medidas de INTERPLAS.
- No hay mediciones del Neon UTA ni de producción disponibles en el repo. La pool del backend está configurada con `max=10` conexiones por proceso; deben multiplicarse por procesos/instancias. El uso real de almacenamiento, conexiones pico, egress, CU-h, CPU/RAM y latencia no está medido. Solicitar capturas/exportación sin secretos desde la consola antes de dimensionar.
- Respaldos: Free PITR/snapshot no sustituyen copia externa recuperable. Mientras el presupuesto sea $0, usar medio cifrado ya existente y propiedad de INTERPLAS, fuera del repo; `pg_dump -Fc`, validar `pg_restore --list` y ensayar restauración aislada. Si no existe medio autorizado, recuperación externa queda bloqueada, no se debe crear almacenamiento con cargo.
- Probar conexión TLS, pooler, cuota de conexiones (dos instancias Render con `pool.max=10` podrían abrir hasta 20 conexiones), límites de compute/almacenamiento/egress y alerta de presupuesto con datos de carga reales.

## 6. Render backend (parámetros preparados, no aprovisionar todavía)

| Ajuste | Valor propuesto |
|---|---|
| Nombre | `traceflow-api-prod` |
| Service Type / Instance | Web Service / Free (`$0`); configuración documental solamente. Render no recomienda instancias Free para producción. |
| Runtime / Node | Node.js, versión mayor 22 (`NODE_VERSION=22`) |
| Root Directory | `backend` |
| Build Command | `npm ci` |
| Pre-deploy Command | Ninguno en Free; migraciones manuales, serializadas y autorizadas desde un runner separado tras certificar el candidato. |
| Start Command | `npm start` (`node src/server.js`) |
| Health Check Path | `/health` (ruta global real en `backend/src/app.js`; la salud no está montada bajo `/api`). |
| Puerto | Usar `PORT` provisto por Render; el servidor escucha `process.env.PORT` (fallback local 4000). |
| Rama | `main` |
| Auto-deploy | `Off`; previews desactivados. No crear ahora: el flujo de creación puede hacer un primer deploy antes de poder guardar este ajuste. |
| Previews | Desactivados; ningún preview de rama/PR puede usar secretos ni Neon de producción. |
| Runtime DB | `DATABASE_URL` del usuario runtime Neon Prod, pooled y TLS. Sequelize actual permite hasta 10 conexiones (`pool.max=10`); dimensionar contra el límite Neon antes de despliegue. |
| Migrator DB | `MIGRATOR_DATABASE_URL` directo, usuario migrador separado, disponible solo para ejecución manual controlada; no agregar al entorno del servidor web. |
| Entorno/CORS | `APP_ENV=production`, `NODE_ENV=production`, `CLIENT_URL=https://<origen-exacto-frontend>` (origen sin path), `JWT_SECRET` y `QR_ENCRYPTION_KEY` independientes, aleatorias y de al menos 32 bytes; `TZ=America/Mexico_City`. CORS actual permite orígenes exactos configurados con credentials; sin comodín. |

Con $0, Render Free es el único plan permitido, pero Render indica que Free Web Services no son para producción: duermen tras 15 minutos sin tráfico y pueden tardar cerca de un minuto en despertar; comparten 750 horas/workspace/mes, usan filesystem efímero, una instancia y no escalan. Egress y pipeline son cuotas compartidas; al agotarlas puede haber suspensión o pausa de builds y, con medio de pago registrado, cargos por exceso. Auto-Deploy Off evita pushes automáticos, pero no la suspensión ni las cuotas. Render Pro workspace no es necesario para usar un recurso Free y no elimina sus límites. Esto no ofrece continuidad suficiente para un MES de planta. [Restricciones Free de Render](https://render.com/docs/free), [Auto-Deploy](https://render.com/docs/deploys).

No existe `render.yaml` en el repo. Root dir, comandos y rama deben configurarse en el dashboard del servicio nuevo; no cambiar el actual.

## 7. Frontend productivo: Vercel `traceflow-prod`

| Ajuste | Valor propuesto |
|---|---|
| Ajuste | Valor preparado |
|---|---|
| Proyecto | `traceflow-prod`, independiente del proyecto UTA; no creado porque su creación puede ejecutar el primer build. |
| Repositorio / rama | `abrahamlopezf/MES2.1`, solo `main`. |
| Root / framework | `frontend`; React + Vite. |
| Install / build / output | `npm ci`; `npm run build`; `dist`. En CI, `npm ci && npm run build && npx vitest run`. |
| Variables públicas | `VITE_ENV=production`, `VITE_API_URL=https://<host-render-productivo>/api`, `VITE_ENABLE_MOCKING=false`. Ningún secreto o URL DB en `VITE_*`. |
| SPA / headers | `frontend/vercel.json` ya contiene rewrite para rutas SPA, HSTS y headers de seguridad; `Permissions-Policy` permite cámara solo en el mismo origen para QR. |
| Dominio / TLS | HTTPS y certificado administrados por Vercel. El hostname productivo no está reservado; registrar el origen real en `CLIENT_URL`/CORS solo después de aprovisionar bajo autorización. |
| Builds / previews | Mantener build retenido (`Ignored Build Step` exit 0) hasta gate y SHA certificado; ninguna Preview puede usar backend o secretos de Producción. La publicación manual del SHA aprobado es un paso separado. |

La compuerta `vite.config.js` rechaza build remoto sin ambiente explícito, URL HTTPS `/api`, host permitido y mocking desactivado. Vercel Hobby no autoriza uso comercial para INTERPLAS; con presupuesto vigente de $0 MXN no se puede afirmar que el frontend productivo esté habilitado. No crear ni desplegar hasta resolver esa condición comercial mediante la autorización correspondiente. El proyecto Vercel UTA, sus aliases y sus builds retenidos permanecen intactos. No existe `.vercel/project.json`; no enlazar el checkout local con el proyecto UTA.

## 8. Migraciones, datos y reconstrucción limpia

1. Congelar el SHA candidato después de aprobar QA; guardar `git diff`/manifest y repetir build y pruebas sobre ese mismo árbol.
2. El proyecto Neon Free productivo vacío ya existe según el registro de infraestructura (`calm-butterfly-07615137`, PostgreSQL 18); no conectar ni migrar hasta certificación. Al liberar, separar usuario runtime pooled TLS y migrador directo, guardando secretos fuera del repo.
3. Restaurar una reconstrucción **en QA desechable**, no desde Neon UTA, y ejecutar las 173 migraciones versionadas. Confirmar ENUM, `pgcrypto`, funciones/triggers, índices, constraints, permisos y `sequelize_meta` desde cero. Actualmente este paso está bloqueado por inaccesibilidad loopback.
4. Preparar un artefacto versionado de Master Data aprobado por INTERPLAS. Evaluar uno por uno los 2,972 registros históricos; excluir cuentas sintéticas, fixtures, movimientos/lotes de demostración e inventario no autorizado. No usar el seeder completo sin revisar su contenido y checksum.
5. Cargar áreas, roles/permisos conciliados, catálogos y fichas autorizadas; crear usuarios reales iniciales con acceso individual. Existencias iniciales solo contra inventario físico firmado.
6. Conciliar `SUPERVISOR_EXTRUSION` (9 permisos propuestos frente a 22 históricos) y revisar ACL columna a columna de `users`. El instalador debe crear esta autorización reproduciblemente; no depender de SQL manual solo en una base histórica.
7. Verificar Master Data de Producción con fingerprint aprobado de INTERPLAS, no con hash sintético ni DEV por defecto.

## 9. Respaldo, recuperación y rollback

- Antes de cualquier migración UTA/producción: backup nativo verificado, timestamp, instancia/DB/owner y plan de reversa firmado.
- Migraciones compatibles hacia adelante; rollback de DDL solo cuando la migración específica demuestra reversibilidad. No ejecutar rollback masivo ni `db:migrate:undo:all` sobre producción.
- Para fallo de aplicación, volver a desplegar el SHA anterior desde el panel de Render/Vercel sin mover la base a un esquema incompatible.
- Para corrupción de datos, pausar escrituras, definir punto de corte con responsable de planta, restaurar PITR a branch/instancia aislada, validar con QA y cambiar endpoint solo con autorización. Conservar copia original forense.
- Backup externo: `pg_dump -Fc` a carpeta protegida fuera de Git; `pg_restore --list`; restauración comprobada en objetivo aislado. Documentar retención y quién autoriza recuperación.

## 10. Smoke tests post-deploy sin escrituras

**Frontend:** HTTPS/certificado, carga, rutas SPA, login únicamente con cuenta real autorizada, roles, navegación de almacén/mezcla/extrusión/telares, accesibilidad móvil y permiso de cámara. **Backend:** `GET /health` debe informar `APP_ENV` esperado, `/api/health` responde, CORS solo desde URL del frontend, no filtra stack/secretos; `/api/health/test-target` debe devolver 404 fuera del perfil test loopback. **Neon:** identificación de DB y usuario runtime, `SELECT 1`, permisos de lectura, inventario/catálogos de solo lectura. **QR:** escanear etiqueta aprobada no mutante mediante cámara HTTPS y comparar identidad/genealogía. No registrar consumo, lotes, producción, merma, scrap, transferencias ni requests persistentes como smoke.

## 11. GitHub, PRs y protección

El repo es público; GitHub documenta branch protection y rulesets para repositorios públicos Free. El owner confirmó `develop` y `uat` desde `58bc65eb4c6a9c446472b25befc28607ae19a0cd`, conserva `almacen`, y verificó ruleset activo `28995172` para `main` y `uat`. Reglas recomendadas para mantener en `main` y `uat`:

- PR obligatorio; 1 aprobación humana distinta del autor; descartar aprobaciones obsoletas y requerir aprobación del último push.
- Checks obligatorios de CI para seguridad, backend unitario, frontend test/build; no permitir merge con check fallido o sin resultado.
- Bloquear force push y eliminación; no permitir bypass rutinario; limitar quién administra rulesets.
- Requerir conversación resuelta, historial lineal o squash, y conservar checks en el branch destino.
- Tags anotados `v1.0.0` solo después de autorización de release, apuntando al commit certificado; proteger tags `v*` contra actualización/eliminación.

El owner verificó que el ruleset `28995172` está activo para `main` y `uat`. Revisar sus checks/aprobaciones antes de tratarlo como compuerta completa de release. [Rulesets disponibles en repos públicos Free](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets), [protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).

### Estado local de Git

El checkout local está en `develop` sobre `58bc65eb4c6a9c446472b25befc28607ae19a0cd`. Las 151 rutas de trabajo (79 modificadas, 72 no rastreadas) siguen sin staging. El agente funcional consultado confirmó que no está trabajando en este checkout. La rama local no tiene upstream configurado porque no se hizo fetch; no hubo commit ni push. Las ramas remotas no deben recrearse ni sobrescribirse y `almacen` permanece intacta.

```powershell
# Solo para preparar seguimiento local después de autorización y comprobación de refs:
# git fetch --no-tags origin develop
# git branch --set-upstream-to=origin/develop develop
# No stage/commit/push del árbol funcional como parte de esta preparación.
```

Después: PR `develop → uat`; aceptación de INTERPLAS; PR `uat → main`; validar checks requeridos; anotar tag `v1.0.0` en el SHA certificado. Las ramas remotas ya existen; los servicios UTA ya siguen `uat`, y Vercel redeploy permanece pendiente de la certificación.

## 12. Orden de despliegue y rollback

1. Preservar SHA y rollback del UTA actual; URLs, ramas y SHA completos se registraron en sección 16. No copiar secretos al reporte.
2. Vercel ya tiene Preview/build retenidos en ambos proyectos (`exit 0`), y las ramas `develop`/`uat` ya existen desde el SHA UTA. Cambiar el seguimiento de UTA a `uat` solo después de verificar que el cambio de configuración no despliega ni altera el alias actual.
3. Completar QA funcional 20/20, conciliación de permisos y reconstrucción limpia en QA desechable; fijar candidato y `Validation Report`.
4. Antes de producción, resolver la disponibilidad del API: Render Free duerme y puede suspenderse; no liberar operación industrial bajo estas condiciones. No se autoriza ahora cambiar proveedor ni generar cargos.
5. Tras certificación funcional y autorización de liberación, preparar el backend Render y frontend Vercel en `main`, Auto-Deploy/Preview apagados, secretos exclusivos y URLs/rewrites exactos de las secciones 6–7.
6. PR `uat → main`; aprobación humana. Ejecutar migración serializada por runner separado autorizado, despliegue controlado del backend y frontend del SHA certificado, luego smoke no mutante. Solo publicar el enlace si el plan operativo satisface el RPO/RTO aprobado.
7. Si falla salud o smoke: revertir despliegue app al SHA anterior; migraciones con rollback específico probado o restauración aprobada. No redirigir el UTA actual como rollback de producción.

## 13. Estimación de capacidad/costo

El presupuesto vigente es **$0 MXN/USD mensuales**. Quedan descartados planes pagados, pruebas, add-ons y sobreconsumos. Neon Free puede suspender el cómputo al agotar cuota; Render Free documenta suspensión y explícitamente desaconseja producción; Vercel Hobby excluye uso comercial. Por ello el presupuesto vigente permite preparar documentación, pero **no ofrece una combinación de estos proveedores que pueda certificarse para operación industrial de producción**. No degradar seguridad, integridad ni continuidad para aparentar cumplimiento del presupuesto.

No se encontraron métricas históricas medibles del proveedor: tamaño real de DB, CU-h, egress, conexiones pico, RAM/CPU, requests, latencia ni uso de horas. Los 2,972 registros maestros son un conteo, no una medición de almacenamiento. Datos requeridos del propietario: exportación mensual Neon de storage/compute/egress/conexiones y picos; Render CPU/RAM/horas/requests; concurrencia máxima por turno; disponibilidad, RPO/RTO y crecimiento. No enviar secretos.

Render Pro workspace **no es indispensable para crear/ejecutar un recurso Free**; el plan del workspace no remueve límites de cómputo Free. Tampoco convierte el backend en always-on ni brinda almacenamiento persistente. Bajo $0 no contratar workspace ni cómputo pagado. Para Vercel Hobby, la documentación fija uso personal/no comercial; no se puede recomendar para el cliente empresarial.

## 14. Acciones humanas indispensables y solicitud agrupada

No se requiere repetir autorización para GitHub/UTA ya configurados. El agente funcional confirmó que está inactivo en este checkout: 79 archivos modificados y 72 nuevos (151 rutas), sin cambios adicionales ni pruebas en esta coordinación. Su clasificación del manifiesto: `RELEASE_REQUIRED`, `QA_REQUIRED`, `DOCUMENTATION`, `AUDIT_ARTIFACT`; cualquier caso ambiguo queda `REVIEW_REQUIRED`. No se modificó ni probó ninguno de esos archivos funcionales.

Acciones aún indispensables, agrupadas para el propietario y el responsable autorizado de INTERPLAS:

1. Mantener $0: no autorizar cargos, prueba de pago ni proveedor alternativo. La limitación vigente impide declarar apto para planta el backend Render Free; se necesita una decisión posterior que preserve disponibilidad e integridad para resolver esa incompatibilidad antes de operación industrial.
2. Con el candidato funcional ya certificado y aprobado: autorizar en una sola ventana el primer build/deploy de `traceflow-prod` Static Site, configurado en `main`, y el servicio `traceflow-api-prod` con Auto-Deploy y previews apagados. No hay URL productiva Render reservada; se capturará al crear el servicio y se reflejará como `CLIENT_URL`/`VITE_API_URL` mutuamente exactas.
3. Aprobar antes de conectar Neon: migraciones versionadas ejecutadas una vez por migrador separado, lista de datos maestros/usuarios autorizados y cualquier inventario inicial respaldado por conteo real firmado. No copiar cuentas, contraseñas, tokens, lotes ni movimientos de QA.
4. Definir responsable y ventana para respaldo externo/restauración, disponibilidad, RPO/RTO, monitoreo de consumo y smoke tests solo de lectura; verificar las cuotas mensuales reales en el panel de Render (bandwidth y pipeline compartidos) antes y después de liberar.
5. Autorizar PR `uat → main` y tag `v1.0.0` únicamente cuando el commit exacto del candidato haya superado la certificación. El enlace actual de UTA y la base Neon UTA permanecen sin cambios.

La directiva de $0 excluye toda contratación; no está autorizado un presupuesto alternativo. No reutilizar credenciales UTA, clonar su base, copiar identidades sintéticas, alterar ramas existentes, habilitar auto-deploy productivo ni modificar visibilidad del repo.

## 15. Manifiesto exacto del candidato de checkout

**Alcance:** este es el inventario de las 151 rutas pendientes (`79` modificadas + `72` nuevas) observado en el checkout `develop` sobre el SHA base `58bc65eb4c6a9c446472b25befc28607ae19a0cd`. No es aún un allowlist final: Codex 01 debe confirmar la certificación funcional y el responsable de release debe aprobar los elementos marcados como candidatos. No stagear ni descartar rutas para hacer coincidir una cifra.

### A. Código de aplicación candidato (40)

Revisar e incluir únicamente las rutas cuya prueba/certificación funcional confirme que son parte de Almacén, Mezcla, Extrusión, Telares, autenticación/RBAC o presentación operativa:

- `backend/src/app.js`
- `backend/src/middlewares/error.middleware.js`
- `backend/src/middlewares/errorHandler.js`
- `backend/src/middlewares/validation.middleware.js`
- `backend/src/modules/extrusion/extrusion.controller.js`
- `backend/src/modules/extrusion/extrusion.service.js`
- `backend/src/modules/extrusion/services/mixWipEligibility.js`
- `backend/src/modules/health/health.controller.js`
- `backend/src/modules/health/health.routes.js`
- `backend/src/modules/health/health.service.js`
- `backend/src/modules/permissions/permissions.controller.js`
- `backend/src/modules/permissions/permissions.service.js`
- `backend/src/modules/roles/roleCreationPolicy.js`
- `backend/src/modules/roles/roles.routes.js`
- `backend/src/modules/roles/roles.service.js`
- `backend/src/modules/roles/roles.validator.js`
- `backend/src/modules/users/users.routes.js`
- `backend/src/modules/users/users.service.js`
- `backend/src/modules/warehouse/consumptionOrder.controller.js`
- `backend/src/modules/warehouse/consumptionOrder.service.js`
- `backend/src/modules/warehouse/inventoryDomain.service.js`
- `backend/src/modules/warehouse/warehouse.controller.js`
- `backend/src/modules/warehouse/warehouse.routes.js`
- `backend/src/modules/warehouse/warehouse.service.js`
- `backend/src/shared/security/accessRules.js`
- `backend/src/shared/security/authorization.service.js`
- `frontend/src/app/router.jsx`
- `frontend/src/components/layout/MobileBottomNav.jsx`
- `frontend/src/components/layout/Sidebar.jsx`
- `frontend/src/modules/identity/presentation/hooks/useIdentityRequests.ts`
- `frontend/src/modules/production/presentation/components/MixingTerminalForm.tsx`
- `frontend/src/modules/reception/ReceptionProvider.jsx`
- `frontend/src/modules/roles/components/RoleForm.jsx`
- `frontend/src/modules/roles/pages/RolesPage.jsx`
- `frontend/src/modules/users/adapters/user.adapter.ts`
- `frontend/src/modules/users/components/UserForm.tsx`
- `frontend/src/modules/users/pages/UsersPage.tsx`
- `frontend/src/modules/warehouse/presentation/pages/WarehouseInventoryPage.tsx`
- `frontend/src/modules/warehouse/WarehouseProvider.jsx`
- `frontend/src/utils/authHelpers.ts`

### B. Migraciones nuevas (9 candidatas; no ejecutadas)

Ocho requieren dictamen de Codex 01 contra los modelos/servicios del candidato y reconstrucción limpia antes de marcarlas obligatorias para producción. La novena es una guarda exclusiva de QA desechable; su código retorna sin crear triggers fuera del perfil desechable y al recorrer el directorio Sequelize puede dejar constancia de la migración como ejecutada. Confirmar ese efecto en la instalación limpia; no instalar en producción los 60 triggers QA.

- `backend/src/database/migrations/20261130100000-establish-warehouse-role-profiles.js`
- `backend/src/database/migrations/20261205120000-reconcile-rankings-table.js`
- `backend/src/database/migrations/20261205130000-reconcile-user-password-change-metadata.js`
- `backend/src/database/migrations/20261205140000-protect-disposable-master-data.js` — QA only; no triggers QA en producción.
- `backend/src/database/migrations/20261205150000-reconcile-extrusion-preparation-indexes.js`
- `backend/src/database/migrations/20261206120000-reconcile-aggregate-inventory-legacy-columns.js`
- `backend/src/database/migrations/20261206130000-enforce-aggregate-inventory-material-uniqueness.js`
- `backend/src/database/migrations/20261206140000-initialize-extrusion-supervisor-rbac.js`
- `backend/src/database/migrations/20261207100000-reconcile-extrusion-supervisor-permissions.js`

Ninguna migración se declara aprobada solo por estar en este inventario. En particular, revisar reversibilidad, precondiciones, permisos y estado de migraciones en QA limpia; no ejecutar `db:migrate:undo:all` ni seeders como mecanismo de release.

### C. Configuración de ambiente y automatizaciones (12)

- `backend/.env.production.example` — plantilla sin valores secretos; validar placeholders y variables requeridas.
- `backend/.env.uat.example` — plantilla de UTA; nunca copiar valores a producción.
- `backend/package.json` — comandos/scripts y dependencias runtime.
- `backend/src/config/database.js`
- `backend/src/config/dbGuard.js`
- `backend/src/config/env.js`
- `backend/src/config/sequelize-cli.config.js`
- `frontend/vite.config.js`
- `.github/workflows/migrations.yml` — CI para PR; ejecución remota solo por `workflow_dispatch`, confirmación exacta, rama permitida, aprobación del Environment, SHA certificado en producción, identidad inequívoca de base y grupo de concurrencia compartido sin cancelar ejecuciones activas.
- `.github/workflows/rollback.yml` — workflow manual destructivo; comparte la misma cola y exige confirmación, rama de ambiente, aprobación del Environment e identidad de destino. Mantener bloqueado hasta dictamen funcional y autorización específica del rollback.
- `.github/workflows/seed-catalogs.yml` — limitado a UTA, pero corre migraciones y carga catálogos; UTA solamente y ejecución explícita autorizada.
- `.github/workflows/provision-demo-users.yml` — UTA solamente; nunca crear usuarios sintéticos en producción.

`npm start` se define en `backend/package.json` como `node src/server.js`. El servidor autentica la conexión y escucha; las llamadas Sequelize `sync({ alter: true })` y bloques de seed que aparecen comentados en `backend/src/server.js` no se ejecutan. No hay hook `prestart`/`poststart` ni llamada a `sequelize-cli` desde el comando start. Por tanto `npm start` no ejecuta migraciones, seeders ni fixtures. Los comandos DB están separados (`db:migrate`, `db:seed`, `db:migrate:undo*`) y deben permanecer fuera del arranque normal.

Verificaciones de código: el health check global es `GET /health` (definido directamente en `backend/src/app.js`; no usar `/api/health` como health path de Render). CORS toma `CLIENT_URL` como lista separada por comas de orígenes exactos, activa `credentials`, no permite localhost en producción y la configuración remota exige orígenes HTTPS. La conexión Sequelize usa TLS con `rejectUnauthorized: true`, pool `max: 10`; `sequelize-cli.config.js` exige `DATABASE_URL` runtime y `MIGRATOR_DATABASE_URL` distinto, directo y del mismo proyecto/base. No guardar credenciales aquí.

### D. Pruebas y herramientas solo QA (51)

Mantener para evidencia/certificación. No se ejecutan durante arranque o despliegue; toda prueba con escrituras queda limitada al destino desechable que pruebe su identidad. No poner fixtures, usuarios sintéticos ni scripts de corrida en tareas productivas.

Bloqueo conocido: no usar con escritura `backend/src/scripts/test-odc-fifo-fulfillment.js`, `backend/src/scripts/test-warehouse-to-telares-integrity.js` ni `backend/src/scripts/run-local-integration.js` hasta que cada runner demuestre identidad exacta `sistema_enterprise_test_disposable` y complete su guard antes de mutar. Los scripts para perfiles/ACL/actores desechables también son QA-only; no dirigirlos a DEV, QA permanente o producción.

- `backend/.env.disposable.local.example`
- `backend/src/config/sequelize-cli.config.test.js`
- `backend/src/database/tests/aggregateInventoryLegacyColumnsMigration.test.js`
- `backend/src/database/tests/aggregateInventoryMaterialUniquenessMigration.test.js`
- `backend/src/database/tests/disposableMasterDataProtectionMigration.test.js`
- `backend/src/database/tests/extrusionPreparationIndexesMigration.test.js`
- `backend/src/database/tests/extrusionSupervisorPermissionReconciliation.test.js`
- `backend/src/database/tests/extrusionSupervisorRbacMigration.test.js`
- `backend/src/database/tests/rankingsMigrationContract.test.js`
- `backend/src/database/tests/userPasswordChangeMetadataMigration.test.js`
- `backend/src/modules/extrusion/services/mixWipEligibility.test.js`
- `backend/src/modules/extrusion/services/racksController.characterization.test.js`
- `backend/src/modules/health/health.service.test.js`
- `backend/src/modules/warehouse/consumptionOrder.controller.characterization.test.js`
- `backend/src/modules/warehouse/consumptionOrder.controller.test.js`
- `backend/src/modules/warehouse/inventoryDomain.service.test.js`
- `backend/src/modules/warehouse/warehouse.controller.consumption-number.test.js`
- `backend/src/modules/warehouse/warehouse.routes.test.js`
- `backend/src/scripts/compare-local-schema-profiles.js`
- `backend/src/scripts/configure-disposable-runtime-acl.js`
- `backend/src/scripts/local-db-backup.js`
- `backend/src/scripts/prepare-disposable-extrusion-actors.js`
- `backend/src/scripts/run-local-integration.js`
- `backend/src/scripts/test-full-line-extrusion.js`
- `backend/src/scripts/test-mix-containers-and-queue.js`
- `backend/src/scripts/test-odc-fifo-fulfillment.js`
- `backend/src/scripts/test-points-1-to-7.js`
- `backend/src/scripts/test-pti-endpoints.js`
- `backend/src/scripts/test-routing-globo-laminado.js`
- `backend/src/scripts/test-silo-hybrid-extrusion.js`
- `backend/src/scripts/test-telares-backflush-flow.js`
- `backend/src/scripts/test-transform-flow.js`
- `backend/src/scripts/test-warehouse-to-telares-integrity.js`
- `backend/src/scripts/testWriteGuard.js`
- `backend/test/corteLaminadoFlow.local.integration.test.js`
- `backend/test/envIsolationGuard.test.js`
- `backend/test/extrusion-pp-packages.local.integration.test.js`
- `backend/test/extrusionFloor.local.integration.test.js`
- `backend/test/extrusionShiftHandoff.local.integration.test.js`
- `backend/test/extrusionTransfer.local.integration.test.js`
- `backend/test/role-creation-policy.test.js`
- `backend/test/telaresE2E.local.integration.test.js`
- `backend/test/user-management-rbac.test.js`
- `backend/test/warehouse-run02-run10.local.integration.test.js`
- `frontend/src/components/layout/Sidebar.telares-operator.test.jsx`
- `frontend/src/modules/identity/presentation/hooks/useIdentityRequests.test.ts`
- `frontend/src/modules/roles/pages/RolesPage.hooks.test.jsx`
- `frontend/src/modules/users/adapters/user.adapter.test.ts`
- `frontend/src/modules/warehouse/presentation/pages/WarehouseInventoryPage.test.tsx`
- `frontend/src/testing/integration/WorkspaceHarness.integration.test.jsx`
- `frontend/src/utils/authHelpers.test.ts`

La CI declarada instala Node 22, ejecuta `backend` security + guard de aislamiento y en frontend ejecuta `npm ci && npm run build && npx vitest run`. El script `backend` `test:unit` incluye las pruebas unitarias y contratos pero no sustituye las corridas industriales; no repetir pruebas ya certificadas por Codex 01. Esta sesión no ejecutó pruebas.

### E. Documentación (32)

Retener como documentación del repositorio/evidencia interna; no forma parte del runtime. `QA_MASTER_REPORT.md` y este runbook deben corresponder al SHA certificado antes de etiquetar.

- `.agents/AGENTS.md`
- `AGENTS.md`
- `docs/architecture/mvc-unit-01/BASELINE.md`
- `docs/architecture/mvc-unit-01/IMPLEMENTATION_AND_VALIDATION.md`
- `docs/architecture/mvc-unit-01/INTEGRATION_REPORT.md`
- `docs/architecture/mvc-unit-01/MVC-02_PROPOSAL.md`
- `docs/architecture/mvc-unit-01/README.md`
- `docs/architecture/mvc-unit-01/RECOVERY_MANIFEST.md`
- `docs/architecture/mvc-unit-01/TEST_EVIDENCE.md`
- `docs/architecture/mvc-unit-02/BASELINE.md`
- `docs/architecture/mvc-unit-02/IMPLEMENTATION_AND_VALIDATION.md`
- `docs/architecture/mvc-unit-02/INTEGRATION_REPORT.md`
- `docs/architecture/mvc-unit-02/MVC-03_PROPOSAL.md`
- `docs/architecture/mvc-unit-02/README.md`
- `docs/architecture/mvc-unit-02/RECOVERY_MANIFEST.md`
- `docs/architecture/mvc-unit-02/TEST_EVIDENCE.md`
- `docs/architecture/mvc-unit-03/BASELINE.md`
- `docs/architecture/mvc-unit-03/CONTROLLER_AND_USE_CASE_MAP.md`
- `docs/architecture/mvc-unit-03/IMPLEMENTATION_AND_VALIDATION.md`
- `docs/architecture/mvc-unit-03/INTEGRATION_REPORT.md`
- `docs/architecture/mvc-unit-03/MVC-04_PROPOSAL.md`
- `docs/architecture/mvc-unit-03/README.md`
- `docs/architecture/mvc-unit-03/RECOVERY_MANIFEST.md`
- `docs/architecture/mvc-unit-03/TEST_EVIDENCE.md`
- `docs/architecture/mvc-unit-03/TRANSACTION_BOUNDARIES.md`
- `docs/audit/INVENTARIO_Y_CONSOLIDACION_DE_PRUEBAS.md`
- `docs/audit/LOCAL_DATABASE_CONSOLIDATION_2026-12-03.md`
- `docs/audit/QA-02-RECONCILIATION-STATUS.md`
- `docs/engineering-readiness/11_REFACTORING_ROADMAP.md`
- `docs/engineering-readiness/closure-audit/05_TEST_CONSOLIDATION.md`
- `docs/qa/GO_LIVE_V1.md`
- `docs/qa/QA_MASTER_REPORT.md`

### F. Excluir del paquete de liberación (7; conservar en el checkout)

- `artifacts/qa-login-check.png` — captura de QA.
- `docs/architecture/mvc-unit-02/extrusion-mvc-unit-02.patch` — parche de auditoría MVC.
- `docs/architecture/mvc-unit-03/odc-mvc-03a.patch` — parche de auditoría MVC.
- `docs/audit/LOCAL_DATABASE_CONSOLIDATION_ADMIN_AUDIT.psql` — herramienta/evidencia local con riesgo de operación; no ejecutar en release.
- `docs/audit/QA-02-schema-matrix-final.json` — evidencia QA.
- `docs/audit/QA-02-schema-matrix-post-index-migration.json` — evidencia QA.
- `output/pdf/justificacion-ajuste-y-reprogramacion-MES21.pdf` — archivo ajeno al runtime MES.

Los grupos suman 151 rutas. Esta clasificación no elimina, mueve ni stagea archivos. Las pruebas y documentos se conservan para evidencia; los siete artefactos anteriores se excluyen del paquete de entrega. Los scripts de QA no se invocan por producción; revisar el artefacto de despliegue antes de su publicación para evitar incluir `.env` local/desechable o credenciales.

### Procedimiento de release cuando Codex 01 entregue certificado

1. Codex 01 entrega el SHA y evidencia de certificación. Comprobar `git status --short`, `git diff --check` y `git diff --name-status`; el manifiesto debe coincidir con las 151 rutas (79 modificadas y 72 nuevas) y con los archivos clasificados. Detenerse ante cualquier cambio nuevo o ruta sin dictamen. No ejecutar `git add -A`.
2. Confirmar checks verdes sobre ese mismo SHA. El workflow actual instala Node 22; corre security check y `test/envIsolationGuard.test.js` en backend; corre en frontend `npm ci && npm run build && npx vitest run` con `VITE_ENV=production`, URL HTTPS definitiva `/api`, `VITE_ENABLE_MOCKING=false`. Obtener del agente funcional evidencia de `backend` `npm run test:unit` y las 20 corridas sobre el SHA final; no repetir suites mutantes ni `db:verify` en DEV/QA permanente.
3. Aceptación formal de UTA, luego PR `develop → uat` y PR `uat → main`; requerir revisión independiente y checks. Para materializar el commit, stagear únicamente el allowlist firmado de código/configuración/migraciones/documentación aprobado, validar `git diff --cached --check` y `git diff --cached --name-status`, y usar `git commit -m "release: TraceFlow MES v1.0.0"`. Push/PR solo tras autorización correspondiente; no se ejecuta ahora.
4. Antes de cualquier migración: verificar con solo lectura identidad proyecto/base/usuario, estado de `sequelize_meta`, extensiones y respaldo recuperable. GitHub Environments ya está configurado: `uat` solo acepta la rama `uat`; `production` solo `main` y exige aprobación manual de `abrahamlopezf`, con bypass administrativo desactivado. El workflow `.github/workflows/migrations.yml` serializa escrituras con el grupo compartido `traceflow-database-write`, `cancel-in-progress: false` y cola `max`. No despachar hasta disponer de credenciales y variables de certificación del candidato. Seleccionar el SHA certificado de `main`.
5. Ejecutar migraciones únicamente mediante `.github/workflows/migrations.yml`, después de certificación y autorización. El workflow valida `APP_ENV`, `DATABASE_EXPECTED_APP_ENV`, host y nombre de base; exige `DATABASE_URL` runtime y `MIGRATOR_DATABASE_URL` directa con usuario separado. Las nueve migraciones candidatas siguen pendientes del dictamen de Codex 01; no agregarlas a `APPROVED_CANDIDATE_MIGRATIONS` sin aprobación funcional. No usar seeder para suplir migraciones ni agregar migraciones al Start Command.
6. Revisar el log y `sequelize_meta`; abortar ante drift, error o migración inesperada. Seeders no son automáticos: solo un plan separado y un artefacto de Master Data aprobado por INTERPLAS, sin usuarios sintéticos, corridas, saldos ficticios ni fixtures. Workflow `seed-catalogs.yml` solo permite `uat` y no debe cambiarse para apuntar a producción sin revisión/autorización.
7. Desplegar manualmente en servicios independientes el mismo SHA de `main` certificado; confirmar Auto-Deploy apagado y previews sin credenciales/Neon producción. Backend `npm start`; frontend build Vite. Ejecutar smoke de solo lectura y rollback de aplicación al SHA anterior si falla. No hacer rollback de esquema automático; restauración solo por procedimiento autorizado.
8. Crear/firmar `v1.0.0` únicamente sobre el commit certificado tras checks, migraciones aprobadas, respaldo/recuperación y smoke verde. Comando de tag preparado para autorización posterior: `git tag -a v1.0.0 <SHA_CERTIFICADO_MAIN> -m "TraceFlow MES v1.0.0"`; publicar con `git push origin v1.0.0` solo tras aprobación. No publicar el enlace ni habilitar operaciones reales antes de la aceptación del propietario.

**Sin ejecución en esta preparación:** no se corrieron builds/tests, migraciones, seeders, commits, push, merges ni despliegues; no se alteró UTA, GitHub ni Neon.

## 16. Aprovisionamiento paralelo con presupuesto $0 — 8 de diciembre de 2026

### Estado comprobado y decisiones

| Área | Evidencia | Estado |
|---|---|---|
| GitHub | Repo `abrahamlopezf/MES2.1`, público. `main=58bc65eb4c6a9c446472b25befc28607ae19a0cd`; `develop` y `uat` creadas desde ese SHA; `almacen=fca996bb129e2ad10f9ecbfc7efc7c45a0ea516d` intacta. | Owner verificó ruleset activo `28995172` sobre `main` y `uat`. Environments `uat` y `production` configurados solo para sus ramas respectivas, sin tags. `production` exige aprobación manual de `abrahamlopezf`; bypass administrativo desactivado. Autoaprobación desactivada por existir un solo revisor. `JWT_SECRET` existente conservado. Credenciales de BD y variables de certificación pendientes del candidato definitivo. No se cambió visibilidad. |
| Cambios locales | Checkout local en `develop`, mismo SHA base `58bc65eb4c6a9c446472b25befc28607ae19a0cd`. Después del cambio: 79 rutas modificadas y 72 no rastreadas (151 entradas en `git status --porcelain`). El agente funcional consultado confirmó que no trabaja actualmente en este checkout. | `git switch -c develop <SHA>` cambió solo la referencia local; no se stagearon cambios. Conteo/SHA antes y después iguales. Sin upstream local `origin/develop` todavía porque no se hizo fetch. No commit/push. |
| Automatizaciones | Workflows existentes utilizan `uat`. | Vercel UTA y proyecto secundario están retenidos con Ignored Build Step = “Don’t build anything” (`exit 0`), confirmado por owner. Render Auto-Deploy `Off` seleccionado, verificado en su control. |
| Vercel UTA | Proyecto `mes-2-1-z7wm`, Production Branch `uat` (guardado). Deployment previo `3btPH2F4c4mWAZSZRnYkynu19D77`, SHA `58bc65eb4c6a9c446472b25befc28607ae19a0cd`; dominio visible `mes-2-1-z7wm.vercel.app`. | Vercel muestra aviso “Branch tracking saved; redeploy a deployment from ‘uat’ to this environment” y botón Redeploy; redeploy no ejecutado. Dominio y deployment previo permanecen listados. Ignored Build Step retenido (`exit 0`), según confirmación del owner. |
| Render UTA | Servicio `mes-backend`, ID `srv-d9ppcqvqj5pc73bio2j0`, branch `uat`, Live SHA `58bc65eb4c6a9c446472b25befc28607ae19a0cd`, Free/Oregon; URL `mes-backend-3oux.onrender.com`. | La consola muestra enlace Git al branch `uat`, deployment Live y subdominio Render asignado. Auto-Deploy `Off` figura como seleccionado en el editor. Sin redeploy; servicio sigue Live en SHA anterior. |
| Neon UTA | `Sistema Enterprise MES`, ID `dark-lake-98119270`, PostgreSQL 18, región AWS US East 1; 49.06 MB, 0.23 CU-h desde 30-Nov-2026. | Solo evidencia observada/confirmada por el owner; no cambio ni conexión. |
| Neon Producción | `TraceFlow Producción`, ID `calm-butterfly-07615137`, Free, PostgreSQL 18, AWS US East 1, branch `production` (`br-misty-haze-aqp18ewv`), DB `traceflow_prod`. | Creado vacío e independiente. Consulta de solo lectura confirmó cero tablas de aplicación. No se ejecutaron migraciones/seeders ni se compartieron credenciales. |
| Producción backend/frontend | Neon Free vacío existe (`calm-butterfly-07615137`); no hay servicios Render productivos ni proyecto Vercel productivo. | Se prepararon parámetros para Render Static Site Free (`frontend`) y Render Web Service Free (`backend`). El estático es apto técnicamente para el bundle, sujeto a cuotas compartidas; el API Free no es apto para operación industrial continua. No hay URLs productivas asignadas. |

**Estado de transición UTA:** ambos proveedores siguen `uat` como rama de seguimiento. Render no se redeployó y sigue Live en SHA `58bc65eb…`; Auto-Deploy `Off` aparece seleccionado. El alias habilitado `https://mes-backend-3oux.onrender.com` sigue asignado. Vercel no se redeployó: el panel deja el redeploy pendiente; el deployment `3btPH2F4c4mWAZSZRnYkynu19D77` y alias de producción `https://mes-2-1-z7wm.vercel.app` siguen presentes. Los builds Vercel están retenidos con Ignored Build Step `exit 0` en UTA y proyecto secundario, según verificación del owner. No ejecutar redeploy. La rama local es `develop` y conserva SHA/151 rutas. Ramas GitHub/ruleset ya configurados; no repetir. No hacer migraciones, escrituras ni publicación.

### Git y protecciones

La secuencia es `develop → PR → uat → validación/aceptación → PR → main`. UTA frontend/backend están confirmados en el mismo SHA. Las ramas ya fueron creadas por el owner; los comandos siguientes son solo referencia histórica y no deben repetirse:

```powershell
# Consultar referencias inmediatamente antes de crear; detenerse si ya existen.
git ls-remote --heads origin develop uat main almacen
# Solo después de verificar Ignored Build Step en los dos proyectos Vercel:
git push origin 58bc65eb4c6a9c446472b25befc28607ae19a0cd:refs/heads/develop
# Crear uat desde el SHA UTA confirmado:
git push origin 58bc65eb4c6a9c446472b25befc28607ae19a0cd:refs/heads/uat
```

No ejecutar desde el checkout sucio ni stagear cambios concurrentes. El owner confirmó que ruleset `28995172` está activo para `main`/`uat`; se debe revisar su detalle para saber qué aprobaciones y checks exige. No repetir su creación. Los rulesets de repos públicos están disponibles en Free.

### Costo $0 y dimensionamiento

- **Neon Free**: $0, sin tarjeta para Postgres; 100 CU-h/proyecto/mes, 1 GB storage, 5 GB egress, hasta 2 CU (8 GB RAM), 10 branches, escala a cero después de 5 minutos. Al llegar a 100 CU-h o 5 GB egress se suspende el cómputo hasta el siguiente periodo; sobre 1 GB, las operaciones que aumenten almacenamiento fallan. Free dispone de restore de hasta 6 horas o 1 GB de cambios y un snapshot. Storage multi-AZ y PgBouncer hasta 10,000 conexiones pooled por compute son capacidades de plataforma, no una garantía de SLA/capacidad de operaciones. [Tabla y cuotas Neon](https://neon.com/pricing).
- **Comparación solo informativa, no opciones autorizadas**: Launch cobra $0.106/CU-h, permite hasta 16 CU, 500 GB egress y restore hasta 7 días. Scale cobra $0.222/CU-h, permite hasta 56 CU, declara SLA, red privada y restore hasta 30 días. Storage es $0.35/GB-mes en ambos; historial/PITR se factura por cambios. Ninguno puede contratarse bajo $0. [Planes Neon](https://neon.com/pricing).
- **Consumo por compute**: 0.25 CU agota 100 CU-h a 400 h activas; 0.5 CU a 200 h; 1 CU a 100 h. A 8 horas/día por 21 días serían 42/84/168 CU-h. Para un mes de 730 h continuas serían 182.5/365/730 CU-h. Por tanto, 0.25 CU no sostiene operación continua en Free; 0.5 y 1 CU exceden antes. Varios compute endpoints consumen cuota adicional. El backend tiene pool máximo 10 por proceso; con N procesos puede solicitar hasta 10×N conexiones y se debe dimensionar con picos medidos, no con el límite de PgBouncer.
- **Almacenamiento real/concurrencia**: no hay lectura de las métricas de UTA/Neon. Los 2,972 maestros no permiten inferir bytes. No hay dato observado de CU-h, DB size, egress, conexiones pico, memoria/CPU ni carga por turno. No declarar que Free basta. Owner debe aportar export/capturas sin secretos: storage actual y crecimiento, compute-hours, egress, conexiones activas/pico, utilización CPU/memoria, latencia p95 y usuarios simultáneos.
- **Disponibilidad/recuperación**: Neon anuncia storage multi-AZ por defecto, pero Free tiene límites de cómputo y restore muy cortos, sin afirmar SLA contractual. Render Free duerme tras 15 min sin HTTP/WebSocket, tarda aproximadamente un minuto en volver, tiene 750 horas gratuitas compartidas por workspace/mes, filesystem efímero y puede suspender servicios al agotar cuota; Render dice no usar Free en producción. [Free Render](https://render.com/docs/free). Con estos términos no se certifica continuidad de una planta.
- **Render Pro workspace**: no es indispensable para crear servicios Free; el plan workspace y el compute del servicio son independientes. Pagar Pro no quita límites del compute Free. No contratarlo ni usar una prueba.
- **Vercel**: Hobby excluye uso comercial/personal business. Es incompatible con prestar TraceFlow MES a INTERPLAS como servicio comercial bajo el mandato de $0. No crear el nuevo proyecto ahí ni mover UTA. Requiere decisión posterior del owner sobre una alternativa permitida, sin cambiar proveedor ahora. [Vercel Hobby](https://vercel.com/docs/plans/hobby).
- **Render Static Site**: el ajuste preparado es Root `frontend`, build `npm ci && npm run build`, publish `dist`, y Rewrite `/* → /index.html`; HTTPS/CDN administrados. La documentación de Render no impone la misma cláusula Hobby de uso personal/no comercial de Vercel; sus términos/AUP siguen aplicando y prohíben usos comerciales no autorizados. El sitio consume bandwidth/pipeline compartidos. Crear el sitio inicia el primer deploy y push puede publicar; no crear antes de la certificación del SHA. [Render Static Sites](https://render.com/docs/static-sites), [Render Terms](https://render.com/terms), [Acceptable Use](https://render.com/acceptable-use).
- **Medición de consumo**: registrar semanalmente cuotas desde paneles existentes; establecer alertas de cuota y bloquear uso pagado/overage si el proveedor lo permite. Si se llega a umbral Free, detener tráfico/pruebas o aceptar interrupción autorizada; no crear mecanismos para evadir límites. Actualmente no hay credenciales de solo lectura ni métricas compartidas.

### Respaldo externo y restauración

Neon Free no basta como único respaldo. Usar únicamente almacenamiento cifrado fuera del repositorio ya existente y controlado por INTERPLAS, sin contratar nube nueva:

```powershell
pg_dump --format=custom --no-owner --file=<RUTA_PROTEGIDA_FUERA_DEL_REPO> <CONEXION_AUTORIZADA>
pg_restore --list <RUTA_PROTEGIDA_FUERA_DEL_REPO>
```

No registrar URI/contraseñas en shell history o documento; `CONEXION_AUTORIZADA` debe venir del gestor seguro. Verificar restore en una base aislada autorizada, con identidad comprobada. No hay datos productivos ni autorización para backup/restore remoto hoy. Si INTERPLAS no dispone de medio externo cifrado y una instancia de recuperación gratuita/aprobada, RPO/RTO queda pendiente; no crear servicios con costo.

### Instrucciones para el propietario y pasos pendientes

1. **UTA**: rama `uat` ya configurada en Vercel y Render. Conservar redeploy pendiente; ejecutarlo solo con candidato certificado y autorización de liberación. No cambiar de nuevo la rama. Aliases actualmente observados: `mes-2-1-z7wm.vercel.app` y `mes-backend-3oux.onrender.com`.
2. **GitHub**: `develop`, `uat` y ruleset activo `28995172` ya confirmados. No recrear ramas ni reglas; `almacen` sigue intacta.
4. **Neon UTA**: solo lectura adicional de egress, conexiones pico y política de backup para dimensionar. Project ID, región, versión, almacenamiento y CU-h actuales ya están documentados. No copiar connection strings.
5. **Neon Producción**: proyecto Free independiente ya creado y verificado sin tablas de aplicación. No crear usuarios/roles de aplicación, conectar servicios, migrar ni cargar datos hasta certificación y aprobación específica.
6. **Render Producción**: no crear recursos que inicien un primer build/deploy todavía. El frontend estático tiene parámetros listos para Render Free, pero no se publicará hasta que el SHA esté certificado. La URL `*.onrender.com` se asignará al crear el sitio; el backend Free sigue bloqueado como opción de operación industrial por suspensión/cuotas.

7. **URL definitiva**: no disponible. Solo la asignación por proveedor al crear y validar DNS/HTTPS confirma URL. No comunicar aún `traceflow-prod.vercel.app` ni `traceflow-api-prod.onrender.com` como enlaces existentes.
8. **Seguridad repo público**: el código fuente, workflows, migraciones y errores quedan visibles públicamente. Para sistema industrial privado conviene evaluar repo privado, revisar historial y rotar credenciales históricas si alguna siguiera válida; no cambiar visibilidad ahora. En GitHub Free, revisar qué protecciones quedan disponibles si se hace privado antes de aprobar el cambio.

**Acción de propietario pendiente:** ninguna para la transición de ramas UTA; ambos paneles muestran seguimiento `uat`, los aliases existentes y los despliegues retenidos. El redeploy de Vercel debe esperar a certificación y autorización de liberación. Render Static Site Free queda preparado en papel como frontend $0, sujeto a que el primer build use exclusivamente el SHA certificado; el backend Render Free no ofrece continuidad adecuada para la planta. Resolver esa limitación antes de declarar GO-LIVE. Mantener Neon Producción vacío. No publicar código, conectar datos productivos, migrar ni cargar datos.

## 10. Addendum — catálogo oficial, Ponytail y entrega parcial (10/12/2026)

### Ponytail

- Skill instalada una sola vez para el proyecto en `.agents/skills/ponytail/SKILL.md` mediante `npx --yes skills add DietrichGebert/ponytail --agent codex --skill ponytail`.
- Origen: repositorio público `DietrichGebert/ponytail`, rama `main`; `package.json` upstream declara versión 5.3.3 y licencia MIT. La skill local fue leída y su SHA-256 es `F18008471528F0ADDE90A560D053F85935EED5CEE26C447B7177AD24472BCF32`.
- El instalador copió solo la skill. No se habilitaron hooks ni plugins ni se instalaron dependencias del MES. Codex 01 confirmó que ya la ve y aplicará FULL; no reinstalar.

### Catálogo oficial de Almacén

- Fuente original y matriz preservadas fuera del repositorio en `LOCALAPPDATA\TraceFlow`; el subdirectorio de resolución y su evidencia tienen ACL exclusivo del propietario. El SHA-256 de la fuente y de la matriz se conserva en el manifiesto privado. No se modificó el Excel fuente.
- Alcance ya extraído: 1,120 filas de origen, 37 comentarios y 108 anotaciones. Almacén 1 y 2 se combinan como un único ámbito; las 29 filas verdes bajo `GRANDES ESPACIOS ELECTRICOS` quedan excluidas. Las existencias/columnas numéricas no se importan; “NO HAY EXISTENCIA” no se interpreta como cero.
- Resultado de conciliación documental: 1,091 filas en alcance, 507 con resolución semántica automatizada (424 coincidencias y 83 actualizaciones con clave/familia inequívocas), y 584 pendientes (68 coincidencias sin vínculo/familia inequívocos, 101 divergencias de identidad y 415 altas sin familia obligatoria). De 93 grupos de clave reutilizada, 8 se resolvieron por firma exacta y familia actual; 85 requieren decisión. No se proponen familias nuevas. Los 135 registros vigentes ausentes se conservan.
- Referencias opcionales no coincidentes: 473 valores agrupados (437 tipos, 29 marcas, 7 localidades). No bloquean el registro del material; no se crean equivalencias ni ubicaciones sugeridas automáticamente. Tres claves con caracteres incompatibles con el patrón de `internal_code` también necesitan una regla aprobada. Ninguna cantidad, inventario ni movimiento se prepara para carga.
- Un Excel privado único contiene los casos no resueltos: `LOCALAPPDATA\TraceFlow\catalog-resolution-20261210\resolucion_catalogo_almacen.xlsx`. El lote automático pendiente de validación real está en `catalogo_candidato_automatico.json`; ambos hashes y conteos constan en `resolution_manifest.json`. Son artefactos privados, no archivos para Git.
- Se agregó un importador en `backend/src/modules/materials/catalog-import/` y `backend/src/scripts/importMaterialCatalog.js`. El dry-run de fixtures cubre referencias, IDs, colisiones, campos opcionales, idempotencia y rollback; no hubo dry-run contra base real porque no hay conectividad/credenciales verificables. El dry-run DB es de solo lectura; apply solo permite Production con transacción serializable, bloqueo advisory, conflictos resueltos, referencia aprobada coincidente y destino validado. Requiere URL directa/rol de carga independiente de runtime/migrador; verifica privilegios limitados a `materials` y `material_codes`, sin delete, truncate, DDL, membresías ni escrituras en otras tablas. Rechaza LOCAL/UTA/DEV y nunca carga saldos.
- Acceso a datos pendiente: el proceso de esta sesión recibe `EACCES` al abrir TCP `127.0.0.1:5432`; Windows también denegó lectura del Service Control Manager, así que no se puede afirmar si PostgreSQL está detenido o solo aislado del proceso. No hay `DATABASE_URL`, `APP_ENV` ni variables de identidad de destino en el entorno de esta sesión; tampoco un conector autenticado a Neon/UTA. No se inspeccionaron secretos.
- Repositorio confidencialidad: la fuente nueva se excluye por `.gitignore`. El libro vigente anterior ya está rastreado en el repositorio público; no se alteró ni cambió visibilidad. Retirar contenido ya publicado/histórico requiere una decisión del propietario y una estrategia independiente de revocación.

### Procesos, entrega y bloqueos actuales

- Contrato de áreas: **Laminado** y **Liner (Globo)** son dos procesos; Liner y Globo no se separan. Mantener `LAMINADO` y el identificador único aprobado para `LINER_GLOBO` en usuarios, RBAC, catálogos y manuales.
- Se añadieron un manual técnico preliminar y un manual de usuario parcial en `docs/delivery/`. El manual de usuario no es publicable: falta evidencia por rol/dispositivo sobre el candidato final. Los listados de usuarios UTA y la matriz final de roles/permisos esperan lectura autenticada y dictamen funcional; no se registraron cuentas ni contraseñas.
- Este addendum no cambia el dictamen de liberación: **Producción NO LISTA**. No existe URL productiva confirmada; no se cargaron datos, no se ejecutaron migraciones, no hubo commits/push/despliegues ni cambios remotos. Presupuesto sigue en $0.
- Decisiones necesarias para cerrar catálogo: resolución autorizada de claves/atributos divergentes, familias y referencias obligatorias, seis localidades faltantes, y campos de unidad/presentación cuando Interplas confirme su fuente. Después: leer BD objetivo por conexión autorizada, generar dry-run y solicitar autorización específica antes de ejecutar carga transaccional.
- Verificación actual focalizada del importador: 18/18 pruebas sintéticas pasan; `npm run security:check` pasó con 0 hallazgos en 13,397 archivos. Esto no sustituye la certificación funcional ni un dry-run conectado a la base objetivo.
- Intervención mínima para continuar datos: habilitar lectura de loopback PostgreSQL local para esta ejecución (o que el propietario ejecute las consultas aprobadas allí) y entregar por medio privado una exportación SELECT-only de usuarios/áreas/roles/permisos/catálogos/PTI/operaciones de UTA, sin contraseñas, hashes ni tokens. No hay credenciales DB ni conectores autenticados en la sesión. La cuenta/exportación debe limitarse a esas columnas y no incluir datos operativos personales innecesarios.
- El Neon de Producción se creó vacío según verificación previa de consola, pero no fue reconectado en esta intervención; antes de cualquier carga el propietario debe confirmar otra vez cero tablas/operaciones y proporcionar una identidad de lectura del destino. No se ejecutó SQL remoto. Las altas de catálogo siguen esperando la decisión agrupada de familias/identidades y un dry-run real.
- El manual de usuario permanece parcial y sin evidencia de navegador/rol en este turno. Codex 01 recibió la solicitud de evidencias reales por módulo, rol, estado y viewport al concluir la certificación; no se inventaron pantallas ni se repitieron sus pruebas.

## 11. Exportación privada de datos de solo lectura — 10 de diciembre de 2026

- El propietario confirmó PostgreSQL 18 (`postgresql-x64-18`) activo, TCP `127.0.0.1:5432` accesible desde PowerShell. El proceso Codex sigue recibiendo `EACCES` al abrir ese socket; es una limitación de ejecución de esta sesión, no un servicio detenido. No se modificaron Windows, firewall ni configuración PostgreSQL.
- Se añadió `backend/src/scripts/exportMasterDataReadOnly.js`. Valida `APP_ENV` mediante `dbGuard`, comprueba identidad efectiva dentro de una transacción `REPEATABLE READ, READ ONLY`, requiere el destino remoto esperado para UTA/Producción, exporta solo columnas permitidas bajo `%LOCALAPPDATA%\TraceFlow`, excluye `TEST_ONLY`, cuentas sintéticas obvias, credenciales, hashes, tokens, QR y filas operativas. Solo exporta conteos operativos; devuelve `zeroOperationsVerified=false` si faltan tablas esperadas o aparece un registro/balance. El proceso imprime identidad, conteos y SHA del archivo, nunca los registros.
- Correr localmente en PowerShell desde el checkout autorizado:

```powershell
$ErrorActionPreference = 'Stop'
$oldAppEnv = $env:APP_ENV
Push-Location 'C:\Users\maicr\OneDrive\Desktop\Demo\backend'
try {
  $env:APP_ENV = 'local'
  node src/scripts/exportMasterDataReadOnly.js
  if ($LASTEXITCODE -ne 0) { throw "Exportación detenida con código $LASTEXITCODE" }
} finally {
  $env:APP_ENV = $oldAppEnv
  Pop-Location
}
```

- El archivo se crea con nombre único en `%LOCALAPPDATA%\TraceFlow\catalog-resolution-20261210\`; no copiarlo al repo, correo ni chat. Usuarios no se declaran autorizados automáticamente: todo usuario real no marcado como QA/test/demo queda `REQUIRES_OWNER_AUTHORIZATION` y requiere revisión del propietario. Laminado y Liner (Globo) permanecen dos áreas/procesos; Liner y Globo siguen unificados.
- Para UTA/Neon, la misma utilidad solo procede con `APP_ENV=uat` o `production` y el `DATABASE_URL`/`DATABASE_EXPECTED_APP_ENV`, `DATABASE_EXPECTED_HOST`, `DATABASE_EXPECTED_NAME` ya disponibles desde el mecanismo seguro autorizado. No están disponibles en esta sesión y no se intentó extraerlos. El `dbGuard` rechaza destino ambiguo. Las cuentas deben tener SELECT de lectura; si falta un privilegio, el export se detiene sin producir salida parcial.
- Dry-run local del importador del catálogo (no aplicar; el comando omite intencionalmente `--apply`):

```powershell
$ErrorActionPreference = 'Stop'
$oldAppEnv = $env:APP_ENV
Push-Location 'C:\Users\maicr\OneDrive\Desktop\Demo\backend'
try {
  $env:APP_ENV = 'local'
  $report = Join-Path $env:LOCALAPPDATA ("TraceFlow\catalog-resolution-20261210\catalog-dry-run-local-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
  node src/scripts/importMaterialCatalog.js --input (Join-Path $env:LOCALAPPDATA 'TraceFlow\catalog-resolution-20261210\catalogo_candidato_automatico.json') --report $report
  if ($LASTEXITCODE -ne 0) { throw "Dry-run detenido con código $LASTEXITCODE" }
} finally {
  $env:APP_ENV = $oldAppEnv
  Pop-Location
}
```

- Verificación sintética focalizada: 22/22 pruebas del exportador/importador pasaron; `npm run security:check` pasó con 0 hallazgos en 13,399 archivos.
- **Resultado reportado por el propietario:** `catalog-dry-run-local-20261210-211752.json` es modo `dry-run`, `APP_ENV=local`, `applied=false`; reportó 425 sin cambios, 73 actualizaciones propuestas, 0 altas, 75 advertencias de referencias opcionales y 9 conflictos `FAMILY_REASSIGNMENT_REQUIRES_REVIEW`, sin error transaccional. El código 2 corresponde a `conflicts.length > 0` en este reporte; no indica fallo de ambiente o conexión. Las advertencias no bloquean porque tipo y marca son opcionales. El dry-run procesó el lote automático de 507, no las 1,091 filas. Las nueve incidencias no se consideran conciliadas hasta demostrar que entrada y snapshot corresponden a este reporte.
- La exportación privada local se creó correctamente, valida la base `sistema_enterprise` dentro de una transacción de solo lectura y tiene SHA-256 `A4C225275588BC2BB947ADA4EC3823B8C20F7037EF38B360D812067CF4DDDD3E`. Corresponde a LOCAL/DEV: contiene operaciones y existencias, por lo que `zeroOperationsVerified=false`; no sirve como fuente de usuarios de UTA ni como evidencia de cero operaciones en Neon Producción. No se realizaron cargas.
- Cruce adicional de altas con el catálogo local: se proponen 62 familias existentes para 415 altas, agrupadas por coincidencia Unicode-normalizada exacta y familia única (50) o descripción inequívoca contra una categoría y sus ejemplos vigentes (12). No se fusionan identidades ni se proponen familias nuevas. Las 353 altas restantes necesitan decisión industrial. En los grupos de clave reutilizada hay variantes que coinciden exactamente con una identidad local, pero el archivo local capturado no incluye `deleted_at`; la reutilización de esos IDs queda pendiente de confirmar su estado histórico.
- No usar `OTR-` como clasificación temporal por ahora. El importador marca las altas como `DRAFT` e inactivas y ODC/fórmulas/extrusión filtran inactivas, pero Recepción solo comprueba que el material exista y permite recibirlo. No está demostrado el bloqueo global de todos los flujos.
- El inventario LOCAL lista usuarios y RBAC de desarrollo, no candidatos autorizados de UTA. No copiar usuarios, roles, referencias PTI ni saldos locales a Producción. La preparación de usuarios reales requiere un export separado autenticado en UTA; la base productiva no se verificó en esta ejecución.
- Se actualizó el exportador para incluir `deleted_at` del catálogo de materiales, necesario para distinguir referencias históricas, y después se ajustó para la conexión UTA de mínimo privilegio (solo columnas explícitas, PK para conteos, FK/PK desde `pg_catalog`). El snapshot local anterior no se vuelve a exportar. La siguiente ejecución autorizada es sobre UTA, con destino validado y acceso temporal:

```powershell
$ErrorActionPreference = 'Stop'
$oldAppEnv = $env:APP_ENV
Push-Location 'C:\Users\maicr\OneDrive\Desktop\Demo\backend'
try {
  $env:APP_ENV = 'uat'
  node src/scripts/exportMasterDataReadOnly.js
  if ($LASTEXITCODE -ne 0) { throw "Exportación UTA detenida con código $LASTEXITCODE" }
} finally {
  $env:APP_ENV = $oldAppEnv
  Pop-Location
}
```

- Si `DATABASE_URL` y la identidad esperada de UTA no están disponibles en ese contexto, el `dbGuard` detendrá la consulta; no copiar secretos a chat/archivos. Esta solicitud UTA es necesaria para identificar usuarios autorizados y validar relaciones/IDs antes del paquete productivo. No repetir el dry-run hasta integrar las resoluciones aprobadas; no aplicar ni cargar cambios.

### Verificación del archivo privado del propietario — 10/12/2026

- El reporte `catalog-dry-run-local-20261210-211752.json` existe y confirma `mode=dry-run`, `APP_ENV=local`, destino `127.0.0.1/sistema_enterprise` y `applied=false`. `importMaterialCatalog.js` fija `process.exitCode=2` si hay conflictos o error transaccional. En este reporte hay 9 conflictos de validación `FAMILY_REASSIGNMENT_REQUIRES_REVIEW`, 73 actualizaciones, 425 sin cambios y 75 advertencias opcionales; no contiene `transactionError`. Por tanto, el código 2 reportado corresponde a conflictos esperados, no a configuración ni a conexión.
- La exportación adyacente es LOCAL, de solo lectura y SHA-256 `A4C225275588BC2BB947ADA4EC3823B8C20F7037EF38B360D812067CF4DDDD3E`; sus 2 tablas operativas esperadas faltantes hacen que `zeroOperationsVerified=false`. No acredita estado de UTA o Producción.
- El par de archivos privados adyacentes (candidato de 507 filas y exportación) no reproduce esos resultados al recalcular el plan puro: obtiene 0 conflictos, 82 actualizaciones, 425 sin cambios y 76 advertencias. El reporte no registra hashes de entrada/snapshot, por lo que no se demuestra que usara ese par o el mismo estado de base. No resolver ni aplicar las 9 incidencias hasta repetir solo el dry-run contra una entrada y destino identificados inequívocamente; no hace falta repetir extracción ni exportación inicial.
- El cruce privado de las claves afectadas muestra claves de cliente reutilizadas para materiales distintos; el snapshot adyacente contiene pares familia/clave que identifican los materiales por separado. Esto respalda no reasignar familias por clave sola, pero no sustituye la reconciliación de entrada/snapshot indicada arriba.
- El exportador ahora selecciona solo columnas permitidas, cuenta operaciones mediante la primera columna PK y obtiene PK/FK desde `pg_catalog`; ya no serializa filas completas, lee saldos de `pti_racks` ni requiere privilegios `REFERENCES`. Prueba focalizada: 5/5; `npm run security:check`: 0 hallazgos en 13,401 archivos. Sin conexión UTA, cambios de base ni carga.
- Pendiente de intervención del propietario: ejecutar el SQL de rol temporal de solo lectura en `Sistema Enterprise MES` (Project ID `dark-lake-98119270`, branch UI `production`, database `neondb`) y ejecutar el bloque PowerShell con el hostname canónico UTA independiente. El SQL valida base/usuario y privilegios efectivos; el hostname y Project ID deben confirmarse visualmente en la consola porque PostgreSQL no expone el Project ID Neon al script. No ejecutar en el proyecto TraceFlow Producción.

## 12. Cierre del acceso de lectura UTA e identificación del catálogo — 10 de diciembre de 2026

- Artefactos separados listos: [UTA_TEMP_READER.sql](UTA_TEMP_READER.sql) y [Run-UtaMasterDataExport.ps1](Run-UtaMasterDataExport.ps1). No se ejecutó el SQL ni se abrió conexión remota. El SQL acepta únicamente `neondb`/`neondb_owner`/PostgreSQL 18 y crea solo el rol nuevo `traceflow_uat_reader`, con `NOINHERIT`, límite de 2 conexiones, `default_transaction_read_only=on` y expiración a 24 horas. Genera una contraseña aleatoria para copia privada. No modifica `PUBLIC`, `neondb_owner`, ACL de cuentas existentes ni datos.
- El grant es de `SELECT` por columnas de la lista exacta `SAFE_TABLES` del exportador; para el conteo solo agrega la primera columna PK de cada una de las 22 tablas operativas enumeradas literalmente en el script. No consulta cantidades de inventario. La comparación estática confirmó 36/36 tablas y columnas iguales y 22/22 tablas operativas alineadas. El SQL comprueba permisos efectivos de tabla y columna (incluidos `INSERT`, `UPDATE`, `REFERENCES`, `DELETE`, `TRUNCATE` y `MAINTAIN`), `CREATE` en base/esquemas, accesos a esquemas, secuencias y rutinas `SECURITY DEFINER`; aborta si encuentra un camino efectivo de escritura o ejecución privilegiada. No otorga secuencias ni ejecución de rutinas.
- El resultado SQL lista tablas/columnas obligatorias ausentes, claves primarias faltantes, privilegios efectivos y `rolvaliduntil`. El exportador marca `exportComplete=false` si falta cualquier tabla o columna obligatoria; el procedimiento PowerShell verifica identidad UTA (`neondb`, `traceflow_uat_reader`, host confirmado) y conserva un reporte parcial pero falla explícitamente si la exportación está incompleta. La sintaxis PowerShell fue validada localmente; no se simuló una conexión. Tras exportar, detener el proceso lector y ejecutar la sección de revocación del SQL; esta revoca ACL del rol y lo deja `NOLOGIN` con contraseña nula. `NOLOGIN` no cierra sesiones ya abiertas: el exportador debe terminar para cerrar la suya y cualquier sesión residual se revisa/termina por separado si el rol administrador lo permite.
- Evidencia privada del catálogo, sin reescritura: entrada `catalogo_candidato_automatico.json` SHA-256 `039D143DD787074291B1FBF61C83FDD20963FF6C2D5DAC63AEAF872B43207F6A`; snapshot exportado LOCAL `master-data-export-local-1796959067675.json` SHA-256 `A4C225275588BC2BB947ADA4EC3823B8C20F7037EF38B360D812067CF4DDDD3E`; reporte histórico de dry-run SHA-256 `15F28EF70B676D4420137BA99AC5F8721C66F1538F87971C972AA9E8479A4623`. El reporte histórico se conserva byte por byte. El cruce de sus nueve coordenadas hoja/fila con el par candidato/export encontró 9 de 9 filas y 9 identidades distintas por familia, clave de artículo y descripción normalizada; no requiere reasignar esas familias ni fusionar IDs. La repetición determinista del plan puro con ese par produce 0 conflictos, 82 actualizaciones propuestas, 425 sin cambios, 76 advertencias opcionales y 0 altas. Esto no vincula retrospectivamente el reporte viejo al par (no guardó hashes); tampoco es un dry-run conectado a UTA/Producción ni autorización para aplicar cambios.
- `importMaterialCatalog.js` ahora registra SHA-256 del archivo de entrada, hash serializado del snapshot Sequelize, identidad de base/host/rol, fecha ISO, versión de paquete y hash del propio importador. Los reportes usan creación exclusiva (`wx`) para no reemplazar evidencias. Resultado `validation_conflicts` usa código 2; fallo de ejecución/commit usa `transaction_error`, código 3 y mensaje que exige verificar el resultado antes de reintentar; fallos anteriores a la clasificación permanecen como código 1. Prueba sintética focalizada cubre clasificación y hash.
- Clasificación agrupada actual: la matriz privada contiene 410 filas bloqueadas por familia no explícita/no conciliada y 201 colisiones de una clave para productos distintos; no se asigna familia por prefijo ni clave sola. No hay evidencia para proponer una familia nueva. La propuesta anterior de familias existentes requiere validar estado/identidad contra una exportación UTA autorizada; atributos o relaciones opcionales sin referencia única se conservan pendientes y no bloquean por sí solos el alta. Los 135 registros ausentes continúan conservados. Las 29 filas verdes GEE permanecen excluidas y las dos hojas de localidades siguen consolidadas según la instrucción del propietario; no se cargan existencias.
- El PowerShell pide la URL temporal de forma segura, vacía variables heredadas, impone `APP_ENV=uat`, hostname directo confirmado (sin pooler), base/rol/SSL, exporta solo bajo `%LOCALAPPDATA%\TraceFlow` y restaura las variables del proceso. Se requieren dos acciones del propietario: (1) verificar el proyecto/branch en Neon Console, ejecutar el archivo SQL y copiar la contraseña mostrada únicamente al prompt local; (2) ejecutar el `.ps1` y después la sección de revocación. No compartir conexión, contraseña ni exportación en Git, correo o chat.

## 13. Diagnóstico de exportación UTA — 11 de diciembre de 2026

- Export privado verificado: `master-data-export-uat-20261211-005414.json`, SHA-256 `E45844297A4147700802605CBD0D240190C76CE84113FB78C4CE1329B60936BD`. Identidad: perfil UTA, base `neondb`, rol `traceflow_uat_reader`, transacción de solo lectura; hostname esperado coincide con el endpoint confirmado. 29 listas disponibles; `exportComplete=false`, `zeroOperationsVerified=false`. El JSON permanece fuera del repositorio.
- Tablas faltantes: `globo_runs`, `laminado_runs`, `material_categories`, `material_subcategories`, `shifts`, `storage_location_statuses`, `storage_location_types`, `storage_locations`, `warehouses`. La inspección de catálogos usa `pg_catalog` para enumerar las tablas, así que su ausencia no se explica por grants `SELECT`. Cinco expectativas no concuerdan con el esquema/migraciones actuales: los dos nombres de corrida no se crean en la cadena local; las migraciones finales eliminan `material_categories` y `material_subcategories`; el turno de Extrusión se guarda como `SystemSetting` JSON, no en una tabla `shifts`. Los cuatro `storage_*`/`warehouses` tienen modelos y rutas en el código, pero no migraciones versionadas que creen esas tablas: son una brecha de instalación si se mantienen en el alcance de v1.0.0; no resolver con `sync` ni datos copiados.
- Columnas faltantes: `subareas.code`, `tags.code`, `production_boms.product_material_id`, `production_boms.status`, `production_bom_items.production_bom_id`, `production_bom_items.quantity`, `production_bom_items.unit`, `production_bom_items.sort_order`, `extruders.description`, `looms.area_id`, `pti_products.empty_spool_weight_kg`, `pti_products.unit_weight_includes_spool_tare`, `pti_products.net_unit_weight_kg`. Once son errores de contrato del exportador frente a la estructura persistida local: subáreas usa `nomenclature`; tags no define `code`; BOM usa otras columnas (incluido `bom_id`, `required_quantity` y `required_unit`); `net_unit_weight_kg` es `DataTypes.VIRTUAL`. No deben añadirse a UTA para satisfacer la exportación. Las dos columnas restantes son persistidas y pertenecen a `20261210120000-add-pti-weight-profile-and-floor-wip.js`; UTA no debe migrarse en esta intervención.
- Las 13 brechas de columnas de `information_schema.columns` no prueban por sí solas si una columna persistida existe pero no fue concedida: esa vista filtra por privilegio. El SQL de creación ya concede cada columna permitida que el propietario encuentra y devuelve `required_columns_missing`. Consultar ese resultado de la misma ejecución permite distinguir existencia física de falta de grant; no ampliar permisos. Si no se conservó, el propietario puede consultar solo los dos campos PTI del migrador desde su sesión autorizada. No se necesita consulta remota para clasificar los once nombres ajenos al esquema local.
- `zeroOperationsVerified=false` es correcto: el snapshot registra movimientos/inventarios/lotes/ODC y preparación/trazabilidad existentes, tiene dos racks y además no encuentra dos nombres de operación de la allowlist. Solo se exportaron conteos, no filas de esos procesos. No copiar racks ni ningún registro operativo a Producción; la exportación no es un snapshot íntegro ni demuestra una base vacía.
- Reconciliación propuesta: usar las 29 listas como evidencia privada de comparación, no como carga automática; regenerar el contrato del exportador desde las tablas/columnas persistidas del candidato certificado; mapear los BOM a los nombres canónicos sin renombrar datos; retirar los campos virtuales; mapear las corridas a sus tablas reales antes de calcular “cero operaciones”. Para los cuatro catálogos de almacenamiento, Codex 01 debe confirmar uso en v1.0.0 y entregar migraciones reproducibles o excluir sus rutas del alcance certificado. Los perfiles de tara solo se completan con ficha técnica/dato real aprobado; no calcularlos ni inventarlos. Usuarios y RBAC exportados son candidatos sujetos a autorización individual.
- TLS: el proceso local usa `pg@8.22.0`/`pg-connection-string@2.14.0`. El aviso estándar de este parser indica que `require`, `prefer` y `verify-ca` hoy se comportan como alias de `verify-full` y cambiarán a semántica libpq en una versión mayor. El backend remoto además configura `rejectUnauthorized=true`; usar explícitamente `sslmode=verify-full` en la URL UTA/productiva elimina la ambigüedad futura y verifica CA y hostname. No modificar ni consultar UTA por este ajuste.

## 14. Continuación de catálogo y preparación de Producción — 11 de diciembre de 2026

- El propietario confirmó revocación del lector UTA (`traceflow_uat_reader`: LOGIN deshabilitado y cero sesiones). El acceso temporal queda cerrado; no se volvió a conectar ni se solicitaron credenciales.
- La fuente oficial actual es `docs/Warehouse/REGISTRO DE ALMACEN LOCALIDADES (3).xlsx`, SHA-256 `2B34D05BB788601D6BC6F73A12DCEFD37E76B96B86CF282AAF884D68303EB20A`. Coincide con el SHA de `sourceSha256` del manifiesto privado; la matriz previamente generada se conserva sin regenerar comentarios ni modificar el original. La evidencia privada y los valores de materiales no se copian a este repositorio público.
- Corrección puntual de `exportMasterDataReadOnly.js`: retirar expectativas de `material_categories`, `material_subcategories` y `shifts` (las primeras se eliminan en la secuencia vigente; los turnos se guardan como configuración JSON); alinear `subareas.nomenclature`, `tags` sin `code`, BOM con `bom_id` y columnas reales, `looms` sin `area_id`, `extruders` sin `description`, y retirar el campo virtual `pti_products.net_unit_weight_kg`. Las columnas persistidas de tara continúan siendo una brecha de versión si no existen en la base consultada. El conteo operativo usa `process_runs` y no inventa `globo_runs`/`laminado_runs`. `pti_racks` se cuenta como estado operacional, pero ya no se serializa como catálogo ni se incluirá en el paquete inicial.
- `warehouses`, `storage_locations`, `storage_location_types` y `storage_location_statuses` siguen siendo una brecha real: hay modelos/rutas, no se encontró migración que las cree. Se conservan como requisitos explícitos y no se ocultan para declarar la exportación completa. Bloquea su inicialización reproducible hasta que Codex 01 confirme alcance y migraciones; no usar `sync` ni crear datos manuales.
- Pruebas focalizadas de catálogo/exportador/guardas remotas: 41/41 PASS; `security:check`: 13,410 archivos, 0 hallazgos. No se ejecutó de nuevo la exportación UTA ni se cambió la base. El JSON UTA anterior permanece con `exportComplete=false` y `zeroOperationsVerified=false`; su conteo muestra operaciones existentes y 2 racks. No sirve como plantilla de operaciones ni como evidencia de una base vacía.
- Conciliación de solo lectura contra ese JSON, usando el lote automatizado existente de 507 filas: tras corregir la identidad natural a familia + clave, el plan determinista encontró 132 altas candidatas, 321 actualizaciones, 53 sin cambios y 1 conflicto de identidad ambigua, con 78 advertencias de referencias opcionales. Cuatro casos previamente bloqueados por coincidencia de clave solamente quedaron como altas separadas en una familia explícita y activa; nunca se reasignó el ID vigente. La prueba mantiene bloqueo cuando clave y descripción coinciden con otra familia. Estos resultados comparan con UTA; no son una previsualización de Producción ni autorización de carga. No se propone crear familias nuevas. El cotejo de las 584 filas de la matriz pendientes encontró 7 coincidencias únicas por clave y descripción exactas; 163 tienen solo clave única, 9 claves aparecen múltiples veces y 412 no hallan clave en el snapshot. La coincidencia solo por clave no asigna identidad/familia. Las demás ambigüedades permanecen agrupadas para decisión y no alteran IDs.
- Paquete de inicialización: ordenado para construirse desde cero con migraciones aprobadas; después áreas/subáreas y RBAC aprobado; catálogos de unidades/familias/códigos/tipos/marcas/localidades; materiales conciliados; fórmulas/BOM/maquinaria/PTI aprobados; usuarios reales expresamente autorizados con credenciales independientes; y por último inventario físico inicial autorizado por Interplas mediante su procedimiento separado. No incluir usuarios o permisos exportados de UTA automáticamente, fixtures, cuentas QA, `TEST_ONLY`, racks/WIP, saldos, QR, órdenes, corridas, movimientos ni historial. No asumir stock cero. La fuente UTA confirma que no puede certificarse `zeroOperationsVerified` para ese ambiente; la comprobación de Producción deberá ejecutarse sobre la base nueva antes de cargar cualquier operación.
- TLS: el parser `pg-connection-string` acepta `sslmode=verify-full` sin el aviso de modos alias; Sequelize conserva el modo en los parámetros de conexión. Se añadió una guarda fail-closed para exigirlo en runtime remoto, migrador e importador productivo. Se probaron URLs ficticias; no hubo conexión remota. Los valores de `DATABASE_URL`, `MIGRATOR_DATABASE_URL` y `CATALOG_IMPORT_DATABASE_URL` deberán tener el parámetro antes de activar el candidato; los servicios actuales no se modificaron. Referencias: [Neon: conexión segura](https://neon.com/docs/connect/connect-securely) y [PostgreSQL 18: modos SSL](https://www.postgresql.org/docs/18/libpq-connect.html).
- Pendiente de Codex 01: confirmar si los cuatro catálogos de almacenamiento forman parte de v1.0.0 y señalar las migraciones versionadas (o el dictamen de alcance); confirmar el mapeo de Globo/Laminado al modelo persistido compartido. No se ejecutarán migraciones para resolverlo desde esta tarea.
- Liberación continúa bloqueada: no se migró ni cargó UTA/Producción, no se generó ni publicó un paquete de datos privados, no hubo despliegues ni cargos. El artefacto de catálogo queda como candidato de conciliación hasta cerrar las decisiones y certificar el esquema/código definitivo.

## 15. Conciliación efectiva de Master Data — 11 de diciembre de 2026

- Se preservó el Excel oficial sin cambios; SHA-256 verificado: `2B34D05BB788601D6BC6F73A12DCEFD37E76B96B86CF282AAF884D68303EB20A`.
- Conteo corregido del alcance: 1,091 filas = 507 candidatas + 584 decisiones pendientes, con 584 coordenadas de origen únicas y cobertura uno-a-uno en la matriz. El desglose pendiente concilia como 415 altas nuevas, 68 vínculos exactos sin familia/identidad suficiente y 101 divergencias. Las 7 coincidencias UTA de clave+descripción están dentro de esas 584; no se suman como casos adicionales y no resuelven familia por sí solas. Las 29 filas verdes GEE siguen excluidas; las hojas Localidades Almacén 1 y 2 se consolidan y no se importan existencias.
- El agrupamiento previo duplicaba y omitía referencias. La nueva matriz usa 90 grupos; cubre cada fila pendiente una sola vez y mantiene campos fuente, conflicto, propuesta, evidencia y decisión requerida. El plan comparativo de las 507 candidatas sigue siendo 132 altas, 321 actualizaciones, 53 sin cambios y 1 conflicto de identidad; esas son propuestas, no operaciones aplicadas. No hay familia nueva inequívoca que proponer. El manifiesto existente registra 93 grupos de colisión de identidad: 8 resueltos con evidencia previa y 85 pendientes; no reasignar IDs por clave sola.
- Artefactos privados fuera del repositorio público, en `%LOCALAPPDATA%\TraceFlow\go-live-delivery-20261211`: matriz `catalog-decision-matrix-20261211.xlsx` SHA-256 `44DEEB13151C8AC2D88FBBC790EB7C42649A09E4E0FF4A5CB77A3E56FD6CC59B`; paquete `production-master-data-candidate.NOT_AUTHORIZED.json` SHA-256 `BC202E104EF33563C4F7FCB9A3B57C9DBCD9F50421F7622783899C9224703FC1`; inventario `production-user-candidates.NOT_AUTHORIZED.json` SHA-256 `B8E9BBF809981EC3ECB13E5E7F8B8F29E60D76C07CDC2994CCDC5A916D09CE9E`.
- El paquete candidato incluye 2,759 filas de maestros permitidos del snapshot y las 1,091 filas fuente separadas por estado. Incluye RBAC como roles, permisos y sus 276 relaciones; no incluye usuarios. Los cuatro catálogos `warehouses`, `storage_locations`, `storage_location_types` y `storage_location_statuses`, racks, saldos, operaciones, movimientos, QR usados, WIP, cuentas, sesiones y credenciales se excluyen. El archivo de usuarios mantiene aparte 18 cuentas candidatas del reporte filtrado, solo con nombre de usuario/nombre/área/subárea/rol/estado/tipo/permisos y marca de cambio obligatorio; no contiene IDs, contraseñas, hashes ni tokens. Ninguna cuenta está aprobada para producción.
- El snapshot UTA tiene `exportComplete=false` y `zeroOperationsVerified=false`; por tanto el paquete está marcado `CANDIDATE_NOT_AUTHORIZED_FOR_LOAD`, no acredita reconstrucción completa ni base vacía y no es ejecutable como carga. No se cargaron datos. Faltan una fuente autorizada de especificaciones Laminado/Globo y fichas técnicas que no aparecen en el snapshot; las existencias deben venir de un conteo físico aprobado. El paquete no incorpora saldos, inventario inicial ni cuentas.
- Dictamen de Codex 01: no hay migraciones versionadas que creen las cuatro tablas de almacenamiento; el seeder existente solo presupone que existan. Recepción e inventario operativos usan `locations`/`material_locations`, sin consumidor operativo de `StorageLocation`. Recomendación: excluirlas del núcleo v1.0; las pantallas/API todavía están expuestas, así que el propietario debe decidir si Codex 01 las excluye del alcance/navegación certificada o si autoriza migraciones versionadas posteriores. No ejecutar `sync` ni carga manual.
- Laminado y Liner (Globo) son dos procesos distintos; Liner y Globo son el mismo proceso. Ambos usan la transformación compartida (`viajero_rolls`, logs de ruta, trazabilidad/movimientos/enlaces), sin tablas `laminado_runs` o `globo_runs`; especificaciones permanecen separadas en Laminado y Globo. La reserva de Corte usa `corte_laminado_orders/items`. No crear tablas de corrida por proceso ni combinar sus especificaciones.
- Decisiones consolidadas que requieren al propietario: (1) alcance de las cuatro pantallas/API `storage_*` para v1; (2) resolver los 85 grupos de colisión de identidad/familia pendientes mediante la matriz agrupada, sin decisión registro-por-registro cuando comparten una regla; (3) aprobar las cuentas candidatas una vez revisado el inventario privado; (4) entregar/autorizar la fuente real de especificaciones Laminado y Globo y los parámetros industriales ausentes; (5) autorizar por separado el inventario físico inicial cuando exista conteo real.
- Se mantiene `sslmode=verify-full` obligatorio para URLs remotas `DATABASE_URL`, `MIGRATOR_DATABASE_URL` y `CATALOG_IMPORT_DATABASE_URL`; cualquier activación posterior requiere actualizar esas variables y comprobar TLS antes de liberar. No hubo conexión remota, migración, carga, commit, push, despliegue ni cargo.



## 16. Conciliación de identidades y advertencias del catálogo — 11 de diciembre de 2026

- La matriz privada `catalog-decision-matrix-20261211.xlsx` conserva las 584 referencias del manifiesto de familias, con 578 asignaciones autorizadas y seis pendientes. Distribución autorizada: RF- 417, PP- 71, MATCONS- 19, MATEMP- 17, SEG- 16, MP- 16, HER- 9, ELC- 5, PQ- 4 y LIM- 4. No se crearon familias.
- Cobertura del catálogo oficial: 1,091 filas únicas; 1,085 candidatas y seis excluidas por decisión de clasificación pendiente. En las candidatas, las claves y descripciones coinciden literalmente con el Excel oficial. Tipo, marca y localidad coinciden en valor, salvo representaciones numéricas convertidas a texto y celdas vacías expresadas como cadena vacía en el JSON. No se editó el Excel original.
- El SHA-256 declarado por el manifiesto de familias (`43180EA112BC293F765DF09AD6AA31938B481BF8691902E9EF299C2AF36A6720`) no coincide con el respaldo de matriz anterior (`44DEEB13151C8AC2D88FBBC790EB7C42649A09E4E0FF4A5CB77A3E56FD6CC59B`) ni con la matriz actual (`B6D9938C8DA1B0EE3C8016E9979A6DD29486FCF7589338AEDB9568B1FEB7EBFC`). La diferencia es de archivo/bytes; las referencias, claves y datos fuente verificados no muestran una fila desplazada ni duplicada. Se conservan los tres hashes, sin sustituir uno por otro.
- El caso histórico documentado en la matriz privada queda resuelto por evidencia compuesta del snapshot: un candidato único coincide en familia, clave, nombre después de colapsar espacios, tipo, marca y localidad. Los otros tres candidatos difieren en atributos y se conservan como identidades separadas. El detalle privado con los cuatro IDs está en la matriz local; el snapshot UTA permanece incompleto y revocado, por lo que esta referencia no autoriza ninguna carga.
- El dry-run previo a la corrección de Codex 01 registró 15 conflictos: diez grupos con clave repetida y productos fuente distintos, tres códigos oficiales que no pueden usarse directamente en `internal_code`, una clave nueva con descripciones distintas en familias distintas y el caso histórico recién conciliado. El cambio de código compartido está en curso; la repetición offline final queda pendiente de ese checkpoint. No se han ejecutado escrituras.
- Advertencias (770 filas, solo relaciones opcionales sin referencia exacta activa): `OPTIONAL_TYPE_UNRESOLVED` 508 filas — 447 sin referencia, 59 vinculadas a seis tipos inactivos y dos con referencias exactas ambiguas. Dentro de este grupo, 52 filas tienen candidatos únicos si solo se normalizan mayúsculas/espacios/Unicode; quedan como sugerencias, no como asignaciones aplicadas. `OPTIONAL_BRAND_UNRESOLVED` 262 filas — 258 sin referencia y cuatro vinculadas a una marca inactiva. El modelo permite `type_id` y `brand_id` nulos; no se crearán ni reactivarán referencias sin autorización. La fuente oficial conserva los valores en el paquete privado. Antes de carga deberá decidirse en bloque si esas relaciones se mantienen sin vínculo o si se autoriza completar los catálogos con los valores fuente.
- El código del modelo admite identidades distintas con el mismo código mediante `family_id`, `material_code_id` e `internal_consecutive`, y exige `internal_code` único. Codex 01 corrige el importador para usar claves técnicas deterministas, preservar la clave oficial, localidad y nombres literales, resolver IDs solo con evidencia compuesta e impedir fusiones. La validación de búsquedas, selectores y flujos consumidores se documentará tras el checkpoint de código.
- La matriz actual tiene SHA-256 `B6D9938C8DA1B0EE3C8016E9979A6DD29486FCF7589338AEDB9568B1FEB7EBFC`; su copia anterior a la resolución histórica conserva SHA `6CE7C600BAFDA591368D25777EB371EEF4F9A2D023F2A812729AACC389204703`. El Excel oficial conserva SHA `2B34D05BB788601D6BC6F73A12DCEFD37E76B96B86CF282AAF884D68303EB20A`; el snapshot UTA offline conserva SHA `E45844297A4147700802605CBD0D240190C76CE84113FB78C4CE1329B60936BD`.
- El paquete `production-master-data-candidate.NOT_AUTHORIZED.json` mantiene estado `CANDIDATE_NOT_AUTHORIZED_FOR_LOAD`; excluye cuentas, credenciales, operaciones, movimientos, inventarios, QR usados, WIP y saldos. El snapshot no demuestra exportación completa ni cero operaciones. No se conectó UTA, no se modificó Producción y no se cargó Master Data.

## 17. Resultado final del dry-run de identidades — 12 de diciembre de 2026

Este resultado sustituye los conteos preliminares de dry-run de la sección 16; no cambia el Excel fuente ni autoriza una carga.

- Cobertura: 1,091 referencias oficiales únicas; 1,085 filas en el candidato de importación y seis filas excluidas por clasificación pendiente. Las 578 familias autorizadas se conservaron; no se creó ninguna familia.
- Plan offline sobre el snapshot UTA revocado: 614 altas propuestas como `DRAFT` inactivas, 384 actualizaciones, 55 sin cambios y 32 conflictos `MATERIAL_IDENTITY_AMBIGUOUS`. El plan retiene 439 IDs históricos dentro de ese snapshot (384 + 55); no demuestra que esos IDs existan igual en Producción.
- Tres filas que estaban bloqueadas previamente quedaron resueltas con evidencia compuesta: una actualización de ID histórico y dos identidades nuevas con consecutivos separados. No se fusionaron materiales por coincidencia de clave. Los otros 32 casos requieren decidir, por fila, entre actualizar la identidad histórica, crear una identidad separada o diferir; 21 ya están en el tranche de familias autorizado y 11 corresponden a la lista candidata previa.
- Pruebas del importador: 37/37 PASS; `security:check`: 0 hallazgos en 13,411 archivos; `git diff --check`: PASS. Hash del servicio: `4AD76493AB5E8D6B793FD2F7B2953E19657B32E601AFC932BA6423D0EB79C5CA`; hash de pruebas: `8CD906BFFB4B4D94FA1C3B87BFD92DFA63FB67B06C95E4FB9EF989004CA5F9B7`.
- Dry-run repetido de forma determinista: plan SHA-256 `00C2204A03446402B06864A7FE5809ED7E82DD13136DB3A8F462B32F91F56A9D`; cambios aplicados: no; escrituras a base: 0. El cálculo usó una función pura sobre el snapshot local, sin conexión a PostgreSQL ni a UTA.
- Validación offline focalizada: 1,085/1,085 referencias únicas; 614 `internal_code` únicos y válidos; 614 consecutivos únicos por familia+clave; 439 IDs históricos distintos que conservan familia+clave; referencias opcionales nuevas y actualizadas apuntan a catálogos presentes; 0 errores de integridad del plan.
- Advertencias opcionales: 858. Tipo: 514 (452 sin referencia exacta, 60 contra seis valores inactivos, 2 con referencias activas duplicadas); marca: 263 (259 sin referencia exacta, 4 contra un valor inactivo); localidad: 81 (siete valores sin referencia exacta). `type_id`, `brand_id` y `default_location_id` admiten nulo; por eso son advertencias de completitud y no errores de esquema. No se crearon ni reactivaron referencias: un registro nuevo queda sin la relación no resuelta y una actualización conserva su vínculo actual.
- El snapshot UTA continúa incompleto: faltan nueve tablas y trece columnas; `exportComplete=false`, `zeroOperationsVerified=false`, lector revocado. Por tanto el conteo no valida una base vacía ni permite afirmar que el paquete esté listo para producción.
- La matriz privada consolidada y el paquete permanecen en `%LOCALAPPDATA%\TraceFlow\go-live-delivery-20261211`; la matriz final SHA-256 es `BBDFD30B8D1894D027C3A570C8E294112D851EDA6C92E1D84A88435D6BFB429B`, el informe dry-run `C36ADA7305C9530D6C1E7F160A82244526E12F44A00E77B4838B2BAF0987D15F` y el paquete candidato `0FEC20C48B61EED35FF328830C454FA8F16A9E5EB757ED4962AE823D989152E7`. El archivo fuente oficial conserva su SHA-256 anterior. Los nombres, claves e IDs de los 32 conflictos están solamente en la matriz privada; no se añaden a este expediente versionado.
- Estado: paquete `CANDIDATE_NOT_AUTHORIZED_FOR_LOAD`; 32 conflictos de identidad y seis familias sin aclarar; sin reconexión a UTA, escritura, migración o carga en Producción. No es una liberación autorizada.

## 18. Estado urgente de ambientes y gate de liberación — 12 de diciembre de 2026

- **LOCAL:** checkout `develop` y PostgreSQL local; sin cambio de rama ni de datos en esta intervención.
- **UTA:** Vercel `https://mes-2-1-z7wm.vercel.app` y API `https://mes-backend-3oux.onrender.com`. Ambos siguen vinculados a `uat`; Render sigue Live en SHA `58bc65eb4c6a9c446472b25befc28607ae19a0cd`. Vercel conserva el deployment/alias anterior y el redeploy de `uat` sigue pendiente; no se ejecutó.
- **PRODUCCIÓN:** Neon `TraceFlow Producción`, proyecto `calm-butterfly-07615137`, branch `production`, DB `traceflow_prod`, creado vacío e independiente. No existe todavía servicio Render ni frontend productivo; por tanto no hay URLs de aplicación productivas. No se crearon durante esta intervención.
- **Gate funcional:** no existe dictamen reciente de Codex 01 en este checkout. El último estado funcional registrado fue 4 corridas PASS, 7 parciales y 9 no ejecutadas; el gate de 20/20 sigue cerrado hasta recibir certificación verificable. No hacer build/publicación de producción ni entregar cuentas operativas antes de aprobar el gate y recibir autorización de liberación.
- **Parámetros técnicos desde el repositorio:** backend Root Directory `backend`, Build `npm ci`, Start `npm start`, Health Check `/health`; `APP_ENV=production`, `NODE_ENV=production`, `CLIENT_URL=<origen HTTPS exacto>`, `DATABASE_URL=<runtime Neon con sslmode=verify-full>`, `JWT_SECRET` y `QR_ENCRYPTION_KEY` independientes. `MIGRATOR_DATABASE_URL` directa y separada se limita al job autorizado de migración; `npm start` no ejecuta migraciones ni seeders. Frontend Root Directory `frontend`, Build `npm ci && npm run build`, Publish Directory `dist`, rewrite SPA `/* -> /index.html`; únicas variables `VITE_ENV=production`, `VITE_API_URL=https://<API-productiva>/api` y `VITE_ENABLE_MOCKING=false`. Nunca poner credenciales en `VITE_*`.
- **Bloqueo de $0:** Render permite servir estáticos gratis, pero advierte que sus instancias Free no se usen para producción; el API Free duerme tras 15 minutos y tarda cerca de un minuto al despertar, comparte 750 horas/workspace/mes y puede suspenderse por cuota. Crear el static site ejecuta su primer deploy, así que no se aprovisionó. Vercel Hobby es solo para uso personal/no comercial y no es válido para INTERPLAS. Neon Free publica 100 CU-h/mes, 1 GB por proyecto, 5 GB de transferencia y escala a cero tras 5 minutos; conserva restore de 6 horas y un snapshot manual. Esas cuotas no constituyen disponibilidad/recuperación industrial. Fuentes: [Render Free](https://render.com/docs/free), [Render Static Sites](https://render.com/docs/static-sites), [Vercel Terms](https://vercel.com/legal/terms), [Neon Free quotas](https://neon.com/docs/faqs/free-plan-limits-and-quotas).
- **Resultado:** con el presupuesto obligatorio de $0 no se puede habilitar responsablemente la API productiva en los servicios considerados. La única salida para un enlace de operación es que el propietario cambie el presupuesto o proporcione infraestructura productiva ya contratada y autorizada. Hasta entonces, no hay URL productiva que comunicar; conservar Neon vacío y UTA intacto.

## 19. Decisión definitiva de proveedor y autorización consolidada — 12 de diciembre de 2026

Se mantiene el stack aprobado: Neon + Render + Vercel. No se crean proyectos ni servicios ni se inicia un build/deploy con esta preparación. La configuración queda retenida hasta aprobación de gasto, candidato certificado y autorización de liberación.

### Configuración propuesta

- **LOCAL:** `develop`, PostgreSQL 18 local, `APP_ENV=local`; QA con `APP_ENV=test`, únicamente contra la base desechable guardada por `dbGuard.js`.
- **UTA:** `uat`; conservar proyecto, aliases, base y servicio actuales. Frontend `https://mes-2-1-z7wm.vercel.app`; API `https://mes-backend-3oux.onrender.com`. No redeploy ni cambio de datos.
- **PRODUCCIÓN:** `main`; Vercel independiente `traceflow-prod`, Render independiente `traceflow-api-prod`, Neon Project ID `calm-butterfly-07615137`, base `traceflow_prod`. El proyecto Neon confirmado sigue vacío e independiente. No hay URL frontend/API productiva hasta crear y desplegar los servicios; los nombres `.vercel.app` y `.onrender.com` quedan sujetos a disponibilidad y asignación del proveedor.

### Parámetros preparados (sin cargos ni despliegues)

- **Render API:** Root `backend`; Build `npm ci`; Start `npm start`; Health Check `/health`; plan `Starter` (0.5 CPU/512 MB), únicamente si se autoriza pago y su compatibilidad se demuestra con consumo y pruebas de carga del candidato. Workspace Hobby y servicio quedan sin crear/activar. Auto-Deploy Off; despliegue manual desde SHA certificado de `main`. `npm start` no ejecuta migraciones ni seeders.
- **Vercel:** Root `frontend`; Vite; Build `npm ci && npm run build`; output `dist`; rewrite SPA compatible con el router. Variables solo `VITE_ENV=production`, `VITE_API_URL=https://<host-api-asignado>/api`, `VITE_ENABLE_MOCKING=false`. Vercel Pro requiere autorización explícita para uso comercial; no iniciar trial ni upgrade. Mantener builds/previews retenidos hasta el gate.
- **Backend:** `APP_ENV=production`, `NODE_ENV=production`, `PORT` de Render, `CLIENT_URL` igual al único origen HTTPS productivo, `DATABASE_URL` de rol runtime Neon con `sslmode=verify-full`, `MIGRATOR_DATABASE_URL` directa y separada para job migrador aprobado, `JWT_SECRET` y `QR_ENCRYPTION_KEY` nuevos y exclusivos. CORS limita al origen exacto; nunca exponer secretos en `VITE_*`. Health Check `/health` no revela secretos ni datos sensibles.
- **Neon:** Free solo para validación no operativa si los límites bastan; Launch queda como alternativa comercial de pago por uso y no se activa sin autorización. Usar base productiva independiente, rol runtime mínimo y rol migrador separado; no usar credenciales administrativas para runtime.
- **Migraciones e inicialización:** verificar identidad inequívoca de DB y respaldo recuperable; ejecutar solo migraciones aprobadas y serializadas, con Environment `Production`. Después verificar esquema y cargar el paquete Master Data aprobado. Cuentas, datos industriales desconocidos y existencias iniciales permanecen separados hasta autorización. No copiar operaciones de UTA.
- **Respaldo y recuperación:** preparar backup cifrado externo, acceso restringido, retención y monitoreo de cuota; verificar el archivo y ensayar restauración solo en destino aislado aprobado. Smoke checks: frontend, `/health`, identidad de ambiente/DB, login autorizado, RBAC de solo lectura, CORS/TLS y lectura de catálogos, sin escrituras industriales.

### Costos y autorización

El presupuesto vigente es **$0 MXN**. No se autoriza Vercel Pro, cambio a Neon Launch, Render Starter, pruebas de pago, complementos ni sobreconsumos. Los precios publicados consultados son referencias, no requisitos de capacidad: Vercel Pro USD $20/mes, Render Starter USD $7/mes y Neon Launch por consumo. No se cambian planes ni se activa ningún recurso facturable. Neon Free se usa solamente para validación, no como producción operativa hasta confirmar límites y disponibilidad aceptables. Render Hobby con compute Starter se mantiene como opción a validar; no asumir suficiencia para carga real sin métricas.

No se requiere autorización para mantener estos parámetros y procedimientos localmente. Cualquier gasto requiere autorización posterior expresa con proveedor, plan y techo. La creación de recursos que dispare build/deploy, cambios remotos de variables, migraciones, carga de Master Data, alta de cuentas y publicación de URL también esperan autorización y el gate funcional.
### Gate y bloqueo vigente

El gate sigue cerrado: último expediente disponible indica 4 PASS, 7 PARTIAL y 9 NOT EXECUTED; no se dispone aquí de certificación 20/20 ni de candidato validado en UTA. Los servicios pueden prepararse con builds retenidos al autorizar el gasto, pero el acceso operativo del cliente y cualquier migración/carga/despliegue productivo esperan el gate y la autorización de liberación. No hay aún enlace productivo verificable.

## 20. Conciliación privada de catálogo y preparación de entrega — 12 de diciembre de 2026

Se verificó el paquete privado `catalog-resolution-candidate-20261212.NOT_AUTHORIZED.json` bajo `%LOCALAPPDATA%\TraceFlow\go-live-delivery-20261211`. SHA-256: `1BA031F1143C30C746C354A827944E883A771DF82E7798BB3E25FD84F91C78A9`. Es artefacto de conciliación, no entrada directa del importador ni autorización de carga. Proveniencia registrada dentro del paquete: Excel oficial SHA-256 `2B34D05BB788601D6BC6F73A12DCEFD37E76B96B86CF282AAF884D68303EB20A`; matriz de referencia `BBDFD30B8D1894D027C3A570C8E294112D851EDA6C92E1D84A88435D6BFB429B`; snapshot histórico `E45844297A4147700802605CBD0D240190C76CE84113FB78C4CE1329B60936BD`.

### Conciliación y excepciones

- Cobertura: 1,091 filas oficiales únicas; 1,085 incluidas en el candidato y seis con familia pendiente. Las 578 asignaciones autorizadas por las 19 reglas están incorporadas. No se cambiaron valores fuente.
- Para impedir que una decisión por código se propague a otras filas, se generó `catalog-identity-row-overlay-20261212.NOT_AUTHORIZED.json`, SHA-256 `C97A7395B5A02820E49827DB5D5A2517D021F06101EC03D45611D6E198601961`, preservando el artefacto fuente y registrando su SHA anterior. La regla es `sourceRowRef` exacta; nunca se hereda un ID por `articleCode`.
- El overlay reexaminó los 32 registros de conflicto por fila y atributos: 28 con identidad resuelta; 4 filas compañeras con identidad histórica exacta conservan esa referencia como evidencia; 12 filas compañeras quedan como identidades separadas candidatas sin ID histórico. Los 3 bujes mantienen el cruce descriptivo 864/1190/1193 solo como evidencia y los 2 casos GOLD originalmente autorizados conservan clasificación RF por evidencia mecánica. No se fusiona ningún material por clave.
- Quedan seis filas concretas para evidencia de identidad: CAN-003 (LOCALIDADES ALMACEN1, fila 291), SPR-001 (ALMACEN1, 446), ETI-001 (ALMACEN2, 233), CIN-003 (ALMACEN2, 75), CON-003 (ALMACEN1, 411, “CONNECTION” genérico) y ESP-001 (ALMACEN1, 691, esponja negra). El overlay las registra sin asignarles ID. Las filas CON-003 de concentrado y ESP-001 de “ESPONJAS” sí se resolvieron separadamente porque sus familia/atributos coinciden con evidencia distinta. El cruce del snapshot encontró cero referencias de esos seis IDs históricos en ingredientes de fórmulas activas, fórmulas de proceso activas y PTI activos. **No prueba ausencia en BOM ni en operaciones activas:** el export UTA carece de `bom_id` en los renglones de `production_bom_items` y omite tablas operativas. La dependencia queda no verificada; no afirmar que las excepciones sean ajenas a una ejecución en curso.
- Referencias del catálogo: en las 1,085 filas, 600 tipos coinciden con referencia activa exacta, 21 son ambiguos, 22 refieren a catálogo inactivo, 436 son valores fuente sin relación activa única, 2 son literales no catálogo y 4 vienen vacíos. Para marcas: 819 exactas, 4 inactivas, 259 candidatas derivadas de la fuente y 3 vacías. Para localidad: 1,004 exactas y 81 pendientes de nombre/área. No se reactivaron referencias ni se inventaron localidades. Los contadores son filas afectadas; las propuestas agrupadas de nuevos tipos/marcas requieren deduplicar/verificar códigos antes de sembrar.
- Sin cambios remotos ni DB: el dry-run actualizado del importador aún no se ejecutó; el paquete de conciliación no coincide con su contrato. No se declara “candidato definitivo listo para carga”. Los materiales ausentes del Excel permanecen intactos.

### Master Data y usuarios

El paquete `production-master-data-candidate.NOT_AUTHORIZED.json` sigue siendo una referencia extraída de UTA, no un paquete de carga aprobada: incluye snapshots de maestros existentes (entre ellos 642 materiales) y omite cuentas, asignaciones de permisos, especificaciones independientes de Laminado/Globo, turnos y existencias iniciales autorizadas. No clonar ni cargar el paquete completo en Producción. En Producción se debe armar la lista permitida por fuente: catálogos oficiales conciliados, catálogos PTI/especificaciones/BOM y roles/permisos versionados aprobados; excluir todas las tablas y registros operativos. Las existencias requieren conteo físico firmado y quedan separadas.

La [matriz privada de aprobación de cuentas](C:/Users/maicr/AppData/Local/TraceFlow/go-live-delivery-20261211/production-account-approval-matrix-20261212.NOT_AUTHORIZED.csv) tiene 18 filas y SHA-256 actual `5D0A5044522A3508259EAFFE4D34DCC6C41B26484558D5686FEE2F0DD93A521A`; conserva copia previa SHA-256 `258ED2ECC42AC0BA2C5E8FA4A3417D26849A29D4450D1F1AF8F698A651B7F2FD`. El propietario aprobó 12 para provisión posterior al gate y difirió seis. No contiene credenciales y ninguna cuenta se ha creado. Los permisos observados provienen del snapshot UTA incompleto y no son permisos efectivos productivos.

El [manifiesto privado del paquete mínimo candidato](C:/Users/maicr/AppData/Local/TraceFlow/go-live-delivery-20261211/production-minimum-master-data-package-20261212.NOT_AUTHORIZED.json), SHA-256 `175D3C09554E128405553C55967E77321CAFDD78E6AB4ECF5447CC82AF55848A`, registra fuentes, hashes, orden de carga y exclusiones. Estado `CANDIDATE_BLOCKED_NOT_AUTHORIZED_FOR_LOAD`: no contiene un Master Data completo ni prueba de base limpia. El snapshot UTA tiene `exportComplete=false`, `zeroOperationsVerified=false`, carece de asignaciones RBAC efectivas y omite especificaciones Laminado/Globo y turnos. Se conserva solo como evidencia; no clonar ni cargar.

### Preparación de importación y aprovisionamiento — actualización

El manifiesto privado fue actualizado; su SHA-256 actual es `BDB8DE7C39D637E1C416DA95E8955DEE09829E5DD22E7A2DFF8907310A71941F`. Artefactos asociados, todos fuera del repositorio y marcados `NOT_AUTHORIZED`:

- Entrada normalizada para el contrato vigente de `importMaterialCatalog.js`: `catalog-import-input-20261212.NOT_AUTHORIZED.json`, SHA-256 `9A5A72B684CE6E244EA61844940CAFB4B77E0E65F7002DF387168EE89F40F5E8`; 1,077 filas. Conserva claves y valores fuente, excluye seis excepciones de identidad y dos filas `OTR-` sin clasificación aprobada; las seis aclaraciones de familia tampoco forman parte de las 1,085 filas del candidato base. No copia IDs históricos.
- Referencias naturales candidatas: `production-reference-seed-candidate-20261212.NOT_AUTHORIZED.json`, SHA-256 `2DE44295256052790E8425A7AA956B0F28E0CDA47D81BD79ED221F38E87DF496`. Contiene 12 familias, 762 tipos, 54 marcas y 128 localidades candidatas; los IDs se resolverían en la base destino. No existe autorización ni mecanismo versionado aprobado para cargarlas.
- Matriz de cuentas actualizada: `production-account-approval-matrix-20261212.NOT_AUTHORIZED.csv`, SHA-256 `5D0A5044522A3508259EAFFE4D34DCC6C41B26484558D5686FEE2F0DD93A521A`; 12 aprobadas para provisión posterior y seis diferidas, sin credenciales ni cuentas creadas.

La resolución privada final concilia 1,091 filas fuente: 578 familias autorizadas, seis aclaraciones de familia, 1,085 filas materiales, 44 de 50 decisiones de identidad por fila resueltas con evidencia y seis excepciones conservadas. El candidato de importación contiene 1,077 filas; dos filas `OTR-` quedan fuera del alcance. Matriz, entrada, excepciones y bundle están fuera del repositorio público y marcados `NOT_AUTHORIZED_FOR_LOAD`. Los SHA y conteos están registrados en `%LOCALAPPDATA%\TraceFlow\go-live-delivery-20261211\production-initialization-bundle-20261213.NOT_AUTHORIZED.json`. Esto es validación estructural de archivos, no dry-run del importador ni validación referencial contra un destino limpio. El snapshot UTA autorizado continúa incompleto y no se reconectó.

Bloqueos concretos: el primer administrador productivo carece de flujo seguro de aprovisionamiento en el repositorio; el seeder de áreas registra `GLOBO` separado y requiere alineación con la decisión de Laminado y Liner/Globo; las seis excepciones de identidad, seis familias sin aclaración y dos filas `OTR-` permanecen fuera de la entrada. No se afirma independencia de BOM u operaciones activas porque el snapshot disponible no las permite verificar.

### Padrón aprobado y seguridad de provisión

El propietario aprobó 12 cuentas candidatas y difirió seis de las 18 revisadas. La matriz actualizada, el paquete de asignación de roles y la plantilla de entrega permanecen exclusivamente en `%LOCALAPPDATA%\TraceFlow\go-live-delivery-20261211`; no contienen contraseñas. SHA-256 del paquete privado de provisión: `11C6BE4BA86AC9479003E0ECEDAB16DA199575A60F315E2F9C760B5EE2328F2A`. La aprobación del padrón no autoriza crear, activar ni cargar usuarios. Nombre legal y correo de cada persona aún deben provenir de Interplas.

El candidato local genera contraseñas temporales con `node:crypto`, omite el fallback fijo del frontend y muestra la contraseña una sola vez al administrador creador; el middleware bloquea las demás operaciones hasta el cambio obligatorio. El servicio conserva el username autorizado cuando se proporciona y valida su unicidad en la transacción. Estos cambios no crean cuentas. La cuenta designada `SUPERADMIN` queda oculta en la interfaz a usuarios que no tengan ese mismo rol.

Gestión de usuarios desde la interfaz: `ADMIN_GENERAL` está diseñado como administrador global y `ADMIN_ALM` como administrador limitado a Almacén; su efectividad requiere validación en el destino limpio. La migración versionada de `ADMIN_EXT` crea/resuelve el rol activo en `EXTRUSION` y limita su delta a `users.read`, `users.create` y `users.update`. El servicio protege con bloqueo transaccional al último administrador o supervisor activo por área. El RBAC de `SUPERVISOR_EXTRUSION` continúa bloqueado. El supervisor de Telares no administra usuarios y no hay administrador de Telares aprobado.

`20261025000000-enhance-telares-spec-wip-rolls.js` ya no contiene inserciones de usuarios sintéticos. Para una instalación limpia, los contadores iniciales no autorizados de TEL-10, TEL-18 y TEL-19 se fijaron en cero; la migración ya aplicada no vuelve a ejecutarse en UTA. Las inserciones versionadas de maquinaria/BOM permanecen en el legado y requieren certificación como Master Data antes de usarse en Producción. Esto no representa un conteo físico inicial; se requiere inventario de puesta en marcha autorizado antes de operaciones.

Responsables aún sin cuenta aprobada: supervisor de Almacén; administrador de Telares; administrador y supervisor de Laminado; administrador y supervisor del proceso único Liner/Globo. No crear cuentas ficticias ni ampliar permisos para cubrirlos. El paquete asigna perfiles mínimos donde hay permisos versionados; ninguna asignación se declara efectiva en Producción hasta validarla en la base destino.

Validación de esta intervención: sintaxis de la migración y `git diff --check` pasaron; `npm run security:check` revisó 13,435 archivos con cero hallazgos. No se repitieron pruebas unitarias previas ni se ejecutaron SQL o migraciones. La integración autenticada en QA, los permisos efectivos de `ADMIN_EXT` y las pruebas por área de administración/protección del último responsable siguen pendientes: el acceso SQL actual confirma identidad y guardas, pero `assertTarget` y el fingerprint fallan por los motivos registrados en el corte de esta sesión.

Las pruebas mutantes industriales solo pueden usar `127.0.0.1:5432/sistema_enterprise_qa_industrial_disposable`, con `APP_ENV=test`, `DB_TEST_PROFILE=industrial-disposable`, runtime `traceflow_test_disposable_app`, migrador `traceflow_test_disposable_migrator` y el UUID protegido de instancia. El perfil canónico `disposable` y su base anterior permanecen intactos para sus suites. Antes de cualquier escritura, el health guard debe verificar host/puerto, base, owner, roles, marcador y las 60 guardas. Ante discrepancia, detenerse. No usar DEV, QA permanente, UTA ni Producción.

### Importación y despliegue

La entrada privada final está preparada, pero el dry-run del CLI sigue pendiente: el CLI consulta PostgreSQL y no tiene modo offline; no se usó el snapshot incompleto de UTA como destino de prueba. La entrada conserva los valores originales de fuente, no asigna IDs productivos, y registra altas/actualizaciones solo cuando el importador evalúe el destino limpio. Se mantienen fuera seis excepciones de identidad, seis aclaraciones de familia y dos filas `OTR-`; las referencias candidatas se prepararon aparte y necesitan validación referencial en el esquema productivo limpio. No se aplicó ningún cambio de catálogo.

El manual técnico contiene la secuencia accionable `develop → PR → uat → validación del mismo SHA → PR → main`, workflow de migración serializado, despliegue manual, smoke read-only y rollback. `npm start` sigue siendo `node src/server.js`; no ejecuta migraciones, fixtures ni seeders. Los manuales solo instruyen pantallas/procesos comprobados en código; el manual de usuario continúa marcado borrador y no inventa procedimientos industriales sin recorrido aprobado.

### Pendientes bloqueantes del paquete de entrega

1. Resolver por procedimiento autorizado los grants cruzados y la incompatibilidad de fingerprint, revalidar el destino sin cambiar guardas/Master Data y, solo si pasa el gate completo, ejecutar el dry-run del importador sin `--apply`.
2. Validar el catálogo de referencias y localidades en una base limpia; resolver las ubicaciones que aún requieren nombre/área.
3. Validar permisos efectivos en la base candidata y recibir nombre legal/correo de las 12 cuentas autorizadas; no crear cuentas aún.
4. Mantener aparte las seis aclaraciones de familia, seis excepciones de identidad y dos filas `OTR-`; resolverlas solo si una dependencia funcional de v1.0.0 lo demuestra.
5. Obtener una fuente autorizada para relaciones de BOM y confirmar que las seis excepciones no estén en operaciones activas; el snapshot actual no permite certificarlo.
6. Confirmar catálogo PTI/especificaciones/Fórmulas/BOM/Maquinaria fuente y revisión industrial; inventario inicial por conteo real.
7. Completar el gate funcional y validación UTA del SHA exacto. No hay carga, migración, commit, push ni despliegue autorizados en este expediente.

## 21. Paquete de exclusiones, pruebas pendientes y secuencia ejecutable — 13 de diciembre de 2026

### Conciliación exacta de filas excluidas

La matriz privada [de las 14 filas excluidas](C:/Users/maicr/AppData/Local/TraceFlow/go-live-delivery-20261211/catalog-excluded-14-row-manifest-20261213.NOT_AUTHORIZED.json) tiene SHA-256 `3353C80D881226237BDB68073271F6CFD0C67F9550D08F6FB1E3A096EC960153`. Verifiqué que la entrada importable más esas exclusiones particiona sin duplicados las 1,091 referencias fuente: **1,077 importables + 6 aclaraciones de familia + 6 excepciones de identidad + 2 filas OTR fuera de alcance = 1,091**. El bundle privado registra el mismo SHA; no contiene autorización de carga. No se publican claves ni descripciones de esos renglones en este expediente.

### Integración preparada para después del desbloqueo QA

No ejecutar mientras no pase el gate completo en el mismo proceso: `APP_ENV=test`, `DB_TEST_PROFILE=industrial-disposable`, base/host/puerto y roles esperados, UUID de instancia, cero CONNECT efectivo a otras bases, 60 triggers y fingerprint completo. La conexión directa, marker/UUID y guardas sí se verificaron en la sesión actual, pero `assertTarget` falla por permisos cruzados y el fingerprint no puede calcularse por la discrepancia `subareas.code`/`nomenclature` y la cobertura parcial del baseline. No cargar `.env.disposable.local`, no modificar grants/esquema ni cambiar el perfil `disposable` existente.

**Preflight histórico (12 de diciembre):** en ese momento el proceso no tenía perfil/UUID industrial disponible y la conexión falló. La evidencia posterior de esta sesión confirma que la conexión directa autorizada sí autentica con el migrador previsto, `SSL=false`; el marcador y el `instance_id` coinciden con la configuración protegida. Las 60 guardas se verificaron. No inferir el estado de HBA por el fallo anterior: `pg_conf_load_time()` sigue fechado el 7 de diciembre, el archivo `pg_hba.conf` tiene mtime del 12 de diciembre y no se recargó en esta sesión.

```powershell
# Terminal de backend, con DB_TEST_PASSWORD y DB_TEST_INSTANCE_ID ya cargados
# desde el almacén local protegido. Nunca imprimirlos ni guardarlos en el repo.
$ErrorActionPreference = 'Stop'
$env:APP_ENV = 'test'
$env:DB_TEST_PROFILE = 'industrial-disposable'
$env:DB_TEST_NAME = 'sistema_enterprise_qa_industrial_disposable'
$env:DB_HOST = '127.0.0.1'
$env:DB_PORT = '5432'
$env:DB_TEST_USER = 'traceflow_test_disposable_app'
if (-not $env:DB_TEST_PASSWORD -or -not $env:DB_TEST_INSTANCE_ID) { throw 'Faltan credenciales protegidas o UUID de instancia QA.' }
Set-Location backend
$env:PORT = '4001'
npm start
```

En otra terminal del mismo entorno, comprobar primero el destino; si falla, no ejecutar los comandos posteriores:

```powershell
$ErrorActionPreference = 'Stop'
$guard = Invoke-RestMethod 'http://127.0.0.1:4001/api/health/test-target'
if ($guard.success -ne $true -or $guard.data.verified -ne $true) { throw 'QA industrial no pasó la guarda; pruebas detenidas.' }
```

La respuesta `verified=true` solo informa que la guarda correspondiente al perfil cargado por el backend pasó; no devuelve por sí sola la identidad detallada de PostgreSQL. Antes de cualquier POST de prueba, confirmar en el mismo proceso del backend `APP_ENV=test`, `DB_TEST_PROFILE=industrial-disposable`, base `sistema_enterprise_qa_industrial_disposable`, host/puerto loopback, owner/runtime/migrador, UUID protegido, privilegios efectivos, 60 guardas y fingerprint. La conexión directa actual autentica y el marcador/UUID y triggers concuerdan, pero `assertTarget` todavía falla porque ambos roles tienen CONNECT a otras bases: 17 permisos efectivos por `PUBLIC` y acceso adicional a `sistema_enterprise_test_disposable` mediante grants directos. No modificar esos grants sin evaluación autorizada. El fingerprint live no es verificable: en `subareas`, el verificador exige `code` mientras que el esquema/migración disponible define `nomenclature`; además, el baseline original pinneado tiene cobertura incompleta. No ejecutar ACL/RBAC, migraciones, dry-run conectado ni aprovisionamiento.

Después de la guarda, ejecutar una sola vez la batería focalizada sobre el candidato consolidado y el importador en modo dry-run. El reporte debe quedar bajo `%LOCALAPPDATA%\TraceFlow`, no en el repositorio:

```powershell
node --test `
  backend/src/modules/materials/catalog-import/catalogImport.test.js `
  backend/src/scripts/importMaterialCatalog.test.js `
  backend/src/modules/users/usernamePolicy.test.js `
  backend/src/modules/users/temporaryPassword.test.js `
  backend/src/middlewares/forcedPasswordChangePolicy.test.js `
  backend/src/database/tests/adminExtRbacMigration.test.js `
  backend/test/user-management-rbac.test.js `
  backend/test/userAreaResponsibilityProtection.test.js
if ($LASTEXITCODE -ne 0) { throw "Pruebas focalizadas fallaron; exit=$LASTEXITCODE." }

$privateRoot = Join-Path $env:LOCALAPPDATA 'TraceFlow\go-live-delivery-20261211'
$inputFile = Join-Path $privateRoot 'catalog-import-input-final-20261213.NOT_AUTHORIZED.json'
$reportFile = Join-Path $privateRoot ('catalog-dry-run-industrial-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
if (Test-Path -LiteralPath $reportFile) { throw 'El reporte ya existe; espera un segundo y vuelve a generar la ruta.' }
Push-Location backend
node src/scripts/importMaterialCatalog.js --input $inputFile --report $reportFile
$dryRunExit = $LASTEXITCODE
Pop-Location
if (-not (Test-Path -LiteralPath $reportFile)) { throw "El CLI no generó reporte; exit=$dryRunExit." }
if ($dryRunExit -notin @(0, 2, 3)) { throw "Error de ejecución del CLI; exit=$dryRunExit." }
```

`--apply` queda expresamente fuera. Salida 0 significa plan sin conflictos, 2 conflictos de validación y 3 error transaccional; solo clasificar el resultado desde el JSON privado. Después del dry-run, la prueba API de provisión preparada (crea una cuenta sintética única, verifica username exacto y cambio obligatorio, luego la desactiva) se ejecuta únicamente en el QA industrial:

```powershell
$env:TRACEFLOW_QA_API_ORIGIN = 'http://127.0.0.1:4001'
node ./node_modules/@playwright/test/cli.js test --config=e2e/qa-authentication/qa-user-provisioning.config.cjs
```

El spec consume credenciales sintéticas desde los archivos locales protegidos y no imprime contraseñas/tokens. La cuenta se desactiva al finalizar; al terminar la suite restaurar el baseline QA mediante el procedimiento autorizado del responsable de QA. No ejecutar esta prueba si no se puede confirmar la restauración del target desechable. La prueba de interfaz de cuentas existente se corre aparte con la UI local en 5174; no usarla como sustituto del test de provisión.

La aserción interna del spec consulta `/api/health/test-target` antes de autenticarse, pero el resultado no incluye el nombre de la base ni el marcador. Por eso no reemplaza la verificación de identidad anterior. La prueba se preparó y pasó `node --check`; no se ejecutó ni se creó/desactivó ninguna cuenta en esta intervención.

### Promoción y despliegue controlados

1. LOCAL (`develop`): congelar el SHA candidato; build frontend `npm ci && npm run build`; backend `npm ci`, `npm run test:unit` y `npm run security:check`. `npm start` es solo `node src/server.js`; no migra ni siembra.
2. Abrir PR `develop → uat`; exigir checks/revisión. UAT despliega únicamente el mismo SHA certificado y conserva su alias. Validar health `/health` y `/api/health`, CORS y smoke de solo lectura. Aceptación del cliente debe referenciar ese SHA.
3. Abrir PR `uat → main`; comparar SHA con la aceptación, revisar el manifiesto de migraciones y obtener revisión humana. No crear tag hasta gate 20/20 y autorización.
4. Neon: runtime recibe `DATABASE_URL` pooled con `sslmode=verify-full`; migrador separado recibe `MIGRATOR_DATABASE_URL` directa con `sslmode=verify-full`. Ambas con usuario/secretos propios por ambiente; runtime no recibe URL/credencial migradora. Verificar host esperado y DB `traceflow_prod` antes de migración.
5. Migraciones se disparan exclusivamente por workflow controlado, después de cargar secretos/variables de GitHub Environment y aprobación manual. UTA: `gh workflow run migrations.yml --ref uat -f target_environment=uat -f confirm=EJECUTAR_MIGRACION`. Producción: `gh workflow run migrations.yml --ref main -f target_environment=production -f confirm=EJECUTAR_MIGRACION`. El job fija el SHA certificado, usa conexión directa del migrador, concurrency `traceflow-database-write`, valida destino y excluye migraciones QA. `APPROVED_CANDIDATE_MIGRATIONS` debe ser explícita (`none` o lista exacta permitida); no ejecutar migración si la lista no tiene dictamen.
6. Render API: Root `backend`, Node 22, Build `npm ci`, Start `npm start`, Health `/health`, rama `main`, Auto-Deploy y previews apagados. Variables runtime: `APP_ENV=production`, `NODE_ENV=production`, `PORT` del proveedor, `CLIENT_URL` origen HTTPS exacto, `DATABASE_URL`, `JWT_SECRET`, `QR_ENCRYPTION_KEY`, `TZ=America/Mexico_City`. `MIGRATOR_DATABASE_URL` no se instala en el Web Service.
7. Frontend productivo: Root `frontend`, Build `npm ci && npm run build`, output `dist`, rama `main`; `VITE_ENV=production`, `VITE_API_URL=https://<api-asignada>/api`, `VITE_ENABLE_MOCKING=false`. El fallback SPA y encabezados existentes están en `frontend/vercel.json`; no poner secretos en VITE. La URL de API y origen frontend se fijan mutuamente en CORS y `CLIENT_URL`.
8. Crear los servicios solo después de la autorización consolidada: la creación puede iniciar un build. Mantener retención/manual deploy hasta liberar el SHA exacto. Smoke PowerShell read-only, después de capturar las URLs asignadas:

```powershell
$ErrorActionPreference = 'Stop'
$api = 'https://<host-api-render-asignado>'
$frontend = 'https://<host-vercel-asignado>'
$health = Invoke-RestMethod "$api/health"
if ($health.status -ne 'OK' -or $health.environment -ne 'production') { throw 'Backend health/identidad incorrectos.' }
$apiHealth = Invoke-RestMethod "$api/api/health"
if ($apiHealth.success -ne $true) { throw 'API health falló.' }
$front = Invoke-WebRequest -Uri $frontend -Method Get
if ($front.StatusCode -ne 200) { throw 'Frontend no responde 200.' }
$probe = & curl.exe -sS -o NUL -w '%{http_code}' "$api/api/health/test-target"
if ($probe -ne '404') { throw 'Endpoint de guarda QA expuesto en Producción.' }
```

El arranque del backend debe registrar `APP_ENV=production` y DB esperada, sin secretos. Ejecutar también consulta `SELECT 1` con usuario runtime mediante `PGPASSFILE` protegido y `sslmode=verify-full`; comparar `current_database()` y host con variables `DATABASE_EXPECTED_*`. No autenticarse con cuenta real hasta el gate, y no escribir datos para probar. La URL productiva se registra solo después de confirmar HTTPS, CORS de origen exacto y consultas read-only.
9. Rollback de aplicación: volver manualmente al último SHA certificado. Rollback de DB es independiente y solo mediante migración `down` específicamente revisada o restauración aprobada; nunca `db:migrate:undo:all`. Solo tras comprobar cuál fue la última migración y que su `down` sea seguro, los comandos exactos del workflow son:

```powershell
gh workflow run rollback.yml --ref uat -f target_environment=uat -f step=1 -f confirm=CONFIRMAR_ROLLBACK
gh workflow run rollback.yml --ref main -f target_environment=production -f step=1 -f confirm=CONFIRMAR_ROLLBACK
```

En GitHub Environments, antes de los workflows deben existir `DATABASE_EXPECTED_APP_ENV`, `DATABASE_EXPECTED_HOST`, `DATABASE_EXPECTED_NAME`, `CLIENT_URL`, `APPROVED_CANDIDATE_MIGRATIONS`, `CERTIFIED_RELEASE_SHA`; secretos `DATABASE_URL`, `MIGRATOR_DATABASE_URL` y `JWT_SECRET`. En Render, solo runtime y secretos de producción. Vercel recibe las tres variables públicas VITE anteriores. Nunca compartir secretos entre UTA y Producción. No hay URL productiva real hasta que exista el servicio autorizado.

### Compatibilidad de migración Telares

El cambio del archivo histórico elimina usuarios sintéticos y contadores positivos de WIP al ejecutarlo en una instalación limpia. `sequelize_meta` registra el nombre de migración: instalaciones que ya lo aplicaron, incluida UTA, no lo vuelven a ejecutar ni reciben una actualización de sus datos existentes. No se hizo `undo`, migración ni escritura. Los datos codificados de máquina/BOM todavía requieren aprobación de Master Data antes de la carga inicial; el cambio no los convierte en parámetros industriales certificados.

## 22. Corte documental Codex 02 — 13 de diciembre de 2026

- La partición privada de catálogo es `1,077` filas candidatas + `6` aclaraciones de familia + `6` excepciones de identidad + `2` filas fuera de alcance = `1,091` referencias, sin duplicados. Su validación es estructural. El dry-run offline anterior produjo `614` altas, `384` actualizaciones, `55` sin cambios y `32` conflictos `MATERIAL_IDENTITY_AMBIGUOUS`; no fue consulta al destino ni autoriza `--apply`. El dry-run conectado del CLI sigue pendiente y no hubo cambios de catálogo.
- QA industrial sigue bloqueado antes de escrituras. Esta evidencia posterior reemplaza el preflight de conexión fallida descrito arriba: la conexión directa local con el migrador exacto y `SSL=false` autenticó; marcador e `instance_id` coinciden y las 60 guardas verifican. `assertTarget` falla por CONNECT efectivo a otras bases (17 por `PUBLIC` y grants directos a `sistema_enterprise_test_disposable`). `pg_conf_load_time()` es del 7 de diciembre y el archivo `pg_hba.conf` tiene mtime del 12; como no se recargó, no afirmar qué reglas HBA están efectivas. El fingerprint live falla en `subareas` por la diferencia `code`/`nomenclature`; el baseline pinneado original no cubre todo el esquema, por lo que no hay fingerprint verificable. No modificar grants, HBA, schema, migraciones, catálogo, ACL/RBAC ni datos operativos; no correr pruebas mutantes.
- RUN-19 completa la cronología de `3 PASS` anteriores a RUN-19 a `4 PASS` incluyendo RUN-19. RUN-18 permanece `PARTIAL` hasta comprobar concurrencia; no se eleva por pruebas unitarias ni por inferencia. La matriz total documentada sigue `4 PASS / 7 PARTIAL / 9 NOT EXECUTED`; el dictamen permanece **NO APTO**.
- La guía de promoción, migraciones y smoke checks es preparatoria. UTA no se redeployó, no hay frontend/API productivos y no se crearon servicios nuevos. Con presupuesto vigente de `$0`, Vercel Hobby no es una opción comercial válida para INTERPLAS; no se contrató un plan ni se generó gasto. No se crearon commits, tags ni publicaciones.

## Revalidación del gate industrial — 13 de diciembre de 2026

Esta comprobación reemplaza el resultado anterior de `assertTarget` y la incertidumbre basada solo en las fechas de archivo HBA:

- El gate de solo lectura pasó identidad/instancia/marcador/owner, ambos destinos QA autorizados, handshakes HBA para todas las otras bases conectables y 60 guardas. El rechazo efectivo se observó en el handshake con SQLSTATE `28000`; la respuesta española llega con U+FFFD en una letra acentuada, caso incorporado al clasificador. No se cambió ni recargó HBA, PostgreSQL, grants o bases.
- Un conteo de solo lectura dio 187 filas en las 30 tablas protegidas. La huella completa sigue sin calcularse: `subareas.code` es requerido por el contrato actual pero no existe en la tabla física, que expone `nomenclature`. El baseline original y su hash se preservan. No se asumió equivalencia, se excluyeron columnas ni se generó otro baseline.
- Se detuvieron ACL/RBAC, corridas mutantes, dry-run conectado, aprovisionamiento, migraciones y carga del catálogo antes de escribir. El dry-run offline sigue siendo evidencia separada; sus conflictos no autorizan un `apply`.
- La matriz sigue **4 PASS / 7 PARTIAL / 9 NOT EXECUTED**. RUN-18 continúa PARTIAL sin timestamps que demuestren concurrencia; la certificación 20/20 no está alcanzada. GO-LIVE sigue **NO LISTO** hasta una decisión sobre el contrato fingerprint y la ejecución segura de la regresión industrial.

## 23. Transición verificada y estado de liberación — 14 de diciembre de 2026

- La decisión formal de esquema del propietario se implementó sin tocar el baseline v2. La comparación de solo lectura verificó las 30 tablas, todas sus columnas históricas protegidas y los 187 registros: SHA global histórico `992ba56e846db405a45a3782e4de07950e8cdd817c76e7053f9ab576b7ef389d`. Se generó aparte el candidato v3 sellado en `%LOCALAPPDATA%\TraceFlow\qa-industrial\master-data-transition-v3.candidate.json` (artefacto SHA `1ff35138ebc68d071a55cb2c57525af85e9fa06917617047707adf47738c1293`; huella candidata `39d4ffb007ba18e9caf294dd93d12e5ee270feb367c7863be8afe9dd267e314d`). Única diferencia exacta: agregar `subareas.nomenclature`, sin borrar columnas históricas, crear `code` o inferir equivalencia.
- `assertTarget` confirmó instancia, owner, marcador, ambos destinos QA permitidos, handshakes rechazados por la política HBA efectiva para las demás bases conectables y 60 guardas activas. Después se aplicó el ACL autorizado de RUN-16 en esa base y se validaron 91 tablas, 1,295 columnas y 86 secuencias; las dos huellas conservaron sus valores. No se tocaron Master Data ni otras bases.
- Dry-run conectado del importador, solo lectura y sin `--apply`: el snapshot de QA tiene cero filas en los siete catálogos consultados. Por ello, la entrada de 1,077 filas (SHA `8b9279b4fefa17455a5d8cb7f788dc2b637809682eb00e16c5515a00f898f602`) produjo 1,077 conflictos `FAMILY_REFERENCE_UNRESOLVED`; `applied=false`. Reporte privado SHA `e591d15a7473f9985200ab94baa549782a0de8c64ab97d783c9b904653d0b6bd`. El plan offline previo de 1,085 decisiones no representa este snapshot.
- RBAC no se aplicó: el QA no contiene `ADMIN_ALM`; solo hay un `SUP_ALM` activo con otro conjunto de permisos. La previsualización falló cerrada antes de insertar enlaces. No se creó un rol ni se modificó la tabla protegida.
- Validación focalizada: 109/109 pruebas puras PASS; la proyección de agenda RUN-16 pasó 3/3 con el perfil industrial cargado. `security:check` terminó con 0 hallazgos en 13,447 archivos; `git diff --check` pasó para los archivos del corte.
- Corridas: **4 PASS / 7 PARTIAL / 9 NOT EXECUTED**; RUN-18 sigue PARTIAL hasta observar intervalos de concurrencia solapados. Las precondiciones y fixtures de RUN-16 no existen aún. La descripción de los 20 escenarios en el catálogo no equivale a ejecutarlos. GO-LIVE permanece **NO LISTO**; UAT–Producción está preparado pero no desplegado. No hubo migraciones, publicación ni gastos.
- Artefacto privado de contrato del runner: `%LOCALAPPDATA%\TraceFlow\qa-industrial\industrial-runner-contract-20261214.json`, SHA-256 `6f718dd6f76a20d0ed6f283540ff2559f64c79250222c3c77b0d4d185c6a8c0c`; indica `RUNNER_CONTRACT_ONLY` y cero corridas ejecutadas.

## 24. Estado consolidado de liberación — 14 de diciembre de 2026

El informe actualizado [QA_MASTER_REPORT.md](QA_MASTER_REPORT.md) sustituye los conteos históricos anteriores para este corte.

- La matriz queda **5 PASS / 6 PARTIAL / 9 NOT EXECUTED**; RUN-18 tiene evidencia de concurrencia real y RUN-16 mantiene aceptación entrante pendiente de la ventana de las 18:00 CDMX.
- La regresión actual quedó en backend **256 PASS / 0 FAIL / 5 SKIP**, frontend **105/105 PASS**, contratos E2E **10/10 PASS** y escaneo de seguridad **0 hallazgos / 13,468 archivos**. El build QA finalizó con una advertencia de bundle de 3.75 MB.
- El dry-run industrial del paquete aprobado no aplicó cambios. Conserva 4 conflictos de identidad/familia y referencias opcionales sin resolución exacta; el detalle y el hash del reporte constan en el informe QA. No usar `--apply` ni desplegar hasta resolver estas excepciones y completar las corridas parciales/no ejecutadas.
- Dictamen actualizado: **NO LISTO PARA PRODUCCIÓN**. La preparación UAT–Producción sigue documental; no hubo migraciones, creación de servicios, gasto, publicación ni despliegue.

## 25. Coordinación de entrega del 15 de diciembre de 2026, 02:05 CDMX

**Producción pendiente de certificación.** La matriz vigente registra 5 PASS, 6 PARTIAL y 9 NOT EXECUTED. El SHA-256 del archivo de RUN-18 coincide con el publicado en `INDUSTRIAL_CERTIFICATION_PROGRESS_20261215.md`. El archivo registra solapamiento HTTP y coincidencia de las lecturas independientes. La copia local en `develop` tiene cambios en curso sobre `58bc65eb`. Ese commit por sí solo no identifica el candidato de entrega.

### Continuidad de las corridas

| Frente | Evidencia vigente | Punto desde el que continuar |
| --- | --- | --- |
| Almacén, RUN-11 | El diario protegido registra `QR_BATCH_READBACK_VERIFIED` a la 01:50. Dos diarios de vista previa llegaron a `QR_PREVIEW_VERIFIED` hacia las 02:00. | Conciliar el mismo lote y sus efectos antes de un nuevo intento. Falta evidencia del consumo parcial y del saldo. |
| Mezcla y Extrusión | Sello v4 del aprobador existente en estado `SEALED`, con 60 guardas antes y después. RUN-12 registró `PREPARATION_INCOMPLETE_NO_RETRY`, código `MIXPREP_READBACK_HTTP_FAILED`, y verificación posterior de guardas y huella. | Conservar la cuenta existente. Identificar el GET y estado HTTP del intento RUN-12 y conciliar la preparación desde el lector autorizado antes de cualquier nueva mutación. RUN-16 necesita comprobación de su ventana vigente y aceptación entrante. |
| Almacén → Mezcla → Extrusión → Telares | RUN-01 figura sin ejecución completa. | Cerrar con un mismo linaje de QR, cantidades y lecturas persistidas desde recepción hasta Telares. |
| Laminado, Liner/Globo y Corte | RUN-20 sigue parcial. El índice `laminado_single_active_spec_idx` admite una ficha activa en total. La ficha activa documentada es ajena al fixture. | Mantener la ficha y el índice. Pendiente evidencia válida de transformación multirrollo, genealogía y recepción en Corte, con los contratos de proceso aplicables. |
| Definiciones operativas | RUN-08 y RUN-14 conservan los pendientes descritos en sus revisiones de alcance. | Una decisión de alcance o un contrato aprobado es independiente de las autorizaciones de fixtures TEST_ONLY. |

El navegador confirmó que el backend QA en `127.0.0.1:4001` reportó `verified=true`, perfil `industrial-disposable`, base `sistema_enterprise_qa_industrial_disposable`, propietario, runtime, marcador e instancia del expediente. Durante este corte no se tomó turno de escritura. El conector de Codex no devolvió las sesiones. Windows registró la aplicación instalada como ChatGPT y la política de control de aplicaciones bloqueó su apertura. La ventana de escritorio accesible era Edge. No se enviaron instrucciones a otros agentes.

### Catálogo de Almacén

Se contrastaron las coordenadas de los cuatro conflictos del dry-run de 507 filas con el candidato de 1,077 y su manifiesto de exclusiones. Las huellas de los archivos coinciden con la conciliación protegida del 14 de diciembre.

| Hoja y fila de origen | Resultado en el paquete final |
| --- | --- |
| LOCALIDADES ALMACEN1, filas 818 y 821 | Cada fila tiene una coincidencia, conserva el código de artículo y cambia de familia. La decisión registrada para ambas es `CREATE_SEPARATE_MECHANICAL_IDENTITY`. |
| LOCALIDADES ALMACEN2, filas 232 y 234 | Ambas están fuera del candidato de 1,077 y figuran como `OUT_OF_SCOPE_OTR` en el manifiesto de 14 exclusiones. |

Queda pendiente el dry-run de las 1,077 filas contra el snapshot industrial poblado y vigente, registrando identidad de destino, huella de entrada y `applied=false`. El dry-run anterior para esa entrada consultó referencias vacías. En esta sesión Windows denegó la conexión TCP a `127.0.0.1:5432` (10013), antes de autenticar. El importador debe ejecutarse desde el entorno local con acceso autorizado a PostgreSQL y usar su transacción de solo lectura. No volver a solicitar las cuatro clasificaciones ya identificadas en este cruce.

### UAT y control de promoción

- A las 02:02 CDMX el alias Vercel de UAT abrió el dashboard. En el servicio Render documentado, `/health` respondió `status=OK`, versión `1.0.0`, y `/api/health` devolvió `success=true`. El servicio despertó durante la lectura. Son comprobaciones de disponibilidad. El campo `environment=production` coincide con el uso de `NODE_ENV` en el commit histórico documentado de UAT. Para identificar una entrega productiva se requieren el alias asignado a Producción y la correspondencia del SHA con la aceptación de UAT.
- En la selección anterior de migraciones, cinco archivos agregados al árbol quedaban incluidos incluso con `APPROVED_CANDIDATE_MIGRATIONS=none`. Migración, rollback y carga de catálogos UAT comparten ahora `.github/release-migrations.json` y el mismo preparador. El manifiesto distingue 166 históricas, 11 candidatas sujetas a aprobación explícita y tres exclusivas de QA. El preparador rechaza archivos sin clasificar y exige el SHA del ambiente.
- Siete pruebas locales pasaron, incluida la preparación en directorios temporales de 166 entradas sin candidatas y 167 con una aprobación simulada. Se comprobó el consumo del directorio preparado en los tres YAML. Las pruebas no ejecutan migraciones. Los cambios quedan en el árbol local, pendientes de integración y CI del candidato.
- El corte no entrega URL productiva. Para la promoción siguen pendientes la evidencia industrial, el catálogo sobre datos de referencia vigentes, el SHA aceptado en UAT y la autorización formal de liberación.

