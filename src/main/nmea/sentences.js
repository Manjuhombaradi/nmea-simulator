"use strict";
// NMEA 0183 sentence encoder: framing, checksum and one builder per sentence type.
// Every builder takes the vessel state (see vessel.js -> snapshot) and returns the sentence body (the text
// between "$" and "*"), or a list of bodies for sentences that come in groups (GSV).

const KNOTS_TO_KMH = 1.852;
const KNOTS_TO_MS = 0.514444;
const M_TO_FEET = 3.28084;
const M_TO_FATHOMS = 0.546807;

/** XOR of all characters between "$" / "!" and "*", as two upper-case hex digits. */
function checksum(body) {
    let c = 0;
    for (let i = 0; i < body.length; i++) c ^= body.charCodeAt(i) & 0xff;
    return (c < 16 ? "0" : "") + c.toString(16).toUpperCase();
}

/** "$" + body + "*" + checksum (no line ending). */
function frame(body, start = "$") {
    return `${start}${body}*${checksum(body)}`;
}

/** True when `line` is "$...*hh" or "!...*hh" with a matching checksum. */
function isValidSentence(line) {
    const m = /^[$!]([^*]*)\*([0-9A-Fa-f]{2})$/.exec(String(line).trim());
    return !!m && checksum(m[1]) === m[2].toUpperCase();
}

const pad = (n, w) => String(n).padStart(w, "0");
// number with fixed decimals, or an empty field when there is no value
const num = (v, decimals = 1) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "" : Number(v).toFixed(decimals));
const norm360 = (deg) => ((deg % 360) + 360) % 360;

/** hhmmss.ss (UTC) */
function nmeaTime(date) {
    return `${pad(date.getUTCHours(), 2)}${pad(date.getUTCMinutes(), 2)}${pad(date.getUTCSeconds(), 2)}.${pad(Math.floor(date.getUTCMilliseconds() / 10), 2)}`;
}
/** ddmmyy (UTC) */
function nmeaDate(date) {
    return `${pad(date.getUTCDate(), 2)}${pad(date.getUTCMonth() + 1, 2)}${pad(date.getUTCFullYear() % 100, 2)}`;
}
// degrees -> [ "ddmm.mmmm", "N" | "S" ] (degWidth 2) or [ "dddmm.mmmm", "E" | "W" ] (degWidth 3)
function nmeaAngle(value, degWidth, positive, negative) {
    if (value === null || value === undefined || !Number.isFinite(value)) return ["", ""];
    const abs = Math.abs(value);
    let deg = Math.floor(abs);
    let min = (abs - deg) * 60;
    // 59.99996 must not print as 60.0000
    if (Number(min.toFixed(4)) >= 60) { deg += 1; min = 0; }
    return [`${pad(deg, degWidth)}${min.toFixed(4).padStart(7, "0")}`, value < 0 ? negative : positive];
}
const nmeaLat = (lat) => nmeaAngle(lat, 2, "N", "S");
const nmeaLon = (lon) => nmeaAngle(lon, 3, "E", "W");
// magnetic variation / deviation: [ "x.x", "E" | "W" ] (positive = east)
const eastWest = (v) => (v === null || v === undefined || !Number.isFinite(v) ? ["", ""] : [Math.abs(v).toFixed(1), v < 0 ? "W" : "E"]);

// Position fields are empty while there is no fix (what a real receiver sends).
function position(s) {
    return s.fix ? [...nmeaLat(s.lat), ...nmeaLon(s.lon)] : ["", "", "", ""];
}

