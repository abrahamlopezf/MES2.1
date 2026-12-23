# MVC-02 — Extrusión: consulta de turno y racks

## Estado

**MVC-02 INTEGRADA CON RESTRICCIONES NO BLOQUEANTES.** La extracción está en el árbol principal, conserva la consulta y el contrato de `GET /racks`. No se inició MVC-03.

## Alcance

Se movió al servicio la resolución de la sesión de Extrusión abierta que determina el contexto de custodia enviado a `getPtiRacks`. Se añadió una prueba de caracterización para la ruta/controlador y se reutilizó el mismo lookup en `getActiveExtrusionShiftSession` para evitar duplicar el criterio de selección.

No se modificaron rutas, middleware, permisos, modelos, asociaciones, datos, reglas de turno, racks, mezclas ni lógica industrial.

## Evidencia

- Línea base y estado Git: [BASELINE.md](BASELINE.md).
- Implementación y validaciones: [IMPLEMENTATION_AND_VALIDATION.md](IMPLEMENTATION_AND_VALIDATION.md).
- Resultados por comando: [TEST_EVIDENCE.md](TEST_EVIDENCE.md).
- Respaldo e hashes: [RECOVERY_MANIFEST.md](RECOVERY_MANIFEST.md).
- Cambios integrados y restricciones: [INTEGRATION_REPORT.md](INTEGRATION_REPORT.md).
- Próxima unidad propuesta: [MVC-03_PROPOSAL.md](MVC-03_PROPOSAL.md).
- Parche aislado: [extrusion-mvc-unit-02.patch](extrusion-mvc-unit-02.patch).

## Restricciones

La suite unitaria conserva tres fallos preexistentes de Telares. Las pruebas locales de integración que escriben en sesiones, mezclas o racks no se ejecutaron porque no se cuenta con una instancia QA desechable autorizada y el registro de defectos documenta una sesión activa sensible. Esta unidad no certifica flujos E2E QR-First ni relevos de Extrusión.
