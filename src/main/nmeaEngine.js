"use strict";
// The simulator engine: moves the vessel, builds the sentences that are due and hands them to the outputs.
// One 100 ms timer drives everything. A running engine takes a changed project at once (update), so sentences,
// rates, outputs and faults can be switched from the UI without a restart.
const fs = require("fs");
const { EventEmitter } = require("events");
const { buildSentence, buildCustom, isValidSentence, SENTENCES, SENTENCE_IDS, MAX_SENTENCE_LENGTH } = require("./nmea/sentences");
const { Vessel, SIGNALS, distanceNm, moveBy } = require("./nmea/vessel");
const { positionLines, staticLines } = require("./nmea/ais");
const { createOutput } = require("./nmea/outputs");
const { normalizeProject } = require("./project");

const TICK_MS = 100;
const MONITOR_FLUSH_MS = 200;
const MONITOR_MAX = 2000; // lines kept for one flush
const MAX_REPLAY_BYTES = 50 * 1024 * 1024;
const MAX_REPLAY_GAP_S = 10; // a longer pause in a recording is played as this
const AIS_RANGE_NM = 12; // targets turn back at this distance from the vessel's start position

// seconds of the day from an NMEA time field "hhmmss.ss", or null
function timeOfDay(field) {
    const m = /^(\d{2})(\d{2})(\d{2}(?:\.\d+)?)$/.exec(field || "");
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

// "GGA" for "$GPGGA,...", "AIS" for "!AIVDM,...", "CUSTOM" for proprietary and unknown sentences
function kindOf(line) {
    if (line[0] === "!") return "AIS";
    const id = line[1] === "P" ? "" : line.slice(3, 6);
    return SENTENCE_IDS.includes(id) ? id : "CUSTOM";
}

/**
 * Reads a recorded NMEA log -> [{ line, at }] with `at` in milliseconds from the start.
 * The pace follows the time fields of GGA / RMC / ZDA / GNS / GLL sentences; a log without them is played at
 * `rate` sentences per second. Text in front of the "$" or "!" (a logger's timestamp) is dropped.
 */
function loadReplay(file, rate = 10) {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error(`${file} is not a file`);
    if (stat.size > MAX_REPLAY_BYTES) throw new Error(`The log file is larger than ${MAX_REPLAY_BYTES / 1024 / 1024} MB`);
    const entries = [];
    let clock = null, at = 0, timed = false;
    for (const raw of fs.readFileSync(file, "latin1").split(/\r?\n/)) {
        const start = raw.search(/[$!]/);
        if (start < 0) continue;
        const line = raw.slice(start).trim();
        if (line.length < 6 || line.length > 400 || /[^\x20-\x7e]/.test(line)) continue;
        const fields = line.split(",");
        const type = line[0] === "$" ? fields[0].slice(3) : "";
        const tod = ["GGA", "RMC", "ZDA", "GNS", "BWC"].includes(type) ? timeOfDay(fields[1]) : type === "GLL" ? timeOfDay(fields[5]) : null;
        if (tod !== null) {
            if (clock !== null && tod !== clock) {
                let gap = tod - clock;
                if (gap < -43200) gap += 86400; // midnight
                at += Math.min(gap > 0 ? gap : 1, MAX_REPLAY_GAP_S) * 1000;
            }
            clock = tod;
            timed = true;
        }
        entries.push({ line, at, kind: kindOf(line) });
    }
    if (!entries.length) throw new Error("The file contains no NMEA sentences (lines starting with $ or !)");
    if (!timed) entries.forEach((e, i) => { e.at = (i * 1000) / rate; });
    return entries;
}

class NmeaEngine extends EventEmitter {
    constructor() {
        super();
        this.state = "stopped"; // stopped | starting | running | stopping
        this.project = null;
        this.vessel = null;
        this.outputs = new Map(); // output id -> { output, key }
        this.error = null;
        this.resetCounters();
        this.monitorOn = false;
        this.monitorBuffer = [];
        this.lastLines = new Map(); // sentence id / custom id / "AIS" -> last lines sent
    }

    resetCounters() {
        this.startTime = null;
        this.totalLines = 0;
        this.totalBytes = 0;
        this.rateCount = 0;
        this.rateWindow = Date.now();
        this.linesPerSecond = 0;
        this.due = new Map();
        this.replay = null;
    }

    log(level, message, source = "nmea") {
        this.emit("log", { time: new Date().toISOString(), level, source, message });
    }

    emitStatus() {
        if (this.statusTimer) return;
        this.statusTimer = setTimeout(() => {
            this.statusTimer = null;
            this.emit("status", this.getStatus());
        }, 50);
    }

    setState(state, error = null) {
        this.state = state;
        this.error = error;
        this.emit("status", this.getStatus());
    }

    // ------------------------------------------------------------ start / stop / update
    async start(project) {
        if (this.state === "running") return this.getStatus();
        if (this.state !== "stopped") throw new Error("The simulator is busy; try again in a moment");
        const p = normalizeProject(JSON.parse(JSON.stringify(project)));
        this.setState("starting");
        try {
            this.resetCounters();
            this.project = p;
            this.vessel = new Vessel(p.vessel);
            this.frozen = null;
            this.lastLines.clear();
            this.setupTargets();
            if (p.replay.enabled) this.startReplay();
            await this.reconcileOutputs();
            const running = [...this.outputs.values()].filter((o) => o.output.state !== "error");
            if (p.outputs.some((o) => o.enabled) && !running.length) {
                const first = [...this.outputs.values()][0];
                throw new Error(first.output.error || "No output could be started");
            }
        } catch (err) {
            await this.closeOutputs();
            this.project = null;
            this.setState("stopped", err.message);
            this.log("error", `Could not start: ${err.message}`);
            throw err;
        }
        this.startTime = new Date();
        this.lastTick = Date.now();
        this.timer = setInterval(() => this.tick(), TICK_MS);
        this.setState("running");
        const active = p.sentences.filter((s) => s.enabled).map((s) => s.id);
        this.log("info", p.replay.enabled
            ? `Started: replaying ${p.replay.file} (${this.replay.entries.length} sentences, speed ${p.replay.speed}x)`
            : `Started: ${active.length} sentence type(s) (${active.join(", ") || "none"}), ${p.ais.enabled ? p.ais.targets.filter((t) => t.enabled).length : 0} AIS target(s)`);
        for (const { output } of this.outputs.values()) {
            if (output.state === "error") this.log("error", `${output.config.name}: ${output.error}`);
            else this.log("info", `${output.config.name}: ${output.address()}`);
        }
        return this.getStatus();
    }

    async stop() {
        if (this.state === "stopped") return this.getStatus();
        clearInterval(this.timer);
        this.timer = null;
        this.setState("stopping");
        await this.closeOutputs();
        this.flushMonitor();
        this.project = null;
        this.vessel = null;
        this.replay = null;
        this.setState("stopped");
        this.log("info", "Stopped");
        return this.getStatus();
    }

    /** Applies a changed project to the running simulator. Returns false when nothing is running. */
    async update(project) {
        if (this.state !== "running") return false;
        const p = normalizeProject(JSON.parse(JSON.stringify(project)));
        const replayChanged = JSON.stringify(p.replay) !== JSON.stringify(this.project.replay);
        if (replayChanged && p.replay.enabled) loadReplay(p.replay.file, p.replay.rate); // refuse a bad file before anything changes
        const targetsChanged = JSON.stringify(p.ais.targets) !== JSON.stringify(this.project.ais.targets);
        this.project = p;
        this.vessel.configure(p.vessel);
        if (!p.faults.freeze) this.frozen = null;
        if (targetsChanged) this.setupTargets();
        if (replayChanged) {
            this.replay = null;
            if (p.replay.enabled) this.startReplay();
        }
        await this.reconcileOutputs();
        this.emitStatus();
        return true;
    }

    // Starts, stops and replaces outputs so that the running set matches the project.
    async reconcileOutputs() {
        const wanted = new Map(this.project.outputs.filter((o) => o.enabled).map((o) => [o.id, o]));
        const work = [];
        for (const [id, entry] of this.outputs) {
            const cfg = wanted.get(id);
            const key = cfg ? JSON.stringify([cfg.type, cfg.port, cfg.listen, cfg.host, cfg.path, cfg.baudRate]) : null;
            if (key === entry.key) {
                entry.output.config = cfg; // name or filter changed: no reconnect needed
                continue;
            }
            this.outputs.delete(id);
            work.push(entry.output.stop().catch(() => {}));
        }
        await Promise.all(work);
        const starts = [];
        for (const [id, cfg] of wanted) {
            if (this.outputs.has(id)) continue;
            const output = createOutput(cfg);
            output.on("change", () => this.emitStatus());
            output.on("log", (level, message) => this.log(level, message));
            this.outputs.set(id, { output, key: JSON.stringify([cfg.type, cfg.port, cfg.listen, cfg.host, cfg.path, cfg.baudRate]) });
            starts.push(output.start());
        }
        await Promise.all(starts);
    }

    async closeOutputs() {
        const all = [...this.outputs.values()];
        this.outputs.clear();
        await Promise.all(all.map((e) => e.output.stop().catch(() => {})));
    }

    // ------------------------------------------------------------ AIS targets
    setupTargets() {
        const now = Date.now();
        const list = this.project.ais.targets.filter((t) => t.enabled);
        this.targets = list.map((cfg, i) => ({
            cfg, lat: cfg.lat, lon: cfg.lon, cog: cfg.cog,
            // spread the reports over the interval instead of sending all targets in one burst
            nextPosition: now + ((i + 1) * this.project.ais.interval) / (list.length + 1),
            nextStatic: now + 500 + i * 200
        }));
        this.aisChannel = 0;
    }

    advanceTargets(dt) {
        const home = this.project.vessel.start;
        for (const t of this.targets) {
            if (t.cfg.sog <= 0 || [1, 5, 6].includes(t.cfg.navStatus)) continue; // anchored, moored, aground
            ({ lat: t.lat, lon: t.lon } = moveBy(t.lat, t.lon, t.cog, (t.cfg.sog * dt) / 3600));
            if (distanceNm(home.lat, home.lon, t.lat, t.lon) > AIS_RANGE_NM && !t.returning) {
                t.cog = (t.cog + 180) % 360;
                t.returning = true;
            } else if (t.returning && distanceNm(home.lat, home.lon, t.lat, t.lon) < AIS_RANGE_NM / 2) {
                t.returning = false;
            }
        }
    }

    aisLines(now, snapshot) {
        const ais = this.project.ais;
        const out = [];
        if (!ais.enabled) return out;
        const second = new Date(now).getUTCSeconds();
        const channel = () => (this.aisChannel++ % 2 ? "B" : "A");
        for (const t of this.targets) {
            if (now >= t.nextPosition) {
                t.nextPosition = now + ais.interval;
                const moving = t.cfg.sog > 0 && ![1, 5, 6].includes(t.cfg.navStatus);
                out.push(...positionLines({ ...t.cfg, lat: t.lat, lon: t.lon, cog: t.cog, heading: t.cog, sog: moving ? t.cfg.sog : 0, rot: 0, second, accuracy: true }, { channel: channel() }));
            }
            if (now >= t.nextStatic) {
                t.nextStatic = now + ais.staticInterval;
                out.push(...staticLines(t.cfg, { channel: channel() }));
            }
        }
        if (ais.ownShip.enabled && snapshot && snapshot.fix && now >= (this.nextOwnShip || 0)) {
            this.nextOwnShip = now + ais.interval;
            out.push(...positionLines({ class: "A", mmsi: ais.ownShip.mmsi, navStatus: 0, lat: snapshot.lat, lon: snapshot.lon, sog: snapshot.sog, cog: snapshot.cog, heading: snapshot.heading, rot: snapshot.rot, second, accuracy: true }, { own: true, channel: channel() }));
        }
        return out;
    }

    // ------------------------------------------------------------ replay
    startReplay() {
        const r = this.project.replay;
        if (!r.file) throw new Error("Choose a log file to replay");
        this.replay = { entries: loadReplay(r.file, r.rate), index: 0, started: Date.now(), finished: false, rounds: 0 };
    }

    replayLines(now) {
        const r = this.replay;
        const out = [];
        if (r.finished) return out;
        const elapsed = (now - r.started) * this.project.replay.speed;
        while (r.index < r.entries.length && r.entries[r.index].at <= elapsed && out.length < 2000) {
            const e = r.entries[r.index++];
            out.push([e.kind, e.line]);
        }
        if (r.index >= r.entries.length) {
            if (this.project.replay.loop) {
                r.index = 0;
                r.started = now + 1000;
                r.rounds++;
            } else {
                r.finished = true;
                this.log("info", "Replay finished: the end of the log file was reached");
                this.emitStatus();
            }
        }
        return out;
    }

    // ------------------------------------------------------------ the tick
    // true when the sentence with this key is due; schedules the next one
    isDue(key, interval, now) {
        const next = this.due.get(key);
        if (next === undefined) { this.due.set(key, now + interval); return true; }
        if (now < next) return false;
        // keeps the rhythm (1000, 2000, 3000 …) unless the timer fell far behind
        this.due.set(key, next + interval > now ? next + interval : now + interval);
        return true;
    }

    tick() {
        if (this.state !== "running") return;
        const now = Date.now();
        const dt = (now - this.lastTick) / 1000;
        this.lastTick = now;
        const p = this.project;
        let batch; // [kind, line]
        try {
            if (this.replay) {
                batch = this.replayLines(now);
            } else {
                batch = [];
                const time = new Date(now);
                let s;
                if (p.faults.freeze) {
                    // a hung sensor: the values stay as they were, only the clock moves on
                    if (!this.frozen) this.frozen = this.vessel.snapshot(time, { fix: !p.faults.noFix });
                    s = { ...this.frozen, time };
                } else {
                    this.vessel.advance(dt);
                    this.advanceTargets(dt);
                    s = this.vessel.snapshot(time, { fix: !p.faults.noFix });
                }
                this.snapshot = s;
                for (const sen of p.sentences) {
                    if (!sen.enabled || !this.isDue(sen.id, sen.interval, now)) continue;
                    const lines = buildSentence(sen.id, s, sen.talker, p.vessel.gnssTalker);
                    this.lastLines.set(sen.id, lines);
                    for (const line of lines) batch.push([sen.id, line]);
                }
                for (const c of p.custom) {
                    if (!c.enabled || !this.isDue(c.id, c.interval, now)) continue;
                    const r = buildCustom(c.template, s);
                    if (r.line) { this.lastLines.set(c.id, [r.line]); batch.push(["CUSTOM", r.line]); }
                }
                const ais = this.aisLines(now, s);
                if (ais.length) this.lastLines.set("AIS", ais.slice(-4));
                for (const line of ais) batch.push(["AIS", line]);
            }
        } catch (err) {
            this.log("error", `Sentence generation failed: ${err.message}`);
            return;
        }
        if (batch.length) this.dispatch(batch);
        if (now - this.rateWindow >= 1000) {
            this.linesPerSecond = Math.round((this.rateCount * 1000) / (now - this.rateWindow));
            this.rateCount = 0;
            this.rateWindow = now;
        }
    }

    // Applies the sentence faults, sends to every output that carries the sentence type and feeds the monitor.
    dispatch(batch) {
        const { badChecksum, drop } = this.project.faults;
        const sent = [];
        for (const [kind, raw] of batch) {
            if (drop > 0 && Math.random() * 100 < drop) continue;
            let line = raw, bad = false;
            if (badChecksum > 0 && Math.random() * 100 < badChecksum) {
                // one wrong hex digit, as a transmission error would give
                const last = line[line.length - 1];
                line = line.slice(0, -1) + (last === "0" ? "1" : "0");
                bad = true;
            }
            sent.push([kind, line, bad]);
        }
        if (!sent.length) return;
        for (const { output } of this.outputs.values()) {
            if (output.state !== "running") continue;
            const lines = [];
            for (const [kind, line] of sent) if (output.accepts(kind)) lines.push(`${line}\r\n`);
            if (!lines.length) continue;
            const data = lines.join("");
            const r = output.send(data, lines);
            if (r === false || r === null) continue; // false: not connected; null: the output counted for itself
            output.lines += lines.length;
            output.bytes += data.length;
        }
        this.totalLines += sent.length;
        this.rateCount += sent.length;
        for (const [, line] of sent) this.totalBytes += line.length + 2;
        if (this.monitorOn) {
            const time = Date.now();
            for (const [kind, line, bad] of sent) this.monitorBuffer.push({ time, kind, line, bad });
            if (this.monitorBuffer.length > MONITOR_MAX) this.monitorBuffer.splice(0, this.monitorBuffer.length - MONITOR_MAX);
            if (!this.monitorTimer) this.monitorTimer = setTimeout(() => this.flushMonitor(), MONITOR_FLUSH_MS);
        }
    }

    flushMonitor() {
        clearTimeout(this.monitorTimer);
        this.monitorTimer = null;
        if (!this.monitorBuffer.length) return;
        const batch = this.monitorBuffer;
        this.monitorBuffer = [];
        this.emit("lines", batch);
    }

    // ------------------------------------------------------------ calls from the UI
    /** The monitor view is open (true) or closed (false): lines are only collected while someone looks. */
    setMonitor(on) {
        this.monitorOn = !!on;
        if (!on) { this.monitorBuffer = []; clearTimeout(this.monitorTimer); this.monitorTimer = null; }
        return this.monitorOn;
    }

    /** Sends one sentence typed by the user. Without a checksum ("*hh") the right one is added. */
    sendLine(text) {
        if (this.state !== "running") throw new Error("Start the simulator first");
        let line = String(text || "").trim();
        if (!/^[$!]/.test(line)) line = `$${line}`;
        if (!/\*[0-9A-Fa-f]{2}$/.test(line)) {
            const r = buildCustom(line.replace(/\*.*$/, ""), this.snapshot || this.vessel.snapshot(new Date()));
            if (r.error) throw new Error(r.error);
            line = r.line;
        } else if (/[^\x20-\x7e]/.test(line) || line.length > 400) {
            throw new Error("Only printable characters, at most 400");
        }
        this.dispatch([[kindOf(line), line]]);
        return { line, valid: isValidSentence(line) };
    }

    setHold(key, value) {
        if (!this.vessel) throw new Error("Start the simulator first");
        this.vessel.setHold(key, value);
        return true;
    }

    resetVessel() {
        if (!this.vessel) throw new Error("Start the simulator first");
        this.vessel.reset();
        this.frozen = null;
        this.setupTargets();
        return true;
    }

    getStatus() {
        const p = this.project;
        return {
            state: this.state,
            error: this.error,
            startTime: this.startTime ? this.startTime.toISOString() : null,
            source: this.replay ? "replay" : "simulation",
            replay: this.replay ? { file: p.replay.file, index: this.replay.index, total: this.replay.entries.length, finished: this.replay.finished, rounds: this.replay.rounds } : null,
            linesPerSecond: this.state === "running" ? this.linesPerSecond : 0,
            totalLines: this.totalLines,
            totalBytes: this.totalBytes,
            outputs: [...this.outputs.values()].map((e) => e.output.status()),
            faults: p ? p.faults : null,
            // any output that other computers can reach or that sends onto the network
            network: p ? p.outputs.some((o) => o.enabled && (o.type === "tcp-server" ? o.listen === "all" : o.type !== "serial" && !["127.0.0.1", "localhost", "::1"].includes(o.host))) : false
        };
    }

    /** Current readings of the vessel and positions of the AIS targets (for the live views). */
    getLiveValues() {
        if (this.state !== "running" || !this.vessel || this.replay) return { running: this.state === "running", replay: !!this.replay, values: null, targets: [], holds: {} };
        const s = this.snapshot || this.vessel.snapshot(new Date());
        const values = {
            lat: s.lat, lon: s.lon, cog: s.cog, heading: s.heading, stw: s.stw, rot: s.rot, fix: s.fix,
            apparentWindSpeed: s.apparentWindSpeed, apparentWindAngle: s.apparentWindAngle, logTrip: s.logTrip,
            arrived: s.arrived, waypoint: s.waypoint, frozen: !!this.frozen
        };
        for (const sig of SIGNALS) values[sig.key] = sig.key === "satellites" ? s.satellitesUsed : s[sig.key];
        return {
            running: true, replay: false, values, holds: Object.fromEntries(this.vessel.holds),
            targets: this.targets.map((t) => ({ id: t.cfg.id, name: t.cfg.name, mmsi: t.cfg.mmsi, lat: t.lat, lon: t.lon, cog: t.cog, sog: t.cfg.sog }))
        };
    }

    /**
     * One example of every sentence the project describes -> { sentences: { GGA: [lines] }, custom: { id: { line } | { error } } }.
     * While running these are the lines sent last; otherwise they are built from the project's start values.
     */
    samples(project) {
        const p = normalizeProject(JSON.parse(JSON.stringify(project)));
        const vessel = this.state === "running" && this.vessel && !this.replay ? null : new Vessel(p.vessel);
        const s = vessel ? vessel.snapshot(new Date(), { fix: !p.faults.noFix }) : (this.snapshot || this.vessel.snapshot(new Date()));
        const sentences = {};
        for (const sen of p.sentences) sentences[sen.id] = buildSentence(sen.id, s, sen.talker, p.vessel.gnssTalker);
        const custom = {};
        for (const c of p.custom) {
            const r = buildCustom(c.template, s);
            custom[c.id] = r.line ? { line: r.line, long: r.line.length + 2 > MAX_SENTENCE_LENGTH } : { error: r.error };
        }
        return { sentences, custom };
    }
}

// What a user should know before other machines can reach the data -> [text]
function projectWarnings(project) {
    const out = [];
    for (const o of project.outputs || []) {
        if (!o.enabled) continue;
        if (o.type === "tcp-server" && o.listen === "all") out.push(`“${o.name}” accepts connections from every computer on the network (TCP port ${o.port}). NMEA 0183 has no login and no encryption: anyone who can reach the port reads the data.`);
        if ((o.type === "tcp-client" || o.type === "udp") && !["127.0.0.1", "localhost", "::1"].includes(o.host)) out.push(`“${o.name}” sends the data unencrypted to ${o.host}, ${o.type === "udp" ? "UDP" : "TCP"} port ${o.port}.`);
    }
    return out;
}

module.exports = { NmeaEngine, loadReplay, projectWarnings, kindOf, SENTENCES };
