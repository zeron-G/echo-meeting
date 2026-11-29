export const SYSTEM_INPUT_WORKLET = `
class EchoSystemInput extends AudioWorkletProcessor {
	constructor() {
		super();
		this.ring = new Float32Array(Math.round(sampleRate / 2));
		this.read = 0;
		this.length = 0;
		this.playing = false;
		this.port.onmessage = ({ data }) => {
			const input = new Int16Array(data.buffer, data.byteOffset, data.byteLength / 2);
			for (const sample of input) {
				if (this.length === this.ring.length) {
					this.read = (this.read + 1) % this.ring.length;
					this.length--;
				}
				this.ring[(this.read + this.length) % this.ring.length] = sample / 32768;
				this.length++;
			}
		};
	}
	process(_inputs, outputs) {
		const output = outputs[0][0];
		if (!this.playing && this.length >= Math.round(sampleRate * .06)) this.playing = true;
		if (this.playing) {
			for (let i = 0; i < output.length; i++) {
				if (!this.length) {
					this.playing = false;
					break;
				}
				output[i] = this.ring[this.read];
				this.read = (this.read + 1) % this.ring.length;
				this.length--;
			}
		}
		return true;
	}
}
registerProcessor('echo-system-input', EchoSystemInput);
`;
