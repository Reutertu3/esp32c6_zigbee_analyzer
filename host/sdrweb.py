#!/usr/bin/env python3
"""esp-sdr web viewer: owns the serial port, speaks the esp-sdr protocol
(third_party/esp-sdr/docs/protocol.md + spectrum.md), serves host/web/ on localhost.

Stdlib only. Usage: sdrweb.py [--port /dev/ttyACM0] [--http 8154] [--open]
"""
import argparse, base64, json, os, queue, select, threading, time, tty, webbrowser, zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

WEB = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'web')
STATIC = {'/': ('index.html', 'text/html; charset=utf-8'),
          '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
          '/style.css': ('style.css', 'text/css; charset=utf-8')}
FREQ_MIN, FREQ_MAX = 1950, 2850   # C6 measured reception range (esp-sdr docs/rx-controls.md)
RATE_CODES = {0: 80_000_000, 1: 40_000_000, 2: 20_000_000, 3: 10_000_000, 4: 8_000_000,
              5: 4_000_000, 6: 16_000_000, 7: 32_000_000, 8: 10_666_667, 9: 6_400_000}
PUBLISH_S = 0.04                  # ≤25 spectra/s to the browser; device frames are merged in between


class Link:
    """Raw tty with deadline-based reads."""

    def __init__(self, port):
        self.port, self.fd, self.buf = port, None, b''

    def open(self):
        self.close()
        self.fd = os.open(self.port, os.O_RDWR | os.O_NOCTTY)
        tty.setraw(self.fd)
        self.buf = b''

    def close(self):
        if self.fd is not None:
            os.close(self.fd)
        self.fd = None

    def write(self, data):
        os.write(self.fd, data)

    def _fill(self, deadline):
        r, _, _ = select.select([self.fd], [], [], max(0.0, deadline - time.monotonic()))
        if not r:
            raise TimeoutError('device timeout')
        chunk = os.read(self.fd, 65536)
        if not chunk:
            raise OSError('serial EOF')
        self.buf += chunk

    def exact(self, n, timeout=5.0):
        deadline = time.monotonic() + timeout
        while len(self.buf) < n:
            self._fill(deadline)
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def line(self, timeout=5.0):
        deadline = time.monotonic() + timeout
        while b'\n' not in self.buf:
            self._fill(deadline)
        out, self.buf = self.buf.split(b'\n', 1)
        return out.decode('ascii', 'replace').strip()

    def cmd(self, text, timeout=5.0):
        self.write(text.encode() + b'\n')
        return self.line(timeout)

    def sync(self, timeout=10.0):
        """Discard boot noise / stale replies until our nonce echoes (reference: tools/check_spectrum.py)."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            marker = f'SYNC {time.monotonic_ns()}'
            self.write(b'\nRELEASE\n' + marker.encode() + b'\n')
            end = time.monotonic() + 1
            try:
                while time.monotonic() < end:
                    if self.line(end - time.monotonic()) == marker:
                        return
            except TimeoutError:
                pass
        raise TimeoutError('no esp-sdr firmware answering (wrong firmware? run ./start.sh --raw)')


def parse_spc1(frame, n):
    """Validate an SPC1 frame (28-byte header + n codes + CRC). Returns dict or raises ValueError."""
    if len(frame) != n + 32 or frame[:4] != b'SPC1':
        raise ValueError('bad SPC1 length/magic')
    if zlib.crc32(frame[:-4]) != int.from_bytes(frame[-4:], 'little'):
        raise ValueError('SPC1 CRC mismatch')
    if 1 << frame[26] != n or frame[27] != 2:
        raise ValueError('unexpected FFT shape / dB multiplier')
    return {'seq': int.from_bytes(frame[4:8], 'little'), 'ffts': int.from_bytes(frame[20:22], 'little'),
            'flags': frame[22], 'gain': frame[23], 'drops': int.from_bytes(frame[24:26], 'little'),
            'codes': frame[28:28 + n]}


def parse_sps1(rec):
    if len(rec) != 40 or zlib.crc32(rec[:-4]) != int.from_bytes(rec[-4:], 'little'):
        raise ValueError('SPS1 CRC mismatch')
    u16 = lambda a: int.from_bytes(rec[a:a + 2], 'little')
    u32 = lambda a: int.from_bytes(rec[a:a + 4], 'little')
    return {'load0': u16(4) / 10, 'load1': u16(6) / 10, 'coverage': u16(8) / 10, 'heap': u32(12),
            'abandoned': u32(20), 'dropped': u32(24), 'queue': u16(30) / 10, 'ffts_per_s': u32(32)}


def fftshift(codes):
    h = len(codes) // 2
    return codes[h:] + codes[:h]


def merge(acc, codes, peak):
    """Combine device frames between browser publishes: max for peak detector, else mean of codes."""
    if acc is None:
        return [list(codes), 1]
    a, k = acc
    if peak:
        acc[0] = [x if x > y else y for x, y in zip(a, codes)]
    else:
        acc[0] = [x + y for x, y in zip(a, codes)]
    acc[1] = k + 1
    return acc


class Radio(threading.Thread):
    """Single owner of the serial link. HTTP threads talk to it via request()."""

    def __init__(self, link):
        super().__init__(daemon=True)
        self.link = link
        self.cfg = {'freq': 2440, 'gain': None, 'bandwidth': 0, 'profile': 0, 'detector': 1}
        self.dev = {}       # INFO/CAPS/LIMITS/SPECINFO
        self.reqs = queue.Queue()
        self.cond = threading.Condition()
        self.spec, self.spec_seq = None, 0
        self.status, self.status_seq = {'state': 'connecting'}, 0

    # --- shared state -----------------------------------------------------------
    def set_status(self, **kw):
        with self.cond:
            self.status = {**self.status, **kw}
            self.status_seq += 1
            self.cond.notify_all()

    def publish(self, spec):
        with self.cond:
            self.spec = spec
            self.spec_seq += 1
            self.cond.notify_all()

    def state(self):
        return {'cfg': self.cfg, 'dev': self.dev, 'status': self.status,
                'range': [FREQ_MIN, FREQ_MAX], 'rate_codes': RATE_CODES}

    def request(self, kind, arg, timeout=15):
        r = {'kind': kind, 'arg': arg, 'done': threading.Event(), 'result': None}
        self.reqs.put(r)
        if not r['done'].wait(timeout):
            return {'error': 'device busy/timeout'}
        return r['result']

    # --- device loop -------------------------------------------------------------
    def run(self):
        while True:
            try:
                self.session()
            except Exception as e:  # reconnect on anything: framing loss, unplug, wrong firmware
                self.set_status(state='error', error=str(e))
                self.link.close()
                self.fail_pending(str(e))
                time.sleep(2)

    def fail_pending(self, err):
        while not self.reqs.empty():
            r = self.reqs.get()
            r['result'] = {'error': err}
            r['done'].set()

    def session(self):
        self.set_status(state='connecting', error=None)
        self.link.open()
        self.link.sync()
        L = self.link
        caps = L.cmd('CAPS').split()[1:]
        lim, spi = L.cmd('LIMITS?'), L.cmd('SPECINFO?')
        if not spi.startswith('SPECINFO '):
            raise RuntimeError(f'firmware has no spectra: {spi}')
        self.dev = {'info': L.cmd('INFO'), 'transport': L.cmd('TRANSPORT?'), 'caps': caps,
                    'limits': json.loads(lim[7:]) if lim.startswith('LIMITS ') else None,
                    'specinfo': json.loads(spi[9:])}
        if self.cfg['profile'] >= len(self.dev['specinfo']['profiles']):
            self.cfg['profile'] = 0
        err = self.apply(self.cfg, force=True)
        self.set_status(state='streaming', error=err)
        while True:
            self.stream()
            self.serve()

    def apply(self, new, force=False):
        """Validate + send device-side settings. Returns error string or None. Mutates self.cfg on success."""
        lim = self.dev.get('limits') or {}
        cfg = dict(self.cfg)
        try:
            if 'freq' in new:
                cfg['freq'] = int(new['freq'])
                if not FREQ_MIN <= cfg['freq'] <= FREQ_MAX:
                    raise ValueError(f'freq must be {FREQ_MIN}..{FREQ_MAX} MHz')
            if 'gain' in new:
                g = new['gain']
                cfg['gain'] = None if g is None else int(g)
                gl = lim.get('gain')
                if cfg['gain'] is not None and gl and not gl[0] <= cfg['gain'] <= gl[1]:
                    raise ValueError(f'gain index must be {gl[0]}..{gl[1]}')
            if 'bandwidth' in new:
                cfg['bandwidth'] = int(new['bandwidth'])
                bl = lim.get('bandwidth')
                if cfg['bandwidth'] and (not bl or not bl[0] <= cfg['bandwidth'] <= bl[1]):
                    raise ValueError('bandwidth out of range')
            if 'profile' in new:
                cfg['profile'] = int(new['profile'])
                if not 0 <= cfg['profile'] < len(self.dev['specinfo']['profiles']):
                    raise ValueError('bad profile')
            if 'detector' in new:
                cfg['detector'] = int(new['detector'])
                if cfg['detector'] not in (0, 1):
                    raise ValueError('detector must be 0 or 1')
        except (TypeError, ValueError) as e:
            return str(e)
        sends = []
        if force or cfg['freq'] != self.cfg['freq']:
            sends.append(f"FREQ {cfg['freq']}")
        if force or cfg['gain'] != self.cfg['gain']:
            sends.append('GAIN HARDWARE' if cfg['gain'] is None else f"GAIN MANUAL {cfg['gain']}")
        if (force and cfg['bandwidth']) or cfg['bandwidth'] != self.cfg['bandwidth']:
            sends.append(f"BANDWIDTH {cfg['bandwidth']}")
        for s in sends:
            r = self.link.cmd(s, timeout=10)
            if r.startswith('ERR'):
                return f'{s}: {r}'
        self.cfg = cfg
        return None

    def serve(self):
        while not self.reqs.empty():
            r = self.reqs.get()
            try:
                if r['kind'] == 'config':
                    err = self.apply(r['arg'])
                    r['result'] = {'error': err} if err else self.state()
                elif r['kind'] == 'iq':
                    r['result'] = self.capture(**r['arg'])
            except (TypeError, ValueError) as e:
                r['result'] = {'error': str(e)}
            r['done'].set()

    def capture(self, samples=4096, rate=0):
        samples, rate = int(samples), int(rate)
        maxn = int(self.dev['info'].split()[-1])
        rates = (self.dev.get('limits') or {}).get('rates') or [80_000_000]
        if not 256 <= samples <= maxn:
            raise ValueError(f'samples must be 256..{maxn}')
        if RATE_CODES.get(rate) not in rates:
            raise ValueError('rate not supported by this chip')
        hdr = self.link.cmd(f'CAP16 {samples} {rate}', timeout=10)
        if not hdr.startswith('DATA '):
            raise ValueError(hdr)
        _, n, crc, us = hdr.split()
        data = self.link.exact(int(n) * 2, timeout=15)
        if zlib.crc32(data) != int(crc, 16):
            raise RuntimeError('IQ CRC mismatch')  # stream state unknown -> reconnect via run()
        return {'samples': int(n), 'fs': RATE_CODES[rate], 'freq': self.cfg['freq'], 'us': int(us),
                'iq': base64.b64encode(data).decode()}  # (I, -Q) int8 pairs: client negates Q

    def stream(self):
        """Run SPEC until a request arrives; stop cleanly (any byte), read through SPECEND."""
        prof = self.dev['specinfo']['profiles'][self.cfg['profile']]
        fs, rate, n, stride, units = prof[:5]
        stats = 'SPECSTAT' in self.dev['caps']
        peak = self.cfg['detector'] == 1
        hdr = self.link.cmd(f"SPEC 0 {stride} {units} {self.cfg['detector']} {rate} {n}" + (' 1' if stats else ''))
        if not hdr.startswith('SPEC '):
            self.set_status(error=hdr)
            time.sleep(1)
            return
        _, n, fs, _pairs, mhz = hdr.split()
        n, fs, mhz = int(n), int(fs), int(mhz)
        acc, last, stopping, frames = None, time.monotonic(), False, 0
        while True:
            if not stopping and not self.reqs.empty():
                self.link.write(b'\n')
                stopping = True
            magic = self.link.exact(4, timeout=5)
            if magic == b'SPEC':
                end = (magic + self.link.line().encode()).decode().split()
                if len(end) >= 2 and end[1] != '0':
                    self.set_status(error=f'SPECEND status {end[1]} detail {end[2]}')
                    time.sleep(0.5)
                return
            if magic == b'SPS1':
                self.set_status(stats=parse_sps1(magic + self.link.exact(36)))
                continue
            f = parse_spc1(magic + self.link.exact(n + 28), n)
            frames += 1
            acc = merge(acc, f['codes'], peak)
            now = time.monotonic()
            if now - last >= PUBLISH_S:
                codes = acc[0] if peak else [round(x / acc[1]) for x in acc[0]]
                self.publish({'center': mhz, 'fs': fs, 'n': n, 'detector': int(peak), 'flags': f['flags'],
                              'gain': f['gain'], 'drops': f['drops'], 'merged': acc[1],
                              'fps': round(frames / (now - last), 1), 't': time.time(),
                              'bins': base64.b64encode(bytes(fftshift(codes))).decode()})
                acc, last, frames = None, now, 0


def make_handler(radio, http_port):
    allowed_hosts = {f'127.0.0.1:{http_port}', f'localhost:{http_port}', f'[::1]:{http_port}'}

    class H(BaseHTTPRequestHandler):
        server_version = 'sdrweb'
        protocol_version = 'HTTP/1.1'

        def log_message(self, *a):
            pass

        def guard(self):
            # DNS-rebinding / cross-site protection: only our own origin may talk to the radio
            if self.headers.get('Host') not in allowed_hosts:
                self.reply(403, b'forbidden host', 'text/plain')
                return False
            origin = self.headers.get('Origin')
            if origin and origin.split('://', 1)[-1] not in allowed_hosts:
                self.reply(403, b'forbidden origin', 'text/plain')
                return False
            return True

        def reply(self, code, body, ctype, extra=()):
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Content-Security-Policy',
                             "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; "
                             "script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
            for k, v in extra:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def json(self, obj, code=200):
            self.reply(code, json.dumps(obj).encode(), 'application/json')

        def do_GET(self):
            if not self.guard():
                return
            path = self.path.split('?')[0]
            if path in STATIC:
                name, ctype = STATIC[path]
                with open(os.path.join(WEB, name), 'rb') as f:
                    self.reply(200, f.read(), ctype)
            elif path == '/api/state':
                self.json(radio.state())
            elif path == '/events':
                self.events()
            else:
                self.reply(404, b'not found', 'text/plain')

        def do_POST(self):
            if not self.guard():
                return
            n = int(self.headers.get('Content-Length') or 0)
            if self.headers.get('Content-Type', '').split(';')[0] != 'application/json' or not 0 < n <= 4096:
                return self.json({'error': 'expected small application/json body'}, 415)
            try:
                body = json.loads(self.rfile.read(n))
                assert isinstance(body, dict)
            except (ValueError, AssertionError):
                return self.json({'error': 'invalid JSON object'}, 400)
            if self.path == '/api/config':
                res = radio.request('config', body)
            elif self.path == '/api/iq':
                res = radio.request('iq', {k: body[k] for k in ('samples', 'rate') if k in body})
            else:
                return self.json({'error': 'not found'}, 404)
            self.json(res, 400 if res.get('error') else 200)

        def events(self):
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'close')
            self.end_headers()
            self.close_connection = True
            spec_seen = status_seen = -1
            try:
                while True:
                    with radio.cond:
                        radio.cond.wait_for(lambda: radio.spec_seq != spec_seen or radio.status_seq != status_seen,
                                            timeout=15)
                        spec, sseq, status, tseq = radio.spec, radio.spec_seq, radio.status, radio.status_seq
                    out = b''
                    if tseq != status_seen:
                        out += b'event: status\ndata: ' + json.dumps(status).encode() + b'\n\n'
                        status_seen = tseq
                    if sseq != spec_seen and spec:
                        out += b'event: spec\ndata: ' + json.dumps(spec).encode() + b'\n\n'
                        spec_seen = sseq
                    self.wfile.write(out or b': keepalive\n\n')
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass

    return H


def serve(port, http_port, open_browser=False):
    radio = Radio(Link(port))
    radio.start()
    httpd = ThreadingHTTPServer(('127.0.0.1', http_port), make_handler(radio, http_port))
    httpd.daemon_threads = True
    url = f'http://127.0.0.1:{http_port}/'
    print(f'sdrweb: {url}  (serial {port})', flush=True)
    if open_browser:
        threading.Timer(0.5, webbrowser.open, (url,)).start()
    return httpd, radio


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', default='/dev/ttyACM0')
    ap.add_argument('--http', type=int, default=8154)
    ap.add_argument('--open', action='store_true', help='open the browser')
    a = ap.parse_args()
    httpd, _ = serve(a.port, a.http, a.open)
    import signal, sys
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
