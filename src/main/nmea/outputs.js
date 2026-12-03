"use strict";
// Where the sentences go: a TCP server (receivers connect to the simulator), a TCP client (the simulator connects
// to a receiver), UDP datagrams (one sentence per datagram, to one address or as a broadcast) or a serial port
// (COM port / USB adapter, the classic NMEA 0183 wiring).
// NMEA 0183 has no login and no encryption, so anything that reaches a port can read the data. Every output
// only sends: whatever a peer sends back is discarded.
const net = require("net");
const dgram = require("dgram");
const { EventEmitter } = require("events");

const OUTPUT_TYPES = ["tcp-server", "tcp-client", "udp", "serial"];
const BAUD_RATES = [4800, 9600, 19200, 38400, 57600, 115200]; // 4800 is the NMEA 0183 standard, 38400 the usual AIS rate
const DEFAULT_PORT = 10110; // registered port for NMEA 0183 over IP
const MAX_CLIENTS = 50;
const MAX_BUFFERED = 1024 * 1024; // a receiver that stopped reading is disconnected at this backlog
const RECONNECT_MS = 3000;

const validPort = (p, fallback = DEFAULT_PORT) => (Number.isInteger(Number(p)) && Number(p) >= 1 && Number(p) <= 65535 ? Number(p) : fallback);
const cleanHost = (h, fallback) => {
    const s = String(h || "").trim();
    return s && s.length <= 253 && /^[A-Za-z0-9.:_-]+$/.test(s) ? s : fallback;
};

// A serial device name: COM3 on Windows, /dev/ttyUSB0, /dev/cu.usbserial-1410, /dev/serial/by-id/… elsewhere.
// Nothing else is opened, whatever a project file says.
function cleanSerialPath(p) {
    const s = String(p || "").trim();
    if (/^(\\\\\.\\)?COM\d{1,3}$/i.test(s)) return s.toUpperCase().replace(/^.*COM/, "COM");
    if (/^\/dev\/(tty|cu\.|serial\/|pts\/|rfcomm)[A-Za-z0-9._:\/+-]*$/.test(s) && !s.includes("..") && s.length <= 255) return s;
    return "";
}

// The serial port library is the only native part of the simulator. It is loaded when a serial output starts, so
// everything else also runs where it is not installed (headless from a plain checkout, the Docker image).
let serialLib = null;
function loadSerial() {
    if (serialLib) return serialLib;
    try {
        const { SerialPortStream } = require("@serialport/stream");
        const { autoDetect } = require("@serialport/bindings-cpp");
        serialLib = { SerialPortStream, binding: autoDetect() };
    } catch (err) {
        throw new Error(`Serial ports are not available here (${String(err.message).split("\n")[0]}). Run "npm install", or use the installed application.`);
    }
    return serialLib;
}
/** Serial ports of this computer -> [{ path, label }] */
async function listSerialPorts() {
    const ports = await loadSerial().binding.list();
    return ports.map((p) => ({ path: p.path, label: [p.friendlyName || p.manufacturer, p.serialNumber].filter(Boolean).join(" · ") }))
        .filter((p) => cleanSerialPath(p.path));
}

let nextId = 1;
const newOutputId = () => `out-${Date.now().toString(36)}-${nextId++}`;

function normalizeOutput(o, sentenceIds = []) {
    const src = o && typeof o === "object" ? o : {};
    const type = OUTPUT_TYPES.includes(src.type) ? src.type : "tcp-server";
    const known = new Set([...sentenceIds, "AIS", "CUSTOM"]);
    return {
        id: typeof src.id === "string" && src.id ? src.id.slice(0, 64) : newOutputId(),
        name: String(src.name || { "tcp-server": "TCP server", "tcp-client": "TCP client", udp: "UDP", serial: "Serial port" }[type]).slice(0, 60),
        type,
        enabled: src.enabled !== false,
        port: validPort(src.port),
        // tcp-server: "localhost" (this computer only) or "all" (every network interface)
        listen: src.listen === "all" ? "all" : "localhost",
        // tcp-client / udp: where to send
        host: cleanHost(src.host, type === "udp" ? "127.0.0.1" : "127.0.0.1"),
        // serial: device name and speed (8 data bits, no parity, 1 stop bit, as NMEA 0183 defines)
        path: cleanSerialPath(src.path),
        baudRate: BAUD_RATES.includes(Number(src.baudRate)) ? Number(src.baudRate) : 4800,
        // sentence types this output carries; empty = everything
        filter: (Array.isArray(src.filter) ? src.filter : []).map(String).filter((x) => known.has(x))
    };
}

