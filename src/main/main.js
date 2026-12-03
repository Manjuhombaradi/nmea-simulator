"use strict";
const path = require("path");
const fs = require("fs");
const { fileURLToPath, pathToFileURL } = require("url");
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme, screen, session, clipboard } = require("electron");

// ------------------------------------------------------------------ no connections the user did not ask for
// The app itself never goes online; only the NMEA outputs the user starts. Chromium would otherwise
// fetch a Hunspell spell-check dictionary from a Google CDN on Linux/Windows at every launch (until it succeeds).
// Switching the spell checker off does not stop that download; an empty language list and a loopback download URL do
// (measured in the security audit). The switches below are defence in depth for other background services.
for (const name of ["disable-background-networking", "disable-component-update", "disable-domain-reliability", "no-pings"]) {
    app.commandLine.appendSwitch(name);
}
// Web permissions (camera, microphone, location, notifications, clipboard, …): the app needs none of them, so all are
// refused. The Copy buttons write through main (app.copyText): Chromium would ask for "clipboard-read" for writeText.
const hardenedSessions = new WeakSet();
function hardenSession(s) {
    if (!s || hardenedSessions.has(s)) return;
    hardenedSessions.add(s);
    if (process.platform !== "darwin") {
        try { s.setSpellCheckerLanguages([]); } catch (_) { /* macOS uses the OS spell checker */ }
    }
    try { s.setSpellCheckerDictionaryDownloadURL("http://127.0.0.1:9/"); } catch (_) { /* ignore */ }
    try { s.setSpellCheckerEnabled(false); } catch (_) { /* ignore */ }
    s.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    s.setPermissionCheckHandler(() => false);
    s.setDevicePermissionHandler(() => false);
}
app.on("session-created", hardenSession);
// No embedded browser views and no pop-up windows, whatever the page tries.
app.on("web-contents-created", (_e, contents) => {
    contents.on("will-attach-webview", (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
});
// Developer tools: always when running from source; in installed builds only for troubleshooting with NMEA_SIM_DEVTOOLS=1.
const DEVTOOLS = !app.isPackaged || process.env.NMEA_SIM_DEVTOOLS === "1";
// Chromium's remote debugging switches would give the same control over the window (and its IPC bridge) as the
// developer tools, and no Electron fuse covers them, so installed builds refuse to start with them unless allowed.
if (!DEVTOOLS) {
    const debugSwitch = ["remote-debugging-port", "remote-debugging-pipe"].find((name) => app.commandLine.hasSwitch(name));
    if (debugSwitch) {
        process.stderr.write(`NMEA Simulator: --${debugSwitch} is turned off in installed builds (it gives full control over the application window). Set NMEA_SIM_DEVTOOLS=1 to allow it for troubleshooting.\n`);
        app.exit(1);
    }
}

// ------------------------------------------------------------------ early process setup
// Arguments after the executable (dev: electron . <args>; packaged: app <args>).
const cliArgs = process.argv.slice(app.isPackaged ? 1 : 2);
// Linux without a display server (server VM over SSH, systemd unit): fall back to headless mode
// instead of letting Chromium abort with "Missing X server or $DISPLAY".
const NO_DISPLAY = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
const HEADLESS = cliArgs.includes("--headless") || NO_DISPLAY;
// Note: running as root needs --no-sandbox (or ELECTRON_DISABLE_SANDBOX=1) on the real command line,
// because Electron checks it before this script runs; app.commandLine.appendSwitch here is too late.
// The packaged Linux launcher (build/afterPack.js) takes care of that.
if (process.platform === "linux" && HEADLESS) {
    // Without a display server use Chromium's headless platform.
    if (NO_DISPLAY) app.commandLine.appendSwitch("ozone-platform", "headless");
    // No separate GPU process: when SIGTERM reaches the whole process group (systemctl stop, pkill)
    // a killed GPU process would otherwise be relaunched and abort the app with a crash (exit 133).
    app.commandLine.appendSwitch("in-process-gpu");
}
if (HEADLESS || process.env.NMEA_DISABLE_GPU === "1") app.disableHardwareAcceleration();
// Electron has already turned this (set by the Linux launcher) into its --no-sandbox switch; do not pass it
// on to programs the app opens (xdg-open, editors), which would otherwise run their own sandbox disabled.
delete process.env.ELECTRON_DISABLE_SANDBOX;

const { NmeaEngine, projectWarnings } = require("./nmeaEngine");
const { SENTENCES, TEMPLATE_NAMES } = require("./nmea/sentences");
const { SIGNALS, SIGNAL_TYPES, MOTION_MODES, MAX_WAYPOINTS } = require("./nmea/vessel");
const { NAV_STATUS, SHIP_TYPES } = require("./nmea/ais");
const { OUTPUT_TYPES, BAUD_RATES, DEFAULT_PORT, listSerialPorts } = require("./nmea/outputs");
const { fromTemplate, readProjectFile, normalizeProject, isProjectFile, PROJECT_EXTENSIONS, MAX_CUSTOM, MAX_TARGETS, MAX_OUTPUTS, MIN_INTERVAL, MAX_INTERVAL } = require("./project");
const { networkInfo, checkPort, findFreePort, portProblemMessage } = require("./network");
const { runHeadless } = require("./headless");

const dataDir = app.getPath("userData");
const lastProjectFile = path.join(dataDir, "last-project.json");
const settingsFile = path.join(dataDir, "settings.json");
const logDir = path.join(dataDir, "logs");

// ------------------------------------------------------------------ renderer-supplied paths
// The renderer may only hand back paths that the user chose in a dialog of this session, that the OS gave the app
// (double-clicked project file, command line), or that belong to the app's own folders. Everything else is refused.
const approvedPaths = {
    project: new Set(), // project files: opened, saved, double-clicked, or restored from the last session (read + write)
    read: new Set(), // files picked in an open dialog (NMEA logs to replay): read only
    created: new Set() // files the app wrote in this session (exports) - may be shown in the file manager
};
const resolvePath = (file) => (typeof file === "string" && file ? path.resolve(file) : null);
function approvePath(kind, file) {
    const p = resolvePath(file);
    if (p) approvedPaths[kind].add(p);
    return file;
}
const isApproved = (kind, file) => { const p = resolvePath(file); return !!p && approvedPaths[kind].has(p); };
const hasProjectExtension = (file) => PROJECT_EXTENSIONS.some((ext) => String(file).toLowerCase().endsWith(`.${ext}`));
const realpath = (p) => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };
// true when `file` lies inside `folder` (after resolving symbolic links)
function isInside(folder, file) {
    if (typeof file !== "string" || !file) return false;
    const rel = path.relative(realpath(folder), realpath(file));
    return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}
let mainWindow = null;
let rendererReady = false; // the window's renderer has fetched its initial data and listens for "open-file"
let pendingOpenFile = null;
let startupFileError = null;

// Project file given on a command line: plain or relative path (resolved against `cwd`) or a file:// URI
// (Linux file managers pass those through the .desktop entry's %U).
function projectFileArg(args, cwd) {
    for (const a of args) {
        if (typeof a !== "string" || !a || a.startsWith("-")) continue;
        let file = a;
        if (/^file:\/\//i.test(file)) {
            try { file = fileURLToPath(file); } catch (_) { continue; }
        }
        file = path.resolve(cwd || process.cwd(), file);
        if (isProjectFile(file)) return { file };
        if (PROJECT_EXTENSIONS.some((ext) => file.toLowerCase().endsWith(`.${ext}`))) return { error: `Project file not found: ${file}` };
    }
    return null;
}
if (!HEADLESS) {
    const arg = projectFileArg(cliArgs);
    pendingOpenFile = approvePath("project", arg?.file) || null;
    startupFileError = arg?.error || null;
}

// Writes a file so that a crash or power-off during the write never leaves it truncated.
// Readable by the current user only (0600).
function writeFileAtomic(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
        try { fs.fchmodSync(fd, 0o600); } catch (_) { /* a left-over .tmp file keeps its mode otherwise; no-op on Windows */ }
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    try {
        fs.renameSync(tmp, file);
    } catch (_) {
        // Windows: the target can be locked for a moment (virus scanner, indexer); write it directly
        try { fs.writeFileSync(file, data, { mode: 0o600 }); } finally { try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ } }
    }
}

