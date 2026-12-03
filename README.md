# NMEA Simulator

A desktop simulator for **NMEA 0183**: it behaves like the instruments of a vessel (GPS, compass, depth
sounder, wind and water sensors, AIS receiver) and sends their sentences over the network or a serial port. Use it to test chart
plotters, navigation software and your own programs without a boat. It runs on Windows, macOS and Linux, with a
window or headless, and in Docker.

> Status: version 0.2.0. NMEA 2000 is not included yet.

## What it does

| | |
|---|---|
| **Simulated vessel** | Sails in a circle, along a route of waypoints, straight on a course, or lies at anchor. Every reading (speed, depth, wind, temperatures, pressure, satellites …) follows a signal you choose: fixed, sine, triangle, sawtooth, random, random walk or ramp. |
| **20 sentence types** | GGA, RMC, GLL, VTG, GSA, GSV, ZDA, HDT, HDG, HDM, ROT, RSA, DBT, DPT, MWV, MWD, MTW, VHW, VLW, XDR. Each has its own switch, send rate and talker ID. |
| **AIS** | Other ships as `!AIVDM` (class A position and static data, class B position and static data), the own vessel as `!AIVDO`. Targets move on their course. |
| **Custom sentences** | Templates such as `$PXYZ,{time},{depth:1}` for proprietary sentences; the checksum is added. |
| **Outputs** | Several at once: TCP server (receivers connect, default port 10110), TCP client, UDP to one address or as broadcast, and serial ports (COM port or USB-to-serial adapter, 4800 to 115200 baud). Each output can carry all sentences or only the types you tick. |
| **Live control** | Everything can be changed while the simulator runs: sentences, rates, outputs, readings. "Hold" fixes a reading at a value, for example a depth of 1.5 m. |
| **Fault injection** | Wrong checksums and lost sentences at a percentage, a GPS without position fix, frozen readings, and single sentences typed by hand. |
| **Replay** | Plays a recorded NMEA log at the recorded pace, faster or slower, once or in a loop. |
| **Monitor** | Shows every sentence as it is sent, with filter, pause and "save as log". |

## Start

**From source** (Node.js 22.13 or newer):

```
npm install
npm start
```

or double-click `Start Simulator.command` (macOS), `Start Simulator.bat` (Windows) or run `./start-simulator.sh` (Linux).

1. Press **▶ Start**. The demo vessel starts sailing in a circle off Mangaluru.
2. In the receiving program add a network connection: **TCP**, address `localhost`, port `10110`.
   OpenCPN: *Options → Connections → Add Connection → Network*.
3. Open **Monitor** to see what is sent.

For receivers on other computers, edit the TCP server in **Outputs** and choose *Any computer on the network*,
or add a UDP output with a broadcast address. Allow port 10110 in the firewall. Read [SECURITY.md](SECURITY.md) first:
NMEA 0183 has no login and no encryption.

For a device wired to a **serial port**, add a *Serial port* output in **Outputs**, choose the COM port or USB
adapter and the speed. NMEA 0183 uses 4800 baud, which carries about six sentences per second; AIS equipment
usually uses 38400. The simulator never sends faster than the line allows: when more is asked for, whole
sentences are skipped and counted, so switch off sentence types you do not need or use a higher speed.

## Headless and Docker

```
npm run headless -- --help
npm run headless -- --port 10110 --listen all            # demo vessel, reachable from the network
npm run headless -- --project myvessel.nmeasim            # a project saved from the desktop app
npm run headless -- --template ais --targets 50           # busy water: 50 AIS ships
npm run headless -- --replay trip.nmea --speed 5          # play a recorded log five times faster
npm run headless -- --no-tcp-server --udp 192.168.1.255:10110 --print
npm run headless -- --serial /dev/ttyUSB0:38400           # or COM3 on Windows; 4800 baud unless given
```

Headless mode needs only Node.js 20 or newer. Network outputs work without `npm install`; serial ports need it
(the serial port library is the only run-time dependency).

| Option | Environment variable | Meaning |
|---|---|---|
| `--project <file>` | `NMEA_PROJECT` | Project file (`.nmeasim` / `.json`) |
| `--template <name>` | `NMEA_TEMPLATE` | `demo`, `gps`, `ais` or `empty` when no project is given |
| `--port <n>` | `NMEA_PORT` | TCP port receivers connect to (default 10110) |
| `--listen <where>` | `NMEA_LISTEN` | `localhost` (default) or `all` |
| `--udp <host:port>` | `NMEA_UDP` | Also send UDP datagrams |
| `--connect <host:port>` | `NMEA_CONNECT` | Also connect to a receiver that listens |
| `--serial <port[:baud]>` | `NMEA_SERIAL` | Also send to a serial port |
| `--no-tcp-server` | `NMEA_NO_TCP_SERVER=1` | Do not open the TCP server |
| `--replay <file>`, `--speed <x>`, `--no-loop` | `NMEA_REPLAY`, `NMEA_SPEED` | Replay a recorded log |
| `--print` | `NMEA_PRINT=1` | Also print every sentence |

### Docker

```
docker build -t nmea-simulator .
docker run -d -p 10110:10110 nmea-simulator
docker run -d -p 127.0.0.1:10110:10110 nmea-simulator          # reachable from the Docker host only
docker run -d -p 10110:10110 nmea-simulator --template ais --targets 50
docker compose up -d
```

Receivers connect to TCP port 10110 of the Docker host. Put project files and logs into `projects/` and set
`NMEA_PROJECT=/projects/<file>.nmeasim` or `NMEA_REPLAY=/projects/<file>` in `docker-compose.yml`.
The image is based on Alpine Linux, runs as an unprivileged user, and `docker-compose.yml` drops all Linux
capabilities and mounts the file system read-only. The image contains no serial port library: serial outputs
are for the desktop app and for headless mode on a real machine. The Docker image has no window: use any NMEA receiver, or the
desktop app on another machine, to look at its data.

## Projects, settings and logs

- A project is a `.nmeasim` file: plain JSON with the vessel, sentences, AIS targets, outputs, faults and replay
  settings. It contains no code. Every value is checked and limited when a file is opened.
- The app saves the current session automatically and restores it at the next start.
- Logs: *Help → Open Log Folder*.

## Tests

```
npm test
```

26 tests cover the sentence encoder (formats, checksums, limits), the AIS encoder (including a real-world message
reproduced bit for bit), vessel movement, the TCP / UDP outputs, the serial output (against a virtual port, on
macOS and Linux), live changes, fault injection, replay, project validation and the headless options.

## Build the installers

```
npm run dist          # for this operating system
```

The GitHub workflow builds Windows, macOS and Linux installers when a tag such as `v0.2.0` is pushed. The builds
are not signed with a paid certificate; see [SECURITY.md](SECURITY.md).

## Project layout

```
src/main/            Electron main process and the engine (plain Node.js; one dependency, for serial ports)
  main.js              window, menus, IPC, settings, logs
  nmeaEngine.js        scheduling, AIS targets, faults, replay, live updates
  nmea/sentences.js    NMEA 0183 sentence encoder and custom templates
  nmea/ais.js          AIS message encoder
  nmea/vessel.js       vessel movement and instrument signals
  nmea/outputs.js      TCP server, TCP client, UDP, serial port
  project.js           templates, project files, validation
  headless.js          headless runner (shared by cli.js and --headless)
src/renderer/        UI (plain HTML/CSS/JS, no build step)
src/cli.js           headless entry point for Node.js / Docker
test/                automated tests (node --test)
build/, scripts/     icon, packaging hooks, build verification
```

## Licence

MIT. Copyright © 2026 Manjunagouda Hombaradi.
