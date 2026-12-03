"use strict";
/* Monitor: every sentence as it is sent. Lines are only collected while this view is open. */
const MONITOR_MAX_LINES = 2000;
const Monitor = {
    filter: "",
    paused: false,
    follow: true,
    kept: [], // { time, kind, line, bad }

    mount(view) {
        view.className = "fill";
        const search = h("input", { class: "search", placeholder: "Filter, e.g. GGA or AIVDM or a value…", value: this.filter });
        const list = h("div", { class: "pane-scroll mon-list" });
        const count = h("span", { class: "muted small" });
        const pauseBtn = h("button", { class: "btn small" });
        const matches = (l) => !this.filter || l.line.toLowerCase().includes(this.filter.toLowerCase());
        const row = (l) => h("div", { class: `mon-line ${l.bad ? "bad" : ""}`, title: l.bad ? "Sent with a wrong checksum (fault injection)" : "" },
            h("span", { class: "t" }, fmtTime(new Date(l.time).toISOString())), h("span", { class: `k k-${l.kind === "AIS" ? "ais" : l.kind === "CUSTOM" ? "custom" : "std"}` }, l.kind === "CUSTOM" ? "custom" : l.kind), h("span", null, l.line));
        const showCount = () => { count.textContent = App.running ? `${list.childElementCount.toLocaleString()} lines shown (newest ${MONITOR_MAX_LINES.toLocaleString()} kept)` : "Start the simulator to see the sentences"; };
        const render = () => {
            clear(list);
            const frag = document.createDocumentFragment();
            for (const l of this.kept) if (matches(l)) frag.appendChild(row(l));
            list.appendChild(frag);
            if (this.follow) list.scrollTop = list.scrollHeight;
            showCount();
        };
        const drawPause = () => { pauseBtn.textContent = this.paused ? "▶ Resume" : "Pause"; pauseBtn.classList.toggle("primary", this.paused); };
        pauseBtn.onclick = () => { this.paused = !this.paused; drawPause(); };
        drawPause();
        search.addEventListener("input", debounce(() => { this.filter = search.value; render(); }, 200));
        view.appendChild(h("div", { class: "toolbar" }, search, pauseBtn,
            checkbox("Follow", this.follow, (v) => { this.follow = v; }),
            h("button", { class: "btn small", onclick: () => { this.kept = []; render(); } }, "Clear"),
            h("button", { class: "btn small", onclick: () => attempt(() => api.app("saveText", "nmea-monitor.nmea", this.kept.filter(matches).map((l) => l.line).join("\r\n") + "\r\n"), (f) => f && `Saved to ${f}`) }, "Save as log…"),
            h("span", { class: "spacer" }), count));
        view.appendChild(h("div", { class: "card pane", style: { flex: 1, overflow: "hidden" } }, list));
        render();
        api.nmea("setMonitor", true).catch(() => {});
        // lines arrive in batches (at most every 200 ms); one DOM update per batch
        const offLines = App.on("lines", (batch) => {
            if (this.paused) return;
            for (const l of batch) this.kept.push(l);
            if (this.kept.length > MONITOR_MAX_LINES) this.kept.splice(0, this.kept.length - MONITOR_MAX_LINES);
            const frag = document.createDocumentFragment();
            for (const l of batch) if (matches(l)) frag.appendChild(row(l));
            list.appendChild(frag);
            while (list.childElementCount > MONITOR_MAX_LINES) list.removeChild(list.firstChild);
            if (this.follow) list.scrollTop = list.scrollHeight;
            showCount();
        });
        const offStatus = App.on("status", showCount);
        return () => { offLines(); offStatus(); api.nmea("setMonitor", false).catch(() => {}); };
    }
};