// Keeps a damaged state file for inspection (name.corrupt.json) so it is not overwritten.
function quarantine(file) {
    const target = file.replace(/\.json$/, "") + ".corrupt.json";
    try {
        fs.renameSync(file, target);
        return target;
    } catch (_) {
        return null;
    }
}

// ------------------------------------------------------------------ log file
// simple rotation: once simulator.log passes 5 MB it becomes simulator.old.log (one previous file kept)
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const logFile = path.join(logDir, "simulator.log");
let logStream = null;
let logBytes = 0; // size of simulator.log including what this run wrote
function openLogStream(rotate) {
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    let size = 0;
    try { size = fs.statSync(logFile).size; } catch (_) { /* new file */ }
    let flags = "a";
    if (rotate || size > LOG_MAX_BYTES) {
        try {
            fs.renameSync(logFile, path.join(logDir, "simulator.old.log"));
        } catch (_) {
            flags = "w"; // cannot rotate: start the file over rather than letting it grow without limit
        }
        size = 0;
    }
    logBytes = size;
    // opened synchronously, so a rotation right after (log burst) renames the file this stream writes to
    // the log holds the addresses of connected receivers: current user only
    const fd = fs.openSync(logFile, flags, 0o600);
    try { fs.fchmodSync(fd, 0o600); } catch (_) { /* files from older versions; no-op on Windows */ }
    logStream = fs.createWriteStream(logFile, { fd });
    logStream.on("error", () => { /* logging must never break the app */ });
}
function writeLogLine(entry) {
    try {
        if (!logStream) openLogStream(false);
        // text from outside (addresses, file names) must not forge log entries: control characters are dropped and
        // continuation lines are indented
        const message = String(entry.message).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, " ").replace(/\n/g, "\n    ");
        const line = `${entry.time} ${entry.level.toUpperCase().padEnd(5)} [${entry.source}] ${message}\n`;
        logStream.write(line);
        logBytes += Buffer.byteLength(line);
        if (logBytes > LOG_MAX_BYTES) {
            // pending writes of the old stream still land in the renamed file
            logStream.end();
            openLogStream(true);
        }
    } catch (_) { /* logging must never break the app */ }
}

