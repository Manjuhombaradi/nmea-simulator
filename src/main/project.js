"use strict";
// Project templates, loading and normalisation (shared by the desktop app and the headless runner).
// A project is plain data: it contains no code, and every number is brought into its allowed range on load.
const fs = require("fs");
const { SENTENCES, SENTENCE_IDS } = require("./nmea/sentences");
const { defaultVessel, normalizeVessel, moveBy } = require("./nmea/vessel");
const { normalizeOutput, DEFAULT_PORT } = require("./nmea/outputs");

const PROJECT_EXTENSIONS = ["nmeasim", "json"];
const MAX_CUSTOM = 50;
const MAX_TARGETS = 200;
const MAX_OUTPUTS = 16;
const MIN_INTERVAL = 100; // milliseconds
const MAX_INTERVAL = 3600000;

let idCounter = 1;
const newId = (prefix = "id") => `${prefix}-${Date.now().toString(36)}-${(idCounter++).toString(36)}`;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
const finite = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const interval = (v, fallback) => Math.round(clamp(finite(v, fallback), MIN_INTERVAL, MAX_INTERVAL));
const text = (v, max, fallback = "") => (typeof v === "string" ? v : fallback).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);

function defaultTargets(start) {
    const at = (course, nm) => moveBy(start.lat, start.lon, course, nm);
    const target = (o) => ({ id: newId("ais"), enabled: true, class: "A", navStatus: 0, callsign: "", destination: "", draught: 0, toBow: 0, toStern: 0, toPort: 0, toStarboard: 0, imo: 0, ...o });
    return [
        target({ mmsi: 419001234, name: "SAGAR KANYA", callsign: "VTAB", shipType: 70, ...at(40, 2.5), sog: 11.5, cog: 215, toBow: 90, toStern: 30, toPort: 9, toStarboard: 9, draught: 7.2, destination: "NEW MANGALORE", imo: 9123456 }),
        target({ mmsi: 419005678, name: "COASTAL TANKER", callsign: "VTCD", shipType: 80, ...at(300, 4), sog: 9, cog: 95, toBow: 120, toStern: 40, toPort: 12, toStarboard: 12, draught: 9.5, destination: "KOCHI", imo: 9234567 }),
        target({ mmsi: 419009012, name: "MATSYA", callsign: "VTEF", shipType: 30, navStatus: 7, ...at(170, 1.5), sog: 3.2, cog: 20, toBow: 12, toStern: 6, toPort: 3, toStarboard: 3 }),
        target({ mmsi: 419700123, name: "SEA BREEZE", class: "B", shipType: 36, ...at(250, 1), sog: 5.5, cog: 320, toBow: 7, toStern: 5, toPort: 2, toStarboard: 2 })
    ];
}

function createDefaultProject() {
    const vessel = defaultVessel();
    return {
        version: 1,
        name: "Demo Vessel",
        vessel,
        sentences: SENTENCES.map((s) => ({ id: s.id, enabled: s.enabled, interval: s.interval, talker: "" })),
        custom: [{ id: newId("custom"), name: "Example proprietary sentence", enabled: false, interval: 5000, template: "$PSIM,{time},{depth:1},{waterTemp:1}" }],
        ais: {
            enabled: true,
            interval: 5000, // position reports
            staticInterval: 60000, // name, call sign, ship type
            ownShip: { enabled: false, mmsi: 419000001 },
            targets: defaultTargets(vessel.start)
        },
        outputs: [
            normalizeOutput({ id: "out-tcp", name: "TCP server", type: "tcp-server", port: DEFAULT_PORT, listen: "localhost", enabled: true }),
            normalizeOutput({ id: "out-udp", name: "UDP broadcast", type: "udp", host: "255.255.255.255", port: DEFAULT_PORT, enabled: false })
        ],
        // fault injection: percentages of sentences, and receiver faults
        faults: { badChecksum: 0, drop: 0, noFix: false, freeze: false },
        // play a recorded log instead of the simulated vessel
        replay: { enabled: false, file: "", speed: 1, loop: true, rate: 10 }
    };
}