// True for addresses that reach more than one host (the socket then needs the broadcast permission).
function isBroadcastAddress(host) {
    return host === "255.255.255.255" || /\.255$/.test(host);
}

class Output extends EventEmitter {
    constructor(config) {
        super();
        this.config = config;
        this.state = "stopped"; // stopped | starting | running | error
        this.error = null;
        this.lines = 0;
        this.bytes = 0;
        this.clients = new Set();
        this.closed = false;
    }
    setState(state, error = null) {
        this.state = state;
        this.error = error;
        this.emit("change");
    }
    log(level, message) { this.emit("log", level, `${this.config.name}: ${message}`); }
    accepts(kind) { return !this.config.filter.length || this.config.filter.includes(kind); }
    status() {
        return {
            id: this.config.id, name: this.config.name, type: this.config.type, state: this.state, error: this.error,
            lines: this.lines, bytes: this.bytes, clients: this.clientList(), address: this.address(), skipped: this.skipped || 0
        };
    }
    clientList() { return []; }
}

class TcpServerOutput extends Output {
    address() { return `${this.config.listen === "all" ? "all interfaces" : "this computer only"}, TCP port ${this.config.port}`; }
    clientList() { return [...this.clients].map((s) => `${s.remoteAddress}:${s.remotePort}`); }
    start() {
        return new Promise((resolve) => {
            this.setState("starting");
            this.servers = [];
            const onConnection = (socket) => {
                if (this.clients.size >= MAX_CLIENTS) { socket.destroy(); return; }
                socket.setNoDelay(true);
                socket.setKeepAlive(true, 30000);
                this.clients.add(socket);
                const who = `${socket.remoteAddress}:${socket.remotePort}`;
                this.log("info", `receiver connected from ${who}`);
                socket.on("data", () => { /* input is discarded */ });
                socket.on("error", () => { /* closed below */ });
                socket.on("close", () => {
                    if (this.clients.delete(socket)) this.log("info", `receiver ${who} disconnected`);
                    this.emit("change");
                });
                this.emit("change");
            };
            // "this computer only" listens on both loopback addresses: some programs resolve "localhost" to ::1 first
            const hosts = this.config.listen === "all" ? ["0.0.0.0"] : ["127.0.0.1", "::1"];
            let pending = hosts.length, failed = null;
            const done = () => {
                if (--pending) return;
                if (failed) {
                    this.closeServers().then(() => { this.setState("error", failed.message); resolve(); });
                    return;
                }
                this.setState("running");
                resolve();
            };
            for (const host of hosts) {
                const srv = net.createServer(onConnection);
                srv.once("error", (err) => {
                    // a computer without IPv6 has no ::1: IPv4 loopback alone is enough
                    if (host !== "::1") {
                        failed = { host, message: err.code === "EADDRINUSE" ? `Port ${this.config.port} is already in use by another program` : err.code === "EACCES" ? `Port ${this.config.port} needs administrator rights; use a port above 1024` : err.message };
                    }
                    done();
                });
                srv.listen({ port: this.config.port, host, ipv6Only: host === "::1" }, () => {
                    this.servers.push(srv);
                    srv.on("error", (err) => this.log("error", err.message));
                    done();
                });
            }
        });
    }
    send(data) {
        for (const socket of this.clients) {
            if (socket.writableLength > MAX_BUFFERED) {
                this.log("warn", `receiver ${socket.remoteAddress} does not read the data and was disconnected`);
                socket.destroy();
                continue;
            }
            socket.write(data);
        }
    }
    closeServers() {
        for (const socket of this.clients) socket.destroy();
        this.clients.clear();
        const servers = this.servers || [];
        this.servers = [];
        return Promise.all(servers.map((srv) => new Promise((resolve) => srv.close(() => resolve()))));
    }
    stop() {
        return this.closeServers().then(() => { this.setState("stopped"); });
    }
}

