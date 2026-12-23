@echo off
rem Publica a API (Cloudflare Worker) e cria as tabelas novas no banco D1.
rem 1) Cria as tabelas que faltarem (o schema usa IF NOT EXISTS: nao apaga nada que ja existe)
rem 2) Publica o codigo da API (api\src\index.js e api\src\gestao.js)
rem Rode ANTES do publicar-site.cmd.
cd /d "%~dp0api"
call npx.cmd --yes wrangler d1 execute restaurante-pinheiro --remote --file=schema.sql
if errorlevel 1 (
  echo.
  echo Nao foi possivel criar as tabelas. Nada foi publicado.
  pause
  exit /b 1
)
call npx.cmd --yes wrangler deploy
pause
