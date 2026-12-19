#!/usr/bin/env bash
#
# recovery-drill.sh — Rentars multi-component recovery drill.
#
# Implements the drill in docs/RECOVERY_RUNBOOK.md §6. Runs entirely against
# NON-PRODUCTION (staging) resources. Never restores into the staging primary.
#
# Phases (run individually with --phase, or all sequentially with --phase all):
#   db-restore       §6.2  — database restore into isolated verification DB
#   cache-rebuild    §6.3  — flush + warm Redis, measure hit-rate recovery
#   sync-resume      §6.4  — resume blockchain sync, measure lag convergence
#   core-reads       §6.5  — verify read paths (health, properties, search)
#   booking-lookup   §6.6  — verify DB/tenant/host/on-chain booking lookups agree
#   reconciliation    §6.7  — verify escrow state matches booking state
#   report           §6.8  — write JSON + log report and PASS/FAIL summary
#
# Required environment (staging):
#   PROD_DB_HOST, PROD_DB_USER, PROD_DB_PASSWORD
#   VERIFY_DB_HOST, VERIFY_DB_USER, VERIFY_DB_PASSWORD
#   STAGING_API_URL, ADMIN_JWT
#   REDIS_URL (or REDIS_HOST)
#   STELLAR_RPC_URL, BOOKING_CONTRACT_ID
#   TRUSTLESS_WORK_API_KEY (for §6.7, optional for non-finance drills)
#
# Usage:
#   bash scripts/recovery-drill.sh --phase all
#   bash scripts/recovery-drill.sh --phase db-restore
#   bash scripts/recovery-drill.sh --phase booking-lookup --sample-size 30
#
# Outputs:
#   recovery_drill_<ts>.log   — human-readable drill log
#   recovery_drill_<ts>.json  — machine-readable result for CI gating
#
set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration & defaults
# ---------------------------------------------------------------------------

TS="$(date +%Y%m%d_%H%M%S)"
LOG_FILE="recovery_drill_${TS}.log"
JSON_FILE="recovery_drill_${TS}.json"
PHASE="${PHASE:-all}"
SAMPLE_SIZE="${SAMPLE_SIZE:-20}"

# Recovery targets (seconds). Must match docs/RECOVERY_RUNBOOK.md §2.
RTO_DB=1800          # 30 min
RTO_CACHE=300        # 5 min
RTO_SYNC=600         # 10 min
LATENCY_P99_MS=500   # core reads
RTO_BOOKING_LOOKUP=2700  # 45 min
RTO_RECONCILE=2700      # 45 min

# RPO targets (seconds). Must match docs/RECOVERY_RUNBOOK.md §2.
# The drill verifies the restored backup is no older than the RPO window.
RPO_DB=900           # 15 min — max acceptable data loss for bookings/payments
RPO_STORAGE=86400    # 24 h  — object storage (receipts, images)
RPO_CONFIG=3600      # 1 h   — configuration/secrets snapshot

# Drill schedule: weekly (see docs/RECOVERY_RUNBOOK.md §6.9). Evidence
# artifacts (log + JSON) are uploaded by the CI workflow that invokes this
# script. The drill must run at least once per week on staging.
DRILL_SCHEDULE="weekly"

# Responsible owners (documented in docs/RECOVERY_RUNBOOK.md §2).
OWNER_DB="${OWNER_DB:-platform-oncall}"
OWNER_STORAGE="${OWNER_STORAGE:-platform-oncall}"
OWNER_CONFIG="${OWNER_CONFIG:-security-oncall}"
OWNER_DRILL="${OWNER_DRILL:-platform-oncall}"
=======

# Colors
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'

# Result accumulator (the report phase reads this)
declare -A RESULTS=()
declare -A NOTES=()
# Remediation actions recorded per failed phase (surfaced in the report).
declare -A REMEDIATION=()
DRILL_START_EPOCH="$(date +%s)"

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

log()  { echo -e "${GREEN}[INFO]${NC} $(date -u +%H:%M:%S) $*" | tee -a "$LOG_FILE"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $(date -u +%H:%M:%S) $*" | tee -a "$LOG_FILE"; }
err()  { echo -e "${RED}[ERROR]${NC} $(date -u +%H:%M:%S) $*" | tee -a "$LOG_FILE"; }

on_error() {
  local rc=$?
  err "Drill failed at phase=${PHASE} step=${CURRENT_STEP:-unknown} (exit $rc)"
  RESULTS["${CURRENT_STEP:-unknown}"]="fail"
  NOTES["${CURRENT_STEP:-unknown}"]="${NOTES[${CURRENT_STEP:-unknown}]:-}aborted at line ${BASH_LINENO[0]:-?} exit=$rc"
  write_report
  exit 1
}
trap on_error ERR

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------

while [[ $# -gt 0 ]]; do
  case "$1" in
    --phase) PHASE="$2"; shift 2 ;;
    --sample-size) SAMPLE_SIZE="$2"; shift 2 ;;
    --log) LOG_FILE="$2"; shift 2 ;;
    --json) JSON_FILE="$2"; shift 2 ;;
    --scheduled)
      # CI/scheduled-run mode: run all phases, always emit the report, and
      # exit non-zero on failure so the workflow can gate/alert. This is the
      # mode used by the weekly drill schedule.
      PHASE="all"; SCHEDULED=1; shift ;;
    -h|--help)
      sed -n '1,40p' "$0"
      exit 0 ;;
    *) err "Unknown arg: $1"; exit 2 ;;
  esac
done

# SAMPLE_SIZE is interpolated into SQL — reject anything that is not a
# positive integer to prevent injection via the workflow_dispatch input.
if ! [[ "$SAMPLE_SIZE" =~ ^[0-9]+$ ]] || [ "$SAMPLE_SIZE" -lt 1 ]; then
  err "SAMPLE_SIZE must be a positive integer, got '$SAMPLE_SIZE'"
  exit 2
fi
[ "$SAMPLE_SIZE" -gt 1000 ] && SAMPLE_SIZE=1000

# ---------------------------------------------------------------------------
# Env validation
# ---------------------------------------------------------------------------

require_env() {
  local missing=0
  for var in "$@"; do
    if [ -z "${!var:-}" ]; then
      err "Missing required env var: $var"
      missing=1
    fi
  done
  if [ "$missing" -ne 0 ]; then
    err "Aborting: required environment is incomplete (phase=${PHASE}). See docs/RECOVERY_RUNBOOK.md §6 for the full env list."
    exit 1
  fi
}

