"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");
const dgram = require("dgram");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { NmeaEngine, loadReplay, projectWarnings } = require("../src/main/nmeaEngine");
const { fromTemplate, normalizeProject } = require("../src/main/project");
const { parseArgs, buildProject } = require("../src/main/headless");
const { isValidSentence } = require("../src/main/nmea/sentences");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextPort = 48600 + (process.pid % 300) * 4;
const port = () => nextPort++;

// collects complete lines from a TCP connection
function receiver(p, host = "127.0.0.1") {
    const lines = [];
    let buf = "";
    const socket = net.connect(p, host);
    socket.on("error", () => {});
    socket.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\r\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 2); }
    });
    return { lines, socket, close: () => socket.destroy() };
}
const project = (p, patch) => {
    const out = fromTemplate("demo");
    out.outputs = [{ id: "tcp", type: "tcp-server", name: "TCP", port: p, listen: "localhost", enabled: true }];
    return patch ? (patch(out), out) : out;
};

test("TCP server: valid sentences at the configured rates, on IPv4 and IPv6 loopback", async () => {
    const p = port();
    const engine = new NmeaEngine();
    await engine.start(project(p));
    const a = receiver(p), b = receiver(p, "::1");
    await sleep(3300);
    const st = engine.getStatus();
    a.close(); b.close();
    await engine.stop();
    assert.ok(a.lines.length > 30);
    assert.ok(b.lines.length > 30, "::1 is served too");
    for (const l of a.lines) assert.ok(isValidSentence(l), l);
    const count = (prefix) => a.lines.filter((l) => l.startsWith(prefix)).length;
    assert.ok(count("$GPGGA") >= 3 && count("$GPGGA") <= 4, `GGA once per second (${count("$GPGGA")})`);
    assert.ok(count("!AIVDM") >= 1);
    assert.equal(st.outputs[0].clients.length, 2);
    assert.equal(st.network, false);
    assert.equal(engine.getStatus().state, "stopped");
});

test("UDP output and sentence filter per output", async () => {
    const p = port(), u = port();
    const got = [];
    const sock = dgram.createSocket("udp4");
    sock.on("message", (m) => got.push(String(m)));
    await new Promise((r) => sock.bind(u, "127.0.0.1", r));
    const engine = new NmeaEngine();
    await engine.start(project(p, (x) => x.outputs.push({ id: "udp", type: "udp", name: "UDP", host: "127.0.0.1", port: u, enabled: true, filter: ["RMC", "AIS"] })));
    await sleep(2300);
    await engine.stop();
    sock.close();
    assert.ok(got.length >= 2);
    for (const m of got) {
        assert.ok(m.endsWith("\r\n") && isValidSentence(m.trim()), m);
        assert.ok(/^\$GPRMC|^!AIVDM/.test(m), `only filtered types: ${m}`);
    }
});

test("TCP client output connects to a listening receiver and reconnects", async () => {
    const p = port(), listenPort = port();
    let received = "";
    const server = net.createServer((s) => s.on("data", (d) => { received += d; }));
    const engine = new NmeaEngine();
    await engine.start(project(p, (x) => { x.outputs = [{ id: "c", type: "tcp-client", name: "Client", host: "127.0.0.1", port: listenPort, enabled: true }]; }));
    await sleep(600);
    assert.equal(engine.getStatus().outputs[0].state, "error", "nothing listens yet");
    await new Promise((r) => server.listen(listenPort, "127.0.0.1", r));
    await sleep(4200);
    assert.equal(engine.getStatus().outputs[0].state, "running");
    assert.ok(received.includes("$GPRMC"));
    await engine.stop();
    await new Promise((r) => server.close(r));
});

test("changes apply while running: sentences, port, faults", async () => {
    const p = port(), p2 = port();
    const engine = new NmeaEngine();
    const proj = project(p);
    await engine.start(proj);
    let r = receiver(p);
    await sleep(1300);
    assert.ok(r.lines.some((l) => l.startsWith("$GPGGA")));
    proj.sentences.find((s) => s.id === "GGA").enabled = false;
    proj.faults.noFix = true;
    await engine.update(proj);
    r.lines.length = 0;
    await sleep(1500);
    assert.ok(!r.lines.some((l) => l.startsWith("$GPGGA")), "GGA stopped");
    assert.ok(r.lines.filter((l) => l.startsWith("$GPRMC")).every((l) => l.split(",")[2] === "V"), "no fix");
    assert.equal(engine.getStatus().outputs[0].clients.length, 1, "the receiver stayed connected");
    proj.outputs[0].port = p2;
    proj.faults = { badChecksum: 100, drop: 0, noFix: false, freeze: false };
    await engine.update(proj);
    r.close();
    r = receiver(p2);
    await sleep(1500);
    assert.ok(r.lines.length > 5 && r.lines.every((l) => !isValidSentence(l)), "all checksums wrong");
    proj.faults = { badChecksum: 0, drop: 100, noFix: false, freeze: false };
    await engine.update(proj);
    r.lines.length = 0;
    await sleep(1200);
    assert.equal(r.lines.length, 0, "everything dropped");
    proj.faults = { badChecksum: 0, drop: 0, noFix: false, freeze: true };
    await engine.update(proj);
    await sleep(2300);
    const rmc = r.lines.filter((l) => l.startsWith("$GPRMC")).map((l) => l.split(","));
    assert.ok(rmc.length >= 2 && new Set(rmc.map((f) => f.slice(3, 9).join())).size === 1, "position frozen");
    assert.ok(new Set(rmc.map((f) => f[1])).size > 1, "the clock still moves");
    r.close();
    await engine.stop();
});

