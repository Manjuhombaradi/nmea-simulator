"use strict";
// Network helpers: local addresses to show to the user and TCP port availability checks.
const os = require("os");
const net = require("net");

function localIPv4Addresses() {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) {
        for (const i of list || []) {
            if (i.family === "IPv4" && !i.internal && !i.address.startsWith("169.254.")) out.push(i.address);
        }
    }
    return [...new Set(out)];
}

// IPv4 broadcast address of every network interface, e.g. 192.168.1.255 (for UDP outputs)
function broadcastAddresses() {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) {
        for (const i of list || []) {
            if (i.family !== "IPv4" || i.internal || i.address.startsWith("169.254.") || !i.netmask) continue;
            const ip = i.address.split(".").map(Number), mask = i.netmask.split(".").map(Number);
            out.push(ip.map((b, k) => (b & mask[k]) | (~mask[k] & 255)).join("."));
        }
    }
    return [...new Set(out)];
}

function networkInfo() {
    return { hostname: os.hostname(), addresses: localIPv4Addresses(), broadcast: broadcastAddresses(), platform: process.platform };
}

// Test-binds one address; resolves to null when the bind worked, otherwise to the error code.
function probe(port, host) {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.once("error", (err) => resolve(err.code || err.message));
        srv.once("listening", () => srv.close(() => resolve(null)));
        srv.listen(port, host);
    });
}

/** Resolves to { free: boolean, reason?: "in-use" | "permission" | "invalid" | string }. */
async function checkPort(port) {
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return { free: false, reason: "invalid" };
    // every address a TCP server output may bind: macOS allows a wildcard bind while another program holds 127.0.0.1
    for (const host of ["0.0.0.0", "127.0.0.1"]) {
        const code = await probe(p, host);
        if (code === "EADDRINUSE") return { free: false, reason: "in-use" };
        if (code === "EACCES") return { free: false, reason: "permission" };
    }
    return { free: true };
}

async function findFreePort(start, exclude = []) {
    const skip = new Set((Array.isArray(exclude) ? exclude : []).map(Number));
    for (let p = Math.max(1024, Number(start) || 10110); p < 65535; p++) {
        if (skip.has(p)) continue;
        if ((await checkPort(p)).free) return p;
    }
    return null;
}

function portProblemMessage(port, reason) {
    if (reason === "in-use") return `Port ${port} is already in use by another program (maybe another NMEA source or a second copy of this simulator).`;
    if (reason === "permission") return `Port ${port} needs administrator/root rights on this system. Use a port above 1024 (the usual NMEA port is 10110).`;
    if (reason === "invalid") return `"${port}" is not a valid TCP port (1-65535).`;
    return `Port ${port} cannot be opened (${reason}).`;
}

module.exports = { localIPv4Addresses, broadcastAddresses, networkInfo, checkPort, findFreePort, portProblemMessage };
