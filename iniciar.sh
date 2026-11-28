#!/usr/bin/env bash
# Abre la app de escritorio.  Con "./iniciar.sh web" abre solo el servidor y lo ves en el navegador.
cd "$(dirname "$0")"
if [ "$1" = "web" ]; then
  echo "Abrí http://127.0.0.1:8765 en tu navegador (Ctrl+C para salir)"
  exec ./venv/bin/python backend/server.py
fi
exec npm start
