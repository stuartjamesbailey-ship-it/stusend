#!/bin/bash
# Fetches the app's signing key from Secret Manager, making it the very first time.
set -euo pipefail
NAME=stusend-audio-signing-key
OUT="$RUNNER_TEMP/stusend.jks"
gcloud services enable secretmanager.googleapis.com --project "$PROJECT" || echo "::warning::Couldn't switch on Secret Manager from here"
if ERR=$(gcloud secrets describe "$NAME" --project "$PROJECT" 2>&1 >/dev/null); then
  echo "Using the existing key"
elif grep -q NOT_FOUND <<< "$ERR"; then
  echo "Making the key, once"
  PW=$(openssl rand -hex 24)
  keytool -genkeypair -keystore "$OUT" -storetype PKCS12 -storepass "$PW" -keypass "$PW" -alias stusend -keyalg RSA -keysize 4096 -validity 14600 -dname "CN=StuSend Audio"
  python3 -c "import base64,json,sys; print(json.dumps({'password':sys.argv[2],'keystore':base64.b64encode(open(sys.argv[1],'rb').read()).decode()}))" "$OUT" "$PW" | gcloud secrets create "$NAME" --project "$PROJECT" --replication-policy automatic --data-file=-
else
  echo "::error::Couldn't look for the signing key: $(head -c 400 <<< "$ERR")"; exit 1
fi
gcloud secrets versions access latest --secret "$NAME" --project "$PROJECT" > "$RUNNER_TEMP/key.json"
python3 - "$RUNNER_TEMP/key.json" "$OUT" <<'PY'
import base64, json, os, sys
k = json.load(open(sys.argv[1]))
open(sys.argv[2], 'wb').write(base64.b64decode(k['keystore']))
print('::add-mask::' + k['password'])
open(os.environ['GITHUB_ENV'], 'a').write(f"KEYSTORE={sys.argv[2]}\nKEYSTORE_PASSWORD={k['password']}\n")
PY
rm -f "$RUNNER_TEMP/key.json"
