package com.stusend.audio;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;

/** The title and chapter markers at the start of an MP3 (ID3v2.3), the same as the website writes in mp3.js. */
final class Id3 {
  static final class Chapter { final String title; final long start; Chapter(String t, long s) { title = t; start = s; } }

  static byte[] tag(String title, String album, List<Chapter> chapters, long ms, int year) {
    ByteArrayOutputStream f = new ByteArrayOutputStream();
    put(f, text("TIT2", title)); put(f, text("TALB", album)); put(f, text("TPE1", "StuSend")); put(f, text("TCON", "Audiobook")); put(f, text("TYER", String.valueOf(year)));
    int n = Math.min(255, chapters.size());
    if (n > 1) {
      ByteArrayOutputStream toc = new ByteArrayOutputStream();
      put(toc, latin("toc\0")); toc.write(3); toc.write(n);
      for (int i = 0; i < n; i++) put(toc, latin("ch" + i + "\0"));
      put(toc, text("TIT2", "Contents"));
      put(f, frame("CTOC", toc.toByteArray()));
      for (int i = 0; i < n; i++) {
        ByteArrayOutputStream c = new ByteArrayOutputStream();
        put(c, latin("ch" + i + "\0")); put(c, u32(chapters.get(i).start)); put(c, u32(i + 1 < n ? chapters.get(i + 1).start : ms));
        put(c, u32(0xffffffffL)); put(c, u32(0xffffffffL)); put(c, text("TIT2", chapters.get(i).title));
        put(f, frame("CHAP", c.toByteArray()));
      }
    }
    put(f, new byte[1024]);
    ByteArrayOutputStream all = new ByteArrayOutputStream();
    int size = f.size();
    put(all, latin("ID3")); put(all, new byte[]{3, 0, 0, (byte) (size >> 21 & 127), (byte) (size >> 14 & 127), (byte) (size >> 7 & 127), (byte) (size & 127)});
    put(all, f.toByteArray());
    return all.toByteArray();
  }

  private static byte[] text(String id, String s) {
    byte[] t = s.getBytes(StandardCharsets.UTF_16LE), b = new byte[t.length + 3];
    b[0] = 1; b[1] = (byte) 0xff; b[2] = (byte) 0xfe; System.arraycopy(t, 0, b, 3, t.length);
    return frame(id, b);
  }
  private static byte[] frame(String id, byte[] body) {
    ByteArrayOutputStream o = new ByteArrayOutputStream();
    put(o, latin(id)); put(o, u32(body.length)); put(o, new byte[2]); put(o, body);
    return o.toByteArray();
  }
  private static byte[] u32(long n) { return new byte[]{(byte) (n >> 24), (byte) (n >> 16), (byte) (n >> 8), (byte) n}; }
  private static byte[] latin(String s) { return s.getBytes(StandardCharsets.ISO_8859_1); }
  private static void put(ByteArrayOutputStream o, byte[] b) { o.write(b, 0, b.length); }
  private Id3() {}
}