const BUILDERS = {
    GGA: (s) => ["GGA", nmeaTime(s.time), ...position(s), s.fix ? "1" : "0", pad(s.fix ? s.satellitesUsed : 0, 2),
        s.fix ? num(s.hdop, 1) : "", s.fix ? num(s.altitude, 1) : "", "M", s.fix ? num(s.geoidSeparation, 1) : "", "M", "", ""],
    RMC: (s) => ["RMC", nmeaTime(s.time), s.fix ? "A" : "V", ...position(s), s.fix ? num(s.sog, 2) : "", s.fix ? num(s.cog, 1) : "",
        nmeaDate(s.time), ...eastWest(s.variation), s.fix ? "A" : "N"],
    GLL: (s) => ["GLL", ...position(s), nmeaTime(s.time), s.fix ? "A" : "V", s.fix ? "A" : "N"],
    VTG: (s) => (s.fix
        ? ["VTG", num(s.cog, 1), "T", num(norm360(s.cog - s.variation), 1), "M", num(s.sog, 2), "N", num(s.sog * KNOTS_TO_KMH, 2), "K", "A"]
        : ["VTG", "", "T", "", "M", "", "N", "", "K", "N"]),
    GSA: (s) => {
        const used = s.fix ? s.satellites.filter((x) => x.used).slice(0, 12).map((x) => pad(x.prn, 2)) : [];
        while (used.length < 12) used.push("");
        return ["GSA", "A", s.fix ? "3" : "1", ...used, s.fix ? num(s.pdop, 1) : "", s.fix ? num(s.hdop, 1) : "", s.fix ? num(s.vdop, 1) : ""];
    },
    // one sentence per four satellites in view
    GSV: (s) => {
        const sats = s.satellites;
        const total = Math.max(1, Math.ceil(sats.length / 4));
        const out = [];
        for (let i = 0; i < total; i++) {
            const fields = ["GSV", String(total), String(i + 1), pad(sats.length, 2)];
            for (const sat of sats.slice(i * 4, i * 4 + 4)) {
                fields.push(pad(sat.prn, 2), pad(Math.round(sat.elevation), 2), pad(Math.round(sat.azimuth), 3), sat.snr > 0 && !s.noSignal ? pad(Math.round(sat.snr), 2) : "");
            }
            out.push(fields);
        }
        return out;
    },
    ZDA: (s) => ["ZDA", nmeaTime(s.time), pad(s.time.getUTCDate(), 2), pad(s.time.getUTCMonth() + 1, 2), String(s.time.getUTCFullYear()), "00", "00"],
    HDT: (s) => ["HDT", num(s.heading, 1), "T"],
    HDM: (s) => ["HDM", num(norm360(s.heading - s.variation), 1), "M"],
    HDG: (s) => ["HDG", num(norm360(s.heading - s.variation - s.deviation), 1), ...eastWest(s.deviation), ...eastWest(s.variation)],
    ROT: (s) => ["ROT", num(s.rot, 1), "A"],
    RSA: (s) => ["RSA", num(s.rudder, 1), "A", "", ""],
    DBT: (s) => ["DBT", num(s.depth * M_TO_FEET, 1), "f", num(s.depth, 1), "M", num(s.depth * M_TO_FATHOMS, 1), "F"],
    DPT: (s) => ["DPT", num(s.depth, 1), num(s.depthOffset, 1), ""],
    MWV: (s) => ["MWV", num(s.apparentWindAngle, 1), "R", num(s.apparentWindSpeed, 1), "N", "A"],
    MWD: (s) => ["MWD", num(s.windDirection, 1), "T", num(norm360(s.windDirection - s.variation), 1), "M", num(s.windSpeed, 1), "N", num(s.windSpeed * KNOTS_TO_MS, 1), "M"],
    MTW: (s) => ["MTW", num(s.waterTemp, 1), "C"],
    VHW: (s) => ["VHW", num(s.heading, 1), "T", num(norm360(s.heading - s.variation), 1), "M", num(s.stw, 2), "N", num(s.stw * KNOTS_TO_KMH, 2), "K"],
    VLW: (s) => ["VLW", num(s.logTotal, 1), "N", num(s.logTrip, 1), "N"],
    XDR: (s) => ["XDR", "C", num(s.airTemp, 1), "C", "AIRTEMP", "P", num(s.pressure, 4), "B", "BARO"]
};

// id, what it carries, conventional talker, default send interval (ms), on in a new project, uses the GNSS talker
const SENTENCES = [
    { id: "GGA", name: "GPS fix: position, quality, satellites, altitude", talker: "GP", interval: 1000, enabled: true, gnss: true },
    { id: "RMC", name: "Recommended minimum: position, speed, course, date", talker: "GP", interval: 1000, enabled: true, gnss: true },
    { id: "GLL", name: "Geographic position: latitude / longitude", talker: "GP", interval: 1000, enabled: true, gnss: true },
    { id: "VTG", name: "Course and speed over ground", talker: "GP", interval: 1000, enabled: true, gnss: true },
    { id: "GSA", name: "Satellites used and dilution of precision", talker: "GP", interval: 1000, enabled: true, gnss: true },
    { id: "GSV", name: "Satellites in view (several sentences)", talker: "GP", interval: 5000, enabled: true, gnss: true },
    { id: "ZDA", name: "UTC date and time", talker: "GP", interval: 1000, enabled: true, gnss: true },
    { id: "HDT", name: "Heading, true", talker: "HE", interval: 1000, enabled: true },
    { id: "HDG", name: "Heading, magnetic, with deviation and variation", talker: "HC", interval: 1000, enabled: true },
    { id: "HDM", name: "Heading, magnetic", talker: "HC", interval: 1000, enabled: false },
    { id: "ROT", name: "Rate of turn", talker: "TI", interval: 1000, enabled: false },
    { id: "RSA", name: "Rudder angle", talker: "AG", interval: 1000, enabled: false },
    { id: "DBT", name: "Depth below transducer", talker: "SD", interval: 1000, enabled: true },
    { id: "DPT", name: "Depth with transducer offset", talker: "SD", interval: 1000, enabled: true },
    { id: "MWV", name: "Wind speed and angle, relative to the bow", talker: "WI", interval: 1000, enabled: true },
    { id: "MWD", name: "Wind direction and speed, true", talker: "WI", interval: 2000, enabled: false },
    { id: "MTW", name: "Water temperature", talker: "VW", interval: 5000, enabled: true },
    { id: "VHW", name: "Water speed and heading", talker: "VW", interval: 1000, enabled: true },
    { id: "VLW", name: "Distance travelled through the water", talker: "VW", interval: 5000, enabled: false },
    { id: "XDR", name: "Transducer values: air temperature, barometric pressure", talker: "WI", interval: 5000, enabled: false }
];
const SENTENCE_IDS = SENTENCES.map((x) => x.id);
const SENTENCE_BY_ID = new Map(SENTENCES.map((x) => [x.id, x]));

