# MVC-03 — Manifiesto de recuperación

Respaldo externo: %TEMP%\traceflow-mvc03-recovery-20261203-1. Contiene copias puntuales de controller, service, rutas concurrentes, package.json y roadmap, hashes iniciales, estado Git, diff objetivo e índice vacío. No incluye .env ni secretos.

## Hashes finales

- consumptionOrder.controller.js: CCC82EC50403CB3246F8BF14E99F1FC4D8B40E3C9B914F780A467205C5ACC6E2.
- consumptionOrder.service.js: 7B2DA773492815A194A6C559664DA37F1A88E83F4672275EB744F090082BA28A.
- consumptionOrder.controller.characterization.test.js: B9D4ADF1AB5E364626DCA420C3675A7F7FB73AF2EE0F9B8B4E3A46333F05161D.
- warehouse.routes.js: preservado, sin cambios propios MVC-03.

## Recuperación puntual

No restaurar archivos completos. Para revertir MVC-03A, quitar únicamente la delegación getOrdersForUser del controller, el método aditivo del service y el test nuevo, preservando cambios concurrentes/posteriores. El parche odc-mvc-03a.patch es reversible; git apply --reverse --check --ignore-space-change pasó después de integrar.

Revisar hashes antes de cualquier recuperación. No usar reset, checkout, restore, stash, clean ni reemplazo global.

## Estado Git

HEAD continúa 58bc65eb4c6a9c446472b25befc28607ae19a0cd; índice vacío. Sin commits, push, merge, despliegue, migración, escritura DB ni cambio a entorno.
