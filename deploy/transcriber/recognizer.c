/*
 * recognizer: holds the speech model and turns pieces of sound into text.
 *
 * usage: recognizer <model directory> <threads>
 *
 * internal/transcribe/engine.go starts it, talks to it over stdin and stdout,
 * and ends it. All numbers are 32 bit, little endian:
 *   out: 0x59444552 once the model is loaded
 *   in:  number of samples, then the samples (16 bit, one channel, 16 kHz)
 *   out: number of bytes, then the text (UTF-8)
 * It ends when stdin ends. It never sees a file or a packet of a member, only
 * decoded sound. Messages of the libraries go to stderr, which the caller
 * throws away.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

#include "c-api.h"

#define READY 0x59444552u
#define RATE 16000
#define MAX_SAMPLES (30 * RATE)

static int16_t pcm[MAX_SAMPLES];
static float sound[MAX_SAMPLES];
static FILE *answers;

static int put(const void *data, uint32_t size) {
  return fwrite(data, 1, size, answers) == size;
}

/* Keeps stdout for the answers alone: whatever a library prints there goes to
 * stderr instead of into the middle of a text. */
static int claim_stdout(void) {
  int fd = dup(STDOUT_FILENO);
  if (fd < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0) {
    return 0;
  }
  answers = fdopen(fd, "wb");
  return answers != NULL;
}

static const SherpaOnnxOfflineRecognizer *load(const char *dir, int threads) {
  static char encoder[4096], decoder[4096], joiner[4096], tokens[4096];
  snprintf(encoder, sizeof encoder, "%s/encoder.int8.onnx", dir);
  snprintf(decoder, sizeof decoder, "%s/decoder.int8.onnx", dir);
  snprintf(joiner, sizeof joiner, "%s/joiner.int8.onnx", dir);
  snprintf(tokens, sizeof tokens, "%s/tokens.txt", dir);

  SherpaOnnxOfflineRecognizerConfig config;
  memset(&config, 0, sizeof config);
  config.feat_config.sample_rate = RATE;
  config.feat_config.feature_dim = 80; /* the model's own value replaces it */
  config.model_config.transducer.encoder = encoder;
  config.model_config.transducer.decoder = decoder;
  config.model_config.transducer.joiner = joiner;
  config.model_config.tokens = tokens;
  config.model_config.model_type = "nemo_transducer";
  config.model_config.provider = "cpu";
  config.model_config.num_threads = threads;
  config.decoding_method = "greedy_search";
  return SherpaOnnxCreateOfflineRecognizer(&config);
}

/* Reads one piece and writes its text. Returns 0 at the end of stdin or when
 * the other side breaks the rules. */
static int answer(const SherpaOnnxOfflineRecognizer *model) {
  uint32_t n;
  if (fread(&n, sizeof n, 1, stdin) != 1 || n > MAX_SAMPLES ||
      fread(pcm, sizeof pcm[0], n, stdin) != n) {
    return 0;
  }
  for (uint32_t i = 0; i < n; i++) {
    sound[i] = (float)pcm[i] / 32768.0f;
  }
  const SherpaOnnxOfflineStream *stream = SherpaOnnxCreateOfflineStream(model);
  SherpaOnnxAcceptWaveformOffline(stream, RATE, sound, (int32_t)n);
  SherpaOnnxDecodeOfflineStream(model, stream);
  const SherpaOnnxOfflineRecognizerResult *result =
      SherpaOnnxGetOfflineStreamResult(stream);
  const char *text = result != NULL && result->text != NULL ? result->text : "";
  uint32_t size = (uint32_t)strlen(text);
  int sent = put(&size, sizeof size) && put(text, size) && fflush(answers) == 0;
  SherpaOnnxDestroyOfflineRecognizerResult(result);
  SherpaOnnxDestroyOfflineStream(stream);
  return sent;
}

int main(int argc, char **argv) {
  if (argc != 3) {
    return 2;
  }
  /* No core dump: it would hold what somebody said. */
  if (prctl(PR_SET_DUMPABLE, 0) != 0 || !claim_stdout()) {
    return 1;
  }
  const SherpaOnnxOfflineRecognizer *model = load(argv[1], atoi(argv[2]));
  if (model == NULL) {
    return 1;
  }
  uint32_t ready = READY;
  if (!put(&ready, sizeof ready) || fflush(answers) != 0) {
    return 1;
  }
  while (answer(model)) {
  }
  SherpaOnnxDestroyOfflineRecognizer(model);
  return 0;
}