const cleanTalker = (talker, fallback) => (/^[A-Z]{2}$/.test(String(talker || "").toUpperCase()) ? String(talker).toUpperCase() : fallback);

/**
 * Builds the complete sentence lines ("$GPGGA,...*hh", without line ending) of one sentence type.
 * `talker`: two letters; empty uses the conventional talker (or `gnssTalker` for the GNSS sentences).
 */
function buildSentence(id, state, talker, gnssTalker) {
    const def = SENTENCE_BY_ID.get(id);
    if (!def) throw new Error(`Unknown sentence type ${id}`);
    const t = cleanTalker(talker, def.gnss ? cleanTalker(gnssTalker, def.talker) : def.talker);
    const built = BUILDERS[id](state);
    const list = Array.isArray(built[0]) ? built : [built];
    return list.map((fields) => frame(`${t}${fields.join(",")}`));
}

// ---------------------------------------------------------------- custom sentences
// A template is the sentence without checksum, e.g. "$PSIM,{time},{lat:5},{lon:5},{depth:1}". "{name}" is replaced
// by the value, "{name:2}" by the value with two decimals. Templates are plain text substitution: no code runs.
const TEMPLATE_VALUES = {
    time: (s) => nmeaTime(s.time),
    date: (s) => nmeaDate(s.time),
    lat: (s) => s.lat, lon: (s) => s.lon,
    latNmea: (s) => nmeaLat(s.lat)[0], ns: (s) => nmeaLat(s.lat)[1],
    lonNmea: (s) => nmeaLon(s.lon)[0], ew: (s) => nmeaLon(s.lon)[1],
    sog: (s) => s.sog, cog: (s) => s.cog, stw: (s) => s.stw,
    heading: (s) => s.heading, headingMag: (s) => norm360(s.heading - s.variation), variation: (s) => s.variation,
    rot: (s) => s.rot, rudder: (s) => s.rudder,
    depth: (s) => s.depth, waterTemp: (s) => s.waterTemp, airTemp: (s) => s.airTemp, pressure: (s) => s.pressure,
    windSpeed: (s) => s.windSpeed, windDirection: (s) => s.windDirection,
    apparentWindSpeed: (s) => s.apparentWindSpeed, apparentWindAngle: (s) => s.apparentWindAngle,
    altitude: (s) => s.altitude, satellites: (s) => s.satellitesUsed, hdop: (s) => s.hdop,
    logTotal: (s) => s.logTotal, logTrip: (s) => s.logTrip
};
const TEMPLATE_NAMES = Object.keys(TEMPLATE_VALUES);
const MAX_SENTENCE_LENGTH = 82; // NMEA 0183 limit including "$" and the line ending; longer ones are sent but flagged

/** -> { line } or { error } */
function buildCustom(template, state) {
    let text = String(template || "").trim().replace(/\*[0-9A-Fa-f]{0,2}$/, "");
    if (!text) return { error: "The template is empty" };
    let start = "$";
    if (text[0] === "$" || text[0] === "!") { start = text[0]; text = text.slice(1); }
    let error = null;
    const body = text.replace(/\{([A-Za-z]+)(?::(\d))?\}/g, (_m, name, decimals) => {
        const get = TEMPLATE_VALUES[name];
        if (!get) { error = `Unknown value {${name}}`; return ""; }
        const v = get(state);
        if (typeof v === "string") return v;
        return num(v, decimals === undefined ? 1 : Number(decimals));
    });
    if (error) return { error };
    // a sentence is one line of printable ASCII; "*" would end it early
    if (/[^\x20-\x7e]/.test(body) || /[*$!\\]/.test(body)) return { error: "Only printable characters; no *, $, ! or \\ inside the sentence" };
    if (body.length > 400) return { error: "The sentence is too long" };
    return { line: frame(body, start) };
}

module.exports = {
    checksum, frame, isValidSentence, buildSentence, buildCustom, nmeaTime, nmeaDate, nmeaLat, nmeaLon, norm360,
    SENTENCES, SENTENCE_IDS, TEMPLATE_NAMES, MAX_SENTENCE_LENGTH
};
