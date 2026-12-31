package com.stusend.audio;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;

/** Notifications. */
final class Note {
  static final int MAKING = 1, WAITING = 2, READY = 3, UPDATE = 4;
  static void channels(Context c) {
    NotificationManager m = c.getSystemService(NotificationManager.class);
    m.createNotificationChannel(new NotificationChannel("making", "Making audio", NotificationManager.IMPORTANCE_LOW));
    m.createNotificationChannel(new NotificationChannel("news", "Ready, waiting and new versions", NotificationManager.IMPORTANCE_DEFAULT));
  }
  static PendingIntent open(Context c, String link) {
    Intent i = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    if (link != null) i.setAction(Intent.ACTION_VIEW).setData(android.net.Uri.parse(link));
    return PendingIntent.getActivity(c, link == null ? 0 : link.hashCode(), i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
  }
  static Notification.Builder build(Context c, String channel, String title, String text, String link) {
    return new Notification.Builder(c, channel).setSmallIcon(R.drawable.ic_stat).setColor(0xffb9560f).setContentTitle(title).setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text)).setContentIntent(open(c, link)).setAutoCancel(true);
  }
  static void show(Context c, int id, String title, String text, String link) {
    channels(c);
    c.getSystemService(NotificationManager.class).notify(id, build(c, "news", title, text, link).build());
  }
  static void clear(Context c, int id) { c.getSystemService(NotificationManager.class).cancel(id); }
  private Note() {}
}