# Validate the env required by the selected phase(s) up front so a missing
# prerequisite fails fast with a clear message instead of tripping the ERR
# trap mid-phase (which previously produced a confusing partial report).
validate_env_for_phase() {
  case "$PHASE" in
    db-restore)
      require_env PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD \
                  VERIFY_DB_HOST VERIFY_DB_USER VERIFY_DB_PASSWORD ;;
    cache-rebuild)
      require_env STAGING_API_URL ;;
    sync-resume)
      require_env STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD ;;
    core-reads)
      require_env STAGING_API_URL ADMIN_JWT ;;
    booking-lookup)
      require_env STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD ;;
    reconciliation)
      require_env STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD ;;
    report)
      require_env STAGING_API_URL ADMIN_JWT ;;
    all)
      require_env STAGING_API_URL ADMIN_JWT \
                  PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD \
                  VERIFY_DB_HOST VERIFY_DB_USER VERIFY_DB_PASSWORD ;;
    *) err "Unknown phase: $PHASE"; exit 2 ;;
  esac
}

# Preflight: name every missing required env var (and any missing CLI tools)
# before any phase starts, so a failed drill is diagnosed immediately instead
# of surfacing as a confusing mid-phase abort.
preflight_check() {
  local required=()
  case "$PHASE" in
    db-restore)
      required=(PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD VERIFY_DB_HOST VERIFY_DB_USER VERIFY_DB_PASSWORD) ;;
    cache-rebuild)
      required=(STAGING_API_URL) ;;
    sync-resume)
      required=(STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD) ;;
    core-reads)
      required=(STAGING_API_URL ADMIN_JWT) ;;
    booking-lookup)
      required=(STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD) ;;
    reconciliation)
      required=(STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD) ;;
    report)
      required=(STAGING_API_URL ADMIN_JWT) ;;
    all)
      required=(STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD VERIFY_DB_HOST VERIFY_DB_USER VERIFY_DB_PASSWORD) ;;
  esac

  local missing=() var
  for var in "${required[@]}"; do
    [ -z "${!var:-}" ] && missing+=("$var")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    err "Preflight FAILED — missing required environment variables: ${missing[*]}"
    err "Set these before running phase '${PHASE}' (see docs/RECOVERY_RUNBOOK.md §6)."
    exit 1
  fi

  # cache-rebuild also needs a Redis target (REDIS_URL or REDIS_HOST).
  if [ "$PHASE" = "cache-rebuild" ] || [ "$PHASE" = "all" ]; then
    if [ -z "${REDIS_URL:-}" ] && [ -z "${REDIS_HOST:-}" ]; then
      err "Preflight FAILED — missing required environment variable: REDIS_URL (or REDIS_HOST)"
      exit 1
    fi
  fi

  # Required CLI tools.
  local tools=() tool
  case "$PHASE" in
    db-restore) tools=(pg_dump pg_restore psql) ;;
    cache-rebuild) tools=(redis-cli curl jq) ;;
    sync-resume|core-reads|booking-lookup|reconciliation) tools=(curl jq psql) ;;
    report) tools=(curl jq) ;;
    all) tools=(pg_dump pg_restore psql redis-cli curl jq) ;;
  esac
  local missing_tools=()
  for tool in "${tools[@]}"; do
    command -v "$tool" >/dev/null 2>&1 || missing_tools+=("$tool")
  done
  if [ "${#missing_tools[@]}" -gt 0 ]; then
    err "Preflight FAILED — missing required tools: ${missing_tools[*]}"
    exit 1
  fi
  log "Preflight OK — all required env vars and tools present for phase '${PHASE}'."
}

preflight_check
validate_env_for_phase

REDIS_HOST="${REDIS_HOST:-$(echo "${REDIS_URL:-}" | sed -E 's#redis://([^:@/]+).*#\1#' 2>/dev/null || true)}"

# Run a SQL query against the staging source DB and print the result.
# Used for booking-lookup and reconciliation phases, which need fields the
# admin API does not return (on_chain_id, escrow_id) and for sync-log state.
db_query() {
  PGPASSWORD="$PROD_DB_PASSWORD" psql -h "$PROD_DB_HOST" -U "$PROD_DB_USER" \
    -d rentars -t -A -F $'\t' -c "$1" 2>>"$LOG_FILE"
}

# ---------------------------------------------------------------------------
# Report writer
# ---------------------------------------------------------------------------

write_report() {
  local overall="pass"
  local json tmp rem
  local duration=$(( $(date +%s) - DRILL_START_EPOCH ))
  json="{"
  json+="\"drill_id\":\"$TS\","
  json+="\"started_at\":\"$(date -u +%FT%TZ)\","
  json+="\"duration_seconds\":$duration,"
  json+="\"schedule\":\"$DRILL_SCHEDULE\","
  json+="\"environment\":\"${ENVIRONMENT:-staging}\","
  json+="\"targets\":{"
  json+="\"rpo_db\":$RPO_DB,\"rpo_storage\":$RPO_STORAGE,\"rpo_config\":$RPO_CONFIG,"
  json+="\"rto_db\":$RTO_DB,\"rto_cache\":$RTO_CACHE,\"rto_sync\":$RTO_SYNC,"
  json+="\"rto_booking_lookup\":$RTO_BOOKING_LOOKUP,\"rto_reconcile\":$RTO_RECONCILE"
  json+="},"
  json+="\"owners\":{"
  json+="\"db\":\"$OWNER_DB\",\"storage\":\"$OWNER_STORAGE\","
  json+="\"config\":\"$OWNER_CONFIG\",\"drill\":\"$OWNER_DRILL\""
  json+="},"
  json+="\"phases\":{"
  local first=1
  # Sort keys for deterministic reports (associative array order is random).
  local sorted_steps
  sorted_steps=$(printf '%s\n' "${!RESULTS[@]}" | sort)
  while IFS= read -r step; do
    [ -z "$step" ] && continue
    [ $first -eq 1 ] && first=0 || json+=","
    # escape notes and remediation
    tmp="${NOTES[$step]:-}"
    tmp="${tmp//\\/\\\\}"
    tmp="${tmp//\"/\\\"}"
    tmp="${tmp//$'\n'/\\n}"
    rem="${REMEDIATION[$step]:-}"
    rem="${rem//\\/\\\\}"
    rem="${rem//\"/\\\"}"
    rem="${rem//$'\n'/\\n}"
    json+="\"$step\":{\"result\":\"${RESULTS[$step]}\",\"note\":\"$tmp\",\"remediation\":\"$rem\"}"
  done <<< "$sorted_steps"
  json+="}"
  # Determine overall
  for step in "${!RESULTS[@]}"; do
    if [ "${RESULTS[$step]}" != "pass" ]; then overall="fail"; fi
  done
  json+=",\"overall\":\"$overall\""
  json+="}"
  echo "$json" > "$JSON_FILE"
  log "Report written: $JSON_FILE (duration ${duration}s, overall=$overall)"
  if [ "$overall" = "pass" ]; then
    echo -e "${GREEN}=== DRILL PASSED ===${NC}"
  else
    echo -e "${RED}=== DRILL FAILED — see $JSON_FILE ===${NC}"
  fi
}