class TcpClientOutput extends Output {
    address() { return `to ${this.config.host}, TCP port ${this.config.port}`; }
    clientList() { return this.socket && this.connected ? [`${this.config.host}:${this.config.port}`] : []; }
    start() {
        this.closed = false;
        this.connect();
        return Promise.resolve();
    }
    connect() {
        if (this.closed) return;
        this.setState("starting");
        const socket = net.connect({ host: this.config.host, port: this.config.port });
        this.socket = socket;
        this.connected = false;
        socket.setNoDelay(true);
        socket.on("connect", () => {
            this.connected = true;
            this.log("info", `connected to ${this.config.host}:${this.config.port}`);
            this.setState("running");
        });
        socket.on("data", () => { /* input is discarded */ });
        socket.on("error", (err) => { this.lastError = err.code === "ECONNREFUSED" ? `Nothing listens on ${this.config.host}:${this.config.port}` : err.message; });
        socket.on("close", () => {
            if (this.socket !== socket) return;
            const was = this.connected;
            this.connected = false;
            this.socket = null;
            if (this.closed) return;
            if (was) this.log("warn", `connection to ${this.config.host}:${this.config.port} closed; trying again`);
            this.setState("error", `${this.lastError || "Connection closed"} — trying again every ${RECONNECT_MS / 1000} s`);
            this.timer = setTimeout(() => this.connect(), RECONNECT_MS);
        });
    }
    send(data) {
        if (!this.socket || !this.connected) return false;
        if (this.socket.writableLength > MAX_BUFFERED) { this.socket.destroy(); return false; }
        this.socket.write(data);
        return true;
    }
    stop() {
        this.closed = true;
        clearTimeout(this.timer);
        if (this.socket) this.socket.destroy();
        this.socket = null;
        this.connected = false;
        this.setState("stopped");
        return Promise.resolve();
    }
}

class UdpOutput extends Output {
    address() { return `to ${this.config.host}, UDP port ${this.config.port}${isBroadcastAddress(this.config.host) ? " (broadcast)" : ""}`; }
    start() {
        return new Promise((resolve) => {
            this.setState("starting");
            const socket = dgram.createSocket({ type: net.isIPv6(this.config.host) ? "udp6" : "udp4" });
            this.socket = socket;
            socket.on("error", (err) => {
                if (this.state === "starting") { this.setState("error", err.message); resolve(); } else this.log("error", err.message);
            });
            socket.on("message", () => { /* input is discarded */ });
            socket.bind(0, () => {
                try {
                    if (isBroadcastAddress(this.config.host)) socket.setBroadcast(true);
                    this.setState("running");
                } catch (err) {
                    this.setState("error", err.message);
                }
                resolve();
            });
        });
    }
    // one sentence per datagram
    send(_data, lines) {
        if (!this.socket || this.state !== "running") return false;
        for (const line of lines) {
            this.socket.send(line, this.config.port, this.config.host, (err) => {
                if (err && this.lastSendError !== err.message) {
                    this.lastSendError = err.message;
                    this.log("warn", `cannot send to ${this.config.host}:${this.config.port} (${err.message})`);
                }
            });
        }
        return true;
    }
    stop() {
        const socket = this.socket;
        this.socket = null;
        return new Promise((resolve) => {
            if (!socket) return resolve();
            try { socket.close(() => resolve()); } catch (_) { resolve(); }
        }).then(() => { this.setState("stopped"); });
    }
}

