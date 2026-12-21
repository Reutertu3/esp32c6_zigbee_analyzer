# NOTES — design decisions & research log

## Goal
Show that passive observation of Zigbee traffic (no decryption) reliably infers home
occupancy. Zigbee encrypts the NWK payload, but the MAC/NWK headers, frame sizes,
timing and src/dst short addresses are cleartext → classic traffic-analysis side channel.
Tests: the author's own home only.

## Decisions (status: ACCEPTED 2026-12-21, implemented)

### D1 Radio: raw `esp_ieee802154` driver, not the Zigbee stack
We don't want to join anything; we want every frame. Promiscuous mode + `rx_when_idle`.
Wi-Fi/BLE stay off → 802.15.4 owns the 2.4 GHz RF frontend 100% (C6 shares it otherwise).

### D2 Passivity
No `esp_ieee802154_transmit*` calls anywhere. **Finding (driver source, IDF v6.2-beta1):**
the PIB defaults to `auto_ack_tx=true`, and in promiscuous mode the address filter is off.
`esp_ieee802154_dev.c` then sends a HW ACK for *every* ACK-request frame it hears, which
would inject spoofed ACKs into the network. There is no public API to turn this off, so
main.c calls the driver-global `ieee802154_pib_set_auto_ack_tx(false)` and
`..._set_enhance_ack_tx(false)` after `esp_ieee802154_enable()` (enable resets the PIB).
The `S` line reports the live `auto_ack_tx` value as evidence for the paper, and boot
showed `auto_ack_tx=0`. Re-check on every IDF upgrade.
Still TODO, optional: confirm on air with a second sniffer that no ACKs are emitted.

### D3 Channel: fixed, with a survey command
Zigbee doesn't hop. On boot: survey ch 11–26 (3 s each, ~48 s total, count frames), print
the result, lock to the busiest. Override via serial `c <ch>` / `./start.sh <ch>`. The
logger re-sends the lock after a device reboot. Prefer the explicit channel from Z2M
(`configuration.yaml` → `advanced.channel`): a 3 s dwell can miss a quiet network. One radio = one channel; a home Zigbee
network is on one channel, so that's sufficient.

### D4 Data path
ISR copies frame (≤127 B + RSSI/LQI + SFD timestamp) into a FreeRTOS queue
(~64 deep), releases the buffer. A task prints one line per frame. Queue full →
increment drop counter, reported in the periodic status line. Zigbee home traffic is
tens of frames/s at most; USB-Serial-JTAG does ~1 MB/s, so we have plenty of headroom.

### D5 Serial protocol (ASCII lines, firmware → host), readable in `tio` *and* parseable
```
F t=12.345678 ch=15 rssi=-61 lqi=200 len=18 | DATA seq=42 0x1a2b>0x0000 pan=0x1234 ackreq; NWK data 0x1a2b>0x0000 radius=30 nseq=7 encrypted | 61882a...
S t=100.087697 ch=11 rx=0 drop=0 sfd=5 fail=0 auto_ack=off       # every 10 s
I survey ch=11 frames=0 sfd=0 / I locked ch=11 / I boot ... / I commands: ...
```
F = `key=value` fields `|` human description (firmware `main/describe.h`, never contains
`|`, capped at ~160 chars) `|` raw PSDU hex without FCS. The logger only trusts the first and
last parts and checks `len` against the hex. The description is for people. Analysis
re-parses the raw bytes (`features.py`), so the two decoders don't have to agree perfectly.
`t` = device uptime (exact µs). sfd = preambles heard, fail = RX aborted/bad CRC.
MAC cmd `data-req(poll)` = sleepy end device polling its parent (periodic, not activity).
Host → firmware: `c <11..26>` lock channel, `s [sec]` survey (sec/channel), `h` help.
One format serves humans and the logger, so there's no mode switch to forget.

### D6 Host logger: stdlib Python → pcap
`host/zigsniff.py` opens the tty raw (termios), parses lines, and writes
`logs/<YYYYmmdd-HHMMSS>.pcap` using **LINKTYPE_IEEE802_15_4_TAP (283)**. That format
carries channel + RSSI + LQI per packet, and Wireshark/tshark/scapy dissect Zigbee from
it. Packet timestamp = host wall clock (UTC), since we need to correlate with real-world
presence. The device µs timestamp goes into the status log for precise inter-arrival times
if needed. `S`/`I` lines → `logs/<same>.log`. Flush every packet so a crash or
power loss costs at most one frame.

### D7 start.sh / stop.sh
- `start.sh [port]`: nohup the logger, write `logs/zigsniff.pid`, refuse if already running.
- `stop.sh`: SIGTERM via the PID file, logger closes the pcap cleanly.
- Flashing is separate (`idf.py flash`), not part of start.sh.
- Logger auto-reconnects if the tty disappears (USB glitch over a multi-day capture).

### D8 Ground truth (needed for the paper)
`./label.sh home|away|sleep [note]` appends `ISO-timestamp,label,note` to
`logs/labels.csv`. A label holds until the next one.

