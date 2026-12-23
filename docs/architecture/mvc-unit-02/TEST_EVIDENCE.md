# MVC-02 — Evidencia de pruebas

Fecha: 2026-12-03. Ambiente local protegido; no se realizaron escrituras operativas ni conexiones remotas.

| Validación | Antes | Después | Resultado |
|---|---:|---:|---|
| Caracterización `racksController.characterization.test.js` | 9/9 | 9/9 | PASS; mismo conjunto de casos |
| `npm run test:unit` | 136/139 | 145/148 | Tres fallos preexistentes de Telares, mismos títulos y aserciones; la nueva caracterización aporta 9 PASS |
| `npm run dev:check` | PASS | PASS | Versiones y aislamiento DEV/QA locales; Master Data igual |
| `npm run security:check` | PASS, 13,317 archivos | PASS, 13,318 archivos | 0 hallazgos |
| `npm run db:verify:local` | PASS | PASS | DB local `sistema_enterprise`, loopback, 641 materiales activos |
| `npm run test:integrity` | PASS | PASS | 30 tablas, 2,972 registros; SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83` |
| Pruebas de lógica de turno/saldo | 30/30 | Cubiertas por unitarias | PASS antes; la suite posterior mantiene cobertura existente |
| GET `/racks` local de solo lectura | HTTP 200, 19 racks | HTTP 200, 19 racks, mismo hash de respuesta | PASS antes/después en snapshot; no escribe datos |
| E2E de turnos/relevos/racks | — | NOT EXECUTED | Requiere DB QA descartable; no preparar turnos ni mezclas en DB local operativa |
| Guardas de aislamiento | 10/10 en línea base MVC-01 histórica | guardas integradas en `test:unit` y `dev:check` | PASS; nunca se debilitó `dbGuard` |
| Imports, carga y registro de ruta | PASS | PASS por prueba de ruta y carga de controller/service | Sin imports rotos observados |

## Fallos de unitarias que persisten

1. `Telares output routes block Globo for rolls, bands and cintilla alike` — falta la excepción esperada.
2. `normalizeProductionRoute valida destinos de Diagrama 1 (ROLLO_TELA) y bloquea GLOBO` — falta la excepción esperada.
3. `normalizeProductionRoute valida destinos de Diagrama 2 (BANDA y CINTA) y bloquea GLOBO/LAMINADO` — la aserción de error esperado no coincide.

Aparecieron igualmente en el baseline de esta intervención; se dejaron intactos por estar fuera de Extrusión/MVC-02. No se atribuyen como regresión.

## Caracterización de `GET /racks`

La prueba verifica: sesión más reciente con estado abierto y orden `opened_at DESC`; `id` cuando no está listo el relevo; `null` si no hay sesión o si `handoff_ready_at` existe; lista vacía/múltiples racks conservada; error Sequelize y error del servicio propagados con `next(error)`; query params ignorados igual que antes; middleware de autenticación/permiso sin cambio; y uso del mismo lookup por API preexistente de turno activo.

No se probó la denegación por cada rol individual ni el ciclo QR completo; eso requiere integración autenticada en QA aislada.
