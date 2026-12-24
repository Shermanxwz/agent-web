#!/usr/bin/env bash
# Codex Web Muse Companion — Outer Blind-Doorbell Hook v2
#
# Official Meta Muse Hook script (zero secrets, zero PII).
# Features adapted from production Muse hook patterns:
#   1. Single-instance flock (prevents overlapping hook invocations).
#   2. Warm-Wait mutual exclusion: when a warm Muse worker holds a fresh
#      warm.json heartbeat, suppress duplicate cold wakes without advancing
#      cursor.seq (auto self-heals if the warm worker crashes).
#   3. Cold-wake cooldown dedup: prevents duplicate worker storms when
#      multiple messages arrive during a worker's cold-start window.
#   4. Debounced failure alerting + automatic recovery notice.
#
# Required env:
#   CWEB_DOORBELL_URL   Blind doorbell URL (e.g. https://api.example.com/companions/doorbell/db_...)
# Optional env:
#   CWEB_HOOK_STATE_DIR      State directory (default: $HOME/hooks/state/codex-web)
#   CWEB_POLL_WAIT_SECS      Long-poll hold duration in seconds (default: 50, max 55)
#   CWEB_WARM_STALE_SECS     Warm heartbeat freshness threshold (default: 75)
#   CWEB_WAKE_COOLDOWN_SECS  Suppress duplicate cold wakes during cold-start (default: 45)
#   CWEB_FAIL_ALERT_SECS     Continuous failure duration before alerting (default: 600)
#   CWEB_FAIL_REPEAT_SECS    Re-alert interval while failing (default: 3600)

set -euo pipefail

if [ -n "${HATCH_HOOK_RUNTIME:-}" ] && [ -f "${HATCH_HOOK_RUNTIME}" ]; then
  # shellcheck disable=SC1090
  source "$HATCH_HOOK_RUNTIME"
else
  wake() {
    if [ $# -ge 2 ] && [ -n "$2" ]; then
      printf 'WAKE %s %s\n' "$1" "$2"
    else
      printf 'WAKE %s {}\n' "$1"
    fi
  }
  silent() { :; }
fi

DOORBELL_URL=${CWEB_DOORBELL_URL:-}
if [ -z "$DOORBELL_URL" ]; then
  silent "CWEB_DOORBELL_URL not set"
  exit 0
fi

STATE_DIR=${CWEB_HOOK_STATE_DIR:-$HOME/hooks/state/codex-web}
WAIT_SECS=${CWEB_POLL_WAIT_SECS:-50}
WARM_STALE_SECS=${CWEB_WARM_STALE_SECS:-75}
WAKE_COOLDOWN_SECS=${CWEB_WAKE_COOLDOWN_SECS:-45}
FAIL_ALERT_SECS=${CWEB_FAIL_ALERT_SECS:-600}
FAIL_REPEAT_SECS=${CWEB_FAIL_REPEAT_SECS:-3600}
DRY=${HATCH_HOOK_DRY_RUN:-0}

mkdir -p "$STATE_DIR"

exec 9>"$STATE_DIR/watch.lock"
if ! flock -n 9; then
  exit 0
fi

NOW=$(date +%s)
HEARTBEAT="$STATE_DIR/heartbeat"
CURSOR_FILE="$STATE_DIR/cursor.seq"
WARM_FILE="$STATE_DIR/warm.json"
COOLDOWN_FILE="$STATE_DIR/wake-cooldown.json"
ALERT_FILE="$STATE_DIR/alert-state.json"

[ "$DRY" != "1" ] && touch "$HEARTBEAT"

atomic_write() {
  local target="$1" content="$2"
  [ "$DRY" = "1" ] && return 0
  local tmp="${target}.tmp.$$"
  printf '%s' "$content" > "$tmp" && mv "$tmp" "$target"
}

read_cursor() {
  if [ -f "$CURSOR_FILE" ]; then
    local val
    val=$(tr -dc '0-9' < "$CURSOR_FILE" 2>/dev/null || true)
    if [ -n "$val" ]; then
      printf '%s' "$val"
      return 0
    fi
  fi
  printf ''
}

warm_alive() {
  [ -f "$WARM_FILE" ] || return 1
  python3 - "$WARM_FILE" "$NOW" "$WARM_STALE_SECS" <<'PY'
import json, sys
path, now, stale = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
try:
    d = json.load(open(path, 'r', encoding='utf-8'))
    hb = int(d.get('heartbeat', 0))
    until = int(d.get('until', 0))
    ok = hb > 0 and (now - hb) < stale and (until <= 0 or now <= until + stale)
    sys.exit(0 if ok else 1)
except Exception:
    sys.exit(1)
PY
}

cooldown_active() {
  [ -f "$COOLDOWN_FILE" ] || return 1
  python3 - "$COOLDOWN_FILE" "$NOW" "$WAKE_COOLDOWN_SECS" <<'PY'
import json, sys
path, now, cd = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
try:
    d = json.load(open(path, 'r', encoding='utf-8'))
    woken_at = int(d.get('woken_at', 0))
    sys.exit(0 if (woken_at > 0 and (now - woken_at) < cd) else 1)
except Exception:
    sys.exit(1)
PY
}

# 1. If a warm worker is actively holding a warm-wait session, yield silently.
#    Do NOT advance cursor.seq so if the warm worker crashes, we self-heal once
#    warm.json expires past WARM_STALE_SECS.
if warm_alive; then
  silent "warm worker on duty"
  exit 0
fi

# 2. If a cold wake was just fired within WAKE_COOLDOWN_SECS, yield silently
#    so burst messages during worker cold-start never spawn duplicate workers.
if cooldown_active; then
  silent "cold-wake cooldown active"
  exit 0
fi

CURSOR=$(read_cursor)
if [ -z "$CURSOR" ]; then
  # Baseline initialization (no `since` parameter => zero false wake on first boot)
  RESP=$(curl -fsS --max-time 15 "$DOORBELL_URL" 2>/dev/null || true)
  BASE_SEQ=$(python3 - "$RESP" <<'PY'
import json, sys
try:
    d = json.loads(sys.argv[1])
    seq = int(d['seq'])
    if seq >= 0:
        print(seq)
except Exception:
    pass
PY
)
  if [ -n "$BASE_SEQ" ]; then
    atomic_write "$CURSOR_FILE" "$BASE_SEQ"
    silent "initialized baseline cursor seq=$BASE_SEQ"
  else
    silent "baseline init failed"
  fi
  exit 0
fi

MAX_TIME=$((WAIT_SECS + 15))
RESP=$(curl -fsS --max-time "$MAX_TIME" "${DOORBELL_URL}?since=${CURSOR}&wait=${WAIT_SECS}&mode=hook" 2>/dev/null || true)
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

NOW_AFTER=$(date +%s)

# 3. Handle poll failures with debounce (avoid waking on transient network blips)
if [ -z "$PARSED" ]; then
  ACTION=$(python3 - "$ALERT_FILE" "$NOW_AFTER" "$FAIL_ALERT_SECS" "$FAIL_REPEAT_SECS" "$DRY" <<'PY'
import json, os, sys
path, now, threshold, repeat, dry = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5] == '1'
st = {'fail_since': now, 'last_alert_at': 0, 'alerted': False, 'count': 0}
if os.path.exists(path):
    try:
        loaded = json.load(open(path, 'r', encoding='utf-8'))
        if isinstance(loaded, dict) and int(loaded.get('fail_since', 0)) > 0:
            st = loaded
    except Exception:
        pass
st['count'] = int(st.get('count', 0)) + 1
failing_secs = max(0, now - int(st['fail_since']))
should_alert = failing_secs >= threshold and (not st.get('alerted') or (now - int(st.get('last_alert_at', 0))) >= repeat)
if should_alert:
    st['alerted'] = True
    st['last_alert_at'] = now
if not dry:
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(st, f)
    os.replace(tmp, path)
if should_alert:
    print(f"ALERT {failing_secs} {st['count']}")
else:
    print("SILENT")
PY
)
  if [[ "$ACTION" == ALERT* ]]; then
    read -r _ FAIL_SECS FAIL_CNT <<< "$ACTION"
    if [ "$DRY" != "1" ]; then
      wake "codex_web_poll_failing" "{\"failing_secs\":${FAIL_SECS},\"failures\":${FAIL_CNT}}"
    else
      silent "dry-run: would wake poll_failing"
    fi
  else
    silent "transient poll error"
  fi
  exit 0
