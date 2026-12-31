package com.stusend.audio;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import org.json.JSONArray;
import org.json.JSONObject;

/** Every half hour or so, looks for anything waiting to be made and, once a day, for a new version of this app. */
public class CheckService extends JobService {
  static void plan(Context c) {
    JobScheduler s = c.getSystemService(JobScheduler.class);
    if (s.getPendingJob(7) != null) return;
    s.schedule(new JobInfo.Builder(7, new ComponentName(c, CheckService.class)).setPeriodic(30 * 60 * 1000L).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).build());
  }
  @Override public boolean onStartJob(JobParameters p) {
    new Thread(() -> {
      try {
        if (Store.key(this) != null && !MakeService.running) {
          JSONArray jobs = Api.call(this, "jobs", null).getJSONArray("jobs");
          StringBuilder ids = new StringBuilder(), titles = new StringBuilder(); int n = 0;
          for (int i = 0; i < jobs.length(); i++) { JSONObject j = jobs.getJSONObject(i); if (!j.getString("status").equals("queued")) continue; n++; ids.append(j.getString("id")); if (titles.length() > 0) titles.append(", "); titles.append(j.getString("title")); }
          if (n > 0 && !ids.toString().equals(Store.p(this).getString("told", ""))) { Note.show(this, Note.WAITING, n == 1 ? "Audio waiting to be made" : n + " things waiting to be made", titles + "\nTap to make " + (n == 1 ? "it." : "them."), "stusend://make"); Store.p(this).edit().putString("told", ids.toString()).apply(); }
        }
        if (Store.p(this).getLong("looked", 0) < System.currentTimeMillis() - 86400000L) {
          Updater.Release r = Updater.latest(this);
          if (r != null && r.build != Store.p(this).getInt("toldBuild", 0)) { Note.show(this, Note.UPDATE, "New version of StuSend Audio", "Version " + r.name + " is ready. Tap to install it.", null); Store.p(this).edit().putInt("toldBuild", r.build).apply(); }
        }
      } catch (Exception ignored) { }                                     // it will look again in half an hour
      jobFinished(p, false);
    }).start();
    return true;
  }
  @Override public boolean onStopJob(JobParameters p) { return false; }
}
