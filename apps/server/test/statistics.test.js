import { TestDatabase } from './database.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { mongoose, Account, User, Member, Library, Snippet, Change, UsageEvent, StatisticsPreference } from '../model/index.js';
import { Statistics } from '../services/statistics.js';
import { Support } from '../services/support.js';

class Fixture {
	static owner; static member; static account; static shared; static private;
	static event(library, extra = {}) { return { event_id: randomUUID(), library: String(library._id), snippet: 'snippet-' + library._id, action: 'insert', client: 'desktop', occurred_at: new Date().toISOString(), characters: 15000, shared: library.shared, ...extra }; }
	static async user(role) { const user = await User.create({ email: randomUUID() + '@example.test', name: role }); await Member.create({ account: Fixture.account._id, user: user._id, role }); return Support.context(String(user._id), String(Fixture.account._id)); }
	static query = { range: 'all', timezone: 'UTC' };
}
before(async () => {
	const uri = TestDatabase.uri(process.env.MONGO_URI, 'typerelay_statistics_test');
	await mongoose.connect(uri); await TestDatabase.drop(mongoose.connection, 'typerelay_statistics_test');
	await Promise.all(Object.values(mongoose.models).map(model => model.init()));
	Fixture.account = await Account.create({ name: 'Statistics', plan: 'team', admin_override: { plan: 'team' } });
	Fixture.owner = await Fixture.user('owner'); Fixture.member = await Fixture.user('member');
	for (const name of ['shared', 'private']) { const library = await Library.create({ account: Fixture.account._id, creator: Fixture.owner.user, name, shared: name === 'shared', members: [Fixture.member.user], state: 'active' }); Fixture[name] = library; await Snippet.create({ account: Fixture.account._id, library: library._id, id: 'snippet-' + library._id, title: name, trigger: name, state: 'active' }); }
});
after(async () => { await TestDatabase.drop(mongoose.connection, 'typerelay_statistics_test'); await mongoose.disconnect(); });

