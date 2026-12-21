# esp32c6_zigbee_analyzer

Passive Zigbee (IEEE 802.15.4) traffic logger on an ESP32-C6, for research into whether
**traffic metadata alone reveals home occupancy**. It needs no network key and never joins the network.
It also includes a raw RF spectrum/waterfall web UI built on [esp-sdr](https://github.com/ESPARGOS/esp-sdr).

![Raw RF view on real hardware](docs/rf-view-live.png)
*`./start.sh --raw` on an ESP32-C6: 2400–2480 MHz, the raised hump is the receiver passband around the tuned 2440 MHz, dashed line = peak hold.*

## Features

- **zigsniff firmware:** promiscuous 802.15.4 receive on one channel. Hardware auto-ACK is
  explicitly **off**, because the driver default would ACK every frame. The serial output is human-readable:
  ```
  F t=12.345678 ch=15 rssi=-61 lqi=200 len=18 | DATA seq=42 0x1a2b>0x0000 pan=0x1234 ackreq; NWK data 0x1a2b>0x0000 radius=30 nseq=7 encrypted | 61882a…
  S t=100.087697 ch=15 rx=812 drop=0 sfd=840 fail=3 auto_ack=off
  ```
- **Logger:** writes pcap files (802.15.4 TAP format: RSSI, LQI, channel and µs timestamp per
  frame) that open directly in Wireshark. It reconnects on USB glitches and flushes every frame to disk.
- **Ground truth:** `./label.sh home|away|sleep` writes timestamped presence labels.
- **Features:** per-minute windows of cleartext metadata only (MAC/NWK frame types,
  per-device NWK source counts, sizes) joined with labels into a CSV, plus a quick
  home-vs-away separability check.
- **Raw RF view:** spectrum and waterfall with zoom/pan, peak/min hold and markers; Wi-Fi/Zigbee/BLE
  channel-plan layers; per-channel activity table (level, floor, SNR, bursts/s, busy, 60 s history);
  raw I/Q bursts with constellation and `.cs8` export. Design: [docs/rf-view-storyboard.md](docs/rf-view-storyboard.md).

![RF view with demo data](docs/rf-view-demo.png)
*The UI with the built-in fake device (`python3 host/test_sdrweb.py --demo`): synthetic Zigbee bursts on channels 15/20/25.*

## Requirements

ESP32-C6 board on native USB (`/dev/ttyACM0`), ESP-IDF **v6.2** (tested with 6.2-beta1),
Python 3.10+ (standard library only), Linux.

## Build

```sh
git clone --recursive https://github.com/Reutertu3/esp32c6_zigbee_analyzer && cd esp32c6_zigbee_analyzer
. ~/.espressif/tools/activate_idf_v6.2-beta1.sh     # or your IDF export.sh
idf.py set-target esp32c6 && idf.py build           # zigsniff -> build/
idf.py -C third_party/esp-sdr -B build-sdr -DIDF_TARGET=esp32c6 \
  -DSDKCONFIG=$PWD/build-sdr/sdkconfig \
  -DSDKCONFIG_DEFAULTS=$PWD/third_party/esp-sdr/sdkconfig.defaults.esp32c6 build   # esp-sdr -> build-sdr/ (optional)
```

`start.sh` flashes whichever firmware its mode needs, so you don't need to run `idf.py flash` yourself.

## Usage

```sh
./start.sh --scan 10        # Zigbee activity per channel (10 s each), then exit
./start.sh 15               # log channel 15 in the background -> logs/<date>.pcap + .log
./label.sh away "office"    # ground-truth label
./stop.sh
python3 host/features.py logs/*.pcap     # -> features.csv + summary

./start.sh --raw            # raw RF web UI at http://127.0.0.1:8154/ (./stop.sh to end)
```

Get the channel from Zigbee2MQTT (`advanced.channel`, default 11). If you omit it, the firmware locks the busiest channel.

## Caveats

- Raw mode (esp-sdr) is **not guaranteed passive**: PHY calibration may transmit. Use it for
  exploration, and use zigsniff for measurements.
- The raw view's usable passband is only ≈10–30 MHz around the tuned frequency, even at 80 MS/s.
  Levels are relative dB, uncalibrated. On-chip FFTs cover ~0.2 % of samples: they catch most
  Zigbee data frames but miss many short ACKs.
- Capture only networks you own. The logs are personal data and are git-ignored.

## Layout

| Path | What |
| --- | --- |
| `main/` | zigsniff firmware (`main.c`, `describe.h` header decoder) |
| `host/zigsniff.py` | serial → pcap logger, `--scan` |
| `host/features.py` | pcaps + labels → feature CSV |
| `host/sdrweb.py`, `host/web/` | esp-sdr bridge + web UI |
| `host/fwprobe.py` | detects which firmware is on the board |
| `host/test_*.py`, `host/test_describe.c` | self-checks (`test_sdrweb.py --demo` runs the UI without hardware) |
| `third_party/esp-sdr` | submodule, GPL-3.0, separate firmware |
| `NOTES.md` | design decisions and measurements |

## License

This project's own code has no license file yet. esp-sdr is GPL-3.0-or-later and stays a
separate program: it is never linked into or copied into this code.
