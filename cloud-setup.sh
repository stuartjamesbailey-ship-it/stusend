#!/bin/bash
# Run once by the project's owner, in Cloud Shell. It switches on two Google services and makes the Android app's signing key.
# Safe to run again: it never replaces a key that's already there.
#   bash <(curl -s https://raw.githubusercontent.com/stuartjamesbailey-ship-it/stusend/main/cloud-setup.sh)
set -uo pipefail
P=stutrack-4a248; S=stusend-audio-signing-key; D=aquasmart-deploy@$P.iam.gserviceaccount.com
stop() { echo; echo "Stopped: $1"; exit 1; }

echo "1. Switching on cloud voices and the safe place for the key (up to a minute)"
gcloud services enable texttospeech.googleapis.com secretmanager.googleapis.com --project "$P" --quiet || stop "Google wouldn't switch them on. Are you signed in with the account that owns the project?"

echo "2. The app's signing key"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
for try in 1 2 3 4 5 6; do
  if E=$(gcloud secrets describe "$S" --project "$P" --quiet 2>&1); then echo "   Already made, so left alone"; break; fi
  if grep -q NOT_FOUND <<< "$E"; then
    openssl rand -hex 24 | tr -d '\n' > "$T/pw"
    openssl req -x509 -newkey rsa:4096 -nodes -sha256 -days 14600 -subj "/CN=StuSend Audio" -keyout "$T/key.pem" -out "$T/cert.pem" 2> /dev/null &&
    openssl pkcs12 -export -name stusend -inkey "$T/key.pem" -in "$T/cert.pem" -out "$T/key.p12" -passout "file:$T/pw" || stop "The key couldn't be made."
    python3 -c 'import base64,json,sys; t=sys.argv[1]; json.dump({"password":open(t+"/pw").read(),"keystore":base64.b64encode(open(t+"/key.p12","rb").read()).decode()}, open(t+"/key.json","w"))' "$T"
    gcloud secrets create "$S" --project "$P" --replication-policy automatic --data-file "$T/key.json" --quiet || stop "The key couldn't be saved."
    break
  fi
  [ "$try" = 6 ] && stop "$E"
  echo "   Waiting for Google to catch up"; sleep 15          # a service that's just been switched on takes a moment
done

echo "3. Letting the GitHub builds read that one key, and nothing else"
gcloud secrets add-iam-policy-binding "$S" --project "$P" --member "serviceAccount:$D" --role roles/secretmanager.secretAccessor --quiet > /dev/null || stop "That permission couldn't be given."
echo; echo "All done. You can close this."
