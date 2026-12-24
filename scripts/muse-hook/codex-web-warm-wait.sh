#!/usr/bin/env bash
# Codex Web Muse Companion — Zero-Token Warm-Wait Helper
#
# Run once right after companion_post_reply(final: true) with the returned
# `doorbell_seq` (e.g. `codex-web-warm-wait.sh 42`).
#
# What it does:
#   - Commits cursor.seq = <doorbell_seq> and clears cold-wake cooldown.
#   - Holds a fresh $STATE_DIR/warm.json heartbeat while long-polling the blind
#     doorbell with `mode=warm` (0 LLM tokens, 0 CPU while blocked).
#   - Wakes in <1s when a follow-up owner message arrives and prints exactly one line:
#       NEW_MESSAGES seq=<N>   -> call companion_check_pending(companion="muse") immediately
#       IDLE_TIMEOUT           -> no follow-up within WARM_IDLE_SECS; end turn cleanly
#       TOTAL_CAP              -> warm session reached WARM_TOTAL_SECS; end turn cleanly
#       POLL_ERROR             -> repeated network errors; outer hook resumes automatically
#
# Self-healing guarantee:
#   - If this worker crashes before calling companion_check_pending, warm.json stops
#     refreshing; once stale (>75s), codex-web-watch.sh automatically spawns a fresh worker.
#
# Required env:
#   CWEB_DOORBELL_URL      Blind doorbell URL (https://api.example.com/companions/doorbell/db_...)
# Optional env:
#   CWEB_HOOK_STATE_DIR    Shared state dir with codex-web-watch.sh (default: $HOME/hooks/state/codex-web)
#   CWEB_WARM_IDLE_SECS    Idle stay-warm window in seconds (default: 180)
#   CWEB_WARM_TOTAL_SECS   Max total warm session duration in seconds (default: 1800)
#   CWEB_WARM_POLL_SECS    Per-request long-poll duration in seconds (default: 50, max 55)

set -uo pipefail

DOORBELL_URL=${CWEB_DOORBELL_URL:-}
STATE_DIR=${CWEB_HOOK_STATE_DIR:-$HOME/hooks/state/codex-web}
IDLE_SECS=${CWEB_WARM_IDLE_SECS:-180}
TOTAL_SECS=${CWEB_WARM_TOTAL_SECS:-1800}
POLL_SECS=${CWEB_WARM_POLL_SECS:-50}

SEQ_ARG=${1:-}
if [ -z "$DOORBELL_URL" ]; then
  echo "POLL_ERROR missing_doorbell_url"
  exit 0
fi

mkdir -p "$STATE_DIR"
CURSOR_FILE="$STATE_DIR/cursor.seq"
WARM_FILE="$STATE_DIR/warm.json"
COOLDOWN_FILE="$STATE_DIR/wake-cooldown.json"

atomic_write() {
  local target="$1" content="$2"
  local tmp="${target}.tmp.$$"
  printf '%s' "$content" > "$tmp" 2>/dev/null && mv "$tmp" "$target" 2>/dev/null || true
}

# Resolve target baseline seq (explicit arg preferred, else cursor.seq, else 0)
SEQ=""
if [[ "$SEQ_ARG" =~ ^[0-9]+$ ]]; then
  SEQ="$SEQ_ARG"
elif [ -f "$CURSOR_FILE" ]; then
  SEQ=$(tr -dc '0-9' < "$CURSOR_FILE" 2>/dev/null || true)
fi
SEQ=${SEQ:-0}

# Advance cursor.seq monotonically (never move backward) and clear cold-wake cooldown
CUR_SAVED=""
if [ -f "$CURSOR_FILE" ]; then
  CUR_SAVED=$(tr -dc '0-9' < "$CURSOR_FILE" 2>/dev/null || true)
fi
if [ -z "$CUR_SAVED" ] || [ "$SEQ" -gt "$CUR_SAVED" ]; then
  atomic_write "$CURSOR_FILE" "$SEQ"
