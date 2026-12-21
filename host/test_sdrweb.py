#!/usr/bin/env python3
"""sdrweb against a fake esp-sdr on a pty: sync, SPEC stream -> SSE, config, I/Q, security checks.

python3 host/test_sdrweb.py          # self-check
python3 host/test_sdrweb.py --demo   # UI without hardware: http://127.0.0.1:8155/
"""
import base64, json, math, os, random, sys, threading, time, tty, urllib.request, urllib.error, zlib
sys.path.insert(0, os.path.dirname(__file__))
import sdrweb

LIMITS = {'gain': [0, 60, 1], 'bandwidth': [12, 54, 1, 54], 'rates': [80000000, 40000000, 16000000], 'bits': [8, 10]}
SPECINFO = {'continuous': True, 'transports': ['USB', 'UART'],
            'profiles': [[80000000, 0, 256, 1, 1, 1], [40000000, 1, 256, 1, 1, 1], [16000000, 6, 256, 1, 1, 1]]}


class FakeSdr(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True)
        self.m, s = os.openpty()
        tty.setraw(self.m)
        self.path = os.ttyname(s)
        self.seen, self.freq, self.seq = [], 2440, 0

    def out(self, b):
        os.write(self.m, b if isinstance(b, bytes) else b.encode())

    def spectrum(self, n, fs):
        """Noise + Wi-Fi hump at 2437 + random Zigbee bursts, as power codes (2·dB)."""
        codes = []
        for k in range(n):
            f = self.freq + ((k + n // 2) % n - n // 2) * fs / n / 1e6  # natural FFT order
            db = 30 + random.random() * 4 + (18 if abs(f - 2437) < 9 else 0)
            for ch in (15, 20, 25):
                if abs(f - (2405 + 5 * (ch - 11))) < 1 and random.random() < 0.02:
                    db += 25
            codes.append(min(255, int(db * 2)))
        return bytes(codes)

    def spc1(self, n, fs):
        self.seq += 1
        hdr = (b'SPC1' + self.seq.to_bytes(4, 'little') + (self.seq * 1000).to_bytes(8, 'little')
               + (1000).to_bytes(4, 'little') + (4).to_bytes(2, 'little') + bytes([1, 40]) + (0).to_bytes(2, 'little')
               + bytes([int(math.log2(n)), 2]))
        body = hdr + self.spectrum(n, fs)
        return body + zlib.crc32(body).to_bytes(4, 'little')

    def run(self):
        buf = b''
        while True:
            buf += os.read(self.m, 4096)
            while b'\n' in buf:
                line, buf = buf.split(b'\n', 1)
                self.handle(line.decode().strip())

    def handle(self, c):
        if not c:
            return
        self.seen.append(c)
        w = c.split()
        if w[0] == 'SYNC':
            self.out(c + '\n')
        elif c == 'RELEASE' or w[0] in ('GAIN', 'BANDWIDTH'):
            self.out('OK\n')
        elif w[0] == 'FREQ':
            self.freq = int(w[1])
            self.out('OK\n')
        elif c == 'INFO':
            self.out('C6SDR 6 burst 16380\n')
        elif c == 'TRANSPORT?':
            self.out('TRANSPORT USB 0\n')
        elif c == 'CAPS':
            self.out('CAPS SERIALLEASE IQ8 TUNEEXT RXLIMITS SPEC SPECN SPECCAPS SPECSTAT DCT\n')
        elif c == 'LIMITS?':
            self.out('LIMITS ' + json.dumps(LIMITS) + '\n')
        elif c == 'SPECINFO?':
            self.out('SPECINFO ' + json.dumps(SPECINFO) + '\n')
        elif w[0] == 'SPEC':
            n, rate = int(w[6]), int(w[5])
            fs = sdrweb.RATE_CODES[rate]
            self.out(f'SPEC {n} {fs} {n} {self.freq}\n')
            frames = 0
            while True:  # stream until any input byte (protocol: stop byte)
                import select
                if select.select([self.m], [], [], 0)[0]:
                    os.read(self.m, 1)
                    break
                self.out(self.spc1(n, fs))
                frames += 1
                if frames % 50 == 0:
                    body = b'SPS1' + bytes(32)
                    self.out(body + zlib.crc32(body).to_bytes(4, 'little'))
                time.sleep(0.005)
            self.out(f'SPECEND 0 0 0 0 0 0 0 {frames} 0 0 {frames * 4} 1\n')
        elif w[0] == 'CAP16':
            n = int(w[1])
            data = bytes(int(40 * math.cos(k / 5)) & 0xff for k in range(2 * n))
            self.out(f'DATA {n} {zlib.crc32(data):08x} {n // 80}\n'.encode() + data)
        else:
            self.out('ERR unknown\n')


def http(port, path, body=None, host=None, ctype='application/json'):
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=None if body is None else json.dumps(body).encode(),
                                 headers={'Content-Type': ctype, **({'Host': host} if host else {})})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read()) if 'json' in r.headers['Content-Type'] else r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def first_sse(port, event, timeout=10, want=lambda d: True):
    with urllib.request.urlopen(f'http://127.0.0.1:{port}/events', timeout=timeout) as r:
        name = None
        for raw in r:
            line = raw.decode().strip()
            if line.startswith('event: '):
                name = line[7:]
            elif line.startswith('data: ') and name == event and want(d := json.loads(line[6:])):
                return d


