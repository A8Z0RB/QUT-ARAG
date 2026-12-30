$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

Write-Host "==> 1/3 Checking syntax..." -ForegroundColor Cyan
node --check server/rag-engine.mjs
node --check server/mcp-extension.mjs
node --check server/collab-service.mjs
node --check desktop/main/main.cjs
node --check desktop/renderer/dock.js

Write-Host "==> 2/3 Running Server RAG & MCP tests..." -ForegroundColor Cyan
node --test server/rag-engine.test.mjs

Write-Host "==> 3/3 Running Desktop contract & MCP installer tests..." -ForegroundColor Cyan
node --test desktop/tests/desktop.test.cjs

Write-Host "ALL QUT-ARAG TESTS PASSED" -ForegroundColor Green