fi
rm -f "$COOLDOWN_FILE" 2>/dev/null || true

NOW=$(date +%s)
SINCE=$NOW
if [ -f "$WARM_FILE" ]; then
  PREV_SINCE=$(python3 - "$WARM_FILE" "$NOW" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1], 'r', encoding='utf-8'))
    s = int(d.get('since', 0))
    u = int(d.get('until', 0))
    now = int(sys.argv[2])
    if s > 0 and u > now:
        print(s)
except Exception:
    pass
PY
)
  if [ -n "$PREV_SINCE" ]; then
    SINCE="$PREV_SINCE"
  fi
fi

CAP=$((SINCE + TOTAL_SECS))
DEADLINE=$((NOW + IDLE_SECS))
if [ "$DEADLINE" -gt "$CAP" ]; then
  DEADLINE=$CAP
fi

write_warm() {
  local hb
  hb=$(date +%s)
  atomic_write "$WARM_FILE" "{\"since\":${SINCE},\"activity\":${NOW},\"heartbeat\":${hb},\"until\":${CAP},\"seq\":${SEQ}}"
}

if [ "$NOW" -ge "$CAP" ]; then
  rm -f "$WARM_FILE" 2>/dev/null || true
  echo "TOTAL_CAP"
  exit 0
fi

write_warm
CONSEC_ERRORS=0

while :; do
  CUR=$(date +%s)
  if [ "$CUR" -ge "$DEADLINE" ]; then
    rm -f "$WARM_FILE" 2>/dev/null || true
    if [ "$CUR" -ge "$CAP" ]; then
      echo "TOTAL_CAP"
    else
      echo "IDLE_TIMEOUT"
    fi
    exit 0
  fi

  REM=$((DEADLINE - CUR))
  WAIT=$POLL_SECS
  if [ "$WAIT" -gt "$REM" ]; then
    WAIT=$REM
  fi
  if [ "$WAIT" -gt 55 ]; then
    WAIT=55
  fi
  if [ "$WAIT" -lt 1 ]; then
    WAIT=1
  fi

  write_warm
  MAX_TIME=$((WAIT + 12))
  RESP=$(curl -fsS --max-time "$MAX_TIME" "${DOORBELL_URL}?since=${SEQ}&wait=${WAIT}&mode=warm" 2>/dev/null || true)
  PARSED=$(python3 - "$RESP" <<'PY'
import json, sys
try:
    d = json.loads(sys.argv[1])
    seq = int(d['seq'])
    changed = 1 if d.get('changed') else 0
    print(f"{seq} {changed}")
except Exception:
    pass
PY
)

  if [ -z "$PARSED" ]; then
    CONSEC_ERRORS=$((CONSEC_ERRORS + 1))
    if [ "$CONSEC_ERRORS" -ge 3 ]; then
      rm -f "$WARM_FILE" 2>/dev/null || true
      echo "POLL_ERROR"
      exit 0
    fi
    sleep 5
    continue
  fi

  CONSEC_ERRORS=0
  read -r RESP_SEQ CHANGED <<< "$PARSED"
  if [ "$CHANGED" = "1" ] || [ "$RESP_SEQ" -gt "$SEQ" ]; then
    # Advance cursor.seq monotonically so a multi-step warm turn (>WARM_STALE_SECS)
    # never triggers a false duplicate cold wake for the same seq; any newer message
    # arriving afterward is still delivered via pending_count or post-stale self-heal.
    CUR_SAVED=""
    if [ -f "$CURSOR_FILE" ]; then
      CUR_SAVED=$(tr -dc '0-9' < "$CURSOR_FILE" 2>/dev/null || true)
    fi
    if [ -z "$CUR_SAVED" ] || [ "$RESP_SEQ" -gt "$CUR_SAVED" ]; then
      atomic_write "$CURSOR_FILE" "$RESP_SEQ"
    fi
    SEQ="$RESP_SEQ"
    write_warm
    echo "NEW_MESSAGES seq=${RESP_SEQ}"
    exit 0
  fi
done
