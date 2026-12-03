"use strict";
// Where the sentences go: a TCP server (receivers connect to the simulator), a TCP client (the simulator connects
// to a receiver) or UDP datagrams (one sentence per datagram, to one address or as a broadcast).
// NMEA 0183 has no login and no encryption, so anything that reaches a port can read the data. Every output
// only sends: whatever a peer sends back is discarded.
const net = require("net");
const dgram = require("dgram");
const { EventEmitter } = require("events");

const OUTPUT_TYPES = ["tcp-server", "tcp-client", "udp"];
const DEFAULT_PORT = 10110; // registered port for NMEA 0183 over IP
const MAX_CLIENTS = 50;
const MAX_BUFFERED = 1024 * 1024; // a receiver that stopped reading is disconnected at this backlog
const RECONNECT_MS = 3000;

const validPort = (p, fallback = DEFAULT_PORT) => (Number.isInteger(Number(p)) && Number(p) >= 1 && Number(p) <= 65535 ? Number(p) : fallback);
const cleanHost = (h, fallback) => {
    const s = String(h || "").trim();
    return s && s.length <= 253 && /^[A-Za-z0-9.:_-]+$/.test(s) ? s : fallback;
};

let nextId = 1;
const newOutputId = () => `out-${Date.now().toString(36)}-${nextId++}`;

function normalizeOutput(o, sentenceIds = []) {
    const src = o && typeof o === "object" ? o : {};
    const type = OUTPUT_TYPES.includes(src.type) ? src.type : "tcp-server";
    const known = new Set([...sentenceIds, "AIS", "CUSTOM"]);
    return {
        id: typeof src.id === "string" && src.id ? src.id.slice(0, 64) : newOutputId(),
        name: String(src.name || { "tcp-server": "TCP server", "tcp-client": "TCP client", udp: "UDP" }[type]).slice(0, 60),
        type,
        enabled: src.enabled !== false,
        port: validPort(src.port),
        // tcp-server: "localhost" (this computer only) or "all" (every network interface)
        listen: src.listen === "all" ? "all" : "localhost",
        // tcp-client / udp: where to send
        host: cleanHost(src.host, type === "udp" ? "127.0.0.1" : "127.0.0.1"),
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
            lines: this.lines, bytes: this.bytes, clients: this.clientList(), address: this.address()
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

function createOutput(config) {
    if (config.type === "tcp-client") return new TcpClientOutput(config);
    if (config.type === "udp") return new UdpOutput(config);
    return new TcpServerOutput(config);
}

module.exports = { createOutput, normalizeOutput, newOutputId, isBroadcastAddress, OUTPUT_TYPES, DEFAULT_PORT, MAX_CLIENTS };
