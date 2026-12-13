import assert from 'node:assert/strict';
import { ApiRateLimit } from '../rate_limit.js';

// Keep sign-in/security limiter counters per test process instead of the shared dev Memcached.
ApiRateLimit.storeFactory = () => undefined;

export class TestDatabase {
	static uri(source, name, { majority = false } = {}) {
		assert.match(name, /^typerelay_[a-z0-9_]+_test$/);
		assert.equal(typeof source, 'string', 'MONGO_URI is required');
		const match = source.match(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?(\?.*)?$/);
		assert.ok(match, 'Invalid MongoDB URI');
		// Sync tests open independent download snapshots immediately after writing fixtures.
		if (majority) {
			const params = new URLSearchParams(match[2]);
			params.delete('W');
			params.set('w', 'majority');
			return match[1] + '/' + name + '?' + params;
		}
		return match[1] + '/' + name + (match[2] || '');
	}
	static async drop(connection, name) {
		assert.match(name, /^typerelay_[a-z0-9_]+_test$/);
		if (!connection.readyState) return;
		assert.equal(connection.name, name, 'Refusing to drop a non-test database');
		await connection.dropDatabase();
	}
}
