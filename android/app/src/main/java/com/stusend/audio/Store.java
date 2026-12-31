package com.stusend.audio;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The little this app remembers: its key, what it has made lately, and a couple of settings. */
final class Store {
  static SharedPreferences p(Context c) { return c.getSharedPreferences("stusend", Context.MODE_PRIVATE); }
  static String key(Context c) { return p(c).getString("key", null); }
  static void connect(Context c, String key, String email) { p(c).edit().putString("key", key).putString("email", email).apply(); }
  static void forget(Context c) { p(c).edit().remove("key").remove("email").apply(); }
  static boolean auto(Context c) { return p(c).getBoolean("auto", true); }

  static JSONArray made(Context c) { try { return new JSONArray(p(c).getString("made", "[]")); } catch (JSONException e) { return new JSONArray(); } }
  static void addMade(Context c, String name, String uri, long ms, long bytes) {
    try {
      JSONArray was = made(c), now = new JSONArray();
      now.put(new JSONObject().put("name", name).put("uri", uri).put("ms", ms).put("bytes", bytes).put("at", System.currentTimeMillis()));
      for (int i = 0; i < was.length() && now.length() < 30; i++) now.put(was.get(i));
      p(c).edit().putString("made", now.toString()).apply();
    } catch (JSONException ignored) { }
  }
  private Store() {}
}
