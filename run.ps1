$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

Write-Host ""
Write-Host "  ROOKLAB - local chess studio" -ForegroundColor Green
Write-Host "  Starting Rust server at http://127.0.0.1:8787"
Write-Host "  Press Ctrl+C to stop."
Write-Host ""

cargo run --release
if ($LASTEXITCODE -ne 0) {
    throw "RookLab failed to start. Check the Rust build output above."
}
