// Carcasa de escritorio: levanta el servidor Python y abre la interfaz en una ventana.
const { app, BrowserWindow, session, shell } = require("electron");
const { spawn } = require("child_process");
const path = require("path");
const http = require("http");
const fs = require("fs");

const PORT = process.env.KARAOKE_PORT || "8765";
const URL = `http://127.0.0.1:${PORT}`;
let py = null;
let win = null;

function pythonPath() {
  if (process.env.KARAOKE_PYTHON) return process.env.KARAOKE_PYTHON;
  const win32 = process.platform === "win32";
  const venv = path.join(__dirname, "venv", win32 ? "Scripts" : "bin", win32 ? "python.exe" : "python");
  if (fs.existsSync(venv)) return venv;
  return win32 ? "python" : "python3";
}

function startServer() {
  py = spawn(pythonPath(), [path.join(__dirname, "backend", "server.py")], {
    cwd: __dirname,
    env: { ...process.env, PORT, PYTHONUNBUFFERED: "1" },
  });
  py.stdout.on("data", (d) => process.stdout.write(d));
  py.stderr.on("data", (d) => process.stderr.write(d));
  py.on("error", (e) => showError(`No pude iniciar Python: ${e.message}\nCorré setup primero.`));
  py.on("exit", (code) => { if (code && !app.isQuitting) showError(`El servidor se cerró (código ${code}). Mirá la consola.`); });
}

function waitReady(tries = 0) {
  return new Promise((resolve, reject) => {
    const attempt = () => {
      http.get(`${URL}/api/health`, (r) => { r.resume(); r.statusCode === 200 ? resolve() : retry(); }).on("error", retry);
    };
    const retry = () => (tries++ > 120 ? reject(new Error("timeout")) : setTimeout(attempt, 500));
    attempt();
  });
}

function showError(msg) {
  if (!win) return;
  const html = `<body style="background:#0a0a14;color:#fff;font:16px system-ui;padding:40px"><h2>Karaoke</h2><pre>${msg.replace(/</g, "&lt;")}</pre></body>`;
  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
}

async function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 900, minHeight: 600,
    backgroundColor: "#0a0a14", autoHideMenuBar: true, title: "Karaoke",
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: "deny" }; });
  showError("Iniciando el servidor…");
  try {
    await waitReady();
    win.loadURL(URL);
  } catch {
    showError("El servidor no respondió. ¿Corriste el setup (instalar dependencias)?");
  }
}

app.whenReady().then(() => {
  // permitir el micrófono para el puntaje
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === "media" || perm === "fullscreen"));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === "media" || perm === "fullscreen");
  startServer();
  createWindow();
});
app.on("before-quit", () => { app.isQuitting = true; if (py) py.kill(); });
app.on("window-all-closed", () => app.quit());
