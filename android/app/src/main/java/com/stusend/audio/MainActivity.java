package com.stusend.audio;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;

/** The one screen: connect, what's waiting, what's been made, and new versions. Everything else is done on the website. */
public class MainActivity extends Activity {
  // light or dark, whichever the phone is set to; Android starts this screen again if that changes. The same colours as the website
  private int INK, MUTED, ACCENT, CARD, LINE, SOFT, ON, WRONG, NEWS, NEWS_LINE, NEWS_INK;
  private void colours() {
    boolean dark = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    INK = dark ? 0xffebe5d8 : 0xff1f2a2e; MUTED = dark ? 0xffa8a396 : 0xff5e5d56; ACCENT = dark ? 0xffe8965a : 0xffb9560f; CARD = dark ? 0xff1e2324 : 0xfffffdf8;
    LINE = dark ? 0xff363d3f : 0xffe3dccb; SOFT = dark ? 0xff2f3637 : 0xffe8e1d1; ON = dark ? 0xff17130f : 0xffffffff; WRONG = dark ? 0xfff2a093 : 0xff9b2a1f;
    NEWS = dark ? 0xff38291c : 0xfffbe9da; NEWS_LINE = dark ? 0xff5c4128 : 0xffeecfb4; NEWS_INK = dark ? 0xfff1bd94 : 0xff7a3e10;
  }
  private LinearLayout page;
  private JSONArray jobs;
  private String message;
  private boolean loading, asking;
  private Updater.Release update;
  private int updating = -1;

  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    colours();
    Note.channels(this);
    ScrollView s = new ScrollView(this);
    s.setFillViewport(true);
    page = new LinearLayout(this); page.setOrientation(LinearLayout.VERTICAL); page.setPadding(dp(16), dp(12), dp(16), dp(28));
    s.addView(page);
    // keep clear of the clock, the navigation bar and the keyboard
    s.setOnApplyWindowInsetsListener((v, in) -> {
      if (Build.VERSION.SDK_INT >= 30) { android.graphics.Insets i = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime()); v.setPadding(i.left, i.top, i.right, i.bottom); }
      else v.setPadding(0, in.getSystemWindowInsetTop(), 0, in.getSystemWindowInsetBottom());
      return in;
    });
    setContentView(s);
    CheckService.plan(this);
    draw();
    if (b == null) follow(getIntent());
    lookForUpdate(false);
  }
  @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); follow(i); }
  @Override protected void onResume() { super.onResume(); MakeService.watcher = this::changed; if (Store.key(this) != null) refresh(false); }
  @Override protected void onPause() { super.onPause(); MakeService.watcher = null; }

  private boolean wasRunning;
  private void changed() { boolean ended = wasRunning && !MakeService.running; wasRunning = MakeService.running; if (ended) refresh(false); draw(); }

  /** A link from the website: connect with a code, or make what's waiting. */
  private void follow(Intent i) {
    Uri u = i == null || !Intent.ACTION_VIEW.equals(i.getAction()) ? null : i.getData();
    if (u == null || !"stusend".equals(u.getScheme())) return;
    if ("connect".equals(u.getHost())) connect(u.getQueryParameter("code"));
    else if ("make".equals(u.getHost()) && Store.key(this) != null) { asking = true; refresh(true); }
  }

  private interface Work { void run() throws Exception; }
  private void background(Work w, Runnable then) {
    new Thread(() -> {
      try { w.run(); message = null; } catch (Exception e) { android.util.Log.w("StuSend", "screen", e); message = Api.say(e); }
      runOnUiThread(() -> { if (then != null) then.run(); draw(); });
    }).start();
  }

  private void connect(String code) {
    if (code == null || code.trim().isEmpty()) return;
    loading = true; draw();
    background(() -> {
      JSONObject r = Api.call(this, "pair", new JSONObject().put("code", code.trim()).put("device", device()));
      Store.connect(this, r.getString("key"), r.optString("email"));
      hello();
    }, () -> { loading = false; if (Store.key(this) != null) { askToNotify(); refresh(false); } });
  }
  private static String device() { String m = Build.MODEL == null ? "Your phone" : Build.MODEL; return m; }
  /** Tell StuSend which voices this phone has, and get the queue back. */
  private void hello() throws Exception {
    JSONObject d = new JSONObject().put("device", device()).put("version", BuildConfig.VERSION_NAME);
    try (Speaker s = new Speaker(this)) { d.put("voices", s.voices()); }
    JSONObject r = Api.call(this, "hello", d.put("settings", Store.settings(this)));
    Store.restore(this, r.optJSONObject("settings")); jobs = r.getJSONArray("jobs");
  }
  private void askToNotify() { if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1); }

  private boolean greeted;
  private void refresh(boolean make) {
    background(() -> { if (!greeted) { hello(); greeted = true; } else jobs = Api.call(this, "jobs", null).getJSONArray("jobs"); }, () -> {
      if (jobs != null && !MakeService.running && ((make || asking) ? jobs.length() > 0 : Store.auto(this) && count("queued") > 0)) startMaking();
      asking = false;
    });
  }
  private int count(String status) { int n = 0; if (jobs != null) for (int i = 0; i < jobs.length(); i++) if (status.equals(jobs.optJSONObject(i).optString("status"))) n++; return n; }
  private void startMaking() { askToNotify(); MakeService.start(this); }

  /* ---------- new versions ---------- */
  private void lookForUpdate(boolean say) {
    new Thread(() -> {
      try { Updater.Release r = Updater.latest(this); runOnUiThread(() -> { update = r; if (r == null && say) message = "You have the newest version."; draw(); }); }
      catch (Exception e) { if (say) runOnUiThread(() -> { message = Api.say(e); draw(); }); }
    }).start();
  }
  private void installUpdate() {
    if (!getPackageManager().canRequestPackageInstalls()) {
      new AlertDialog.Builder(this).setTitle("One thing first").setMessage("Android needs your permission for StuSend Audio to install its own new versions. Switch on “Allow from this source”, then come back and tap Update again.\n\nIf Android won’t let you because of Advanced Protection, update from your computer with the cable, the same way you installed it.")
        .setPositiveButton("Open settings", (d, w) -> startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())))).setNegativeButton("Not now", null).show();
      return;
    }
    updating = 0; draw();
    background(() -> Updater.install(this, update, pc -> { if (pc != updating) { updating = pc; runOnUiThread(this::draw); } }), () -> updating = -1);
  }

  /* ---------- drawing ---------- */
  private void draw() {
    View focus = getCurrentFocus();
    if (focus instanceof EditText && ((EditText) focus).length() > 0) return;   // don't pull the box out from under someone typing a code
    page.removeAllViews();
    LinearLayout top = row(); TextView h = text("StuSend Audio", 24, INK, true); top.addView(h, new LinearLayout.LayoutParams(0, -2, 1)); top.addView(text(BuildConfig.VERSION_NAME, 13, MUTED, false)); page.addView(top);

    if (update != null) {
      LinearLayout c = card(); c.setBackground(box(NEWS, NEWS_LINE));
      c.addView(text("There’s a new version (" + update.name + ")", 16, NEWS_INK, true));
      if (updating >= 0) c.addView(bar(updating)); else c.addView(button("Update", true, v -> installUpdate()));
    }
    if (message != null) { LinearLayout c = card(); c.addView(text(message, 15, message.startsWith("You have") ? INK : WRONG, false)); }

    if (Store.key(this) == null) {
      LinearLayout c = card();
      c.addView(text("Connect to StuSend", 18, INK, true));
      c.addView(text("Open StuSend on this phone, go to Settings, then Android app, and tap Connect. It will bring you back here. Or type the code it shows:", 15, MUTED, false));
      EditText e = new EditText(this); e.setHint("Code"); e.setTextSize(20); e.setLetterSpacing(.08f); e.setSingleLine(); e.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
      c.addView(e);
      Button b = button(loading ? "Connecting…" : "Connect", true, v -> { String code = e.getText().toString(); e.setText(""); e.clearFocus(); connect(code); }); b.setEnabled(!loading); c.addView(b);
      c.addView(button("Open StuSend", false, v -> web("/#app")));
    } else { waiting(); made(); options(); }
  }

  private void waiting() {
    LinearLayout c = card();
    if (MakeService.running) {
      c.addView(text("Making", 13, MUTED, true));
      c.addView(text(MakeService.now == null ? "Getting ready…" : MakeService.now, 18, INK, true));
      c.addView(bar(MakeService.percent));
      c.addView(text("This carries on with the screen off, so you can leave it.", 14, MUTED, false));
      c.addView(button("Stop", false, v -> startService(new Intent(this, MakeService.class).setAction("stop"))));
      return;
    }
    if (MakeService.wrong != null) c.addView(text(MakeService.wrong, 15, WRONG, false));
    int n = jobs == null ? 0 : jobs.length();
    c.addView(text(jobs == null ? "Looking for things to make…" : n == 0 ? "Nothing waiting" : n == 1 ? "1 thing waiting" : n + " things waiting", 18, INK, true));
    if (jobs != null && n == 0) c.addView(text("Choose Quick audio on a page in StuSend, or Make on my phone in an audio book, and it will turn up here.", 15, MUTED, false));
    for (int i = 0; i < n; i++) {
      JSONObject j = jobs.optJSONObject(i); String id = j.optString("id"), err = j.optString("error", "");
      LinearLayout r = row(); LinearLayout t = column();
      t.addView(text(j.optString("title"), 16, INK, false));
      if ("failed".equals(j.optString("status"))) t.addView(text("Didn’t work last time: " + err, 13, WRONG, false));
      else t.addView(text(j.optString("kind").equals("book") ? "Audio book" : "Quick audio", 13, MUTED, false));
      r.addView(t, new LinearLayout.LayoutParams(0, -2, 1));
      Button x = small("Cancel", v -> background(() -> { Api.call(this, "cancel", new JSONObject().put("id", id)); jobs = Api.call(this, "jobs", null).getJSONArray("jobs"); }, null)); r.addView(x);
      c.addView(line()); c.addView(r);
    }
    if (n > 0) c.addView(button(n == 1 ? "Make it" : "Make them", true, v -> startMaking()));
  }

  private void made() {
    JSONArray m = Store.made(this); if (m.length() == 0) return;
    LinearLayout c = card();
    c.addView(text("Made on this phone", 18, INK, true));
    c.addView(text("They’re in Downloads, in the StuSend folder. In Pocket Casts, add them from Profile, then Files.", 14, MUTED, false));
    for (int i = 0; i < Math.min(8, m.length()); i++) {
      JSONObject f = m.optJSONObject(i); Uri u = Uri.parse(f.optString("uri")); long min = Math.max(1, Math.round(f.optLong("ms") / 60000.0));
      c.addView(line());
      c.addView(text(f.optString("name"), 16, INK, false));
      c.addView(text((min < 60 ? min + " min" : min / 60 + " hr " + min % 60 + " min") + " · " + String.format(java.util.Locale.UK, "%.1f MB", f.optLong("bytes") / 1048576.0), 13, MUTED, false));
      LinearLayout r = row();
      r.addView(small("Play", v -> send(new Intent(Intent.ACTION_VIEW).setDataAndType(u, "audio/mpeg"), u, null)));
      r.addView(small("Share", v -> send(new Intent(Intent.ACTION_SEND).setType("audio/mpeg").putExtra(Intent.EXTRA_STREAM, u), u, "Send it to")));
      c.addView(r);
    }
  }
  private void send(Intent i, Uri u, String chooser) {
    i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION); i.setClipData(ClipData.newRawUri("", u));
    try { startActivity(chooser == null ? i : Intent.createChooser(i, chooser)); } catch (ActivityNotFoundException e) { message = "No app on this phone can open that."; draw(); }
  }

  private void options() {
    LinearLayout c = card();
    Switch s = new Switch(this); s.setText("Start as soon as I open the app"); s.setTextSize(16); s.setTextColor(INK); s.setChecked(Store.auto(this)); s.setMinHeight(dp(48));
    s.setOnCheckedChangeListener((v, on) -> {
      Store.auto(this, on);
      // StuSend keeps a copy. If it can't be reached now, it gets one the next time the app opens
      new Thread(() -> { try { Api.call(this, "settings", new JSONObject().put("settings", Store.settings(this))); } catch (Exception e) { android.util.Log.w("StuSend", "settings", e); } }).start();
    }); c.addView(s);
    c.addView(line());
    c.addView(button("Open StuSend", false, v -> web("/")));
    c.addView(button("Look for a new version", false, v -> lookForUpdate(true)));
    c.addView(button("Disconnect this phone", false, v -> new AlertDialog.Builder(this).setTitle("Disconnect?").setMessage("This phone won’t be able to collect anything from StuSend until you connect it again. Files you’ve made stay where they are.")
      .setPositiveButton("Disconnect", (d, w) -> background(() -> { try { Api.call(this, "forget", null); } finally { Store.forget(this); jobs = null; greeted = false; } }, null)).setNegativeButton("Cancel", null).show()));
  }
  private void web(String path) { try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.SITE + path))); } catch (ActivityNotFoundException e) { message = "There’s no web browser on this phone."; draw(); } }

  private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }
  private GradientDrawable box(int fill, int stroke) { GradientDrawable g = new GradientDrawable(); g.setColor(fill); g.setCornerRadius(dp(14)); g.setStroke(Math.max(1, dp(1)), stroke); return g; }
  private LinearLayout card() { LinearLayout c = column(); c.setBackground(box(CARD, LINE)); c.setPadding(dp(16), dp(14), dp(16), dp(16)); LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2); p.topMargin = dp(12); page.addView(c, p); return c; }
  private LinearLayout column() { LinearLayout c = new LinearLayout(this); c.setOrientation(LinearLayout.VERTICAL); return c; }
  private LinearLayout row() { LinearLayout r = new LinearLayout(this); r.setGravity(Gravity.CENTER_VERTICAL); return r; }
  private TextView text(String s, int size, int colour, boolean bold) { TextView t = new TextView(this); t.setText(s); t.setTextSize(size); t.setTextColor(colour); t.setPadding(0, dp(3), 0, dp(3)); t.setLineSpacing(0, 1.12f); if (bold) t.setTypeface(Typeface.DEFAULT, Typeface.BOLD); return t; }
  private View line() { View v = new View(this); v.setBackgroundColor(LINE); LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, Math.max(1, dp(1))); p.setMargins(0, dp(9), 0, dp(7)); v.setLayoutParams(p); return v; }
  private ProgressBar bar(int pc) { ProgressBar b = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal); b.setMax(100); b.setProgress(pc); b.setIndeterminate(pc == 0); LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2); p.setMargins(0, dp(8), 0, dp(6)); b.setLayoutParams(p); return b; }
  private Button button(String s, boolean main, View.OnClickListener l) {
    Button b = new Button(this); b.setText(s); b.setAllCaps(false); b.setTextSize(16); b.setTypeface(Typeface.DEFAULT, Typeface.BOLD); b.setTextColor(main ? ON : INK); b.setBackground(box(main ? ACCENT : SOFT, main ? ACCENT : SOFT)); b.setStateListAnimator(null); b.setMinHeight(dp(50));
    LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, ViewGroup.LayoutParams.WRAP_CONTENT); p.topMargin = dp(10); b.setLayoutParams(p); b.setOnClickListener(l); return b;
  }
  private Button small(String s, View.OnClickListener l) { Button b = button(s, false, l); b.setTextSize(14); b.setMinHeight(dp(44)); b.setMinimumHeight(dp(44)); b.setPadding(dp(16), 0, dp(16), 0); LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-2, -2); p.setMargins(0, dp(6), dp(8), 0); b.setLayoutParams(p); return b; }
}