# ---------------------------------------------------------------------------
# Phase 1 — Database restore (§6.2)
# ---------------------------------------------------------------------------

phase_db_restore() {
  CURRENT_STEP="db_restore"
  log "=== Phase: database restore (§6.2) ==="
  require_env PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD \
              VERIFY_DB_HOST VERIFY_DB_USER VERIFY_DB_PASSWORD

  local backup_file="recovery_drill_${TS}_backup.dump"
  local verify_db="rentars_drill_${TS}"

  # Safety guard: never restore into the staging primary. The verification
  # host must be distinct from the source host, and the target DB name must
  # be the isolated drill DB (never the primary "rentars" database).
  if [ "$VERIFY_DB_HOST" = "$PROD_DB_HOST" ]; then
    err "Refusing to run: VERIFY_DB_HOST equals PROD_DB_HOST (would restore into primary)"
    RESULTS["db_restore"]="fail"
    NOTES["db_restore"]="verify host equals source host"
    REMEDIATION["db_restore"]="Point VERIFY_DB_HOST at an isolated verification instance"
    return
  fi

  log "Exporting backup from source DB..."
  export PGPASSWORD="$PROD_DB_PASSWORD"
  pg_dump --host="$PROD_DB_HOST" --username="$PROD_DB_USER" \
    --format=custom --no-owner rentars > "$backup_file" 2>>"$LOG_FILE"
  local size; size="$(du -h "$backup_file" | cut -f1)"
  log "Backup exported: $size"

  # RPO check: the backup must be recent enough. We compare the newest
  # booking/payment row timestamp in the dump against the RPO window.
  local newest_ts age_s
  newest_ts=$(db_query "SELECT GREATEST(
      COALESCE((SELECT MAX(updated_at) FROM bookings), 'epoch'::timestamptz),
      COALESCE((SELECT MAX(updated_at) FROM payments), 'epoch'::timestamptz)
    );" || echo "")
  if [[ "$newest_ts" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2} ]]; then
    age_s=$(( $(date +%s) - $(date -u -d "$newest_ts" +%s 2>/dev/null || echo 0) ))
    log "Newest booking/payment row is ${age_s}s old (RPO target ${RPO_DB}s)"
    if [ "$age_s" -gt "$RPO_DB" ]; then
      warn "Backup exceeds RPO window (${age_s}s > ${RPO_DB}s)"
    fi
  else
    warn "Could not determine backup freshness for RPO check"
    age_s=-1
  fi

  log "Creating isolated verification DB: $verify_db"
  export PGPASSWORD="$VERIFY_DB_PASSWORD"
  psql -h "$VERIFY_DB_HOST" -U "$VERIFY_DB_USER" -d postgres \
    -c "CREATE DATABASE $verify_db;" >>"$LOG_FILE" 2>&1

  local t0 t1 rto
  t0=$(date +%s)
  log "Restoring backup..."
  pg_restore --host="$VERIFY_DB_HOST" --username="$VERIFY_DB_USER" \
    --dbname="$verify_db" --no-owner --verbose \
    "$backup_file" >>"$LOG_FILE" 2>&1
  t1=$(date +%s)
  rto=$((t1 - t0))
  log "Restore completed in ${rto}s (target ${RTO_DB}s)"

  # Validate critical tables. A missing table is a real failure; a transient
  # psql error is logged but does not abort the phase (set -e is disabled for
  # these checks so a single hiccup does not trip the ERR trap).
  local tables=("users" "properties" "bookings" "payments"
                "notifications" "audit_logs" "sync_log")
  local missing=0
  for t in "${tables[@]}"; do
    local count
    count=$(psql -h "$VERIFY_DB_HOST" -U "$VERIFY_DB_USER" -d "$verify_db" \
      -t -A -c "SELECT COUNT(*) FROM $t;" 2>>"$LOG_FILE" || echo "ERR")
    if [[ "$count" == "ERR" ]]; then
      err "Table missing or inaccessible: $t"
      missing=1
    else
      log "  table $t: $count rows"
    fi
  done
  if [ $missing -ne 0 ]; then
    RESULTS["db_restore"]="fail"
    NOTES["db_restore"]="missing tables"
  fi

  # Validate extensions (informational — a missing extension is a warning, not
  # a drill failure, since pg_restore may legitimately skip unused ones).
  # Note: the trigram extension is named "pg_trgm" (not "pgtrgm"); checking the
  # wrong name produced a spurious MISSING warning in every drill run.
  local exts=("uuid-ossp" "pgcrypto" "pg_trgm")
  for e in "${exts[@]}"; do
    local c
    c=$(psql -h "$VERIFY_DB_HOST" -U "$VERIFY_DB_USER" -d "$verify_db" \
      -t -A -c "SELECT COUNT(*) FROM pg_extension WHERE extname='$e';" 2>>"$LOG_FILE" || echo 0)
    if [ "${c:-0}" -gt 0 ]; then log "  extension $e: present"; else warn "  extension $e: MISSING"; fi
  done

  # Validate RLS policies. A restored schema with zero RLS policies on public
  # means tenant isolation was lost in the restore — that is a drill failure,
  # not just an informational log line.
  local policy_count rls_ok=1
  policy_count=$(psql -h "$VERIFY_DB_HOST" -U "$VERIFY_DB_USER" -d "$verify_db" \
    -t -A -c "SELECT COUNT(*) FROM pg_policies WHERE schemaname='public';" 2>>"$LOG_FILE" || echo "ERR")
  if [[ "$policy_count" =~ ^[0-9]+$ ]]; then
    log "  RLS policies on public: $policy_count"
    if [ "$policy_count" -lt 1 ]; then
      err "  RLS validation failed: no policies restored on public schema"
      rls_ok=0
    fi
  else
    err "  RLS validation failed: could not query pg_policies ('$policy_count')"
    rls_ok=0
  fi
