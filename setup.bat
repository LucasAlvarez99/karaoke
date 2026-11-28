@echo off
rem Instala todo (Windows). Correr una sola vez.
cd /d "%~dp0"
where ffmpeg >nul 2>nul || (echo Falta ffmpeg. Instalalo con: winget install ffmpeg & pause & exit /b 1)
where python >nul 2>nul || (echo Falta Python 3.9+ & pause & exit /b 1)
where npm >nul 2>nul || (echo Falta Node.js: https://nodejs.org & pause & exit /b 1)
python -m venv venv
venv\Scripts\python -m pip install -U pip
venv\Scripts\pip install -r backend\requirements.txt
call npm install
echo.
echo Listo. Abri la app con iniciar.bat  (o: npm start)
pause
