declare class AudioWorkletProcessor { readonly port: MessagePort }
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

// Web Audio resamples the microphone to the context's 16 kHz rate.
class Capture extends AudioWorkletProcessor {
  frame = new Float32Array(512);
  offset = 0;

  process(inputs: Float32Array[][]) {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (const sample of samples) {
      this.frame[this.offset++] = sample;
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame.buffer);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("capture", Capture);