fi

# 4. Healthy poll: check if recovering from a previously alerted outage
RECOVERED_SECS=""
if [ -f "$ALERT_FILE" ]; then
  RECOVERED_SECS=$(python3 - "$ALERT_FILE" "$NOW_AFTER" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1], 'r', encoding='utf-8'))
    if d.get('alerted'):
        print(max(0, int(sys.argv[2]) - int(d.get('fail_since', int(sys.argv[2])))))
except Exception:
    pass
PY
)
  [ "$DRY" != "1" ] && rm -f "$ALERT_FILE"
fi

read -r RESP_SEQ CHANGED <<< "$PARSED"

# Re-check warm.json after the 50s long-poll returns: a warm worker may have started
# while we were waiting. If so, leave the new seq for the warm worker!
if [ "$CHANGED" = "1" ] || [ "$RESP_SEQ" -gt "$CURSOR" ]; then
  NOW_CHECK=$(date +%s)
  NOW="$NOW_CHECK"
  if [ -z "$RECOVERED_SECS" ] && warm_alive; then
    silent "warm worker became active during poll"
    exit 0
  fi
  if [ "$DRY" = "1" ]; then
    silent "dry-run: would wake seq=$RESP_SEQ"
    exit 0
  fi
  atomic_write "$CURSOR_FILE" "$RESP_SEQ"
  atomic_write "$COOLDOWN_FILE" "{\"woken_at\":${NOW_CHECK},\"woken_seq\":${RESP_SEQ}}"
  if [ -n "$RECOVERED_SECS" ]; then
    wake "codex_web_messages" "{\"seq\":${RESP_SEQ},\"recovered_after_secs\":${RECOVERED_SECS}}"
  else
    wake "codex_web_messages" "{\"seq\":${RESP_SEQ}}"
  fi
  exit 0
fi

if [ -n "$RECOVERED_SECS" ]; then
  if [ "$DRY" != "1" ]; then
    wake "codex_web_recovered" "{\"seq\":${RESP_SEQ},\"outage_secs\":${RECOVERED_SECS}}"
  else
    silent "dry-run: would wake recovered"
  fi
  exit 0
fi

silent "no new messages (seq=$RESP_SEQ)"
exit 0
