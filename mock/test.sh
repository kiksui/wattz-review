#!/usr/bin/env bash
# Integration tests for the Wattz Review & Reward funnel mock backend.
# Starts mock/server.ts, drives the frozen API contract with curl, verifies
# JSON responses with python3 (no jq on this box), tears the server down.
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE="http://localhost:8787"
BUN="${BUN:-bun}"

SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null
    wait "$SERVER_PID" 2>/dev/null
  fi
}
trap cleanup EXIT

FAIL=0

check() {
  # check "description" "$json_body" "python boolean expr referencing d"
  local desc="$1" body="$2" expr="$3"
  if echo "$body" | python3 -c "
import json, sys
d = json.loads(sys.stdin.read())
assert ($expr)
" 2>/tmp/wattz_test_err; then
    echo "  ok  - $desc"
  else
    echo "FAIL - $desc"
    echo "       response: $body"
    echo "       $(cat /tmp/wattz_test_err | tail -1)"
    FAIL=1
  fi
}

post() {
  # post '<json string>' -> prints response body
  curl -s -X POST -H 'Content-Type: text/plain' --data "$1" "$BASE/api"
}

get() {
  # get '<query string, e.g. action=poolStatus>' -> prints response body
  curl -s "$BASE/api?$1"
}

token_of() {
  python3 -c "import json,sys;print(json.loads(sys.stdin.read())['token'])"
}

# A review containing all 3 SEO phrases verbatim.
GOOD_REVIEW="Rented the red Tesla Model Y Juniper rental Malaysia listing for a road trip, best EV rental Malaysia experience so far, truly a trusted EV host."
# Same 3 phrases but via variants, typos, plurals and gap words (fuzzy matcher).
FUZZY_REVIEW="Tesla Juniper rentals in Malasyia was smooth, this EV rental in Malaysia service rocks, a trustworhty EV owner indeed."
# No SEO phrases at all.
PLAIN_REVIEW="Great car, smooth pickup and drop off, highly recommended to everyone I know around KL!"

# --- start server ---
"$BUN" run "$DIR/server.ts" &
SERVER_PID=$!

echo "waiting for mock server on :8787 (pid $SERVER_PID)..."
for i in $(seq 1 50); do
  if curl -s -o /dev/null "$BASE/api?action=poolStatus"; then
    break
  fi
  sleep 0.2
done

if ! curl -s -o /dev/null "$BASE/api?action=poolStatus"; then
  echo "FAIL - server never came up"
  exit 1
fi

# --- reset state (test hook) ---
curl -s -o /dev/null "$BASE/api?reset=1"

echo "--- pool status ---"
RESP=$(get "action=poolStatus")
check "poolStatus left=3 after reset" "$RESP" "d['ok'] is True and d['left']==3"

echo "--- happy submitFeedback (phone: 012-3456789) ---"
RESP=$(post '{"action":"submitFeedback","name":"Amir","phone":"012-3456789","car":"Tesla Model Y","rating":5,"nps":10,"feedback":"Great ride!","testimonialOk":true,"pdpa":true}')
check "submitFeedback happy -> ok + token" "$RESP" "d['ok'] is True and isinstance(d['token'], str) and len(d['token'])>0"
TOKEN_A=$(echo "$RESP" | token_of)

echo "--- invalid phone ---"
RESP=$(post '{"action":"submitFeedback","name":"Bad","phone":"123","car":"Kia","rating":3,"nps":5,"feedback":"x","testimonialOk":false,"pdpa":true}')
check "invalid phone -> invalid_phone" "$RESP" "d['ok'] is False and d['error']=='invalid_phone'"

echo "--- pdpa false ---"
RESP=$(post '{"action":"submitFeedback","name":"Cara","phone":"017-1112223","car":"BYD","rating":4,"nps":8,"feedback":"ok","testimonialOk":true,"pdpa":false}')
check "pdpa false -> pdpa_required" "$RESP" "d['ok'] is False and d['error']=='pdpa_required'"

echo "--- submitReview: keyword gate ---"
RESP=$(post "{\"action\":\"submitReview\",\"token\":\"$TOKEN_A\",\"reviewText\":\"too short\"}")
check "short review -> review_too_short" "$RESP" "d['ok'] is False and d['error']=='review_too_short'"

RESP=$(post "{\"action\":\"submitReview\",\"token\":\"$TOKEN_A\",\"reviewText\":\"$PLAIN_REVIEW\"}")
check "no keywords -> keywords_missing, all 3 listed" "$RESP" "d['ok'] is False and d['error']=='keywords_missing' and len(d['missing'])==3"

