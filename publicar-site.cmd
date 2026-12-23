@echo off
rem Publica o site no Cloudflare Pages: https://restaurante-pinheiro.pages.dev
rem Vao para o ar: index.html, gestao.html (pagina da gestao), o app do entregador e as pastas img e audio. O resto fica de fora.
rem IMPORTANTE: publique a API antes (publicar-api.cmd), senao a gestao nao funciona.
set PASTA=%TEMP%\restaurante-pinheiro-site
if exist "%PASTA%" rmdir /s /q "%PASTA%"
mkdir "%PASTA%\img"
copy /y "%~dp0index.html" "%PASTA%\" >nul
copy /y "%~dp0gestao.html" "%PASTA%\" >nul
copy /y "%~dp0img\*" "%PASTA%\img\" >nul
rem Voz gravada do video explicativo (audio\tour-1.mp3 ... tour-14.mp3)
if exist "%~dp0audio" xcopy /y /i /q "%~dp0audio" "%PASTA%\audio" >nul
xcopy /y /i /q "%~dp0entregador" "%PASTA%\entregador" >nul
npx.cmd --yes wrangler pages deploy "%PASTA%" --project-name restaurante-pinheiro --branch master --commit-dirty=true
