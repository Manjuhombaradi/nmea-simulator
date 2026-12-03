"use strict";
/* Application shell: state, navigation, project handling and start / stop of the simulator. */

const App = {
    meta: null,
    settings: {},
    project: null,
    projectPath: null,
    dirty: false,
    status: { state: "stopped", outputs: [] },
    logs: [],
    listeners: {},
    currentView: null,
    unmount: null,
    starting: null, // in-flight start() promise

    on(event, cb) {
        (this.listeners[event] = this.listeners[event] || []).push(cb);
        return () => { this.listeners[event] = this.listeners[event].filter((x) => x !== cb); };
    },
    emit(event, data) {
        for (const cb of this.listeners[event] || []) {
            try { cb(data); } catch (err) { console.error(err); }
        }
    },

    get running() { return this.status.state === "running"; },

    async updateSettings(patch) {
        this.settings = await api.app("setSettings", patch);
        return this.settings;
    },

    // ------------------------------------------------------------ project
    setProject(project, path) {
        this.project = project;
        this.projectPath = path || null;
        this.dirty = false;
        this.refreshChrome();
        this.autosave();
        this.pushUpdate();
        this.emit("project", project);
        if (this.currentView) this.navigate(this.currentView);
    },
    // Every edit goes through here: the running simulator takes the change at once (no restart needed).
    markDirty() {
        this.dirty = true;
        this.refreshChrome();
        this.autosave();
        this.pushUpdate();
        this.emit("project-changed", this.project);
    },
    // The renderer owns the project file path; main only stores what it is given.
    autosave: debounce(() => { api.app("autosave", App.project, App.projectPath, App.dirty).catch(() => {}); }, 800),
    pushUpdate: debounce(() => {
        if (!App.running) return;
        api.nmea("update", App.project).catch((err) => toast(App.cleanError(err), "error"));
    }, 250),
    cleanError: (err) => String(err?.message || err).replace(/^\[[a-z-]+\]\s*/, ""),

    async save(saveAs = false) {
        const file = await attempt(() => api.app("saveProject", this.project, saveAs, this.projectPath));
        if (file) {
            this.projectPath = file;
            this.dirty = false;
            this.refreshChrome();
            this.autosave();
            toast(`Project saved to ${file}`, "success");
        }
    },
    async confirmDiscard() {
        if (!this.dirty) return true;
        return confirmDialog("Unsaved changes", "The current project has unsaved changes. Discard them?", "Discard", true);
    },
    async openProject(file) {
        if (!(await this.confirmDiscard())) return;
        const r = await attempt(() => (file ? api.app("openProjectFile", file) : api.app("openProject")));
        if (!r || !(await this.reviewOpenedProject(r))) return;
        this.setProject(r.project, r.path);
        toast(`Opened ${r.path}`, "success");
    },
    // Shows what a project file sends onto the network before it is used. Resolves true to open it.
    async reviewOpenedProject(r) {
        const warnings = [...(r.warnings || [])];
        if (r.project.replay.enabled && !r.replayFileKnown) {
            // a project from someone else must not decide which file of this computer is sent out
            r.project.replay.enabled = false;
            warnings.push(`Replay was switched off: the log file “${r.project.replay.file}” has to be chosen on this computer first (Replay → Browse).`);
        }
        if (!warnings.length) return true;
        const choice = await modal({
            title: "Check where this project sends data",
            wide: true,
            body: h("div", { class: "stack", style: { gap: "12px" } },
                h("div", null, `“${r.project.name}” (${r.path}) comes with the settings below. Projects you receive from others decide where the simulator sends data, so check them before you start.`),
                warningList(warnings),
                h("div", { class: "muted small" }, "“Open for this computer only” switches every output to this computer. You can change everything later in Outputs.")),
            buttons: [
                { label: "Cancel", value: false },
                { label: "Open for this computer only", value: "local" },
                { label: "Open project", class: "primary", value: true }
            ]
        });
        if (choice === "local") {
            for (const o of r.project.outputs) {
                o.listen = "localhost";
                if (o.type === "tcp-client" || o.type === "udp") o.host = "127.0.0.1";
            }
            return true;
        }
        return choice === true;
    },
    async newProject() {
        const templates = [
            { id: "demo", title: "Demo vessel", desc: "A vessel sailing in a circle with GPS, heading, depth, wind and water sentences and four AIS ships nearby." },
            { id: "gps", title: "GPS receiver", desc: "Only the GPS sentences (GGA, RMC, GLL, VTG, GSA, GSV, ZDA) of a receiver at anchor." },
            { id: "ais", title: "AIS traffic", desc: "The demo vessel in busy water: 30 ships around it for testing AIS displays." },
            { id: "empty", title: "Empty", desc: "Nothing switched on. Choose the sentences yourself." }
        ];
        let chosen = "demo";
        const grid = h("div", { class: "choice-grid" });
        const draw = () => {
            clear(grid);
            for (const t of templates) {
                grid.appendChild(h("button", { class: `choice ${chosen === t.id ? "selected" : ""}`, onclick: () => { chosen = t.id; draw(); } },
                    h("div", { class: "choice-title" }, t.title), h("div", { class: "choice-desc" }, t.desc)));
            }
        };
        draw();
        const ok = await modal({ title: "New project", wide: true, body: grid, buttons: [{ label: "Cancel", value: false }, { label: "Create", class: "primary", value: true }] });
        if (!ok || !(await this.confirmDiscard())) return;
        const project = await attempt(() => api.app("newFromTemplate", chosen));
        if (project) this.setProject(project, null);
    },
    async menu(command) {
        switch (command) {
            case "new": return this.newProject();
            case "open": return this.openProject();
            case "save": return this.save(false);
            case "saveAs": return this.save(true);
            case "start": return this.start();
            case "stop": return this.stop();
            case "monitor": return this.navigate("monitor");
            case "help": return this.navigate("help");
        }
    },

    // ------------------------------------------------------------ start / stop
    // Returns a promise resolving to true when the simulator is running afterwards.
    // Calls made while a start is in progress (double click, menu + button) share the same promise.
    start() {
        if (!this.starting) {
            this.starting = this.startNow().finally(() => {
                this.starting = null;
                this.refreshChrome();
                this.emit("start-busy", false);
            });
            this.refreshChrome();
            this.emit("start-busy", true);
        }
        return this.starting;
    },
    async startNow() {
        if (this.running) return true;
        if (this.status.state !== "stopped") return false;
        const outputs = this.project.outputs.filter((o) => o.enabled);
        if (!outputs.length) {
            const go = await confirmDialog("No output is switched on", "The sentences are generated but go nowhere. You can still watch them in the Monitor.", "Start anyway");
            if (!go) { this.navigate("outputs"); return false; }
        }
        for (const o of outputs.filter((x) => x.type === "tcp-server")) {
            if (!(await this.ensurePortFree(o))) return false;
        }
        try {
            await api.nmea("start", this.project);
            toast("Simulator running", "success");
            return true;
        } catch (err) {
            const replay = err.message.startsWith("[replay-file]");
            modal({
                title: "The simulator could not start",
                body: h("div", { class: "stack" }, h("div", null, this.cleanError(err)),
                    h("div", { class: "muted small" }, replay ? "Open Replay and choose the log file again." : "Details are in the Logs view. Check Outputs (ports, addresses) and try again.")),
                buttons: [replay ? { label: "Open Replay", onClick: () => this.navigate("replay") } : { label: "Open Outputs", onClick: () => this.navigate("outputs") },
                    { label: "Open Logs", onClick: () => this.navigate("logs") }, { label: "Close", class: "primary", value: null }]
            });
            return false;
        }
    },
    // Offers a free port when the output's port is taken; returns true when the output can start.
    async ensurePortFree(output) {
        const others = this.project.outputs.filter((o) => o !== output && o.type === "tcp-server").map((o) => o.port);
        const r = await api.app("checkPort", output.port, others).catch(() => ({ free: true }));
        if (r.free) return true;
        const choice = await modal({
            title: "Port not available",
            body: h("div", { class: "stack" }, h("div", null, `${output.name}: ${r.message}`),
                r.suggestedPort ? h("div", null, "Port ", h("b", null, r.suggestedPort), " is free. Use it instead? Receivers must then connect to the new port.") : null),
            buttons: [
                { label: "Cancel", value: null },
                { label: "Change in Outputs", value: "outputs" },
                r.suggestedPort ? { label: `Use port ${r.suggestedPort}`, class: "primary", value: "use" } : null
            ].filter(Boolean)
        });
        if (choice === "outputs") this.navigate("outputs");
        if (choice !== "use") return false;
        output.port = r.suggestedPort;
        this.markDirty();
        return true;
    },
    async stop() {
        if (!this.running) return;
        await attempt(() => api.nmea("stop"), "Simulator stopped");
    },

    // ------------------------------------------------------------ chrome
    refreshChrome() {
        document.getElementById("project-name").textContent = this.project?.name || "Untitled";
        document.getElementById("project-name").title = this.projectPath || "Not saved to a file yet";
        document.getElementById("dirty-flag").classList.toggle("hidden", !this.dirty);
        const st = this.status.state;
        const pill = document.getElementById("server-pill");
        pill.className = `pill ${st}`;
        const labels = { stopped: "Stopped", starting: "Starting…", running: "Running", stopping: "Stopping…" };
        let text = labels[st] || st;
        if (st === "running") {
            const receivers = (this.status.outputs || []).reduce((n, o) => n + (o.type === "serial" ? 0 : (o.clients || []).length), 0);
            text += ` · ${this.status.linesPerSecond || 0} sentences/s · ${plural(receivers, "receiver")}`;
        }
        document.getElementById("server-pill-text").textContent = text;
        pill.title = this.status.error || "";
        const active = st === "running" || st === "stopping";
        document.getElementById("btn-start").classList.toggle("hidden", active);
        document.getElementById("btn-start").disabled = st === "starting" || !!this.starting;
        document.getElementById("btn-stop").classList.toggle("hidden", !active);
        this.renderNav();
    },

    views: [
        { section: "Simulator" },
        { id: "dashboard", label: "Dashboard", icon: "◉" },
        { id: "vessel", label: "Vessel", icon: "▲" },
        { id: "sentences", label: "Sentences", icon: "≡" },
        { id: "ais", label: "AIS Targets", icon: "◆" },
        { id: "outputs", label: "Outputs", icon: "⇄" },
        { section: "Testing" },
        { id: "faults", label: "Faults", icon: "⚠" },
        { id: "replay", label: "Replay", icon: "↻" },
        { id: "monitor", label: "Monitor", icon: "≋" },
        { section: "Tools" },
        { id: "logs", label: "Logs", icon: "☰" },
        { id: "help", label: "Help", icon: "?" }
    ],

    // badge text for a navigation entry, or null
    navBadge(id) {
        const p = this.project;
        if (id === "logs") {
            const errors = this.logs.filter((l) => l.level === "error").length;
            return errors ? { text: errors, title: `${errors} error(s)` } : null;
        }
        if (id === "faults" && p && (p.faults.badChecksum > 0 || p.faults.drop > 0 || p.faults.noFix || p.faults.freeze)) return { text: "on", title: "Fault injection is active" };
        if (id === "replay" && p?.replay.enabled) return { text: "on", title: "A recorded log is played instead of the simulated vessel" };
        if (id === "outputs" && (this.status.outputs || []).some((o) => o.state === "error")) return { text: "!", title: "An output has a problem" };
        return null;
    },
    navKey: "",
    renderNav() {
        // only rebuilt when something visible changed (status updates arrive often)
        const key = JSON.stringify([this.currentView, this.views.map((v) => v.id && this.navBadge(v.id))]);
        if (key === this.navKey) return;
        this.navKey = key;
        const nav = clear(document.getElementById("nav"));
        for (const v of this.views) {
            if (v.section) { nav.appendChild(h("div", { class: "nav-section" }, v.section)); continue; }
            const badge = this.navBadge(v.id);
            nav.appendChild(h("button", { class: `nav-item ${this.currentView === v.id ? "active" : ""}`, onclick: () => this.navigate(v.id) },
                h("span", { class: "ico" }, v.icon), v.label, badge ? h("span", { class: "count", title: badge.title }, badge.text) : null));
        }
    },

    navigate(id) {
        if (this.unmount) { try { this.unmount(); } catch (err) { console.error(err); } }
        this.unmount = null;
        this.currentView = id;
        const view = document.getElementById("view");
        clear(view);
        view.className = "";
        view.scrollTop = 0;
        const def = this.views.find((v) => v.id === id);
        document.getElementById("view-title").textContent = def?.label || "";
        const impl = { dashboard: Dashboard, vessel: VesselView, sentences: SentencesView, ais: AisView, outputs: OutputsView, faults: FaultsView, replay: ReplayView, monitor: Monitor, logs: Logs, help: Help }[id];
        this.unmount = impl.mount(view) || null;
        this.renderNav();
    },

    toggleTheme() {
        const cur = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
        document.documentElement.dataset.theme = cur;
        try { localStorage.setItem("theme", cur); } catch (_) { /* ignore */ }
    },

    async init() {
        this.meta = await api.app("getInitialData");
        this.settings = this.meta.settings;
        this.project = this.meta.project;
        this.projectPath = this.meta.projectPath || null;
        this.dirty = !!this.meta.dirty; // unsaved edits from the last session (kept in last-project.json)
        let theme = null;
        try { theme = localStorage.getItem("theme"); } catch (_) { /* ignore */ }
        document.documentElement.dataset.theme = theme || (this.meta.darkMode ? "dark" : "light");
        document.getElementById("app-version").textContent = `v${this.meta.version}`;
        document.getElementById("theme-toggle").onclick = () => this.toggleTheme();
        document.getElementById("btn-start").onclick = () => this.start();
        document.getElementById("btn-stop").onclick = () => this.stop();
        document.getElementById("btn-save").onclick = () => this.save(false);
        document.getElementById("btn-open").onclick = () => this.openProject();
        document.getElementById("btn-new").onclick = () => this.newProject();

        api.on("nmea-status", (s) => {
            this.status = s;
            this.refreshChrome();
            this.emit("status", s);
        });
        api.on("nmea-lines", (batch) => this.emit("lines", batch));
        // main batches log entries (at most every 250 ms)
        api.on("log-batch", (batch) => {
            if (!Array.isArray(batch) || !batch.length) return;
            for (const l of batch) this.logs.push(l);
            if (this.logs.length > 5000) this.logs.splice(0, this.logs.length - 5000);
            if (batch.some((l) => l.level === "error")) this.renderNav();
            this.emit("log-batch", batch);
        });
        api.on("menu", (cmd) => this.menu(cmd));
        api.on("open-file", (file) => this.openProject(file));

        this.status = await api.nmea("getStatus");
        this.refreshChrome();
        this.navigate("dashboard");
        // one status poll for the whole window while the simulator runs (counters, receivers); the views listen to "status"
        setInterval(async () => {
            if (!this.running || document.hidden) return;
            try { this.status = await api.nmea("getStatus"); } catch (_) { return; }
            this.refreshChrome();
            this.emit("status", this.status);
        }, 1000);
        if (this.meta.projectError) toast(`Could not open project: ${this.meta.projectError}`, "error");
        // a project file was opened while the restored session has unsaved changes: ask before replacing it
        if (this.meta.openFile) await this.openProject(this.meta.openFile);
        if (this.meta.startRequested || this.settings.autoStart) await this.start();
    }
};

window.addEventListener("DOMContentLoaded", () => App.init().catch((err) => {
    document.body.textContent = `Failed to start UI: ${err.message}`;
}));
