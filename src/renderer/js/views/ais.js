"use strict";
/* AIS targets: the other ships the simulator reports (!AIVDM), and the own ship report (!AIVDO). */
const AisView = {
    mount(view) {
        const root = h("div", { class: "stack" });
        view.appendChild(root);
        this.build(root);
    },

    build(root) {
        clear(root);
        const ais = App.project.ais;
        const changed = () => App.markDirty();
        const rebuild = () => { App.markDirty(); this.build(root); };
        const seconds = (key, min) => numInput(ais[key] / 1000, { min, max: 3600, width: "90px" }, (x) => { ais[key] = Math.round(x * 1000); changed(); });

        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "AIS")),
            h("div", { class: "card-body stack" },
                h("div", { class: "checks" },
                    checkbox("Send AIS targets (!AIVDM)", ais.enabled, (v) => { ais.enabled = v; changed(); }),
                    checkbox("Also report the own vessel (!AIVDO)", ais.ownShip.enabled, (v) => { ais.ownShip.enabled = v; changed(); })),
                h("div", { class: "form-grid" },
                    field("Position report of each target every (s)", seconds("interval", 1)),
                    field("Name and ship data every (s)", seconds("staticInterval", 5)),
                    field("MMSI of the own vessel", numInput(ais.ownShip.mmsi, { min: 0, max: 999999999, step: 1, width: "100%" }, (x) => { ais.ownShip.mmsi = Math.round(x); changed(); }))),
                h("div", { class: "hint" }, "Targets sail straight on their course and turn back 12 nautical miles from the vessel's start position. Targets at anchor, moored or aground stay where they are."))));

        const typeName = (v) => (App.meta.shipTypes.find((t) => t.value === v) || { label: `Type ${v}` }).label;
        const rows = ais.targets.map((t, i) => {
            const on = h("input", { type: "checkbox", checked: t.enabled });
            on.addEventListener("change", () => { t.enabled = on.checked; changed(); });
            return h("tr", { ondblclick: () => this.edit(t, rebuild) },
                h("td", null, on), h("td", null, h("span", { class: "badge" }, `Class ${t.class}`)), h("td", { class: "mono" }, t.mmsi), h("td", null, t.name || h("span", { class: "muted" }, "no name")),
                h("td", null, typeName(t.shipType)), h("td", { class: "small" }, t.class === "A" ? (App.meta.navStatus[t.navStatus] || t.navStatus) : "—"),
                h("td", { class: "mono small" }, `${fmtCoord(t.lat, "lat")}  ${fmtCoord(t.lon, "lon")}`),
                h("td", { class: "num" }, `${fmtNum(t.sog, 1)} kn`), h("td", { class: "num" }, `${fmtNum(t.cog, 0)}°`),
                h("td", { class: "actions" },
                    h("button", { class: "btn small", onclick: () => this.edit(t, rebuild) }, "Edit…"), " ",
                    h("button", { class: "btn small icon", title: "Copy this target", disabled: ais.targets.length >= App.meta.limits.targets, onclick: () => {
                        ais.targets.splice(i + 1, 0, { ...t, id: `ais-${Date.now().toString(36)}`, mmsi: t.mmsi + 1, name: `${t.name} 2`.slice(0, 20), lat: t.lat + 0.01 });
                        rebuild();
                    } }, icon("duplicate")), " ",
                    h("button", { class: "btn small icon", title: "Delete", onclick: () => { ais.targets.splice(i, 1); rebuild(); } }, icon("trash"))));
        });
        const add = () => {
            const s = App.project.vessel.start;
            const t = { id: `ais-${Date.now().toString(36)}`, enabled: true, class: "A", mmsi: 419000000 + Math.floor(Math.random() * 999999), name: "NEW SHIP", callsign: "", destination: "",
                shipType: 70, navStatus: 0, imo: 0, lat: Math.round((s.lat + 0.02) * 1e5) / 1e5, lon: Math.round((s.lon + 0.02) * 1e5) / 1e5, sog: 8, cog: 180, draught: 0, toBow: 40, toStern: 20, toPort: 6, toStarboard: 6 };
            ais.targets.push(t);
            App.markDirty();
            this.build(root);
            this.edit(t, rebuild);
        };
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, `Targets (${ais.targets.length})`),
                h("span", { class: "muted small" }, "Positions here are start positions; the Dashboard chart shows where the targets are now"),
                h("button", { class: "btn small", disabled: ais.targets.length >= App.meta.limits.targets, onclick: add }, "+ Add target")),
            h("div", { class: "card-body flush table-wrap" },
                rows.length ? h("table", null,
                    h("thead", null, h("tr", null, ["On", "Class", "MMSI", "Name", "Ship type", "Status", "Start position", "Speed", "Course", ""].map((x) => h("th", null, x)))),
                    h("tbody", null, rows)) : h("div", { class: "empty" }, "No targets. Add one, or create a project from the “AIS traffic” template."))));
    },

    async edit(t, done) {
        const d = { ...t };
        const n = (key, lo, hi, step) => numInput(d[key], { min: lo, max: hi, step: step || "any", width: "100%" }, (x) => { d[key] = x; });
        const txt = (key, max) => textInput(d[key], { maxlength: max, style: "width:100%;text-transform:uppercase" }, (x) => { d[key] = x.toUpperCase(); });
        const cls = select([{ value: "A", label: "Class A (commercial ships)" }, { value: "B", label: "Class B (small craft)" }], d.class);
        cls.addEventListener("change", () => { d.class = cls.value; });
        const types = App.meta.shipTypes.some((x) => x.value === d.shipType) ? App.meta.shipTypes : [...App.meta.shipTypes, { value: d.shipType, label: `Type ${d.shipType}` }];
        const type = select(types, d.shipType);
        type.addEventListener("change", () => { d.shipType = Number(type.value); });
        const status = select(App.meta.navStatus.map((label, value) => ({ value, label })), d.navStatus);
        status.addEventListener("change", () => { d.navStatus = Number(status.value); });
        const ok = await modal({
            title: "AIS target",
            wide: true,
            body: h("div", { class: "stack" },
                h("div", { class: "form-grid" },
                    field("Class", cls), field("MMSI (9 digits)", n("mmsi", 0, 999999999, 1)), field("Name (20 characters)", txt("name", 20)), field("Call sign (7 characters)", txt("callsign", 7)),
                    field("Ship type", type), field("Navigation status (class A)", status), field("Destination (class A)", txt("destination", 20)), field("IMO number (class A)", n("imo", 0, 999999999, 1))),
                h("div", { class: "section-title" }, "Start position and movement"),
                h("div", { class: "form-grid" },
                    field("Latitude (°, south negative)", n("lat", -89.9, 89.9)), field("Longitude (°, west negative)", n("lon", -180, 180)),
                    field("Speed over ground (kn)", n("sog", 0, 102)), field("Course over ground (°)", n("cog", 0, 359.9))),
                h("div", { class: "section-title" }, "Size (metres from the GPS antenna)"),
                h("div", { class: "form-grid" },
                    field("To bow", n("toBow", 0, 511, 1)), field("To stern", n("toStern", 0, 511, 1)), field("To port", n("toPort", 0, 63, 1)), field("To starboard", n("toStarboard", 0, 63, 1)),
                    field("Draught (m, class A)", n("draught", 0, 25.5)))),
            buttons: [{ label: "Cancel", value: false }, { label: "OK", class: "primary", value: true }]
        });
        if (!ok) return;
        Object.assign(t, d);
        done();
    }
};
