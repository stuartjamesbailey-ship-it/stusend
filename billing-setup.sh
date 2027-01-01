#!/bin/bash
# Run once by the project's owner, in Cloud Shell. It makes a place for Google to put each day's billing figures, and lets StuSend read them,
# so Settings can show Google's own count of characters. Safe to run again: it only adds what's missing.
#   bash <(curl -s https://raw.githubusercontent.com/stuartjamesbailey-ship-it/stusend/main/billing-setup.sh)
set -uo pipefail
P=stutrack-4a248; DATA=billing_export
stop() { echo; echo "Stopped: $1"; exit 1; }

echo "1. Switching on BigQuery, where Google puts the figures (up to a minute)"
gcloud services enable bigquery.googleapis.com --project "$P" --quiet || stop "Google wouldn't switch it on. Are you signed in with the account that owns the project?"

echo "2. Making a place for them, and letting StuSend read it"
SA=$(gcloud functions describe stusend-audio --v2 --region europe-west2 --project "$P" --format 'value(serviceConfig.serviceAccountEmail)' 2> /dev/null)
[ -n "$SA" ] || stop "StuSend's own account couldn't be found."
TOKEN=$(gcloud auth print-access-token) SA=$SA P=$P DATA=$DATA API=${API:-https://bigquery.googleapis.com} python3 - <<'PY' || stop "Google wouldn't make it."
import json, os, time, urllib.error, urllib.request
e = os.environ; base = f"{e['API']}/bigquery/v2/projects/{e['P']}/datasets"
def ask(method, url, body=None):
    r = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body else None, headers={'Authorization': 'Bearer ' + e['TOKEN'], 'Content-Type': 'application/json'})
    return json.load(urllib.request.urlopen(r, timeout=60))
for n in range(8):
    try:
        try: d = ask('GET', f"{base}/{e['DATA']}"); print('   Already made, so kept')
        except urllib.error.HTTPError as x:
            if x.code != 404: raise
            # the whole of the EU, not one place in it: Google then fills in last month's figures as well
            d = ask('POST', base, {'datasetReference': {'projectId': e['P'], 'datasetId': e['DATA']}, 'location': 'EU', 'description': "Google's billing figures, read by StuSend"}); print('   Made')
        if not any(a.get('userByEmail') == e['SA'] for a in d.get('access', [])):
            ask('PATCH', f"{base}/{e['DATA']}", {'access': d.get('access', []) + [{'role': 'READER', 'userByEmail': e['SA']}]})
        break
    except urllib.error.HTTPError as x:
        why = x.read().decode()[:300]
        if n == 7 or x.code not in (403, 404, 429, 500, 503): print('  ', x.code, why); raise SystemExit(1)
        print('   Waiting for Google to catch up'); time.sleep(float(e.get('WAIT', 12)))       # a service that's just been switched on takes a moment
PY
gcloud projects add-iam-policy-binding "$P" --member "serviceAccount:$SA" --role roles/bigquery.jobUser --condition None --quiet > /dev/null || stop "StuSend couldn't be allowed to ask BigQuery questions."

A=$(gcloud billing projects describe "$P" --format 'value(billingAccountName)' 2> /dev/null); A=${A#billingAccounts/}
N=$(gcloud billing accounts describe "$A" --format 'value(displayName)' 2> /dev/null)
echo
echo "That's this part done. Now switch the export on, which Google only lets you do by hand:"
echo "  1. Open  https://console.cloud.google.com/billing/export"
echo "  2. If it asks which billing account, choose  ${N:-the one StuSend uses}${A:+  ($A)}"
echo "  3. Click Enable standard export. Project: $P. Dataset: $DATA. Then Save."
