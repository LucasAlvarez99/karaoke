"""
Karaoke local
  - descarga el audio de un link (yt-dlp)
  - separa voz / batería / bajo / otros (Demucs htdemucs, 4 pistas)
  - analiza BPM y tono (librosa)
  - letra sincronizada: LRCLIB y, si no hay, transcripción con Whisper (faster-whisper)
Sirve la interfaz web de ../frontend y los audios de data/songs.
"""
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ.get("KARAOKE_DATA", ROOT / "data")) / "songs"
FRONT = ROOT / "frontend"
DATA.mkdir(parents=True, exist_ok=True)

STEMS = ["vocals", "drums", "bass", "other"]
ID_RE = re.compile(r"^[a-f0-9]{10}$")
_lock = threading.RLock()


# ----------------------------------------------------------------- almacenamiento
def sdir(sid: str) -> Path:
    if not ID_RE.match(sid):
        raise HTTPException(404, "Tema inexistente")
    return DATA / sid


def load(sid: str) -> dict:
    p = sdir(sid) / "song.json"
    if not p.exists():
        raise HTTPException(404, "Tema inexistente")
    with _lock:
        return json.loads(p.read_text(encoding="utf-8"))


def update(sid: str, **kw) -> dict:
    with _lock:
        d = load(sid)
        d.update(kw)
        tmp = sdir(sid) / "song.json.tmp"
        tmp.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
        tmp.replace(sdir(sid) / "song.json")
        return d


def set_state(sid, status, progress, message):
    update(sid, status=status, progress=progress, message=message)


def new_song(url: Optional[str] = None, title: Optional[str] = None) -> str:
    sid = uuid.uuid4().hex[:10]
    sdir(sid).mkdir(parents=True)
    d = {
        "id": sid, "status": "queued", "progress": 0, "message": "En cola",
        "title": title or url or "Sin título", "artist": "", "source_url": url,
        "created": time.time(), "offset": 0.0, "lyrics": None, "lyrics_source": None,
        "lyrics_note": None, "error": None, "bpm": None, "key": None, "duration": None,
    }
    (sdir(sid) / "song.json").write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
    return sid


# ----------------------------------------------------------------- utilidades
def run(cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout or "error").strip()[-600:])
    return r


NOISE = re.compile(
    r"official|video|lyric|letra|audio|hd|4k|remaster|visualizer|clip|en vivo|live|karaoke|mv|subtitulad",
    re.I)


def clean_title(t: str) -> str:
    t = re.sub(r"[\(\[\{][^\)\]\}]*[\)\]\}]",
               lambda m: "" if NOISE.search(m.group(0)) else m.group(0), t)
    t = re.sub(r"\s*\|.*$", "", t)
    return re.sub(r"\s+", " ", t).strip(" -–—\"'")


def split_artist_title(info: dict):
    artist, track = info.get("artist") or info.get("creator"), info.get("track")
    if artist and track:
        return artist.split(",")[0].strip(), track.strip()
    t = clean_title(info.get("title") or "")
    parts = re.split(r"\s[-–—]\s", t, maxsplit=1)
    if len(parts) == 2:
        return parts[0].strip(" \"'"), parts[1].strip(" \"'")
    up = (info.get("uploader") or "").replace(" - Topic", "").strip()
    return up, t


# ----------------------------------------------------------------- pasos del pipeline
def download(sid: str, url: str):
    import yt_dlp

    folder = sdir(sid)
    last = {"p": -1}

    def hook(h):
        if h.get("status") == "downloading":
            total = h.get("total_bytes") or h.get("total_bytes_estimate")
            if total:
                p = int(2 + 16 * h["downloaded_bytes"] / total)
                if p != last["p"]:
                    last["p"] = p
                    update(sid, progress=p)

    opts = {
        "format": "bestaudio/best", "outtmpl": str(folder / "original.%(ext)s"),
        "noplaylist": True, "quiet": True, "no_warnings": True, "progress_hooks": [hook],
        "postprocessors": [{"key": "FFmpegExtractAudio", "preferredcodec": "mp3",
                            "preferredquality": "192"}],
    }
    with yt_dlp.YoutubeDL(opts) as y:
        info = y.extract_info(url, download=True)
    if "entries" in info:  # por si era una playlist
        info = info["entries"][0]
    artist, title = split_artist_title(info)
    update(sid, title=title or "Sin título", artist=artist, duration=info.get("duration"),
           thumbnail=info.get("thumbnail"))


