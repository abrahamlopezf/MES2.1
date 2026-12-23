# RUN-14 · Revisión del alcance de reproceso

Estado **EXCLUDED FROM GATE — NOT CERTIFIED** para el flujo de reprocesamiento de scrap que genere un nuevo PTI. No se ejecutaron operaciones ni se modificaron datos. La exclusión no cubre el registro, control ni trazabilidad de scrap/merma que permanecen en los criterios aprobados de las demás corridas.

## Evidencia del contrato

- `e2e/industrial/run-catalog.cjs`, RUN-14, exige PTI de entrada, ruta/especificación explícitamente aprobada y QR nuevo. Pide comprobar autorización, genealogía y cantidades. El catálogo indica que faltan ruta confirmada y corrida persistida.
- `QR_FIRST_FUNCTIONAL_SPEC.md` no define una ruta específica de reproceso. `docs/qa/qr-first-validation/01_QR_FIRST_REQUIREMENTS.md` exige auditabilidad del reproceso y reconoce que las reglas y pruebas específicas faltan. `04_TRACEABILITY_GENEALOGY_AUDIT.md` registra el riesgo de doble contabilización.
- `backend/src/modules/scrap/scrap.service.js`, `reprocessScrap`, descuenta cantidad de un contenedor y registra movimiento REPROCESS. No crea un PTI de salida con QR y genealogía. El controlador `scrap.controller.js`, `recycle`, realiza una salida SALIDA_RECICLAJE mediante `/recycling` del router legado. `backend/src/routes/index.js` no monta dicho router. Este código no demuestra un flujo aprobado para RUN-14.
- `e2e/industrial/industrial-scenario-api-executors.v1.cjs` rechaza RUN-14 por ausencia de ruta montada; su prueba verifica el rechazo antes de consultar el destino.

## Decisión de alcance del propietario — 2026-12-16

El propietario autorizó excluir del gate únicamente el reprocesamiento de scrap para generar un PTI nuevo: no hay una definición funcional aprobada para ese flujo. RUN-14 se conserva como **EXCLUDED FROM GATE — NOT CERTIFIED**, sin PASS y sin desarrollo adicional para satisfacer este escenario. Su evidencia y los criterios actuales permanecen en la matriz. El reprocesamiento queda como requerimiento pendiente de definición del cliente.

La exclusión no reduce los requisitos de certificación de registro, control y trazabilidad de scrap y merma incluidos en el alcance aprobado (por ejemplo, RUN-12 y RUN-13); cada criterio conserva su estado y evidencia propios. La mera existencia de un método legado o de enlaces genéricos no acredita RUN-14. La autorización fue expresa en la conversación del 2026-12-16; no se hicieron operaciones de base de datos ni publicación.
