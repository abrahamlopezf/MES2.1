# MVC-03 — Baseline

Fecha: 2026-12-03.

## Árbol principal antes de MVC-03A

- Rama main; HEAD 58bc65eb4c6a9c446472b25befc28607ae19a0cd.
- Índice vacío.
- Estado previo: 31 archivos rastreados modificados y 10 rutas no rastreadas. Se preservaron. warehouse.routes.js tenía trabajo concurrente que añade SUP_ALM al middleware de escaneo/estado; no se modificó.
- consumptionOrder.controller.js y consumptionOrder.service.js estaban limpios al comienzo.
- Snapshot Git separado, detached en el mismo HEAD, con los archivos modificados vigentes copiados. Se copiaron 56 archivos/rutas no secretos. No se copió .env ni credenciales. Se usó junction a dependencias locales; no se instalaron ni actualizaron paquetes.
- El primer intento de prueba aislada se cerró en dbGuard por faltar DB_USER. Se reintentó cargando en memoria el perfil local validado mediante DOTENV_CONFIG_PATH/dotenv-config, sin copiar el archivo ni imprimir valores.

## Hashes iniciales

- consumptionOrder.controller.js: B27CEFE88A1646DBFDD88E70AC24AAF9A46395EC5F7819A087C28A70D2FC2533.
- consumptionOrder.service.js: D66876ADCAD6C6CCA15B6F251496B8A807FC5FD4C29F0B7AADEE67375561A1B0.
- warehouse.routes.js: 7438F93E774A84E0D756FCB151D6D4E61546066C6B1E6E0096D390C25ABE5C45 (concurrente, no editado).
- backend/package.json: 6CEF3854DBC23667361A5823BF9F11FB0B6679641CEADFD4C73DB14364531F9C (concurrente, no editado).
- roadmap: 7C33AEFEDA4C5C4EAAC724BD376A625FFFFD5BF847B1DA1698289732E7DE3CF5.

## Resultados antes de MVC-03A

- test:unit: 145/148 PASS; tres fallos preexistentes de Telares.
- dev:check PASS; DEV/QA loopback, versiones y paridad Master Data.
- security:check PASS, 13,325 archivos, 0 hallazgos.
- db:verify:local PASS; sistema_enterprise en loopback, 641 materiales activos.
- test:integrity PASS; 30 tablas maestras, 2,972 filas, SHA-256 aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83.
- La prueba de caracterización pasó 19/19 en snapshot antes de extraer.
- No se ejecutó integración ODC/FIFO que escribe datos QA.

QR_FIRST_FUNCTIONAL_SPEC.md existe en la raíz. La matriz QR-First y contratos confirman atomicidad para consumos y genealogía. QA-ODC-PACK-001 permanece P1: lotes equivalentes antiguos sin presentation_quantity produjeron diferencia entre vista previa FIFO/empaque y consumo observado. No se redefinió ni probó ese flujo con escrituras.