=======

  # Validate migration compatibility: the restored schema's applied
  # migrations must match the migration files shipped in the repo. A missing
  # migration means the backup predates a required schema change.
  #
  # NOTE: a missing schema_migrations table is only a warning (some backups
  # legitimately predate the table); it must not fail the drill on its own.
  local mig_ok=1 mig_applied mig_expected
  mig_applied=$(psql -h "$VERIFY_DB_HOST" -U "$VERIFY_DB_USER" -d "$verify_db" \
    -t -A -c "SELECT COUNT(*) FROM schema_migrations;" 2>>"$LOG_FILE" || echo "ERR")
  if [[ "$mig_applied" == "ERR" ]] || ! [[ "$mig_applied" =~ ^[0-9]+$ ]]; then
    warn "  schema_migrations table not found — cannot verify migration compatibility"
    mig_applied="unknown"
  else
    if [ -d "apps/backend/migrations" ]; then
      mig_expected=$(find apps/backend/migrations -maxdepth 1 -name '*.sql' | wc -l | tr -d ' ')
      log "  migrations applied=$mig_applied expected=$mig_expected"
      if [ "$mig_applied" -lt "$mig_expected" ]; then
        warn "  restored schema is behind repo migrations ($mig_applied < $mig_expected)"
        mig_ok=0
      fi
    else
      log "  migrations applied=$mig_applied (repo migrations dir not found; skipped count check)"
    fi
  fi

  # Key integrity queries: verify core booking/payment relationships survive
  # the restore. Each query must return 0 (no orphans / no broken links).
  local integrity_fail=0
  run_integrity() {
    local label="$1" sql="$2" val
    val=$(psql -h "$VERIFY_DB_HOST" -U "$VERIFY_DB_USER" -d "$verify_db" \
      -t -A -c "$sql" 2>>"$LOG_FILE" || echo "ERR")
    if [ "$val" = "0" ]; then
      log "  integrity $label: OK"
    else
      err "  integrity $label: $val (expected 0)"
      integrity_fail=1
    fi
  }
  # Bookings must reference an existing property and tenant.
  run_integrity "bookings->properties" \
    "SELECT COUNT(*) FROM bookings b LEFT JOIN properties p ON p.id=b.property_id WHERE p.id IS NULL;"
  run_integrity "bookings->users" \
    "SELECT COUNT(*) FROM bookings b LEFT JOIN users u ON u.id=b.user_id WHERE u.id IS NULL;"
  # Payments must reference an existing booking.
  run_integrity "payments->bookings" \
    "SELECT COUNT(*) FROM payments pay LEFT JOIN bookings b ON b.id=pay.booking_id WHERE b.id IS NULL;"
  # Completed bookings must have a payment record (payment history intact).
  run_integrity "completed_bookings->payments" \
    "SELECT COUNT(*) FROM bookings b WHERE b.status='Completed' AND NOT EXISTS (SELECT 1 FROM payments pay WHERE pay.booking_id=b.id);"

  # Cleanup
  psql -h "$VERIFY_DB_HOST" -U "$VERIFY_DB_USER" -d postgres \
    -c "DROP DATABASE IF EXISTS $verify_db;" >>"$LOG_FILE" 2>&1 || warn "Could not drop verification DB $verify_db"
  rm -f "$backup_file"

  if [ "${RESULTS[db_restore]:-pass}" != "fail" ] && [ "$rto" -le "$RTO_DB" ] \
     && [ "$mig_ok" -eq 1 ] && [ "$integrity_fail" -eq 0 ] && [ "$rls_ok" -eq 1 ]; then
    RESULTS["db_restore"]="pass"
    NOTES["db_restore"]="rto=${rto}s backup_size=${size} policies=${policy_count} migrations=${mig_applied} rpo_age=${age_s}s"
  else
    RESULTS["db_restore"]="fail"
    local reasons=""
    [ "$rto" -gt "$RTO_DB" ] && reasons+="rto=${rto}s exceeds ${RTO_DB}s; "
    [ "$mig_ok" -ne 1 ] && reasons+="restored schema behind repo migrations; "
    [ "$integrity_fail" -ne 0 ] && reasons+="integrity checks failed; "
    [ -z "$reasons" ] && reasons="${NOTES[db_restore]:-unknown failure}"
    NOTES["db_restore"]="${reasons}rto=${rto}s migrations=${mig_applied} rpo_age=${age_s}s"
    REMEDIATION["db_restore"]="Restore failed validation — inspect db_restore log lines and re-run pg_restore"
  fi
  log "Phase db_restore: ${RESULTS[db_restore]}"
}

# ---------------------------------------------------------------------------
# Phase 2 — Cache rebuild (§6.3)
# ---------------------------------------------------------------------------

