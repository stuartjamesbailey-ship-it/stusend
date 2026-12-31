package com.stusend.audio;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.os.Build;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Looks for a newer version on GitHub and installs it. Android itself checks that it was signed with the same key as this one. */
final class Updater {
  static final class Release { int build; String name, url; long size; }
  interface Progress { void at(int percent); }

  /** @return the newer version, or null if this is the newest */
  static Release latest(Context c) throws Exception {
    HttpURLConnection h = (HttpURLConnection) new URL(BuildConfig.RELEASES).openConnection();
    h.setConnectTimeout(15000); h.setReadTimeout(15000); h.setRequestProperty("Accept", "application/vnd.github+json");
    if (h.getResponseCode() != 200) return null;
    JSONObject r = new JSONObject(new String(Api.read(h.getInputStream()), StandardCharsets.UTF_8));
    Store.p(c).edit().putLong("looked", System.currentTimeMillis()).apply();
    String tag = r.getString("tag_name");                                 // audio-v12
    if (!tag.matches("audio-v\\d+")) return null;
    Release x = new Release(); x.build = Integer.parseInt(tag.substring(7)); x.name = "1." + x.build;
    if (x.build <= BuildConfig.VERSION_CODE) return null;
    JSONArray a = r.getJSONArray("assets");
    for (int i = 0; i < a.length(); i++) if (a.getJSONObject(i).getString("name").endsWith(".apk")) { x.url = a.getJSONObject(i).getString("browser_download_url"); x.size = a.getJSONObject(i).getLong("size"); return x; }
    return null;
  }

  static void install(Context c, Release r, Progress p) throws IOException {
    PackageInstaller in = c.getPackageManager().getPackageInstaller();
    PackageInstaller.SessionParams s = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
    s.setAppPackageName(c.getPackageName());
    if (Build.VERSION.SDK_INT >= 31) s.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);   // after the first time, Android may not need to ask
    int id = in.createSession(s);
    try (PackageInstaller.Session session = in.openSession(id)) {
      HttpURLConnection h = (HttpURLConnection) new URL(r.url).openConnection();
      h.setConnectTimeout(20000); h.setReadTimeout(60000);
      if (h.getResponseCode() != 200) throw new IOException("The new version couldn’t be downloaded.");
      try (InputStream i = h.getInputStream(); OutputStream o = session.openWrite("app", 0, r.size)) {
        byte[] b = new byte[65536]; long got = 0; int n;
        while ((n = i.read(b)) > 0) { o.write(b, 0, n); got += n; p.at((int) (got * 100 / Math.max(1, r.size))); }
        session.fsync(o);
      }
      int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
      session.commit(PendingIntent.getBroadcast(c, id, new Intent(c, InstallReceiver.class).setPackage(c.getPackageName()), flags).getIntentSender());
    }
  }
  private Updater() {}
}
