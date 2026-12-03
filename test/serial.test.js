"use strict";
// Serial output against a pseudo terminal (a virtual serial port) opened by test/pty.py.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { NmeaEngine } = require("../src/main/nmeaEngine");
const { fromTemplate, normalizeProject } = require("../src/main/project");
const { cleanSerialPath } = require("../src/main/nmea/outputs");
const { isValidSentence } = require("../src/main/nmea/sentences");
const { parseArgs, buildProject } = require("../src/main/headless");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const python = ["python3", "python"].find((cmd) => spawnSync(cmd, ["--version"]).status === 0);
let library = true;
try { require("@serialport/bindings-cpp"); } catch (_) { library = false; }
const skip = process.platform === "win32" ? "no pseudo terminals on Windows" : !python ? "needs python3 for the virtual port" : !library ? "serial library not installed" : false;

// -> { device, read(): text received so far, close() }
function virtualPort() {
    return new Promise((resolve, reject) => {
        const child = spawn(python, [path.join(__dirname, "pty.py")]);
        let out = "", device = null;
        child.on("error", reject);
        child.stdout.on("data", (d) => {
            out += d;
            if (!device && out.includes("\n")) {
                device = out.slice(0, out.indexOf("\n")).trim();
                out = out.slice(out.indexOf("\n") + 1);
                resolve({ device, read: () => out, close: () => child.kill() });
            }
        });
    });
}

test("serial device names: only real serial devices are accepted", () => {
    assert.equal(cleanSerialPath("com12"), "COM12");
    assert.equal(cleanSerialPath("\\\\.\\COM7"), "COM7");
    assert.equal(cleanSerialPath("/dev/ttyUSB0"), "/dev/ttyUSB0");
    assert.equal(cleanSerialPath("/dev/cu.usbserial-1410"), "/dev/cu.usbserial-1410");
    for (const bad of ["/dev/disk0", "/etc/passwd", "/dev/tty/../sda", "notes.txt", "COM", "/dev/ttyUSB0; rm -rf /"]) assert.equal(cleanSerialPath(bad), "", bad);
    const p = normalizeProject({ ...fromTemplate("demo"), outputs: [{ type: "serial", path: "/etc/passwd", baudRate: 1234 }] });
    assert.deepEqual([p.outputs[0].type, p.outputs[0].path, p.outputs[0].baudRate], ["serial", "", 4800]);
    const o = buildProject(parseArgs(["--serial", "/dev/ttyUSB0:38400", "--no-tcp-server"], {}, false), {}).outputs.at(-1);
    assert.deepEqual([o.type, o.path, o.baudRate], ["serial", "/dev/ttyUSB0", 38400]);
    assert.throws(() => buildProject(parseArgs(["--serial", "/etc/passwd"], {}, false), {}));
    assert.throws(() => buildProject(parseArgs(["--serial", "COM3:1234"], {}, false), {}));
});

test("serial output sends valid sentences, with a filter", { skip }, async () => {
    const port = await virtualPort();
    const project = fromTemplate("demo");
    project.outputs = [{ id: "s", type: "serial", name: "Serial", path: port.device, baudRate: 38400, enabled: true, filter: ["GGA", "RMC", "DBT"] }];
    const engine = new NmeaEngine();
    await engine.start(project);
    await sleep(2500);
    const st = engine.getStatus().outputs[0];
    await engine.stop();
    const lines = port.read().split("\r\n").filter(Boolean);
    port.close();
    assert.equal(st.state, "running");
    assert.ok(lines.length >= 6, `received ${lines.length}`);
    for (const l of lines) { assert.ok(isValidSentence(l), l); assert.match(l, /^\$(GPGGA|GPRMC|SDDBT),/); }
    assert.equal(st.lines, lines.length);
    assert.equal(st.skipped, 0);
});

test("a slow serial port skips whole sentences instead of falling behind", { skip }, async () => {
    const port = await virtualPort();
    const project = fromTemplate("ais", { count: 200 }); // far more than 4800 baud can carry
    for (const s of project.sentences) { s.enabled = true; s.interval = 100; }
    project.ais.interval = 1000;
    project.outputs = [{ id: "s", type: "serial", name: "Serial", path: port.device, baudRate: 4800, enabled: true }];
    const engine = new NmeaEngine();
    const logs = [];
    engine.on("log", (l) => logs.push(l.message));
    await engine.start(project);
    await sleep(3000);
    const st = engine.getStatus().outputs[0];
    await engine.stop();
    await sleep(300);
    const text = port.read();
    port.close();
    assert.ok(st.skipped > 100, `skipped ${st.skipped}`);
    assert.ok(logs.some((m) => m.includes("too slow")));
    // nothing is cut in the middle: every complete line is a valid sentence
    const lines = text.split("\r\n");
    lines.pop();
    assert.ok(lines.length > 5);
    for (const l of lines) assert.ok(isValidSentence(l), l);
});

test("a serial port that does not exist is reported and retried, other outputs keep working", { skip: !library && "serial library not installed" }, async () => {
    const project = fromTemplate("demo");
    project.outputs = [
        { id: "t", type: "tcp-server", name: "TCP", port: 48900 + (process.pid % 90), listen: "localhost", enabled: true },
        { id: "s", type: "serial", name: "Serial", path: process.platform === "win32" ? "COM250" : "/dev/ttyNOPE99", baudRate: 4800, enabled: true }
    ];
    const engine = new NmeaEngine();
    await engine.start(project);
    await sleep(300);
    const st = engine.getStatus();
    await engine.stop();
    assert.equal(st.state, "running");
    assert.equal(st.outputs.find((o) => o.id === "t").state, "running");
    const serial = st.outputs.find((o) => o.id === "s");
    assert.equal(serial.state, "error");
    assert.match(serial.error, /trying again/);
});

test("serial output never sends faster than the line speed", { skip }, async () => {
    const port = await virtualPort();
    const project = fromTemplate("demo"); // about 650 characters per second, more than 4800 baud (480) carries
    project.outputs = [{ id: "s", type: "serial", name: "Serial", path: port.device, baudRate: 4800, enabled: true }];
    const engine = new NmeaEngine();
    await engine.start(project);
    await sleep(5000);
    const st = engine.getStatus().outputs[0];
    await engine.stop();
    await sleep(200);
    const received = port.read().length;
    port.close();
    assert.ok(st.skipped > 0, "some sentences were skipped");
    // one second of budget at the start plus five seconds of refill
    assert.ok(received <= 480 * 6.2 && received >= 480 * 4, `received ${received} characters in 5 s`);
});