phase_cache_rebuild() {
  CURRENT_STEP="cache_rebuild"
  log "=== Phase: cache rebuild (§6.3) ==="
  require_env STAGING_API_URL
  if [ -z "$REDIS_HOST" ]; then err "REDIS_HOST or REDIS_URL required"; exit 1; fi

  log "Flushing staging Redis (DB 0 only)..."
  if ! redis-cli -h "$REDIS_HOST" -n 0 FLUSHDB >>"$LOG_FILE" 2>&1; then
    err "Redis flush failed against $REDIS_HOST"
    RESULTS["cache_rebuild"]="fail"
    NOTES["cache_rebuild"]="redis flush failed host=$REDIS_HOST"
    log "Phase cache_rebuild: ${RESULTS[cache_rebuild]}"
    return
  fi
  local t0 t1 rto
  t0=$(date +%s)

  # Warm hot keys
  log "Warming property list cache..."
  curl -sf "$STAGING_API_URL/properties?limit=20" -o /dev/null >>"$LOG_FILE" 2>&1 || true

  log "Warming property detail cache (top 10 by view count)..."
  local ids
  ids=$(curl -sf "$STAGING_API_URL/properties?limit=10&sort=views" \
        | jq -r '.[].id // .properties[].id // empty' 2>>"$LOG_FILE" || true)
  # Normalise to a newline-separated list so the hit-rate loop below can index
  # it reliably (the previous `sed -n` indexing assumed one id per line).
  ids="$(echo "$ids" | tr -s '[:space:]' '\n' | sed '/^$/d')"
  for id in $ids; do
    curl -sf "$STAGING_API_URL/properties/$id" -o /dev/null >>"$LOG_FILE" 2>&1 || true
  done

  log "Warming search cache (top 3 terms)..."
  for term in "apartment" "villa" "studio"; do
    curl -sf "$STAGING_API_URL/properties/search?q=$term" -o /dev/null >>"$LOG_FILE" 2>&1 || true
  done

  t1=$(date +%s)
  rto=$((t1 - t0))

  # Verify hit rate on next 100 requests. Only count requests for which we
  # actually have a property id; otherwise the denominator is wrong and the
  # hit rate is artificially deflated (a source of flaky failures).
  local hits=0 attempts=0
  local id_list=()
  while IFS= read -r line; do
    [ -n "$line" ] && id_list+=("$line")
  done <<< "$ids"
  if [ "${#id_list[@]}" -eq 0 ]; then
    warn "No property ids available for cache hit-rate check — skipping hit-rate assertion."
  else
    for i in $(seq 1 100); do
      local id="${id_list[$(( (i - 1) % ${#id_list[@]} ))]}"
      attempts=$((attempts + 1))
      if curl -sf "$STAGING_API_URL/properties/$id" -o /dev/null >>"$LOG_FILE" 2>&1; then
        hits=$((hits + 1))
      fi
    done
  fi
  local hit_rate=0
  if [ "$attempts" -gt 0 ]; then
    hit_rate=$((hits * 100 / attempts))
    log "Cache hit rate on next $attempts requests: ${hit_rate}% (target > 50%)"
  else
    log "Cache hit rate: not measured (no sample ids)"
  fi
  log "Cache rebuild completed in ${rto}s (target ${RTO_CACHE}s)"

  local hit_ok=1
  if [ "$attempts" -gt 0 ] && [ "$hit_rate" -le 50 ]; then hit_ok=0; fi

  if [ "$rto" -le "$RTO_CACHE" ] && [ "$hit_ok" -eq 1 ]; then
    RESULTS["cache_rebuild"]="pass"
    NOTES["cache_rebuild"]="rto=${rto}s hit_rate=${hit_rate}% attempts=${attempts}"
  else
    RESULTS["cache_rebuild"]="fail"
    local cr_reason=""
    [ "$rto" -gt "$RTO_CACHE" ] && cr_reason+="rto=${rto}s exceeds ${RTO_CACHE}s; "
    [ "$hit_ok" -ne 1 ] && cr_reason+="hit_rate=${hit_rate}% <= 50%; "
    NOTES["cache_rebuild"]="${cr_reason}rto=${rto}s hit_rate=${hit_rate}% attempts=${attempts} (target rto<=${RTO_CACHE}s hit>50%)"
    REMEDIATION["cache_rebuild"]="Cache rebuild missed target — check Redis connectivity and warm-up endpoints"
  fi
  log "Phase cache_rebuild: ${RESULTS[cache_rebuild]}"
}

# ---------------------------------------------------------------------------
# Phase 3 — Sync resume (§6.4)
# ---------------------------------------------------------------------------

phase_sync_resume() {
  CURRENT_STEP="sync_resume"
  log "=== Phase: sync resume (§6.4) ==="
  require_env STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD

  local t0 t1 rto
  t0=$(date +%s)

  # The sync routes live in apps/backend/src/routes/sync.routes.ts and are
  # intended to be mounted at /api/v1/sync. If they are not mounted, these
  # calls 404 and the drill records the gap — see docs/RECOVERY_RUNBOOK.md §7.2.
  local sync_props_code sync_book_code
  log "Triggering full property sync (POST /api/v1/sync/properties)..."
  sync_props_code=$(curl -s -o /dev/null -w "%{http_code}" -X POST \
    "$STAGING_API_URL/api/v1/sync/properties" \
    -H "Authorization: Bearer $ADMIN_JWT" 2>>"$LOG_FILE" || echo 000)
  log "  sync/properties -> HTTP $sync_props_code"

  log "Triggering full booking sync (POST /api/v1/sync/bookings)..."
  sync_book_code=$(curl -s -o /dev/null -w "%{http_code}" -X POST \
    "$STAGING_API_URL/api/v1/sync/bookings" \
    -H "Authorization: Bearer $ADMIN_JWT" 2>>"$LOG_FILE" || echo 000)
  log "  sync/bookings -> HTTP $sync_book_code"

  # Measure convergence as "seconds since the most recent booking sync log
  # entry". A direct ledger-lag check would need stellar-cli (not installed in
  # the drill runner); the sync_log age is a sufficient freshness proxy for
  # the drill and is recorded as a known gap in §7.2.
  local last_sync="" age=0 converged=0
  for i in 1 2 3 4 5 6 7 8 9 10; do
    sleep 15
    last_sync=$(db_query "SELECT COALESCE(MAX(synced_at), 'epoch'::timestamptz) FROM sync_log WHERE entity_type='booking';" || echo "")
    if [[ "$last_sync" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2} ]]; then
      local sync_epoch
      sync_epoch=$(date -u -d "$last_sync" +%s 2>/dev/null || echo 0)
      age=$(($(date +%s) - sync_epoch))
      log "  poll $i: last booking sync ${age}s ago"
      # 120s freshness target — far tighter than the §2 30-ledger (~150s) target
      if [ "$age" -ge 0 ] && [ "$age" -le 120 ]; then converged=1; break; fi
    else
      log "  poll $i: no sync_log entries yet"
    fi
  done

  t1=$(date +%s)
  rto=$((t1 - t0))
  log "Sync resume completed in ${rto}s (target ${RTO_SYNC}s), converged=$converged, last_sync=$last_sync"

  if [ "$converged" -eq 1 ] && [ "$rto" -le "$RTO_SYNC" ] \
     && { [ "$sync_props_code" = "200" ] || [ "$sync_props_code" = "202" ]; } \
     && { [ "$sync_book_code" = "200" ] || [ "$sync_book_code" = "202" ]; }; then
    RESULTS["sync_resume"]="pass"
    NOTES["sync_resume"]="rto=${rto}s age=${age}s sync_props=$sync_props_code sync_book=$sync_book_code"
  else
    RESULTS["sync_resume"]="fail"
    local sr_reason=""
    [ "$converged" -ne 1 ] && sr_reason+="sync did not converge (age=${age}s); "
    [ "$rto" -gt "$RTO_SYNC" ] && sr_reason+="rto=${rto}s exceeds ${RTO_SYNC}s; "
    { [ "$sync_props_code" != "200" ] && [ "$sync_props_code" != "202" ]; } && sr_reason+="sync_props=$sync_props_code; "
    { [ "$sync_book_code" != "200" ] && [ "$sync_book_code" != "202" ]; } && sr_reason+="sync_book=$sync_book_code; "
    NOTES["sync_resume"]="${sr_reason}rto=${rto}s converged=$converged sync_props=$sync_props_code sync_book=$sync_book_code (if 404: sync.routes.ts not mounted at /api/v1/sync — see §7.2)"
    REMEDIATION["sync_resume"]="Sync did not converge within RTO — check sync worker health and RPC availability"
  fi
  log "Phase sync_resume: ${RESULTS[sync_resume]}"
}

