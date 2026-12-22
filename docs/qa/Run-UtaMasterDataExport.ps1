$ErrorActionPreference = 'Stop'

function Set-PrivateDirectoryAcl([string]$Path) {
  New-Item -ItemType Directory -Path $Path -Force | Out-Null
  $acl = [System.Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $systemSid = [System.Security.Principal.NTAccount]::new('NT AUTHORITY', 'SYSTEM').Translate([System.Security.Principal.SecurityIdentifier])
  $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $propagation = [System.Security.AccessControl.PropagationFlags]::None
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  foreach ($sid in @($currentSid, $systemSid)) {
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $propagation, $allow)
    [void]$acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $Path -AclObject $acl
}

$expected = [ordered]@{
  projectId = 'dark-lake-98119270'
  host = 'ep-icy-shadow-avk05pd7.c-11.us-east-1.aws.neon.tech'
  port = 5432
  database = 'neondb'
  username = 'traceflow_uat_reader'
}

$projectId = (Read-Host 'Confirma Project ID Neon UAT (dark-lake-98119270)').Trim()
$hostName = (Read-Host 'Hostname directo Neon UAT (sin pooler)').Trim().ToLowerInvariant()
$portText = (Read-Host 'Puerto PostgreSQL UAT (5432)').Trim()
$database = (Read-Host 'Base de datos UAT (neondb)').Trim()
$username = (Read-Host 'Usuario temporal de solo lectura (traceflow_uat_reader)').Trim()
if ($projectId -cne $expected.projectId -or $hostName -cne $expected.host -or $hostName.Contains('-pooler.') -or
    $portText -cne [string]$expected.port -or $database -cne $expected.database -or $username -cne $expected.username) {
  throw 'Destino rechazado: los parámetros no coinciden con el endpoint UAT directo autorizado.'
}

$securePassword = Read-Host 'Contraseña temporal (solo contraseña; entrada segura)' -AsSecureString
if ($securePassword.Length -lt 32) { $securePassword.Dispose(); throw 'La contraseña temporal no cumple la longitud mínima esperada.' }

$passwordBstr = [IntPtr]::Zero
$passwordPlain = $null
$envNames = @(
  'APP_ENV','NODE_ENV','DATABASE_URL','REMOTE_DATABASE_URL','NEON_DATABASE_URL','POSTGRES_URL',
  'MIGRATOR_DATABASE_URL','DATABASE_EXPECTED_APP_ENV','DATABASE_EXPECTED_HOST','DATABASE_EXPECTED_NAME',
  'DB_HOST','DB_PORT','DB_NAME','DB_USER','DB_PASSWORD','PGHOST','PGPORT','PGDATABASE','PGUSER',
  'PGPASSWORD','PGSSLMODE','TRACEFLOW_UAT_EXPORT_HOST','TRACEFLOW_UAT_EXPORT_PORT',
  'TRACEFLOW_UAT_EXPORT_DATABASE','TRACEFLOW_UAT_EXPORT_USERNAME','TRACEFLOW_UAT_EXPORT_PASSWORD'
)
$saved = @{}
foreach ($name in $envNames) { $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }

try {
  $passwordBstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
  $passwordPlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordBstr)
  if ([string]::IsNullOrWhiteSpace($passwordPlain)) { throw 'La contraseña temporal no puede estar vacía.' }

  foreach ($name in $envNames) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
  $env:APP_ENV = 'uat'
  $env:NODE_ENV = 'production'
  $env:PGSSLMODE = 'verify-full'
  $env:TRACEFLOW_UAT_EXPORT_HOST = $hostName
  $env:TRACEFLOW_UAT_EXPORT_PORT = [string]$expected.port
  $env:TRACEFLOW_UAT_EXPORT_DATABASE = $database
  $env:TRACEFLOW_UAT_EXPORT_USERNAME = $username
  $env:TRACEFLOW_UAT_EXPORT_PASSWORD = $passwordPlain

  $privateRoot = Join-Path $env:LOCALAPPDATA 'TraceFlow\catalog-resolution-20261210'
  $runDir = Join-Path $privateRoot ('uat-export-{0}-{1}' -f (Get-Date -Format 'yyyyMMdd-HHmmss'), [guid]::NewGuid().ToString('N'))
  Set-PrivateDirectoryAcl $runDir
  $outputPath = Join-Path $runDir 'master-data-export-uat.json'
  $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
  if ($outputPath.StartsWith($repoRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'La salida no puede ubicarse dentro del repositorio.'
  }

  $backendDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..\backend')).Path
  Push-Location $backendDir
  try {
    & node 'src/scripts/exportMasterDataReadOnly.js' '--output' $outputPath
    if ($LASTEXITCODE -ne 0) { throw "Exportación UAT detenida; código $LASTEXITCODE. No reutilizar salida incompleta." }
  } finally { Pop-Location }

  $export = Get-Content -LiteralPath $outputPath -Raw | ConvertFrom-Json
  if ($export.sourceProfile -cne 'uat' -or $export.identity.database -cne $database -or
      $export.identity.username -cne $username -or $export.identity.host -cne $hostName -or
      [int]$export.identity.port -ne $expected.port -or $export.identity.transactionReadOnly -ne $true -or
      $export.identity.tlsMode -cne 'verify-full' -or $export.identity.tlsVerified -ne $true) {
    throw "Identidad efectiva UAT o modo de solo lectura no coincide. Reporte privado: $outputPath"
  }
  if ($export.exportComplete -ne $true -or $export.snapshot.schema.relationshipValidation.allResolved -ne $true) {
    $missingTables = @($export.snapshot.schema.missingRequiredTables) -join ', '
    $missingColumns = @($export.snapshot.schema.missingRequiredColumns | ForEach-Object { "$($_.table).$($_.column)" }) -join ', '
    $orphans = @($export.snapshot.schema.relationshipValidation.unresolved) -join ', '
    throw "Exportación parcial. Tablas maestras faltantes: [$missingTables]. Columnas canónicas faltantes: [$missingColumns]. Relaciones sin resolver: [$orphans]. Reporte privado: $outputPath"
  }
  if ($export.snapshot.operationalCounts.zeroOperationsVerified -eq $true) {
    Write-Output 'Nota: el origen UAT no se trata como una base limpia; solo se exportaron catálogos y conteos operativos.'
  }
  Write-Output "Exportación UAT verificada en ubicación privada: $outputPath"
} finally {
  foreach ($name in $envNames) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
  if ($passwordBstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordBstr) }
  if ($securePassword) { $securePassword.Dispose() }
  $passwordPlain = $null; $export = $null; $passwordBstr = [IntPtr]::Zero
}
