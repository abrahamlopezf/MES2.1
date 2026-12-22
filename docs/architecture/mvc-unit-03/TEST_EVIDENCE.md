# MVC-03A — Evidencia de pruebas

Fecha 2026-12-03. Caracterización con mocks; sin operaciones en PostgreSQL.

| Verificación | Antes | Después | Resultado |
|---|---:|---:|---|
| Caracterización ODC controller/service | 19/19 | 19/19 | PASS en snapshot y árbol principal |
| npm run test:unit | 145/148 | 164/167 | Mismos tres fallos de Telares |
| dev:check | PASS | PASS | DEV/QA loopback, aislamiento y paridad |
| security:check | 13,325, 0 hallazgos | 13,326, 0 hallazgos | PASS |
| db:verify:local | PASS | PASS | Solo lectura, DB local, 641 materiales activos |
| test:integrity | PASS | PASS | 30 tablas, 2,972 registros, SHA aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83 |
| Integración ODC/FIFO con escritura | NOT EXECUTED | NOT EXECUTED | QA no descartable |
| Import/carga de controller y service | PASS | PASS | Cubierto por caracterización |
| Escaneo ORM | 43 controladores, 2 marcadores | 43, 2 | ODC y Scrap; conteo estático |

Fallas preexistentes:
1. Telares output routes block Globo for rolls, bands and cintilla alike — no ocurre excepción esperada.
2. normalizeProductionRoute valida destinos de Diagrama 1 (ROLLO_TELA) y bloquea GLOBO — no ocurre excepción esperada.
3. normalizeProductionRoute valida destinos de Diagrama 2 (BANDA y CINTA) y bloquea GLOBO/LAMINADO — aserción de error no coincide.

Los mismos tests fallaron en baseline/post; no se editaron. El primer intento de caracterización y la primera suite del snapshot se bloquearon por dbGuard al faltar DB_USER (la suite reportó 6 cargas fallidas, sin defectos de aserción atribuibles al cambio). Se reintentó cargando el perfil local validado en los procesos Node mediante DOTENV_CONFIG_PATH y NODE_OPTIONS=--require=dotenv/config: caracterización 19/19; suite completa 164/167 con solo los tres fallos Telares preexistentes. No fue regresión funcional.