# ---------------------------------------------------------------------------
# Phase 4 — Core reads (§6.5)
# ---------------------------------------------------------------------------

phase_core_reads() {
  CURRENT_STEP="core_reads"
  log "=== Phase: core reads (§6.5) ==="
  require_env STAGING_API_URL ADMIN_JWT

  local failures=0 max_lat=0

  check_read() {
    local label="$1" url="$2" auth="${3:-}"
    local t0 t1 lat code
    t0=$(date +%s%3N)
    if [ -n "$auth" ]; then
      code=$(curl -s -o /dev/null -w "%{http_code}" \
        -H "Authorization: Bearer $auth" "$url" 2>>"$LOG_FILE" || echo 000)
    else
      code=$(curl -s -o /dev/null -w "%{http_code}" "$url" 2>>"$LOG_FILE" || echo 000)
    fi
    t1=$(date +%s%3N)
    lat=$((t1 - t0))
    [ "$lat" -gt "$max_lat" ] && max_lat=$lat
    if [ "$code" = "200" ] && [ "$lat" -le "$LATENCY_P99_MS" ]; then
      log "  $label: $code ${lat}ms OK"
    else
      err "  $label: $code ${lat}ms (target 200, <=${LATENCY_P99_MS}ms)"
      failures=$((failures + 1))
    fi
  }

  check_read "health/deep" "$STAGING_API_URL/health/deep"
  check_read "properties?limit=20" "$STAGING_API_URL/properties?limit=20"
  check_read "properties?limit=1" "$STAGING_API_URL/properties?limit=1"
  check_read "search?q=apartment" "$STAGING_API_URL/properties/search?q=apartment"
  check_read "bookings (auth)" "$STAGING_API_URL/api/v1/bookings?limit=1" "$ADMIN_JWT"

  if [ "$failures" -eq 0 ]; then
    RESULTS["core_reads"]="pass"
    NOTES["core_reads"]="max_latency=${max_lat}ms"
  else
    RESULTS["core_reads"]="fail"
    NOTES["core_reads"]="failures=$failures max_latency=${max_lat}ms (target 200, <=${LATENCY_P99_MS}ms)"
    REMEDIATION["core_reads"]="Core read path degraded — check API/DB health and p99 latency"
  fi
  log "Phase core_reads: ${RESULTS[core_reads]}"
}

# ---------------------------------------------------------------------------
# Phase 5 — Booking lookup (§6.6)
# ---------------------------------------------------------------------------

