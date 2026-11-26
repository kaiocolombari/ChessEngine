$ErrorActionPreference = "Stop"
$expectedPath = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "target\release\rust-aggressive-engine.exe"))
# This project uses a shared Cargo target directory; resolve the actual executable from the listener.
$listener = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $listener) {
    Write-Host "Nenhum processo esta escutando em 127.0.0.1:8787."
    exit 0
}
$processInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
$actualPath = if ($processInfo.ExecutablePath) { [System.IO.Path]::GetFullPath($processInfo.ExecutablePath) } else { "" }
if ($processInfo.Name -ne "rust-aggressive-engine.exe" -or -not $actualPath.EndsWith("\rust-aggressive-engine.exe", [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "A porta 8787 pertence a outro programa ($($processInfo.Name), PID $($listener.OwningProcess)); nao vou encerra-lo."
}
Stop-Process -Id $listener.OwningProcess
Write-Host "RookLab encerrado (PID $($listener.OwningProcess))." -ForegroundColor Green
