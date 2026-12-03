"use strict";
/* Faults: bad data on purpose, to test how a receiver copes. Everything applies at once. */
const FaultsView = {
    mount(view) {
        const root = h("div", { class: "stack" });
        view.appendChild(root);
        const f = App.project.faults;
        const changed = () => { App.markDirty(); App.renderNav(); };
        const percent = (key, label, hint) => {
            const value = h("span", { class: "mono", style: { minWidth: "44px", display: "inline-block" } }, `${f[key]} %`);
            const slider = h("input", { type: "range", min: 0, max: 100, step: 1, value: f[key], style: { flex: 1, padding: 0 } });
            slider.addEventListener("input", () => { f[key] = Number(slider.value); value.textContent = `${f[key]} %`; changed(); });
            return field(label, h("div", { class: "row" }, slider, value), hint);
        };
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Transmission faults"), h("span", { class: "muted small" }, "Share of all sentences, chosen at random")),
            h("div", { class: "card-body form-grid two" },
                percent("badChecksum", "Wrong checksum", "The sentence arrives with a checksum that does not match; a receiver must discard it."),
                percent("drop", "Lost sentences", "The sentence is not sent at all, as on a bad connection."))));
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Receiver faults")),
            h("div", { class: "card-body stack" },
                h("div", null, checkbox("GPS has no position fix", f.noFix, (v) => { f.noFix = v; changed(); }),
                    h("div", { class: "hint", style: { marginLeft: "22px" } }, "GGA reports quality 0, RMC and GLL status V, GSA “no fix”; position, speed and course fields are empty.")),
                h("div", null, checkbox("All readings frozen", f.freeze, (v) => { f.freeze = v; changed(); }),
                    h("div", { class: "hint", style: { marginLeft: "22px" } }, "Position and every reading stay at their last value, only the time moves on — a hung sensor that still talks.")))));
        // ---- one sentence by hand
        const input = h("input", { type: "text", class: "mono", style: { flex: 1 }, placeholder: "$GPGLL,1252.2000,N,07443.2000,E,120000.00,A,A   (checksum is added)", spellcheck: "false" });
        const result = h("div", { class: "mono small muted" });
        const sendBtn = h("button", { class: "btn primary" }, "Send once");
        const sendNow = async () => {
            const r = await attempt(() => api.nmea("sendLine", input.value));
            if (r) result.textContent = `Sent: ${r.line}${r.valid ? "" : "   (checksum does not match — sent as typed)"}`;
        };
        sendBtn.onclick = sendNow;
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") sendNow(); });
        root.appendChild(h("div", { class: "card" },
            h("div", { class: "card-head" }, h("h2", null, "Send one sentence by hand"), h("span", { class: "muted small" }, "Goes to every output once")),
            h("div", { class: "card-body stack", style: { gap: "8px" } },
                h("div", { class: "row" }, input, sendBtn),
                h("div", { class: "hint" }, "Without “*hh” the right checksum is added. With a checksum the sentence is sent exactly as typed, so you can test a wrong one."),
                result)));
        const sync = () => { sendBtn.disabled = !App.running; };
        sync();
        return App.on("status", sync);
    }
};