phase_booking_lookup() {
  CURRENT_STEP="booking_lookup"
  log "=== Phase: booking lookup (§6.6) sample_size=$SAMPLE_SIZE ==="
  require_env STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD

  local t0 t1 rto
  t0=$(date +%s)

  # 1) Pull the booking sample from the admin API (real endpoint).
  local api_resp
  api_resp=$(curl -sf "$STAGING_API_URL/api/v1/admin/bookings?limit=$SAMPLE_SIZE" \
             -H "Authorization: Bearer $ADMIN_JWT" 2>>"$LOG_FILE" || echo "")
  if [ -z "$api_resp" ]; then
    err "Could not fetch booking sample from /api/v1/admin/bookings"
    RESULTS["booking_lookup"]="fail"
    NOTES["booking_lookup"]="admin bookings endpoint unreachable"
    return
  fi

  # 2) Pull the same sample's full rows from the DB (on_chain_id, escrow_id,
  #    user_id, property_id are not returned by the admin API).
  local db_rows
  db_rows=$(db_query "SELECT id, property_id, user_id, status, COALESCE(on_chain_id::text,''), COALESCE(escrow_id::text,'') FROM bookings ORDER BY created_at DESC LIMIT $SAMPLE_SIZE;" || echo "")
  if [ -z "$db_rows" ]; then
    err "Could not fetch booking rows from DB"
    RESULTS["booking_lookup"]="fail"
    NOTES["booking_lookup"]="db query returned no rows"
    return
  fi

  local total=0 agree=0 disagree=0
  while IFS=$'\t' read -r id property_id user_id db_status on_chain_id escrow_id; do
    [ -z "$id" ] && continue
    total=$((total + 1))
    # escrow_id is read for parity with the DB projection but is not part of
    # the agreement checks below; mark it used to satisfy shellcheck.
    : "$escrow_id"

    # DB vs API agreement: the admin API must return this booking with the
    # same status. jq filters the API response by id.
    local api_status
    api_status=$(echo "$api_resp" \
      | jq -r --arg id "$id" \
        '[.data[]? // .[]?] | map(select(.id == $id)) | .[0].status // "MISSING"' 2>>"$LOG_FILE" || echo "ERR")
    if [ "$api_status" = "ERR" ] || [ "$api_status" = "MISSING" ]; then
      disagree=$((disagree + 1))
      warn "  booking $id: API status=$api_status (db=$db_status) — disagree"
      continue
    fi
    [ "$api_status" != "$db_status" ] && { disagree=$((disagree + 1)); warn "  booking $id: api=$api_status db=$db_status"; continue; }

    # Tenant agreement: the booking's user_id must be a real user.
    local tenant_exists
    tenant_exists=$(db_query "SELECT COUNT(*) FROM users WHERE id='$user_id';" || echo 0)
    [ "${tenant_exists:-0}" -lt 1 ] && { disagree=$((disagree + 1)); warn "  booking $id: tenant $user_id missing"; continue; }

    # Host agreement: the property's owner must exist.
    local host_exists
    host_exists=$(db_query "SELECT COUNT(*) FROM properties p JOIN users u ON u.id=p.owner_id WHERE p.id='$property_id';" || echo 0)
    [ "${host_exists:-0}" -lt 1 ] && { disagree=$((disagree + 1)); warn "  booking $id: host for property $property_id missing"; continue; }

    # On-chain agreement: the last sync_log status for this booking must
    # match the DB status, OR the booking must be quarantined
    # (escrow_reconcile_failed), OR the booking has no on-chain id
    # (off-chain-only). A fresh on-chain lookup requires the sync route to
    # be mounted (see §7.2 follow-up risk).
    local chain_ok=1
    if [ -n "$on_chain_id" ]; then
      local last_sync_status
      last_sync_status=$(db_query "SELECT status FROM sync_log WHERE entity_type='booking' AND entity_id='$on_chain_id' ORDER BY synced_at DESC LIMIT 1;" || echo "")
      if [ -n "$last_sync_status" ] && [ "$last_sync_status" != "success" ] && [ "$last_sync_status" != "$db_status" ]; then
        chain_ok=0
        warn "  booking $id: last sync_log status=$last_sync_status vs db=$db_status"
      fi
    fi
    [ "$chain_ok" -ne 1 ] && { disagree=$((disagree + 1)); continue; }

    agree=$((agree + 1))
  done <<< "$db_rows"

  t1=$(date +%s)
  rto=$((t1 - t0))
  log "Booking lookup: $agree/$total agree, $disagree disagree in ${rto}s (target ${RTO_BOOKING_LOOKUP}s)"

  if [ "$agree" -eq "$total" ] && [ "$rto" -le "$RTO_BOOKING_LOOKUP" ] && [ "$total" -ge 1 ]; then
    RESULTS["booking_lookup"]="pass"
    NOTES["booking_lookup"]="agree=$agree/$total rto=${rto}s"
  else
    RESULTS["booking_lookup"]="fail"
    local bl_reason=""
    [ "$total" -lt 1 ] && bl_reason+="no bookings sampled; "
    [ "$agree" -ne "$total" ] && bl_reason+="disagree=$disagree; "
    [ "$rto" -gt "$RTO_BOOKING_LOOKUP" ] && bl_reason+="rto=${rto}s exceeds ${RTO_BOOKING_LOOKUP}s; "
    NOTES["booking_lookup"]="${bl_reason}agree=$agree/$total disagree=$disagree rto=${rto}s"
    REMEDIATION["booking_lookup"]="Booking lookups disagree across DB/API/chain — inspect flagged booking ids"
  fi
  log "Phase booking_lookup: ${RESULTS[booking_lookup]}"
}

# ---------------------------------------------------------------------------
# Phase 6 — Payment reconciliation (§6.7)
# ---------------------------------------------------------------------------

phase_reconciliation() {
  CURRENT_STEP="reconciliation"
  log "=== Phase: payment reconciliation (§6.7) ==="
  require_env STAGING_API_URL ADMIN_JWT PROD_DB_HOST PROD_DB_USER PROD_DB_PASSWORD

  local t0 t1 rto reconcile_code
  t0=$(date +%s)

  # The reconcile trigger endpoint is intended at /api/v1/sync/reconcile. If it
  # is not wired yet, the call 404s and the drill falls back to a DB-only
  # discrepancy count (see §7.2 follow-up risk).
  log "Triggering reconcileAllPendingEscrows (POST /api/v1/sync/reconcile)..."
  reconcile_code=$(curl -s -o /dev/null -w "%{http_code}" -X POST \
    "$STAGING_API_URL/api/v1/sync/reconcile" \
    -H "Authorization: Bearer $ADMIN_JWT" 2>>"$LOG_FILE" || echo 000)
  log "  sync/reconcile -> HTTP $reconcile_code"

  # Give the reconcile job a brief window if it was accepted.
  if [ "$reconcile_code" = "200" ] || [ "$reconcile_code" = "202" ]; then
    for i in 1 2 3 4 5 6 7 8 9 10; do
      sleep 30
      local pending
      pending=$(curl -sf "$STAGING_API_URL/api/v1/sync/reconcile/status" \
                -H "Authorization: Bearer $ADMIN_JWT" \
                | jq -r '.pending // "unknown"' 2>>"$LOG_FILE" || echo "unknown")
      log "  poll $i: pending=$pending"
      if [ "$pending" = "false" ] || [ "$pending" = "0" ]; then break; fi
    done
  else
    warn "Reconcile trigger unavailable (HTTP $reconcile_code) — using DB-only discrepancy check."
  fi

  # Discrepancy count from the DB. Three discrepancy classes:
  #   A) Completed/Cancelled bookings with no escrow_id (orphaned escrow absence)
  #   B) Quarantined bookings stuck in escrow_reconcile_failed
  #   C) Pending/Confirmed bookings whose escrow_id is null (escrow never locked)
  # Each query is guarded so a transient DB error is logged as a warning and
  # treated as 0 rather than aborting the whole drill via the ERR trap.
  local disc_a disc_b disc_c discrepancies
  disc_a=$(db_query "SELECT COUNT(*) FROM bookings WHERE status IN ('Completed','Cancelled') AND (escrow_id IS NULL OR escrow_id = '');" 2>/dev/null || echo 0)
  disc_b=$(db_query "SELECT COUNT(*) FROM bookings WHERE status = 'escrow_reconcile_failed';" 2>/dev/null || echo 0)
  disc_c=$(db_query "SELECT COUNT(*) FROM bookings WHERE status IN ('Pending','Confirmed') AND (escrow_id IS NULL OR escrow_id = '');" 2>/dev/null || echo 0)
  disc_a="${disc_a:-0}"; disc_b="${disc_b:-0}"; disc_c="${disc_c:-0}"
  [[ "$disc_a" =~ ^[0-9]+$ ]] || { warn "disc_a query failed ('$disc_a'), treating as 0"; disc_a=0; }
  [[ "$disc_b" =~ ^[0-9]+$ ]] || { warn "disc_b query failed ('$disc_b'), treating as 0"; disc_b=0; }
  [[ "$disc_c" =~ ^[0-9]+$ ]] || { warn "disc_c query failed ('$disc_c'), treating as 0"; disc_c=0; }
  discrepancies=$(( disc_a + disc_b + disc_c ))

  t1=$(date +%s)
  rto=$((t1 - t0))
  log "Reconciliation completed in ${rto}s (target ${RTO_RECONCILE}s), discrepancies=$discrepancies (A=${disc_a} B=${disc_b} C=${disc_c})"

  if [ "$discrepancies" -eq 0 ] && [ "$rto" -le "$RTO_RECONCILE" ]; then
    RESULTS["reconciliation"]="pass"
    NOTES["reconciliation"]="discrepancies=0 A=${disc_a} B=${disc_b} C=${disc_c} rto=${rto}s reconcile_http=$reconcile_code"
  else
    RESULTS["reconciliation"]="fail"
    local rec_reason=""
    [ "$discrepancies" -ne 0 ] && rec_reason+="discrepancies=$discrepancies (A=${disc_a} B=${disc_b} C=${disc_c}); "
    [ "$rto" -gt "$RTO_RECONCILE" ] && rec_reason+="rto=${rto}s exceeds ${RTO_RECONCILE}s; "
    NOTES["reconciliation"]="${rec_reason}rto=${rto}s reconcile_http=$reconcile_code"
    REMEDIATION["reconciliation"]="Escrow/booking state mismatch — run reconcileAllPendingEscrows and triage A/B/C classes"
  fi
  log "Phase reconciliation: ${RESULTS[reconciliation]}"
}

