# shellcheck shell=bash
# Budj.It as an Apollo SFS sub-application.
#
# Sourced by apollo-sfs/scripts/deploy/lib/subapp.sh, which finds this file in
# repositories beside apollo-sfs and calls subapp_run. It uses that deploy
# script's helpers (run, probe, write_file, ask, log_*), so --test works here too.
# Everything is Budj.It's own: a stack, a database on db-app, a Keycloak client,
# an nginx site and a DNS record. Nothing in Apollo's stack or API changes.
# shellcheck disable=SC2034  # both are read by subapp.sh
SUBAPP_NAME=budjit
SUBAPP_TITLE="Budj.It (budgeting, budjit.<domain>)"

BUDJIT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUDJIT_ENV="$BUDJIT_ROOT/deploy/.env"
BUDJIT_SITE=/etc/nginx/conf.d/budjit.conf
BUDJIT_BACKUPS=/var/backups/budjit
BUDJIT_BACKUP_DAYS=30
BUDJIT_PORT=8090
BUDJIT_FW_UNIT=/etc/systemd/system/budjit-firewall.service

_budjit_usage() {
  cat >&2 <<'USAGE'
Usage: sudo ./deploy.sh subapp budjit COMMAND      (add --test to change nothing)

  deploy            Everything: settings, database, Keycloak client, image, DNS, nginx.
                    Safe to repeat; run it after a manager handover too.
  release           Back up, migrate, build and roll out the current code
  migrate           Back up and apply the database migrations only
  status            What is running, and whether anything is out of date
  backup            Dump the database, encrypted, to /var/backups/budjit
  purge-user ID     Unlink a user's banks and erase their data
  revoke-sessions ID  Sign a user out of Budj.It everywhere
  rotate-key        Replace the key that encrypts the stored bank tokens. Repeat until it
                    succeeds. After a leak of the database as well: --new-tokens TIME also
                    replaces the tokens Plaid issued before TIME (UTC, 2026-01-31T18:00Z)
  rotate-key --finish  Then remove the old key
  open-port         Remove the firewall rules that keep port 8090 closed
USAGE
}

subapp_run() {
  local cmd="${1:-}"; shift || true
  [[ -n "$cmd" ]] || select_one cmd "$SUBAPP_TITLE" --default deploy \
    deploy="deploy  — set up or update everything" release="release — build and roll out the current code" \
    status="status  — what is running" backup="backup  — dump the database" help="help    — all commands"
  case "$cmd" in
    deploy) _budjit_steps _budjit_context _budjit_env _budjit_disks _budjit_database _budjit_keycloak _budjit_firewall _budjit_release _budjit_dns _budjit_nginx || return 1
            if is_test; then log_ok "Test walk finished; nothing was changed."; else log_ok "Budj.It is live at $BUDJIT_PUBLIC_URL"; fi ;;
    release) _budjit_steps _budjit_context _budjit_env _budjit_database _budjit_release ;;
    migrate) _budjit_steps _budjit_context _budjit_env _budjit_database ;;
    backup) _budjit_steps _budjit_context _budjit_load_env _budjit_backup_key _budjit_backup ;;
    status) _budjit_context && _budjit_status ;;
    purge-user) _budjit_context && _budjit_user_command purge-user "${1:-}" "Unlink all banks of ${1:-} and erase their Budj.It data? This cannot be undone." ;;
    revoke-sessions) _budjit_context && _budjit_user_command revoke-sessions "${1:-}" "Sign ${1:-} out of Budj.It on every device?" ;;
    rotate-key) _budjit_rotate "$@" ;;
    open-port) _budjit_open_port ;;
    help) _budjit_usage ;;
    *) log_error "Unknown command: $cmd"; _budjit_usage; return 2 ;;
  esac
}

# Stops at the first step that fails: later steps depend on earlier ones.
_budjit_steps() {
  local fn
  for fn in "$@"; do
    "$fn" || { log_error "Stopped: ${STEP_FAIL_REASON:-see above}. Fix it and run the same command again."; return 1; }
  done
}

# Apollo's settings, and the names derived from them.
_budjit_context() {
  STEP_FAIL_REASON=""
  manager_env_load || { STEP_FAIL_REASON="Apollo's .env is missing; run ./deploy.sh deploy first"; is_test || return 1; }
  : "${POSTGRES_APP_USER:=apollo}" "${POSTGRES_APP_DB:=apollo_sfs}"
  BUDJIT_DOMAIN="${APP_BASE_URL:-https://apollo-sfs.com}"
  BUDJIT_DOMAIN="${BUDJIT_DOMAIN#https://}"; BUDJIT_DOMAIN="${BUDJIT_DOMAIN%%/*}"
  BUDJIT_HOST="budjit.$BUDJIT_DOMAIN"
  export BUDJIT_PUBLIC_URL="https://$BUDJIT_HOST"
  export KEYCLOAK_REALM="${KEYCLOAK_REALM:-apollo-sfs-realm}" KEYCLOAK_PUBLIC_URL="${KEYCLOAK_PUBLIC_URL:-https://auth.$BUDJIT_DOMAIN}"
  # Apollo's login page, and its api by the fully-qualified Swarm service name
  # (Budj.It's stack must never resolve a bare "api" to itself).
  export APOLLO_LOGIN_URL="https://$BUDJIT_DOMAIN/login" APOLLO_HANDOFF_URL="http://${STACK_NAME}_api:8080/api/v1/auth/handoff/redeem"
  export APOLLO_MFA_SETUP_URL="https://$BUDJIT_DOMAIN/client/profile?section=mfa"
  REGISTRY="$(manager_registry_addr)"; export REGISTRY
  BUDJIT_DB_CONTAINER="$(_budjit_container "${STACK_NAME}_db-app")"
  is_test && BUDJIT_DB_CONTAINER="${BUDJIT_DB_CONTAINER:-<db-app>}"
  [[ -n "$BUDJIT_DB_CONTAINER" ]] || { STEP_FAIL_REASON="Apollo's db-app is not running on this node"; return 1; }
}

# Run as root on a repository that may belong to someone else.
_budjit_git() { git -c safe.directory="$BUDJIT_ROOT" --no-optional-locks -C "$BUDJIT_ROOT" "$@"; }

_budjit_container() { probe "docker-id-$1" -- docker ps -qf "name=$1" 2>/dev/null | head -n1; }

# _budjit_sql DATABASE: runs the SQL on stdin (secrets never reach a command line).
_budjit_sql() {
  run --stdin -- docker exec -i "$BUDJIT_DB_CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_APP_USER" -d "$1" -f - >/dev/null
}
# _budjit_query KEY DATABASE SQL: read-only, prints the value.
_budjit_query() {
  probe "psql-$1" -- docker exec "$BUDJIT_DB_CONTAINER" psql -X -At -U "$POSTGRES_APP_USER" -d "$2" -c "$3" 2>/dev/null
}
_budjit_database_exists() {
  [[ "$(_budjit_query budjit-exists "$POSTGRES_APP_DB" "SELECT 1 FROM pg_database WHERE datname = 'budjit'")" == 1 ]]
}

# ── Settings ────────────────────────────────────────────────────────────────
_budjit_valid_plaid_env() { [[ "$1" == sandbox || "$1" == production ]] || { log_warn "sandbox or production"; return 1; }; }

# Not exported: child processes such as the image build have no use for these.
_budjit_load_env() {
  local file; file="$(live_file_path "$BUDJIT_ENV")"
  # shellcheck disable=SC1090
  [[ ! -f "$file" ]] || source "$file" || return 1
  # Old keys are only there while the key is being replaced (rotate-key).
  BUDJIT_TOKEN_OLD_KEYS="${BUDJIT_TOKEN_OLD_KEYS:-}"
  BUDJIT_TOKEN_OLD_KEYS="${BUDJIT_TOKEN_OLD_KEYS//[[:space:]]/}"
  local -a keys; IFS=, read -ra keys <<<"${BUDJIT_TOKEN_KEY:-},$BUDJIT_TOKEN_OLD_KEYS"
  redact_add "${keys[@]}"
}

