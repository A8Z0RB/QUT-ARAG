$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

Get-Process | Where-Object { $_.ProcessName -like '*QUT-ARAG*' -or $_.ProcessName -like '*Cocollab*' } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 600
Remove-Item -Recurse -Force .\release\win-unpacked -ErrorAction SilentlyContinue

pnpm run build:win
$acl = icacls .\release\win-unpacked\QUT-ARAG.exe 2>$null | Out-String
if ($acl -match "Low Mandatory Level") {
  Write-Warning "Detected Low Mandatory Level on release\win-unpacked. Run once in an Administrator PowerShell:"
  Write-Warning '  icacls "f:\api\qut-arag\release" /setintegritylevel "(OI)(CI)M" /T'
}
Write-Host "Built: $(Resolve-Path .\release\win-unpacked\QUT-ARAG.exe)" -ForegroundColor Green
