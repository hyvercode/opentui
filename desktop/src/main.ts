/**
 * OpenTUI desktop shell.
 *
 * The desktop app IS the web app: it starts the same Express+WebSocket host
 * (web/out/server.js) on an internal loopback port and points a BrowserWindow
 * at it. No second protocol, no second UI. Electron adds a native folder
 * picker and native session pop-out windows via a tiny preload bridge.
 */
import { app, BrowserWindow, ipcMain, dialog } from "electron";
import * as path from "path";

process.env.OPENTUI_NO_OPEN = "1";

// The web host is plain CommonJS — require it after env is set.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createServer } = require("../../web/out/server");

let mainWindow: BrowserWindow | null = null;
let workspaceDir: string | null = null; // remembers the last opened project across reloads
let baseUrl: string | null = null;       // one host for the main window and every session window
const sessionWindows = new Map<string, BrowserWindow>();

const preload = (): string => path.join(__dirname, "preload.js");

/** Reads `--cli <path>` from argv so the desktop shell mirrors the web host flags. */
function cliFromArgv(argv: string[]): string {
  const eq = argv.find(a => a.startsWith("--cli="));
  if (eq) return eq.slice("--cli=".length);
  const i = argv.indexOf("--cli");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : "";
}

/** Reads `--agent <id>` from argv so the desktop shell mirrors the web host flags. */
function agentFromArgv(argv: string[]): string {
  const eq = argv.find(a => a.startsWith("--agent="));
  if (eq) return eq.slice("--agent=".length);
  const i = argv.indexOf("--agent");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : "";
}

/** Starts the shared web host once; every window talks to the same port. */
async function startServer(): Promise<string> {
  if (baseUrl) return baseUrl;
  const agent = agentFromArgv(process.argv) || process.env.OPENTUI_AGENT || undefined;
  const cli = cliFromArgv(process.argv) || process.env.OPEN_CLI_PATH || undefined;
  const { server } = createServer({
    agent,
    cli,
    cwd: null,
    uiRoot: path.join(__dirname, "..", "..", "workspace-ui"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("OpenTUI host did not bind a port");
  baseUrl = `http://127.0.0.1:${address.port}`;
  return baseUrl;
}

/** Opens (or focuses) a session in its own native window. */
async function openSessionWindow(sessionId: string): Promise<void> {
  const existing = sessionWindows.get(sessionId);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    return;
  }
  const url = await startServer();
  const win = new BrowserWindow({
    width: 680, height: 860, minWidth: 420, minHeight: 480,
    title: "OpenTUI — Session",
    backgroundColor: "#1e1e1e",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: preload(),
    },
  });
  sessionWindows.set(sessionId, win);
  win.on("closed", () => sessionWindows.delete(sessionId));
  try { await win.webContents.session.clearCache(); } catch { /* ignore */ }
  await win.loadURL(`${url}/?session=${encodeURIComponent(sessionId)}`);
}

async function createWindow(): Promise<void> {
  const url = await startServer();
  mainWindow = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 560,
    title: "OpenTUI Workspace",
    backgroundColor: "#1e1e1e",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: preload(),
    },
  });
  mainWindow.on("closed", () => { mainWindow = null; });
  try { await mainWindow.webContents.session.clearCache(); } catch { /* ignore */ }
  await mainWindow.loadURL(url);
}

app.whenReady().then(() => { void createWindow(); });
app.on("activate", () => { if (!mainWindow || mainWindow.isDestroyed()) void createWindow(); });
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

/**
 * Preload: exposes the native capabilities the workspace UI uses —
 * the folder picker and the session pop-out window.
 */
ipcMain.handle("open:pickFolder", async () => {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getFocusedWindow();
  const result = parent
    ? await dialog.showOpenDialog(parent, {
        properties: ["openDirectory"],
        defaultPath: workspaceDir ?? app.getPath("home"),
        buttonLabel: "Open as workspace",
      })
    : await dialog.showOpenDialog({
        properties: ["openDirectory"],
        defaultPath: workspaceDir ?? app.getPath("home"),
        buttonLabel: "Open as workspace",
      });
  if (result.canceled || !result.filePaths.length) return null;
  workspaceDir = result.filePaths[0];
  return workspaceDir;
});

ipcMain.handle("open:openSessionWindow", async (_event, sessionId: unknown) => {
  const id = String(sessionId ?? "");
  if (!id) return;
  await openSessionWindow(id);
});
