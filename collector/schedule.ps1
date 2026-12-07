# Registers a Windows scheduled task that runs the collector every 15 minutes
# while you are logged in. Run from the folder that holds collector.py:
#   powershell -ExecutionPolicy Bypass -File .\schedule.ps1            # create / update
#   powershell -ExecutionPolicy Bypass -File .\schedule.ps1 -Remove    # delete the task
param([switch]$Remove, [int]$Minutes = 15)

$TaskName = "TLV flight collector"

if ($Remove) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Removed task '$TaskName'."
    return
}

$Dir = $PSScriptRoot
$Script = Join-Path $Dir "collector.py"
if (-not (Test-Path $Script)) { throw "collector.py not found next to schedule.ps1" }
if ($Dir -like "*scratch-workspaces*") {
    throw "This folder is temporary and is deleted with the Claude session. Move the collector to a permanent folder first."
}

# pythonw runs without opening a console window every 15 minutes
# Ask Python for its real path: the WindowsApps alias is unreliable under Task Scheduler
$Python = (& python -c "import sys; print(sys.executable)").Trim()
if (-not $Python -or -not (Test-Path $Python)) { throw "python not found on PATH" }
$PythonW = Join-Path (Split-Path $Python) "pythonw.exe"
if (-not (Test-Path $PythonW)) { $PythonW = $Python }

$Action = New-ScheduledTaskAction -Execute $PythonW -Argument "-I `"$Script`" collect" -WorkingDirectory $Dir
$Trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries `
    -AllowStartIfOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings `
    -Description "Polls the IAA flight dataset on data.gov.il into flights.sqlite" -Force | Out-Null
Write-Output "Task '$TaskName' runs every $Minutes minutes using $PythonW"
Write-Output "Data and log: $(Join-Path $env:LOCALAPPDATA 'tlv-flight-board')"
