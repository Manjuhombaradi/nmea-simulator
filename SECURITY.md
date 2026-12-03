# Security notes for NMEA Simulator

This document is for people who evaluate or deploy NMEA Simulator. It describes version **0.2.0**.

## Short version

- **NMEA 0183 has no login and no encryption.** Whoever can reach an output reads the data. This is a property
  of the protocol, not something the simulator can add.
- **By default nothing leaves the computer.** A new project has one TCP server that accepts connections from
  this computer only (`127.0.0.1` and `::1`), and a UDP broadcast output that is switched off.
- **The simulator only sends.** Whatever a connected receiver sends back is discarded; it is never parsed or acted on.
- **The app never goes online by itself.** No update check, no telemetry, no downloads.
- **One run-time dependency.** The application code uses Node.js and Electron built-ins, plus the serial port
  library (`@serialport/stream`, `@serialport/bindings-cpp`) for serial outputs.

## Network exposure

| Output | Default | What opens it |
|---|---|---|
| TCP server | port 10110, this computer only | *Outputs → Edit → Any computer on the network*, or `--listen all` |
| TCP client | not present | adding one; it connects out to the address you enter |
| UDP | broadcast output present but off | switching it on; datagrams go to the address you enter |
| Serial port | not present | adding one; the data goes to the device wired to that port |

- Every output that leaves the computer is marked "network" in **Outputs**, listed on the **Dashboard**, and
  printed at start in headless mode.
- Opening a project file that sends data off the computer shows those outputs first, with the choice
  "Open for this computer only".
- A TCP server accepts at most 50 receivers and disconnects one that stops reading (1 MB backlog).
- In Docker the server listens on all interfaces of the container; who can connect is decided by the published
  port (`-p 127.0.0.1:10110:10110` keeps it on the host).

The data itself is simulated. Treat a **replayed log** differently: it contains the real positions of the trip
that was recorded.

## Serial ports

- A serial output opens only names that are serial devices: `COM<n>` on Windows, and `/dev/tty…`, `/dev/cu.…`,
  `/dev/serial/…`, `/dev/pts/…`, `/dev/rfcomm…` elsewhere. A project file cannot make the simulator open
  another file or device.
- The port is opened for sending. Whatever arrives on it is discarded.
- The serial library is native code and is loaded only when a serial output starts. It is installed with npm
  install scripts switched off: the prebuilt binaries inside the npm package are used, nothing is compiled or
  downloaded at install time. The Docker image does not contain it.

## Project files

- A project file is plain JSON without code. Custom sentence templates are text substitution of named values;
  nothing in a project is executed.
- Every number is limited to its allowed range on load; lists have fixed maximum sizes (16 outputs, 200 AIS
  targets, 50 custom sentences, 200 waypoints).
- **Replay files:** a project names the log file to replay. The desktop app only reads a log that was chosen on
  this computer with the file dialog; a project received from someone else cannot make the simulator read and
  send another file. Headless mode reads the file given with `--replay` or in the project you pass to it.
  Only lines that look like NMEA sentences (`$…` / `!…`, printable characters) are sent.

## Desktop app hardening

The window and build setup are the same as in OPC UA Simulator:

- Renderer sandbox, context isolation, no Node.js in the page, a strict Content-Security-Policy, no web views,
  no pop-up windows, no navigation away from the app page, all web permissions refused.
- The page talks to the main process through two fixed IPC channels with method allow-lists; requests from any
  other page are refused. File paths from the page are accepted only if the user chose them in a dialog.
- Chromium background services and the spell-check dictionary download are switched off.
- Developer tools and remote debugging are off in installed builds (`NMEA_SIM_DEVTOOLS=1` allows them for
  troubleshooting).
- Electron fuses: cookie encryption on, `NODE_OPTIONS` and `--inspect` off, ASAR integrity validation on, only
  load the app from ASAR. `RunAsNode` stays on because the Linux launcher runs headless mode with it.
- Settings, the autosaved session and log files are readable by the current user only.

## Third-party components

| Component | Version | Notes |
|---|---|---|
| Electron (desktop installers only) | 45.x | Chromium and Node.js as bundled by Electron. |
| `@serialport/stream` 13.0.0, `@serialport/bindings-cpp` 13.0.1 | pinned exactly | Serial ports (MIT). Seven small packages come with them. Prebuilt binaries for Windows, macOS and Linux from the npm package; registry signatures are checked in the release build. |
| Other npm packages in the application | none | Electron and electron-builder are development tools and are not part of the application code. |
| Docker base image | `node:22-alpine`, pinned by digest | The build installs the Alpine security updates published since that digest; npm, npx, yarn and corepack are removed. |

## Unsigned builds

The installers are not signed with a paid code-signing certificate, so Windows SmartScreen and macOS Gatekeeper
warn at the first start. Release builds come with `SHA256SUMS.txt`, a CycloneDX SBOM and a build-provenance
attestation; verify a download with
`gh attestation verify <file> --repo Manjuhombaradi/nmea-simulator`.

## Reporting a problem

Please report security problems privately to manjuhombaradi@gmail.com with the steps to reproduce.