test("a port in use is reported, and nothing keeps running", async () => {
    const p = port();
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(p, "127.0.0.1", r));
    const engine = new NmeaEngine();
    await assert.rejects(engine.start(project(p)), /already in use/);
    assert.equal(engine.getStatus().state, "stopped");
    await new Promise((r) => blocker.close(r));
    await engine.start(project(p));
    await engine.stop();
});

test("replay follows the times of the log and loops", async () => {
    const file = path.join(os.tmpdir(), `nmea-replay-${process.pid}.log`);
    fs.writeFileSync(file, [
        "2026-01-01T00:00:00Z $GPRMC,120000.00,A,1230.0000,N,07415.0000,E,5.00,90.0,010126,,,A*5B",
        "$SDDBT,32.8,f,10.0,M,5.5,F*06",
        "garbage line",
        "$GPRMC,120001.00,A,1230.0010,N,07415.0000,E,5.00,90.0,010126,,,A*5B",
        "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C",
        "$GPRMC,120003.00,A,1230.0020,N,07415.0000,E,5.00,90.0,010126,,,A*5A"
    ].join("\n"));
    const entries = loadReplay(file);
    assert.deepEqual(entries.map((e) => [e.kind, e.at]), [["RMC", 0], ["DBT", 0], ["RMC", 1000], ["AIS", 1000], ["RMC", 3000]]);
    const p = port();
    const engine = new NmeaEngine();
    await engine.start(project(p, (x) => { x.replay = { enabled: true, file, speed: 10, loop: true, rate: 10 }; }));
    const r = receiver(p);
    await sleep(2500);
    const st = engine.getStatus();
    r.close();
    await engine.stop();
    fs.unlinkSync(file);
    assert.equal(st.source, "replay");
    assert.ok(st.replay.rounds >= 1, "looped");
    assert.ok(r.lines.includes("$SDDBT,32.8,f,10.0,M,5.5,F*06") && r.lines.includes("!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C"));
    assert.ok(!r.lines.some((l) => l.includes("garbage") || l.includes("2026-01-01T")), "only the sentences are sent");
    assert.throws(() => loadReplay(path.join(os.tmpdir(), "does-not-exist.log")));
});

test("project files are limited and cleaned on load", () => {
    const p = normalizeProject({
        name: "x".repeat(500), vessel: { start: { lat: 999, lon: "abc" }, motion: { mode: "teleport", radiusNm: -5 }, signals: { depth: { type: "evil", min: 1e9, max: -1e9 } } },
        sentences: [{ id: "GGA", enabled: true, interval: 1 }, { id: "NOPE", enabled: true }],
        custom: new Array(500).fill({ template: "$P" + "A".repeat(5000) }),
        ais: { enabled: true, targets: [{ mmsi: 1e15, name: "lower\u0000case", lat: 500, sog: -3 }] },
        outputs: [{ type: "serial", port: 999999, host: "a b;rm -rf", listen: "everything", filter: ["GGA", "BOGUS"] }],
        faults: { badChecksum: 500, drop: -1 }, replay: { speed: 1e9 }
    });
    assert.equal(p.name.length, 80);
    assert.equal(p.vessel.start.lat, 89.9);
    assert.equal(p.vessel.motion.mode, "circle");
    assert.equal(p.vessel.motion.radiusNm, 0.01);
    assert.ok(p.vessel.signals.depth.min <= p.vessel.signals.depth.max && p.vessel.signals.depth.max <= 12000);
    assert.equal(p.sentences.length, 20);
    assert.equal(p.sentences[0].interval, 100);
    assert.equal(p.custom.length, 50);
    assert.equal(p.custom[0].template.length, 400);
    assert.deepEqual([p.ais.targets[0].mmsi, p.ais.targets[0].name, p.ais.targets[0].lat, p.ais.targets[0].sog], [999999999, "LOWER CASE", 89.9, 0]);
    assert.deepEqual([p.outputs[0].type, p.outputs[0].port, p.outputs[0].host, p.outputs[0].listen, p.outputs[0].filter], ["tcp-server", 10110, "127.0.0.1", "localhost", ["GGA"]]);
    assert.deepEqual([p.faults.badChecksum, p.faults.drop, p.replay.speed], [100, 0, 100]);
    assert.throws(() => normalizeProject(null));
    assert.throws(() => normalizeProject({ hello: 1 }));
    for (const name of ["demo", "gps", "ais", "empty"]) normalizeProject(fromTemplate(name));
});

test("warnings name every output that leaves this computer", () => {
    const p = fromTemplate("demo");
    assert.deepEqual(projectWarnings(p), []);
    p.outputs[0].listen = "all";
    p.outputs[1].enabled = true;
    assert.equal(projectWarnings(p).length, 2);
});

test("headless options", () => {
    const o = parseArgs(["--port", "5000", "--listen=all", "--udp", "192.168.1.255:10110", "--template", "gps", "--print"], {}, false);
    const p = buildProject(o, {});
    assert.deepEqual([p.outputs[0].port, p.outputs[0].listen, p.outputs.at(-1).type, p.outputs.at(-1).host], [5000, "all", "udp", "192.168.1.255"]);
    assert.equal(buildProject(parseArgs([], {}, false), { NMEA_IN_CONTAINER: "1" }).outputs[0].listen, "all", "a container listens on all interfaces");
    assert.equal(buildProject(parseArgs([], {}, false), {}).outputs[0].listen, "localhost");
    assert.throws(() => parseArgs(["--bogus"], {}, false));
    assert.throws(() => buildProject(parseArgs(["--port", "70000"], {}, false), {}));
    assert.throws(() => buildProject(parseArgs(["--udp", "nonsense"], {}, false), {}));
    assert.equal(buildProject(parseArgs(["--no-tcp-server", "--connect", "10.0.0.5:2000"], {}, false), {}).outputs.filter((x) => x.enabled && x.type === "tcp-server").length, 0);
});
