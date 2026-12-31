package com.stusend.audio;

import android.content.Context;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Talks to StuSend's server with the key this phone was given when it was connected. */
final class Api {
  static final class Problem extends IOException { final int code; Problem(int code, String m) { super(m); this.code = code; } }

  static JSONObject call(Context c, String action, JSONObject d) throws IOException {
    try {
      if (d == null) d = new JSONObject();
      d.put("action", action);
      HttpURLConnection h = (HttpURLConnection) new URL(BuildConfig.SITE + "/api/app").openConnection();
      h.setConnectTimeout(20000); h.setReadTimeout(130000);
      h.setRequestMethod("POST"); h.setDoOutput(true);
      h.setRequestProperty("Content-Type", "application/json");
      String key = Store.key(c);
      if (key != null) h.setRequestProperty("Authorization", "Bearer " + key);
      h.getOutputStream().write(d.toString().getBytes(StandardCharsets.UTF_8));
      int code = h.getResponseCode();
      String body = new String(read(code < 400 ? h.getInputStream() : h.getErrorStream()), StandardCharsets.UTF_8);
      JSONObject r;
      try { r = new JSONObject(body); } catch (JSONException e) { throw new Problem(code, "StuSend’s server gave an odd answer (" + code + ")."); }
      if (code >= 400) {
        if (code == 401) Store.forget(c);                              // disconnected from the website
        throw new Problem(code, r.optString("error", "StuSend’s server said no (" + code + ")."));
      }
      return r;
    } catch (JSONException e) { throw new IOException(e); }
  }

  static byte[] read(InputStream in) throws IOException {
    if (in == null) return new byte[0];
    try (InputStream i = in) {
      ByteArrayOutputStream o = new ByteArrayOutputStream(); byte[] b = new byte[65536]; int n;
      while ((n = i.read(b)) > 0) o.write(b, 0, n);
      return o.toByteArray();
    }
  }

  /** Something a person can read, whatever went wrong. */
  static String say(Throwable e) {
    if (e instanceof Problem) return e.getMessage();
    if (e instanceof java.net.UnknownHostException || e instanceof java.net.ConnectException) return "There’s no internet connection.";
    if (e instanceof java.net.SocketTimeoutException) return "StuSend took too long to answer.";
    String m = e.getMessage();
    return m == null || m.isEmpty() ? e.getClass().getSimpleName() : m;
  }
  private Api() {}
}
