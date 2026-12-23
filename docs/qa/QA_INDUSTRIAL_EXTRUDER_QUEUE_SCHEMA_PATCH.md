# QA industrial: parche de esquema de `extruder_queues`

**Estado:** la migración propuesta no se aplicó; lectura posterior confirma que el contrato ya está presente.

La migración nueva `20261214090000-reconcile-extruder-queue-runtime-columns.js` declara una reparación idempotente y transaccional para cuatro columnas del contrato vigente:

| Columna | Definición | Tratamiento de filas existentes |
| --- | --- | --- |
| `consumption_order_id` | `INTEGER NULL`, FK a `consumption_orders(id)`, `ON UPDATE CASCADE`, `ON DELETE SET NULL` | Permanece `NULL`; no se reconstruye desde QRs. |
| `priority` | `INTEGER NOT NULL DEFAULT 1` | Lectura RO: las dos filas existentes tienen `1`. |
| `is_silo_kit` | `BOOLEAN NOT NULL DEFAULT false` | Lectura RO: las dos filas existentes tienen `false`. |
| `output_pti_product_id` | `INTEGER NULL` | Lectura RO: ambas filas tienen `NULL`; no se infiere una variante PTI. |

La migración preparada valida el destino exacto de QA industrial, el marcador e instance ID protegidos, la identidad runtime/migrador y que permanezcan habilitadas las 60 guardas. Solo altera `public.extruder_queues`. Si ya existe una columna con tipo, nullabilidad o default diferente, falla sin intentar transformarla. Su `down` se niega a borrar columnas que pudieran contener datos operativos; la corrección debe ser forward-only.

**Lectura RO posterior:** las cuatro columnas ya existen con tipos, nullability, defaults y FK aprobados. Las dos filas están `EN_ESPERA`; `priority=1`, `is_silo_kit=false`, `consumption_order_id=NULL` y `output_pti_product_id=NULL`. Fingerprint observado: `8f6977…f2bd`; 60 guardas activas. El DDL transaccional de reparación revirtió sin cambios al detectar el contrato ya presente.

La configuración CLI del repo declara `migrationStorageTableName: 'sequelize_meta'` y `seederStorageTableName: 'sequelize_data'` en `backend/src/config/sequelize-cli.config.js`. La lectura RO confirmó `public.sequelize_meta` con 178 filas y ausencia de `public."SequelizeMeta"`. Solo se verificaron la relación configurada y su conteo; no se leyeron ni reconstruyeron entradas del historial.
