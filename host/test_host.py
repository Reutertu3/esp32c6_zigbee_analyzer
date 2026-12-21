#!/usr/bin/env python3
"""Round trip: firmware line -> pcap (zigsniff) -> parse/windows/threshold (features)."""
import io, os, sys, tempfile
sys.path.insert(0, os.path.dirname(__file__))
import zigsniff, features

# MAC data, ack-req, PAN-compressed, short/short, NWK data+security, NWK src 0x1a2b
ZB = bytes.fromhex('6188' '2a' '3412' '0000' '2b1a' '0802' '0000' '2b1a' '1e' '07') + b'\xaa' * 20
ACK = bytes.fromhex('0200' '2a')


def test():
    lines, t0 = [], 28_333_334 * 60.0  # minute-aligned
    for m in range(10):                       # 10 one-minute windows
        n = 8 if m < 5 else 1                 # first 5 busy (home), last 5 quiet (away)
        for k in range(n):
            lines.append((t0 + m * 60 + k, f'F t={m * 60}.{k:06d} ch=15 rssi=-61 lqi=200 len={len(ZB)} | DATA x | {ZB.hex()}'))
            lines.append((t0 + m * 60 + k + .001, f'F t={m * 60}.{k + 900:06d} ch=15 rssi=-55 lqi=210 len=3 | ACK seq=42 | {ACK.hex()}'))
    assert zigsniff.frame_record('F t=0.1 ch=15 rssi=-61 lqi=200 len=1 | x | zz', t0) is None  # bad hex
    assert zigsniff.frame_record('F t=0.1 ch=15 rssi=-61 lqi=200 len=2 | x | 0200', t0) is not None
    assert zigsniff.frame_record('F t=0.1 ch=15 rssi=-61 lqi=200 len=3 | x | 0200', t0) is None  # len mismatch
    assert zigsniff.frame_record('F t=0.1 ch=15 rssi=-61 len=2 | x | 0200', t0) is None  # missing field
    path = os.path.join(tempfile.mkdtemp(), 'x.pcap')
    with open(path, 'wb') as f:
        f.write(zigsniff.pcap_global_header())
        for t, l in lines:
            f.write(zigsniff.frame_record(l, t))
        f.write(b'\x00' * 7)                  # truncated trailing record (power loss) must be tolerated
    frames = list(features.read_pcap(path))
    assert len(frames) == len(lines) and frames[0][1] == ZB and abs(frames[0][0] - t0) < 1e-5
    p = features.parse(ZB)
    assert (p['mac'], p['nwk'], p['nwk_src'], p['mac_src']) == ('data', 'data', 0x1a2b, 0x1a2b), p
    assert features.parse(ACK)['mac'] == 'ack'
    labels = [(t0 - 1, 'home'), (t0 + 300, 'away')]
    rows, devs = features.windows(frames, 60, labels)
    assert devs == [0x1a2b] and len(rows) == 10
    assert [r['label'] for r in rows] == ['home'] * 5 + ['away'] * 5
    assert rows[0]['nwk_data'] == 8 and rows[0]['mac_ack'] == 8 and rows[9]['dev_1a2b'] == 1
    bacc, thr, d = features.best_threshold(rows, 'nwk_data')
    assert bacc == 1.0 and d == '>' and 1 <= thr < 8, (bacc, thr, d)
    features.summary(rows, out=io.StringIO())
    print('ok')


if __name__ == '__main__':
    test()
