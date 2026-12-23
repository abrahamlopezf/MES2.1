# Manifest de recuperación MVC-01

**Respaldo externo:** `C:\Users\maicr\AppData\Local\Temp\traceflow-mvc01-recovery-20261203-1`  
**Repositorio:** `C:\Users\maicr\OneDrive\Desktop\Demo`  
**Rama/HEAD inicial:** `main` / `58bc65eb4c6a9c446472b25befc28607ae19a0cd`  
**Índice inicial/final:** vacío. Sin commit.

## Archivos respaldados antes de aplicar

| Archivo | SHA-256 antes |
|---|---|
| `backend/src/modules/warehouse/warehouse.controller.js` | `31B90EB3E6FBF49740602824549A1E2A84CA62074DE3C73D8EF490571EA9025D` |
| `backend/src/modules/warehouse/warehouse.service.js` | `90180A94ABCA45C8DDEE5285BF999D3542185CE2341B72813C33B1461E01D69D` |

Copias: mismas rutas relativas dentro del directorio externo. Antes de MVC-01 no existían `backend/src/modules/warehouse/warehouse.controller.consumption-number.test.js` ni `docs/architecture/mvc-unit-01/`.

## SHA-256 final

| Archivo | SHA-256 después |
|---|---|
| `backend/src/modules/warehouse/warehouse.controller.js` | `5D15C1ECDE7118FF9AE793EAFA6BE80F7CFE1DB911A843C5723D44FF585B5E2A` |
| `backend/src/modules/warehouse/warehouse.service.js` | `7B5D87665236369E7B7AB592B01B5D5B50B9710BE7991BB724614EADCF6B4F48` |
| `backend/src/modules/warehouse/warehouse.controller.consumption-number.test.js` | `B9C1C00B9932D2F0422294D116D2C175647092BA64B8264BF66D689E0AD5795F` |

## Estado y evidencias del respaldo

El directorio externo conserva `git-status-before.txt`, `git-index-before.patch` (vacío), `target-diff-before.patch` (vacío), y `target-hashes-before.json`. El estado inicial completo mostró los 27 cambios rastreados y 8 rutas no rastreadas de trabajo concurrente; se mantuvieron en el árbol. No se copiaron `.env` ni credenciales.

## Restauración individual, solo si MVC-01 debe revertirse

Restaurar únicamente los dos archivos respaldados, después de confirmar que nadie los modificó desde la integración y que el hash final aún coincide. Copiar cada respaldo a su ruta correspondiente de forma individual. Eliminar únicamente la prueba nueva si conserva el hash SHA-256 indicado y eliminar únicamente la carpeta `docs/architecture/mvc-unit-01/` si sus contenidos siguen siendo los generados por esta unidad. No usar reset, checkout, restore global, stash ni clean; no tocar el índice ni ningún archivo concurrente. Si hay diferencia, detenerse y resolver manualmente.

