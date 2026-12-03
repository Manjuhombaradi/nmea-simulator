"use strict";
/* Dashboard: status, where receivers connect, live readings and a small chart of the vessel and the AIS targets. */
const Dashboard = {
    track: [], // last positions of the vessel [lat, lon]

    mount(view) {
        const root = h("div", { class: "stack" });
        view.appendChild(root);
        this.built = null;
        const poll = async () => {
            if (App.running) {
                try { this.live = await api.nmea("getLiveValues"); } catch (_) { this.live = null; }
            } else {
                this.live = null;
            }
            this.render(root);
        };
        poll();
        const timer = setInterval(poll, 1000);
        const redraw = () => { this.built = null; this.render(root); };
        const offs = [App.on("status", () => this.render(root)), App.on("start-busy", redraw), App.on("project-changed", redraw)];
        return () => { clearInterval(timer); offs.forEach((off) => off()); };
    },

    // The page is built once per state (stopped / running); after that only the numbers are replaced.
    render(root) {
        const st = App.status;
        const key = `${st.state}|${!!App.starting}|${(st.outputs || []).map((o) => `${o.id}:${o.state}`).join()}|${st.source}`;
        if (key !== this.built) {
            this.built = key;
            this.build(root, st);
        }
        this.update(st);
    },

    build(root, st) {
        clear(root);
        this.cells = {};
        const p = App.project;
        const running = st.state === "running";
        const cell = (name, initial = "—") => (this.cells[name] = h("span", null, initial));

        // ---- hero
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-body row wrap", style: { gap: "24px" } },
                h("div", { class: "stack", style: { gap: "4px", flex: "1", minWidth: "280px" } },
                    h("div", { class: "row wrap" },
                        h("div", { class: `pill ${st.state}` }, h("span", { class: "dot" }), h("span", null, (st.state || "").toUpperCase())),
                        running ? h("span", { class: "badge info" }, st.source === "replay" ? "Replaying a recorded log" : "Simulated vessel") : null,
                        this.cells.faults = h("span", { class: "badge warn hidden" }, "Fault injection active")),
                    h("div", { style: { fontSize: "18px", fontWeight: 600, marginTop: "6px" } }, p.name),
                    h("div", { class: "muted" }, this.summary(p)),
                    st.error ? h("div", { class: "badge bad", style: { marginTop: "6px", whiteSpace: "normal" } }, st.error) : null),
                h("div", { class: "stack", style: { gap: "6px" } },
                    h("div", { class: "muted small" }, "Uptime"),
                    h("div", { style: { fontSize: "20px", fontWeight: 600 } }, cell("uptime"))),
                h("div", { class: "btn-group" },
                    running
                        ? [h("button", { class: "btn danger", onclick: () => App.stop() }, "■ Stop"),
                            h("button", { class: "btn", onclick: () => App.navigate("monitor") }, "≋ Open Monitor")]
                        : h("button", { class: "btn primary", disabled: st.state !== "stopped" || !!App.starting, onclick: (e) => { e.currentTarget.disabled = true; App.start(); } }, "▶ Start"),
                    h("button", { class: "btn", onclick: () => App.navigate("outputs") }, "⇄ Outputs")))));

        if (!running) {
            const step = (n, title, text) => h("div", { class: "card" }, h("div", { class: "card-body" },
                h("span", { class: "step-num" }, n), h("div", null, h("div", { style: { fontWeight: 600 } }, title), h("div", { class: "muted small" }, text))));
            const tcp = p.outputs.find((o) => o.enabled && o.type === "tcp-server");
            root.appendChild(h("div", { class: "steps" },
                step("1", "Start the simulator", "Press ▶ Start. Sentences, rates, outputs and faults can be changed while it runs."),
                step("2", "Connect your receiver", tcp ? `Point your chart plotter or program to TCP port ${tcp.port} of this computer (${tcp.listen === "all" ? "open to the network" : "this computer only"}).` : "Switch on an output in Outputs: TCP server, TCP client or UDP."),
                step("3", "Watch and test", "Monitor shows every sentence sent. Faults injects bad checksums, lost fixes and dropped sentences.")));
            this.warnings(root, p);
            return;
        }

        // ---- where to connect
        const rows = [];
        for (const o of st.outputs || []) {
            const cfg = p.outputs.find((x) => x.id === o.id) || {};
            const addresses = [];
            if (o.type === "tcp-server") {
                addresses.push(`localhost:${cfg.port}`);
                if (cfg.listen === "all") for (const ip of App.meta.network.addresses) addresses.push(`${ip}:${cfg.port}`);
            }
            rows.push(h("div", { class: "endpoint-row" },
                h("span", { class: `badge ${o.state === "running" ? "good" : o.state === "error" ? "bad" : "warn"}` }, o.state === "running" ? "on" : o.state),
                h("div", { style: { minWidth: "150px", fontWeight: 600 } }, o.name),
                h("div", { style: { flex: 1 } },
                    o.type === "tcp-server" && o.state === "running"
                        ? addresses.map((a) => h("span", { class: "code", style: { cursor: "pointer", marginRight: "6px" }, title: "Click to copy", onclick: () => copyText(a) }, a))
                        : h("span", { class: "muted" }, o.error || o.address)),
                this.cells[`out-${o.id}`] = h("span", { class: "muted small" })));
        }
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Where the sentences go"),
                h("span", { class: "muted small" }, "TCP: connect your receiver to one of the addresses · NMEA 0183, one sentence per line")),
            h("div", { class: "card-body" }, rows.length ? rows : h("div", { class: "muted" }, "No output is switched on. The sentences are only visible in the Monitor."))));
        this.warnings(root, p);

        // ---- numbers
        const stat = (label, name) => h("div", { class: "stat" }, h("div", { class: "stat-label" }, label), h("div", { class: "stat-value" }, cell(name)));
        root.appendChild(h("div", { class: "stats" }, stat("Sentences / second", "lps"), stat("Sentences sent", "total"), stat("Data sent", "bytes"), stat("Receivers connected", "receivers")));

        if (st.source === "replay") {
            root.appendChild(h("div", { class: "card" }, h("div", { class: "card-head" }, h("h2", null, "Replay")),
                h("div", { class: "card-body" }, cell("replay"))));
            return;
        }

        // ---- live readings and chart
        const reading = (label, name) => h("div", { class: "reading" }, h("div", { class: "stat-label" }, label), h("div", { class: "reading-value" }, cell(name)));
        this.canvas = h("canvas", { class: "plot" });
        root.appendChild(h("div", { class: "grid-2" },
            h("div", { class: "card" },
                h("div", { class: "card-head" }, h("h2", null, "Vessel"), h("button", { class: "btn small", onclick: () => App.navigate("vessel") }, "Change values…")),
                h("div", { class: "card-body readings" },
                    reading("Latitude", "lat"), reading("Longitude", "lon"), reading("Speed over ground", "sog"), reading("Course over ground", "cog"),
                    reading("Heading", "heading"), reading("Depth", "depth"), reading("Wind, true", "wind"), reading("Water temperature", "waterTemp"))),
            h("div", { class: "card" },
                h("div", { class: "card-head" }, h("h2", null, "Chart"), h("span", { class: "muted small" }, cell("plotInfo", ""))),
                h("div", { class: "card-body" }, this.canvas))));
        this.track = [];
    },

    summary(p) {
        if (p.replay.enabled) return `Replays ${p.replay.file || "a log file (not chosen yet)"}`;
        const n = p.sentences.filter((s) => s.enabled).length + p.custom.filter((c) => c.enabled).length;
        const targets = p.ais.enabled ? p.ais.targets.filter((t) => t.enabled).length : 0;
        return `${plural(n, "sentence type")} · ${plural(targets, "AIS target")} · ${plural(p.outputs.filter((o) => o.enabled).length, "output")}`;
    },

    async warnings(root, p) {
        const holder = h("div");
        root.appendChild(holder);
        const list = await api.app("warnings", p).catch(() => []);
        if (list.length && holder.isConnected) holder.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Other computers can read this data"), h("button", { class: "btn small", onclick: () => App.navigate("outputs") }, "Review in Outputs")),
            h("div", { class: "card-body" }, warningList(list))));
    },

    update(st) {
        const c = this.cells;
        if (!c) return;
        const set = (name, text) => { if (c[name] && c[name].textContent !== String(text)) c[name].textContent = text; };
        set("uptime", st.startTime && st.state === "running" ? fmtDuration(Date.now() - new Date(st.startTime).getTime()) : "—");
        const f = App.project.faults;
        if (c.faults) c.faults.classList.toggle("hidden", !(st.state === "running" && (f.badChecksum > 0 || f.drop > 0 || f.noFix || f.freeze)));
        if (st.state !== "running") return;
        let receivers = 0;
        for (const o of st.outputs || []) {
            const direct = o.type === "udp" || o.type === "serial"; // no receivers to count
            if (!direct) receivers += o.clients.length;
            const detail = direct ? `${o.lines.toLocaleString()} sentences${o.skipped ? ` · ${o.skipped.toLocaleString()} skipped (port too slow)` : ""}` : `${plural(o.clients.length, "receiver")} · ${o.lines.toLocaleString()} sentences`;
            set(`out-${o.id}`, !direct && o.clients.length ? `${detail} · ${o.clients.slice(0, 3).join(", ")}${o.clients.length > 3 ? " …" : ""}` : detail);
        }
        set("lps", st.linesPerSecond);
        set("total", st.totalLines.toLocaleString());
        set("bytes", fmtBytes(st.totalBytes));
        set("receivers", receivers);
        if (st.replay) set("replay", `${st.replay.file} — sentence ${st.replay.index.toLocaleString()} of ${st.replay.total.toLocaleString()}${st.replay.finished ? " (finished)" : st.replay.rounds ? ` (round ${st.replay.rounds + 1})` : ""}`);
        const v = this.live?.values;
        if (!v) return;
        set("lat", fmtCoord(v.lat, "lat"));
        set("lon", fmtCoord(v.lon, "lon"));
        set("sog", `${fmtNum(v.sog, 1)} kn`);
        set("cog", `${fmtNum(v.cog, 0)}°`);
        set("heading", `${fmtNum(v.heading, 0)}°`);
        set("depth", `${fmtNum(v.depth, 1)} m`);
        set("wind", `${fmtNum(v.windSpeed, 1)} kn from ${fmtNum(v.windDirection, 0)}°`);
        set("waterTemp", `${fmtNum(v.waterTemp, 1)} °C`);
        this.plot(v, this.live.targets || []);
    },

    // North-up chart: the vessel's track and the AIS targets around it.
    plot(v, targets) {
        const canvas = this.canvas;
        if (!canvas || !canvas.isConnected) return;
        const last = this.track[this.track.length - 1];
        if (!last || last[0] !== v.lat || last[1] !== v.lon) this.track.push([v.lat, v.lon]);
        if (this.track.length > 600) this.track.shift();
        const dpr = window.devicePixelRatio || 1;
        const w = canvas.clientWidth, hgt = canvas.clientHeight;
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(hgt * dpr); }
        const ctx = canvas.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, hgt);
        const css = getComputedStyle(document.documentElement);
        const color = (name) => css.getPropertyValue(name).trim();
        // nautical miles east / north of the vessel
        const rel = (lat, lon) => [(lon - v.lon) * 60 * Math.cos(v.lat * Math.PI / 180), (lat - v.lat) * 60];
        const points = targets.map((t) => rel(t.lat, t.lon));
        let range = 0.5;
        for (const [x, y] of [...points, ...this.track.map(([la, lo]) => rel(la, lo))]) range = Math.max(range, Math.abs(x), Math.abs(y));
        range *= 1.15;
        const scale = Math.min(w, hgt) / 2 / range;
        const px = ([x, y]) => [w / 2 + x * scale, hgt / 2 - y * scale];
        // range ring
        const ring = [0.5, 1, 2, 5, 10, 20, 50].find((r) => r >= range / 2) || 50;
        ctx.strokeStyle = color("--border-strong");
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(w / 2, hgt / 2, ring * scale, 0, Math.PI * 2); ctx.stroke();
        this.cells.plotInfo.textContent = `north up · ring ${ring} nm · ${plural(targets.length, "AIS target")}`;
        // track
        ctx.strokeStyle = color("--accent");
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        this.track.forEach(([la, lo], i) => { const [x, y] = px(rel(la, lo)); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
        ctx.stroke();
        // a triangle pointing along the course
        const ship = (x, y, course, size, fill) => {
            ctx.save(); ctx.translate(x, y); ctx.rotate(course * Math.PI / 180);
            ctx.beginPath(); ctx.moveTo(0, -size); ctx.lineTo(size * 0.6, size * 0.8); ctx.lineTo(-size * 0.6, size * 0.8); ctx.closePath();
            ctx.fillStyle = fill; ctx.fill(); ctx.restore();
        };
        ctx.font = "10px sans-serif";
        targets.forEach((t, i) => {
            const [x, y] = px(points[i]);
            ship(x, y, t.cog, 6, color("--warn"));
            if (targets.length <= 12) { ctx.fillStyle = color("--text-2"); ctx.fillText(t.name || String(t.mmsi), x + 8, y + 3); }
        });
        ship(w / 2, hgt / 2, v.heading, 8, color("--accent"));
    }
};