test('defaults, estimates, validation and CSV formula escaping', () => {
	assert.deepEqual(Statistics.defaults, { wpm: 50, hourly_rate: 30, currency: 'USD' });
	assert.deepEqual(Statistics.totals({ uses: 2, copies: 1, characters: 15000 }, Statistics.defaults), { uses: 2, copies: 1, insertions: 1, characters: 15000, minutes: 60, money: 30 });
	for (const body of [{ wpm: 0, hourly_rate: 30, currency: 'USD' }, { wpm: 50, hourly_rate: -1, currency: 'USD' }, { wpm: 50, hourly_rate: 30, currency: 'BAD' }]) assert.throws(() => Statistics.settings(body));
	assert.throws(() => Statistics.options({ range: 'custom', start: '2026-02-30', end: '2026-03-01' }));
	assert.throws(() => Statistics.options({ timezone: 'bad-zone' }));
	const csv = Statistics.csv({ settings: Statistics.defaults, days: [], snippets: [{ name: '=SUM(1)', library: 'a,"b', uses: 1, copies: 1, insertions: 0, characters: 1, minutes: 1, money: 0.5 }], libraries: [], members: [] });
	assert.match(csv, /'=SUM/); assert.match(csv, /a,""b/);
	const exported = parse(csv); assert.deepEqual(exported[0], ['Report', 'Name', 'Library', 'Uses', 'Characters saved', 'Estimated minutes saved', 'Estimated money saved', 'Currency', 'WPM', 'Hourly rate']); assert.equal(exported[1].length, exported[0].length); assert.equal(exported[1][2], 'a,"b'); assert.deepEqual(exported[1].slice(3), ['1', '1', '1.00', '0.50', 'USD', '50', '30']);
});
test('retry deduplication, account binding and personal/team isolation', async () => {
	const event = Fixture.event(Fixture.shared);
	await Statistics.ingest(Fixture.owner, { events: [event, event] });
	await Statistics.ingest(Fixture.owner, { events: [event] });
	assert.equal(await UsageEvent.countDocuments(), 1);
	await Statistics.ingest(Fixture.owner, { events: [Fixture.event(Fixture.private, { action: 'copy' })] });
	await Statistics.ingest(Fixture.member, { events: [Fixture.event(Fixture.shared, { characters: 250 })] });
	const personal = await Statistics.report(Fixture.owner, Fixture.query); assert.equal(personal.totals.uses, 2); assert.equal(personal.totals.money, 60);
	assert.equal(personal.totals.copies, 1); assert.equal(personal.totals.insertions, 1); const total = parse(Statistics.csv(personal)).find(row => row[0] === 'totals'); assert.deepEqual(total.slice(3, 7), ['2', '30000', '120.00', '60.00']);
	const member = await Statistics.report(Fixture.member, Fixture.query); assert.equal(member.totals.uses, 1);
	const team = await Statistics.report(Fixture.owner, { ...Fixture.query, scope: 'team' }); assert.equal(team.totals.uses, 2); assert.equal(team.members.length, 2); assert.equal(team.snippets.length, 1); assert.equal(team.snippets[0].name, 'shared'); assert.equal(team.libraries[0].name, 'shared');
	await assert.rejects(Statistics.report(Fixture.member, { ...Fixture.query, scope: 'team' }), /Admin required/);
	await assert.rejects(Statistics.ingest(Fixture.owner, { identity: { account: Fixture.owner.account, user: Fixture.member.user }, events: [event] }), /another account/);
	const rejected = await Statistics.ingest(Fixture.member, { events: [Fixture.event(Fixture.private)] }); assert.equal(rejected.discarded.length, 1);
});
test('saved preferences override defaults and affect existing history independently', async () => {
	await Statistics.preferences(Fixture.owner, 'personal', { wpm: 100, hourly_rate: 40, currency: 'EUR' });
	const personal = await Statistics.report(Fixture.owner, Fixture.query); assert.equal(personal.settings.currency, 'EUR'); assert.equal(personal.totals.minutes, 60); assert.equal(personal.totals.money, 40);
	assert.deepEqual(await Statistics.preferences(Fixture.owner, 'team'), Statistics.defaults);
	await assert.rejects(Statistics.preferences(Fixture.member, 'team', Statistics.defaults), /Admin required/);
	assert.equal(await StatisticsPreference.countDocuments(), 1);
});
test('timezone boundaries, private transitions, deletion labels and former members', async () => {
	const event = Fixture.event(Fixture.shared, { occurred_at: '2026-09-25T00:30:00Z', characters: 1 });
	await Statistics.ingest(Fixture.owner, { events: [event] });
	const report = await Statistics.report(Fixture.owner, { range: 'custom', start: '2026-09-24', end: '2026-09-24', timezone: 'America/New_York' }); assert.equal(report.days[0].id, '2026-09-24'); assert((await Statistics.report(Fixture.owner, { range: 'all', timezone: 'America/New_York' })).days.some(row => row.id === '2026-09-24'));
	await Library.updateOne({ _id: Fixture.shared._id }, { $set: { shared: false } });
	assert.equal((await Statistics.report(Fixture.owner, { ...Fixture.query, scope: 'team' })).totals.uses, 0);
	await Library.updateOne({ _id: Fixture.shared._id }, { $set: { state: 'purged', name: '' }, $unset: { shared: 1 } });
	await Snippet.updateMany({ library: Fixture.shared._id }, { $set: { state: 'purged', title: '' } });
	await Member.deleteOne({ account: Fixture.account._id, user: Fixture.member.user });
	const historical = await Statistics.report(Fixture.owner, { ...Fixture.query, scope: 'team' }); assert.equal(historical.totals.uses, 3); assert.equal(historical.snippets[0].name, 'Deleted or unavailable snippet'); assert(historical.members.some(row => row.name === 'Former member'));
});
test('invalid events are discarded individually while valid events are ingested', async () => {
	const valid = Fixture.event(Fixture.private); const badLibrary = Fixture.event(Fixture.private, { library: 'not-an-id' }); const future = Fixture.event(Fixture.private, { occurred_at: new Date(Date.now() + 86400000).toISOString() });
	const result = await Statistics.ingest(Fixture.owner, { events: [badLibrary, valid, future, { action: 'copy' }] });
	assert.deepEqual(result, { accepted: [valid.event_id], discarded: [badLibrary.event_id, future.event_id] });
	assert.ok(await UsageEvent.exists({ event_id: valid.event_id })); assert.equal(await UsageEvent.exists({ event_id: { $in: [badLibrary.event_id, future.event_id] } }), null);
});

test('offline uses need a recorded departure and access to both libraries, and retain their original scope', async () => {
	const account = Fixture.account._id;
	const makeLibrary = shared => Library.create({ account, creator: Fixture.owner.user, state: 'active', name: randomUUID(), shared, members: [Fixture.member.user] });
	const source = await makeLibrary(true);
	const destination = await makeLibrary(true);
	const privateLibrary = await makeLibrary(false);
	const moved = Fixture.event(source);
	const other = Fixture.event(source, { snippet: randomUUID() });
	const personal = Fixture.event(privateLibrary);
	for (const event of [moved, other, personal]) await Snippet.create({ account, library: destination._id, id: event.snippet, state: 'active' });
	await Change.create([{ account, library: source._id, kind: 'move', sequence: 101, departures: [moved.snippet] }, { account, library: privateLibrary._id, kind: 'move', sequence: 102, departures: [personal.snippet, other.snippet] }]);
	assert.deepEqual(await Statistics.ingest(Fixture.owner, { events: [moved, other, personal] }), { accepted: [moved.event_id, personal.event_id], discarded: [other.event_id] });
	assert.deepEqual(await Statistics.ingest(Fixture.owner, { events: [moved] }), { accepted: [moved.event_id], discarded: [] });
	assert.equal(await UsageEvent.countDocuments({ event_id: moved.event_id, library: source._id, shared: true }), 1);
	assert.ok(await UsageEvent.exists({ event_id: personal.event_id, library: privateLibrary._id, shared: false }));
	const revoked = Fixture.event(source);
	await Library.updateOne({ _id: destination._id }, { $set: { members: [] } });
	assert.deepEqual(await Statistics.ingest(Fixture.member, { events: [revoked, personal] }), { accepted: [], discarded: [revoked.event_id, personal.event_id] });
});