// Log entries go to the renderer in batches (at most every 250 ms) on the "log-batch" channel.
let logQueue = [];
let logFlushTimer = null;
function queueLog(entry) {
    logQueue.push(entry);
    if (logQueue.length > 5000) logQueue.splice(0, logQueue.length - 5000);
    if (!logFlushTimer) {
        logFlushTimer = setTimeout(() => {
            logFlushTimer = null;
            const batch = logQueue;
            logQueue = [];
            send("log-batch", batch);
        }, 250);
    }
}
function logApp(level, message) {
    const entry = { time: new Date().toISOString(), level, source: "app", message };
    writeLogLine(entry);
    queueLog(entry);
    if (HEADLESS && level === "error") process.stderr.write(`${message}\n`);
}

process.on("uncaughtException", (err) => logApp("error", `Unexpected error: ${err?.stack || err}`));
process.on("unhandledRejection", (err) => logApp("error", `Unhandled promise rejection: ${err?.message || err}`));

// ------------------------------------------------------------------ headless mode
if (HEADLESS) {
    if (NO_DISPLAY && !cliArgs.includes("--headless")) {
        process.stdout.write("No graphical display found (DISPLAY / WAYLAND_DISPLAY not set) - running in headless mode. Use --help for options.\n");
    }
    app.whenReady().then(() => {
        hardenSession(session.defaultSession); // Chromium runs here too: no spell-check dictionary download
        if (process.platform === "darwin" && app.dock) app.dock.hide();
        return runHeadless(cliArgs.filter((a) => a !== "--headless"), {
            defaultDataDir: dataDir,
            write: (line) => process.stdout.write(line + "\n"),
            onExit: (code) => app.exit(code),
            allowUnknown: true // Electron / Chromium add switches of their own
        });
    }).catch((err) => {
        process.stderr.write(`ERROR: ${err.message}\n`);
        app.exit(1);
    });
    // no windows in headless mode: keep running until a signal arrives
    app.on("window-all-closed", () => {});
} else {
    startDesktop();
}

