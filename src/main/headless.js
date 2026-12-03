"use strict";
// Headless runner: the simulator without a window (server VM, CI, Docker). Shared by src/cli.js and `--headless`.
const fs = require("fs");
const path = require("path");
const { NmeaEngine, projectWarnings } = require("./nmeaEngine");
const { fromTemplate, readProjectFile, normalizeProject } = require("./project");
const { normalizeOutput, DEFAULT_PORT } = require("./nmea/outputs");
const { localIPv4Addresses } = require("./network");

const HELP = `NMEA Simulator - headless mode

Usage: node src/cli.js [options] [project.nmeasim]          (npm run headless -- [options])
       <installed app> --headless [options] [project.nmeasim]

Options (environment variable in brackets):
  --project <file>      Project file saved from the desktop app (.nmeasim / .json)        [NMEA_PROJECT]
                        A single *.nmeasim / *.json argument works the same way
  --template <name>     demo | gps | ais | empty, used when no project is given           [NMEA_TEMPLATE]
  --targets <n>         Ships in the ais template (1-200, default 30)                     [NMEA_TARGETS]
  --port <n>            TCP port receivers connect to (default: from project, ${DEFAULT_PORT})       [NMEA_PORT]
  --listen <where>      localhost (default: this computer only) | all (every interface)   [NMEA_LISTEN]
  --udp <host:port>     Also send every sentence as UDP datagrams, e.g. 192.168.1.255:${DEFAULT_PORT}  [NMEA_UDP]
  --connect <host:port> Also connect to a receiver that listens on a TCP port             [NMEA_CONNECT]
  --serial <port[:baud]> Also send to a serial port, e.g. COM3 or /dev/ttyUSB0:38400       [NMEA_SERIAL]
                        (4800 baud unless given; needs "npm install" when run from source)
  --no-tcp-server       Do not open the TCP server (use with --udp, --connect or --serial) [NMEA_NO_TCP_SERVER=1]
  --replay <file>       Play a recorded NMEA log instead of the simulated vessel          [NMEA_REPLAY]
  --speed <x>           Replay speed, 0.1 to 100 (default 1)                              [NMEA_SPEED]
  --no-loop             Stop sending at the end of the log instead of starting over
  --print               Also print every sentence on the console                          [NMEA_PRINT=1]
  --help, --version

NMEA 0183 has no login and no encryption. With "--listen all", "--udp" or "--connect" to another machine,
anyone on that network can read the data. See SECURITY.md.`;

function parseArgs(argv, env, allowUnknown) {
    const o = {
        project: env.NMEA_PROJECT || null, template: env.NMEA_TEMPLATE || "demo", targets: env.NMEA_TARGETS || null,
        port: env.NMEA_PORT || null, listen: env.NMEA_LISTEN || null, udp: env.NMEA_UDP || null, connect: env.NMEA_CONNECT || null, serial: env.NMEA_SERIAL || null,
        noTcpServer: env.NMEA_NO_TCP_SERVER === "1", replay: env.NMEA_REPLAY || null, speed: env.NMEA_SPEED || null,
        loop: true, print: env.NMEA_PRINT === "1", help: false, version: false
    };
    const withValue = { "--project": "project", "--template": "template", "--targets": "targets", "--port": "port", "--listen": "listen", "--udp": "udp", "--connect": "connect", "--serial": "serial", "--replay": "replay", "--speed": "speed" };
    for (let i = 0; i < argv.length; i++) {
        let a = argv[i];
        let inline = null;
        if (a.startsWith("--") && a.includes("=")) { inline = a.slice(a.indexOf("=") + 1); a = a.slice(0, a.indexOf("=")); }
        if (withValue[a]) {
            const v = inline !== null ? inline : argv[++i];
            if (v === undefined || v === "") throw new Error(`Option ${a} needs a value`);
            o[withValue[a]] = v;
        } else if (a === "--no-tcp-server") o.noTcpServer = true;
        else if (a === "--no-loop") o.loop = false;
        else if (a === "--print") o.print = true;
        else if (a === "--help" || a === "-h") o.help = true;
        else if (a === "--version" || a === "-v") o.version = true;
        else if (a === "--headless" || a === "--no-sandbox") continue; // for the installed app's Linux launcher, which passes every argument on
        else if (!a.startsWith("-") && /\.(nmeasim|json)$/i.test(a)) o.project = a;
        else if (!allowUnknown) throw new Error(`Unknown option ${a} (see --help)`);
    }
    return o;
}

// "host:port" or "[v6]:port" -> { host, port }
function hostPort(text, option) {
    const m = /^\[?([A-Za-z0-9.:_-]+?)\]?:(\d{1,5})$/.exec(String(text).trim());
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) throw new Error(`${option} needs host:port, e.g. 192.168.1.20:${DEFAULT_PORT}`);
    return { host: m[1], port: Number(m[2]) };
}

