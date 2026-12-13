const batchSize = 100;
async function* usageBatches() {
	const storage = chrome.storage.local;
	// Chrome versions before 130 can enumerate legacy events only by reading storage.
	const keys = (storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null))).filter(key => key.startsWith('usage-'));
	for (let offset = 0; offset < keys.length; offset += batchSize) yield keys.slice(offset, offset + batchSize);
}

export class Usage {
	constructor(request, origin) { this.request = request; this.origin = origin; this.flushing = null; }
	async record(event) {
		const { statisticsIdentity } = await chrome.storage.local.get('statisticsIdentity');
		if (!event?.identity || JSON.stringify(event.identity) !== JSON.stringify(statisticsIdentity) || !event.library) return {};
		await chrome.storage.local.set({ ['usage-' + event.event_id]: event });
		void this.flush().catch(() => undefined);
		return {};
	}
	async flush() {
		if (this.flushing) return this.flushing;
		this.flushing = this.upload().finally(() => { this.flushing = null; });
		return this.flushing;
	}
	async retain(identity) {
		const expected = JSON.stringify(identity);
		for await (const batch of usageBatches()) {
			const keys = identity ? Object.entries(await chrome.storage.local.get(batch)).filter(([, event]) => JSON.stringify(event?.identity) !== expected).map(([key]) => key) : batch;
			if (keys.length) await chrome.storage.local.remove(keys);
		}
	}
	async upload() {
		const { statisticsIdentity: identity } = await chrome.storage.local.get('statisticsIdentity');
		if (!identity || identity.server !== this.origin()) return;
		const expected = JSON.stringify(identity);
		for await (const batch of usageBatches()) {
			const state = await chrome.storage.local.get(['statisticsIdentity', ...batch]);
			if (JSON.stringify(state.statisticsIdentity) !== expected || identity.server !== this.origin()) return;
			const events = batch.map(key => state[key]).filter(event => JSON.stringify(event?.identity) === expected).map(({ identity, ...event }) => event);
			if (!events.length) continue;
			const response = await this.request({ path: '/api/v2/statistics/events', options: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identity, events }) } });
			const result = await response.json();
			await chrome.storage.local.remove([...result.accepted, ...result.discarded].map(id => 'usage-' + id));
		}
	}
}
