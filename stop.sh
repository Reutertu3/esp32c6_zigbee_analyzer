#!/bin/sh
cd "$(dirname "$0")" || exit 1
PID=logs/zigsniff.pid
[ -f "$PID" ] || { echo "not running"; exit 0; }
P=$(cat "$PID")
kill "$P" 2>/dev/null
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$P" 2>/dev/null || break; sleep 0.5; done
kill -0 "$P" 2>/dev/null && { echo "pid $P did not exit"; exit 1; }
rm -f "$PID"
echo "stopped"
