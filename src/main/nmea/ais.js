"use strict";
// AIS message encoder (ITU-R M.1371): position and static reports of class A and class B ships, wrapped in
// !AIVDM (other ships) or !AIVDO (own ship) sentences.
const { frame } = require("./sentences");

class BitWriter {
    constructor() { this.bits = []; }
    uint(value, width) {
        let v = Math.max(0, Math.min(Math.round(Number(value) || 0), 2 ** width - 1));
        for (let i = width - 1; i >= 0; i--) this.bits.push(Math.floor(v / 2 ** i) % 2);
        return this;
    }
    // two's complement
    int(value, width) {
        const half = 2 ** (width - 1);
        let v = Math.max(-half, Math.min(Math.round(Number(value) || 0), half - 1));
        if (v < 0) v += 2 ** width;
        return this.uint(v, width);
    }
    // six-bit ASCII, padded with "@" (0) to `chars` characters
    text(value, chars) {
        const s = String(value || "").toUpperCase();
        for (let i = 0; i < chars; i++) {
            let c = i < s.length ? s.charCodeAt(i) : 64;
            if (c < 32 || c > 95) c = 63; // "?" for characters outside the AIS character set
            this.uint(c >= 64 ? c - 64 : c, 6);
        }
        return this;
    }
    // -> { payload, fillBits }: the bits as armoured ASCII, six bits per character
    armour() {
        const fillBits = (6 - (this.bits.length % 6)) % 6;
        const bits = this.bits.concat(new Array(fillBits).fill(0));
        let payload = "";
        for (let i = 0; i < bits.length; i += 6) {
            let v = 0;
            for (let j = 0; j < 6; j++) v = v * 2 + bits[i + j];
            payload += String.fromCharCode(v + 48 + (v > 39 ? 8 : 0));
        }
        return { payload, fillBits };
    }
}

const NOT_AVAILABLE = { sog: 1023, cog: 3600, heading: 511, lon: 181 * 600000, lat: 91 * 600000 };
const lonUnits = (lon) => (Number.isFinite(lon) ? Math.round(lon * 600000) : NOT_AVAILABLE.lon);
const latUnits = (lat) => (Number.isFinite(lat) ? Math.round(lat * 600000) : NOT_AVAILABLE.lat);
const sogUnits = (sog) => (Number.isFinite(sog) ? Math.min(1022, Math.round(sog * 10)) : NOT_AVAILABLE.sog);
const cogUnits = (cog) => (Number.isFinite(cog) ? Math.round((((cog % 360) + 360) % 360) * 10) % 3600 : NOT_AVAILABLE.cog);
const headingUnits = (hdg) => (Number.isFinite(hdg) ? Math.round(((hdg % 360) + 360) % 360) % 360 : NOT_AVAILABLE.heading);
// rate of turn in degrees per minute -> the AIS value (4.733 * sqrt(rate), signed), -128 = not available
function rotUnits(rot) {
    if (!Number.isFinite(rot)) return -128;
    const v = Math.round(4.733 * Math.sqrt(Math.abs(rot)));
    return Math.sign(rot) * Math.min(126, v);
}

/** Type 1: class A position report (168 bits). */
function positionReportA(t) {
    return new BitWriter()
        .uint(1, 6).uint(0, 2).uint(t.mmsi, 30).uint(t.navStatus ?? 0, 4).int(rotUnits(t.rot), 8).uint(sogUnits(t.sog), 10)
        .uint(t.accuracy ? 1 : 0, 1).int(lonUnits(t.lon), 28).int(latUnits(t.lat), 27).uint(cogUnits(t.cog), 12)
        .uint(headingUnits(t.heading), 9).uint(t.second ?? 60, 6).uint(0, 2).uint(0, 3).uint(0, 1).uint(t.radio ?? 0, 19);
}

