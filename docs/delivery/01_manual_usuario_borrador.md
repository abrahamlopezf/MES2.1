# Manual de usuario TraceFlow MES — borrador parcial

**No entregar a operadores todavía.** Este borrador registra exclusivamente la interfaz comprobable en el código actual. No hubo verificación de navegador por rol, ambiente, celular ni operación industrial sobre el candidato final. Las corridas y módulos siguen bajo certificación de Codex 01.

## Acceso — evidencia de código

La pantalla `LoginPage` muestra **Acceso al sistema** y solicita **Usuario o No. de Nómina** y contraseña. El mensaje de error se presenta dentro de la página. No compartir cuentas; cada usuario debe recibir acceso individual autorizado por Interplas.

UTA mantiene el enlace del cliente ya registrado en el expediente GO-LIVE. La URL productiva no existe/está aprobada al corte de este borrador; no comunicar enlaces propuestos como definitivos.

## Contraseñas — evidencia de código, entrega pendiente

- La interfaz incluye restablecimiento por identificador, código de 6 dígitos y nueva contraseña con mínimo de 8 caracteres.
- Las cuentas marcadas para cambio obligatorio solicitan contraseña temporal/actual y contraseña nueva de al menos 8 caracteres.
- No se verificó el canal real de correo/SMS ni la experiencia del operador. No usar datos ni códigos de prueba. La entrega de credenciales temporales debe ocurrir por canal privado acordado con Interplas.

## QR — evidencia de componentes, flujo operativo pendiente

Existe un componente de captura que ofrece cámara, lectura desde imagen y entrada manual/pistola. El usuario debe permitir cámara en el navegador cuando corresponda. La disponibilidad depende de HTTPS, permisos y autorización de la ruta; no se verificó un dispositivo físico. El QR identifica la entidad y el backend determina la acción permitida; no ejecutar pasos de operación real con este borrador.

## Áreas y procesos

La documentación final utilizará dos procesos distintos: **Laminado** y **Liner (Globo)**. Liner y Globo son el mismo proceso; nunca se presentarán como dos áreas separadas.

## Pendiente de evidencia funcional

No publicar instrucciones de Almacén/recepción/inventarios/ODC, Mezcla, Extrusión, Telares, Scrap/Merma, Custodia, Transferencias ni reportes hasta que Codex 01 entregue el candidato consolidado y sus recorridos aceptados por rol. Se añadirán capturas y pasos reales después de esa verificación.