### D9 Analysis: `host/features.py`
pcaps + labels → one CSV row per window (default 60 s, empty windows included because
silence is signal): frames, bytes, MAC ack/cmd/beacon, NWK data/cmd, active devices,
top talker, plus one `dev_<nwk_src>` column per device (NWK *originator* address, not
the MAC last hop). Prints per-label means and the best single-feature home-vs-away
threshold (balanced accuracy, **in-sample**: a sanity check, not a result). For the paper,
use proper ML on the CSV (pandas/sklearn, train/test split by day). Tip: if you load your own network key into Wireshark (from Z2M/ZHA config),
it maps short addresses → device types (motion sensor, bulb, plug). That's useful for
the paper's explanation. The classifier itself should still be trained on undecryptable
features only, so the attack model stays honest.

### D10 Raw RF mode (`./start.sh --raw`): esp-sdr + web UI
- **Separate firmware.** [esp-sdr](https://github.com/ESPARGOS/esp-sdr) (GPL-3.0) is a git
  submodule at `third_party/esp-sdr`, pinned to `3ab3b65` (2026-11-16). It is not merged into
  zigsniff: no license mixing, and its receive tricks (undocumented Wi-Fi debug path, masked
  interrupts) stay out of our passive sniffer. Our UI only talks to it over its serial protocol.
- **Firmware swap.** `host/fwprobe.py` tells the two apart (esp-sdr echoes `SYNC`, zigsniff
  prints `I`/`S` lines). `start.sh` flashes whichever its mode needs from `build/` or
  `build-sdr/` (~6 s write + boot). Both use the default partition layout. zigsniff erases
  incompatible NVS left by esp-sdr.
- **Build.** esp-sdr pins IDF commit `25fe69f9` (not installed), but builds cleanly with v6.2-beta1:
  `idf.py -C third_party/esp-sdr -B build-sdr -DIDF_TARGET=esp32c6 -DSDKCONFIG=$PWD/build-sdr/sdkconfig -DSDKCONFIG_DEFAULTS=$PWD/third_party/esp-sdr/sdkconfig.defaults.esp32c6 build`
  (needs `git submodule update --init --recursive` for its esp-dsp).
- **Bridge.** `host/sdrweb.py` is stdlib only, the single owner of the tty, and binds to 127.0.0.1:8154.
  It runs `SPEC 0 …` continuously and merges device frames (max for peak detector, mean otherwise)
  down to ≤25/s for the browser over SSE. For a config or I/Q request it stops the stream
  (any byte), reads through `SPECEND`, sends the command, and restarts. On a CRC or framing
  error it reconnects instead of guessing (protocol doc requirement).
  Security: Host/Origin allowlist (DNS rebinding), JSON-only POST (blocks form CSRF), strict CSP,
  server-side validation of every value against `LIMITS?` / the C6's 1950–2850 MHz range.
- **UI** (`host/web/`, no CDN): spectrum + peak hold, waterfall (3 palettes), Zigbee/Wi-Fi/BLE
  overlays, per-Zigbee-channel energy + bursts/s (channel peak >10 dB over its own slow noise
  baseline), I/Q burst (time domain, constellation, stats, `.cs8` export with Q un-negated),
  PNG snapshot, keyboard tuning.
- **Not passive.** esp-sdr's PHY calibration "can still transmit" (its docs/rx-controls.md).
  Use `--raw` for exploration and figures only. Capture for the paper with zigsniff.

**Measured 2026-12-21 (this board, indoor):** 811 FFT/s, 256 bins, coverage ≈0.2% of samples,
i.e. a 3.2 µs window about every 1.2 ms: it catches most Zigbee data frames (1–4 ms) but misses
many ACKs (~0.35 ms). The usable passband is **not** the full 80 MHz span. The raised region
follows the LO: about −2…+6 MHz at bandwidth "widest"(0), and up to ~±14 MHz at `BANDWIDTH 30`.
Outside it, bins sit 15–25 dB lower. Non-monotonic in the setting, with Wi-Fi ch 6 in the
air, so this is rough. To watch Zigbee: center on the channel. Levels are relative dB (code/2), uncalibrated.

## Usage
```
. ~/.espressif/tools/activate_idf_v6.2-beta1.sh && idf.py build flash   # once
./start.sh 11            # channel from Z2M; omit for survey
./start.sh --scan 10     # channel activity table
./start.sh --raw         # raw RF web UI (flashes esp-sdr; plain start.sh flashes zigsniff back)
./label.sh home "back from work"
./stop.sh
python3 host/features.py logs/*.pcap      # -> features.csv + summary
python3 host/test_host.py                 # self-checks
python3 host/test_sdrweb.py               # bridge vs fake esp-sdr on a pty
python3 host/test_sdrweb.py --demo        # UI without hardware: http://127.0.0.1:8155/
```

## Log
- 2026-12-21: first on-hardware runs. RX starts OK, auto_ack_tx=0. **0 frames on all 16
  channels** over a survey plus about 2 min on ch 11. Only ~7 stray SFDs, 0 CRC failures,
  so the radio is listening but nothing decodable is in range. Pending: the user's Z2M
  channel and the sniffer's distance from the coordinator.

## Known caveats
- Output backlog: while no host has the tty open, the USB driver buffers lines. On
  connect, the backlog gets one host timestamp. TAP SOF timestamp (device µs) stays exact.
  Harmless when the logger runs continuously.
- IDF is v6.2-**beta1**; EIM lists only esp32s3 as an installed target, but the RISC-V
  toolchain is present. Verify `set-target esp32c6` on first build.
- USB-Serial-JTAG: opening the tty does not reset the chip (verified).
- Only frames with valid FCS are delivered (HW filter). Corrupted frames are lost, fine for metadata.
- Single antenna position biases RSSI; document placement in the paper.
