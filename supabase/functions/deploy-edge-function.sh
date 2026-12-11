#!/usr/bin/env bash
# deploy-edge-function.sh - deploy a Supabase Edge Function via Management API
set -euo pipefail

PAT="${1:?Usage: deploy-edge-function.sh <sbp_...> <project-ref> <function-name> [entrypoint]}"
REF="${2:?Missing project ref}"
NAME="${3:?Missing function name}"
ENTRYPOINT="${4:-index.ts}"
API="https://api.supabase.com"
AUTH=(-H "Authorization: Bearer $PAT" -H "Content-Type: application/json")

REPO="/opt/data/.gitfresh-omniflow2"
BODY_FILE="${REPO}/supabase/functions/${NAME}/index.ts"
if [ ! -f "$BODY_FILE" ]; then echo "ERROR: source not found: $BODY_FILE" >&2; exit 1; fi

echo "==> 1) List existing functions (check if ${NAME} already exists)"
LIST=$(curl -s --max-time 30 "${AUTH[@]}" "${API}/v1/projects/${REF}/functions")
echo "$LIST" | head -c 500; echo

echo "==> 2) Build the create JSON (with body embedded, verify_jwt=false)"
CREATE_JSON=$(python3 - "$BODY_FILE" "$NAME" "$ENTRYPOINT" <<'PY'
import json, sys
body_path, name, entry = sys.argv[1], sys.argv[2], sys.argv[3]
body = open(body_path).read()
print(json.dumps({
    "name": name,
    "slug": name,
    "body": body,
    "entrypoint": entry,
    "verify_jwt": False,
}))
PY
)
# Safety: make sure the JSON is well-formed and the body is present.
echo "$CREATE_JSON" | python3 -c "import json,sys; d=json.load(sys.stdin); assert d.get('body'); assert d['verify_jwt'] is False; print('JSON OK, body len=', len(d['body']))" || { echo "BAD JSON"; exit 1; }

echo "==> 3) POST /v1/projects/${REF}/functions  (create or replace)"
CREATE_OUT=$(curl -sS -w "\n[HTTP %{http_code}]" --max-time 30 -X POST "${AUTH[@]}" \
  -d "$CREATE_JSON" "${API}/v1/projects/${REF}/functions" 2>&1)
echo "$CREATE_OUT"
HTTP_CODE=$(echo "$CREATE_OUT" | tail -1 | grep -oE '[0-9]{3}')
echo "create HTTP status: $HTTP_CODE"

if [ "$HTTP_CODE" != "200" ] && [ "$HTTP_CODE" != "201" ]; then
  echo "WARN: create returned $HTTP_CODE - trying PUT (update) path instead..."
  UPDATE_OUT=$(curl -sS -w "\n[HTTP %{http_code}]" --max-time 30 -X PUT "${AUTH[@]}" \
    -d "$CREATE_JSON" "${API}/v1/projects/${REF}/functions/${NAME}" 2>&1)
  echo "$UPDATE_OUT"
fi

echo "==> 4) Wait for Edge Runtime to warm, then probe the public URL"
sleep 5
PROBE=$(curl -sS -w "\n[HTTP %{http_code}]" --max-time 25 -X POST \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer adacode-relay-key" \
  -d '{"model":"adacode-3.0-flash","messages":[{"role":"user","content":"ping"}],"max_tokens":5}' \
  "https://${REF}.functions.supabase.co/${NAME}" 2>&1)
echo "$PROBE" | head -c 600; echo
echo "==> Done. Public relay URL: https://${REF}.functions.supabase.co/${NAME}"
