#!/usr/bin/env bash
# Instala todo (Mac / Linux). Correr una sola vez.
set -e
cd "$(dirname "$0")"
command -v ffmpeg >/dev/null || { echo "Falta ffmpeg. Mac: brew install ffmpeg · Ubuntu: sudo apt install ffmpeg"; exit 1; }
command -v python3 >/dev/null || { echo "Falta Python 3.9+"; exit 1; }
command -v npm >/dev/null || { echo "Falta Node.js (https://nodejs.org)"; exit 1; }
python3 -m venv venv
./venv/bin/pip install -U pip
./venv/bin/pip install -r backend/requirements.txt
npm install
echo
echo "Listo. Abrí la app con ./iniciar.sh   (o  npm start)"
