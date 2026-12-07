# Creates a "Roundhouse" shortcut on your desktop that starts the app.
#
# The shortcut runs the app's own copy of Electron directly, so no terminal
# window appears. Every path is worked out from where this script sits, so it
# works wherever the project folder lives. Run it again if you move the folder.
#
# Run:  powershell -ExecutionPolicy Bypass -File scripts\create-shortcut.ps1
$appDir   = (Resolve-Path (Join-Path $PSScriptRoot '..\app')).Path
$electron = Join-Path $appDir 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron)) {
  Write-Error "Electron is not installed yet. Run 'npm install' in $appDir first."
  exit 1
}

# GetFolderPath finds the real Desktop even when it has been moved (e.g. into OneDrive).
$desktop = [Environment]::GetFolderPath('Desktop')
$link    = Join-Path $desktop 'Roundhouse.lnk'

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
$shortcut.TargetPath       = $electron
$shortcut.Arguments        = "`"$appDir`""   # Electron is told which app folder to run
$shortcut.WorkingDirectory = $appDir
$shortcut.Description      = 'Roundhouse: one window, a VS Code view and a Claude per project'
$shortcut.IconLocation     = (Join-Path $appDir 'icon.ico') + ',0'   # the app's icon (drawn by scripts/make-icon.js); ",0" = first picture in the file
$shortcut.Save()

Write-Output "Shortcut created: $link"
