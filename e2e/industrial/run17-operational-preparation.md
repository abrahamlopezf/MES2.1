# RUN-17 — preparación pendiente

El catálogo v3 identifica el PTI azul, el PTI de control, la ficha que excluye el primero y el telar de prueba. No demuestra que exista un rack cargado. El QR del plan histórico es una referencia sintética y no identifica un QR emitido por la aplicación.

## Secuencia necesaria

1. Verificar el sello industrial, las 60 guardas, el turno abierto y la identidad del supervisor propietario. Confirmar las credenciales y permisos efectivos del solicitante, aprobador independiente y operador de Telares.
2. Aislar las seis materias del catálogo RUN-17 y comprobar existencias cero. Emitir QR mediante la aplicación, registrar las recepciones visibles y surtir la ODC. Conservar los QR hijo y los identificadores persistidos.
3. Preparar la fórmula azul de 500 kg en la extrusora compatible mediante la aprobación independiente. Comprobar la preparación, la cola y su balance.
4. Emitir el QR del rack, crear el rack por el formulario de Extrusión y registrar producción compatible con el perfil de peso y la ruta `TELARES_ROLLO`. Conservar la entrada de producción y la genealogía del QR generado.
5. Verificar la identidad real con `run17-real-rack-contract.v1.cjs`. El rack debe contener el PTI excluido de la ficha y el PTI de control debe estar incluido. Vincular los IDs y QR reales al nuevo ejecutor negativo, manteniendo intacto el plan histórico.
6. Verificar que el rechazo del endpoint real sea HTTP 409 por incompatibilidad y que el estado y la trazabilidad permanezcan sin cambios. La interfaz bloquea la combinación antes de enviarla, por lo que la prueba del rechazo del servidor requiere el carril autenticado de prueba negativa existente.

## Trabajo de implementación pendiente

- Incorporar el namespace RUN-17 al contrato de emisión QR con verificación exacta de alcance y diario de despacho. El emisor actual admite otros identificadores de corrida.
- Separar la preparación de UI del rechazo negativo, con diarios y recuperación por lectura de cada escritura confirmada. Reutilizar los patrones RUN-06/07 de recepción, ODC, aprobación y rack.
- Adaptar `run17-negative-api` para aceptar únicamente la vinculación verificada al QR emitido. El ejecutor actual exige la referencia sintética histórica y no puede certificar un rack real sin esa adaptación.

Las pruebas offline del contrato de rack no certifican ejecución industrial. No se han creado registros mediante este documento.
