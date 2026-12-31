/* The bridge between StuSend Audio and LAME: 24 kHz mono in, 64 kbps MP3 out.
   The bit reservoir is off, so every frame stands alone and is exactly 192 bytes; pieces can be joined end to end. */
#include <jni.h>
#include <stdlib.h>
#include "lame.h"

JNIEXPORT jlong JNICALL Java_com_stusend_audio_Mp3_open(JNIEnv *env, jclass c){
  lame_t g = lame_init();
  if (!g) return 0;
  lame_set_num_channels(g, 1); lame_set_mode(g, MONO);
  lame_set_in_samplerate(g, 24000); lame_set_out_samplerate(g, 24000);
  lame_set_VBR(g, vbr_off); lame_set_brate(g, 64); lame_set_quality(g, 5);
  lame_set_disable_reservoir(g, 1); lame_set_bWriteVbrTag(g, 0); lame_set_write_id3tag_automatic(g, 0);
  if (lame_init_params(g) < 0){ lame_close(g); return 0; }
  return (jlong)(intptr_t)g;
}

JNIEXPORT jbyteArray JNICALL Java_com_stusend_audio_Mp3_encode(JNIEnv *env, jclass c, jlong h, jshortArray pcm, jint n){
  int cap = n + n / 4 + 7200;
  unsigned char *out = malloc(cap);
  if (!out) return NULL;
  jshort *p = (*env)->GetShortArrayElements(env, pcm, NULL);
  int len = lame_encode_buffer((lame_t)(intptr_t)h, p, p, n, out, cap);
  (*env)->ReleaseShortArrayElements(env, pcm, p, JNI_ABORT);
  jbyteArray r = NULL;
  if (len >= 0 && (r = (*env)->NewByteArray(env, len))) (*env)->SetByteArrayRegion(env, r, 0, len, (jbyte *)out);
  free(out);
  return r;
}

JNIEXPORT jbyteArray JNICALL Java_com_stusend_audio_Mp3_close(JNIEnv *env, jclass c, jlong h){
  unsigned char out[7200];
  int len = lame_encode_flush((lame_t)(intptr_t)h, out, sizeof out);
  lame_close((lame_t)(intptr_t)h);
  if (len < 0) len = 0;
  jbyteArray r = (*env)->NewByteArray(env, len);
  if (r) (*env)->SetByteArrayRegion(env, r, 0, len, (jbyte *)out);
  return r;
}
