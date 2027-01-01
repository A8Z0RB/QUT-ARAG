$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

Write-Host "==> 1/3 Checking syntax..." -ForegroundColor Cyan
node --check server/index.mjs
node --check server/auth-service.mjs
node --check server/space-service.mjs
node --check server/s3-signer.mjs
node --check server/rag-engine.mjs
node --check server/mcp-extension.mjs
node --check desktop/main/main.cjs
node --check desktop/renderer/dock.js

Write-Host "==> 2/3 Running Standalone Server, RBAC, RAG & MCP tests..." -ForegroundColor Cyan
node --test server/server.test.mjs server/rag-engine.test.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "==> 3/3 Running Desktop contract & MCP installer tests..." -ForegroundColor Cyan
node --test desktop/tests/desktop.test.cjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "ALL QUT-ARAG TESTS PASSED" -ForegroundColor Green
