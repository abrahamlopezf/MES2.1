param([switch]$Commit)
$ErrorActionPreference = 'Stop'

$required = @(
  'APP_ENV', 'DB_TEST_PROFILE', 'DB_TEST_NAME', 'DB_TEST_HOST', 'DB_TEST_PORT',
  'DB_TEST_USER', 'DB_TEST_INSTANCE_ID', 'TRACEFLOW_DISPOSABLE_MIGRATOR_USER',
  'TRACEFLOW_DISPOSABLE_MIGRATOR_PASSWORD'
)
foreach ($name in $required) {
  if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($name, 'Process'))) {
    throw "Missing required protected environment variable: $name"
  }
}

$runner = Join-Path $PSScriptRoot 'apply-admin.js'
$nodeArgs = @($runner, 'acl')
if ($Commit) { $nodeArgs += '--commit' }
& node @nodeArgs
if ($LASTEXITCODE -ne 0) { throw 'QA industrial runtime ACL refused; transaction rolled back.' }
