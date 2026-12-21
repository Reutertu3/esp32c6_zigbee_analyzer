# zigsniff — passive Zigbee (IEEE 802.15.4) sniffer on ESP32-C6

Research tool: log Zigbee traffic metadata in the user's own home to test whether
traffic patterns reveal occupancy. Design rationale and open questions: NOTES.md.

## Hard rules
- **Receive only.** Firmware must never transmit (no ACKs, no beacons, no joins). Any
  change touching radio config must preserve this. See NOTES.md "Passivity".
- Auto-ACK must stay off (`ieee802154_pib_set_auto_ack_tx(false)` after enable; driver
  default is ON and would ACK every frame in promiscuous mode). `S` line shows it.
- Do not join the Zigbee network or embed a network key in firmware. Decryption, if
  ever done, happens offline in Wireshark with the user's own key.
- Raw mode (esp-sdr) is NOT guaranteed passive (PHY calibration may transmit): never use it for
  the paper's capture runs, only zigsniff.
- Logs (`logs/`) are personal data about the user's household — never upload/share them.

## Toolchain
- ESP-IDF **v6.2-beta1** at `~/.espressif/v6.2-beta1/esp-idf` (managed by EIM).
  Activate: `. ~/.espressif/tools/activate_idf_v6.2-beta1.sh`
  (`idf.py` is not on PATH by default.)
- Target: `esp32c6`. Board enumerates as `/dev/ttyACM0` (USB-Serial-JTAG, 303a:1001).
- Build/flash: `idf.py set-target esp32c6 && idf.py build flash` (port auto-detect, or `-p /dev/ttyACM0`).
- Reference example: `$IDF_PATH/examples/ieee802154/ieee802154_cli`.

## Layout
- `main/main.c` — radio setup, ISR → queue → serial line writer, command parser.
- `main/describe.h` — MAC/NWK header → human text for F lines. Host-testable:
  `cc -Wall -I main host/test_describe.c -o /tmp/td && /tmp/td`
- `host/zigsniff.py` — stdlib-only Python: reads serial, writes pcap (LINKTYPE 283, 802.15.4 TAP).
- `host/features.py` — offline pcap+labels → per-window feature CSV + summary.
- `host/test_host.py` — round-trip self-check; run after touching host code.
- `start.sh --scan [sec]` — per-channel activity table (logger must be stopped).
- `start.sh --raw` — flashes esp-sdr if needed, runs `host/sdrweb.py` (localhost:8154) + `host/web/` UI.
  `host/fwprobe.py` detects the running firmware. `build-sdr/` = esp-sdr build (command: NOTES.md D10).
- `third_party/esp-sdr` — git submodule, GPL-3.0, **do not edit or copy code from it**; talk to it
  over its serial protocol only (`docs/protocol.md`, `docs/spectrum.md` there).
- Tests: `host/test_host.py`, `host/test_sdrweb.py` (fake device on pty; `--demo` serves the UI),
  `host/test_describe.c`. Run all after touching host or protocol code.
- `start.sh [ch] [port]` / `stop.sh` / `label.sh home|away|sleep` — logger lifecycle, ground truth.
- `logs/` — capture output (gitignored).

## Conventions
- Firmware: plain C, single file until it hurts. ISR callbacks in IRAM, do nothing but copy + `esp_ieee802154_receive_handle_done()`.
- Host: Python stdlib only (termios, struct) — no pyserial, no scapy at capture time.
- Serial protocol is line-based ASCII; spec lives in NOTES.md. Change both sides together.