function buildProject(o, env) {
    let project;
    if (o.project) project = readProjectFile(path.resolve(o.project));
    else {
        if (!["demo", "gps", "ais", "empty"].includes(o.template)) throw new Error(`Unknown template "${o.template}" (demo, gps, ais, empty)`);
        project = fromTemplate(o.template, { count: o.targets ? Number(o.targets) : undefined });
    }
    if (o.listen && !["all", "localhost"].includes(o.listen)) throw new Error("--listen needs all or localhost");
    if (o.port !== null && !(Number.isInteger(Number(o.port)) && Number(o.port) >= 1 && Number(o.port) <= 65535)) throw new Error(`"${o.port}" is not a valid TCP port (1-65535)`);
    // inside a container "this computer only" would be the container itself: nothing could connect
    const listen = o.listen || (env.NMEA_IN_CONTAINER === "1" ? "all" : null);
    let servers = project.outputs.filter((x) => x.type === "tcp-server");
    if (o.noTcpServer) {
        project.outputs = project.outputs.filter((x) => x.type !== "tcp-server");
    } else {
        if (!servers.length && (o.port !== null || !o.project)) {
            project.outputs.unshift(normalizeOutput({ type: "tcp-server", name: "TCP server", port: DEFAULT_PORT }));
            servers = [project.outputs[0]];
        }
        if (servers[0]) {
            if (o.port !== null) { servers[0].port = Number(o.port); servers[0].enabled = true; }
            if (listen) servers.forEach((s) => { s.listen = listen; });
        }
    }
    if (o.udp) project.outputs.push(normalizeOutput({ type: "udp", name: "UDP", ...hostPort(o.udp, "--udp") }));
    if (o.connect) project.outputs.push(normalizeOutput({ type: "tcp-client", name: "TCP client", ...hostPort(o.connect, "--connect") }));
    if (o.serial) {
        const m = /^(.*?)(?::(\d+))?$/.exec(String(o.serial).trim());
        const out = normalizeOutput({ type: "serial", name: "Serial port", path: m[1], baudRate: m[2] ? Number(m[2]) : 4800 });
        if (!out.path) throw new Error(`--serial needs a port such as COM3 or /dev/ttyUSB0 (got "${m[1]}")`);
        if (m[2] && out.baudRate !== Number(m[2])) throw new Error(`--serial: ${m[2]} baud is not supported (4800, 9600, 19200, 38400, 57600, 115200)`);
        project.outputs.push(out);
    }
    if (o.replay) {
        const speed = o.speed === null ? 1 : Number(o.speed);
        if (!(speed >= 0.1 && speed <= 100)) throw new Error("--speed needs a number from 0.1 to 100");
        project.replay = { ...project.replay, enabled: true, file: path.resolve(o.replay), speed, loop: o.loop };
    }
    return normalizeProject(project);
}

/**
 * Runs until SIGINT / SIGTERM. options: { write(line), onExit(code), allowUnknown, version }
 */
async function runHeadless(argv, options = {}) {
    const write = options.write || ((line) => console.log(line));
    const exit = options.onExit || ((code) => process.exit(code));
    const env = process.env;
    const o = parseArgs(argv, env, options.allowUnknown);
    if (o.help) { write(HELP); return exit(0); }
    if (o.version) { write(require("../../package.json").version); return exit(0); }
    const project = buildProject(o, env);
    const engine = new NmeaEngine();
    engine.on("log", (l) => write(`${l.time} ${l.level.toUpperCase().padEnd(5)} ${l.message}`));
    if (o.print) {
        engine.setMonitor(true);
        engine.on("lines", (batch) => { for (const l of batch) write(l.line); });
    }
    write(`NMEA Simulator (headless) - project "${project.name}"${o.project ? ` from ${path.resolve(o.project)}` : ` from template "${o.template}"`}`);
    await engine.start(project);

    const status = engine.getStatus();
    const servers = project.outputs.filter((x) => x.enabled && x.type === "tcp-server");
    if (servers.length) {
        write("");
        write("Connect your NMEA receiver (chart plotter, OpenCPN, your own program) to:");
        for (const s of servers) {
            const failed = status.outputs.find((x) => x.id === s.id && x.state === "error");
            if (failed) { write(`   TCP port ${s.port}: NOT AVAILABLE - ${failed.error}`); continue; }
            if (env.NMEA_IN_CONTAINER === "1") {
                write(`   TCP  <address of the Docker host>:<published port>   (port ${s.port} inside the container)`);
                continue;
            }
            write(`   TCP  localhost:${s.port}${s.listen === "all" ? "" : "   (this computer only; --listen all opens it to the network)"}`);
            if (s.listen === "all") for (const ip of localIPv4Addresses()) write(`   TCP  ${ip}:${s.port}`);
        }
    }
    const warnings = projectWarnings(project);
    if (warnings.length) {
        write("");
        write("Security notes:");
        for (const w of warnings) write(`  - ${w}`);
    }
    write("Press Ctrl+C to stop.");
    write("");

    // liveness file for container health checks: touched while the engine keeps sending
    const healthFile = env.NMEA_HEALTH_FILE || null;
    let healthTimer = null;
    if (healthFile) {
        const touch = () => {
            if (engine.state !== "running") return;
            try { fs.writeFileSync(healthFile, `${engine.totalLines}\n`); } catch (_) { /* health check then reports unhealthy */ }
        };
        touch();
        healthTimer = setInterval(touch, 10000);
    }

    let stopping = false;
    const shutdown = async (signal) => {
        if (stopping) return;
        stopping = true;
        write(`${signal} received - stopping`);
        clearInterval(healthTimer);
        setTimeout(() => exit(0), 5000).unref();
        try { await engine.stop(); } catch (_) { /* exiting anyway */ }
        exit(0);
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    return engine;
}

module.exports = { runHeadless, parseArgs, buildProject, HELP };