// ------------------------------------------------------------------ desktop mode
function send(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function readSettings() {
    // replayFiles: log files the user picked on this computer for replay (never taken from a project file)
    const defaults = { autoStart: false, windowBounds: null, maximized: false, replayFiles: [] };
    let text;
    try {
        text = fs.readFileSync(settingsFile, "utf8");
    } catch (_) {
        return defaults; // no settings yet
    }
    try {
        const saved = JSON.parse(text);
        if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("not an object");
        return { ...defaults, ...saved };
    } catch (err) {
        const kept = quarantine(settingsFile);
        logApp("warn", `Settings file is damaged (${err.message}) and was reset${kept ? `; the old file was kept as ${kept}` : ""}`);
        return defaults;
    }
}

function writeSettings(patch) {
    const next = { ...readSettings(), ...patch };
    writeFileAtomic(settingsFile, JSON.stringify(next, null, 2));
    return next;
}
// Settings as the renderer sees them (the list of replay files is only changed through pickReplayFile)
function publicSettings(settings = readSettings()) {
    const { replayFiles, ...rest } = settings;
    return rest;
}
// A project file from someone else may name any file on this computer as its replay log. The simulator only reads
// (and sends) a log the user chose here with the file dialog.
function replayFileApproved(file) {
    const p = resolvePath(file);
    return !!p && (approvedPaths.read.has(p) || (readSettings().replayFiles || []).includes(p));
}
function checkReplayFile(project) {
    const r = project && project.replay;
    if (r && r.enabled && !replayFileApproved(r.file)) {
        throw new Error("[replay-file] The log file to replay was not chosen on this computer. Choose it in Replay with the Browse button.");
    }
}

// Shell-ready command that starts this installation (shown in Help for headless use).
function launchCommand() {
    if (!app.isPackaged) return "npm run headless --";
    let cmd = process.env.APPIMAGE || process.env.PORTABLE_EXECUTABLE_FILE || null;
    if (!cmd && process.platform === "linux") {
        let exe = process.execPath;
        // the Linux launcher script (build/afterPack.js) runs the real binary as nmea-simulator.bin
        if (exe.endsWith(".bin") && fs.existsSync(exe.slice(0, -4))) exe = exe.slice(0, -4);
        cmd = exe;
        try {
            // the .deb links /usr/bin/nmea-simulator to the launcher (an extracted tar.gz under /opt does not)
            if (fs.realpathSync("/usr/bin/nmea-simulator") === fs.realpathSync(exe)) cmd = "nmea-simulator";
        } catch (_) { /* no link: show the full path */ }
    }
    cmd = cmd || process.execPath;
    return /\s/.test(cmd) ? `"${cmd}"` : cmd;
}

function startDesktop() {
    if (!app.requestSingleInstanceLock()) {
        // a second launch (or double-clicked project file) is forwarded to the running window
        app.quit();
        return;
    }
    // Hands a project file to the window; creates one when there is none (macOS keeps running without).
    // The OS gave the app this path (double click, command line), so the renderer may open and later save it.
    function openFileInWindow(file) {
        approvePath("project", file);
        if (mainWindow && !mainWindow.isDestroyed() && rendererReady) send("open-file", file);
        else pendingOpenFile = file; // picked up by getInitialData
        showWindow();
    }
    function showWindow() {
        if (!app.isReady()) return; // the window is created once the app is ready
        if (!mainWindow || mainWindow.isDestroyed()) {
            createWindow();
            return;
        }
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
    }
    app.on("second-instance", (_e, argv, workingDirectory) => {
        // relative paths are relative to the folder the second copy was started in
        const arg = projectFileArg(argv.slice(1), workingDirectory);
        if (arg?.file) openFileInWindow(arg.file);
        else {
            if (arg?.error) logApp("error", arg.error);
            showWindow();
        }
    });
    // macOS: project file double-clicked in Finder
    app.on("open-file", (e, file) => {
        e.preventDefault();
        openFileInWindow(path.resolve(file));
    });

    const engine = new NmeaEngine();
    engine.on("log", (l) => { writeLogLine(l); queueLog(l); });
    engine.on("status", (s) => send("nmea-status", s));
    engine.on("lines", (batch) => send("nmea-lines", batch));

    // Methods the renderer may call on the engine.
    const ENGINE_METHODS = ["start", "stop", "update", "getStatus", "getLiveValues", "setHold", "resetVessel", "setMonitor", "sendLine", "samples"];

    // Only the simulator's own page may use the IPC channels (not a frame or page it might ever navigate to).
    const normalizeUrl = (url) => {
        const u = new URL(url);
        u.hash = "";
        u.search = "";
        return process.platform === "win32" ? u.href.toLowerCase() : u.href;
    };
    const RENDERER_PAGE = normalizeUrl(pathToFileURL(path.join(__dirname, "..", "renderer", "index.html")).href);
    const fromAppPage = (event) => {
        try { return normalizeUrl(event?.senderFrame?.url || "") === RENDERER_PAGE; } catch (_) { return false; }
    };
    const wrap = (fn) => async (event, ...args) => {
        if (!fromAppPage(event)) return { ok: false, error: "Request refused: it did not come from the simulator window" };
        try {
            return { ok: true, result: await fn(...args) };
        } catch (err) {
            return { ok: false, error: err?.message || String(err) };
        }
    };

    ipcMain.handle("nmea", wrap((method, args) => {
        if (!ENGINE_METHODS.includes(method)) throw new Error(`Unknown simulator method ${method}`);
        args = Array.isArray(args) ? args : [];
        if (method === "start" || method === "update") checkReplayFile(args[0]);
        return engine[method](...args);
    }));

    // -> { project, path, dirty, source: "last" | "default", openFile?, error? }
    // A project file given at launch is not applied here: the renderer opens it like File → Open, so unsaved work is
    // never replaced silently.
    function loadStartupProject() {
        const file = pendingOpenFile;
        const fileError = startupFileError;
        pendingOpenFile = null;
        startupFileError = null;
        const last = loadLastProject();
        if (file) return { ...last, openFile: file };
        return fileError ? { ...last, error: [fileError, last.error].filter(Boolean).join(" ") } : last;
    }

    // The autosaved session: { path, project, dirty } in last-project.json.
    function loadLastProject() {
        const fallback = (error) => ({ project: fromTemplate("demo"), path: null, dirty: false, source: "default", error });
        let text;
        try {
            text = fs.readFileSync(lastProjectFile, "utf8");
        } catch (err) {
            return fallback(err.code === "ENOENT" ? undefined : `The last session could not be read (${err.message}).`);
        }
        try {
            const saved = JSON.parse(text);
            const project = normalizeProject(saved.project);
            const file = typeof saved.path === "string" && saved.path && hasProjectExtension(saved.path) ? saved.path : null;
            // the session file is written by the app itself: its project path may be saved to again
            approvePath("project", file);
            return { project, path: file, dirty: !!saved.dirty, source: "last" };
        } catch (err) {
            // never silently replace the user's work with the demo
            const kept = quarantine(lastProjectFile);
            return fallback(`The last session could not be restored (${err.message}).${kept ? ` The damaged file was kept as ${kept}.` : ""}`);
        }
    }

    const appApi = {
        getInitialData() {
            const startup = loadStartupProject();
            rendererReady = true;
            return {
                project: startup.project,
                projectError: startup.error || null,
                projectPath: startup.path,
                projectSource: startup.source,
                dirty: startup.dirty,
                openFile: startup.openFile || null,
                launchCommand: launchCommand(),
                isPackaged: app.isPackaged,
                dataDir,
                logDir,
                version: app.getVersion(),
                settings: publicSettings(),
                startRequested: cliArgs.includes("--start"),
                network: networkInfo(),
                sentences: SENTENCES,
                templateNames: TEMPLATE_NAMES,
                signals: SIGNALS,
                signalTypes: SIGNAL_TYPES,
                motionModes: MOTION_MODES,
                outputTypes: OUTPUT_TYPES,
                baudRates: BAUD_RATES,
                navStatus: NAV_STATUS,
                shipTypes: SHIP_TYPES,
                defaultPort: DEFAULT_PORT,
                limits: { custom: MAX_CUSTOM, targets: MAX_TARGETS, outputs: MAX_OUTPUTS, waypoints: MAX_WAYPOINTS, minInterval: MIN_INTERVAL, maxInterval: MAX_INTERVAL },
                platform: process.platform,
                darkMode: nativeTheme.shouldUseDarkColors
            };
        },
        getSettings: () => publicSettings(),
        setSettings(patch) {
            const { replayFiles, ...rest } = patch && typeof patch === "object" ? patch : {};
            return publicSettings(writeSettings(rest));
        },
        networkInfo: () => networkInfo(),
        // serial ports of this computer -> [{ path, label }]
        listSerialPorts: () => listSerialPorts(),
        // `exclude`: ports the suggestion must skip (the project's other outputs)
        async checkPort(port, exclude = []) {
            const r = await checkPort(port);
            if (r.free) return { free: true };
            return { free: false, message: portProblemMessage(port, r.reason), suggestedPort: await findFreePort(Number(port) + 1, exclude) };
        },
        // The renderer owns the project path; main stores it only when it came from a dialog or the OS.
        autosave(project, filePath, dirty) {
            const file = filePath && isApproved("project", filePath) ? filePath : null;
            writeFileAtomic(lastProjectFile, JSON.stringify({ path: file, project, dirty: !!dirty }));
            return true;
        },
        newFromTemplate: (name, options) => fromTemplate(name, options),
        // what other machines can read, for a project (before start) or for the running configuration
        warnings: (project) => projectWarnings(project && typeof project === "object" ? normalizeProject(project) : (engine.project || { outputs: [] })),
        async saveProject(project, saveAs, filePath) {
            if (!project || typeof project !== "object") throw new Error("No project to save");
            const known = filePath && isApproved("project", filePath) && hasProjectExtension(filePath);
            let file = !saveAs && known ? filePath : null;
            if (!file) {
                const name = `${(project.name || "project").replace(/[\\/:*?"<>|]/g, "_")}.nmeasim`;
                const res = await dialog.showSaveDialog(mainWindow, {
                    title: "Save Simulator Project",
                    defaultPath: known ? path.join(path.dirname(filePath), name) : name,
                    filters: [{ name: "NMEA Simulator Project", extensions: ["nmeasim", "json"] }]
                });
                if (res.canceled || !res.filePath) return null;
                file = approvePath("project", res.filePath);
            }
            fs.writeFileSync(file, JSON.stringify(normalizeProject(project), null, 2), { mode: 0o600 });
            try { appApi.autosave(project, file, false); } catch (_) { /* the project file itself was saved */ }
            return file;
        },
        async openProject() {
            const res = await dialog.showOpenDialog(mainWindow, {
                title: "Open Simulator Project",
                filters: [{ name: "NMEA Simulator Project", extensions: ["nmeasim", "json"] }],
                properties: ["openFile"]
            });
            if (res.canceled || !res.filePaths[0]) return null;
            return appApi.openProjectFile(approvePath("project", res.filePaths[0]));
        },
        // no side effects: the project only becomes current when the renderer applies it
        // -> { project, path, warnings, replayFileKnown }
        openProjectFile(file) {
            if (!isApproved("project", file)) throw new Error("Open project files with File → Open Project….");
            if (!hasProjectExtension(file)) throw new Error(`Not a simulator project file (.${PROJECT_EXTENSIONS.join(" / .")}): ${file}`);
            const project = readProjectFile(file);
            return { project, path: file, warnings: projectWarnings(project), replayFileKnown: !project.replay.file || replayFileApproved(project.replay.file) };
        },
        // A recorded NMEA log for replay; remembered, so a saved project can use it again after a restart.
        async pickReplayFile() {
            const res = await dialog.showOpenDialog(mainWindow, {
                title: "Choose a recorded NMEA log",
                filters: [{ name: "NMEA logs", extensions: ["nmea", "log", "txt"] }, { name: "All files", extensions: ["*"] }],
                properties: ["openFile"]
            });
            if (res.canceled || !res.filePaths[0]) return null;
            const file = path.resolve(approvePath("read", res.filePaths[0]));
            const list = (readSettings().replayFiles || []).filter((x) => x !== file);
            list.push(file);
            writeSettings({ replayFiles: list.slice(-50) });
            return file;
        },
        replayFileKnown: (file) => replayFileApproved(file),
        async saveText(defaultName, text) {
            // only a file name is suggested; the user picks the folder
            const res = await dialog.showSaveDialog(mainWindow, { defaultPath: path.basename(String(defaultName || "export.txt")) });
            if (res.canceled || !res.filePath) return null;
            fs.writeFileSync(res.filePath, String(text ?? ""));
            return approvePath("created", res.filePath);
        },
        // only the simulator's own folders
        openFolder(target) {
            const folders = { logs: logDir, data: dataDir };
            const folder = folders[target];
            if (!folder) throw new Error("Only the simulator's own folders can be opened here");
            fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
            return shell.openPath(folder);
        },
        showItem(file) {
            const known = ["project", "read", "created"].some((kind) => isApproved(kind, file));
            if (!known && !isInside(dataDir, file)) throw new Error("Only files of the simulator or files you chose can be shown");
            shell.showItemInFolder(path.resolve(file));
            return true;
        },
        openExternal(url) {
            if (!/^https:\/\//.test(url)) throw new Error("Only https links can be opened");
            return shell.openExternal(url);
        },
        // Copy buttons (the web clipboard API would need a clipboard permission)
        async copyText(text) {
            await clipboard.writeText(String(text ?? "").slice(0, 1024 * 1024));
            return true;
        }
    };

    ipcMain.handle("app", wrap((method, args) => {
        if (!Object.prototype.hasOwnProperty.call(appApi, method) || typeof appApi[method] !== "function") throw new Error(`Unknown app method ${method}`);
        return appApi[method](...(Array.isArray(args) ? args : []));
    }));

    function buildMenu() {
        const isMac = process.platform === "darwin";
        const cmd = (command) => () => send("menu", command);
        const template = [
            ...(isMac ? [{ role: "appMenu" }] : []),
            {
                label: "File",
                submenu: [
                    { label: "New Project…", accelerator: "CmdOrCtrl+N", click: cmd("new") },
                    { label: "Open Project…", accelerator: "CmdOrCtrl+O", click: cmd("open") },
                    { type: "separator" },
                    { label: "Save Project", accelerator: "CmdOrCtrl+S", click: cmd("save") },
                    { label: "Save Project As…", accelerator: "CmdOrCtrl+Shift+S", click: cmd("saveAs") },
                    { type: "separator" },
                    isMac ? { role: "close" } : { role: "quit" }
                ]
            },
            { role: "editMenu" },
            {
                label: "Simulator",
                submenu: [
                    { label: "Start", accelerator: "CmdOrCtrl+R", click: cmd("start") },
                    { label: "Stop", accelerator: "CmdOrCtrl+.", click: cmd("stop") },
                    { type: "separator" },
                    { label: "Open Monitor", accelerator: "CmdOrCtrl+M", click: cmd("monitor") }
                ]
            },
            {
                label: "View",
                submenu: [
                    // installed builds: developer tools only with NMEA_SIM_DEVTOOLS=1 (troubleshooting)
                    { role: "reload", accelerator: "CmdOrCtrl+Alt+R" }, ...(DEVTOOLS ? [{ role: "toggleDevTools" }] : []), { type: "separator" },
                    { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }
                ]
            },
            { role: "windowMenu" },
            {
                role: "help",
                submenu: [
                    { label: "Quick Start Guide", accelerator: "F1", click: cmd("help") },
                    { type: "separator" },
                    { label: "Open Log Folder", click: () => { fs.mkdirSync(logDir, { recursive: true, mode: 0o700 }); shell.openPath(logDir); } },
                    { label: "Open Data Folder", click: () => shell.openPath(dataDir) }
                ]
            }
        ];
        Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    }

    // -> { bounds, area }: saved bounds clamped to the work area of their display (or a default size),
    // and the work area the window opens on.
    function windowBounds() {
        const b = readSettings().windowBounds;
        const valid = b && ["x", "y", "width", "height"].every((k) => Number.isFinite(b[k])) && b.width > 0 && b.height > 0;
        // only restore bounds that are still visible on a connected display
        if (valid && screen.getAllDisplays().some((d) => {
            const a = d.workArea;
            return b.x < a.x + a.width - 100 && b.x + b.width > a.x + 100 && b.y >= a.y - 20 && b.y < a.y + a.height - 100;
        })) {
            const r = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };
            const area = screen.getDisplayMatching(r).workArea;
            const width = Math.min(r.width, area.width);
            const height = Math.min(r.height, area.height);
            const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
            return {
                area,
                bounds: { x: clamp(r.x, area.x, area.x + area.width - width), y: clamp(r.y, area.y, area.y + area.height - height), width, height }
            };
        }
        const area = screen.getPrimaryDisplay().workArea;
        return { area, bounds: { width: Math.min(1440, area.width), height: Math.min(920, area.height) } };
    }

    function createWindow() {
        const { bounds, area } = windowBounds();
        // small VM consoles (800x600, RDP at a low resolution): never larger than the screen
        const smallScreen = area.width < 1000 || area.height < 640;
        rendererReady = false;
        mainWindow = new BrowserWindow({
            ...bounds,
            minWidth: Math.min(1000, area.width),
            minHeight: Math.min(640, area.height),
            title: "NMEA Simulator",
            show: false,
            backgroundColor: nativeTheme.shouldUseDarkColors ? "#0b1017" : "#f4f6f9",
            webPreferences: {
                preload: path.join(__dirname, "preload.js"),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                webviewTag: false,
                spellcheck: false, // no dictionary download (see the top of this file)
                devTools: DEVTOOLS
            }
        });
        if (readSettings().maximized || smallScreen) mainWindow.maximize();
        mainWindow.once("ready-to-show", () => mainWindow.show());
        mainWindow.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
        // external links open in the browser, never inside the app
        mainWindow.webContents.setWindowOpenHandler(({ url }) => {
            if (/^https:\/\//.test(url)) shell.openExternal(url);
            return { action: "deny" };
        });
        mainWindow.webContents.on("will-navigate", (e) => e.preventDefault());
        mainWindow.webContents.on("did-start-loading", () => { rendererReady = false; }); // reload
        const saveBounds = () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const maximized = mainWindow.isMaximized();
            writeSettings(maximized ? { maximized } : { maximized, windowBounds: mainWindow.getBounds() });
        };
        mainWindow.on("close", saveBounds);
        mainWindow.on("closed", () => { mainWindow = null; rendererReady = false; });
    }

    app.whenReady().then(() => {
        hardenSession(session.defaultSession); // before the first window (also done on "session-created")
        buildMenu();
        if (!mainWindow) createWindow(); // an open-file / second-instance event may have created it already
        app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
    });

    // Runs `step` and resolves when its promise settles or after `ms`, whichever comes first (errors are ignored).
    const settleWithin = (step, ms) => {
        let timer;
        return Promise.race([
            new Promise((resolve) => resolve(step())).catch(() => {}),
            new Promise((resolve) => { timer = setTimeout(resolve, ms); })
        ]).finally(() => clearTimeout(timer));
    };
    let quitting = false;
    app.on("before-quit", async (e) => {
        if (quitting) return;
        e.preventDefault();
        quitting = true;
        // never hang on quit (that would keep the ports and the single-instance lock): hard exit as a last resort
        setTimeout(() => app.exit(0), 8000);
        await settleWithin(() => engine.stop(), 3000);
        if (logStream) logStream.end();
        app.quit();
    });

    app.on("window-all-closed", () => {
        if (process.platform !== "darwin") app.quit();
    });
}
