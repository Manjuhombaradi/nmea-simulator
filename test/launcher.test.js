"use strict";
// Runs the Linux launcher script of build/afterPack.js with Node.js in place of the Electron binary, so a
// launcher that passes options src/cli.js does not know fails here and not only in the packaged app.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { launcherScript } = require("../build/afterPack");

const root = path.join(__dirname, "..");

function runLauncher(t, args) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nmea launcher "));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.symlinkSync(root, path.join(dir, "app"));
    fs.writeFileSync(path.join(dir, "nmea-simulator.bin"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    const launcher = path.join(dir, "nmea-simulator");
    fs.writeFileSync(launcher, launcherScript({ binName: "nmea-simulator.bin", cliPath: "app/src/cli.js", productName: "NMEA Simulator", profileName: "nmea-simulator" }), { mode: 0o755 });
    const env = { ...process.env };
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    return spawnSync(launcher, args, { env, encoding: "utf8", timeout: 20000 });
}

test("Linux launcher starts the headless mode", { skip: process.platform === "win32" }, (t) => {
    const version = require("../package.json").version;
    for (const args of [["--headless", "--version"], ["--version"], ["--headless", "--no-sandbox", "--port", "10111", "--version"]]) {
        const r = runLauncher(t, args);
        assert.strictEqual(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
        assert.strictEqual(r.stdout.trim(), version);
    }
    assert.match(runLauncher(t, ["--headless", "--help"]).stdout, /headless mode/);
});

test("Linux launcher still reports options that do not exist", { skip: process.platform === "win32" }, (t) => {
    const r = runLauncher(t, ["--headless", "--no-such-option"]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /Unknown option --no-such-option/);
});