def start(port):
    dev = FakeSdr()
    dev.start()
    httpd, radio = sdrweb.serve(dev.path, port)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return dev, radio


def test():
    # pure parsers
    body = b'SPS1' + bytes(32)
    assert sdrweb.parse_sps1(body + zlib.crc32(body).to_bytes(4, 'little'))['ffts_per_s'] == 0
    assert sdrweb.fftshift([0, 1, 2, 3]) == [2, 3, 0, 1]
    assert sdrweb.merge(sdrweb.merge(None, [1, 5], True), [3, 2], True) == [[3, 5], 2]

    port = 8199
    dev, radio = start(port)
    spec = first_sse(port, 'spec')
    bins = base64.b64decode(spec['bins'])
    assert spec['n'] == 256 == len(bins) and spec['center'] == 2440 and spec['fs'] == 80_000_000
    st = http(port, '/api/state')[1]
    assert st['dev']['info'].startswith('C6SDR') and st['status']['state'] == 'streaming', st
    code, st = http(port, '/api/config', {'freq': 2405, 'gain': 20, 'detector': 0})
    assert code == 200 and st['cfg']['freq'] == 2405 and 'FREQ 2405' in dev.seen and 'GAIN MANUAL 20' in dev.seen
    assert http(port, '/api/config', {'freq': 5000})[0] == 400            # outside C6 range
    assert http(port, '/api/config', {'gain': 999})[0] == 400             # outside LIMITS
    assert http(port, '/api/config', {'freq': 'x'})[0] == 400
    code, iq = http(port, '/api/iq', {'samples': 1024, 'rate': 0})
    assert code == 200 and len(base64.b64decode(iq['iq'])) == 2048 and iq['fs'] == 80_000_000
    assert http(port, '/api/iq', {'samples': 1024, 'rate': 3})[0] == 400  # 10 MS/s not offered by C6
    assert http(port, '/api/config', {'freq': 2410}, host='evil.example:8199')[0] == 403  # DNS rebinding
    assert http(port, '/api/config', {'freq': 2410}, ctype='text/plain')[0] == 415         # simple-form CSRF
    assert http(port, '/../sdrweb.py')[0] == 404
    assert first_sse(port, 'spec', want=lambda d: d['center'] == 2405)  # streaming resumed after config + capture
    print('ok')


if __name__ == '__main__':
    if '--demo' in sys.argv:
        start(8155)
        print('demo: http://127.0.0.1:8155/')
        threading.Event().wait()
    test()