// A serial line is slow: at 4800 baud about 480 characters, six to eight sentences, fit into one second. When more
// is asked for, whole sentences are skipped (never cut) and counted, so the receiver always gets current data.
class SerialOutput extends Output {
    address() { return `${this.config.path || "no port chosen"}, ${this.config.baudRate} baud`; }
    clientList() { return this.port && this.port.isOpen ? [this.config.path] : []; }
    start() {
        this.closed = false;
        this.skipped = 0;
        return this.open();
    }
    open() {
        return new Promise((resolve) => {
            if (this.closed) return resolve();
            this.setState("starting");
            if (!this.config.path) { this.setState("error", "Choose a serial port for this output"); return resolve(); }
            let lib;
            try { lib = loadSerial(); } catch (err) { this.setState("error", err.message); return resolve(); }
            const port = new lib.SerialPortStream({ binding: lib.binding, path: this.config.path, baudRate: this.config.baudRate, dataBits: 8, parity: "none", stopBits: 1, autoOpen: false });
            this.port = port;
            port.on("data", () => { /* input is discarded */ });
            port.on("error", (err) => { this.lastError = err.message; });
            port.on("close", () => {
                if (this.port !== port || this.closed) return;
                this.port = null;
                this.log("warn", `${this.config.path} was closed or unplugged; trying again`);
                this.retry("The port was closed or unplugged");
            });
            port.open((err) => {
                if (this.closed) { if (!err) port.close(() => {}); return resolve(); }
                if (err) {
                    this.port = null;
                    const busy = /busy|access denied|EBUSY|EACCES|Resource temporarily unavailable/i.test(err.message);
                    const missing = /No such file|cannot find|ENOENT|File not found/i.test(err.message);
                    this.retry(missing ? `${this.config.path} does not exist (adapter unplugged?)` : busy ? `${this.config.path} is used by another program or needs permission` : err.message);
                } else {
                    this.log("info", `opened ${this.config.path} at ${this.config.baudRate} baud`);
                    this.setState("running");
                }
                resolve();
            });
        });
    }
    retry(message) {
        this.setState("error", `${message} — trying again every ${RECONNECT_MS / 1000} s`);
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.open(), RECONNECT_MS);
    }
    send(_data, lines) {
        if (!this.port || !this.port.isOpen) return false;
        // The simulator paces itself: a budget of characters that refills at the line speed (10 bits per character)
        // and holds at most one second. Operating systems buffer serial output for many seconds, so waiting for
        // the driver to push back would deliver old positions.
        const perSecond = this.config.baudRate / 10;
        const now = Date.now();
        this.budget = Math.min(perSecond, (this.budget === undefined ? perSecond : this.budget) + ((now - (this.budgetTime || now)) / 1000) * perSecond);
        this.budgetTime = now;
        let sent = 0;
        for (const line of lines) {
            if (line.length > this.budget) { this.skipped++; continue; }
            this.budget -= line.length;
            this.port.write(line);
            sent++;
            this.bytes += line.length;
        }
        this.lines += sent;
        if (sent < lines.length && !this.warned) {
            this.warned = true;
            this.log("warn", `${this.config.baudRate} baud is too slow for everything that is sent: sentences are being skipped. Send fewer sentence types, lower their rates or use a higher speed.`);
        }
        return null; // counted here, sentence by sentence
    }
    stop() {
        this.closed = true;
        clearTimeout(this.timer);
        const port = this.port;
        this.port = null;
        return new Promise((resolve) => {
            if (!port || !port.isOpen) return resolve();
            port.close(() => resolve());
        }).then(() => { this.setState("stopped"); });
    }
}

function createOutput(config) {
    if (config.type === "serial") return new SerialOutput(config);
    if (config.type === "tcp-client") return new TcpClientOutput(config);
    if (config.type === "udp") return new UdpOutput(config);
    return new TcpServerOutput(config);
}

module.exports = { createOutput, normalizeOutput, newOutputId, isBroadcastAddress, listSerialPorts, cleanSerialPath, OUTPUT_TYPES, BAUD_RATES, DEFAULT_PORT, MAX_CLIENTS };
