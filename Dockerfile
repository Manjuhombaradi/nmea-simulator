# Headless NMEA Simulator (no GUI) - runs on any Docker host / Linux VM.
#   docker build -t nmea-simulator .
#   docker run -p 10110:10110 nmea-simulator
# Receivers connect to TCP port 10110 of the Docker host. UDP to a device on your network:
#   docker run nmea-simulator --no-tcp-server --udp 192.168.1.50:10110
# Options go after the image name, e.g. `docker run ... nmea-simulator --template ais --targets 50` (see README.md).
#
# The base image is Alpine Linux: it has only a handful of system packages, so far fewer known
# vulnerabilities than a Debian based image. It is pinned by digest, so every build of a commit uses the
# same Node.js; the build then installs the Alpine security updates published since that digest.
# Tag: node:22-alpine (digest of 2026-12-01, Node.js 22.23.5). Dependabot proposes new digests weekly; rebuild the
# image when Node.js publishes a security release.
#
# Nothing is installed from the npm registry: the network outputs need no npm packages. The serial port library
# is not part of the image (a container has no serial ports unless a device is passed in).
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
LABEL org.opencontainers.image.authors="Manjunagouda Hombaradi <manjuhombaradi@gmail.com>"

# npm, npx, corepack and yarn are not needed to run the simulator: remove them (less to attack, fewer
# scanner findings). Runs as the unprivileged "node" user (uid 1000) and writes nothing but its liveness file.
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /app
# NMEA_IN_CONTAINER: the TCP server listens on all interfaces of the container (its loopback address cannot
# be reached from outside). Who can connect is decided by the port you publish: `-p 127.0.0.1:10110:10110`
# keeps it on the Docker host.
ENV NODE_ENV=production \
    NMEA_PORT=10110 \
    NMEA_HEALTH_FILE=/tmp/nmea-health \
    NMEA_IN_CONTAINER=1

COPY package.json ./
COPY src/cli.js ./src/cli.js
COPY src/main ./src/main

USER node

EXPOSE 10110
# healthy while the simulator keeps touching its liveness file (no connections to the NMEA port)
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "process.exit(Date.now()-require('fs').statSync(process.env.NMEA_HEALTH_FILE).mtimeMs<30000?0:1)"

ENTRYPOINT ["node", "src/cli.js"]
