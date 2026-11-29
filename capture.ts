export const CAPTURE_WORKLET = `
class EchoFrames extends AudioWorkletProcessor {
	constructor() {
		super();
		this.block = new Int16Array(Math.round(sampleRate / 10));
		this.index = 0;
	}
	process(inputs) {
		const samples = inputs[0]?.[0];
		if (!samples) return true;
		for (const value of samples) {
			this.block[this.index++] = Math.max(-32768, Math.min(32767, value * 32768));
			if (this.index === this.block.length) {
				this.port.postMessage(this.block.buffer, [this.block.buffer]);
				this.block = new Int16Array(Math.round(sampleRate / 10));
				this.index = 0;
			}
		}
		return true;
	}
}
registerProcessor('echo-frames', EchoFrames);
`;
