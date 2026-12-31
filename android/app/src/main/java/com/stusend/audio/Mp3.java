package com.stusend.audio;

/** LAME, set to the same format StuSend's cloud audio uses: 24 kHz mono, 64 kbps, every frame 192 bytes and 24 ms. */
final class Mp3 {
  static final int RATE = 24000, FRAME_BYTES = 192, FRAME_MS = 24;
  static { System.loadLibrary("stusendmp3"); }
  static native long open();
  static native byte[] encode(long handle, short[] pcm, int count);
  static native byte[] close(long handle);
  private Mp3() {}
}
