#!/usr/bin/env python3
"""Offline: pcaps + labels.csv -> per-window feature CSV + occupancy summary.

Uses only cleartext metadata (MAC header, NWK header, sizes, timing) — what an outside
attacker without the network key sees. Stdlib only.

Usage: features.py [--window 60] [--labels logs/labels.csv] [--out features.csv] logs/*.pcap
"""
import argparse, bisect, collections, csv, struct, sys
from datetime import datetime

MAC_TYPES = {0: 'beacon', 1: 'data', 2: 'ack', 3: 'cmd'}
ADDR_LEN = {0: 0, 2: 2, 3: 8}


def read_pcap(path):
    """Yield (host_time, psdu) from a LINKTYPE 283 pcap. Tolerates a truncated last record."""
    with open(path, 'rb') as f:
        hdr = f.read(24)
        if len(hdr) < 24 or struct.unpack('<I', hdr[:4])[0] != 0xa1b2c3d4:
            raise ValueError(f'{path}: not a little-endian µs pcap')
        while (rec := f.read(16)) and len(rec) == 16:
            sec, usec, incl, _ = struct.unpack('<IIII', rec)
            data = f.read(incl)
            if len(data) < incl:
                break
            taplen = struct.unpack('<H', data[2:4])[0]
            yield sec + usec / 1e6, data[taplen:]


def parse(psdu):
    """MAC + (if Zigbee data) NWK header fields. Returns dict; unknown/short frames get mac='bad'."""
    p = {'len': len(psdu), 'mac': 'bad', 'nwk': None, 'nwk_src': None, 'mac_src': None}
    if len(psdu) < 3:
        return p
    fcf = psdu[0] | psdu[1] << 8
    p['mac'] = MAC_TYPES.get(fcf & 7, 'other')
    panid_comp, dst_mode, src_mode = fcf >> 6 & 1, fcf >> 10 & 3, fcf >> 14 & 3
    i = 3
    if dst_mode:
        i += 2 + ADDR_LEN.get(dst_mode, 0)
    if src_mode:
        if not panid_comp:
            i += 2
        n = ADDR_LEN.get(src_mode, 0)
        if src_mode == 2 and i + 2 <= len(psdu):
            p['mac_src'] = psdu[i] | psdu[i + 1] << 8
        i += n
    if p['mac'] == 'data' and not fcf & 8 and i + 8 <= len(psdu):  # MAC security unused by Zigbee
        nfc = psdu[i] | psdu[i + 1] << 8
        p['nwk'] = 'data' if nfc & 3 == 0 else 'cmd' if nfc & 3 == 1 else 'other'
        p['nwk_src'] = psdu[i + 4] | psdu[i + 5] << 8  # originator, not last hop
    return p


def load_labels(path):
    """labels.csv rows: iso_timestamp,label[,note] -> sorted [(t, label)]."""
    out = []
    try:
        with open(path) as f:
            for row in csv.reader(f):
                if len(row) >= 2:
                    out.append((datetime.fromisoformat(row[0]).timestamp(), row[1].strip()))
    except FileNotFoundError:
        pass
    return sorted(out)


def label_at(labels, t):
    i = bisect.bisect_right([x[0] for x in labels], t) - 1
    return labels[i][1] if i >= 0 else 'unknown'


def windows(frames, window, labels):
    """frames: iterable of (t, psdu). Returns (rows, device_ids)."""
    buckets = collections.defaultdict(list)
    for t, psdu in frames:
        buckets[int(t // window) * window].append(parse(psdu))
    devs = sorted({p['nwk_src'] for b in buckets.values() for p in b if p['nwk'] == 'data'})
    rows = []
    if not buckets:
        return rows, devs
    for w in range(min(buckets), max(buckets) + window, window):  # include empty windows: silence is signal
        b = buckets.get(w, [])
        per_dev = collections.Counter(p['nwk_src'] for p in b if p['nwk'] == 'data')
        row = {
            't': w, 'time': datetime.fromtimestamp(w).isoformat(timespec='seconds'),
            'label': label_at(labels, w),
            'frames': len(b), 'bytes': sum(p['len'] for p in b),
            'mac_ack': sum(p['mac'] == 'ack' for p in b),
            'mac_cmd': sum(p['mac'] == 'cmd' for p in b),
            'mac_beacon': sum(p['mac'] == 'beacon' for p in b),
            'nwk_data': sum(p['nwk'] == 'data' for p in b),
            'nwk_cmd': sum(p['nwk'] == 'cmd' for p in b),
            'active_devs': len(per_dev),
            'top_dev_frames': max(per_dev.values(), default=0),
        }
        row.update({f'dev_{d:04x}': per_dev.get(d, 0) for d in devs})
        rows.append(row)
    return rows, devs


def best_threshold(rows, feat, pos='home', neg='away'):
    """Best single-feature threshold separating pos vs neg. Returns (balanced_acc, thr, direction)."""
    pts = [(r[feat], r['label'] == pos) for r in rows if r['label'] in (pos, neg)]
    npos = sum(y for _, y in pts)
    nneg = len(pts) - npos
    if not npos or not nneg:
        return None
    best = (0.0, 0, '>')
    for thr in sorted({v for v, _ in pts}):
        tp = sum(v > thr and y for v, y in pts)
        tn = sum(v <= thr and not y for v, y in pts)
        bacc = (tp / npos + tn / nneg) / 2
        best = max(best, (bacc, thr, '>'), (1 - bacc, thr, '<='))
    return best


def summary(rows, out=sys.stdout):
    feats = [k for k in rows[0] if k not in ('t', 'time', 'label')] if rows else []
    by = collections.defaultdict(list)
    for r in rows:
        by[r['label']].append(r)
    print('windows per label:', {k: len(v) for k, v in by.items()}, file=out)
    for k, v in by.items():
        means = {f: round(sum(r[f] for r in v) / len(v), 2) for f in ('frames', 'nwk_data', 'nwk_cmd', 'active_devs')}
        print(f'  {k:8s} mean/window {means}', file=out)
    scored = [(best_threshold(rows, f), f) for f in feats]
    scored = sorted((s, f) for s, f in scored if s)[::-1][:10]
    if scored:
        print('best single-feature home-vs-away separators (balanced acc, in-sample):', file=out)
        for (bacc, thr, d), f in scored:
            print(f'  {bacc:.3f}  {f} {d} {thr}', file=out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('pcaps', nargs='+')
    ap.add_argument('--window', type=int, default=60, help='seconds')
    ap.add_argument('--labels', default='logs/labels.csv')
    ap.add_argument('--out', default='features.csv')
    a = ap.parse_args()
    frames = sorted(fr for p in a.pcaps for fr in read_pcap(p))
    rows, _ = windows(frames, a.window, load_labels(a.labels))
    with open(a.out, 'w', newline='') as f:
        if rows:
            w = csv.DictWriter(f, fieldnames=list(rows[0]))
            w.writeheader()
            w.writerows(rows)
    print(f'{len(frames)} frames -> {len(rows)} windows -> {a.out}')
    summary(rows)


if __name__ == '__main__':
    main()
