# shellcheck shell=bash
# Budj.It as an Apollo SFS sub-application.
#
# Sourced by apollo-sfs/scripts/deploy/lib/subapp.sh, which finds this file in
# repositories beside apollo-sfs and calls subapp_run. It uses that deploy
# script's helpers (run, probe, write_file, ask, log_*), so --test works here too.
# Everything is Budj.It's own: a stack, a database on db-app, a Keycloak client,
# an nginx site and a DNS record. Nothing in Apollo's stack or API changes.
SUBAPP_NAME=budjit
SUBAPP_TITLE="Budj.It (budgeting, budjit.<domain>)"

BUDJIT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUDJIT_ENV="$BUDJIT_ROOT/deploy/.env"
BUDJIT_SITE=/etc/nginx/conf.d/budjit.conf
BUDJIT_BACKUPS=/var/backups/budjit
BUDJIT_PORT=8090

_budjit_usage() {
  cat >&2 <<'USAGE'
Usage: sudo ./deploy.sh subapp budjit COMMAND      (add --test to change nothing)

  deploy            Everything: settings, database, Keycloak client, image, DNS, nginx.
                    Safe to repeat; run it after a manager handover too.
  release           Back up, migrate, build and roll out the current code
  migrate           Back up and apply the database migrations only
  status            What is running, and whether anything is out of date
  backup            Dump the database to /var/backups/budjit
  purge-user ID     Unlink a deleted Apollo user's banks and erase their data
USAGE
}

subapp_run() {
  local cmd="${1:-}"; shift || true
  [[ -n "$cmd" ]] || select_one cmd "$SUBAPP_TITLE" --default deploy \
    deploy="deploy  — set up or update everything" release="release — build and roll out the current code" \
    status="status  — what is running" backup="backup  — dump the database" help="help    — all commands"
  case "$cmd" in
    deploy) _budjit_steps _budjit_context _budjit_env _budjit_database _budjit_keycloak _budjit_release _budjit_dns _budjit_nginx || return 1
            if is_test; then log_ok "Test walk finished; nothing was changed."; else log_ok "Budj.It is live at $BUDJIT_PUBLIC_URL"; fi ;;
    release) _budjit_steps _budjit_context _budjit_env _budjit_database _budjit_release ;;
    migrate) _budjit_steps _budjit_context _budjit_env _budjit_database ;;
    backup) _budjit_steps _budjit_context _budjit_backup ;;
    status) _budjit_context && _budjit_status ;;
    purge-user) _budjit_context && _budjit_purge "${1:-}" ;;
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