/** Type 5: class A static and voyage data (424 bits, sent in two sentences). */
function staticReportA(t) {
    const eta = t.eta || {};
    return new BitWriter()
        .uint(5, 6).uint(0, 2).uint(t.mmsi, 30).uint(0, 2).uint(t.imo || 0, 30).text(t.callsign, 7).text(t.name, 20)
        .uint(t.shipType ?? 0, 8).uint(t.toBow ?? 0, 9).uint(t.toStern ?? 0, 9).uint(t.toPort ?? 0, 6).uint(t.toStarboard ?? 0, 6)
        .uint(1, 4).uint(eta.month ?? 0, 4).uint(eta.day ?? 0, 5).uint(eta.hour ?? 24, 5).uint(eta.minute ?? 60, 6)
        .uint(Math.round((Number(t.draught) || 0) * 10), 8).text(t.destination, 20).uint(0, 1).uint(0, 1);
}

/** Type 18: class B position report (168 bits). */
function positionReportB(t) {
    return new BitWriter()
        .uint(18, 6).uint(0, 2).uint(t.mmsi, 30).uint(0, 8).uint(sogUnits(t.sog), 10).uint(t.accuracy ? 1 : 0, 1)
        .int(lonUnits(t.lon), 28).int(latUnits(t.lat), 27).uint(cogUnits(t.cog), 12).uint(headingUnits(t.heading), 9)
        .uint(t.second ?? 60, 6).uint(0, 2).uint(1, 1).uint(0, 1).uint(1, 1).uint(1, 1).uint(1, 1).uint(0, 1).uint(0, 1).uint(t.radio ?? 0, 20);
}

/** Type 24: class B static data, part A (name, 160 bits) and part B (type, call sign, dimensions, 168 bits). */
function staticReportB(t) {
    const a = new BitWriter().uint(24, 6).uint(0, 2).uint(t.mmsi, 30).uint(0, 2).text(t.name, 20);
    const b = new BitWriter().uint(24, 6).uint(0, 2).uint(t.mmsi, 30).uint(1, 2).uint(t.shipType ?? 0, 8).text("SIM", 3).uint(0, 4).uint(0, 20)
        .text(t.callsign, 7).uint(t.toBow ?? 0, 9).uint(t.toStern ?? 0, 9).uint(t.toPort ?? 0, 6).uint(t.toStarboard ?? 0, 6).uint(0, 6);
    return [a, b];
}

const MAX_PAYLOAD_CHARS = 60; // per sentence, so each stays within the 82 character limit
let sequenceId = 0;

/** Wraps a message in one or more "!AIVDM,..." lines. `own`: use VDO (own ship). */
function wrap(writer, { own = false, channel = "A" } = {}) {
    const { payload, fillBits } = writer.armour();
    const parts = [];
    for (let i = 0; i < payload.length; i += MAX_PAYLOAD_CHARS) parts.push(payload.slice(i, i + MAX_PAYLOAD_CHARS));
    const seq = parts.length > 1 ? String((sequenceId = (sequenceId + 1) % 10)) : "";
    return parts.map((part, i) => frame(`AI${own ? "VDO" : "VDM"},${parts.length},${i + 1},${seq},${channel},${part},${i === parts.length - 1 ? fillBits : 0}`, "!"));
}

/** Position report lines of one target ({ class: "A" | "B", mmsi, lat, lon, sog, cog, heading, navStatus, ... }). */
function positionLines(target, options) {
    return wrap(target.class === "B" ? positionReportB(target) : positionReportA(target), options);
}
/** Static data lines (name, call sign, ship type, dimensions) of one target. */
function staticLines(target, options) {
    if (target.class === "B") return staticReportB(target).flatMap((w) => wrap(w, options));
    return wrap(staticReportA(target), options);
}

// A few common values for the target editor.
const NAV_STATUS = ["Under way using engine", "At anchor", "Not under command", "Restricted manoeuvrability", "Constrained by draught", "Moored", "Aground", "Engaged in fishing", "Under way sailing"];
const SHIP_TYPES = [
    { value: 30, label: "Fishing" }, { value: 31, label: "Towing" }, { value: 36, label: "Sailing" }, { value: 37, label: "Pleasure craft" },
    { value: 50, label: "Pilot vessel" }, { value: 51, label: "Search and rescue" }, { value: 52, label: "Tug" }, { value: 60, label: "Passenger" },
    { value: 70, label: "Cargo" }, { value: 80, label: "Tanker" }, { value: 90, label: "Other" }
];

module.exports = { BitWriter, positionLines, staticLines, positionReportA, positionReportB, staticReportA, staticReportB, wrap, NAV_STATUS, SHIP_TYPES };
