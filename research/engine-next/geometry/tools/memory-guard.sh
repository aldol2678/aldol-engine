#!/usr/bin/env bash
# ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — run a command and stop it when it uses too much memory.
#
#   bash tools/memory-guard.sh <limit MiB> <command> [args...]
#
# The resident memory (VmRSS) of the command is read from /proc about ten times a second. When it goes above
# the limit the command is killed, "memory guard: ... KILLED" is printed to stderr and the exit code is 137.
# Otherwise the exit code of the command is passed on. The highest value seen is printed to stderr either way.
# Purpose: a large measurement stage must not take the whole machine down when it does not fit; a stage that
# was stopped here is reported as not completed, with the memory it had reached.
# The limit is compared with the command's own process only (a single node process in this lab).
set -u
if [ "$#" -lt 2 ]; then echo "usage: bash tools/memory-guard.sh <limit MiB> <command> [args...]" >&2; exit 2; fi
LIMIT_MIB="$1"; shift
case "$LIMIT_MIB" in ''|*[!0-9]*) echo "memory guard: the limit must be a whole number of MiB" >&2; exit 2;; esac
LIMIT_KB=$(( LIMIT_MIB * 1024 ))

"$@" &
PID=$!
PEAK_KB=0
KILLED=0
while kill -0 "$PID" 2>/dev/null; do
  RSS_KB=0
  if [ -r "/proc/$PID/status" ]; then
    while read -r key value _; do
      if [ "$key" = "VmRSS:" ]; then RSS_KB="$value"; break; fi
    done < "/proc/$PID/status" 2>/dev/null
  fi
  case "$RSS_KB" in ''|*[!0-9]*) RSS_KB=0;; esac
  if [ "$RSS_KB" -gt "$PEAK_KB" ]; then PEAK_KB="$RSS_KB"; fi
  if [ "$RSS_KB" -gt "$LIMIT_KB" ]; then
    kill -9 "$PID" 2>/dev/null
    KILLED=1
    break
  fi
  sleep 0.1
done
wait "$PID" 2>/dev/null
CODE=$?
if [ "$KILLED" = "1" ]; then
  echo "memory guard: resident memory reached $(( PEAK_KB / 1024 )) MiB, above the limit of ${LIMIT_MIB} MiB; the command was KILLED" >&2
  exit 137
fi
echo "memory guard: highest resident memory seen $(( PEAK_KB / 1024 )) MiB (limit ${LIMIT_MIB} MiB); the command ended by itself with exit code $CODE" >&2
exit "$CODE"
