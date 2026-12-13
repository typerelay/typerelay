import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { TrialCountdown } from '../public/trial-countdown.js';

test('trial countdown changes on local calendar boundaries including DST', () => {
	const startedAt = new Date(2026, 2, 7, 23, 30);
	assert.equal(TrialCountdown.text(startedAt, new Date(2026, 2, 7, 23, 59), 7), 'Trial ends in 7 days');
	assert.equal(TrialCountdown.text(startedAt, new Date(2026, 2, 8, 0, 5), 7), 'Trial ends in 6 days');
	assert.equal(TrialCountdown.text(startedAt, new Date(2026, 2, 13, 12), 7), 'Trial ends in 1 day');
	assert.equal(TrialCountdown.text(startedAt, new Date(2026, 2, 14, 0), 7), 'Trial ends today');
});

test('trial countdown refreshes billing at the exact expiry time', async () => {
	const dom = new JSDOM('<button data-trial-countdown data-trial-started-at="2026-09-17T15:00:00.000Z" data-trial-ends-at="2026-09-24T15:00:00.000Z" data-trial-days="7">Trial</button>');
	const previousDocument = globalThis.document;
	globalThis.document = dom.window.document;
	let refreshes = 0;
	const countdown = new TrialCountdown({ refreshBilling: async () => { refreshes++; document.querySelector('button').remove(); }, toast: () => assert.fail('Unexpected error') });
	try {
		countdown.refresh(new Date('2026-09-24T15:00:00.000Z'));
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(refreshes, 1);
		assert.equal(countdown.timer, null);
	} finally {
		countdown.stop();
		globalThis.document = previousDocument;
		dom.window.close();
	}
});

test('a fast clock cannot loop billing refreshes while the server still returns an active trial', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const dom = new JSDOM('<button data-trial-countdown data-trial-started-at="2026-09-17T15:00:00Z" data-trial-ends-at="2026-09-24T15:00:00Z" data-trial-days="7"></button>');
	const previousDocument = globalThis.document;
	globalThis.document = dom.window.document;
	const now = new Date('2026-09-24T16:00:00Z');
	const gate = Promise.withResolvers();
	const refreshBilling = t.mock.fn(async () => {
		await gate.promise;
		countdown.refresh(now);
	});
	const countdown = new TrialCountdown({ refreshBilling, toast: () => assert.fail('Unexpected error') });
	try {
		countdown.refresh(now);
		countdown.refresh(now);
		t.mock.timers.tick(120000);
		assert.equal(refreshBilling.mock.callCount(), 1);
		gate.resolve();
		await new Promise(resolve => setImmediate(resolve));
		t.mock.timers.tick(59999);
		assert.equal(refreshBilling.mock.callCount(), 1);
		t.mock.timers.tick(1);
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(refreshBilling.mock.callCount(), 2);
		t.mock.timers.tick(60000);
		await new Promise(resolve => setImmediate(resolve));
		countdown.refresh(now);
		t.mock.timers.tick(3600000);
		assert.equal(refreshBilling.mock.callCount(), 3);
		assert.equal(countdown.timer, null);
	} finally {
		countdown.stop();
		globalThis.document = previousDocument;
		dom.window.close();
	}
});