def separate(sid: str):
    folder = sdir(sid)
    tmp = folder / "_demucs"
    cmd = [sys.executable, "-m", "demucs", "-n", "htdemucs", "--mp3", "--mp3-bitrate", "192",
           "-o", str(tmp), str(folder / "original.mp3")]
    p = subprocess.Popen(cmd, stderr=subprocess.PIPE, stdout=subprocess.DEVNULL)
    tail, last = b"", -1
    while True:
        chunk = p.stderr.read(256)
        if not chunk:
            break
        tail = (tail + chunk)[-2000:]
        for m in re.finditer(rb"(\d+)%\|", chunk):
            pct = int(m.group(1))
            if pct != last:
                last = pct
                update(sid, progress=20 + int(pct * 0.6))
    if p.wait() != 0:
        raise RuntimeError("Demucs falló: " + tail.decode(errors="ignore")[-400:])
    out = next((tmp / "htdemucs").iterdir())
    for s in STEMS:
        shutil.move(str(out / f"{s}.mp3"), str(folder / f"{s}.mp3"))
    shutil.rmtree(tmp, ignore_errors=True)


def make_instrumental(sid: str):
    f = sdir(sid)
    run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(f / "drums.mp3"), "-i", str(f / "bass.mp3"),
         "-i", str(f / "other.mp3"), "-filter_complex",
         "amix=inputs=3:duration=longest,volume=3,alimiter=limit=0.95",
         "-b:a", "192k", str(f / "instrumental.mp3")])


NOTES = ["Do", "Do#", "Re", "Re#", "Mi", "Fa", "Fa#", "Sol", "Sol#", "La", "La#", "Si"]
KS_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
KS_MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]


def detect_key(chroma):
    import numpy as np
    best, name = -2, None
    for k in range(12):
        for prof, mode in ((KS_MAJ, "mayor"), (KS_MIN, "menor")):
            c = np.corrcoef(np.roll(prof, k), chroma)[0, 1]
            if c > best:
                best, name = c, f"{NOTES[k]} {mode}"
    return name


def analyze(sid: str):
    import librosa
    import numpy as np
    path = sdir(sid) / "original.mp3"
    y, sr = librosa.load(str(path), sr=22050, mono=True)
    dur = len(y) / sr
    tempo, _ = librosa.beat.beat_track(y=y, sr=sr)
    bpm = float(np.atleast_1d(tempo)[0])
    seg = y[int(sr * 20): int(sr * 140)] if dur > 150 else y
    chroma = librosa.feature.chroma_stft(y=seg, sr=sr).mean(axis=1)
    update(sid, bpm=round(bpm), key=detect_key(chroma), duration=round(dur, 1))


