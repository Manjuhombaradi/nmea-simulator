"use strict";
/* Outputs: where the sentences are sent (TCP server, TCP client, UDP, serial port), each with its own switch and filter. */
const OutputsView = {
    mount(view) {
        const root = h("div", { class: "stack" });
        view.appendChild(root);
        this.statusCells = new Map();
        this.build(root);
        return App.on("status", () => this.showStatus());
    },

    typeLabel: { "tcp-server": "TCP server", "tcp-client": "TCP client", udp: "UDP", serial: "Serial port" },
    // true when the output's data leaves this computer over the network
    exposed(o) {
        if (o.type === "serial") return false;
        return o.type === "tcp-server" ? o.listen === "all" : !["127.0.0.1", "localhost", "::1"].includes(o.host);
    },
    describe(o) {
        if (o.type === "tcp-server") return `Receivers connect to TCP port ${o.port} — ${o.listen === "all" ? "from any computer on the network" : "from this computer only"}`;
        if (o.type === "tcp-client") return `Connects to ${o.host}, TCP port ${o.port}`;
        if (o.type === "serial") return o.path ? `Sends on ${o.path} at ${o.baudRate} baud` : "No serial port chosen yet";
        return `Sends UDP datagrams to ${o.host}, port ${o.port}`;
    },

    build(root) {
        clear(root);
        this.statusCells.clear();
        const p = App.project;
        const rebuild = () => { App.markDirty(); this.build(root); };
        const rows = p.outputs.map((o, i) => {
            const on = h("input", { type: "checkbox", checked: o.enabled, title: "Switch this output on or off (also while running)" });
            on.addEventListener("change", () => { o.enabled = on.checked; App.markDirty(); this.showStatus(); });
            const status = h("td");
            this.statusCells.set(o.id, status);
            const exposed = this.exposed(o);
            return h("tr", { ondblclick: () => this.edit(o, rebuild) },
                h("td", null, on), h("td", { style: { fontWeight: 600 } }, o.name), h("td", null, this.typeLabel[o.type]),
                h("td", null, this.describe(o), exposed ? h("span", { class: "badge warn", style: { marginLeft: "6px" }, title: "NMEA 0183 has no login and no encryption" }, "network") : null),
                h("td", { class: "small" }, o.filter.length ? o.filter.join(", ") : h("span", { class: "muted" }, "everything")),
                status,
                h("td", { class: "actions" },
                    h("button", { class: "btn small", onclick: () => this.edit(o, rebuild) }, "Edit…"), " ",
                    h("button", { class: "btn small icon", title: "Delete", onclick: () => { p.outputs.splice(i, 1); rebuild(); } }, icon("trash"))));
        });
        const add = (type) => {
            const used = new Set(p.outputs.map((x) => x.port));
            let port = App.meta.defaultPort;
            while (type === "tcp-server" && used.has(port)) port++;
            const o = { id: `out-${Date.now().toString(36)}`, name: this.typeLabel[type], type, enabled: true, port, listen: "localhost", host: "127.0.0.1", path: "", baudRate: 4800, filter: [] };
            p.outputs.push(o);
            App.markDirty();
            this.build(root);
            this.edit(o, rebuild);
        };
        const full = p.outputs.length >= App.meta.limits.outputs;
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, `Outputs (${p.outputs.length})`),
                h("div", { class: "btn-group" },
                    h("button", { class: "btn small", disabled: full, onclick: () => add("tcp-server") }, "+ TCP server"),
                    h("button", { class: "btn small", disabled: full, onclick: () => add("tcp-client") }, "+ TCP client"),
                    h("button", { class: "btn small", disabled: full, onclick: () => add("udp") }, "+ UDP"),
                    h("button", { class: "btn small", disabled: full, onclick: () => add("serial") }, "+ Serial port"))),
            h("div", { class: "card-body flush table-wrap" },
                rows.length ? h("table", null,
                    h("thead", null, h("tr", null, ["On", "Name", "Type", "Connection", "Sentences", "Status", ""].map((x) => h("th", null, x)))),
                    h("tbody", null, rows)) : h("div", { class: "empty" }, "No outputs. Add one to send the sentences somewhere."))));
        root.appendChild(h("div", { class: "notice" },
            h("b", null, "Which one do I need? "),
            "TCP server: the receiving program connects to this computer (OpenCPN, most chart plotters and test tools). ",
            "TCP client: the simulator connects to a device or program that listens. ",
            "UDP: the sentences are sent without a connection, to one address or to every device on the network (broadcast). ",
            "Serial port: a COM port or USB-to-serial adapter wired to the device, as on a boat; 4800 baud carries about six sentences per second. ",
            "NMEA 0183 has no login and no encryption, so only open an output to the network on networks you trust."));
        this.showStatus();
    },

    showStatus() {
        const byId = new Map((App.status.outputs || []).map((o) => [o.id, o]));
        for (const [id, cell] of this.statusCells) {
            const cfg = App.project.outputs.find((o) => o.id === id);
            const st = byId.get(id);
            let badge, text = "";
            if (!cfg?.enabled) badge = h("span", { class: "badge" }, "off");
            else if (!App.running) badge = h("span", { class: "badge" }, "starts with the simulator");
            else if (!st) badge = h("span", { class: "badge warn" }, "starting");
            else {
                badge = h("span", { class: `badge ${st.state === "running" ? "good" : st.state === "error" ? "bad" : "warn"}`, title: st.error || "" }, st.state === "running" ? "sending" : st.state === "error" ? "problem" : st.state);
                text = st.state === "error" ? st.error : `${st.type === "udp" || st.type === "serial" ? "" : `${plural(st.clients.length, "receiver")} · `}${st.lines.toLocaleString()} sentences`;
                if (st.skipped) text += ` · ${st.skipped.toLocaleString()} skipped: the port is too slow for the rates chosen`;
            }
            const key = `${badge.textContent}|${badge.className}|${text}`;
            if (cell.dataset.key === key) continue;
            cell.dataset.key = key;
            appendChildren(clear(cell), [badge, text ? h("div", { class: "muted small", style: { maxWidth: "260px" } }, text) : null]);
        }
    },

    async edit(o, done) {
        const d = { ...o, filter: [...o.filter] };
        const name = textInput(d.name, { maxlength: 60, style: "width:100%" }, (x) => { d.name = x || this.typeLabel[d.type]; });
        const port = numInput(d.port, { min: 1, max: 65535, step: 1, width: "100%" }, (x) => { d.port = Math.round(x); });
        const body = h("div", { class: "stack" });
        const draw = () => {
            clear(body);
            const fields = [field("Name", name)];
            if (d.type === "tcp-server") {
                const listen = select([{ value: "localhost", label: "This computer only (recommended)" }, { value: "all", label: "Any computer on the network" }], d.listen);
                listen.addEventListener("change", () => { d.listen = listen.value; draw(); });
                fields.push(field("TCP port", port, `The usual port for NMEA over a network is ${App.meta.defaultPort}`), field("Who may connect", listen));
            } else if (d.type === "serial") {
                const portSel = h("select", { style: "width:100%" });
                const fill = (ports) => {
                    clear(portSel);
                    const known = ports.some((x) => x.path === d.path);
                    if (!d.path) portSel.appendChild(h("option", { value: "" }, ports.length ? "Choose a port…" : "No serial ports found"));
                    if (d.path && !known) portSel.appendChild(h("option", { value: d.path }, `${d.path} (not connected now)`));
                    for (const x of ports) portSel.appendChild(h("option", { value: x.path }, x.label ? `${x.path} — ${x.label}` : x.path));
                    portSel.value = d.path;
                };
                fill(this.ports || []);
                const load = () => api.app("listSerialPorts").then((ports) => { this.ports = ports; fill(ports); }, (err) => toast(err.message, "error"));
                if (!this.ports) load();
                portSel.addEventListener("change", () => { d.path = portSel.value; });
                const baud = select(App.meta.baudRates.map((b) => ({ value: b, label: `${b} baud${b === 4800 ? " (NMEA 0183 standard)" : b === 38400 ? " (usual for AIS)" : ""}` })), d.baudRate);
                baud.addEventListener("change", () => { d.baudRate = Number(baud.value); });
                fields.push(field("Serial port", h("div", { class: "row" }, portSel, h("button", { class: "btn small", title: "Look for ports again (after plugging in an adapter)", onclick: load }, "Refresh")),
                    "A COM port or USB-to-serial adapter. Close other programs that use the same port."),
                    field("Speed", baud, "8 data bits, no parity, 1 stop bit. 4800 baud carries about six sentences per second; more are skipped."));
            } else {
                const host = textInput(d.host, { maxlength: 253, class: "mono", style: "width:100%" }, (x) => { d.host = x.trim() || "127.0.0.1"; draw(); });
                const hint = d.type === "udp" && App.meta.network.broadcast.length
                    ? h("span", null, "Broadcast to every device: ", App.meta.network.broadcast.map((b) => h("button", { class: "btn small ghost mono", onclick: () => { d.host = b; draw(); } }, b)))
                    : d.type === "udp" ? "An address, or a broadcast address such as 192.168.1.255" : "Address or name of the device that listens";
                fields.push(field(d.type === "udp" ? "Send to address" : "Connect to address", host, hint), field(d.type === "udp" ? "UDP port" : "TCP port", port));
            }
            body.appendChild(h("div", { class: "form-grid two" }, fields));
            if (this.exposed(d)) body.appendChild(h("div", { class: "notice warn" }, "This output leaves this computer. NMEA 0183 has no login and no encryption: anyone on that network can read the data. Allow the port in this computer's firewall if receivers cannot connect."));
            // filter
            const kinds = [...App.meta.sentences.map((s) => s.id), "AIS", "CUSTOM"];
            const allOn = d.filter.length === 0;
            const boxes = kinds.map((k) => checkbox(k === "CUSTOM" ? "Custom" : k, allOn || d.filter.includes(k), (v) => {
                const set = new Set(d.filter.length ? d.filter : kinds);
                if (v) set.add(k); else set.delete(k);
                d.filter = set.size === kinds.length ? [] : kinds.filter((x) => set.has(x));
                if (!set.size) { toast("An output without sentences sends nothing; all types were switched on again", "warn"); d.filter = []; draw(); }
            }));
            body.appendChild(h("div", null, h("div", { class: "section-title" }, "Sentence types this output carries"), h("div", { class: "checks" }, boxes)));
        };
        draw();
        const ok = await modal({ title: `${this.typeLabel[d.type]} output`, wide: true, body, buttons: [{ label: "Cancel", value: false }, { label: "OK", class: "primary", value: true }] });
        if (!ok) return;
        if ((d.type === "tcp-client" || d.type === "udp") && !/^[A-Za-z0-9.:_-]+$/.test(d.host)) { toast("The address may only contain letters, digits, dots, colons and dashes", "error"); return; }
        Object.assign(o, d);
        done();
    }
};
