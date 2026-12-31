package com.stusend.audio;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;

/** Turns one queued job into MP3 files in Downloads. The website has already decided which voice reads what; this just does it. */
final class Maker {
  interface Progress { void at(int percent); boolean stopped(); }
  static final class Stopped extends IOException { }

  private final Context c;
  private final Speaker speaker;
  private final Progress progress;
  Maker(Context c, Speaker speaker, Progress progress) { this.c = c; this.speaker = speaker; this.progress = progress; }

  /** @return the names of the files made */
  List<String> make(String jobId) throws IOException, JSONException, InterruptedException {
    JSONObject script = Api.call(c, "script", new JSONObject().put("id", jobId));
    JSONArray files = script.getJSONArray("files");
    long total = 1, done = 0;
    for (int f = 0; f < files.length(); f++) { JSONArray it = files.getJSONObject(f).getJSONArray("items"); for (int i = 0; i < it.length(); i++) total += it.getJSONObject(i).getString("text").length(); }
    List<String> names = new ArrayList<>();
    for (int f = 0; f < files.length(); f++) {
      JSONObject file = files.getJSONObject(f);
      JSONArray items = file.getJSONArray("items");
      long[] starts = new long[items.length()];
      File body = new File(c.getCacheDir(), "making.mp3");
      long ms;
      try (Track track = new Track(new BufferedOutputStream(new FileOutputStream(body), 1 << 16))) {
        for (int i = 0; i < items.length(); ) {
          if (progress.stopped()) throw new Stopped();
          JSONObject it = items.getJSONObject(i);
          if (it.getString("engine").equals("cloud")) {
            // neighbouring cloud paragraphs are asked for together
            JSONArray batch = new JSONArray(); int first = i, chars = 0;
            while (i < items.length() && batch.length() < 20) {
              JSONObject n = items.getJSONObject(i); int len = n.getString("text").length();
              if (!n.getString("engine").equals("cloud") || (batch.length() > 0 && chars + len > 2500)) break;
              batch.put(new JSONObject().put("name", n.getString("name")).put("text", n.getString("text")).put("speed", n.getDouble("speed")).put("gap", n.getDouble("gap")));
              chars += len; i++;
            }
            long at = track.ms();
            JSONObject r = cloud(jobId, batch);
            JSONArray s = r.getJSONArray("starts");
            for (int k = 0; k < batch.length(); k++) starts[first + k] = at + s.getLong(k);
            track.mp3(Base64.decode(r.getString("mp3"), Base64.DEFAULT));
            done += chars;
          } else {
            starts[i] = track.ms();
            speaker.say(track, it.getString("name"), it.getString("locale"), it.getDouble("speed"), it.getString("text"));
            track.silence(it.getDouble("gap"));
            done += it.getString("text").length(); i++;
          }
          progress.at((int) (done * 100 / total));
        }
        track.close();
        ms = track.ms();
      }
      List<Id3.Chapter> chapters = new ArrayList<>();
      JSONArray marks = file.getJSONArray("marks");
      for (int m = 0; m < marks.length(); m++) { int at = marks.getJSONObject(m).getInt("at"); chapters.add(new Id3.Chapter(marks.getJSONObject(m).getString("title"), at < starts.length ? starts[at] : ms)); }
      names.add(save(file.getString("name"), Id3.tag(file.getString("title"), script.getString("title"), chapters, ms, LocalDate.now().getYear()), body, ms));
      if (!body.delete()) body.deleteOnExit();
    }
    return names;
  }

  /** Cloud pieces are kept on the phone for a week, so trying again doesn't use the allowance twice for the same words. */
  private JSONObject cloud(String jobId, JSONArray items) throws IOException, JSONException {
    File dir = new File(c.getCacheDir(), "cloud");
    if (!dir.exists() && !dir.mkdirs()) throw new IOException("There’s no room on the phone.");
    File[] old = dir.listFiles();
    if (old != null) for (File o : old) if (o.lastModified() < System.currentTimeMillis() - 7 * 86400000L) o.delete();
    File f = new File(dir, hash(items.toString()));
    if (f.exists()) { try (InputStream in = new FileInputStream(f)) { return new JSONObject(new String(Api.read(in), StandardCharsets.UTF_8)); } catch (JSONException e) { f.delete(); } }
    JSONObject r = Api.call(c, "speak", new JSONObject().put("id", jobId).put("items", items));
    try (OutputStream o = new FileOutputStream(f)) { o.write(r.toString().getBytes(StandardCharsets.UTF_8)); }
    return r;
  }
  private static String hash(String s) throws IOException {
    try { StringBuilder b = new StringBuilder(); for (byte x : MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8))) b.append(String.format("%02x", x)); return b.toString(); }
    catch (java.security.NoSuchAlgorithmException e) { throw new IOException(e); }
  }

  /** Into Downloads, in a StuSend folder. */
  private String save(String title, byte[] tag, File body, long ms) throws IOException {
    String name = title.replaceAll("[\\\\/:*?\"<>|#%&{}$!'@+`=\\p{Cntrl}]+", " ").replaceAll("\\s+", " ").trim();
    if (name.length() > 90) name = name.substring(0, 90).trim();
    if (name.isEmpty()) name = "Audio";
    ContentResolver r = c.getContentResolver();
    ContentValues v = new ContentValues();
    v.put(MediaStore.MediaColumns.DISPLAY_NAME, name + ".mp3");
    v.put(MediaStore.MediaColumns.MIME_TYPE, "audio/mpeg");
    v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/StuSend");
    v.put(MediaStore.MediaColumns.IS_PENDING, 1);
    Uri uri = r.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
    if (uri == null) throw new IOException("The phone wouldn’t let StuSend save the file.");
    try (OutputStream o = r.openOutputStream(uri); InputStream in = new FileInputStream(body)) {
      if (o == null) throw new IOException("The phone wouldn’t let StuSend save the file.");
      o.write(tag); byte[] b = new byte[65536]; int n; while ((n = in.read(b)) > 0) o.write(b, 0, n);
    } catch (IOException e) { r.delete(uri, null, null); throw e; }
    v.clear(); v.put(MediaStore.MediaColumns.IS_PENDING, 0); r.update(uri, v, null, null);
    Store.addMade(c, name + ".mp3", uri.toString(), ms, tag.length + body.length());
    return name + ".mp3";
  }
}