_budjit_env() {
  ui_section "Budj.It settings ($BUDJIT_ENV)"
  local file; file="$(live_file_path "$BUDJIT_ENV")"
  _budjit_load_env || { STEP_FAIL_REASON="$BUDJIT_ENV could not be read"; return 1; }
  # A new key could not open the bank tokens already stored.
  if [[ -z "${BUDJIT_TOKEN_KEY:-}" ]] && _budjit_database_exists &&
    [[ "$(_budjit_query budjit-links budjit 'SELECT count(*) FROM connections')" =~ ^[1-9] ]]; then
    STEP_FAIL_REASON="BUDJIT_TOKEN_KEY is missing from $BUDJIT_ENV but the database already holds linked banks. Copy that file from the previous manager or your backup"
    return 1
  fi

  local -a add=()
  local pair name value
  for pair in BUDJIT_DB_PASSWORD=hex:24 BUDJIT_KEYCLOAK_SECRET=hex:32 BUDJIT_TOKEN_KEY=base64:32; do
    name="${pair%%=*}"
    if [[ -z "${!name:-}" ]]; then
      value="$(_mgr_gen "${pair#*=}")" || return 1
      printf -v "$name" '%s' "$value"; add+=("$name")
      log_info "Generated $name."
    fi
    redact_add "${!name}"
  done
  _budjit_check_token_keys || return 1
  if [[ -z "${BUDJIT_PLAID_CLIENT_ID:-}" || -z "${BUDJIT_PLAID_SECRET:-}" ]]; then
    log_info "Plaid keys are at https://dashboard.plaid.com/developers/keys. Leave empty to turn bank linking off for now."
    ask BUDJIT_PLAID_CLIENT_ID "Plaid client ID" --allow-empty
    if [[ -n "$BUDJIT_PLAID_CLIENT_ID" ]]; then
      ask BUDJIT_PLAID_ENV "Plaid environment" --default sandbox --validate _budjit_valid_plaid_env
      ask BUDJIT_PLAID_SECRET "Plaid secret for that environment" --secret
      add+=(BUDJIT_PLAID_CLIENT_ID BUDJIT_PLAID_ENV BUDJIT_PLAID_SECRET)
    fi
  fi
  [[ -n "${BUDJIT_PLAID_SECRET:-}" ]] && redact_add "$BUDJIT_PLAID_SECRET"
  # Generated by Apollo's own deploy and read from its .env (loaded in
  # _budjit_context); Budj.It never keeps a copy.
  if [[ -z "${HANDOFF_BUDJIT_SECRET:-}" ]]; then
    STEP_FAIL_REASON="HANDOFF_BUDJIT_SECRET is missing from Apollo's .env. Run ./deploy.sh update (or deploy) in apollo-sfs first: it generates the secret and redeploys Apollo's api with it"
    if is_test; then log_warn "$STEP_FAIL_REASON"; STEP_FAIL_REASON=""; else return 1; fi
  fi
  redact_add "${HANDOFF_BUDJIT_SECRET:-}"
  : "${BUDJIT_PLAID_ENV:=sandbox}" "${BUDJIT_PLAID_SECRET:=}"
  if [[ -z "${BUDJIT_REQUIRED_ROLE+x}" ]]; then
    ask BUDJIT_REQUIRED_ROLE "Realm role needed to use Budj.It" --default admin --hint "Edit deploy/.env and leave it empty to let every Apollo user in."
    add+=(BUDJIT_REQUIRED_ROLE)
  fi
  if [[ -z "${BUDJIT_PLAID_LIVE_REFRESH:-}" ]]; then
    BUDJIT_PLAID_LIVE_REFRESH=true; add+=(BUDJIT_PLAID_LIVE_REFRESH)
  fi
  : "${BUDJIT_MFA_REQUIRED:=false}"
  if [[ "$BUDJIT_MFA_REQUIRED" != true && "$BUDJIT_MFA_REQUIRED" != false ]]; then
    STEP_FAIL_REASON="BUDJIT_MFA_REQUIRED in $BUDJIT_ENV must be true or false"; return 1
  fi
  _budjit_need_age || return 1
  if [[ -z "${BUDJIT_BACKUP_PUBLIC_KEY:-}" ]]; then
    _budjit_backup_key_help
    ask BUDJIT_BACKUP_PUBLIC_KEY "Backup public key (age1…)" --default "" --allow-empty --validate _budjit_valid_backup_key
    [[ -z "$BUDJIT_BACKUP_PUBLIC_KEY" ]] || add+=(BUDJIT_BACKUP_PUBLIC_KEY)
  fi

  if ((${#add[@]})); then
    {
      # Ends the last line if an editor did not: the additions must not join it.
      if [[ -f "$file" ]]; then awk 1 "$file"
      else echo "# Budj.It secrets. Back this file up: without BUDJIT_TOKEN_KEY every bank must be linked again."; fi
      for name in "${add[@]}"; do printf '%s=%s\n' "$name" "$(_mgr_quote "${!name}")"; done
    # No backup: this only adds lines, and `./deploy.sh rollback` would put a file
    # back that lacks a password or key which is in use by then.
    } | write_file "$BUDJIT_ENV" 0600 "$REPO_OWNER:$REPO_GROUP" --env --no-backup || return 1
  fi
  # Plaid issues one secret per environment. In sandbox use BUDJIT_PLAID_SANDBOX_SECRET
  # when it is set, so the production secret can stay in BUDJIT_PLAID_SECRET.
  # With both, admins can switch their own session to the other environment.
  BUDJIT_PLAID_OTHER_SECRET=""
  if [[ -n "${BUDJIT_PLAID_SANDBOX_SECRET:-}" ]]; then
    redact_add "$BUDJIT_PLAID_SANDBOX_SECRET"
    if [[ "$BUDJIT_PLAID_ENV" == production ]]; then
      BUDJIT_PLAID_OTHER_SECRET="$BUDJIT_PLAID_SANDBOX_SECRET"
    else
      if [[ -n "$BUDJIT_PLAID_SECRET" && "$BUDJIT_PLAID_SECRET" != "$BUDJIT_PLAID_SANDBOX_SECRET" ]]; then
        # The terms promise no real bank data while the disk is not encrypted.
        if [[ "$(_budjit_disk_report)" == *"|none"* ]]; then
          log_warn "Admins cannot switch to Plaid's production environment: the disk that would hold real bank data is not encrypted."
        else
          BUDJIT_PLAID_OTHER_SECRET="$BUDJIT_PLAID_SECRET"
        fi
      fi
      BUDJIT_PLAID_SECRET="$BUDJIT_PLAID_SANDBOX_SECRET"
    fi
  fi
  # Apollo decides whether an account can be opened with a test payment.
  if [[ "$BUDJIT_PLAID_ENV" == production && "${SIGNUP_SANDBOX_ENABLED:-false}" == true ]]; then
    STEP_FAIL_REASON="SIGNUP_SANDBOX_ENABLED is true in Apollo's .env, so anyone could open an account with a test payment. Set it to false and redeploy Apollo's api first: that also starts the 7 days that testing accounts get"
    if is_test; then log_warn "$STEP_FAIL_REASON"; STEP_FAIL_REASON=""; else return 1; fi
  fi
  if [[ "$BUDJIT_PLAID_ENV" == sandbox && "${SIGNUP_SANDBOX_ENABLED:-false}" != true ]]; then
    log_info "The app cannot open accounts while Budj.It uses the sandbox, unless SIGNUP_SANDBOX_ENABLED=true in Apollo's .env."
  fi
  # Everything generated above is saved by now, so stopping here loses nothing.
  _budjit_backup_key || return 1
  # For docker-stack.yml. The secrets are not among them (see _budjit_secrets).
  export BUDJIT_REQUIRED_ROLE BUDJIT_MFA_REQUIRED BUDJIT_PLAID_CLIENT_ID BUDJIT_PLAID_ENV BUDJIT_PLAID_LIVE_REFRESH
  [[ -n "$BUDJIT_PLAID_CLIENT_ID" ]] || log_warn "Bank linking is off until the Plaid keys are set."
  log_ok "Settings are complete."
}

# ── Database ────────────────────────────────────────────────────────────────
_budjit_database() {
  ui_section "Database budjit on Apollo's Postgres"
  if _budjit_database_exists; then
    _budjit_backup || return 1
  else
    echo 'CREATE DATABASE budjit;' | _budjit_sql "$POSTGRES_APP_DB" || return 1
  fi
  # Apollo's own logins have no business here.
  echo 'REVOKE ALL ON DATABASE budjit FROM PUBLIC;' | _budjit_sql budjit || return 1
  local file
  for file in "$BUDJIT_ROOT"/server/db/migrations/*.sql; do
    log_info "migration $(basename "$file")"
    { echo 'BEGIN;'; cat "$file"; echo 'COMMIT;'; } | _budjit_sql budjit || { STEP_FAIL_REASON="migration $(basename "$file") failed and was rolled back"; return 1; }
  done
  # Doubling quotes is a complete escape with standard_conforming_strings on.
  printf "SET standard_conforming_strings = on;\nGRANT CONNECT ON DATABASE budjit TO budjit_api;\nALTER ROLE budjit_api LOGIN PASSWORD '%s';\n" "${BUDJIT_DB_PASSWORD//\'/\'\'}" |
    _budjit_sql budjit || return 1
  log_ok "Database is up to date."
}

# ── Backups ─────────────────────────────────────────────────────────────────
# Encrypted to a public key, so this server cannot read its own backups. age and
# not `openssl cms`: openssl writes dumps over 2 GB that it cannot open again.
_budjit_need_age() {
  cmd_exists age || system_install_packages age || { STEP_FAIL_REASON="${STEP_FAIL_REASON:-age could not be installed}. Backups are encrypted with it (sudo apt-get install age)"; return 1; }
}

_budjit_backup_key_help() {
  [[ -z "${BUDJIT_KEY_HELP_SHOWN:-}" ]] || return 0
  BUDJIT_KEY_HELP_SHOWN=1
  log_warn "Backups need a public key before anything else can run."
  log_info "The database is dumped before every migration, and those dumps are encrypted. The private key
that opens them must never be on this server. On your own computer:
  1. Install age (apt install age, brew install age, winget install FiloSottile.age)
  2. Run: age-keygen -o budjit-backup-key.txt
  3. Keep that file in two safe places. Without it no backup can ever be restored.
  4. Give the public key, the text that starts with age1, here or as BUDJIT_BACKUP_PUBLIC_KEY in
     $BUDJIT_ENV"
}

_budjit_valid_backup_key() {
  if [[ "$1" == *AGE-SECRET-KEY-* ]]; then
    log_warn "That is the private key, which must never be on this server. Make a new pair, and give the text that starts with age1"
    return 1
  fi
  # Encrypting nothing checks the key's checksum. In --test, age may not be installed yet.
  if [[ ! "$1" =~ ^age1[0-9a-z]+$ ]] || { cmd_exists age && ! age -r "$1" </dev/null >/dev/null 2>&1; }; then
    log_warn "That is not an age public key (age1 and 58 more letters and digits)"
    return 1
  fi
}

# The key is there and usable, or the run stops before any backup or migration.
_budjit_backup_key() {
  if [[ -z "${BUDJIT_BACKUP_PUBLIC_KEY:-}" ]]; then
    _budjit_backup_key_help
    STEP_FAIL_REASON="there is no backup key, so the database can be neither backed up nor migrated"
  elif ! _budjit_valid_backup_key "$BUDJIT_BACKUP_PUBLIC_KEY"; then
    STEP_FAIL_REASON="BUDJIT_BACKUP_PUBLIC_KEY in $BUDJIT_ENV is not usable"
  else
    _budjit_need_age
    return
  fi
  is_test || return 1
  log_warn "$STEP_FAIL_REASON"; STEP_FAIL_REASON=""
}

_budjit_backup() {
  _budjit_database_exists || { STEP_FAIL_REASON="there is no budjit database yet"; return 1; }
  local file; file="$BUDJIT_BACKUPS/budjit-$(date +%Y%m%d-%H%M%S).dump.age"
  if is_test; then log_test "would dump the budjit database, encrypted, to $file and delete dumps older than $BUDJIT_BACKUP_DAYS days"; return 0; fi
  ensure_dir "$BUDJIT_BACKUPS" 0700 root:root || return 1
  # Named .partial until it is complete, so a half-written dump never passes for
  # a backup. One can only be left by a power cut or kill -9.
  rm -f "$BUDJIT_BACKUPS"/*.partial
  if ! (
    set -o pipefail; umask 077
    trap 'rm -f "$file.partial"' EXIT
    docker exec "$BUDJIT_DB_CONTAINER" pg_dump -Fc -U "$POSTGRES_APP_USER" budjit |
      age -r "$BUDJIT_BACKUP_PUBLIC_KEY" >"$file.partial" && sync "$file.partial" && mv "$file.partial" "$file"
  ); then
    STEP_FAIL_REASON="the backup failed"; return 1
  fi
  log_ok "Backup: $file"
  _budjit_prune_backups "$file"
}

# _budjit_prune_backups NEWEST: runs only after NEWEST was written, and keeps it.
_budjit_prune_backups() {
  local old
  while IFS= read -r -d '' old; do
    run -- rm -f -- "$old" || log_warn "could not delete $old"
  done < <(find "$BUDJIT_BACKUPS" -maxdepth 1 -type f \( -name 'budjit-*.dump' -o -name 'budjit-*.dump.age' \) \
    ! -samefile "$1" -mmin "+$((BUDJIT_BACKUP_DAYS * 24 * 60))" -print0)
  local plain; plain="$(_budjit_plain_backups)"
  [[ "$plain" == 0 ]] || log_warn "Backups in $BUDJIT_BACKUPS that are NOT encrypted: $plain. Anyone who gets those files can read all bank data in them.
They are deleted once they are $BUDJIT_BACKUP_DAYS days old. If you do not need them: sudo sh -c 'rm $BUDJIT_BACKUPS/budjit-*.dump'"
}
_budjit_plain_backups() { find "$BUDJIT_BACKUPS" -maxdepth 1 -type f -name 'budjit-*.dump' 2>/dev/null | wc -l || true; }

_budjit_backup_state() {
  if [[ -e "$BUDJIT_BACKUPS" && ! -r "$BUDJIT_BACKUPS" ]]; then echo "unknown (needs root)"; return 0; fi
  local newest plain
  newest="$(find "$BUDJIT_BACKUPS" -maxdepth 1 -type f -name 'budjit-*.dump.age' -printf '%f\n' 2>/dev/null | sort | tail -n1)" || true
  plain="$(_budjit_plain_backups)"
  echo "${newest:-no encrypted one yet}$([[ "$plain" == 0 ]] || echo " ($plain older NOT encrypted)")"
}

# ── Disk encryption ─────────────────────────────────────────────────────────
# _budjit_disk_encryption PATH: prints encrypted, none or unknown. "none" means
# no dm-crypt (LUKS) layer: encryption inside the drive or by a cloud provider
# is invisible from here.
_budjit_disk_encryption() {
  local path="$1" source="" fstype=""
  while [[ ! -e "$path" && "$path" == /?* ]]; do path="$(dirname "$path")"; done
  read -r source fstype < <(probe "findmnt-source-$(probe_key "$1")" -- findmnt -fno SOURCE,FSTYPE --target "$path" 2>/dev/null) || true
  # Network, overlay, ZFS and multi-disk btrfs mounts do not name their devices.
  if [[ "$source" != /dev/* || "$fstype" == btrfs ]]; then echo unknown; return 0; fi
  # -s lists what a device is built on. Every branch must pass through a crypt
  # layer: one plain disk under an LVM volume or RAID is enough to leak.
  probe "lsblk-parents-$(probe_key "$source")" -- lsblk -s -J -o NAME,TYPE "$source" 2>/dev/null | python3 -I -c '
import json, sys
def state(d):
    if d["type"] == "crypt": return "encrypted"
    below = {state(c) for c in d.get("children", [])}
    if not below: return "unknown" if d["type"] == "loop" else "none"
    return "none" if "none" in below else "unknown" if "unknown" in below else "encrypted"
try: print(state(json.load(sys.stdin)["blockdevices"][0]))
except Exception: print("unknown")'
}

_budjit_disk_report() {   # "LABEL|PATH|STATE" for each folder that holds bank data
  local data; data="$(probe budjit-db-folder -- docker inspect --format \
    '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}' "$BUDJIT_DB_CONTAINER" 2>/dev/null)" || data=""
  if [[ -n "$data" ]]; then echo "database disk|$data|$(_budjit_disk_encryption "$data")"
  else echo "database disk|(folder not found)|unknown"; fi
  echo "backup disk|$BUDJIT_BACKUPS|$(_budjit_disk_encryption "$BUDJIT_BACKUPS")"
}

# Only a warning: encrypting a disk is work for the operator (README, Operations).
_budjit_disks() {
  [[ "$BUDJIT_PLAID_ENV" == production ]] || return 0
  local label path state
  while IFS='|' read -r label path state; do
    case "$state" in
      none) log_warn "$label $path: no disk encryption found, and it holds real bank data. See \"Encrypted disks\" in Budj.It's README" ;;
      unknown) log_warn "$label $path: could not tell whether it is encrypted. See \"Encrypted disks\" in Budj.It's README" ;;
    esac
  done < <(_budjit_disk_report)
  return 0
}

# ── Keycloak client ─────────────────────────────────────────────────────────
_budjit_keycloak() {
  ui_section "Keycloak client budjit"
  local kc; kc="$(_budjit_container "${STACK_NAME}_keycloak")"
  is_test && kc="${kc:-<keycloak>}"
  [[ -n "$kc" ]] || { STEP_FAIL_REASON="Apollo's Keycloak is not running on this node"; return 1; }
  local -a kcadm=(docker exec -i "$kc" /opt/keycloak/bin/kcadm.sh)
  # On stdin: `run` prints and logs its command line.
  # shellcheck disable=SC2016  # expanded inside the container
  printf '%s\n' "${KEYCLOAK_ADMIN_PASSWORD:-}" | run --stdin -- docker exec -i "$kc" sh -c \
    'IFS= read -r p; exec /opt/keycloak/bin/kcadm.sh config credentials --server http://localhost:8180 --realm master --user "$1" --password "$p"' \
    sh "${KEYCLOAK_ADMIN:-admin}" >/dev/null ||
    { STEP_FAIL_REASON="could not sign in to Keycloak as ${KEYCLOAK_ADMIN:-admin}"; return 1; }
  local found id
  found="$(probe budjit-keycloak-client -- "${kcadm[@]}" get clients -r "$KEYCLOAK_REALM" -q clientId=budjit --fields id --format csv --noquotes 2>/dev/null)" ||
    { STEP_FAIL_REASON="could not list Keycloak clients"; is_test || return 1; }
  id="$(head -n1 <<<"$found")"
  local -a action=(create clients)
  [[ -n "$id" ]] && action=(update "clients/$id")
  SECRET="$BUDJIT_KEYCLOAK_SECRET" CREATE="$([[ -n "$id" ]] || echo 1)" python3 -I -c '
import json, os
client = {
    "clientId": "budjit", "name": "Budj.It", "protocol": "openid-connect", "enabled": True,
    "publicClient": False, "clientAuthenticatorType": "client-secret", "secret": os.environ["SECRET"],
    # Nobody signs in through this client: the website uses the login page
    # of Apollo SFS. The service account looks up whether a user still exists. An
    # update sends all of this too, turning off what older versions had enabled.
    "directAccessGrantsEnabled": False, "standardFlowEnabled": False,
    "implicitFlowEnabled": False, "serviceAccountsEnabled": True,
    "redirectUris": [], "webOrigins": [],
}
if os.environ["CREATE"]:
    token = {"id.token.claim": "false", "access.token.claim": "true"}
    client["protocolMappers"] = [
        {"name": "realm roles", "protocol": "openid-connect", "protocolMapper": "oidc-usermodel-realm-role-mapper",
         "config": {"claim.name": "realm_access.roles", "multivalued": "true", "jsonType.label": "String", **token}},
        {"name": "audience", "protocol": "openid-connect", "protocolMapper": "oidc-audience-mapper",
         "config": {"included.client.audience": "budjit", **token}},
    ]
print(json.dumps(client))' | run --stdin -- "${kcadm[@]}" "${action[@]}" -r "$KEYCLOAK_REALM" -f - >/dev/null ||
    { STEP_FAIL_REASON="Keycloak rejected the client"; return 1; }
  # view-users and no other administration role, whatever was there before.
  local -a account=(-r "$KEYCLOAK_REALM" --uusername service-account-budjit --cclientid realm-management)
  run -- "${kcadm[@]}" add-roles "${account[@]}" --rolename view-users ||
    { STEP_FAIL_REASON="Keycloak did not let the budjit client look up users (role view-users)"; return 1; }
  local roles role
  roles="$(probe budjit-keycloak-roles -- "${kcadm[@]}" get-roles "${account[@]}" --fields name --format csv --noquotes 2>/dev/null)" ||
    { STEP_FAIL_REASON="could not read the roles of the budjit client"; is_test || return 1; }
  while IFS= read -r role; do
    [[ -z "$role" || "$role" == view-users ]] && continue
    run -- "${kcadm[@]}" remove-roles "${account[@]}" --rolename "$role" || { STEP_FAIL_REASON="could not take the role $role from the budjit client"; return 1; }
  done <<<"$roles"
  STEP_FAIL_REASON=""
  log_ok "Client is ready."
}

# ── Firewall ────────────────────────────────────────────────────────────────
# Swarm publishes port 8090 on every address of this machine, and Docker's rules
# come before ufw's. Only nginx, over loopback, may use it. Outside traffic can
# take two ways in, and neither one is used by loopback or the health check:
#  - DOCKER-USER: Docker rewrites the destination to the container and forwards it
#    there. The original port is matched, on the bridge Swarm publishes through.
#  - INPUT: what Docker does not rewrite reaches docker-proxy on this machine.
#    That is the usual way for IPv6.
BUDJIT_FW_RULES=(
  "iptables INPUT ! -i lo -p tcp --dport $BUDJIT_PORT -j DROP"
  "ip6tables INPUT ! -i lo -p tcp --dport $BUDJIT_PORT -j DROP"
  "ip6tables DOCKER-USER -o docker_gwbridge -p tcp -m conntrack --ctorigdstport $BUDJIT_PORT --ctdir ORIGINAL -j DROP"
  "iptables DOCKER-USER -o docker_gwbridge -p tcp -m conntrack --ctorigdstport $BUDJIT_PORT --ctdir ORIGINAL -j DROP"
)

# Runs again whenever Docker starts, so the rules survive a reboot too. Stopping
# it leaves them in place: restarting Docker must not open the port. IPv6 may be
# off, and Docker may not manage it; only the IPv4 rules have to succeed.
_budjit_firewall_unit() {
  local rule tool match prefix
  cat <<UNIT
# Installed by Budj.It (deploy/apollo-subapp.sh). Remove with: ./deploy.sh subapp budjit open-port
[Unit]
Description=Keep Budj.It's port $BUDJIT_PORT closed to everything but this machine
After=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
UNIT
  for rule in "${BUDJIT_FW_RULES[@]}"; do
    tool="${rule%% *}"; match="${rule#* }"
    prefix=""; [[ "$tool" == ip6tables ]] && prefix="-"
    echo "ExecStart=$prefix/bin/sh -c '$tool -w 10 -C $match 2>/dev/null || exec $tool -w 10 -I $match'"
  done
  printf '\n[Install]\nWantedBy=docker.service\n'
}

# Never fatal: the site works without the rules, and status keeps reporting it.
_budjit_firewall() {
  ui_section "Firewall for port $BUDJIT_PORT"
  if ! _budjit_firewall_unit | write_file "$BUDJIT_FW_UNIT" 0644 root:root ||
    ! run -- systemctl daemon-reload || ! run -- systemctl enable budjit-firewall.service ||
    ! run -- systemctl restart budjit-firewall.service; then
    log_warn "The firewall rules could not be installed (systemctl status budjit-firewall). Port $BUDJIT_PORT may be reachable from your network."
    iptables -w 5 -S DOCKER-USER >/dev/null 2>&1 || log_warn "Docker has no DOCKER-USER chain: its iptables support is off, or it uses nftables. Block the port on your router or in your own firewall."
    return 0
  fi
  is_test && return 0
  local state; state="$(_budjit_firewall_state)"
  if [[ "$state" == closed ]]; then log_ok "Port $BUDJIT_PORT is closed to other machines."
  else log_warn "Port $BUDJIT_PORT: $state"; fi
}

# "closed", or what is missing. Reading the rules needs root.
_budjit_firewall_state() {
  local rule tool chain missing=""
  if [[ -z "${FIXTURES:-}" && $EUID -ne 0 ]]; then echo "unknown (needs root)"; return 0; fi
  for rule in "${BUDJIT_FW_RULES[@]}"; do
    tool="${rule%% *}"; chain="${rule#* }"; chain="${chain%% *}"
    if [[ "$tool" == ip6tables ]]; then
      [[ -e /proc/net/if_inet6 ]] || continue # no IPv6 on this machine
      # Without this chain Docker does not forward IPv6, and INPUT covers it.
      [[ "$chain" != DOCKER-USER ]] || probe budjit-fw-chain6 -- ip6tables -w 5 -S DOCKER-USER >/dev/null 2>&1 || continue
    fi
    # shellcheck disable=SC2086  # a rule is a list of words
    probe "budjit-fw-$tool-${chain,,}" -- $tool -w 5 -C ${rule#* } >/dev/null 2>&1 || missing+="${missing:+, }$tool $chain"
  done
  if [[ -z "$missing" ]]; then echo closed
  else echo "may be OPEN to your network, missing: $missing (sudo ./deploy.sh subapp budjit deploy)"; fi
}

_budjit_open_port() {
  ask_yn "Let other machines on the network reach port $BUDJIT_PORT, without TLS or nginx's limits?" n || return 1
  local rule
  run -- systemctl disable --now budjit-firewall.service
  for rule in "${BUDJIT_FW_RULES[@]}"; do
    # shellcheck disable=SC2086  # a rule is a list of words
    run -- ${rule%% *} -w 10 -D ${rule#* } || true # it may not have been there
  done
  run -- rm -f "$BUDJIT_FW_UNIT"
  run -- systemctl daemon-reload
}

# ── Secrets ─────────────────────────────────────────────────────────────────
# _budjit_secrets: the values the app reads from /run/secrets. A Swarm secret
# cannot change, so its name carries a hash of the value: a new value is a new
# secret, and the previous version of the service keeps the one it was made with.
# Exports BUDJIT_SECRET_<NAME>, the names docker-stack.yml refers to.
_budjit_secrets() {
  local password; password="$(printf '%s' "$BUDJIT_DB_PASSWORD" | python3 -I -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.stdin.read(), safe=""))')" || return 1
  redact_add "$password"
  # An empty secret is refused by Docker: the app reads a lone newline as "not set".
  local -A values=(
    [database_url]="postgres://budjit_api:$password@db-app:5432/budjit"
    [keycloak_client_secret]="$BUDJIT_KEYCLOAK_SECRET"
    [token_encryption_key]="$BUDJIT_TOKEN_KEY"
    [token_encryption_old_keys]="${BUDJIT_TOKEN_OLD_KEYS:-$'\n'}"
    # Without a client ID the app ignores this one.
    [plaid_secret]="${BUDJIT_PLAID_SECRET:-none}"
    [plaid_other_secret]="${BUDJIT_PLAID_OTHER_SECRET:-$'\n'}"
    [handoff_secret]="${HANDOFF_BUDJIT_SECRET:-none}"
  )
  local existing key name
  existing="$(_budjit_secret_names)" || { STEP_FAIL_REASON="could not list Docker's secrets"; is_test || return 1; }
  for key in "${!values[@]}"; do
    name="$(_budjit_secret_name "$key" "${values[$key]}")"
    declare -gx "BUDJIT_SECRET_${key^^}=$name"
    grep -qxF "$name" <<<"$existing" && continue
    printf '%s' "${values[$key]}" | run --stdin -- docker secret create "$name" - >/dev/null || { STEP_FAIL_REASON="Docker did not store the secret $name"; return 1; }
  done
  STEP_FAIL_REASON=""
}

_budjit_secret_name() { printf 'budjit_%s_%s' "$1" "$(printf '%s' "$2" | sha256sum | cut -c1-12)"; }
# _budjit_service_secret FILE [PreviousSpec]: the name of the secret the service mounts as FILE.
_budjit_service_secret() {
  probe "budjit-svc-secrets-${2:-spec}" -- docker service inspect --format \
    "{{with .${2:-Spec}}}{{range .TaskTemplate.ContainerSpec.Secrets}}{{println .File.Name .SecretName}}{{end}}{{end}}" budjit_budjit 2>/dev/null |
    awk -v file="$1" '$1 == file { print $2 }' || true
}

# Ours only: the exact pattern of the names made above.
_budjit_secret_names() {
  local names; names="$(probe budjit-secrets -- docker secret ls --filter name=budjit_ --format '{{.Name}}' 2>/dev/null)" || return 1
  grep -E '^budjit_[a-z_]+_[0-9a-f]{12}$' <<<"$names" || true
}

# Makes the service's previous version, the one a rollback returns to, the same as
# the current one. Any change to the service does that; a label restarts nothing.
_budjit_forget_previous() { run -- docker service update --detach --label-add budjit.previous=forgotten budjit_budjit >/dev/null; }

# After a successful rollout. The previous version's secrets stay, so that
# `docker service rollback budjit_budjit` still works.
_budjit_tidy_secrets() {
  # Before secrets were files they were in the environment, and the service's
  # previous version would go on showing them.
  local previous; previous="$(docker service inspect --format '{{with .PreviousSpec}}{{range .TaskTemplate.ContainerSpec.Env}}{{println .}}{{end}}{{end}}' budjit_budjit 2>/dev/null)" || return 0
  if grep -q '^DATABASE_URL=' <<<"$previous"; then
    _budjit_forget_previous || log_warn "the previous version's settings, with secrets, are still visible in: docker service inspect budjit_budjit"
  fi
  local used name
  used="$(docker service inspect --format '{{range .Spec.TaskTemplate.ContainerSpec.Secrets}}{{println .SecretName}}{{end}}{{with .PreviousSpec}}{{range .TaskTemplate.ContainerSpec.Secrets}}{{println .SecretName}}{{end}}{{end}}' budjit_budjit 2>/dev/null)" || return 0
  [[ -n "$used" ]] || return 0
  while IFS= read -r name; do
    if [[ -z "$name" ]] || grep -qxF "$name" <<<"$used"; then continue; fi
    run -- docker secret rm "$name" >/dev/null || log_warn "could not remove the unused secret $name"
  done < <(_budjit_secret_names)
}

# ── Image and stack ─────────────────────────────────────────────────────────
_budjit_release() {
  ui_section "Build and roll out"
  local tag; tag="$(_budjit_git rev-parse --short HEAD 2>/dev/null)" || { STEP_FAIL_REASON="$BUDJIT_ROOT is not a git repository"; return 1; }
  if [[ -n "$(_budjit_git status --porcelain 2>/dev/null)" ]]; then
    tag+="-$(date +%Y%m%d%H%M%S)"
    log_warn "Budj.It has uncommitted changes; tagging this build $tag."
  fi
  _rel_ensure_builder || return 1
  run -- docker buildx build --platform linux/amd64 -t "$REGISTRY/budjit:$tag" --push "$BUDJIT_ROOT" || { STEP_FAIL_REASON="the image build failed"; return 1; }
  _budjit_rollout "$REGISTRY/budjit:$tag"
}

# _budjit_rollout IMAGE: starts it with the current settings, and waits for it.
_budjit_rollout() {
  export BUDJIT_IMAGE="$1"
  _budjit_secrets || return 1
  run -- docker stack deploy --resolve-image always -c "$BUDJIT_ROOT/deploy/docker-stack.yml" budjit >&2 || { STEP_FAIL_REASON="Docker did not accept the new version"; return 1; }
  _budjit_wait_healthy "$1"
}

_budjit_wait_healthy() {   # IMAGE
  is_test && return 0
  local tag="${1%%@*}"; tag="${tag##*:}"
  log_info "Waiting for the new version to stay healthy (about a minute)…"
  local i state
  for ((i = 0; i < 50; i++)); do
    sleep 3
    # Empty on a first install. Otherwise "completed" comes after the 45 seconds
    # in which Swarm would still go back to the previous version.
    state="$(docker service inspect --format '{{with .UpdateStatus}}{{.State}}{{end}}' budjit_budjit 2>/dev/null)" || state=unknown
    [[ "$state" == rollback* || "$state" == paused ]] && break
    [[ -z "$state" || "$state" == completed ]] || continue
    if grep -q ":$tag\(@\|$\)" <<<"$(docker ps -f name=budjit_budjit -f health=healthy --format '{{.Image}}')"; then
      _budjit_tidy_secrets
      log_ok "Budj.It $tag is running."; return 0
    fi
  done
  docker service ps --no-trunc budjit_budjit 2>&1 | head -n 5 >&2
  docker service logs --tail 30 budjit_budjit >&2 2>&1 || true
  STEP_FAIL_REASON="version $tag did not become healthy (Swarm goes back to the previous one, if any)"
  return 1
}

# ── Replacing the encryption key ────────────────────────────────────────────
# deploy/.env always holds every key that may still be needed: the new key and the
# old one are written to it together, before anything uses the new one, and the old
# one leaves only after the app has confirmed that no token needs it. So the run can
# stop anywhere, and running the command again goes on from there.

# Refuses settings that lack a key the running app uses: bank tokens sealed with it
# would be lost. By names, which carry a hash of the value.
_budjit_check_token_keys() {
  local -a keys; IFS=, read -ra keys <<<"$BUDJIT_TOKEN_KEY,$BUDJIT_TOKEN_OLD_KEYS"
  local key seen=","
  for key in "${keys[@]}"; do
    if [[ ! "$key" =~ ^[A-Za-z0-9+/_-]{43}=?$ || "$seen" == *",$key,"* ]]; then
      STEP_FAIL_REASON="BUDJIT_TOKEN_KEY and BUDJIT_TOKEN_OLD_KEYS in $BUDJIT_ENV must each be 32 bytes in base64 (separate old keys with commas), and all different"
      return 1
    fi
    seen+="$key,"
  done
  local kept; kept="$(_budjit_service_secret token_encryption_old_keys)"
  if ! _budjit_running_key_known; then
    [[ "$(_budjit_query budjit-links budjit 'SELECT count(*) FROM connections')" != 0 ]] || return 0
    STEP_FAIL_REASON="the key that Budj.It is running with is not in $BUDJIT_ENV, so the stored bank tokens would become unreadable. Put the right file back. The key itself is still in the running container, in /run/secrets/token_encryption_key. To replace a key, use rotate-key"
    return 1
  fi
  if [[ -z "$BUDJIT_TOKEN_OLD_KEYS" && -n "$kept" && "$kept" != "$(_budjit_secret_name token_encryption_old_keys $'\n')" && -z "${BUDJIT_FINISHING:-}" ]]; then
    STEP_FAIL_REASON="Budj.It is running with old encryption keys that are no longer in $BUDJIT_ENV. Run rotate-key --finish, which checks that nothing needs them"
    return 1
  fi
}

_budjit_running_key_known() {
  local running key; running="$(_budjit_service_secret token_encryption_key)"
  [[ -n "$running" ]] || return 0
  local -a keys; IFS=, read -ra keys <<<"$BUDJIT_TOKEN_KEY,$BUDJIT_TOKEN_OLD_KEYS"
  for key in "${keys[@]}"; do
    [[ "$(_budjit_secret_name token_encryption_key "$key")" != "$running" ]] || return 0
  done
  return 1
}

# The service has both settings as they are in deploy/.env.
_budjit_keys_applied() {
  [[ "$(_budjit_service_secret token_encryption_key)" == "$(_budjit_secret_name token_encryption_key "$BUDJIT_TOKEN_KEY")" &&
    "$(_budjit_service_secret token_encryption_old_keys)" == "$(_budjit_secret_name token_encryption_old_keys "${BUDJIT_TOKEN_OLD_KEYS:-$'\n'}")" ]]
}

_budjit_rotate() {
  case "$#:${1:-}" in
    0:) _budjit_rotate_start ;;
    1:--finish) _budjit_rotate_finish ;;
    2:--new-tokens)
      # The app checks this too, but only after the key has been replaced.
      if [[ ! "$2" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?Z$ ]] || ! { (($(date -u -d "$2" +%s 2>/dev/null || echo 99999999999) <= $(date +%s))); }; then
        log_error "--new-tokens needs a past moment in UTC, such as 2026-01-31T18:00Z"; return 2
      fi
      _budjit_rotate_start --new-tokens "$2" ;;
    *) log_error "rotate-key takes --new-tokens TIME, or --finish, or nothing"; return 2 ;;
  esac
}

# Everything that can be refused, before anything is changed.
_budjit_rotate_ready() {
  _budjit_load_env || { STEP_FAIL_REASON="$BUDJIT_ENV could not be read"; return 1; }
  [[ -n "${BUDJIT_TOKEN_KEY:-}" ]] || { STEP_FAIL_REASON="there is no BUDJIT_TOKEN_KEY in $BUDJIT_ENV"; return 1; }
  [[ -n "$(_budjit_service_secret token_encryption_key)" ]] || { STEP_FAIL_REASON="Budj.It is not running, or its version is too old. Run deploy first"; return 1; }
  _budjit_running_key_known || { STEP_FAIL_REASON="BUDJIT_TOKEN_KEY in $BUDJIT_ENV is not the key that Budj.It is running with. Put the right file back first"; return 1; }
  local app; app="$(_budjit_container budjit_budjit)"
  [[ -n "$app" ]] || { STEP_FAIL_REASON="Budj.It is not running on this node"; return 1; }
  probe budjit-has-rotate-key -- docker exec "$app" test -f dist/rotate-key.js >/dev/null 2>&1 ||
    { STEP_FAIL_REASON="the running version cannot replace its key. Run release first"; return 1; }
}

_budjit_rotate_start() {   # [--new-tokens TIME]
  _budjit_steps _budjit_context _budjit_rotate_ready || return 1
  if [[ $# -gt 0 && ( -z "${BUDJIT_PLAID_CLIENT_ID:-}" || -z "${BUDJIT_PLAID_SECRET:-}${BUDJIT_PLAID_SANDBOX_SECRET:-}" ) ]]; then
    log_error "--new-tokens needs the Plaid keys in $BUDJIT_ENV"; return 1
  fi
  [[ $# -eq 0 ]] || log_info "Plaid will replace every bank token issued before $2. This cannot be undone: backups made before it can no longer reach any bank."
  if [[ -n "$BUDJIT_TOKEN_OLD_KEYS" ]]; then
    ask_yn "The key is already being replaced. Go on with that? No other key is made." n || return 1
    _budjit_steps _budjit_env _budjit_apply_token_keys || return 1
  else
    ask_yn "Replace the key that encrypts bank tokens? Budj.It restarts once, and everyone stays signed in." n || return 1
    _budjit_steps _budjit_env _budjit_backup _budjit_new_token_key _budjit_apply_token_keys || return 1
  fi
  local rc=0; _budjit_rotate_run "$@" || rc=$?
  is_test && return "$rc"
  if [[ $rc == 0 ]]; then log_ok "The new key is in use. Check the site, save a copy of $BUDJIT_ENV with your older backups, which need the old key, then run: rotate-key --finish"
  elif [[ $rc == 2 ]]; then log_error "The running app lacks Plaid settings that are in $BUDJIT_ENV. The old key is kept. Run deploy, then the same command again."
  else log_error "Not every token is done (exit $rc). The old key is kept. Run the same command again."; fi
  return "$rc"
}

_budjit_new_token_key() {
  ui_section "New encryption key"
  local key; key="$(_mgr_gen base64:32)" && [[ -n "$key" ]] || { STEP_FAIL_REASON="no key could be generated"; return 1; }
  redact_add "$key"
  _budjit_write_token_keys "$key" "$BUDJIT_TOKEN_KEY" || return 1
  log_warn "Copy $BUDJIT_ENV to your backup now. From here on, bank tokens may need the new key as well as the old one."
}

# _budjit_write_token_keys KEY OLD_KEYS: replaces both in deploy/.env in one rename,
# and leaves every other line as it is. No copy goes to Apollo's backup folder:
# `./deploy.sh rollback` would bring back a file without the new key.
_budjit_write_token_keys() {
  local file; file="$(live_file_path "$BUDJIT_ENV")"
  local -A value=([BUDJIT_TOKEN_KEY]="$1" [BUDJIT_TOKEN_OLD_KEYS]="$2") written=()
  local line name text=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?(BUDJIT_TOKEN_KEY|BUDJIT_TOKEN_OLD_KEYS)= ]]; then
      name="${BASH_REMATCH[2]}"
      [[ -z "${written[$name]:-}" ]] || continue
      written[$name]=1
      line="$name=$(_mgr_quote "${value[$name]}")"
    fi
    text+="$line"$'\n'
  done <"$file"
  for name in BUDJIT_TOKEN_KEY BUDJIT_TOKEN_OLD_KEYS; do
    [[ -n "${written[$name]:-}" ]] || text+="$name=$(_mgr_quote "${value[$name]}")"$'\n'
  done
  # Read it back the way every later run will, before it replaces anything.
  if ! (
    unset BUDJIT_TOKEN_KEY BUDJIT_TOKEN_OLD_KEYS
    # shellcheck disable=SC1091
    source /dev/stdin <<<"$text"
    [[ "$BUDJIT_TOKEN_KEY" == "$1" && "$BUDJIT_TOKEN_OLD_KEYS" == "$2" ]]
  ); then
    STEP_FAIL_REASON="the keys in $BUDJIT_ENV could not be replaced, and the file was left alone. Write each on a line of its own"
    return 1
  fi
  printf '%s' "$text" | write_file "$BUDJIT_ENV" "0$(stat -c %a "$file")" "$(stat -c %u:%g "$file")" --env --no-backup ||
    { STEP_FAIL_REASON="$BUDJIT_ENV could not be written"; return 1; }
  is_test || sync -f "$BUDJIT_ENV" || return 1
  BUDJIT_TOKEN_KEY="$1" BUDJIT_TOKEN_OLD_KEYS="$2"
}

# Brings the running app to the keys in deploy/.env, on the image it already runs.
_budjit_apply_token_keys() {
  ui_section "Roll out the keys"
  local image; image="$(probe docker-svc-image-budjit -- docker service inspect --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' budjit_budjit 2>/dev/null)"
  [[ -n "$image" ]] || { STEP_FAIL_REASON="could not read which version is running"; return 1; }
  local state; state="$(probe budjit-svc-state -- docker service inspect --format '{{with .UpdateStatus}}{{.State}}{{end}}' budjit_budjit 2>/dev/null)" || true
  # Already there, unless its last rollout failed: starting another one clears that.
  if _budjit_keys_applied && [[ "$state" != rollback* && "$state" != paused ]]; then _budjit_wait_healthy "$image" || return 1
  else _budjit_rollout "$image" || return 1; fi
  is_test || _budjit_app_has_keys || { STEP_FAIL_REASON="the running container does not have the keys from $BUDJIT_ENV yet. Run the same command again"; return 1; }
  # A rollback, by Swarm or by hand, must not return to a version that lacks the
  # new key once tokens are sealed with it; nor may the old key linger after --finish.
  if [[ "$(_budjit_service_secret token_encryption_key PreviousSpec) $(_budjit_service_secret token_encryption_old_keys PreviousSpec)" != \
    "$(_budjit_service_secret token_encryption_key) $(_budjit_service_secret token_encryption_old_keys)" ]]; then
    _budjit_forget_previous || { STEP_FAIL_REASON="Docker would still go back to a version with other keys"; return 1; }
    is_test || _budjit_tidy_secrets
  fi
}

# The container itself, not just the service's settings, has the service's keys. In
# an older container the check for tokens that need the old key would mean nothing.
_budjit_app_has_keys() {
  local app file hash; app="$(_budjit_container budjit_budjit)"
  for file in token_encryption_key token_encryption_old_keys; do
    hash="$(probe "budjit-app-$file" -- docker exec "$app" sha256sum "/run/secrets/$file" 2>/dev/null)" || return 1
    [[ "budjit_${file}_${hash:0:12}" == "$(_budjit_service_secret "$file")" ]] || return 1
  done
}

_budjit_rotate_run() { run -- docker exec "$(_budjit_container budjit_budjit)" node dist/rotate-key.js "$@"; }

_budjit_rotate_finish() {
  _budjit_steps _budjit_context _budjit_rotate_ready || return 1
  local kept; kept="$(_budjit_service_secret token_encryption_old_keys)"
  if [[ -z "$BUDJIT_TOKEN_OLD_KEYS" && ( -z "$kept" || "$kept" == "$(_budjit_secret_name token_encryption_old_keys $'\n')" ) ]]; then
    log_ok "There is no old key left to remove."; return 0
  fi
  # An empty list in the file with old keys in the service: this was interrupted.
  if [[ "$(_budjit_service_secret token_encryption_key)" != "$(_budjit_secret_name token_encryption_key "$BUDJIT_TOKEN_KEY")" ]] ||
    { [[ -n "$BUDJIT_TOKEN_OLD_KEYS" ]] && ! _budjit_keys_applied; } || ! _budjit_app_has_keys; then
    log_error "Nothing was changed: Budj.It is not running with the keys in $BUDJIT_ENV yet. Run rotate-key first."; return 1
  fi
  local rc=0; _budjit_rotate_run || rc=$?
  if [[ $rc != 0 ]]; then
    log_error "Nothing was changed: the old key is still needed (exit $rc). Run rotate-key again."; return "$rc"
  fi
  log_info "Backups made before the key was replaced still need the old key. Keep a copy of $BUDJIT_ENV as it is now, off this server, for as long as you keep them."
  ask_yn "Remove the old key from this server?" n || return 1
  BUDJIT_FINISHING=1
  _budjit_steps _budjit_env || return 1
  _budjit_write_token_keys "$BUDJIT_TOKEN_KEY" "" || { log_error "Stopped: $STEP_FAIL_REASON"; return 1; }
  _budjit_steps _budjit_apply_token_keys || return 1
  is_test && return 0
  log_ok "The old key is no longer in use. Copy $BUDJIT_ENV to your backup again."
  local copies; copies="$(find "$BACKUP_ROOT" -type f -path "*$BUDJIT_ENV" 2>/dev/null)" || true
  [[ -z "$copies" ]] || log_warn "Copies of $BUDJIT_ENV from earlier deploys can still hold the old key. Delete them if it may have leaked:
$copies"
}

# ── DNS ─────────────────────────────────────────────────────────────────────
# _budjit_cf KEY PATH [JSON]: Cloudflare API; the token travels on stdin.
_budjit_cf() {
  local -a cmd=(curl -sS -m 15 -K - "https://api.cloudflare.com/client/v4/$2")
  local auth; auth="header = \"Authorization: Bearer ${CLOUDFLARE_API_TOKEN:-}\""
  if [[ -n "${3:-}" ]]; then printf '%s\n' "$auth" | run --stdin -- "${cmd[@]}" -H 'Content-Type: application/json' --data-raw "$3"
  else printf '%s\n' "$auth" | probe --stdin "$1" -- "${cmd[@]}"; fi
}

# A CNAME to the apex: Apollo's DDNS service already keeps that one current.
# Never fatal, because the record can be added by hand.
_budjit_dns() {
  ui_section "DNS record $BUDJIT_HOST"
  local manual="Add it in Cloudflare: CNAME budjit -> $BUDJIT_DOMAIN, proxied."
  local zone record reply
  zone="$(_budjit_cf budjit-cf-zone "zones?name=$BUDJIT_DOMAIN" 2>/dev/null | json_get result.0.id "" 2>/dev/null)" || zone=""
  if [[ -z "$zone" ]]; then log_warn "Could not find the Cloudflare zone for $BUDJIT_DOMAIN. $manual"; return 0; fi
  reply="$(_budjit_cf budjit-cf-record "zones/$zone/dns_records?name=$BUDJIT_HOST" 2>/dev/null)" || reply=""
  if [[ "$(json_get success false <<<"$reply")" != true ]]; then log_warn "Could not read the DNS records. $manual"; return 0; fi
  record="$(json_get result.0.id "" <<<"$reply")"
  if [[ -n "$record" ]]; then
    # Left alone (it may be deliberate), but a record that does not lead to this
    # nginx through Cloudflare shows up as a 525 or 522 in the browser.
    local type content proxied
    type="$(json_get result.0.type "" <<<"$reply")"
    content="$(json_get result.0.content "" <<<"$reply")"
    proxied="$(json_get result.0.proxied false <<<"$reply")"
    if [[ "$type" == CNAME && "${content%.}" == "$BUDJIT_DOMAIN" && "$proxied" == true ]]; then log_ok "The record exists."
    else log_warn "The record is $type $content (proxied: $proxied), not CNAME $BUDJIT_DOMAIN, proxied. If the site gives a 525 or 522, change it in Cloudflare."; fi
    return 0
  fi
  reply="$(_budjit_cf - "zones/$zone/dns_records" "{\"type\":\"CNAME\",\"name\":\"$BUDJIT_HOST\",\"content\":\"$BUDJIT_DOMAIN\",\"proxied\":true}")" || reply=""
  is_test && return 0
  if [[ "$(json_get success false <<<"$reply")" == true ]]; then log_ok "Created the record."
  else log_warn "Cloudflare did not create the record. $manual"; fi
}

# ── nginx ───────────────────────────────────────────────────────────────────
_budjit_render_site() {
  local old=0 v6=1
  _mgr_nginx_version_old && old=1
  [[ -s /proc/net/if_inet6 ]] || v6=0
  _mgr_nginx_transform "$BUDJIT_ROOT/deploy/nginx.conf" "$BUDJIT_DOMAIN" "${NGINX_UPSTREAM_HOST:-127.0.0.1}" "$old" "$v6"
}

_budjit_nginx() {
  ui_section "nginx site $BUDJIT_HOST"
  local match; match="$(probe budjit-cert -- openssl x509 -in "$MGR_CERT" -noout -checkhost "$BUDJIT_HOST" 2>/dev/null)" || true
  if [[ "$match" != *"does match"* ]]; then
    STEP_FAIL_REASON="$MGR_CERT does not cover $BUDJIT_HOST. In Cloudflare (SSL/TLS > Origin Server) create one for $BUDJIT_DOMAIN and *.$BUDJIT_DOMAIN, install it and its key in /etc/ssl/cloudflare"
    if is_test; then log_warn "$STEP_FAIL_REASON"; STEP_FAIL_REASON=""; else return 1; fi
  fi
  local site previous=""
  site="$(_budjit_render_site)" || return 1
  if ! is_test && [[ -f "$BUDJIT_SITE" ]]; then previous="$(<"$BUDJIT_SITE")"; fi
  printf '%s\n' "$site" | write_file "$BUDJIT_SITE" 0644 root:root || return 1
  if ! run -- nginx -t; then
    # Leaving a bad file here would stop Apollo's own nginx from reloading.
    if [[ -n "$previous" ]]; then printf '%s\n' "$previous" | write_file "$BUDJIT_SITE" 0644 root:root --no-backup
    else run -- rm -f "$BUDJIT_SITE"; fi
    STEP_FAIL_REASON="nginx rejected the site, which was put back as it was"
    return 1
  fi
  run -- systemctl reload nginx || return 1
  is_test && return 0
  # The handshake comes before the country gate, so it works from this machine
  # and is what Cloudflare reports as 525 when it fails.
  local served; served="$(timeout 10 openssl s_client -connect 127.0.0.1:443 -servername "$BUDJIT_HOST" </dev/null 2>/dev/null \
    | openssl x509 -noout -checkhost "$BUDJIT_HOST" 2>/dev/null)" || true
  if [[ "$served" != *"does match"* ]]; then
    STEP_FAIL_REASON="nginx on 127.0.0.1:443 does not complete a TLS handshake for $BUDJIT_HOST (see /var/log/nginx/error.log)"
    return 1
  fi
  local code; code="$(curl -sk -m 10 -o /dev/null -w '%{http_code}' --resolve "$BUDJIT_HOST:443:127.0.0.1" "$BUDJIT_PUBLIC_URL/" || true)"
  # 000 is normal: the country gate also drops this machine's own requests.
  [[ "$code" == 5* ]] && { STEP_FAIL_REASON="nginx answers $code for $BUDJIT_HOST"; return 1; }
  log_ok "Site is installed."
}

# ── Status ──────────────────────────────────────────────────────────────────
_budjit_status() {
  ui_section "Budj.It"
  ui_kv "address" "$BUDJIT_PUBLIC_URL"
  ui_kv "image" "$(_budjit_running_image || echo "not deployed")"
  ui_kv "health" "$(probe budjit-health -- curl -sS -m 5 "http://127.0.0.1:$BUDJIT_PORT/api/v1/health" 2>/dev/null || echo "no answer on port $BUDJIT_PORT")"
  if _budjit_database_exists; then
    ui_kv "linked banks" "$(_budjit_query budjit-status-links budjit "SELECT count(*) || ' (' || count(*) FILTER (WHERE status = 'login_required') || ' need sign-in)' FROM connections")"
  fi
  _budjit_load_env || true
  ui_kv "newest backup" "$(_budjit_backup_state)"
  [[ -n "${BUDJIT_BACKUP_PUBLIC_KEY:-}" ]] || log_warn "BUDJIT_BACKUP_PUBLIC_KEY is not set: the next deploy will ask for it, and nothing can be backed up or migrated without it."
  local label path state
  while IFS='|' read -r label path state; do
    case "$state" in
      encrypted) ui_kv "$label" "$path: encrypted" ;;
      none) ui_kv "$label" "$path: NOT encrypted, unless the drive or cloud provider does it (invisible from here)" ;;
      *) ui_kv "$label" "$path: unknown, check by hand" ;;
    esac
  done < <(_budjit_disk_report)
  ui_kv "port $BUDJIT_PORT" "$(_budjit_firewall_state)"
  local sev message
  while IFS='|' read -r sev _ message; do
    [[ -n "$sev" && "$sev" != ok ]] && log_warn "$message"
  done < <(subapp_drift)
  return 0
}
_budjit_running_image() {
  local image; image="$(probe docker-svc-image-budjit -- docker service inspect --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' budjit_budjit 2>/dev/null)" || return 1
  printf '%s' "${image%%@*}"
}

# Read-only lines "SEVERITY|AREA|MESSAGE" for ./deploy.sh update.
subapp_drift() {
  local image; image="$(_budjit_running_image)" || { echo "info|budjit|not deployed (sudo ./deploy.sh subapp budjit deploy)"; return 0; }
  _budjit_context >/dev/null 2>&1 || { echo "warn|budjit|Apollo's database is not running on this node"; return 0; }
  probe budjit-health -- curl -fsS -m 5 -o /dev/null "http://127.0.0.1:$BUDJIT_PORT/api/v1/health" >/dev/null 2>&1 || echo "crit|budjit|not answering its health check"
  [[ "$(_budjit_render_site)" == "$(probe budjit-site -- cat "$BUDJIT_SITE" 2>/dev/null)" ]] || echo "warn|budjit|installed nginx site differs from the repository"
  local port; port="$(_budjit_firewall_state)"
  [[ "$port" != *OPEN* ]] || echo "warn|budjit|port $BUDJIT_PORT $port"
  _budjit_load_env 2>/dev/null || true
  local kept; kept="$(_budjit_service_secret token_encryption_old_keys)"
  if [[ -n "${BUDJIT_TOKEN_OLD_KEYS:-}" || ( -n "$kept" && "$kept" != "$(_budjit_secret_name token_encryption_old_keys $'\n')" ) ]]; then
    echo "warn|budjit|the encryption key is being replaced: run rotate-key until it succeeds, then rotate-key --finish"
  fi
  local head; head="$(_budjit_git rev-parse --short HEAD 2>/dev/null)"
  if [[ "${image##*:}" == "$head" ]]; then echo "ok|budjit|running $head"
  else echo "info|budjit|running ${image##*:}, the repository is at $head"; fi
}

# _budjit_user_command SCRIPT USER_ID QUESTION: runs in the app's own container,
# which has the settings and the secrets.
_budjit_user_command() {
  [[ "$2" =~ ^[0-9a-fA-F-]{36}$ ]] || { log_error "$1 needs the user's Keycloak ID"; return 2; }
  local app; app="$(_budjit_container budjit_budjit)"
  is_test && app="${app:-<budjit>}"
  [[ -n "$app" ]] || { log_error "Budj.It is not running on this node"; return 1; }
  ask_yn "$3" n || return 1
  run -- docker exec "$app" node "dist/$1.js" "$2"
}