# ----------------------------------------------------------------- letras
def http_json(url: str):
    req = urllib.request.Request(url, headers={"User-Agent": "KaraokeLocal/1.0"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode("utf-8"))


def lrclib(artist: str, title: str, duration: Optional[float]) -> Optional[str]:
    base = "https://lrclib.net/api/"
    q = urllib.parse.urlencode
    try:
        if artist and title and duration:
            d = http_json(base + "get?" + q({"artist_name": artist, "track_name": title,
                                              "duration": int(duration)}))
            if d.get("syncedLyrics"):
                return d["syncedLyrics"]
    except Exception:
        pass
    queries = []
    if artist and title:
        queries.append({"artist_name": artist, "track_name": title})
    queries.append({"q": f"{artist} {title}".strip()})
    queries.append({"q": title})
    for params in queries:
        try:
            res = http_json(base + "search?" + q(params))
        except Exception:
            continue
        res = [r for r in res if r.get("syncedLyrics")]
        if res:
            if duration:
                res.sort(key=lambda r: abs((r.get("duration") or 0) - duration))
            return res[0]["syncedLyrics"]
    return None


TS = re.compile(r"\[(\d+):(\d+(?:[.,]\d+)?)\]")


def parse_lrc(text: str):
    entries = []
    for raw in text.splitlines():
        stamps = TS.findall(raw)
        if not stamps:
            continue
        content = TS.sub("", raw).strip()
        content = re.sub(r"<\d+:\d+(?:[.,]\d+)?>", "", content).strip()  # LRC "enhanced"
        for m, s in stamps:
            entries.append((int(m) * 60 + float(s.replace(",", ".")), content))
    entries.sort(key=lambda e: e[0])
    lines = []
    for i, (t, txt) in enumerate(entries):
        if not txt:
            continue
        nxt = entries[i + 1][0] if i + 1 < len(entries) else t + 6
        gap = nxt - t
        est = 0.5 + len(txt) * 0.075
        end = t + gap - 0.15 if gap <= 7 else t + min(gap - 0.15, max(est * 1.5, 4))
        end = max(end, t + 0.6)
        words = txt.split()
        weights = [len(w) + 0.6 for w in words]
        total, acc, ws = sum(weights), 0.0, []
        for w, wt in zip(words, weights):
            ws.append({"t": w, "s": round(t + (end - t) * acc / total, 3),
                       "e": round(t + (end - t) * (acc + wt) / total, 3)})
            acc += wt
        lines.append({"start": round(t, 3), "end": round(end, 3), "text": txt, "words": ws})
    return lines


def whisper_lines(sid: str):
    from faster_whisper import WhisperModel
    model = WhisperModel(os.environ.get("KARAOKE_WHISPER", "small"), device="auto",
                         compute_type="int8")
    segs, info = model.transcribe(str(sdir(sid) / "vocals.mp3"), word_timestamps=True,
                                  vad_filter=True, beam_size=5, condition_on_previous_text=False)
    total = info.duration or 1
    lines = []
    for seg in segs:
        update(sid, progress=88 + int(11 * min(seg.end / total, 1)))
        words = [{"t": w.word.strip(), "s": round(w.start, 3), "e": round(w.end, 3)}
                 for w in (seg.words or []) if w.word.strip()]
        for i in range(0, len(words), 8):  # frases cortas, más cómodas de cantar
            chunk = words[i:i + 8]
            lines.append({"start": chunk[0]["s"], "end": chunk[-1]["e"],
                          "text": " ".join(w["t"] for w in chunk), "words": chunk})
    if not lines:
        raise RuntimeError("Whisper no detectó letra en la voz")
    return lines


def apply_lyrics(sid, lines, source):
    update(sid, lyrics={"lines": lines}, lyrics_source=source, lyrics_note=None)


def auto_lyrics(sid):
    d = load(sid)
    txt = lrclib(d["artist"], d["title"], d.get("duration"))
    if txt:
        lines = parse_lrc(txt)
        if lines:
            return apply_lyrics(sid, lines, "LRCLIB")
    try:
        apply_lyrics(sid, whisper_lines(sid), "Whisper")
    except Exception as e:
        update(sid, lyrics_note=f"Sin letra automática: {e}")


def do_lyrics(sid, mode, title=None, artist=None, text=None):
    d = load(sid)
    if title is not None or artist is not None:
        d = update(sid, title=title or d["title"], artist=artist if artist is not None else d["artist"])
    set_state(sid, "lyrics", 88, "Buscando letra…" if mode == "search" else "Transcribiendo la voz…")
    if mode == "search":
        txt = lrclib(d["artist"], d["title"], d.get("duration"))
        if not txt:
            raise RuntimeError("No encontré letra sincronizada para ese título/artista")
        apply_lyrics(sid, parse_lrc(txt), "LRCLIB")
    elif mode == "whisper":
        apply_lyrics(sid, whisper_lines(sid), "Whisper")
    elif mode == "text":
        lines = parse_lrc(text or "")
        if not lines:
            raise RuntimeError("El texto no tiene marcas de tiempo tipo [01:23.45]")
        apply_lyrics(sid, lines, "Manual")


# ----------------------------------------------------------------- cola de trabajos
Q: "queue.Queue" = queue.Queue()


def process(sid: str):
    d = load(sid)
    f = sdir(sid)
    if not (f / "original.mp3").exists():
        if not d.get("source_url"):
            raise RuntimeError("Falta el audio original")
        set_state(sid, "downloading", 2, "Descargando audio…")
        download(sid, d["source_url"])
    if not all((f / f"{s}.mp3").exists() for s in STEMS):
        set_state(sid, "separating", 20, "Separando voz e instrumentos (puede tardar)…")
        separate(sid)
    if not (f / "instrumental.mp3").exists():
        make_instrumental(sid)
    if not load(sid).get("bpm"):
        set_state(sid, "analyzing", 82, "Analizando la canción…")
        analyze(sid)
    if not load(sid).get("lyrics"):
        set_state(sid, "lyrics", 88, "Buscando letra…")
        auto_lyrics(sid)
    update(sid, status="ready", progress=100, message="Listo", error=None)


def worker():
    while True:
        kind, sid, arg = Q.get()
        try:
            if kind == "process":
                process(sid)
            else:
                do_lyrics(sid, **arg)
                update(sid, status="ready", progress=100, message="Listo", lyrics_note=None)
        except Exception as e:  # noqa
            traceback.print_exc()
            if kind == "process":
                update(sid, status="error", error=str(e)[:600], message="Error")
            else:
                update(sid, status="ready", progress=100, message="Listo", lyrics_note=str(e)[:300])
        finally:
            Q.task_done()


threading.Thread(target=worker, daemon=True).start()

# lo que quedó a medias en una ejecución anterior
for p in DATA.glob("*/song.json"):
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
        if d.get("status") not in ("ready", "error"):
            update(d["id"], status="error", error="Se interrumpió. Tocá “Reintentar”.", message="Error")
    except Exception:
        pass


# ----------------------------------------------------------------- API
app = FastAPI(title="Karaoke")


class NewSongs(BaseModel):
    urls: list[str]


class Patch(BaseModel):
    title: Optional[str] = None
    artist: Optional[str] = None
    offset: Optional[float] = None


class LyricsReq(BaseModel):
    mode: str  # search | whisper | text
    title: Optional[str] = None
    artist: Optional[str] = None
    text: Optional[str] = None


@app.get("/api/health")
def health():
    return {"ok": True, "ffmpeg": bool(shutil.which("ffmpeg"))}


@app.get("/api/songs")
def list_songs():
    out = []
    for p in DATA.glob("*/song.json"):
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        d["has_lyrics"] = bool(d.get("lyrics"))
        d.pop("lyrics", None)
        out.append(d)
    out.sort(key=lambda d: d.get("created", 0), reverse=True)
    return out


@app.post("/api/songs")
def add_songs(body: NewSongs):
    ids = []
    for url in body.urls:
        url = url.strip()
        if not re.match(r"^https?://", url):
            continue
        sid = new_song(url=url)
        Q.put(("process", sid, None))
        ids.append(sid)
    if not ids:
        raise HTTPException(400, "No encontré ningún link válido")
    return {"ids": ids}


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)):
    name = Path(file.filename or "audio").stem
    sid = new_song(title=name)
    raw = sdir(sid) / ("upload" + Path(file.filename or "").suffix)
    with raw.open("wb") as fh:
        shutil.copyfileobj(file.file, fh)
    try:
        run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(raw), "-vn", "-b:a", "192k",
             str(sdir(sid) / "original.mp3")])
    except Exception as e:
        shutil.rmtree(sdir(sid), ignore_errors=True)
        raise HTTPException(400, f"No pude leer ese archivo: {e}")
    raw.unlink(missing_ok=True)
    m = re.split(r"\s[-–—]\s", clean_title(name), maxsplit=1)
    if len(m) == 2:
        update(sid, artist=m[0].strip(), title=m[1].strip())
    Q.put(("process", sid, None))
    return {"id": sid}


