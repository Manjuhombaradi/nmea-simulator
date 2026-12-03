"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { positionLines, staticLines } = require("../src/main/nmea/ais");
const { isValidSentence } = require("../src/main/nmea/sentences");

// An independent decoder for the checks below: armoured payload -> bit string
function bits(lines) {
    let out = "";
    for (const line of lines) {
        const f = line.split(",");
        for (const ch of f[5]) {
            let v = ch.charCodeAt(0) - 48;
            if (v > 40) v -= 8;
            out += v.toString(2).padStart(6, "0");
        }
        const fill = Number(f[6][0]);
        if (fill) out = out.slice(0, -fill);
    }
    return out;
}
const uint = (b, from, len) => parseInt(b.slice(from, from + len), 2);
const int = (b, from, len) => { const v = uint(b, from, len); return v >= 2 ** (len - 1) ? v - 2 ** len : v; };
const text = (b, from, chars) => { let s = ""; for (let i = 0; i < chars; i++) { const v = uint(b, from + i * 6, 6); s += String.fromCharCode(v < 32 ? v + 64 : v); } return s.replace(/@+$/, "").trim(); };

test("a real-world class A position report is reproduced bit for bit", () => {
    // !AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C (the example of the gpsd AIVDM documentation)
    const b = bits(["!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C"]);
    const decoded = { class: "A", mmsi: uint(b, 8, 30), navStatus: uint(b, 38, 4), sog: uint(b, 50, 10) / 10, accuracy: uint(b, 60, 1) === 1,
        lon: int(b, 61, 28) / 600000, lat: int(b, 89, 27) / 600000, cog: uint(b, 116, 12) / 10, heading: uint(b, 128, 9), second: uint(b, 137, 6), radio: uint(b, 149, 19) };
    assert.equal(decoded.mmsi, 477553000);
    assert.equal(decoded.navStatus, 5);
    assert.ok(Math.abs(decoded.lat - 47.582833) < 1e-5 && Math.abs(decoded.lon + 122.345832) < 1e-5);
    assert.equal(decoded.heading, 181);
    const [line] = positionLines({ ...decoded, rot: 0 }, { channel: "B" });
    assert.equal(line, "!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C");
});

test("class A static data is split in two sentences and decodes back", () => {
    const t = { class: "A", mmsi: 419001234, imo: 9123456, callsign: "VTAB", name: "SAGAR KANYA", shipType: 70, toBow: 90, toStern: 30, toPort: 9, toStarboard: 9, draught: 7.2, destination: "NEW MANGALORE" };
    const lines = staticLines(t);
    assert.equal(lines.length, 2);
    for (const l of lines) { assert.ok(isValidSentence(l)); assert.ok(l.length + 2 <= 82); }
    assert.match(lines[0], /^!AIVDM,2,1,\d,A,/);
    assert.match(lines[1], /^!AIVDM,2,2,\d,A,.*,2\*/);
    const b = bits(lines);
    assert.equal(b.length, 424);
    assert.equal(uint(b, 0, 6), 5);
    assert.equal(uint(b, 8, 30), t.mmsi);
    assert.equal(uint(b, 40, 30), t.imo);
    assert.equal(text(b, 70, 7), "VTAB");
    assert.equal(text(b, 112, 20), "SAGAR KANYA");
    assert.equal(uint(b, 232, 8), 70);
    assert.deepEqual([uint(b, 240, 9), uint(b, 249, 9), uint(b, 258, 6), uint(b, 264, 6)], [90, 30, 9, 9]);
    assert.equal(uint(b, 294, 8), 72);
    assert.equal(text(b, 302, 20), "NEW MANGALORE");
});

test("class B position and static reports", () => {
    const t = { class: "B", mmsi: 419700123, name: "SEA BREEZE", callsign: "VT7", shipType: 36, lat: -12.5, lon: 74.25, sog: 5.5, cog: 320, heading: 318, toBow: 7, toStern: 5, toPort: 2, toStarboard: 2 };
    const [pos] = positionLines(t);
    const b = bits([pos]);
    assert.equal(b.length, 168);
    assert.equal(uint(b, 0, 6), 18);
    assert.equal(uint(b, 8, 30), t.mmsi);
    assert.equal(uint(b, 46, 10), 55);
    assert.equal(int(b, 57, 28) / 600000, 74.25);
    assert.equal(int(b, 85, 27) / 600000, -12.5);
    assert.equal(uint(b, 112, 12), 3200);
    assert.equal(uint(b, 124, 9), 318);
    const [partA, partB] = staticLines(t);
    const a = bits([partA]), bb = bits([partB]);
    assert.deepEqual([uint(a, 0, 6), uint(a, 38, 2), text(a, 40, 20)], [24, 0, "SEA BREEZE"]);
    assert.deepEqual([uint(bb, 0, 6), uint(bb, 38, 2), uint(bb, 40, 8), text(bb, 90, 7), uint(bb, 132, 9)], [24, 1, 36, "VT7", 7]);
});

test("own ship uses VDO and missing values are marked not available", () => {
    const [line] = positionLines({ class: "A", mmsi: 1, lat: NaN, lon: NaN, sog: NaN, cog: NaN, heading: NaN, rot: NaN }, { own: true });
    assert.match(line, /^!AIVDO,1,1,,A,/);
    const b = bits([line]);
    assert.deepEqual([int(b, 42, 8), uint(b, 50, 10), int(b, 61, 28), int(b, 89, 27), uint(b, 116, 12), uint(b, 128, 9)], [-128, 1023, 181 * 600000, 91 * 600000, 3600, 511]);
});
