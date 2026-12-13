import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scheduler } from '../services/scheduler.js';

class FakeCron {
	static instances = [];
	constructor(pattern, options, callback) {
		this.pattern = pattern;
		this.options = options;
		this.callback = callback;
		FakeCron.instances.push(this);
	}
}

test('scheduler registers protected Trash, trial, Helpmonks, signup notification and white-label jobs without overlap', async () => {
	FakeCron.instances = [];
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	let calls = 0;
	let purges = 0;
	let confirmations = 0;
	let restorations = 0;
	let scheduledChanges = 0;
	const logs = [];
	Scheduler.start({ CronClass: FakeCron, cleanup: async () => { calls++; await gate; return { libraries: 2, snippets: 3 }; }, expireTrials: async () => ({ expired: 2 }), restorePendingFree: async () => { restorations++; }, retryScheduledChanges: async () => { scheduledChanges++; }, enrollPendingUsers: async () => ({ checked: 1, enrolled: 1, retrying: 0, failed: 0 }), retryConfirmations: async () => { confirmations++; }, reconcileSignupNotifications: async () => ({ checked: 1, sent: 1, retrying: 0, failed: 0 }), reconcileWhiteLabel: async () => ({ checked: 1, updated: 1, failed: 0 }), purgeAccounts: async () => { purges++; }, expireUnconfirmed: async () => ({ checked: 2, deleted: 1, kept: 1 }), productUpdatesEnabled: false, logger: { log: message => logs.push(message), error: message => logs.push(message) } });
	assert.equal(FakeCron.instances.length, 7);
	const job = FakeCron.instances[0];
	assert.equal(job.pattern, '30 2 * * *');
	assert.equal(job.options.protect, true);
	assert.deepEqual(FakeCron.instances.slice(1).map(instance => instance.pattern), ['*/5 * * * *', '* * * * *', '* * * * *', '*/5 * * * *', '* * * * *', '*/15 * * * *']);
	assert.ok(FakeCron.instances.slice(1).every(instance => instance.options.protect));
	const first = job.callback();
	const overlapping = job.callback();
	await Promise.resolve();
	assert.equal(calls, 1);
	release();
	await Promise.all([first, overlapping]);
	await FakeCron.instances[1].callback();
	await FakeCron.instances[2].callback();
	await FakeCron.instances[3].callback();
	await FakeCron.instances[4].callback();
	await FakeCron.instances[5].callback();
	assert.equal(purges, 1);
	assert.equal(confirmations, 1);
	assert.equal(restorations, 1);
	assert.equal(scheduledChanges, 1);
	assert.deepEqual(logs, ['Trash cleanup complete: purged 2 libraries and 3 snippets; failed accounts 0', 'Trial lifecycle complete: downgraded 2 accounts to Free', 'Helpmonks signup sequence complete: enrolled 1, retrying 0, failed 0', 'Signup notifications complete: sent 1, retrying 0, failed 0', 'White-label reconciliation complete: checked 1, updated 1, failed 0']);
	await FakeCron.instances[6].callback();
	assert.ok(logs.includes('Unconfirmed signup cleanup complete: deleted 1, kept 1'));
});

test('scheduler logs cleanup failure and permits the next run', async () => {
	FakeCron.instances = [];
	let calls = 0;
	const logs = [];
	Scheduler.start({ CronClass: FakeCron, cleanup: async () => { calls++; if (calls === 1) throw new Error('database unavailable'); return { libraries: 0, snippets: 1 }; }, logger: { log: message => logs.push(message), error: message => logs.push(message) } });
	const job = FakeCron.instances[0];
	await job.callback();
	await job.callback();
	assert.equal(calls, 2);
	assert.deepEqual(logs, ['Trash cleanup failed: database unavailable', 'Trash cleanup complete: purged 0 libraries and 1 snippets; failed accounts 0']);
});
