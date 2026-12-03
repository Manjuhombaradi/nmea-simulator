"use strict";
/* Replay: play a recorded NMEA log instead of the simulated vessel. */
const ReplayView = {
    mount(view) {
        const root = h("div", { class: "stack" });
        view.appendChild(root);
        const progress = h("div", { class: "muted" });
        this.build(root, progress);
        const show = () => {
            const r = App.status.replay;
            progress.textContent = App.running && r
                ? `Playing: sentence ${r.index.toLocaleString()} of ${r.total.toLocaleString()}${r.finished ? " — finished" : r.rounds ? ` — round ${r.rounds + 1}` : ""}`
                : App.project.replay.enabled ? "Starts with the simulator." : "";
        };
        show();
        return App.on("status", show);
    },

    build(root, progress) {
        clear(root);
        const r = App.project.replay;
        const changed = () => { App.markDirty(); App.renderNav(); };
        const fileLabel = h("span", { class: "code", style: { wordBreak: "break-all" } }, r.file || "No file chosen");
        const browse = h("button", { class: "btn", onclick: async () => {
            const file = await attempt(() => api.app("pickReplayFile"));
            if (!file) return;
            r.file = file;
            changed();
            this.build(root, progress);
        } }, "Browse…");
        const on = checkbox("Replay this log instead of the simulated vessel", r.enabled, async (v) => {
            if (v && !r.file) { toast("Choose a log file first", "warn"); this.build(root, progress); return; }
            if (v && !(await api.app("replayFileKnown", r.file).catch(() => false))) {
                toast("Choose the log file again with Browse: it was not chosen on this computer", "warn");
                this.build(root, progress);
                return;
            }
            r.enabled = v;
            changed();
        });
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Recorded log")),
            h("div", { class: "card-body stack" },
                h("div", { class: "row wrap" }, fileLabel, browse),
                on,
                h("div", { class: "form-grid" },
                    field("Speed", numInput(r.speed, { min: 0.1, max: 100, width: "100%" }, (x) => { r.speed = x; changed(); }), "1 = as recorded, 10 = ten times faster"),
                    field("At the end of the log", (() => {
                        const s = select([{ value: "loop", label: "Start again from the beginning" }, { value: "stop", label: "Stop sending" }], r.loop ? "loop" : "stop");
                        s.addEventListener("change", () => { r.loop = s.value === "loop"; changed(); });
                        return s;
                    })()),
                    field("Sentences per second, if the log has no times", numInput(r.rate, { min: 1, max: 1000, width: "100%" }, (x) => { r.rate = x; changed(); }))),
                progress)));
        root.appendChild(h("div", { class: "notice" },
            h("b", null, "How it works. "),
            "The file is a plain text log with one sentence per line; anything in front of the “$” or “!” (a logger's time stamp) is ignored. ",
            "The pace follows the time inside GGA, RMC, ZDA or GLL sentences, so the log plays as fast as it was recorded. ",
            "The sentences are sent unchanged, with the times of the recording. Output filters and transmission faults still apply. ",
            "While a log is replayed, the Vessel, Sentences and AIS settings are not used."));
    }
};
