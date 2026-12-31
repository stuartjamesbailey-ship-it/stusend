package com.stusend.audio;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Works through the queue. It's a foreground service, so it carries on with the screen off or while you use something else. */
public class MakeService extends Service {
  // what the screen shows
  static volatile boolean running; static volatile String now, last, wrong; static volatile int percent;
  static volatile Runnable watcher;
  private static final Handler main = new Handler(Looper.getMainLooper());
  static void tell() { Runnable w = watcher; if (w != null) main.post(w); }

  private volatile boolean stop;
  private Speaker speaker;
  private PowerManager.WakeLock wake;

  static void start(Context c) { c.startForegroundService(new Intent(c, MakeService.class)); }

  @Override public IBinder onBind(Intent i) { return null; }
  @Override public int onStartCommand(Intent i, int flags, int id) {
    if (i != null && "stop".equals(i.getAction())) { stop = true; if (speaker != null) speaker.stop(); if (!running) stopSelf(); return START_NOT_STICKY; }
    Note.channels(this);
    Notification n = note("Getting ready…", 0);
    if (Build.VERSION.SDK_INT >= 35) startForeground(Note.MAKING, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING);
    else startForeground(Note.MAKING, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
    if (running) return START_NOT_STICKY;
    running = true; stop = false; wrong = null; last = null; now = null; percent = 0; tell();
    wake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "stusend:making");
    wake.acquire(6 * 3600 * 1000L);
    Note.clear(this, Note.WAITING);
    new Thread(this::work, "making").start();
    return START_NOT_STICKY;
  }
  // Android gives this kind of work six hours a day
  @Override public void onTimeout(int startId, int type) { stop = true; wrong = "Android only allows six hours of this a day. Open the app tomorrow to carry on."; finish(); }

  private Notification note(String text, int pc) {
    PendingIntent stopper = PendingIntent.getService(this, 9, new Intent(this, MakeService.class).setAction("stop"), PendingIntent.FLAG_IMMUTABLE);
    return Note.build(this, "making", now == null ? "Making audio" : now, text, null).setOngoing(true).setOnlyAlertOnce(true).setProgress(100, pc, pc == 0)
      .addAction(new Notification.Action.Builder(null, "Stop", stopper).build()).build();
  }

  private void work() {
    List<String> made = new ArrayList<>();
    Set<String> tried = new HashSet<>();
    try {
      speaker = new Speaker(this);
      while (!stop) {
        // look again after each one, in case something has been added or cancelled
        JSONArray jobs = Api.call(this, "jobs", null).getJSONArray("jobs");
        JSONObject job = null;
        for (int i = jobs.length() - 1; i >= 0; i--) { JSONObject j = jobs.getJSONObject(i); if (!tried.contains(j.getString("id"))) { job = j; break; } }   // oldest first
        if (job == null) break;
        String id = job.getString("id"); tried.add(id);
        now = job.getString("title"); percent = 0; tell();
        Api.call(this, "status", new JSONObject().put("id", id).put("status", "making"));
        try {
          int[] shown = {-1};
          List<String> names = new Maker(this, speaker, new Maker.Progress() {
            @Override public void at(int pc) { percent = pc; tell(); if (pc != shown[0]) { shown[0] = pc; getSystemService(NotificationManager.class).notify(Note.MAKING, note(pc + "%", pc)); } }
            @Override public boolean stopped() { return stop; }
          }).make(id);
          made.addAll(names);
          Api.call(this, "status", new JSONObject().put("id", id).put("status", "done"));
        } catch (Exception e) {
          boolean s = stop || e instanceof Maker.Stopped;
          if (!s) { android.util.Log.e("StuSend", "making", e); wrong = "“" + now + "” didn’t work. " + Api.say(e); }
          try { Api.call(this, "status", new JSONObject().put("id", id).put("status", s ? "queued" : "failed").put("error", Api.say(e))); } catch (Exception ignored) { }
          if (e instanceof Api.Problem && ((Api.Problem) e).code == 401) break;
        }
        tell();
      }
    } catch (Exception e) { android.util.Log.e("StuSend", "queue", e); if (!stop) wrong = Api.say(e); }
    if (!made.isEmpty()) { last = String.join(", ", made); Note.show(this, Note.READY, made.size() == 1 ? "Your audio is ready" : made.size() + " files are ready", last + "\nIn Downloads, in the StuSend folder.", null); }
    else if (wrong != null) Note.show(this, Note.READY, "StuSend couldn’t make that", wrong, null);
    finish();
  }
  private synchronized void finish() {
    if (speaker != null) { speaker.close(); speaker = null; }
    if (wake != null && wake.isHeld()) wake.release();
    running = false; now = null; tell();
    stopForeground(STOP_FOREGROUND_REMOVE); stopSelf();
  }
}