// GPS receiver only: the GNSS sentences of a receiver at anchor.
function gpsProject() {
    const p = createDefaultProject();
    p.name = "GPS Receiver";
    const gnss = new Set(SENTENCES.filter((s) => s.gnss).map((s) => s.id));
    for (const s of p.sentences) s.enabled = gnss.has(s.id);
    p.vessel.motion.mode = "anchored";
    p.ais.enabled = false;
    return p;
}

// Busy water: many AIS targets around the vessel.
function aisProject(count = 30) {
    const p = createDefaultProject();
    const n = Math.round(clamp(finite(count, 30), 1, MAX_TARGETS));
    p.name = `AIS Traffic (${n} ships)`;
    const types = [70, 80, 60, 30, 52, 37];
    p.ais.targets = [];
    for (let i = 0; i < n; i++) {
        const pos = moveBy(p.vessel.start.lat, p.vessel.start.lon, (i * 137.5) % 360, 0.8 + (i % 9) * 0.9);
        const classB = i % 4 === 3;
        p.ais.targets.push({
            id: newId("ais"), enabled: true, class: classB ? "B" : "A", mmsi: 419100000 + i * 37, name: `SHIP ${String(i + 1).padStart(3, "0")}`,
            callsign: `VT${String(1000 + i)}`, shipType: types[i % types.length], navStatus: 0, lat: pos.lat, lon: pos.lon,
            sog: 3 + (i * 7) % 14, cog: (i * 83) % 360, toBow: 20 + (i % 10) * 12, toStern: 10 + (i % 5) * 6, toPort: 4, toStarboard: 4,
            draught: 3 + (i % 8), destination: "", imo: 0
        });
    }
    return p;
}

function emptyProject() {
    const p = createDefaultProject();
    p.name = "New Project";
    for (const s of p.sentences) s.enabled = false;
    p.custom = [];
    p.ais.enabled = false;
    p.ais.targets = [];
    return p;
}

function fromTemplate(name, options = {}) {
    switch (name) {
        case "gps": return gpsProject();
        case "ais": return aisProject(options.count);
        case "empty": return emptyProject();
        case "demo":
        default: return createDefaultProject();
    }
}

function normalizeTarget(t) {
    const src = t && typeof t === "object" ? t : {};
    return {
        id: typeof src.id === "string" && src.id ? src.id.slice(0, 64) : newId("ais"),
        enabled: src.enabled !== false,
        class: src.class === "B" ? "B" : "A",
        mmsi: Math.round(clamp(finite(src.mmsi, 0), 0, 999999999)),
        name: text(src.name, 20).toUpperCase(),
        callsign: text(src.callsign, 7).toUpperCase(),
        destination: text(src.destination, 20).toUpperCase(),
        shipType: Math.round(clamp(finite(src.shipType, 0), 0, 255)),
        navStatus: Math.round(clamp(finite(src.navStatus, 0), 0, 15)),
        imo: Math.round(clamp(finite(src.imo, 0), 0, 999999999)),
        lat: clamp(finite(src.lat, 0), -89.9, 89.9),
        lon: clamp(finite(src.lon, 0), -180, 180),
        sog: clamp(finite(src.sog, 0), 0, 102),
        cog: ((finite(src.cog, 0) % 360) + 360) % 360,
        draught: clamp(finite(src.draught, 0), 0, 25.5),
        toBow: Math.round(clamp(finite(src.toBow, 0), 0, 511)),
        toStern: Math.round(clamp(finite(src.toStern, 0), 0, 511)),
        toPort: Math.round(clamp(finite(src.toPort, 0), 0, 63)),
        toStarboard: Math.round(clamp(finite(src.toStarboard, 0), 0, 63))
    };
}

