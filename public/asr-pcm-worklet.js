// Audio-thread only, no network, no persistent audio. Windowed-sinc low-pass
// decimation retains the source clock across arbitrary Web Audio block sizes.
const targetRate = 16000;
const radius = 16;
class AsrPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / targetRate;
    this.cutoff = Math.min(1, targetRate / sampleRate) * 0.9;
    this.buffer = new Array(radius).fill(0);
    this.position = radius;
    this.frame = new Int16Array(640);
    this.offset = 0;
    this.active = true;
    this.processCalls = 0;
    this.emptyInputCalls = 0;
    this.reportedStart = false;
    this.port.onmessage = ({data}) => {
      if (data !== 'flush' || !this.active) return;
      this.active = false;
      this.buffer.push(...new Array(radius).fill(0));
      this.consume();
      this.emit();
      this.port.postMessage({
        type: 'flushed',
        processCalls: this.processCalls,
        emptyInputCalls: this.emptyInputCalls,
      });
    };
  }
  emit() {
    if (!this.offset) return;
    const samples = this.frame.slice(0, this.offset);
    this.port.postMessage({type:'pcm', samples}, [samples.buffer]);
    this.offset = 0;
  }
  consume() {
    while (this.position + radius < this.buffer.length) {
      const center = Math.floor(this.position);
      let value = 0;
      let weightSum = 0;
      for (let i = center - radius + 1; i <= center + radius; i++) {
        const d = this.position - i;
        if (Math.abs(d) >= radius) continue;
        const phase = Math.PI * d * this.cutoff;
        const sinc = phase === 0 ? 1 : Math.sin(phase) / phase;
        const w = this.cutoff * sinc * (0.5 + 0.5 * Math.cos(Math.PI * d / radius));
        value += (this.buffer[i] || 0) * w;
        weightSum += w;
      }
      const s = Math.max(-1, Math.min(1, value / weightSum));
      this.frame[this.offset++] = Math.round(s < 0 ? s * 32768 : s * 32767);
      if (this.offset === this.frame.length) this.emit();
      this.position += this.step;
    }
    const discard = Math.max(0, Math.floor(this.position) - radius);
    if (discard) {
      this.buffer.splice(0, discard);
      this.position -= discard;
    }
  }
  process(inputs) {
    if (!this.active) return false;
    this.processCalls++;
    const channels = inputs[0];
    if (channels?.length && channels[0]?.length) {
      if (!this.reportedStart) {
        this.reportedStart = true;
        this.port.postMessage({ type: 'process_started', emptyInput: false });
      }
      for (let i = 0; i < channels[0].length; i++) {
        let sum = 0;
        for (const channel of channels) sum += channel[i];
        this.buffer.push(sum / channels.length);
      }
      this.consume();
    } else {
      this.emptyInputCalls++;
      if (!this.reportedStart) {
        this.reportedStart = true;
        this.port.postMessage({ type: 'process_started', emptyInput: true });
      }
    }
    return true;
  }
}
registerProcessor('asr-pcm', AsrPcmProcessor);
