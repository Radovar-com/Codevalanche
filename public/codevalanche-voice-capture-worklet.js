/**
 * Codevalanche's microphone tap: an AudioWorklet that hands raw PCM to the page.
 *
 * WHY A WORKLET AND NOT `MediaRecorder`. `MediaRecorder` yields an encoded blob
 * that is only readable once recording stops, in a container the transcriber
 * has to decode. A worklet yields the samples themselves, while they arrive —
 * which is what a live level meter needs today and what a spoken conversation
 * needs later. See `lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts`.
 *
 * WHY NOT `ScriptProcessorNode`, WHICH WOULD ALSO WORK. It runs on the main
 * thread, so every React render competes with audio for the same thread and
 * dropouts show up as gaps in the middle of words. A worklet runs on the audio
 * render thread, where nothing the UI does can starve it.
 *
 * THIS FILE IS DELIBERATELY DUMB. It buffers and posts; it does not resample,
 * meter, or detect speech. All of that lives in pure, tested modules on the
 * main thread. Logic placed here would be unreachable from a test — there is no
 * AudioWorkletGlobalScope in a unit test runner — and audio code that cannot be
 * tested is audio code that gets verified by listening to it once.
 *
 * Served from `public/` rather than inlined as a blob URL because Codevalanche's
 * Electron surface runs under a Content-Security-Policy that refuses
 * `blob:`-sourced worklet modules.
 */

/**
 * Samples buffered before posting.
 *
 * `process()` is called with 128 frames at a time. Posting each one is ~375
 * messages a second at a 48 kHz context. Dictation batches 512 samples for
 * the level meter. Talk requests one complete detector frame per message.
 */
const CODEVALANCHE_VOICE_WORKLET_BATCH_SAMPLES = 512

class CodevalancheVoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.buffer = new Float32Array(options?.processorOptions?.batchSamples ?? CODEVALANCHE_VOICE_WORKLET_BATCH_SAMPLES)
    this.filled = 0
    this.stopped = false
    this.port.onmessage = (event) => {
      // The page asks for the tail when the user stops, so the final partial
      // batch — often the end of the last word — is not discarded.
      if (event.data === "flush") {
        this.flush()
        this.port.postMessage("flushed")
      } else if (event.data === "stop") {
        this.flush()
        this.stopped = true
      }
    }
  }

  flush() {
    if (this.filled === 0) return
    const batch = this.buffer.slice(0, this.filled)
    this.filled = 0
    this.port.postMessage(batch, [batch.buffer])
  }

  process(inputs) {
    if (this.stopped) return false

    const channel = inputs[0] && inputs[0][0]
    // No channel means the graph is connected but the device has not produced
    // audio yet. Returning true keeps the processor alive; returning false here
    // would tear down the node during the first moments after permission is
    // granted, which reads to the user as a mic that opened and closed.
    if (!channel) return true

    for (let index = 0; index < channel.length; index += 1) {
      // Copy: the browser reuses the input array between calls, so buffering a
      // reference gives you the same 128 samples repeated instead of a signal.
      this.buffer[this.filled] = channel[index]
      this.filled += 1
      if (this.filled === this.buffer.length) {
        this.flush()
      }
    }
    return true
  }
}

registerProcessor("codevalanche-voice-capture", CodevalancheVoiceCaptureProcessor)
