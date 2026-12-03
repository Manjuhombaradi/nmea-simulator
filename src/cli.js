#!/usr/bin/env node
"use strict";
// Headless entry point: `node src/cli.js [--project file] [--port 10110] ...` (used by Docker and npm run headless).
// Keep this file parseable by old Node.js versions (no optional chaining / nullish coalescing): the version
// check below must be able to run there.
var nodeVersion = process.versions.node.split(".").map(Number);
if (nodeVersion[0] < 20) {
    console.error("NMEA Simulator needs Node.js 20 or newer (found " + process.version + ").");
    console.error("Install a current Node.js from https://nodejs.org (or NodeSource / nvm), or use the Docker image or the installed app instead.");
    process.exit(1);
}

var runHeadless = require("./main/headless").runHeadless;

process.on("unhandledRejection", function (err) { console.error("Unhandled error:", (err && err.message) || err); });

runHeadless(process.argv.slice(2)).catch(function (err) {
    console.error("ERROR: " + ((err && err.message) || err));
    process.exit(1);
});
