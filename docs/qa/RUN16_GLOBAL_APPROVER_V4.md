# Aprobador global sintético de RUN-16

El rol canónico `ADMIN_GENERAL` tiene autoridad global implícita. `accessRules.js` lo reconoce en `isAdmin` e `isSuperadmin` y `auth.service.js` lo acepta para `authorizeExtrusionMix`. No se crean vínculos `role_permissions`. La ausencia de vínculos adicionales no limita la autoridad global que el código atribuye al rol. La cuenta es exclusiva de QA, con contraseña aleatoria en el almacén protegido local.

El aprovisionador requiere el sello v3 existente y `--commit` explícito. Inserta únicamente un rol y una cuenta nuevos en la base industrial exacta. Rechaza colisiones, conserva todas las filas históricas, exige 60 guardas activas y sella la transición de hashes v2/v3 con el único incremento de `roles`. La cuenta y su contraseña se verifican después del commit. Un resultado ambiguo requiere inspeccionar los artefactos pendientes antes de reintentar.

Comando de ejecución autorizado, con turno de escritura exclusivo

```powershell
node backend/src/scripts/qa-industrial-admin/prepare-run16-global-approver.v4.cjs --commit
```

El preflight de lectores v4 se configura mediante `e2e/industrial/industrial-global-setup.v4.cjs`. Los lectores v3 siguen rechazando el nuevo hash hasta que se integren explícitamente con el sello v4. La credencial se carga mediante `loadGlobalApproverCredentials` y nunca se imprime. No ejecutar el aprovisionador si existe una identidad global previa o un sello pendiente.
