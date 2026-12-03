"use strict";
/* Vessel: start position, how it moves, and the signal behind every instrument reading. */
const VesselView = {
    mount(view) {
        const root = h("div", { class: "stack" });
        view.appendChild(root);
        this.liveCells = new Map();
        this.build(root);
        const poll = async () => {
            if (!App.running) { this.showLive(null); return; }
            try { this.showLive(await api.nmea("getLiveValues")); } catch (_) { /* ignore */ }
        };
        poll();
        const timer = setInterval(poll, 1000);
        const off = App.on("status", () => this.updateRunState());
        return () => { clearInterval(timer); off(); };
    },

    build(root) {
        clear(root);
        this.liveCells.clear();
        const v = App.project.vessel;
        const changed = () => App.markDirty();
        const rebuild = () => { App.markDirty(); this.build(root); };

        // ---- position and movement
        const m = v.motion;
        const modeLabels = { circle: "Circle around the start position", route: "Along a route of waypoints", straight: "Straight on one course", anchored: "At anchor" };
        const modeSel = select(App.meta.motionModes.map((x) => ({ value: x, label: modeLabels[x] || x })), m.mode);
        modeSel.addEventListener("change", () => { m.mode = modeSel.value; rebuild(); });
        const modeFields = [];
        if (m.mode === "circle") {
            modeFields.push(field("Radius (nautical miles)", numInput(m.radiusNm, { min: 0.01, max: 500 }, (x) => { m.radiusNm = x; changed(); })));
            const dir = select([{ value: "cw", label: "Clockwise (turning to starboard)" }, { value: "ccw", label: "Anticlockwise (turning to port)" }], m.clockwise ? "cw" : "ccw");
            dir.addEventListener("change", () => { m.clockwise = dir.value === "cw"; changed(); });
            modeFields.push(field("Direction", dir));
        } else if (m.mode === "straight" || m.mode === "anchored") {
            modeFields.push(field(m.mode === "anchored" ? "Heading at anchor (° true)" : "Course (° true)", numInput(m.course, { min: 0, max: 359.9 }, (x) => { m.course = x; changed(); })));
        } else if (m.mode === "route") {
            modeFields.push(field("At the last waypoint", (() => {
                const s = select([{ value: "loop", label: "Go back to the first and repeat" }, { value: "stop", label: "Stop there" }], m.loop ? "loop" : "stop");
                s.addEventListener("change", () => { m.loop = s.value === "loop"; changed(); });
                return s;
            })()));
        }
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Position and movement"),
                this.resetBtn = h("button", { class: "btn small", title: "Puts the vessel and the AIS targets back to their start positions", onclick: () => attempt(() => api.nmea("resetVessel"), "Back at the start position") }, "Back to start")),
            h("div", { class: "card-body stack" },
                h("div", { class: "form-grid" },
                    field(m.mode === "circle" ? "Centre latitude (°, south negative)" : "Start latitude (°, south negative)", numInput(v.start.lat, { min: -89.9, max: 89.9, width: "100%" }, (x) => { v.start.lat = x; changed(); })),
                    field(m.mode === "circle" ? "Centre longitude (°, west negative)" : "Start longitude (°, west negative)", numInput(v.start.lon, { min: -180, max: 180, width: "100%" }, (x) => { v.start.lon = x; changed(); })),
                    field("Movement", modeSel), modeFields),
                m.mode === "route" ? this.waypoints(m, rebuild, changed) : null,
                h("div", { class: "hint" }, m.mode === "route" ? "The route starts at the first waypoint; the start position above is not used." : "Speed comes from “Speed over ground” below. Changing the position or the movement puts the vessel back to the start."))));

        // ---- receiver and compass
        const talker = select([{ value: "GP", label: "GP — GPS" }, { value: "GN", label: "GN — several systems (GNSS)" }, { value: "GL", label: "GL — GLONASS" }, { value: "GA", label: "GA — Galileo" }, { value: "GB", label: "GB — BeiDou" }, { value: "GI", label: "GI — NavIC" }], v.gnssTalker);
        talker.addEventListener("change", () => { v.gnssTalker = talker.value; changed(); });
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Receiver and compass")),
            h("div", { class: "card-body form-grid" },
                field("Satellite system (talker of the GPS sentences)", talker),
                field("Magnetic variation (°, east positive)", numInput(v.variation, { min: -180, max: 180, width: "100%" }, (x) => { v.variation = x; changed(); })),
                field("Compass deviation (°, east positive)", numInput(v.deviation, { min: -180, max: 180, width: "100%" }, (x) => { v.deviation = x; changed(); })),
                field("Depth transducer offset (m)", numInput(v.depthOffset, { min: -100, max: 100, width: "100%" }, (x) => { v.depthOffset = x; changed(); }), "Positive: transducer to water line"),
                field("Geoid separation (m)", numInput(v.geoidSeparation, { min: -200, max: 200, width: "100%" }, (x) => { v.geoidSeparation = x; changed(); })))));

        // ---- signals
        const typeLabels = { fixed: "Fixed value", sine: "Sine wave", triangle: "Triangle wave", sawtooth: "Sawtooth", random: "Random", randomWalk: "Random walk", ramp: "Ramp" };
        const tbody = h("tbody");
        for (const def of App.meta.signals) {
            const sig = v.signals[def.key];
            const tr = h("tr");
            const draw = () => {
                clear(tr);
                const type = select(App.meta.signalTypes.map((x) => ({ value: x, label: typeLabels[x] || x })), sig.type);
                type.addEventListener("change", () => { sig.type = type.value; changed(); draw(); });
                const n = (key, lo, hi) => numInput(sig[key], { min: lo, max: hi, width: "80px" }, (x) => { sig[key] = x; changed(); });
                const fixed = sig.type === "fixed";
                const periodic = ["sine", "triangle", "sawtooth"].includes(sig.type);
                const stepped = ["randomWalk", "ramp"].includes(sig.type);
                const live = h("span", { class: "mono" }, "—");
                const hold = h("button", { class: "btn small", title: "Hold this reading at a value you type, until you release it" }, "Hold…");
                hold.onclick = () => this.holdDialog(def);
                this.liveCells.set(def.key, { live, hold });
                appendChildren(tr, [
                    h("td", null, h("div", null, def.label), def.unit ? h("div", { class: "muted small" }, def.unit) : null),
                    h("td", null, type),
                    h("td", null, fixed ? n("value", def.lo, def.hi) : h("span", { class: "muted" }, "—")),
                    h("td", null, fixed ? h("span", { class: "muted" }, "—") : [n("min", def.lo, def.hi), " … ", n("max", def.lo, def.hi)]),
                    h("td", null, periodic ? [n("period", 1, 86400), h("span", { class: "muted small" }, " s")] : stepped ? [n("step", 0, def.hi - def.lo), h("span", { class: "muted small" }, sig.type === "ramp" ? " per s" : " per √s")] : h("span", { class: "muted" }, "—")),
                    h("td", null, live),
                    h("td", { class: "actions" }, hold)
                ]);
            };
            draw();
            tbody.appendChild(tr);
        }
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Instrument readings"),
                h("span", { class: "muted small" }, "How each value changes over time. “Hold” fixes a reading while the simulator runs, e.g. a depth of 1.5 m to test a shallow-water alarm.")),
            h("div", { class: "card-body flush table-wrap" },
                h("table", null,
                    h("thead", null, h("tr", null, ["Reading", "Behaviour", "Value", "Range", "Period / step", "Now", ""].map((x) => h("th", null, x)))),
                    tbody))));
        this.updateRunState();
    },

    waypoints(m, rebuild, changed) {
        const max = App.meta.limits.waypoints;
        const rows = m.waypoints.map((w, i) => h("tr", null,
            h("td", { class: "num" }, i + 1),
            h("td", null, numInput(w.lat, { min: -89.9, max: 89.9, width: "130px" }, (x) => { w.lat = x; changed(); })),
            h("td", null, numInput(w.lon, { min: -180, max: 180, width: "130px" }, (x) => { w.lon = x; changed(); })),
            h("td", { class: "actions" },
                h("button", { class: "btn small icon", title: "Move up", disabled: i === 0, onclick: () => { m.waypoints.splice(i - 1, 0, m.waypoints.splice(i, 1)[0]); rebuild(); } }, "↑"), " ",
                h("button", { class: "btn small icon", title: "Move down", disabled: i === m.waypoints.length - 1, onclick: () => { m.waypoints.splice(i + 1, 0, m.waypoints.splice(i, 1)[0]); rebuild(); } }, "↓"), " ",
                h("button", { class: "btn small icon", title: "Delete", onclick: () => { m.waypoints.splice(i, 1); rebuild(); } }, icon("trash")))));
        const add = () => {
            const last = m.waypoints[m.waypoints.length - 1] || App.project.vessel.start;
            m.waypoints.push({ lat: Math.round((last.lat + 0.03) * 1e5) / 1e5, lon: Math.round((last.lon + 0.03) * 1e5) / 1e5 });
            rebuild();
        };
        return h("div", null,
            h("div", { class: "section-title" }, `Waypoints (${m.waypoints.length})`),
            m.waypoints.length < 2 ? h("div", { class: "notice warn", style: { marginBottom: "8px" } }, "A route needs at least two waypoints. Until then the vessel sails straight on its course.") : null,
            h("div", { class: "table-wrap", style: { maxHeight: "260px", border: "1px solid var(--border)", borderRadius: "8px" } },
                h("table", null, h("thead", null, h("tr", null, ["#", "Latitude (°)", "Longitude (°)", ""].map((x) => h("th", null, x)))), h("tbody", null, rows))),
            h("button", { class: "btn small", style: { marginTop: "8px" }, disabled: m.waypoints.length >= max, onclick: add }, "+ Add waypoint"));
    },

    updateRunState() {
        const running = App.running && App.status.source !== "replay";
        if (this.resetBtn) this.resetBtn.disabled = !running;
        for (const { hold } of this.liveCells.values()) hold.disabled = !running;
    },

    showLive(res) {
        const values = res?.values;
        const holds = res?.holds || {};
        for (const [key, { live, hold }] of this.liveCells) {
            const held = Object.prototype.hasOwnProperty.call(holds, key);
            const text = values && Number.isFinite(values[key]) ? fmtNum(values[key], key === "pressure" ? 4 : key === "satellites" ? 0 : 1) : "—";
            if (live.textContent !== text) live.textContent = text;
            const label = held ? "Held — release…" : "Hold…";
            if (hold.textContent !== label) { hold.textContent = label; hold.classList.toggle("primary", held); }
        }
    },

    async holdDialog(def) {
        const res = await api.nmea("getLiveValues").catch(() => null);
        const held = res?.holds && Object.prototype.hasOwnProperty.call(res.holds, def.key);
        const current = res?.values?.[def.key];
        const input = h("input", { type: "number", step: "any", min: def.lo, max: def.hi, value: Number.isFinite(current) ? Math.round(current * 1000) / 1000 : "" });
        const choice = await modal({
            title: `Hold “${def.label}”`,
            body: h("div", { class: "stack" },
                h("div", null, "The reading stays at this value until you release it. Its normal behaviour continues in the background."),
                field(`Value${def.unit ? ` (${def.unit})` : ""}, ${def.lo} to ${def.hi}`, input)),
            buttons: [{ label: "Cancel", value: null }, held ? { label: "Release", value: "release" } : null, { label: "Hold", class: "primary", value: "hold" }].filter(Boolean)
        });
        if (choice === "hold") await attempt(() => api.nmea("setHold", def.key, input.value), `${def.label} held at ${input.value}`);
        if (choice === "release") await attempt(() => api.nmea("setHold", def.key, null), `${def.label} released`);
    }
};
