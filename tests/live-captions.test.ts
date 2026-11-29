import * as assert from "node:assert/strict";
import { test } from "node:test";
import { LiveCaptions } from "../desktop/live-captions";
import type { CaptionView } from "../desktop/wire";
import type { Cue } from "../meeting";

function harness() {
	const requests: { source: string; delta(text: string): void; done(text: string): void }[] = [];
	const views: (CaptionView | undefined)[] = [];
	const captions = new LiveCaptions((source, delta) => new Promise(resolve => {
		requests.push({ source, delta, done: resolve });
	}), view => views.push(view));
	return { captions, requests, latest: () => views[views.length - 1] };
}

const nextTick = () => new Promise(resolve => setImmediate(resolve));

test("streams a translated prefix while the source is still provisional", async () => {
	const { captions, requests, latest } = harness();
	try {
		captions.partial("one", "We agreed");
		assert.equal(requests[0].source, "We agreed");
		requests[0].delta("我们");
		assert.equal(latest()?.translation, "我们");
		assert.equal(latest()?.tentative, true);
		requests[0].done("我们同意");
		await nextTick();
		const cue: Cue = { start: 0, end: 2, text: "We agreed." };
		captions.final(cue, "one");
		assert.equal(cue.translation, "我们同意");
		assert.equal(requests.length, 1);
	} finally {
		captions.close();
	}
});

test("a later draft never shows translation tokens from an earlier segment", async () => {
	const { captions, requests, latest } = harness();
	try {
		captions.partial("one", "We agreed");
		const earlier: Cue = { start: 0, end: 2, text: "We agreed." };
		captions.final(earlier, "one");
		captions.partial("two", "Please review");
		requests[0].delta("我们同意");
		assert.equal(latest()?.source, "Please review");
		assert.equal(latest()?.translation, "");
		requests[0].done("我们同意");
		await nextTick();
		assert.equal(earlier.translation, "我们同意");
		assert.equal(requests[1].source, "Please review");
		requests[1].delta("请审阅");
		assert.equal(latest()?.translation, "请审阅");
		assert.equal(latest()?.tentative, true);
		requests[1].done("请审阅");
	} finally {
		captions.close();
	}
});
