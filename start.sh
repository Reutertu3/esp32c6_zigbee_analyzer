#!/bin/sh
# ./start.sh [channel] [port]          Zigbee capture logger in background (channel: Z2M advanced.channel;
#                                      omit to lock the busiest channel from the boot survey)
# ./start.sh --scan [sec] [port]       per-channel activity table (sec per channel, default 3), exit
# ./start.sh --raw [port]              esp-sdr raw RF view: web UI at http://127.0.0.1:8154/
#
# The board runs one firmware at a time: each mode checks what is flashed and swaps if needed
# (~20 s). Builds must exist: idf.py build (zigsniff) / see NOTES.md "Raw mode" (esp-sdr).
cd "$(dirname "$0")" || exit 1
mkdir -p logs
PID=logs/zigsniff.pid   # shared by logger and web bridge: only one may own the serial port
IDF_PYTHON=${IDF_PYTHON:-$HOME/.espressif/tools/python/v6.2-beta1/venv/bin/python}
HTTP_PORT=${HTTP_PORT:-8154}

ours() { ps -o args= -p "$1" 2>/dev/null | grep -qE 'host/(zigsniff|sdrweb)\.py'; }   # PIDs get reused
if [ -f "$PID" ] && ours "$(cat "$PID")"; then
    echo "already running: $(ps -o args= -p "$(cat "$PID")") (pid $(cat "$PID")); ./stop.sh first"; exit 1
fi

# ensure_fw zigsniff|sdr PORT: flash the wanted firmware unless it is already running.
ensure_fw() {
    have=$(python3 host/fwprobe.py "$2") || { echo "cannot open $2"; exit 1; }
    [ "$have" = "$1" ] && return
    if [ "$1" = sdr ]; then build=build-sdr; else build=build; fi
    [ -f "$build/flash_args" ] || { echo "no $build/flash_args: build $1 first (NOTES.md)"; exit 1; }
    echo "board runs '$have', flashing $1 ..."
    (cd "$build" && "$IDF_PYTHON" -m esptool --chip esp32c6 -p "$2" -b 460800 \
        --before default-reset --after hard-reset write-flash @flash_args) >> logs/flash.log 2>&1 \
        || { echo "flash failed, see logs/flash.log"; exit 1; }
    sleep 2   # boot
}

case "$1" in
--scan)
    PORT=${3:-/dev/ttyACM0}
    ensure_fw zigsniff "$PORT"
    exec python3 host/zigsniff.py --scan "${2:-3}" --port "$PORT"
    ;;
--raw)
    PORT=${2:-/dev/ttyACM0}
    ensure_fw sdr "$PORT"
    nohup python3 host/sdrweb.py --port "$PORT" --http "$HTTP_PORT" >> logs/sdrweb.out 2>&1 &
    echo $! > "$PID"
    URL="http://127.0.0.1:$HTTP_PORT/"
    sleep 1
    kill -0 "$(cat "$PID")" 2>/dev/null || { echo "bridge failed, see logs/sdrweb.out"; rm -f "$PID"; exit 1; }
    echo "raw RF view (pid $(cat "$PID")): $URL   — ./stop.sh to end"
    [ -z "$NO_BROWSER" ] && command -v xdg-open >/dev/null && xdg-open "$URL" >/dev/null 2>&1 &
    ;;
*)
    PORT=${2:-/dev/ttyACM0}
    ensure_fw zigsniff "$PORT"
    nohup python3 host/zigsniff.py --port "$PORT" ${1:+--channel "$1"} >> logs/zigsniff.out 2>&1 &
    echo $! > "$PID"
    echo "started pid $! -> logs/"
    ;;
esac
