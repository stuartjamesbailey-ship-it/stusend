package com.stusend.audio;

import java.io.IOException;
import java.io.OutputStream;

/** An MP3 being built up from the phone's voice, silence, and ready-made pieces from the cloud, always knowing how long it is so far. */
final class Track implements AutoCloseable {
  private final OutputStream out;
  private long bytes, runStart, samples, lame;

  Track(OutputStream out) { this.out = out; }

  void pcm(short[] p, int n) throws IOException {
    if (n <= 0) return;
    if (lame == 0) { lame = Mp3.open(); if (lame == 0) throw new IOException("the MP3 encoder wouldn’t start"); runStart = bytes; samples = 0; }
    byte[] b = Mp3.encode(lame, p, n);
    if (b == null) throw new IOException("the MP3 encoder stopped");
    write(b); samples += n;
  }

  void silence(double seconds) throws IOException {
    int left = (int) Math.round(Math.min(60, Math.max(0, seconds)) * Mp3.RATE);
    short[] quiet = new short[Mp3.RATE];
    while (left > 0) { int n = Math.min(left, quiet.length); pcm(quiet, n); left -= n; }
  }

  void mp3(byte[] b) throws IOException { endRun(); write(b); }

  long ms() { return lame == 0 ? bytes / Mp3.FRAME_BYTES * Mp3.FRAME_MS : runStart / Mp3.FRAME_BYTES * Mp3.FRAME_MS + samples * 1000 / Mp3.RATE; }

  private void endRun() throws IOException { if (lame != 0) { long h = lame; lame = 0; write(Mp3.close(h)); } }
  private void write(byte[] b) throws IOException { out.write(b); bytes += b.length; }
  @Override public void close() throws IOException { endRun(); out.flush(); }
}
