"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { checksum, frame, isValidSentence, buildSentence, buildCustom, SENTENCE_IDS, nmeaLat, nmeaLon } = require("../src/main/nmea/sentences");
const { Vessel, defaultVessel, distanceNm, bearing, moveBy } = require("../src/main/nmea/vessel");

const at = new Date(Date.UTC(2026, 11, 3, 12, 34, 56, 780));
const snapshot = (patch = {}, options) => {
    const v = new Vessel({ ...defaultVessel(), ...patch });
    for (let i = 0; i < 30; i++) v.advance(1);
    return v.snapshot(at, options);
};

test("checksum matches well-known sentences", () => {
    assert.equal(checksum("GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,"), "47");
    assert.equal(checksum("GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W"), "6A");
    assert.equal(frame("GPGLL,4916.45,N,12311.12,W,225444,A"), "$GPGLL,4916.45,N,12311.12,W,225444,A*31");
    assert.ok(isValidSentence("!AIVDM,1,1,,B,177KQJ5000G?tO`K>RA1wUbN0TKH,0*5C"));
    assert.ok(!isValidSentence("$GPGLL,4916.45,N,12311.12,W,225444,A*30"));
});

test("positions are written as degrees and minutes", () => {
    assert.deepEqual(nmeaLat(48.1173), ["4807.0380", "N"]);
    assert.deepEqual(nmeaLon(11.516667), ["01131.0000", "E"]);
    assert.deepEqual(nmeaLat(-33.5), ["3330.0000", "S"]);
    assert.deepEqual(nmeaLon(-0.0001), ["00000.0060", "W"]);
    // minutes never print as 60.0000
    assert.deepEqual(nmeaLat(12.99999999), ["1300.0000", "N"]);
});

test("every sentence type is valid, within 82 characters and has the right talker", () => {
    const s = snapshot();
    for (const id of SENTENCE_IDS) {
        const lines = buildSentence(id, s, "", "GN");
        assert.ok(lines.length >= 1, id);
        for (const line of lines) {
            assert.ok(isValidSentence(line), line);
            assert.ok(line.length + 2 <= 82, `${line} is too long`);
            assert.equal(line.slice(3, 6), id);
        }
    }
    assert.ok(buildSentence("GGA", s, "", "GN")[0].startsWith("$GNGGA,123456.78,"));
    assert.ok(buildSentence("DBT", s, "", "GN")[0].startsWith("$SDDBT,"), "instrument sentences keep their own talker");
    assert.ok(buildSentence("DBT", s, "ii", "GN")[0].startsWith("$IIDBT,"), "a talker typed by the user wins");
    assert.equal(buildSentence("GSV", s, "", "GP").length, 3, "12 satellites in three GSV sentences");
});

test("values reach the right fields", () => {
    const s = { ...snapshot(), lat: 12.5, lon: -74.25, sog: 7.5, cog: 123.4, heading: 120, variation: -2, deviation: 1, depth: 10, depthOffset: 0.5, waterTemp: 21.5 };
    assert.equal(buildSentence("RMC", s, "", "GP")[0].split("*")[0], "$GPRMC,123456.78,A,1230.0000,N,07415.0000,W,7.50,123.4,031226,2.0,W,A");
    assert.equal(buildSentence("GLL", s, "", "GP")[0].split("*")[0], "$GPGLL,1230.0000,N,07415.0000,W,123456.78,A,A");
    assert.equal(buildSentence("VTG", s, "", "GP")[0].split("*")[0], "$GPVTG,123.4,T,125.4,M,7.50,N,13.89,K,A");
    assert.equal(buildSentence("HDT", s)[0].split("*")[0], "$HEHDT,120.0,T");
    assert.equal(buildSentence("HDG", s)[0].split("*")[0], "$HCHDG,121.0,1.0,E,2.0,W");
    assert.equal(buildSentence("DBT", s)[0].split("*")[0], "$SDDBT,32.8,f,10.0,M,5.5,F");
    assert.equal(buildSentence("DPT", s)[0].split("*")[0], "$SDDPT,10.0,0.5,");
    assert.equal(buildSentence("MTW", s)[0].split("*")[0], "$VWMTW,21.5,C");
    assert.equal(buildSentence("ZDA", s, "", "GP")[0].split("*")[0], "$GPZDA,123456.78,03,12,2026,00,00");
});

