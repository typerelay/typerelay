const batchSize = 100;
async function* usageBatches() {
	const storage = chrome.storage.local;
	// Chrome versions before 130 can enumerate legacy events only by reading storage.
	const keys = (storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null))).filter(key => key.startsWith('usage-'));
	for (let offset = 0; offset < keys.length; offset += batchSize) yield keys.slice(offset, offset + batchSize);
}

export class Usage {
	constructor(request, origin, connection) { this.request = request; this.origin = origin; this.connection = connection; this.flushing = null; this.pending = false; }
	async record(event) {
		const { statisticsIdentity } = await chrome.storage.local.get('statisticsIdentity');
		if (!event?.identity || JSON.stringify(event.identity) !== JSON.stringify(statisticsIdentity) || !event.library) return {};
		await chrome.storage.local.set({ ['usage-' + event.event_id]: event });
		this.pending = true;
		void this.flush().catch(() => undefined);
		return {};
	}
	async flush() {
		this.flushing ??= this.drain();
		return this.flushing;
	}
	async drain() {
		try {
			do {
				this.pending = false;
				await this.upload();
			} while (this.pending);
		} finally { this.flushing = null; }
	}
	async retain(identity) {
		const expected = JSON.stringify(identity);
		for await (const batch of usageBatches()) {
			const keys = identity ? Object.entries(await chrome.storage.local.get(batch)).filter(([, event]) => JSON.stringify(event?.identity) !== expected).map(([key]) => key) : batch;
			if (keys.length) await chrome.storage.local.remove(keys);
		}
	}
	async upload() {
		const version = this.connection?.version;
		const { statisticsIdentity: identity } = await chrome.storage.local.get('statisticsIdentity');
		if (!identity || identity.server !== this.origin()) return;
		const expected = JSON.stringify(identity);
		for await (const batch of usageBatches()) {
			const state = await chrome.storage.local.get(['statisticsIdentity', ...batch]);
			this.connection?.assert(version);
			if (JSON.stringify(state.statisticsIdentity) !== expected || identity.server !== this.origin()) return;
			const events = batch.map(key => state[key]).filter(event => JSON.stringify(event?.identity) === expected).map(({ identity, ...event }) => event);
			if (!events.length) continue;
			const response = await this.request({ path: '/api/v2/statistics/events', options: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identity, events }) } });
			const result = await response.json();
			const sent = new Set(events.map(event => event.event_id));
			const keys = [...result.accepted, ...result.discarded].filter(id => sent.has(id)).map(id => 'usage-' + id);
			if (!keys.length) continue;
			const acknowledge = async () => {
				const { statisticsIdentity } = await chrome.storage.local.get('statisticsIdentity');
				if (JSON.stringify(statisticsIdentity) === expected && identity.server === this.origin()) await chrome.storage.local.remove(keys);
			};
			if (this.connection) await this.connection.write(version, acknowledge);
			else await acknowledge();
		}
	}
}