// Fills in settings that older project files (or hand-written ones) do not have and limits every value.
function normalizeProject(project) {
    if (!project || typeof project !== "object" || Array.isArray(project)) throw new Error("Project file is empty or not an object");
    if (!project.vessel && !Array.isArray(project.sentences)) throw new Error("Not a valid NMEA simulator project: \"vessel\" and \"sentences\" are missing");
    const d = createDefaultProject();
    const out = { version: 1, name: text(project.name, 80) || "Project" };
    out.vessel = normalizeVessel(project.vessel);
    // one entry per known sentence type, in the standard order
    const saved = new Map((Array.isArray(project.sentences) ? project.sentences : []).filter((s) => s && SENTENCE_IDS.includes(s.id)).map((s) => [s.id, s]));
    out.sentences = SENTENCES.map((def) => {
        const s = saved.get(def.id) || {};
        return {
            id: def.id,
            enabled: saved.has(def.id) ? s.enabled !== false : false,
            interval: interval(s.interval, def.interval),
            talker: /^[A-Za-z]{2}$/.test(String(s.talker || "")) ? String(s.talker).toUpperCase() : ""
        };
    });
    out.custom = (Array.isArray(project.custom) ? project.custom : []).slice(0, MAX_CUSTOM).filter((c) => c && typeof c === "object").map((c) => ({
        id: typeof c.id === "string" && c.id ? c.id.slice(0, 64) : newId("custom"),
        name: text(c.name, 60) || "Custom sentence",
        enabled: c.enabled !== false,
        interval: interval(c.interval, 1000),
        template: text(c.template, 400)
    }));
    const ais = project.ais && typeof project.ais === "object" ? project.ais : {};
    out.ais = {
        enabled: ais.enabled !== false && !!project.ais,
        interval: Math.max(1000, interval(ais.interval, d.ais.interval)),
        staticInterval: Math.max(5000, interval(ais.staticInterval, d.ais.staticInterval)),
        ownShip: { enabled: !!ais.ownShip?.enabled, mmsi: Math.round(clamp(finite(ais.ownShip?.mmsi, d.ais.ownShip.mmsi), 0, 999999999)) },
        targets: (Array.isArray(ais.targets) ? ais.targets : []).slice(0, MAX_TARGETS).map(normalizeTarget)
    };
    out.outputs = (Array.isArray(project.outputs) ? project.outputs : d.outputs).slice(0, MAX_OUTPUTS).map((o) => normalizeOutput(o, SENTENCE_IDS));
    // ids must be unique: the engine keys running outputs by id
    const seen = new Set();
    for (const o of out.outputs) { while (seen.has(o.id)) o.id = newId("out"); seen.add(o.id); }
    const f = project.faults && typeof project.faults === "object" ? project.faults : {};
    out.faults = { badChecksum: clamp(finite(f.badChecksum, 0), 0, 100), drop: clamp(finite(f.drop, 0), 0, 100), noFix: !!f.noFix, freeze: !!f.freeze };
    const r = project.replay && typeof project.replay === "object" ? project.replay : {};
    out.replay = {
        enabled: !!r.enabled, file: text(r.file, 1024), speed: clamp(finite(r.speed, 1), 0.1, 100), loop: r.loop !== false,
        rate: clamp(finite(r.rate, 10), 1, 1000)
    };
    return out;
}

function readProjectFile(file) {
    let data;
    try {
        data = fs.readFileSync(file, "utf8");
    } catch (err) {
        throw new Error(`Cannot read project file ${file}: ${err.message}`);
    }
    try {
        data = JSON.parse(data);
    } catch (err) {
        throw new Error(`Project file ${file} is not valid JSON: ${err.message}`);
    }
    return normalizeProject(data);
}

function isProjectFile(file) {
    return typeof file === "string" && PROJECT_EXTENSIONS.some((ext) => file.toLowerCase().endsWith(`.${ext}`)) && fs.existsSync(file);
}

module.exports = {
    createDefaultProject, fromTemplate, normalizeProject, normalizeTarget, readProjectFile, isProjectFile, newId,
    PROJECT_EXTENSIONS, MAX_CUSTOM, MAX_TARGETS, MAX_OUTPUTS, MIN_INTERVAL, MAX_INTERVAL
};
