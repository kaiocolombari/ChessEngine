param([switch]$NoBrowser)

$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

$address = "http://127.0.0.1:8787"
$healthUrl = "$address/api/health"

Write-Host ""
Write-Host "  ROOKLAB - local chess studio" -ForegroundColor Green

# Reuse an existing RookLab instance instead of trying to bind the same port twice.
try {
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
    if ($health.status -eq "ok") {
        Write-Host "  RookLab ja esta em execucao ($($health.engine))." -ForegroundColor Yellow
        Write-Host "  Endereco: $address"
        if (-not $NoBrowser) {
            Start-Process $address
        }
        return
    }
} catch {
    # No healthy RookLab instance responded; check whether another process owns the port.
}

$listener = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener) {
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
    $ownerName = if ($owner) { $owner.Name } else { "processo desconhecido" }
    throw "A porta 8787 ja esta ocupada por $ownerName (PID $($listener.OwningProcess)), mas nao respondeu como RookLab. Feche esse processo ou altere a porta em src/main.rs."
}

Write-Host "  Iniciando servidor Rust em $address"
Write-Host "  Pressione Ctrl+C para encerrar."
Write-Host ""

cargo run --release
if ($LASTEXITCODE -ne 0) {
    throw "RookLab nao conseguiu iniciar. Confira a mensagem de erro acima."
}
