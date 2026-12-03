# Test helper: opens a pseudo terminal (a virtual serial port), prints the device name on the first line and then
# everything written to that device. Used by test/serial.test.js; not part of the application.
import os, sys, tty
master, slave = os.openpty()
tty.setraw(slave)
print(os.ttyname(slave), flush=True)
while True:
    try:
        data = os.read(master, 4096)
    except OSError:
        break
    if not data:
        break
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