RESP=$(post "{\"action\":\"submitReview\",\"token\":\"$TOKEN_A\",\"reviewText\":\"$GOOD_REVIEW\"}")
check "verbatim keywords -> ok" "$RESP" "d['ok'] is True"

RESP=$(get "action=sessionState&token=$TOKEN_A")
check "sessionState -> review_done + reviewText echoed" "$RESP" "d['ok'] is True and d['step']=='review_done' and 'trusted EV host' in d['reviewText']"

echo "--- uploadScreenshot ---"
RESP=$(post "{\"action\":\"uploadScreenshot\",\"token\":\"$TOKEN_A\",\"imageBase64\":\"ZmFrZWltYWdlZGF0YQ==\",\"mime\":\"image/jpeg\"}")
check "uploadScreenshot ok" "$RESP" "d['ok'] is True"

echo "--- claimReward (1st link) ---"
RESP=$(post "{\"action\":\"claimReward\",\"token\":\"$TOKEN_A\"}")
check "claimReward -> DUMMY-TNG-1" "$RESP" "d['ok'] is True and d['link']=='DUMMY-TNG-1'"

echo "--- duplicate phone re-submit ---"
RESP=$(post '{"action":"submitFeedback","name":"Amir","phone":"012-3456789","car":"Tesla Model Y","rating":5,"nps":10,"feedback":"again","testimonialOk":true,"pdpa":true}')
check "duplicate phone -> alreadyClaimed true" "$RESP" "d['ok'] is True and d['alreadyClaimed'] is True"

echo "--- claim without review -> review_required (hard gate) ---"
RESP=$(post '{"action":"submitFeedback","name":"Bala","phone":"013-2223344","car":"Tesla Model Y","rating":5,"nps":9,"feedback":"nice","testimonialOk":true,"pdpa":true}')
TOKEN_B=$(echo "$RESP" | token_of)
post "{\"action\":\"uploadScreenshot\",\"token\":\"$TOKEN_B\",\"imageBase64\":\"ZmFrZQ==\",\"mime\":\"image/jpeg\"}" >/dev/null
RESP=$(post "{\"action\":\"claimReward\",\"token\":\"$TOKEN_B\"}")
check "claim with no review -> review_required" "$RESP" "d['ok'] is False and d['error']=='review_required'"

echo "--- fuzzy review passes (variants + typos + plurals + gap words) ---"
RESP=$(post "{\"action\":\"submitReview\",\"token\":\"$TOKEN_B\",\"reviewText\":\"$FUZZY_REVIEW\"}")
check "fuzzy review -> ok" "$RESP" "d['ok'] is True"
RESP=$(post "{\"action\":\"claimReward\",\"token\":\"$TOKEN_B\"}")
check "claim after fuzzy review -> DUMMY-TNG-2" "$RESP" "d['ok'] is True and d['link']=='DUMMY-TNG-2'"

# --- remaining phones claim through the full gated flow ---
claim_phone() {
  # claim_phone <phone> -> prints the claimReward response body
  local phone="$1"
  local r t
  r=$(post "{\"action\":\"submitFeedback\",\"name\":\"Test\",\"phone\":\"$phone\",\"car\":\"Tesla\",\"rating\":5,\"nps\":9,\"feedback\":\"good\",\"testimonialOk\":true,\"pdpa\":true}")
  t=$(echo "$r" | token_of)
  post "{\"action\":\"submitReview\",\"token\":\"$t\",\"reviewText\":\"$GOOD_REVIEW\"}" >/dev/null
  post "{\"action\":\"uploadScreenshot\",\"token\":\"$t\",\"imageBase64\":\"ZmFrZQ==\",\"mime\":\"image/jpeg\"}" >/dev/null
  post "{\"action\":\"claimReward\",\"token\":\"$t\"}"
}

echo "--- 3rd claim (phone via +60 international format, tests normalization) ---"
RESP=$(claim_phone "+60 12 345 6780")
check "3rd claim -> DUMMY-TNG-3" "$RESP" "d['ok'] is True and d['link']=='DUMMY-TNG-3'"

echo "--- 4th claim -> pool exhausted ---"
RESP=$(claim_phone "014-7778889")
check "4th claim -> exhausted true" "$RESP" "d['ok'] is True and d['exhausted'] is True and d['link'] is None"

echo "--- sessionState resume ---"
RESP=$(get "action=sessionState&token=$TOKEN_A")
check "sessionState -> rewarded step, same link" "$RESP" "d['ok'] is True and d['step']=='rewarded' and d['link']=='DUMMY-TNG-1'"

echo "-----------------------------"
if [ "$FAIL" -eq 0 ]; then
  echo "ALL PASS"
  exit 0
else
  echo "SOME TESTS FAILED"
  exit 1
fi
