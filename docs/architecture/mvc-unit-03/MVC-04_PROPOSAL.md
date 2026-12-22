# Propuesta MVC-04 — scrap.controller.js

Solo propuesta; no modificar Scrap antes de autorización. Riesgo medio-alto por ledger de movimientos, transferencias, row locks, hooks de auditoría y eventos.

## Archivos observados

- backend/src/modules/scrap/scrap.controller.js
- backend/src/modules/scrap/scrap.routes.js
- backend/src/modules/scrap/scrap.validator.js
- backend/src/modules/scrap/services/updateContainerInventory.service.js
- backend/src/modules/scrap/services/scrapLedger.service.js
- backend/src/modules/scrap/scrap.audit.service.js
- backend/src/modules/scrap/scrap.listeners.js
- modelos ScrapContainer, ScrapMovement, ScrapCatalog, StorageRack, ProcessRunInput/Output y TraceableItem.

## Endpoints actuales

- GET /containers: filtra status/catalog, incluye tipo/rack, ordena id DESC; successResponse 200/error 500.
- POST /containers: crea contenedor AVAILABLE/activo en controller; 201/error 400.
- GET /containers/:id: incluye tipo, rack y movimientos ordenados; 404 si no existe, 200 si existe, error 500.
- POST /movements: delega updateContainerInventory sin transacción externa; helper abre la suya, bloquea contenedor y registra ledger; 201/error 400.
- POST /transfers: controller abre transacción; hace movimiento negativo origen y positivo destino, mismo folio TRAN-*, pasa la misma transacción a ambos, commit o rollback total; 200/error 400.
- POST /recycling: delega salida negativa SALIDA_RECICLAJE sin transacción externa; helper abre/cierra la suya; 200/error 400.

El router aplica middleware de auditoría HTTP y autenticación global; permisos scrap.view/create/transfer/recycle o scrap.manage por ruta. Preservar todos.

## Frontera transaccional y riesgo observado

updateContainerInventory abre transacción propia si no recibe una; busca ScrapContainer con lock, valida activo/estado/saldo/capacidad, registra ScrapMovement por ScrapLedgerService, actualiza saldo/status y guarda; commit/rollback solo cuando es dueña.

Transfer abre una transacción en controller y ejecuta dos llamadas al helper con esa misma transacción. El helper emite eventos luego de persistir cada tramo; si recibe transacción externa, los eventos pueden salir antes del commit exterior. En rollback podría quedar evento prematuro. Es riesgo preexistente por validar; no corregir durante extracción.

El hook afterCreate del ledger registra AuditLog en transaction.afterCommit y absorbe fallos. Conservar el momento y best-effort.

No se observó creación/manipulación directa de QR en el controller. Se pasan process_run_id y traceable_item_id como referencias que deben preservarse.

## División propuesta

1. MVC-04A lecturas: listContainers/getContainer; conservar filtros, includes, orden, 404, permisos y JSON.
2. MVC-04B alta contenedor: mover ScrapContainer.create a servicio, preservar defaults y response.
3. MVC-04C movimiento/reciclaje: delegación al servicio transaccional existente; mantener lock, ledger, balance, status, evento y errores.
4. MVC-04D transferencia: extraer orquestación manteniendo una transacción, mismo folio y orden salida-origen/entrada-destino. No alterar evento prematuro como parte del cambio MVC.
5. MVC-04E validación integral solo tras subunidades previas.

No crear repositorio ni descomponer el módulo completo sin valor probado.

## Pruebas requeridas

- Caracterización mock de filtros, includes, permisos, validators, respuestas y errores.
- QA PostgreSQL desechable: movimiento normal; errores entre ledger y saldo; capacidad/saldo; contenedor inactivo/bloqueado; rollback en cada mitad de transferencia; concurrencia sobre el mismo contenedor; audit afterCommit; fallo de evento.
- Verificar saldo, movimientos, estado, auditoría, eventos y rollback persistidos.
- test:integrity, test:unit, security:check, dev:check, db:verify:local y huella Master Data antes/después.

No escribir en DEV o QA persistente.
