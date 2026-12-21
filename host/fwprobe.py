#!/usr/bin/env python3
"""Print which firmware is on the board: 'sdr' (esp-sdr), 'zigsniff' or 'unknown'. Stdlib only.

esp-sdr echoes 'SYNC <nonce>'. zigsniff ignores that, answers 'h' with 'I commands', and emits
'I '/'S t=' lines on its own (status every 10 s, survey every 3 s) even while its command loop is busy.
"""
import os, select, sys, time, tty


def probe(port, window=4.0):
    fd = os.open(port, os.O_RDWR | os.O_NOCTTY)
    try:
        tty.setraw(fd)
        nonce = b'SYNC 4711%d' % (time.time_ns() % 100000)
        os.write(fd, b'\n' + nonce + b'\nh\n')
        buf, end = b'', time.monotonic() + window
        while time.monotonic() < end:
            if select.select([fd], [], [], 0.1)[0]:
                buf += os.read(fd, 4096)
            if nonce in buf:
                return 'sdr'
            if b'I commands' in buf or b'\nS t=' in buf or b'\nI survey' in buf:
                return 'zigsniff'
        return 'unknown'
    finally:
        os.close(fd)


if __name__ == '__main__':
    print(probe(sys.argv[1] if len(sys.argv) > 1 else '/dev/ttyACM0'))
