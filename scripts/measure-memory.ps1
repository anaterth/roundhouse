# Compares memory use: your normal VS Code windows vs. the Roundhouse app.
#
# For each side it totals every process in the tree (the app/editor itself plus
# everything it started) and reports Claude sessions separately, because a
# Claude costs the same wherever it runs; the fair comparison is the editor part.
#
# "Private" = memory only that process uses (the honest per-process cost).
# Run:  powershell -File scripts\measure-memory.ps1
$all = Get-CimInstance Win32_Process
$mem = @{}; Get-Process | ForEach-Object { $mem[[int]$_.Id] = $_.PrivateMemorySize64 }
$kids = $all | Group-Object ParentProcessId -AsHashTable -AsString

# Every process id in the tree under $id (including $id).
function Get-Tree([int]$id) {
  $id
  foreach ($k in $kids["$id"]) { if ($k.ProcessId -ne $id) { Get-Tree $k.ProcessId } }
}
function Sum-MB($ids) { [math]::Round((($ids | ForEach-Object { $mem[[int]$_] } | Measure-Object -Sum).Sum) / 1MB) }

# The app's processes: the Electron window (started from this repo's app folder)
# and the VS Code server (its files live in the vscode-project-shell runtime folder).
# Both locations are worked out, not written in: the app folder sits next to
# this script's folder, and the runtime folder is under %LOCALAPPDATA%.
$appDir = [regex]::Escape((Resolve-Path (Join-Path $PSScriptRoot '..\app')).Path)
$runtimeDir = [regex]::Escape((Join-Path $env:LOCALAPPDATA 'vscode-project-shell') + '\')
$appRoots = $all | Where-Object { $_.CommandLine -match "$appDir|$runtimeDir" -or ($_.CommandLine -replace '/','\') -match "$appDir|$runtimeDir" }
$appIds = $appRoots | ForEach-Object { Get-Tree $_.ProcessId } | Sort-Object -Unique

# Your VS Code: every Code.exe tree that is not part of the app.
$codeRoots = $all | Where-Object { $_.Name -eq 'Code.exe' -and $appIds -notcontains $_.ProcessId }
$codeIds = $codeRoots | ForEach-Object { Get-Tree $_.ProcessId } | Sort-Object -Unique | Where-Object { $appIds -notcontains $_ }

function Report($label, $ids) {
  $procs = $all | Where-Object { $ids -contains $_.ProcessId }
  # A Claude session = claude.exe plus whatever it started.
  $claudeIds = $procs | Where-Object Name -eq 'claude.exe' | ForEach-Object { Get-Tree $_.ProcessId } | Sort-Object -Unique
  $rest = $ids | Where-Object { $claudeIds -notcontains $_ }
  [pscustomobject]@{
    What            = $label
    Processes       = @($ids).Count
    'Editor MB'     = Sum-MB $rest
    'Claude count'  = @($procs | Where-Object Name -eq 'claude.exe').Count
    'Claude MB'     = Sum-MB $claudeIds
    'Total MB'      = Sum-MB $ids
  }
}

@(
  Report 'Your VS Code windows' $codeIds
  Report 'Roundhouse app' $appIds
) | Format-Table -AutoSize
# Number of real VS Code windows = renderer processes that host a window.
"VS Code window count (renderer processes): " + @($all | Where-Object { $codeIds -contains $_.ProcessId -and $_.CommandLine -match '--type=renderer' }).Count
