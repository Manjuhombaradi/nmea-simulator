"use strict";
/* Help: a short guide inside the app. */
const Help = {
    mount(view) {
        const port = App.meta.defaultPort;
        const code = (t) => h("code", null, t);
        const sec = (title, ...children) => [h("h3", null, title), ...children];
        const p = (...c) => h("p", null, ...c);
        const ul = (...items) => h("ul", null, items.map((i) => h("li", null, i)));
        view.appendChild(h("div", { class: "card" }, h("div", { class: "card-body help" },
            sec("What this is",
                p("NMEA Simulator behaves like the instruments of a vessel: GPS, compass, depth sounder, wind and water sensors and an AIS receiver. ",
                    "It sends their NMEA 0183 sentences over the network, so you can test chart plotters, navigation software and your own programs without a boat.")),
            sec("Quick start",
                ul(["Press ", h("b", null, "▶ Start"), ". The demo vessel starts sailing in a circle."],
                    ["In your receiving program add a network connection: protocol TCP, address ", code("localhost"), ", port ", code(String(port)), ". In OpenCPN: Options → Connections → Add Connection → Network."],
                    ["Open ", h("b", null, "Monitor"), " to see every sentence that is sent."],
                    "Change anything while it runs: sentences, rates, outputs, readings and faults apply at once.")),
            sec("Receivers on other computers",
                ul(["In ", h("b", null, "Outputs"), ", edit the TCP server and choose “Any computer on the network”. The Dashboard then lists the addresses to use."],
                    "Or add a UDP output with a broadcast address: every device on the network receives the sentences without connecting.",
                    `Allow TCP or UDP port ${port} in this computer's firewall.`,
                    "NMEA 0183 has no login and no encryption. Only do this on a network you trust.")),
            sec("A device on a serial port",
                ul(["In ", h("b", null, "Outputs"), " press “+ Serial port”, choose the COM port or USB-to-serial adapter and the speed (4800 baud for NMEA 0183, 38400 for most AIS equipment)."],
                    "4800 baud carries about six sentences per second. The simulator never sends faster than the line allows: extra sentences are skipped and counted, so switch off types the device does not need.")),
            sec("Testing ideas",
                ul(["Shallow-water alarm: ", h("b", null, "Vessel"), " → Water depth → Hold… → 1.5."],
                    ["Lost GPS: ", h("b", null, "Faults"), " → “GPS has no position fix”."],
                    ["Bad wiring: ", h("b", null, "Faults"), " → wrong checksums or lost sentences at a percentage you choose."],
                    ["Collision alarm: add an AIS target close to the vessel in ", h("b", null, "AIS Targets"), " and point its course at it."],
                    ["A real trip: ", h("b", null, "Replay"), " plays a log you recorded on board."])),
            sec("Without a window (server, CI, Docker)",
                p("The same project runs headless: ", code(`${App.meta.launchCommand}${App.meta.isPackaged ? " --headless" : ""} --project my.nmeasim --listen all`), ". ",
                    code("--help"), " lists all options; the README describes the Docker image.")),
            sec("Files",
                p(h("button", { class: "btn small", onclick: () => attempt(() => api.app("openFolder", "logs")) }, "Open log folder"), " ",
                    h("button", { class: "btn small", onclick: () => attempt(() => api.app("openFolder", "data")) }, "Open data folder")),
                p({ class: "muted small" }, `Version ${App.meta.version} · projects are .nmeasim files (plain JSON, no code inside).`)))));
    }
};
