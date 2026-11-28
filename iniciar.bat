@echo off
cd /d "%~dp0"
if "%1"=="web" (
  echo Abri http://127.0.0.1:8765 en tu navegador
  venv\Scripts\python backend\server.py
) else (
  call npm start
)
