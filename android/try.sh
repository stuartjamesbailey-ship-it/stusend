#!/bin/bash
# Runs the app on the emulator from end to end: connect it, queue a quick page and a mixed book, make them, and check the files.
set -uo pipefail
cd "$(dirname "$0")/.."
PKG=com.stusend.audio.dev; SITE=http://localhost:5050
fail() { echo "::error::$1"; adb logcat -d -s StuSend:V AndroidRuntime:E TextToSpeech:W | grep -v 'at android\.\|at java\.\|at com.android' | tail -40; shot fail; exit 1; }
shot() { adb exec-out screencap -p > "/tmp/$1.png"; echo "SHOT $1 $(ffmpeg -v error -y -i "/tmp/$1.png" -vf scale=360:-1 -q:v 6 "/tmp/$1.jpg" && base64 -w0 "/tmp/$1.jpg")"; }
# taps whatever on the screen says exactly this
tap() {
  for i in $(seq 10); do
    adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1
    XY=$(adb shell cat /sdcard/ui.xml | python3 -c 'import re,sys; s=sys.stdin.read(); m=[n for n in re.findall(r"<node [^>]*>",s) if ("text=\"%s\"" % sys.argv[1]).lower() in n.lower()]; b=[int(x) for x in re.findall(r"\d+", re.search(r"bounds=\"([^\"]*)",m[-1]).group(1))] if m else []; print((b[0]+b[2])//2,(b[1]+b[3])//2) if b else None' "$1")
    [ "$XY" != None ] && [ -n "$XY" ] && { adb shell input tap $XY; return 0; }; sleep 2
  done; return 1
}
fn() { curl -s "$SITE/fn/stusend-$1" -d "$2"; }
NEW_APK=/tmp/new.apk node test/local.js > /tmp/local.log 2>&1 &
for i in $(seq 30); do curl -s "$SITE/" > /dev/null && break; sleep 1; done

echo "Voices: $(adb shell settings get secure tts_default_synth) / $(adb shell pm list packages | grep -i tts | tr '\n' ' ')"
adb install -r /tmp/old.apk || fail "It wouldn't install"
adb shell pm grant $PKG android.permission.POST_NOTIFICATIONS
adb shell settings put global hide_error_dialogs 1
adb logcat -c
adb shell am start -W -n $PKG/com.stusend.audio.MainActivity > /dev/null; sleep 6; shot start

CODE=$(fn audio '{"action":"pair"}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["code"])')
adb shell "am start -W -a android.intent.action.VIEW -d 'stusend://connect?code=$CODE' $PKG" > /dev/null
for i in $(seq 40); do N=$(fn audio '{"action":"settings"}' | python3 -c 'import json,sys; d=json.load(sys.stdin)["data"]; print(len(d["phoneVoices"]) if d["app"] and d["app"]["version"] else -1)'); [ "$N" -ge 0 ] && break; sleep 2; done
[ "$N" -ge 0 ] || fail "It didn't connect"
echo "Connected, with $N voices"
fn audio '{"action":"settings"}' | python3 -c 'import json,sys; v=json.load(sys.stdin)["data"]["phoneVoices"]; print("English:", [x["name"] for x in v if x["locale"].startswith("en")][:12])'
sleep 2; shot connected

# its one setting is kept by StuSend as well
kept() { fn audio '{"action":"settings"}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["appSettings"].get("auto"))'; }
for WANT in False True; do
  tap "Start as soon as I open the app" || fail "No switch to tap"
  for i in $(seq 10); do K=$(kept); [ "$K" = $WANT ] && break; sleep 1; done; [ "$K" = $WANT ] || fail "StuSend wasn't told about the switch (it has $K, not $WANT)"
done
echo "StuSend keeps the app's setting"

# a quick page, and the book from test/local.js with a mixture of voices (English only, as the emulator may have nothing else)
fn audio '{"action":"saveSettings","settings":{"languages":[{"code":"en","locale":"en-US"}]}}' > /dev/null
PAGE=$(fn books '{"action":"home"}' | python3 -c 'import json,sys; print([p["id"] for p in json.load(sys.stdin)["data"]["pages"] if "night train" in p["title"]][0])')
BOOK=$(fn books '{"action":"home"}' | python3 -c 'import json,sys; print([b["id"] for b in json.load(sys.stdin)["data"]["books"] if "Puglia" in b["title"]][0])')
fn books "{\"action\":\"arrange\",\"bookId\":\"$BOOK\",\"chapters\":[{\"id\":\"c1\",\"title\":\"Getting around\"},{\"id\":\"c2\",\"title\":\"Useful Italian\",\"voice\":\"cloud:en-GB-Chirp3-HD-Puck\"}],\"pages\":$(fn books "{\"action\":\"open\",\"bookId\":\"$BOOK\"}" | python3 -c 'import json,sys; print(json.dumps([{"id":p["id"],"chapterId":p["chapterId"]} for p in json.load(sys.stdin)["data"]["pages"]]))')}" > /dev/null
fn books "{\"action\":\"set\",\"bookId\":\"$BOOK\",\"audio\":{\"source\":\"mixed\"}}" > /dev/null
fn audio "{\"action\":\"queue\",\"kind\":\"quick\",\"pageId\":\"$PAGE\"}"; echo
fn audio "{\"action\":\"queue\",\"kind\":\"book\",\"bookId\":\"$BOOK\"}"; echo
T0=$(date +%s)
adb shell "am start -W -a android.intent.action.VIEW -d 'stusend://make' $PKG" > /dev/null
sleep 5; shot making; adb shell input keyevent 26          # and turn the screen off while it works
for i in $(seq 90); do S=$(fn audio '{"action":"jobs"}' | python3 -c 'import json,sys; j=json.load(sys.stdin)["data"]; print(" ".join(x["status"] for x in j), [x["error"] for x in j if x["error"]] or "")'); case "$S" in "done done"*) break;; *failed*) echo "$S"; fail "Making it failed";; esac; sleep 3; done
echo "Jobs: $S after $(( $(date +%s) - T0 )) seconds, with the screen off"
[[ "$S" == "done done"* ]] || fail "It didn't finish"
adb shell input keyevent 26; adb shell input keyevent 82; sleep 1
adb shell am start -W -n $PKG/com.stusend.audio.MainActivity > /dev/null; sleep 3; shot finished

