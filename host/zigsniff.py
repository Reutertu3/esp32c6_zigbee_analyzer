#!/usr/bin/env python3
"""Serial logger: ESP32-C6 sniffer lines -> pcap (LINKTYPE_IEEE802_15_4_TAP) + text log.

Stdlib only. Usage: zigsniff.py [--port /dev/ttyACM0] [--channel N] [--outdir logs]
                   zigsniff.py --scan [SEC]   # per-channel activity table, then exit
"""
import argparse, os, signal, struct, sys, time, tty

LINKTYPE_IEEE802_15_4_TAP = 283


def tap_header(ch, rssi, lqi, dev_us):
    """802.15.4 TAP header with TLVs: FCS type (none), RSS, channel, LQI, SOF timestamp."""
    tlvs = (struct.pack('<HHB3x', 0, 1, 0)                  # FCS_TYPE = 0 (no FCS)
            + struct.pack('<HHf', 1, 4, float(rssi))        # RSS dBm
            + struct.pack('<HHHBx', 3, 3, ch, 0)            # CHANNEL_ASSIGNMENT ch, page 0
            + struct.pack('<HHB3x', 10, 1, lqi)             # LQI
            + struct.pack('<HHQ', 5, 8, dev_us * 1000))     # SOF timestamp, device clock, ns
    return struct.pack('<BBH', 0, 0, 4 + len(tlvs)) + tlvs


def pcap_global_header():
    return struct.pack('<IHHiIII', 0xa1b2c3d4, 2, 4, 0, 0, 65535, LINKTYPE_IEEE802_15_4_TAP)


def pcap_record(t, data):
    sec = int(t)
    return struct.pack('<IIII', sec, int((t - sec) * 1e6), len(data), len(data)) + data


def frame_record(line, t):
    """Parse 'F t=S.U ch= rssi= lqi= len= | description | hex' -> pcap record bytes, or None if malformed."""
    try:
        head, _desc, hexpsdu = line.split(' | ')
        kv = dict(f.split('=') for f in head.split()[1:])
        sec, usec = kv['t'].split('.')
        psdu = bytes.fromhex(hexpsdu)
        if len(psdu) != int(kv['len']):
            return None
        dev_us = int(sec) * 1_000_000 + int(usec)
        return pcap_record(t, tap_header(int(kv['ch']), int(kv['rssi']), int(kv['lqi']), dev_us) + psdu)
    except (ValueError, KeyError):
        return None


def open_tty(port):
    fd = os.open(port, os.O_RDWR | os.O_NOCTTY)
    tty.setraw(fd)
    return fd


def scan(port, dwell):
    """Ask firmware for a survey, print a table of frames/preambles per channel."""
    fd = open_tty(port)
    os.write(fd, f's {dwell}\n'.encode())
    print(f'scanning ch 11-26, {dwell} s each (~{16 * dwell} s)...', flush=True)
    deadline, buf = time.time() + 16 * dwell + 60, b''  # +60: may queue behind the boot survey
    try:
        while time.time() < deadline:
            buf += os.read(fd, 4096)
            *lines, buf = buf.split(b'\n')
            for raw in lines:
                line = raw.decode(errors='replace').strip()
                if line.startswith('I survey'):
                    f = dict(kv.split('=') for kv in line.split()[2:])
                    n = int(f['frames'])
                    print(f"ch {f['ch']:>2}  frames {n:>5}  preambles {f['sfd']:>5}  {'#' * min(n, 60)}", flush=True)
                elif line.startswith('I locked'):
                    print(f"device now {line[2:]} (busiest); start.sh <ch> overrides")
                    return
        print('timeout: no survey result')
    finally:
        os.close(fd)


def run(port, channel, outdir):
    stamp = time.strftime('%Y%m%d-%H%M%S')
    pcap = open(os.path.join(outdir, f'{stamp}.pcap'), 'wb')
    log = open(os.path.join(outdir, f'{stamp}.log'), 'a')
    pcap.write(pcap_global_header())
    n = 0

    def note(msg):
        log.write(f'{time.time():.6f} {msg}\n')
        log.flush()

    note(f'start port={port} channel={channel}')
    try:
        while True:
            try:
                fd = open_tty(port)
            except OSError as e:
                note(f'open failed: {e}')
                time.sleep(2)
                continue
            note('connected')
            if channel:
                os.write(fd, f'c {channel}\n'.encode())
            buf = b''
            try:
                while True:
                    chunk = os.read(fd, 4096)
                    if not chunk:
                        raise OSError('EOF')
                    t = time.time()
                    buf += chunk
                    *lines, buf = buf.split(b'\n')
                    for raw in lines:
                        line = raw.decode(errors='replace').strip()
                        rec = frame_record(line, t) if line.startswith('F ') else None
                        if rec:
                            pcap.write(rec)
                            n += 1
                        elif line:
                            note(line)
                            if line.startswith('I boot') and channel:  # device rebooted: re-lock
                                os.write(fd, f'c {channel}\n'.encode())
                    pcap.flush()  # power loss costs at most one read chunk
            except OSError as e:
                note(f'disconnected: {e}')
                os.close(fd)
                time.sleep(2)
    finally:
        note(f'stop frames={n}')
        pcap.close()
        log.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', default='/dev/ttyACM0')
    ap.add_argument('--channel', type=int, help='lock this channel instead of the boot survey (Z2M default: 11)')
    ap.add_argument('--scan', type=int, nargs='?', const=3, metavar='SEC',
                    help='survey all channels (SEC per channel, default 3), print table, exit')
    ap.add_argument('--outdir', default=os.path.join(os.path.dirname(__file__), '..', 'logs'))
    a = ap.parse_args()
    if a.scan is not None:
        return scan(a.port, a.scan)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))  # stop.sh -> clean close
    os.makedirs(a.outdir, exist_ok=True)
    try:
        run(a.port, a.channel, a.outdir)
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
