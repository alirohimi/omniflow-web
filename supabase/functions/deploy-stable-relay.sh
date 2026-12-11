#!/usr/bin/env bash
# deploy-stable-relay.sh — one-shot deploy of the stable adacode-relay Edge Function.
#
# Steps:
#   1. Set the Supabase secret ADA_KEY (server-side held adaCode key).
#   2. Delete + recreate the adacode-relay function (Deno.serve version).
#   3. Verify the public URL answers an LLM round-trip.
#
# Usage:
#   SUPABASE_PAT=sbp_... bash supabase/functions/deploy-stable-relay.sh
set -uo pipefail

PAT="${SUPABASE_PAT:?SUPABASE_PAT required}"
REF="${REF:-tewaulkfcrakeyedxunj}"
API="https://api.supabase.com"
REPO="${REPO:-/opt/data/.gitfresh-omniflow2}"
FN="adacode-relay"
AUTH=(-H "Authorization: Bearer $PAT" -H "Content-Type: application/json")

echo "== 0) extract adaCode key from the Node relay =="
KEY=$(python3 -c "import re;print(re.search(r\"RELAY_ADA_KEY \|\| '([^']+)'\", open('$REPO/tools/adacode-relay-node.cjs').read()).group(1))")
echo "   key len=${#KEY} prefix=${KEY:0:5} suffix=${KEY: -4}"

echo "== 1) set Supabase secret ADA_KEY (payload is an ARRAY of {name,value}) =="
curl -s -o /tmp/sb-secrets-post.txt -w "   [HTTP %{http_code}]\n" --max-time 30 -X POST \
  "${AUTH[@]}" -d "[{\"name\":\"ADA_KEY\",\"value\":\"${KEY}\"}]" \
  "${API}/v1/projects/${REF}/secrets"
cat /tmp/sb-secrets-post.txt; echo

echo "== 2) delete + recreate function ${FN} =="
curl -s -o /dev/null -w "   delete -> [HTTP %{http_code}]\n" --max-time 25 -X DELETE \
  -H "Authorization: Bearer $PAT" "${API}/v1/projects/${REF}/functions/${FN}"
sleep 2
CREATE_JSON=$(python3 -c "
import json
body=open('$REPO/supabase/functions/$FN/index.ts').read()
print(json.dumps({'name':'$FN','slug':'$FN','body':body,'entrypoint':'index.ts','verify_jwt':False}))")
curl -s -o /tmp/sb-fn-create.txt -w "   create -> [HTTP %{http_code}]\n" --max-time 30 -X POST \
  "${AUTH[@]}" -d "$CREATE_JSON" "${API}/v1/projects/${REF}/functions"
cat /tmp/sb-fn-create.txt; echo

echo "== 3) wait for Edge Runtime to register, then probe =="
sleep 12
echo "   OPTIONS preflight:"
curl -s -o /dev/null -w "     [HTTP %{http_code} in %{time_total}s]\n" --max-time 20 -X OPTIONS \
  -H "Origin: https://alirohimi.github.io" -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: content-type,authorization" \
  "https://${REF}.functions.supabase.co/${FN}"
echo "   POST LLM round-trip:"
curl -s -o /tmp/sb-fn-probe.txt -w "     [HTTP %{http_code} in %{time_total}s]\n" --max-time 45 -X POST \
  -H "Content-Type: application/json" -H "Authorization: Bearer adacode-relay-key" \
  -d '{"model":"adacode-3.0-flash","messages":[{"role":"user","content":"ping"}],"max_tokens":5}' \
  "https://${REF}.functions.supabase.co/${FN}"
cat /tmp/sb-fn-probe.txt | head -c 500; echo
echo "== done =="
