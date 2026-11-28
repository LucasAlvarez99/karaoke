# 🎤 Karaoke

Pegás un link de YouTube → se descarga, se separa la voz de los instrumentos, se analiza la canción, aparece la letra y se va pintando mientras cantás. Todo corre en tu compu.

## Instalar (una sola vez)

Necesitás **Python 3.9+**, **Node.js** y **ffmpeg**.

| | ffmpeg |
|---|---|
| Windows | `winget install ffmpeg` |
| Mac | `brew install ffmpeg` |
| Linux | `sudo apt install ffmpeg` |

Después ejecutá `setup.bat` (Windows) o `./setup.sh` (Mac/Linux). Baja PyTorch y Demucs, así que tarda unos minutos y ocupa unos GB.

## Usar

`iniciar.bat` / `./iniciar.sh` (o `npm start`) abre la ventana.
Si Electron te da problemas: `iniciar.bat web` / `./iniciar.sh web` y abrís `http://127.0.0.1:8765` en Chrome.

1. Pegá uno o varios links arriba y Enter (también podés **subir o arrastrar un archivo de audio**).
2. Esperá la barra de progreso: descarga → separación → análisis → letra. La primera vez Demucs baja su modelo (~80 MB). En una compu sin placa de video, una canción tarda ~2-5 min; con GPU NVIDIA, menos de 1.
3. Tocá ▶ en la biblioteca. Los temas con **＋** van a la cola y suenan solos uno tras otro.

## Qué hace

- **Mezcla de 4 pistas**: voz, batería, bajo, otros. Sliders, botón M (mute) y presets *Sin voz / Voz guía / Original / Solo voz*.
- **Letra pintada palabra por palabra**, con cuenta regresiva antes de entrar. Click en una línea para saltar ahí. Si la letra va adelantada o atrasada, ajustá **Sincronización ±0.1 s** (se guarda por tema).
- **Letra automática**: busca letra sincronizada en LRCLIB; si no hay, **Whisper** la transcribe de la voz separada. En “Letra…” podés corregir título/artista y volver a buscar, forzar Whisper o pegar tu propia letra en formato LRC.
- **Análisis**: BPM, tono y rango de voz de la canción.
- **Puntaje con micrófono**: compara tu afinación con la voz original (ignora la octava, así sirve para voces graves o agudas) y da puntos, feedback en vivo y estrellas al final. Usá auriculares.
- **Cola de canciones**, pantalla completa (F) para proyectar, y descarga del original, instrumental o voz sola en mp3.

Atajos: `Espacio` pausa · `←` `→` ±5 s · `F` pantalla completa · `N` siguiente.

## Archivos

Todo se guarda en `data/songs/<id>/` (original, 4 pistas, instrumental, `song.json`). Borrar un tema desde la app borra su carpeta.

## Problemas comunes

- **Falla la descarga de YouTube**: YouTube cambia seguido. Actualizá: `venv/bin/pip install -U yt-dlp` (en Windows `venv\Scripts\pip ...`).
- **Demucs da error de torchaudio/torch**: instalá versiones anteriores, p. ej. `pip install "torch<2.9" "torchaudio<2.9"`.
- **La letra no es de ese tema**: “Letra…” → corregí título y artista → buscar de nuevo.
- **Whisper tarda**: usá un modelo más chico con la variable `KARAOKE_WHISPER=base` (o `tiny`), o más preciso con `medium`.

## Nota legal

Descargar contenido de YouTube puede ir contra sus términos y los derechos de autor. Usalo para temas tuyos, con licencia o para uso personal.
