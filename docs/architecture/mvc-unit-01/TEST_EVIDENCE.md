# Evidencia de pruebas MVC-01

Fecha: 2026-12-03. Ambiente DB de desarrollo/pruebas local en loopback, validado por guardas.

| Fase | Resultado |
|---|---|
| Caracterización antes | 3/3 PASS; ORM simulado |
| `git apply --check` sobre main actual | PASS |
| Caracterización integrada | 3/3 PASS |
| `node --test src/modules/warehouse/*.test.js` | 6/6 PASS; suites focalizadas ampliadas Almacén | 13/13 PASS |
| `node --test test/envIsolationGuard.test.js` | 10/10 PASS |
| `npm run test:unit` baseline | 132/136 PASS; fallos: 3 expectativas Telares + QR/Zxing |
| `npm run test:unit` posterior | 136/139 PASS; fallos: 3 expectativas Telares. QR pasó en la corrida posterior. |
| `npm run security:check` | PASS; 13,310 archivos, 0 findings |
| `npm run dev:check` | PASS; ambos perfiles local/test en loopback, Master Data parity PASS |
| `npm run db:verify:local` antes/después | PASS; validación SELECT local, 641 materiales activos |
| `npm run test:integrity` antes/después | PASS; 2,972/30 y fingerprint idéntico `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83` |
| Carga controller/rutas | PASS |
| Diff check | Sin whitespace error en archivos de MVC-01; avisos ajenos concurrentes listados en informe |

Los fallos Telares fueron observados antes y después, y no hay archivos Telares en el parche. No se realizaron migraciones, seeders, pruebas con DML ni conexiones remotas.

