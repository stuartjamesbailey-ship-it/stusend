#!/bin/bash
# Fetches the app's signing key. It was made once by cloud-setup.sh; this can only read it.
set -euo pipefail
gcloud secrets versions access latest --secret stusend-audio-signing-key --project "$PROJECT" > "$RUNNER_TEMP/key.json" 2> "$RUNNER_TEMP/why" ||
  { echo "::error::The signing key couldn't be read. If cloud-setup.sh hasn't been run in Cloud Shell yet, that's why. $(head -c 300 "$RUNNER_TEMP/why" | tr '\n' ' ')"; exit 1; }
python3 - "$RUNNER_TEMP/key.json" "$RUNNER_TEMP/stusend.p12" <<'PY'
import base64, json, os, sys
k = json.load(open(sys.argv[1]))
print('::add-mask::' + k['password'])
open(sys.argv[2], 'wb').write(base64.b64decode(k['keystore']))
open(os.environ['GITHUB_ENV'], 'a').write(f"KEYSTORE={sys.argv[2]}\nKEYSTORE_PASSWORD={k['password']}\n")
PY
rm -f "$RUNNER_TEMP/key.json"
