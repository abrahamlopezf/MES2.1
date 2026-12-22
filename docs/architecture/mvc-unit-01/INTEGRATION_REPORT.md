# Informe de integración MVC-01

## Dictamen

**MVC-01 INTEGRADA CON RESTRICCIONES.** La extracción está en el árbol principal y las pruebas de esta unidad pasan. Persisten tres fallos preexistentes de Telares en `test:unit`, por lo cual no se declara validación global sin restricciones.

## Estado y recuperación

- Inicial: `main`, HEAD `58bc65eb4c6a9c446472b25befc28607ae19a0cd`; índice vacío; 27 cambios rastreados y 8 rutas no rastreadas ajenos a esta unidad.
- Aplicación: `git apply --check` PASS y `git apply` sin conflicto. Se revalidaron hashes inmediatamente antes de aplicar.
- Final: índice vacío, mismo HEAD, ningún commit. Se sumaron dos archivos rastreados modificados (controller/service) y una prueba nueva no rastreada. La nueva carpeta `docs/architecture/mvc-unit-01/` contiene evidencia de esta intervención.
- Se mantuvieron archivos no rastreados y cambios concurrentes existentes. No se tocaron rutas de Almacén ni Extrusión.
- Respaldo puntual: `C:\Users\maicr\AppData\Local\Temp\traceflow-mvc01-recovery-20261203-1`.

## Parche revisado

Parche SHA-256 `9FE8E86108AA022C8020FA0CC7BF7CA4D88732A32564218D1C2C26157A607E63`, 3 archivos, 131 inserciones y 15 eliminaciones según el diff original. Archivos: controller, service y prueba de caracterización. No incluye reglas funcionales, dependencias ni cambios de datos.

## Contratos y pruebas

La caracterización pre y post pasó 3/3 con ORM simulado. Query LIKE, prefijo mensual, count + 1, relleno, JSON HTTP 200 y `next(error)` equivalentes. Suite Almacén pasó 6/6 posterior; guardas 10/10. `test:unit`: baseline 132/136 con cuatro fallos; post 136/139 con tres fallos de Telares. El caso QR que falló una vez en baseline pasó post. `dev:check`, security, db verify e integridad de datos pasaron; no se detectó regresión nueva de MVC-01.

## Integridad de datos y red

La huella local Master Data antes y después fue `aa80cc00d5f9faec21d0ddf476c3def4fe24926083cc71c4f4f87ecace9fcf83` en 2,972 registros/30 tablas. `dev:check` se restringió a loopback. No se accedió a Neon, UAT remoto o producción. No hubo DML operativo, seeders ni migraciones.

## Restricciones

1. Tres expectativas de Telares permanecen fallando en la suite completa y están fuera del parche.
2. `git diff --check` señala trailing whitespace en dos líneas concurrentes de `accessRules.js`; se dejó intacto.
3. La causa histórica exacta del error de `git status` en la copia defectuosa anterior no se pudo reproducir ni demostrar.
4. `QA-WH-CONSUMPTION-SEQUENCE-001` sigue pendiente: count+1 admite carreras/reuso.

MVC-02 no se implementó. Ver [MVC-02_PROPOSAL.md](MVC-02_PROPOSAL.md).
