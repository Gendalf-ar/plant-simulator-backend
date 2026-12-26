# Копирует сохранения игроков с домашнего сервера на этот компьютер. Для Windows
# Один раз:            powershell -ExecutionPolicy Bypass -File copy-backups.ps1 -Server garden@192.168.1.50
# Каждый день само:    та же команда с -Install, отменить - с -Uninstall
param(
    [Parameter(Mandatory = $true)][string]$Server,
    [string]$Key = "$env:USERPROFILE\.ssh\nuc",
    [string]$From = "plant/plant-simulator-backend/backups",
    [string]$To,
    [int]$KeepDays = 14,
    [switch]$Install,
    [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$task = 'PlantGameBackups'
# Внутри param() папка скрипта в PowerShell 5.1 ещё неизвестна
if (-not $To) { $To = $PSScriptRoot }

if ($Uninstall) {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
    Write-Host 'Ежедневное копирование отключено'
    exit 0
}

$target = Join-Path $To 'copies'
New-Item -ItemType Directory -Force $target | Out-Null
$ssh = @('-i', $Key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15')
$newest = & ssh.exe @ssh $Server "ls -1 $From | grep -E '^game-[0-9_-]+\.db$' | tail -n 1"
if ($LASTEXITCODE -ne 0 -or -not $newest) { throw 'Сервер не отвечает или копий на нём нет' }

$file = Join-Path $target $newest
if (-not (Test-Path $file)) {
    # Сначала во временный файл: оборванная копия не должна выглядеть целой
    & scp.exe -q @ssh "${Server}:$From/$newest" "$file.part"
    if ($LASTEXITCODE -ne 0) { throw 'Копия не скачалась' }
    Move-Item -Force "$file.part" $file
}

$there = (& ssh.exe @ssh $Server "sha256sum $From/$newest").Split(' ')[0]
if ($there -ne (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()) {
    Remove-Item $file
    throw 'Копия повреждена, запустите ещё раз'
}

# Старые копии удаляются: в них могут быть данные игроков, которые попросили их стереть
$old = (Get-Date).AddDays(-$KeepDays).ToString('yyyy-MM-dd')
Get-ChildItem $target -Filter 'game-*.db' | Where-Object { $_.Name -ne $newest -and $_.Name.Substring(5, 10) -lt $old } | Remove-Item
Write-Host "Копия на месте: $file"

if ($Install) {
    $arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Server $Server -Key `"$Key`" -From `"$From`" -To `"$To`" -KeepDays $KeepDays"
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments
    # Если компьютер был выключен, копия сделается после включения
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
    Register-ScheduledTask -TaskName $task -Action $action -Trigger (New-ScheduledTaskTrigger -Daily -At '13:00') -Settings $settings -Force | Out-Null
    Write-Host 'Готово: копия будет делаться каждый день в 13:00'
}
