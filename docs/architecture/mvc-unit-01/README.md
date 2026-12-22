# MVC-00 y MVC-01 — estado de integración

**Fecha:** 2026-12-03  
**Dictamen:** **MVC-01 INTEGRADA CON RESTRICCIONES**

MVC-01 se integró al árbol principal en `main` (`58bc65eb4c6a9c446472b25befc28607ae19a0cd`) mediante el parche revisado. La consulta y el cálculo `count + 1` ahora residen en `warehouse.service.js`; el endpoint, permisos, respuesta, errores y comportamiento se conservaron. Se agregó caracterización ORM mockeada. No se tocó índice Git, no hubo commit, migración, cambio de datos, frontend ni intervención en otros controladores.

La integración queda con restricciones porque la suite completa conserva tres fallos preexistentes de reglas de Telares. El baseline anterior a la integración tenía cuatro fallos, incluido uno QR que pasó en la corrida posterior. No hay fallo nuevo atribuible a MVC-01.

## Aislamiento y causa de la copia anterior

La copia actual usada en la intervención está registrada como worktree separado y el archivo `.git` apunta al repositorio principal. La copia histórica que reportó `git status` fallido no pudo ser inspeccionada en el estado exacto del fallo; por ello su causa técnica no se atribuye a OneDrive ni se declara confirmada. Se comprobó en cambio que aquel snapshot anterior representaba solo HEAD y carecía de cambios concurrentes y dependencias/configuración suficientes.

Para esta integración se operó sobre el árbol principal únicamente después de validar lectura, rama, HEAD, estado, índice, hashes y conflicto de aplicación. Se preparó un respaldo puntual externo. El índice permaneció vacío y los cambios concurrentes identificados se conservaron.

## Documentos de evidencia

- [Baseline actualizado](BASELINE.md)
- [Implementación y validación](IMPLEMENTATION_AND_VALIDATION.md)
- [Informe de integración](INTEGRATION_REPORT.md)
- [Propuesta MVC-02](MVC-02_PROPOSAL.md)
- [Evidencia de pruebas](TEST_EVIDENCE.md)
- [Manifest de recuperación](RECOVERY_MANIFEST.md)
- [Parche exacto integrado](warehouse-mvc-unit-01.patch)

No se inicia MVC-02 hasta recibir autorización expresa.