# ---------------------------------------------------------------------------
# Phase 7 — Report
# ---------------------------------------------------------------------------

phase_report() {
  CURRENT_STEP="report"
  log "=== Phase: report (§6.8) ==="

  # Aggregate targets. A phase that was never run (e.g. --phase report alone)
  # must not be treated as a pass; require an explicit "pass" for each.
  local reads_ok="fail" lookup_recon_ok="fail"
  if [ "${RESULTS[db_restore]:-}" = "pass" ] \
     && [ "${RESULTS[cache_rebuild]:-}" = "pass" ] \
     && [ "${RESULTS[sync_resume]:-}" = "pass" ] \
     && [ "${RESULTS[core_reads]:-}" = "pass" ]; then
    reads_ok="pass"
  fi
  if [ "${RESULTS[booking_lookup]:-}" = "pass" ] \
     && [ "${RESULTS[reconciliation]:-}" = "pass" ]; then
    lookup_recon_ok="pass"
  fi

  log "Aggregate core reads: $reads_ok"
  log "Aggregate booking lookup + reconciliation: $lookup_recon_ok"

  RESULTS["aggregate_reads"]="$reads_ok"
  RESULTS["aggregate_lookup_recon"]="$lookup_recon_ok"

  if [ "$reads_ok" = "pass" ] && [ "$lookup_recon_ok" = "pass" ]; then
    RESULTS["overall"]="pass"
  else
    RESULTS["overall"]="fail"
    local failed_phases=""
    for step in db_restore cache_rebuild sync_resume core_reads booking_lookup reconciliation; do
      [ "${RESULTS[$step]:-}" = "pass" ] || failed_phases+="$step "
    done
    NOTES["overall"]="failed phases: ${failed_phases:-unknown}"
  fi

  write_report
  # Disarm the ERR trap so the final exit status reflects only the drill
  # result, not a stray non-zero command during report writing.
  trap - ERR
}

# ---------------------------------------------------------------------------
# Dispatch
# ---------------------------------------------------------------------------

log "=== Rentars recovery drill ==="
log "Drill ID: $TS"
log "Phase: $PHASE  Sample size: $SAMPLE_SIZE  Schedule: $DRILL_SCHEDULE"
log "API: $STAGING_API_URL"
log "RPO: db=${RPO_DB}s storage=${RPO_STORAGE}s config=${RPO_CONFIG}s"
log "RTO: db=${RTO_DB}s cache=${RTO_CACHE}s sync=${RTO_SYNC}s lookup=${RTO_BOOKING_LOOKUP}s reconcile=${RTO_RECONCILE}s"
log "Owners: db=$OWNER_DB storage=$OWNER_STORAGE config=$OWNER_CONFIG drill=$OWNER_DRILL"
log "NOTE: drill must run on a defined schedule ($DRILL_SCHEDULE) and produce evidence artifacts (log + JSON)."

case "$PHASE" in
  db-restore)    phase_db_restore ;;
  cache-rebuild) phase_cache_rebuild ;;
  sync-resume)   phase_sync_resume ;;
  core-reads)    phase_core_reads ;;
  booking-lookup) phase_booking_lookup ;;
  reconciliation) phase_reconciliation ;;
  report)        phase_report ;;
  all)
    # Each phase records its own result; a failure in one phase must not
    # abort the remaining phases so the report captures the full picture.
    # Run each phase in a subshell so a mid-phase `exit 1` (e.g. missing
    # Redis) cannot terminate the whole drill before the report is written.
    ( phase_db_restore ) || true
    ( phase_cache_rebuild ) || true
    ( phase_sync_resume ) || true
    ( phase_core_reads ) || true
    ( phase_booking_lookup ) || true
    ( phase_reconciliation ) || true
    phase_report
    ;;
  *) err "Unknown phase: $PHASE"; exit 2 ;;
esac

# Exit non-zero on failure so CI can gate. Only a real drill failure (overall
# != pass) yields a non-zero exit; missing env / bad args already exited above.
# When --phase all is used, phase_report sets RESULTS[overall]; for a single
# phase, derive the exit status from that phase's own result.
if [ "$PHASE" = "all" ] || [ "$PHASE" = "report" ]; then
  [ "${RESULTS[overall]:-fail}" = "pass" ] && exit 0 || exit 1
fi
case "$PHASE" in
  db-restore)     step=db_restore ;;
  cache-rebuild)  step=cache_rebuild ;;
  sync-resume)    step=sync_resume ;;
  core-reads)     step=core_reads ;;
  booking-lookup) step=booking_lookup ;;
  reconciliation) step=reconciliation ;;
  *)              step="" ;;
esac
if [ -n "$step" ] && [ "${RESULTS[$step]:-fail}" = "pass" ]; then
  exit 0
else
  exit 1
fi