_budjit_env() {
  ui_section "Budj.It settings ($BUDJIT_ENV)"
  local file; file="$(live_file_path "$BUDJIT_ENV")"
  if [[ -f "$file" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$file"
    set +a
  fi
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

  if ((${#add[@]})); then
    {
      if [[ -f "$file" ]]; then cat "$file"
      else echo "# Budj.It secrets. Back this file up: without BUDJIT_TOKEN_KEY every bank must be linked again."; fi
      for name in "${add[@]}"; do printf '%s=%s\n' "$name" "$(_mgr_quote "${!name}")"; done
    } | write_file "$BUDJIT_ENV" 0600 "$REPO_OWNER:$REPO_GROUP" --env || return 1
  fi
  # Plaid issues one secret per environment. In sandbox use BUDJIT_PLAID_SANDBOX_SECRET
  # when it is set, so the production secret can stay in BUDJIT_PLAID_SECRET.
  if [[ "$BUDJIT_PLAID_ENV" == sandbox && -n "${BUDJIT_PLAID_SANDBOX_SECRET:-}" ]]; then
    redact_add "$BUDJIT_PLAID_SANDBOX_SECRET"
    BUDJIT_PLAID_SECRET="$BUDJIT_PLAID_SANDBOX_SECRET"
  fi
  BUDJIT_DB_PASSWORD_URL="$(printf '%s' "$BUDJIT_DB_PASSWORD" | python3 -I -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.stdin.read(), safe=""))')"
  export BUDJIT_DB_PASSWORD_URL BUDJIT_KEYCLOAK_SECRET BUDJIT_TOKEN_KEY BUDJIT_REQUIRED_ROLE \
    BUDJIT_PLAID_CLIENT_ID BUDJIT_PLAID_SECRET BUDJIT_PLAID_ENV BUDJIT_PLAID_LIVE_REFRESH HANDOFF_BUDJIT_SECRET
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

_budjit_backup() {
  _budjit_database_exists || { STEP_FAIL_REASON="there is no budjit database yet"; return 1; }
  local file; file="$BUDJIT_BACKUPS/budjit-$(date +%Y%m%d-%H%M%S).dump"
  if is_test; then log_test "would dump the budjit database to $file"; return 0; fi
  ensure_dir "$BUDJIT_BACKUPS" 0700 root:root || return 1
  if ! (umask 077; docker exec "$BUDJIT_DB_CONTAINER" pg_dump -Fc -U "$POSTGRES_APP_USER" budjit >"$file"); then
    rm -f "$file"; STEP_FAIL_REASON="the backup failed"; return 1
  fi
  log_ok "Backup: $file"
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
  SECRET="$BUDJIT_KEYCLOAK_SECRET" URL="$BUDJIT_PUBLIC_URL" CREATE="$([[ -n "$id" ]] || echo 1)" python3 -I -c '
import json, os
client = {
    "clientId": "budjit", "name": "Budj.It", "protocol": "openid-connect", "enabled": True,
    "publicClient": False, "clientAuthenticatorType": "client-secret", "secret": os.environ["SECRET"],
    # Its own login form (password grant), and social sign-in (code + PKCE).
    "directAccessGrantsEnabled": True, "standardFlowEnabled": True,
    "implicitFlowEnabled": False, "serviceAccountsEnabled": False,
    "redirectUris": [os.environ["URL"] + "/api/v1/auth/callback"], "webOrigins": [],
    "attributes": {"pkce.code.challenge.method": "S256", "access.token.lifespan": "1800", "use.refresh.tokens": "true"},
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
  log_ok "Client is ready."
}

# ── Image and stack ─────────────────────────────────────────────────────────
_budjit_release() {
  ui_section "Build and roll out"
  local tag; tag="$(_budjit_git rev-parse --short HEAD 2>/dev/null)" || { STEP_FAIL_REASON="$BUDJIT_ROOT is not a git repository"; return 1; }
  if [[ -n "$(_budjit_git status --porcelain 2>/dev/null)" ]]; then
    tag+="-$(date +%Y%m%d%H%M%S)"
    log_warn "Budj.It has uncommitted changes; tagging this build $tag."
  fi
  export BUDJIT_TAG="$tag"
  _rel_ensure_builder || return 1
  run -- docker buildx build --platform linux/amd64 -t "$REGISTRY/budjit:$tag" --push "$BUDJIT_ROOT" || { STEP_FAIL_REASON="the image build failed"; return 1; }
  run -- docker stack deploy --resolve-image always -c "$BUDJIT_ROOT/deploy/docker-stack.yml" budjit >&2 || return 1
  is_test && return 0
  log_info "Waiting for the new version to report healthy…"
  local i
  for ((i = 0; i < 40; i++)); do
    if docker ps -f name=budjit_budjit -f health=healthy --format '{{.Image}}' | grep -q ":$tag\(@\|$\)"; then
      log_ok "Budj.It $tag is running."; return 0
    fi
    sleep 3
  done
  docker service ps --no-trunc budjit_budjit 2>&1 | head -n 5 >&2
  docker service logs --tail 30 budjit_budjit >&2 2>&1 || true
  STEP_FAIL_REASON="version $tag did not become healthy (Swarm goes back to the previous one, if any)"
  return 1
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
  local sev area message
  while IFS='|' read -r sev area message; do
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
  local head; head="$(_budjit_git rev-parse --short HEAD 2>/dev/null)"
  if [[ "${image##*:}" == "$head" ]]; then echo "ok|budjit|running $head"
  else echo "info|budjit|running ${image##*:}, the repository is at $head"; fi
}

_budjit_purge() {
  [[ "$1" =~ ^[0-9a-fA-F-]{36}$ ]] || { log_error "purge-user needs the user's Keycloak ID"; return 2; }
  local app; app="$(_budjit_container budjit_budjit)"
  is_test && app="${app:-<budjit>}"
  [[ -n "$app" ]] || { log_error "Budj.It is not running on this node"; return 1; }
  ask_yn "Unlink all banks of $1 and erase their Budj.It data? This cannot be undone." n || return 1
  run -- docker exec "$app" node dist/purge-user.js "$1"
}