adb shell ls -l /sdcard/Download/StuSend
rm -rf /tmp/made; adb pull /sdcard/Download/StuSend /tmp/made > /dev/null
for f in /tmp/made/*.mp3; do
  echo "== $(basename "$f")"
  ffprobe -v error -show_chapters -show_entries format=duration:format_tags=title:stream=sample_rate,bit_rate -of compact=nk=0 "$f"
  ffmpeg -v error -i "$f" -f null - 2>&1 | head -5
  ffmpeg -i "$f" -af volumedetect -f null - 2>&1 | grep -E 'mean_volume|max_volume'
  python3 - "$f" <<'PY' || fail "$(basename "$f") isn't right"
import subprocess, sys
f = sys.argv[1]
d = float(subprocess.run(['ffprobe','-v','error','-show_entries','format=duration','-of','csv=p=0',f],capture_output=True,text=True).stdout)
v = subprocess.run(['ffmpeg','-i',f,'-af','volumedetect','-f','null','-'],capture_output=True,text=True).stderr
loud = float(v.split('max_volume:')[1].split()[0])
c = subprocess.run(['ffprobe','-v','error','-show_chapters','-of','compact',f],capture_output=True,text=True).stdout.count('chapter|')
assert d > 10, f'only {d} seconds'; assert loud > -30, f'silent ({loud} dB)'; assert ('Puglia' in f) == (c == 3), f'{c} chapters'
PY
done
ls /tmp/made/*.mp3 | wc -l | grep -qx 2 || fail "There should be two files"
fn books '{"action":"home"}' | python3 -c 'import json,sys; d=json.load(sys.stdin)["data"]; assert any(p["madeAt"] for p in d["pages"]) and any(b["lastMadeAt"] for b in d["books"]); print("The website knows they are made")' || fail "The website wasn't told"

echo "Its own update button"
adb shell appops set $PKG REQUEST_INSTALL_PACKAGES allow
adb shell am start -W -n $PKG/com.stusend.audio.MainActivity > /dev/null; sleep 2
tap "Look for a new version" || fail "No button to look for a new version"; sleep 3; shot update
tap "Update" || fail "No new version was offered"; sleep 5; shot confirm
for i in $(seq 12); do V=$(adb shell dumpsys package $PKG | grep -m1 versionName | tr -d ' \r'); [ "$V" = versionName=1.2 ] && break; tap "Update"; sleep 4; done
[ "$V" = versionName=1.2 ] || fail "It didn't update ($V)"
adb shell am start -W -n $PKG/com.stusend.audio.MainActivity > /dev/null; sleep 4; shot updated
adb shell uiautomator dump /sdcard/ui.xml > /dev/null; adb shell cat /sdcard/ui.xml | grep -q "Disconnect this phone" || fail "It forgot its connection when it updated"
echo "Updated to $V, still connected"

echo "The real build, signed with a throwaway key"
adb logcat -c; adb install -r /tmp/release.apk || fail "The real build wouldn't install"
adb shell am start -W -n com.stusend.audio/.MainActivity > /dev/null; sleep 6; shot release
adb shell uiautomator dump /sdcard/ui.xml > /dev/null; adb shell cat /sdcard/ui.xml | grep -q "Connect to StuSend" || fail "The real build didn't open"
echo "It opens"

echo "Light and dark, following the phone"
# the colour behind everything, a little way in from the left edge and halfway down
behind() { adb exec-out screencap -p > /tmp/c.png; ffmpeg -v error -y -i /tmp/c.png -vf "crop=2:2:8:in_h/2" -frames:v 1 -f rawvideo -pix_fmt rgb24 - | od -An -tu1 -N3 | tr -s ' '; }
open_app() { adb shell am start -W -n com.stusend.audio/.MainActivity > /dev/null; sleep 4; }
adb shell cmd uimode night no; open_app; L=$(behind); adb shell cmd uimode night yes; sleep 4; open_app; D=$(behind); shot dark; adb shell cmd uimode night no; sleep 4; open_app; A=$(behind)
echo "Light:$L  dark:$D  light again:$A"
python3 - "$L" "$D" "$A" <<'PY' || fail "The colours don't follow the phone"
import sys
l, d, a = [sum(map(int, x.split())) / 3 for x in sys.argv[1:4]]
assert l > 200 and d < 60 and a > 200, (l, d, a)
PY
adb shell uiautomator dump /sdcard/ui.xml > /dev/null; adb shell cat /sdcard/ui.xml | grep -q "Connect to StuSend" || fail "It didn't survive the change"
