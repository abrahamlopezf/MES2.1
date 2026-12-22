# Baseline MVC-01 — árbol principal

**Fecha de ejecución:** 2026-12-03. Se usaron resultados ejecutados contra el árbol principal; los resultados del snapshot anterior se consideran históricos.

## Estado del repositorio al inicio

- Rama `main`; HEAD `58bc65eb4c6a9c446472b25befc28607ae19a0cd`.
- Índice sin cambios staged.
- 27 archivos rastreados modificados y 8 rutas no rastreadas antes de la unidad.
- Los dos archivos objetivo estaban limpios en Git y sus hashes eran los indicados en `RECOVERY_MANIFEST.md`.
- El parche no incluía ni modificó `warehouse.routes.js`, que ya tenía cambio concurrente.

## Comprobaciones previas

| Comprobación | Resultado | Observación |
|---|---|---|
| Caracterización original | PASS 3/3 | ORM simulado; prefijo LIKE, count 0/41 y `next(error)`; sin acceso a DB. |
| `npm run test:unit` | FAIL 4 de 136; 132 PASS | Tres fallos de expectativas Telares y uno QR/Zxing. |
| Guardas de aislamiento | PASS 10/10 | Incluye selección fail-closed del perfil Sequelize CLI. |
| Pruebas focalizadas Almacén | PASS 10/10 | Suite posterior equivalente fue 13/13 contando las 3 pruebas MVC-01 nuevas. |
| `security:check` | PASS | Corrida previa observada: 13,309 archivos, 0 hallazgos. |
| `dev:check` | PASS | Perfil local/QA, loopback y parity Master Data. |
| `db:verify:local` | PASS | Solo conexión/consultas de validación local; 641 materiales activos. |
| `test:integrity` | PASS | 2,972 filas/30 tablas; SHA-256 `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83`. |
| Carga módulos Almacén | PASS | Verificado después de la integración junto con las rutas. |

## Fallos de baseline registrados

1. `backend/test/telares.production-rules.test.js`: falta una excepción esperada para rutas de Globo.
2. `backend/test/telares.rules.test.js`: las aserciones de rutas Diagramas 1 y 2 fallan contra la implementación actual.
3. `backend/test/qr.traceability-tree.test.js`: el decodificador ZXing no descifró en esa corrida; pasó en post-integración.

Los fallos se mantienen fuera del alcance de MVC-01 y no se corrigieron.

## Seguridad de las pruebas

Las verificaciones de DB usaron exclusivamente `sistema_enterprise` local y `sistema_enterprise_test` local sobre `127.0.0.1:5432`. No se usó Neon, UAT remoto ni producción. No se ejecutaron pruebas de integración con escrituras, migraciones ni seeders. El fingerprint Master Data previo y posterior fue idéntico.

