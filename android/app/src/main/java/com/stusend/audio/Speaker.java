package com.stusend.audio;

import android.content.Context;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.BufferedInputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** The phone's own voice, saving what it says to a file rather than speaking it. */
final class Speaker implements AutoCloseable {
  private final TextToSpeech tts;
  private final File temp;
  private volatile CountDownLatch done;
  private volatile int problem;
  private int count;

  Speaker(Context c) throws IOException, InterruptedException {
    CountDownLatch ready = new CountDownLatch(1);
    int[] status = {TextToSpeech.ERROR};
    tts = new TextToSpeech(c.getApplicationContext(), s -> { status[0] = s; ready.countDown(); });
    if (!ready.await(40, TimeUnit.SECONDS) || status[0] != TextToSpeech.SUCCESS) { tts.shutdown(); throw new IOException("Your phone’s text-to-speech didn’t start. Check it in Settings, Accessibility, Text-to-speech output."); }
    temp = new File(c.getCacheDir(), "say.wav");
    tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
      @Override public void onStart(String id) { }
      @Override public void onDone(String id) { finish(0); }
      @Override @Deprecated public void onError(String id) { finish(TextToSpeech.ERROR); }
      @Override public void onError(String id, int code) { finish(code == 0 ? TextToSpeech.ERROR : code); }
      @Override public void onStop(String id, boolean interrupted) { finish(TextToSpeech.ERROR); }
    });
  }
  private void finish(int code) { problem = code; CountDownLatch d = done; if (d != null) d.countDown(); }

  /** Every voice that's ready to use, for choosing on the website. */
  JSONArray voices() {
    JSONArray out = new JSONArray();
    Set<Voice> all = null;
    try { all = tts.getVoices(); } catch (RuntimeException ignored) { }
    if (all == null) return out;
    for (Voice v : all) {
      if (v.getName() == null || v.getLocale() == null || v.getName().endsWith("-language")) continue;
      if (v.getFeatures() != null && v.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED) && !v.isNetworkConnectionRequired()) continue;
      try { out.put(new JSONObject().put("name", v.getName()).put("locale", v.getLocale().toLanguageTag()).put("network", v.isNetworkConnectionRequired()).put("quality", v.getQuality())); } catch (JSONException ignored) { }
    }
    return out;
  }

  private void choose(String name, String locale, double speed) throws IOException {
    boolean set = false;
    if (!name.isEmpty()) {
      Set<Voice> all = tts.getVoices();
      if (all != null) for (Voice v : all) if (name.equals(v.getName())) { set = tts.setVoice(v) == TextToSpeech.SUCCESS; break; }
    }
    if (!set) {                                                          // no voice chosen, or it has gone from the phone: use the phone's own for that language
      int r = tts.setLanguage(Locale.forLanguageTag(locale));
      if (r < 0) throw new IOException("Your phone has no " + Locale.forLanguageTag(locale).getDisplayLanguage(Locale.UK) + " voice yet. Add one in Settings, Accessibility, Text-to-speech output, Install voice data.");
    }
    tts.setSpeechRate((float) speed);
  }

  /** Say something into the track. Long text goes in pieces, as Android takes about 4,000 characters at a time. */
  void say(Track track, String name, String locale, double speed, String text) throws IOException, InterruptedException {
    choose(name, locale, speed);
    for (String bit : pieces(text, Math.min(3000, TextToSpeech.getMaxSpeechInputLength() - 100))) {
      for (int attempt = 1; ; attempt++) {
        done = new CountDownLatch(1); problem = 0;
        if (tts.synthesizeToFile(bit, new Bundle(), temp, "s" + ++count) != TextToSpeech.SUCCESS) problem = TextToSpeech.ERROR;
        else if (!done.await(90 + bit.length() / 4, TimeUnit.SECONDS)) { problem = TextToSpeech.ERROR_NETWORK_TIMEOUT; tts.stop(); }
        if (problem == 0) break;
        if (attempt == 3) throw new IOException(problem == TextToSpeech.ERROR_NETWORK || problem == TextToSpeech.ERROR_NETWORK_TIMEOUT ? "The voice you chose needs the internet, and it couldn’t be reached."
          : problem == TextToSpeech.ERROR_NOT_INSTALLED_YET ? "The voice you chose is still downloading to your phone. Try again in a few minutes." : "Your phone’s voice stopped working (error " + problem + ").");
        Thread.sleep(1500L * attempt);
      }
      addWav(track, temp);
    }
    if (!temp.delete()) temp.deleteOnExit();
  }

  static List<String> pieces(String text, int max) {
    List<String> out = new ArrayList<>();
    StringBuilder cur = new StringBuilder();
    for (String s : text.split("(?<=[.!?…\\n])\\s+")) {
      while (s.length() > max) { int cut = s.lastIndexOf(' ', max); if (cut < max / 2) cut = max; if (cur.length() > 0) { out.add(cur.toString()); cur.setLength(0); } out.add(s.substring(0, cut)); s = s.substring(cut).trim(); }
      if (cur.length() + s.length() + 1 > max) { out.add(cur.toString()); cur.setLength(0); }
      if (cur.length() > 0) cur.append(' ');
      cur.append(s);
    }
    if (cur.toString().trim().length() > 0) out.add(cur.toString());
    return out;
  }

  /** Copy a WAV file's sound into the track, changing it to 24 kHz mono if it isn't already. */
  static void addWav(Track track, File f) throws IOException {
    try (DataInputStream in = new DataInputStream(new BufferedInputStream(new FileInputStream(f), 1 << 16))) {
      byte[] id = new byte[4];
      in.readFully(id); if (id[0] != 'R') throw new IOException("Your phone’s voice made a file StuSend can’t read.");
      skip(in, 8);
      int rate = Mp3.RATE, channels = 1, bits = 16;
      while (true) {
        in.readFully(id); long len = le32(in) & 0xffffffffL; String name = new String(id, "ISO-8859-1");
        if (name.equals("fmt ")) { skip(in, 2); channels = le16(in); rate = le32(in); skip(in, 6); bits = le16(in); skip(in, len - 16); }
        else if (name.equals("data")) break;
        else skip(in, len + (len & 1));
      }
      if (bits != 16 || channels < 1 || rate < 4000) throw new IOException("Your phone’s voice makes a kind of sound StuSend can’t use (" + bits + " bit).");
      byte[] raw = new byte[channels * 2 * 8192]; short[] mono = new short[8192], out = new short[(int) (8192L * Mp3.RATE / rate) + 4];
      double pos = 0, step = (double) rate / Mp3.RATE; short last = 0; int n;
      while ((n = fill(in, raw)) > 0) {
        int m = n / (channels * 2);
        for (int i = 0; i < m; i++) { int sum = 0; for (int ch = 0; ch < channels; ch++) { int k = (i * channels + ch) * 2; sum += (short) (raw[k] & 0xff | raw[k + 1] << 8); } mono[i] = (short) (sum / channels); }
        if (rate == Mp3.RATE) { track.pcm(mono, m); continue; }
        int o = 0;                                                       // in between two samples, take a bit of each; position -1 is the last one of the batch before
        for (; pos < m; pos += step) { int i = (int) Math.floor(pos); double t = pos - i; short a = i == 0 ? last : mono[i - 1], b = mono[i]; out[o++] = (short) (a + (b - a) * t); if (o == out.length) { track.pcm(out, o); o = 0; } }
        pos -= m; last = m > 0 ? mono[m - 1] : last;
        track.pcm(out, o);
      }
    }
  }
  private static int fill(DataInputStream in, byte[] b) throws IOException { int n = 0, r; while (n < b.length && (r = in.read(b, n, b.length - n)) > 0) n += r; return n; }
  private static void skip(DataInputStream in, long n) throws IOException { while (n > 0) { int k = in.skipBytes((int) Math.min(n, 1 << 20)); if (k <= 0) { if (in.read() < 0) throw new EOFException(); k = 1; } n -= k; } }
  private static int le16(DataInputStream in) throws IOException { int a = in.readUnsignedByte(); return a | in.readUnsignedByte() << 8; }
  private static int le32(DataInputStream in) throws IOException { int a = le16(in); return a | le16(in) << 16; }

  void stop() { tts.stop(); }
  @Override public void close() { tts.stop(); tts.shutdown(); }
}