test("without a fix the position fields are empty", () => {
    const s = snapshot({}, { fix: false });
    assert.match(buildSentence("GGA", s, "", "GP")[0], /^\$GPGGA,123456\.78,,,,,0,00,,,M,,M,,\*/);
    assert.match(buildSentence("RMC", s, "", "GP")[0], /^\$GPRMC,123456\.78,V,,,,,,,031226,/);
    assert.match(buildSentence("GLL", s, "", "GP")[0], /^\$GPGLL,,,,,123456\.78,V,N\*/);
    assert.match(buildSentence("GSA", s, "", "GP")[0], /^\$GPGSA,A,1,,,,,,,,,,,,,,,\*/);
});

test("custom sentences: placeholders, checksum and refused input", () => {
    const s = { ...snapshot(), depth: 12.345, lat: 1.5 };
    assert.equal(buildCustom("$PSIM,{depth:2},{lat:3},{time}", s).line, frame("PSIM,12.35,1.500,123456.78"));
    assert.equal(buildCustom("PSIM,{depth}*00", s).line, frame("PSIM,12.3"), "a typed checksum is replaced, $ is added");
    assert.equal(buildCustom("!AIXYZ,1", s).line, frame("AIXYZ,1", "!"));
    assert.match(buildCustom("$PSIM,{nothing}", s).error, /Unknown value/);
    assert.ok(buildCustom("$PSIM,a*b,c", s).error);
    assert.ok(buildCustom("$PSIM,line\r\nbreak", s).error);
    assert.ok(buildCustom("", s).error);
});

test("the vessel moves as configured", () => {
    const start = { lat: 10, lon: 20 };
    const signals = { ...defaultVessel().signals, sog: { type: "fixed", value: 12 } };
    // straight east for one hour at 12 knots = 12 nautical miles
    const east = new Vessel({ start, signals, motion: { mode: "straight", course: 90 } });
    for (let i = 0; i < 3600; i++) east.advance(1);
    assert.ok(Math.abs(distanceNm(10, 20, east.lat, east.lon) - 12) < 0.05);
    assert.ok(Math.abs(bearing(10, 20, east.lat, east.lon) - 90) < 1);
    assert.ok(Math.abs(east.logTrip - 12) < 0.01);
    // a circle keeps its radius
    const circle = new Vessel({ start, signals, motion: { mode: "circle", radiusNm: 0.5, clockwise: true } });
    for (let i = 0; i < 500; i++) { circle.advance(1); assert.ok(Math.abs(distanceNm(10, 20, circle.lat, circle.lon) - 0.5) < 0.01); }
    assert.ok(circle.rot > 0, "clockwise turns to starboard");
    // a route visits its waypoints and stops at the last one
    const b = moveBy(10, 20, 45, 1), c = moveBy(b.lat, b.lon, 135, 1);
    const route = new Vessel({ start, signals, motion: { mode: "route", loop: false, waypoints: [start, b, c] } });
    let nearB = false;
    for (let i = 0; i < 1500; i++) { route.advance(1); if (distanceNm(route.lat, route.lon, b.lat, b.lon) < 0.06) nearB = true; }
    assert.ok(nearB && route.arrived && distanceNm(route.lat, route.lon, c.lat, c.lon) < 0.01);
    assert.equal(route.snapshot(at).sog, 0, "stopped at the last waypoint");
    // at anchor it stays within a few metres
    const anchored = new Vessel({ start, signals, motion: { mode: "anchored", course: 0 } });
    for (let i = 0; i < 600; i++) anchored.advance(1);
    assert.ok(distanceNm(10, 20, anchored.lat, anchored.lon) < 0.01 && anchored.snapshot(at).sog === 0);
});

test("held readings and value limits", () => {
    const v = new Vessel(defaultVessel());
    v.setHold("depth", 1.5);
    v.advance(1);
    assert.equal(v.snapshot(at).depth, 1.5);
    v.setHold("depth", 99999);
    v.advance(1);
    assert.equal(v.snapshot(at).depth, 12000, "limited to the signal's range");
    v.setHold("depth", null);
    v.advance(1);
    assert.notEqual(v.snapshot(at).depth, 12000);
    assert.throws(() => v.setHold("nonsense", 1));
    assert.throws(() => v.setHold("depth", "abc"));
});