@app.get("/api/songs/{sid}")
def get_song(sid: str):
    return load(sid)


@app.patch("/api/songs/{sid}")
def patch_song(sid: str, body: Patch):
    load(sid)
    kw = {k: v for k, v in body.model_dump().items() if v is not None}
    return update(sid, **kw)


@app.delete("/api/songs/{sid}")
def delete_song(sid: str):
    load(sid)
    shutil.rmtree(sdir(sid), ignore_errors=True)
    return {"ok": True}


@app.post("/api/songs/{sid}/retry")
def retry(sid: str):
    load(sid)
    update(sid, status="queued", progress=0, message="En cola", error=None)
    Q.put(("process", sid, None))
    return {"ok": True}


@app.post("/api/songs/{sid}/lyrics")
def lyrics(sid: str, body: LyricsReq):
    d = load(sid)
    if d["status"] != "ready":
        raise HTTPException(409, "El tema todavía se está procesando")
    if body.mode not in ("search", "whisper", "text"):
        raise HTTPException(400, "Modo inválido")
    update(sid, status="lyrics", progress=88, message="En cola…")
    Q.put(("lyrics", sid, {"mode": body.mode, "title": body.title, "artist": body.artist,
                           "text": body.text}))
    return {"ok": True}


@app.get("/api/songs/{sid}/download/{kind}")
def download_file(sid: str, kind: str):
    d = load(sid)
    if kind not in ("original", "instrumental", "vocals", "drums", "bass", "other"):
        raise HTTPException(404)
    path = sdir(sid) / f"{kind}.mp3"
    if not path.exists():
        raise HTTPException(404, "Ese archivo todavía no existe")
    safe = re.sub(r'[\\/:*?"<>|]', "", f"{d.get('artist', '')} - {d['title']} ({kind})").strip(" -")
    return FileResponse(path, media_type="audio/mpeg", filename=f"{safe}.mp3")


app.mount("/media", StaticFiles(directory=DATA), name="media")
app.mount("/", StaticFiles(directory=FRONT, html=True), name="front")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("PORT", "8765")), log_level="warning")
