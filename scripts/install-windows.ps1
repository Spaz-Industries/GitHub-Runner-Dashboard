# Run once in an elevated Windows PowerShell on the runner VM.
param([string]$NodePath = (Get-Command node.exe -ErrorAction SilentlyContinue).Source)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this script from an elevated Windows PowerShell.'
}
if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath -PathType Leaf)) {
    throw 'Install Node.js machine-wide, then provide the absolute path to node.exe.'
}
$NodePath = (Resolve-Path -LiteralPath $NodePath).Path
& $NodePath -e 'if (Number(process.versions.node.split(".")[0]) < 20) process.exit(1)'
if ($LASTEXITCODE -ne 0) { throw 'Node.js 20 or later is required.' }
$root = Join-Path $env:ProgramData 'GitHubRunnerDashboard'
$taskName = 'GitHub Runner Dashboard'
$runnerServices = @(Get-CimInstance Win32_Service -Filter "Name LIKE 'actions.runner.%'")
if (-not ($runnerServices | Where-Object { $_.StartName -match 'Network\s*Service' })) {
    throw 'This bootstrap expects a runner service using NT AUTHORITY\NETWORK SERVICE. Configure a matching non-admin task identity and ACL before installing on a different runner account.'
}
New-Item -ItemType Directory -Path $root, (Join-Path $root 'releases') -Force | Out-Null
# Grant only Administrators, SYSTEM, and the existing NETWORK SERVICE runner account.
& icacls.exe $root /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-20:(OI)(CI)M'
if ($LASTEXITCODE -ne 0) { throw 'Could not set dashboard directory ACL.' }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'supervisor.mjs'), (Join-Path $PSScriptRoot 'deployment.mjs') -Destination $root -Force
$action = New-ScheduledTaskAction -Execute $NodePath -Argument ('"{0}" "{1}"' -f (Join-Path $root 'supervisor.mjs'), $root) -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtStartup
$taskPrincipal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\NETWORK SERVICE' -LogonType ServiceAccount -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Host 'Supervisor task installed. Push the first release tag after both VMs are bootstrapped.'
