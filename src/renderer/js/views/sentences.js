"use strict";
/* Sentences: which sentence types are sent, how often, and custom (proprietary) sentences. */
const SentencesView = {
    mount(view) {
        const root = h("div", { class: "stack" });
        view.appendChild(root);
        this.examples = new Map();
        this.customExamples = new Map();
        this.build(root);
        this.refreshSamples();
        // while running the examples show what was sent last (a status arrives every second)
        return App.on("status", () => this.refreshSamples());
    },

    refreshSamples: debounce(async () => {
        const self = SentencesView;
        let res;
        try { res = await api.nmea("samples", App.project); } catch (_) { return; }
        for (const [id, el] of self.examples) {
            const lines = res.sentences[id] || [];
            const text = lines[0] ? (lines.length > 1 ? `${lines[0]}  (+${lines.length - 1} more)` : lines[0]) : "";
            if (el.textContent !== text) el.textContent = text;
        }
        for (const [id, el] of self.customExamples) {
            const r = res.custom[id] || {};
            const text = r.error ? `Problem: ${r.error}` : `${r.line || ""}${r.long ? "   (longer than the 82 characters NMEA 0183 allows)" : ""}`;
            if (el.textContent !== text) el.textContent = text;
            el.classList.toggle("bad-text", !!r.error);
        }
    }, 150),

    build(root) {
        clear(root);
        this.examples.clear();
        this.customExamples.clear();
        const p = App.project;
        const changed = () => { App.markDirty(); this.refreshSamples(); };
        const seconds = (obj) => numInput(obj.interval / 1000, { min: App.meta.limits.minInterval / 1000, max: App.meta.limits.maxInterval / 1000, width: "80px" }, (x) => { obj.interval = Math.round(x * 1000); changed(); });

        const tbody = h("tbody");
        for (const sen of p.sentences) {
            const def = App.meta.sentences.find((d) => d.id === sen.id);
            const on = h("input", { type: "checkbox", checked: sen.enabled, title: "Send this sentence" });
            on.addEventListener("change", () => { sen.enabled = on.checked; changed(); });
            const talker = textInput(sen.talker, { maxlength: 2, placeholder: def.gnss ? p.vessel.gnssTalker : def.talker, style: "width:52px;text-transform:uppercase", class: "mono", title: "Two letters; empty uses the usual talker" }, (x) => {
                sen.talker = /^[A-Za-z]{2}$/.test(x) ? x.toUpperCase() : "";
                talker.value = sen.talker;
                changed();
            });
            const example = h("span", { class: "mono example" });
            this.examples.set(sen.id, example);
            tbody.appendChild(h("tr", null,
                h("td", null, on), h("td", { class: "mono", style: { fontWeight: 600 } }, sen.id), h("td", null, def.name),
                h("td", null, talker), h("td", null, seconds(sen), h("span", { class: "muted small" }, " s")), h("td", { style: { maxWidth: "460px" } }, example)));
        }
        const all = (on) => { for (const s of p.sentences) s.enabled = on; changed(); this.build(root); this.refreshSamples(); };
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Standard sentences"),
                h("span", { class: "muted small" }, "Changes apply at once, also while the simulator runs"),
                h("div", { class: "btn-group" }, h("button", { class: "btn small", onclick: () => all(true) }, "All on"), h("button", { class: "btn small", onclick: () => all(false) }, "All off"))),
            h("div", { class: "card-body flush table-wrap" },
                h("table", null,
                    h("thead", null, h("tr", null, ["On", "Type", "Carries", "Talker", "Every", "Example"].map((x) => h("th", null, x)))),
                    tbody))));

        // ---- custom sentences
        const rows = p.custom.map((c, i) => {
            const on = h("input", { type: "checkbox", checked: c.enabled });
            on.addEventListener("change", () => { c.enabled = on.checked; changed(); });
            const example = h("div", { class: "mono example small" });
            this.customExamples.set(c.id, example);
            return h("tr", null,
                h("td", null, on),
                h("td", null, textInput(c.name, { maxlength: 60, style: "width:180px" }, (x) => { c.name = x || "Custom sentence"; changed(); })),
                h("td", null, textInput(c.template, { maxlength: 400, class: "mono", style: "width:100%;min-width:300px", placeholder: "$PXXX,{time},{depth:1}" }, (x) => { c.template = x; changed(); }), example),
                h("td", null, seconds(c), h("span", { class: "muted small" }, " s")),
                h("td", { class: "actions" }, h("button", { class: "btn small icon", title: "Delete", onclick: () => { p.custom.splice(i, 1); changed(); this.build(root); this.refreshSamples(); } }, icon("trash"))));
        });
        const add = () => {
            p.custom.push({ id: `custom-${Date.now().toString(36)}`, name: "Custom sentence", enabled: true, interval: 1000, template: "$PXXX,{time},{depth:1}" });
            changed();
            this.build(root);
            this.refreshSamples();
        };
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, `Custom sentences (${p.custom.length})`),
                h("button", { class: "btn small", disabled: p.custom.length >= App.meta.limits.custom, onclick: add }, "+ Add sentence")),
            h("div", { class: "card-body stack" },
                rows.length ? h("div", { class: "table-wrap" }, h("table", null,
                    h("thead", null, h("tr", null, ["On", "Name", "Template", "Every", ""].map((x) => h("th", null, x)))), h("tbody", null, rows)))
                    : h("div", { class: "muted" }, "For proprietary sentences ($P…) or types the list above does not have."),
                h("div", { class: "hint" }, "Write the sentence without the checksum; it is added for you. ",
                    "{name} is replaced by the current value, {name:2} by the value with two decimals. Values: ",
                    h("span", { class: "mono" }, App.meta.templateNames.join(", ")), "."))));
    }
};
