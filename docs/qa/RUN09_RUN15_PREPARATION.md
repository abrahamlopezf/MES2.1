# Preparación RUN-09 y RUN-15

Ambos ejecutores están deshabilitados por defecto. Las pruebas offline validan contratos y rechazo de entradas incorrectas. No acreditan corridas industriales.

## RUN-09

El servicio distribuye piezas entre racks compatibles de forma automática. El ejecutor exige una cola activa propia, dos QR vírgenes de un lote TEST_ONLY y un perfil PTI activo con 0.9 kg netos por pieza. Antes del ingreso comprueba que ningún rack ajeno sea candidato a recibir producción. La exclusión depende también del turno exclusivo de escritura.

Se necesitan `run09-rack-binding.v1.json` y `run09-rack-source.v1.json` en el almacén local protegido de TraceFlow. Deben provenir de la preparación real aprobada de una mezcla RUN-09 y su lote QR. El contrato en `run09-rack-change-contract.v1.cjs` define los campos y vincula la evidencia por SHA-256. No se dispone de un aprovisionador que produzca estos artefactos en este cambio.

La ejecución visible crea los dos racks mediante UI, registra 200 piezas, 10 kg de merma estimada y verifica 180 kg netos, 60 kg de saldo y genealogía de ambos racks. Los valores son sintéticos y no representan pesajes físicos.

La configuración es `e2e/industrial/run09-rack-change.v1.config.cjs`. Requiere `TRACEFLOW_RUN09_EXECUTE=1`, `TRACEFLOW_RUN09_REVIEWED=1` y `TRACEFLOW_INDUSTRIAL_WRITE_LEASE=RUN-09` después de revisar los artefactos y obtener el turno exclusivo.

## RUN-15

Se necesitan `run15-custody-binding.v1.json` y `run15-custody-source.v1.json` en el mismo almacén protegido. Deben identificar un rollo recién terminado por Telares mediante UI, su ejecución y evento FINALIZED. Debe existir una especificación activa compatible, una cola FIFO sin órdenes competidoras y dos supervisores TEST_ONLY autorizados en Corte y destino. El contrato verifica la fuente contra el evento vivo y la ruta ofrecida por el backend. La preparación de un rollo nuevo y sus artefactos protegidos sigue pendiente.

El ejecutor crea la solicitud desde Corte y confirma la recogida desde el proceso receptor. Comprueba la orden PICKED y el movimiento TRANSFERENCIA_AREA con su folio. La UI de solicitud no envía notas, por lo que el control exige ausencia de órdenes pendientes y verifica el ID devuelto antes de recoger.

La configuración es `e2e/industrial/run15-custody.v1.config.cjs`. Requiere `TRACEFLOW_RUN15_EXECUTE=1`, `TRACEFLOW_RUN15_REVIEWED=1` y `TRACEFLOW_INDUSTRIAL_WRITE_LEASE=RUN-15` después de revisar los artefactos y obtener el turno exclusivo.

Comprobación de compatibilidad dirigida posterior: el telar sellado V8 está enlazado al BOM 30 y al PTI 58. En QA no hay especificaciones activas de Globo; la ficha activa Laminado ID 2 está enlazada al BOM 19. Por tanto no existe ahora un destino de proceso activo compatible con el rollo de BOM 30 que espera RUN-15. Los dos artefactos de origen protegidos siguen ausentes. No se creó un rollo, no se generó una vinculación y no se alteró una máquina o cola. RUN-15 permanece PARTIAL hasta disponer de un origen TEST_ONLY producido por UI y un destino compatible según el catálogo oficial.

Los ejecutores validan identidad industrial y sellos mediante el preflight global. Una respuesta desconocida detiene la ejecución sin reintento. No reutilizar un journal existente ni crear evidencias manualmente para habilitar la corrida.
