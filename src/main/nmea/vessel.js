"use strict";
// The simulated vessel: where it is, how it moves and what its instruments read.
// advance(dt) moves it; snapshot(time) returns the values the sentence builders use.
const { norm360 } = require("./sentences");

const RAD = Math.PI / 180;
const EARTH_RADIUS_NM = 3440.065;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
const finite = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
// shortest signed difference a - b in degrees (-180 .. 180)
const angleDiff = (a, b) => ((a - b + 540) % 360) - 180;

/** Great-circle distance in nautical miles. */
function distanceNm(lat1, lon1, lat2, lon2) {
    const dLat = (lat2 - lat1) * RAD, dLon = (lon2 - lon1) * RAD;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(a)));
}
/** Initial bearing from point 1 to point 2, degrees true. */
function bearing(lat1, lon1, lat2, lon2) {
    const dLon = (lon2 - lon1) * RAD;
    const y = Math.sin(dLon) * Math.cos(lat2 * RAD);
    const x = Math.cos(lat1 * RAD) * Math.sin(lat2 * RAD) - Math.sin(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.cos(dLon);
    return norm360(Math.atan2(y, x) / RAD);
}
/** Point `nm` nautical miles from (lat, lon) on course `course` -> { lat, lon }. */
function moveBy(lat, lon, course, nm) {
    const d = nm / EARTH_RADIUS_NM, c = course * RAD, la = lat * RAD;
    const lat2 = Math.asin(clamp(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(c), -1, 1));
    const lon2 = lon * RAD + Math.atan2(Math.sin(c) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(lat2));
    return { lat: lat2 / RAD, lon: ((lon2 / RAD + 540) % 360) - 180 };
}

// ---------------------------------------------------------------- signals
// { type, value, min, max, period (seconds), step (per second) }
const SIGNAL_TYPES = ["fixed", "sine", "triangle", "sawtooth", "random", "randomWalk", "ramp"];
// key, label, unit, default signal, allowed range
const SIGNALS = [
    { key: "sog", label: "Speed over ground", unit: "kn", lo: 0, hi: 100, def: { type: "sine", min: 5, max: 9, period: 180 } },
    { key: "depth", label: "Water depth", unit: "m", lo: 0, hi: 12000, def: { type: "randomWalk", min: 8, max: 40, step: 0.4 } },
    { key: "windSpeed", label: "Wind speed, true", unit: "kn", lo: 0, hi: 200, def: { type: "randomWalk", min: 6, max: 22, step: 0.5 } },
    { key: "windDirection", label: "Wind direction, true (from)", unit: "°", lo: 0, hi: 360, def: { type: "sine", min: 200, max: 250, period: 600 } },
    { key: "waterTemp", label: "Water temperature", unit: "°C", lo: -5, hi: 50, def: { type: "sine", min: 26, max: 28, period: 1800 } },
    { key: "airTemp", label: "Air temperature", unit: "°C", lo: -60, hi: 60, def: { type: "sine", min: 27, max: 31, period: 3600 } },
    { key: "pressure", label: "Barometric pressure", unit: "bar", lo: 0.8, hi: 1.1, def: { type: "sine", min: 1.008, max: 1.014, period: 7200 } },
    { key: "rudder", label: "Rudder angle", unit: "°", lo: -45, hi: 45, def: { type: "sine", min: -4, max: 4, period: 40 } },
    { key: "altitude", label: "Antenna altitude", unit: "m", lo: -500, hi: 20000, def: { type: "randomWalk", min: 2, max: 6, step: 0.1 } },
    { key: "satellites", label: "Satellites used", unit: "", lo: 0, hi: 12, def: { type: "fixed", value: 9 } },
    { key: "hdop", label: "Horizontal dilution of precision", unit: "", lo: 0.5, hi: 50, def: { type: "randomWalk", min: 0.8, max: 1.4, step: 0.02 } }
];
const SIGNAL_BY_KEY = new Map(SIGNALS.map((s) => [s.key, s]));

function defaultSignals() {
    const out = {};
    for (const s of SIGNALS) out[s.key] = { type: "fixed", value: 0, min: 0, max: 0, period: 60, step: 1, ...s.def };
    for (const s of SIGNALS) if (out[s.key].type !== "fixed") out[s.key].value = (out[s.key].min + out[s.key].max) / 2;
    return out;
}

// Fills in missing fields and keeps every number inside the signal's allowed range.
function normalizeSignal(key, sig) {
    const def = SIGNAL_BY_KEY.get(key);
    const base = defaultSignals()[key];
    const s = { ...base, ...(sig && typeof sig === "object" ? sig : {}) };
    s.type = SIGNAL_TYPES.includes(s.type) ? s.type : base.type;
    for (const k of ["value", "min", "max"]) s[k] = clamp(finite(s[k], base[k]), def.lo, def.hi);
    if (s.max < s.min) [s.min, s.max] = [s.max, s.min];
    s.period = clamp(finite(s.period, 60), 1, 86400);
    s.step = clamp(Math.abs(finite(s.step, 1)), 0, def.hi - def.lo);
    return s;
}

// Value of a signal at `t` seconds; `st` keeps the state of the random signals between calls.
function evalSignal(sig, st, t, dt) {
    const { min, max } = sig;
    const span = max - min;
    const phase = (t % sig.period) / sig.period;
    switch (sig.type) {
        case "sine": return min + span * (0.5 + 0.5 * Math.sin(2 * Math.PI * phase));
        case "triangle": return min + span * (phase < 0.5 ? phase * 2 : 2 - phase * 2);
        case "sawtooth": return min + span * phase;
        case "random":
            // a new value once per second
            if (st.v === undefined || t >= (st.next || 0)) { st.v = min + Math.random() * span; st.next = t + 1; }
            return st.v;
        case "randomWalk":
            if (st.v === undefined) st.v = min + span / 2;
            st.v = clamp(st.v + (Math.random() * 2 - 1) * sig.step * Math.sqrt(Math.max(dt, 0)), min, max);
            return st.v;
        case "ramp":
            if (st.v === undefined) st.v = min;
            st.v += sig.step * dt;
            if (st.v > max) st.v = min;
            return st.v;
        default: return sig.value;
    }
}

// ---------------------------------------------------------------- motion
const MOTION_MODES = ["circle", "route", "straight", "anchored"];
const MAX_WAYPOINTS = 200;
const TURN_RATE = 3; // degrees per second when changing course on a route
const SATELLITE_PRNS = [2, 5, 7, 9, 12, 15, 18, 21, 24, 26, 29, 31];

const validLat = (v, fallback) => clamp(finite(v, fallback), -89.9, 89.9);
const validLon = (v, fallback) => clamp(finite(v, fallback), -180, 180);

function defaultVessel() {
    return {
        gnssTalker: "GP",
        // off the coast of Mangaluru, India
        start: { lat: 12.87, lon: 74.72 },
        motion: {
            mode: "circle",
            radiusNm: 0.5,
            clockwise: true,
            course: 270,
            loop: true,
            waypoints: [{ lat: 12.87, lon: 74.72 }, { lat: 12.92, lon: 74.68 }, { lat: 12.97, lon: 74.72 }, { lat: 12.92, lon: 74.76 }]
        },
        variation: -1.5, // magnetic variation, degrees (east positive)
        deviation: 0,
        depthOffset: 0.5, // transducer to water line, metres
        geoidSeparation: -88,
        signals: defaultSignals()
    };
}

function normalizeVessel(vessel) {
    const d = defaultVessel();
    const v = { ...d, ...(vessel && typeof vessel === "object" ? vessel : {}) };
    v.gnssTalker = /^[A-Z]{2}$/.test(String(v.gnssTalker || "").toUpperCase()) ? String(v.gnssTalker).toUpperCase() : "GP";
    v.start = { lat: validLat(v.start?.lat, d.start.lat), lon: validLon(v.start?.lon, d.start.lon) };
    const m = { ...d.motion, ...(v.motion && typeof v.motion === "object" ? v.motion : {}) };
    m.mode = MOTION_MODES.includes(m.mode) ? m.mode : "circle";
    m.radiusNm = clamp(finite(m.radiusNm, 0.5), 0.01, 500);
    m.clockwise = m.clockwise !== false;
    m.course = norm360(finite(m.course, 0));
    m.loop = m.loop !== false;
    m.waypoints = (Array.isArray(m.waypoints) ? m.waypoints : []).slice(0, MAX_WAYPOINTS)
        .filter((w) => w && Number.isFinite(Number(w.lat)) && Number.isFinite(Number(w.lon)))
        .map((w) => ({ lat: validLat(w.lat, 0), lon: validLon(w.lon, 0) }));
    v.motion = m;
    v.variation = clamp(finite(v.variation, 0), -180, 180);
    v.deviation = clamp(finite(v.deviation, 0), -180, 180);
    v.depthOffset = clamp(finite(v.depthOffset, 0), -100, 100);
    v.geoidSeparation = clamp(finite(v.geoidSeparation, 0), -200, 200);
    const signals = {};
    for (const s of SIGNALS) signals[s.key] = normalizeSignal(s.key, v.signals?.[s.key]);
    v.signals = signals;
    return v;
}

class Vessel {
    constructor(config) {
        this.holds = new Map(); // values the user holds from the UI: key -> number
        this.configure(config, true);
    }

    /** Applies a (changed) configuration. The position is kept unless the start position or the way of moving changed. */
    configure(config, reset = false) {
        const next = normalizeVessel(config);
        const moved = !this.config || JSON.stringify([next.start, next.motion]) !== JSON.stringify([this.config.start, this.config.motion]);
        this.config = next;
        if (reset || moved) this.reset();
    }

    reset() {
        const { start, motion } = this.config;
        this.t = 0;
        this.signalState = {};
        this.values = {};
        this.logTrip = 0;
        this.logTotal = this.logTotal || 0;
        this.rot = 0;
        this.arrived = false;
        this.wpIndex = 1;
        this.circleAngle = 0;
        this.lat = start.lat;
        this.lon = start.lon;
        this.cog = motion.course;
        if (motion.mode === "circle") {
            // starts north of the centre
            ({ lat: this.lat, lon: this.lon } = moveBy(start.lat, start.lon, 0, motion.radiusNm));
            this.cog = motion.clockwise ? 90 : 270;
        } else if (motion.mode === "route" && motion.waypoints.length) {
            const [first, second] = motion.waypoints;
            this.lat = first.lat;
            this.lon = first.lon;
            if (second) this.cog = bearing(first.lat, first.lon, second.lat, second.lon);
        }
        this.heading = this.cog;
        this.readSignals(0);
    }

    setHold(key, value) {
        if (!SIGNAL_BY_KEY.has(key) && key !== "heading" && key !== "cog") throw new Error(`Unknown value ${key}`);
        if (value === null || value === undefined || value === "") { this.holds.delete(key); return; }
        const n = Number(value);
        if (!Number.isFinite(n)) throw new Error("Enter a number");
        const def = SIGNAL_BY_KEY.get(key);
        this.holds.set(key, def ? clamp(n, def.lo, def.hi) : norm360(n));
    }

    readSignals(dt) {
        for (const s of SIGNALS) {
            const st = (this.signalState[s.key] = this.signalState[s.key] || {});
            const v = evalSignal(this.config.signals[s.key], st, this.t, dt);
            this.values[s.key] = this.holds.has(s.key) ? this.holds.get(s.key) : v;
        }
    }

    /** Moves the vessel `dt` seconds on. */
    advance(dt) {
        if (!(dt > 0)) return;
        dt = Math.min(dt, 5); // a suspended computer must not make the vessel jump
        this.t += dt;
        this.readSignals(dt);
        const { start, motion } = this.config;
        let sog = this.values.sog;
        const before = this.cog;
        if (motion.mode === "anchored") {
            sog = 0;
            // swings on the anchor chain
            this.heading = norm360(motion.course + 15 * Math.sin(this.t / 40));
            const swing = moveBy(start.lat, start.lon, norm360(this.heading + 180), 0.008);
            this.lat = swing.lat;
            this.lon = swing.lon;
            this.cog = this.heading;
        } else if (motion.mode === "circle") {
            const dir = motion.clockwise ? 1 : -1;
            this.circleAngle = norm360(this.circleAngle + dir * ((sog * dt) / 3600 / motion.radiusNm) / RAD);
            ({ lat: this.lat, lon: this.lon } = moveBy(start.lat, start.lon, this.circleAngle, motion.radiusNm));
            this.cog = norm360(this.circleAngle + dir * 90);
            this.heading = this.cog;
        } else if (motion.mode === "route" && motion.waypoints.length > 1) {
            if (this.arrived) sog = 0;
            else this.followRoute(sog, dt);
            this.heading = this.cog;
        } else {
            // straight line; turns back before a pole
            ({ lat: this.lat, lon: this.lon } = moveBy(this.lat, this.lon, this.cog, (sog * dt) / 3600));
            if (Math.abs(this.lat) > 85) this.cog = norm360(this.cog + 180);
            this.heading = this.cog;
        }
        this.values.sog = sog;
        this.rot = (angleDiff(this.cog, before) / dt) * 60;
        const nm = (sog * dt) / 3600;
        this.logTrip += nm;
        this.logTotal += nm;
    }

    followRoute(sog, dt) {
        const wps = this.config.motion.waypoints;
        const target = wps[this.wpIndex % wps.length];
        const want = bearing(this.lat, this.lon, target.lat, target.lon);
        const turn = clamp(angleDiff(want, this.cog), -TURN_RATE * dt, TURN_RATE * dt);
        this.cog = norm360(this.cog + turn);
        const step = (sog * dt) / 3600;
        const left = distanceNm(this.lat, this.lon, target.lat, target.lon);
        // arrival circle: wider than the turning circle, so the vessel never orbits a waypoint
        const turnRadius = (sog / 3600) / (TURN_RATE * RAD);
        if (left <= Math.max(step, 0.02, turnRadius * 1.5)) {
            if (this.wpIndex + 1 >= wps.length && !this.config.motion.loop) {
                this.lat = target.lat;
                this.lon = target.lon;
                this.arrived = true;
                return;
            }
            this.wpIndex = (this.wpIndex + 1) % wps.length;
        }
        ({ lat: this.lat, lon: this.lon } = moveBy(this.lat, this.lon, this.cog, step));
    }

    // Twelve satellites that drift slowly across the sky; the highest ones are the ones in use.
    satellites(used) {
        const sats = SATELLITE_PRNS.map((prn, i) => {
            const elevation = 8 + 74 * Math.abs(Math.sin(this.t / 2400 + prn * 0.37));
            return { prn, elevation, azimuth: norm360(prn * 29 + i * 7 + this.t / 90), snr: 26 + elevation / 4 + 3 * Math.sin(this.t / 7 + prn), used: false };
        });
        [...sats].sort((a, b) => b.elevation - a.elevation).slice(0, used).forEach((s) => { s.used = true; });
        return sats;
    }

    /** The values of this moment for the sentence builders. `fix` false: the receiver has lost its position. */
    snapshot(time, { fix = true } = {}) {
        const v = this.values;
        const heading = this.holds.has("heading") ? this.holds.get("heading") : this.heading;
        const cog = this.holds.has("cog") ? this.holds.get("cog") : this.cog;
        const stw = v.sog;
        // apparent wind = true wind plus the wind of the vessel's own movement
        const twa = (v.windDirection - heading) * RAD;
        const ax = v.windSpeed * Math.sin(twa);
        const ay = v.windSpeed * Math.cos(twa) + stw;
        const used = fix ? Math.round(clamp(v.satellites, 0, 12)) : 0;
        const hdop = v.hdop;
        return {
            time, fix, lat: this.lat, lon: this.lon, sog: v.sog, cog, stw, heading, rot: this.rot, rudder: v.rudder,
            variation: this.config.variation, deviation: this.config.deviation,
            depth: v.depth, depthOffset: this.config.depthOffset, waterTemp: v.waterTemp, airTemp: v.airTemp, pressure: v.pressure,
            windSpeed: v.windSpeed, windDirection: norm360(v.windDirection),
            apparentWindSpeed: Math.hypot(ax, ay), apparentWindAngle: norm360(Math.atan2(ax, ay) / RAD),
            altitude: v.altitude, geoidSeparation: this.config.geoidSeparation,
            satellites: this.satellites(used), satellitesUsed: used, noSignal: !fix,
            hdop, vdop: hdop * 1.4, pdop: hdop * 1.72,
            logTotal: this.logTotal, logTrip: this.logTrip,
            arrived: this.arrived, waypoint: this.config.motion.mode === "route" ? this.wpIndex % Math.max(1, this.config.motion.waypoints.length) : null
        };
    }
}

module.exports = { Vessel, defaultVessel, normalizeVessel, SIGNALS, SIGNAL_TYPES, MOTION_MODES, MAX_WAYPOINTS, distanceNm, bearing, moveBy };
