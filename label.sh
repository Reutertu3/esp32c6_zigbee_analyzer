#!/bin/sh
# Ground truth: ./label.sh home|away|sleep [note...]  -> logs/labels.csv
cd "$(dirname "$0")" || exit 1
case "$1" in home|away|sleep) ;; *) echo "usage: $0 home|away|sleep [note]"; exit 1;; esac
L=$1; shift
mkdir -p logs
echo "$(date -Iseconds),$L,$*" >> logs/labels.csv
tail -1 logs/labels.csv
