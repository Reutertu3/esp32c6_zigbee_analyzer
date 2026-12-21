#!/bin/sh
# Stop the logger or web bridge started by start.sh. Only signals a PID that is really ours.
cd "$(dirname "$0")" || exit 1
PID=logs/zigsniff.pid
[ -f "$PID" ] || { echo "not running"; exit 0; }
P=$(cat "$PID")
if ! ps -o args= -p "$P" 2>/dev/null | grep -qE 'host/(zigsniff|sdrweb)\.py'; then
    echo "pid $P is not our logger/bridge (stale pid file); removed it, signalled nothing"
    rm -f "$PID"; exit 0
fi
kill "$P"
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$P" 2>/dev/null || break; sleep 0.5; done
kill -0 "$P" 2>/dev/null && { echo "pid $P did not exit"; exit 1; }
rm -f "$PID"
echo "stopped"
