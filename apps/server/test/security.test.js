import { TestDatabase } from './database.js';
import { BrowserSource } from './browser-source.js';
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Encoder } from 'cbor-x';
const cbor = new Encoder({ useRecords: false, useTag259ForMaps: false, tagUint8Array: false });
import { generateSecret, generateSync } from 'otplib';
import { JSDOM } from 'jsdom';
import bcrypt from 'bcryptjs';
import { mongoose, User, Account, Ticket, Member, Passkey, Device, SignupNotification, Integration, IntegrationToken, OAuthClient, Library, Snippet, SnippetAsset, Change } from '../model/index.js';
import { Support } from '../services/support.js';
import { Auth } from '../services/auth.js';
import { Security } from '../services/security.js';
import { AdminAccounts } from '../services/admin_accounts.js';
import { SignupNotifications } from '../services/signup_notifications.js';
import { AdminSettings } from '../services/admin_settings.js';
import { Team } from '../services/team.js';
import { Billing } from '../services/billing.js';
import { RichText } from '../services/rich_text.js';
import { StarterContent } from '../services/starter_content.js';
import { ApiRateLimit } from '../rate_limit.js';
const limiterStores = [];

class Browser {
	cookie = ''; csrf = ''; account = ''; ip = '';
	async call(path, method = 'GET', body) {
		const response = await fetch(Fixture.origin + path, { method, redirect: 'manual', headers: { ...(this.ip ? { 'X-Forwarded-For': this.ip } : {}), Cookie: this.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf, 'X-Account-Id': this.account }, body: body ? JSON.stringify(body) : undefined });
		if (response.headers.get('set-cookie')) this.cookie = response.headers.get('set-cookie').split(';')[0];
		return response;
	}
	async page(path = '/') {
		const response = await this.call(path);
		const dom = new JSDOM(await response.text());
		this.csrf = dom.window.document.querySelector('meta[name=csrf-token]')?.content || this.csrf;
		this.account = dom.window.document.querySelector('#workspace')?.dataset.account || this.account;
		dom.window.close();
	}
	async json(path, method = 'POST', body = {}, expected = 200) {
		const response = await this.call(path, method, body);
		const value = await response.json();
		assert.equal(response.status, expected, JSON.stringify(value));
		if (value.csrf) this.csrf = value.csrf;
		return value;
	}
	async tokens() {
		const token = await this.json('/api/v2/access-tokens', 'POST', { name: 'Session token' });
		assert.ok((await this.json('/api/v2/access-tokens', 'GET', null)).some(row => row.id === token.id));
		await this.json('/api/v2/access-tokens/' + token.id, 'DELETE');
	}
}
class Fixture {
	static origin = 'http://127.0.0.1:3150'; static server; static mails = [];
	static nextClient = 1;
	static mailUrl(mail) { const match = mail.text.match(/https?:\/\/[^\s]+/); assert.ok(match, 'Email contains an action URL'); return new URL(match[0]); }
	static async account() {
		const browser = Object.assign(new Browser(), { ip: `198.51.100.${Fixture.nextClient++}` });
		await browser.page();
		const email = randomUUID() + '@example.test';
		assert.equal((await browser.json('/auth/signup', 'POST', { name: 'Original Name', email })).redirect, '/');
		// Confirm directly: the shared sign-in limiter allows few requests per suite.
		await User.updateOne({ email }, { $unset: { email_confirm_by: 1 } });
		await browser.page();
		return { browser, email, user: await User.findOne({ email }).lean() };
	}
	static b64(bytes) { return Buffer.from(bytes).toString('base64url'); }
	static credential(challenge) {
		const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
		const jwk = pair.publicKey.export({ format: 'jwk' });
		const id = randomBytes(32);
		const cose = cbor.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
		const length = Buffer.alloc(2); length.writeUInt16BE(id.length);
		const authData = Buffer.concat([createHash('sha256').update('127.0.0.1').digest(), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), length, id, cose]);
		const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin: Fixture.origin, crossOrigin: false }));
		return { id: Fixture.b64(id), pair, response: { id: Fixture.b64(id), rawId: Fixture.b64(id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: Fixture.b64(clientDataJSON), attestationObject: Fixture.b64(cbor.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))), transports: ['internal'] } } };
	}
	static assertion(credential, challenge, user) {
		const counter = Buffer.alloc(4); counter.writeUInt32BE(1);
		const authData = Buffer.concat([createHash('sha256').update('127.0.0.1').digest(), Buffer.from([0x05]), counter]);
		const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: Fixture.origin, crossOrigin: false }));
		const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), credential.pair.privateKey);
		return { id: credential.id, rawId: credential.id, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: Fixture.b64(clientData), authenticatorData: Fixture.b64(authData), signature: Fixture.b64(signature), userHandle: Fixture.b64(Buffer.from(String(user._id))) } };
	}
}
before(async () => {
	process.env.NODE_ENV = 'test';
	process.env.IS_DOCKER = 'true';
	process.env.PORT = '3150';
	process.env.MONGO_URI = TestDatabase.uri(process.env.MONGO_URI, 'typerelay_security_test');
	process.env.SESSION_SECRET = Support.token();
	process.env.JWT_SECRET = Support.token();
	process.env.ENABLE_SIGNUP = 'true';
	Auth.origin = Fixture.origin;
	Auth.mail.sendMail = async mail => { Fixture.mails.push(mail); return { accepted: [mail.to] }; };
	ApiRateLimit.storeFactory = prefix => { limiterStores.push(prefix); };
	const { Server } = await import('../app.js');
	Fixture.server = await Server.start();
});
after(async () => {
	await new Promise(resolve => Fixture.server.close(resolve));
	await TestDatabase.drop(mongoose.connection, 'typerelay_security_test');
	await mongoose.disconnect();
});
test('sign-in, security, admin and AI limiters use the shared rate-limit store', () => {
	for (const prefix of ['auth', 'security', 'admin-login', 'ai']) assert.ok(limiterStores.includes(prefix), prefix);
});
test('SMTP_SERVERS uses the shared authenticated multi-server format', () => {
	const servers = Auth.smtpServers({ SMTP_FROM: 'fallback@example.test', SMTP_SERVERS: JSON.stringify([{ name: 'one', host: 'smtp1.example.test', port: 587, user: 'user', pass: 'pass' }, { host: 'smtp2.example.test', port: 465, secure: true, from: 'two@example.test' }]) });
	assert.deepEqual(servers, [{ name: 'one', host: 'smtp1.example.test', port: 587, secure: false, user: 'user', pass: 'pass', from: 'fallback@example.test' }, { name: 'smtp-2', host: 'smtp2.example.test', port: 465, secure: true, user: '', pass: '', from: 'two@example.test' }]);
	Auth.smtpIndex = 0;
	assert.equal(Auth.nextSmtpServer(servers).name, 'one');
	assert.equal(Auth.nextSmtpServer(servers).name, 'smtp-2');
	assert.equal(Auth.nextSmtpServer(servers).name, 'one');
	assert.throws(() => Auth.smtpServers({ SMTP_SERVERS: '{}' }), /non-empty JSON array/);
});
test('SMTP delivery fails over to each remaining server once', async () => {
	const saved = process.env.SMTP_SERVERS; const tried = [];
	process.env.SMTP_SERVERS = JSON.stringify([{ name: 'a', host: 'a.test' }, { name: 'b', host: 'b.test' }, { name: 'c', host: 'c.test' }]);
	for (const name of ['a', 'b', 'c']) Auth.smtpTransports.set(`${name}:${name}.test:587:`, { sendMail: async mail => { tried.push(name); if (name !== 'a') throw new Error(name + ' down'); return { accepted: [mail.to] }; } });
	try {
		Auth.smtpIndex = 1;
		assert.deepEqual(await Auth.sendMail({ to: 'one@example.test' }), { accepted: ['one@example.test'] });
		assert.deepEqual(tried, ['b', 'c', 'a']); assert.equal(Auth.smtpIndex, 2);
		tried.length = 0; Auth.smtpIndex = 1; Auth.smtpTransports.set('a:a.test:587:', { sendMail: async () => { tried.push('a'); throw new Error('a down'); } });
		await assert.rejects(Auth.sendMail({ to: 'two@example.test' }), /a down/); assert.deepEqual(tried, ['b', 'c', 'a']);
	} finally { for (const name of ['a', 'b', 'c']) Auth.smtpTransports.delete(`${name}:${name}.test:587:`); saved === undefined ? delete process.env.SMTP_SERVERS : process.env.SMTP_SERVERS = saved; }
});
test('confirmed hosted signups notify Type Relay through a durable retrying outbox', async () => {
	const email = randomUUID() + '@example.test';
	await Auth.login(email, 'Hosted Owner');
	const confirmation = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email));
	const originalSendMail = Auth.mail.sendMail;
	process.env.TYPERELAY_HOSTED_EDITION = 'true';
	Auth.mail.sendMail = async mail => { if (mail.to === 'hi@typerelay.com') throw new Error('temporary SMTP failure'); Fixture.mails.push(mail); return { accepted: [mail.to] }; };
	try { await Auth.consume(confirmation.searchParams.get('token')); }
	finally { Auth.mail.sendMail = originalSendMail; delete process.env.TYPERELAY_HOSTED_EDITION; }
	const user = await User.findOne({ email }).lean();
	let record;
	for (let attempt = 0; attempt < 100; attempt++) { record = await SignupNotification.findOne({ user: user._id }).lean(); if (record?.attempts) break; await new Promise(resolve => setTimeout(resolve, 10)); }
	assert.equal(record.status, 'pending'); assert.equal(record.attempts, 1);
	const sequence = (await Account.findById(record.account).lean()).billing.helpmonks_sequence;
	assert.equal(sequence.status, 'pending'); assert.equal(sequence.attempts, 0); assert.ok(sequence.next_attempt_at instanceof Date);
	assert.equal(await Library.countDocuments({ account: record.account, state: 'active' }), 1); assert.equal(await Snippet.countDocuments({ account: record.account, state: 'active' }), 6);
	await SignupNotification.updateOne({ _id: record._id }, { $set: { next_attempt_at: new Date(0) } });
	const delivered = [];
	assert.deepEqual(await SignupNotifications.reconcile(async message => delivered.push(message)), { checked: 1, sent: 1, retrying: 0, failed: 0 });
	assert.equal(delivered[0].to, 'hi@typerelay.com'); assert.equal(delivered[0].replyTo, email); assert.match(delivered[0].subject, /^Type Relay signup:/); assert.match(delivered[0].text, /Account ID:/); assert.match(delivered[0].messageId, /^<typerelay-signup-/);
	assert.equal((await SignupNotification.findById(record._id).lean()).status, 'sent');
	assert.deepEqual(await SignupNotifications.reconcile(async () => { throw new Error('must not resend'); }), { checked: 0, sent: 0, retrying: 0, failed: 0 });
	const failedUser = await User.create({ email: randomUUID() + '@example.test', name: 'Failed notification' });
	const failedAccount = await Account.create({ name: 'Failed notification' });
	const failedRecord = await SignupNotification.create({ account: failedAccount._id, user: failedUser._id, email: failedUser.email, name: failedUser.name, attempts: SignupNotifications.maxAttempts - 1, message_id: SignupNotifications.messageId(failedAccount._id) });
	await assert.rejects(SignupNotifications.deliver(failedRecord._id, async () => { throw new Error('permanent SMTP failure'); }), /permanent SMTP failure/);
	const exhausted = await SignupNotification.findById(failedRecord._id).lean(); assert.equal(exhausted.status, 'failed'); assert.equal(exhausted.attempts, SignupNotifications.maxAttempts);
});
test('an expired last notification claim records an unknown outcome until that send confirms', async () => {
	const user = await User.create({ email: randomUUID() + '@example.test' });
	const account = await Account.create({ name: 'Interrupted attempt' });
	const record = await SignupNotification.create({ account: account._id, user: user._id, email: user.email, attempts: SignupNotifications.maxAttempts - 1, message_id: SignupNotifications.messageId(account._id) });
	const now = new Date();
	const noSend = () => assert.fail('An exhausted claim must not send again');
	await SignupNotifications.deliver(record._id, async () => {
		assert.equal((await SignupNotifications.reconcile(noSend, now)).failed, 0);
		assert.equal((await SignupNotifications.reconcile(noSend, new Date(+now + SignupNotifications.retryDelay))).failed, 1);
		const interrupted = await SignupNotification.findById(record._id).lean();
		assert.equal(interrupted.status, 'failed');
		assert.match(interrupted.last_error, /outcome unknown/);
	}, now);
	assert.equal((await SignupNotification.findById(record._id).lean()).status, 'sent');
	assert.equal((await SignupNotifications.reconcile(noSend, new Date(+now + SignupNotifications.retryDelay))).failed, 0);
});
test('confirmed delivery from an earlier attempt wins over a newer failed attempt', async () => {
	const user = await User.create({ email: randomUUID() + '@example.test' });
	const account = await Account.create({ name: 'Overlapping attempts' });
	const record = await SignupNotification.create({ account: account._id, user: user._id, email: user.email, attempts: SignupNotifications.maxAttempts - 2, message_id: SignupNotifications.messageId(account._id) });
	const now = new Date();
	await SignupNotifications.deliver(record._id, async () => {
		await assert.rejects(SignupNotifications.deliver(record._id, async () => { throw new Error('last attempt failed'); }, new Date(+now + SignupNotifications.retryDelay)), /last attempt failed/);
		assert.equal((await SignupNotification.findById(record._id).lean()).status, 'failed');
	}, now);
	assert.equal((await SignupNotification.findById(record._id).lean()).status, 'sent');
});
test('self-hosted signup confirmation creates no operational notification', async () => {
	const email = randomUUID() + '@example.test'; await Auth.login(email, 'Self-hosted Owner');
	const confirmation = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email));
	const user = await User.findById(await Auth.consume(confirmation.searchParams.get('token'))).lean();
	assert.equal(await SignupNotification.exists({ user: user._id }), null);
	const member = await Member.findOne({ user: user._id, role: 'owner' }).lean();
	assert.equal((await Account.findById(member.account).lean()).billing.helpmonks_sequence.status, null);
	const library = await Library.findOne({ account: member.account, creator: user._id }).lean();
	assert.equal(library.name, 'My snippets'); assert.equal(library.shared, false); assert.equal(library.state, 'active');
	const snippets = await Snippet.find({ library: library._id, state: 'active' }).sort({ position: 1 }).lean();
	assert.deepEqual(snippets.map(snippet => snippet.trigger), ['welcome', 'jslog', 'rich', 'sig', 'status', 'support']);
	assert.deepEqual(snippets.map(snippet => snippet.content.type), ['template', 'code', 'rich_text', 'template', 'template', 'rich_text']);
	assert.equal(snippets[0].content.variables.name.label, 'Name'); assert.equal(snippets[1].content.language, 'javascript');
	assert.equal(snippets[4].content.variables.date.format, 'YYYY-MM-DD'); assert.equal(snippets[4].content.variables.date.timezone, 'local');
	const icon = await SnippetAsset.findOne({ account: member.account }).lean();
	assert.ok(icon); assert.deepEqual(snippets[2].content.assets, [icon.id]); assert.equal(snippets[2].content.markdown.split('\n')[0], `![TypeRelay icon](typerelay-asset:${icon.id})`); assert.doesNotMatch(snippets[2].content.markdown, /<img/); assert.equal(await Change.countDocuments({ account: member.account, library: library._id }), 1);
	const support = RichText.render({ ...snippets[5].content, values: { name: 'Alex' }, preview: false, assets: {} });
	assert.match(support.html, /Hi Alex/); assert.match(support.html, /href="https:\/\/typerelay\.com\/"/); assert.match(support.html, /href="https:\/\/docs\.typerelay\.com\/mcp\/"/); assert.match(support.html, /href="https:\/\/app\.typerelay\.com\/"/); assert.match(support.rtf, /TypeRelay Support/); assert.match(support.text, /open the in-app chat/);
	assert.deepEqual(await Billing.usage(member.account), { libraries: 1, snippets: 6, people: 1, invitations: 0, machines: 0 });
	await Auth.login(email); const repeat = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email)); assert.equal(await Auth.consume(repeat.searchParams.get('token')), String(user._id)); assert.equal(await Library.countDocuments({ account: member.account }), 1);
});
test('starter content rolls back with its account transaction', async () => {
	let account; let user;
	await assert.rejects(mongoose.connection.transaction(async session => {
		[user] = await User.create([{ email: randomUUID() + '@example.test', name: 'Rollback Owner' }], { session });
		[account] = await Account.create([{ name: 'Rollback account' }], { session });
		await Member.create([{ account: account._id, user: user._id, role: 'owner' }], { session });
		await StarterContent.create(account, user, session);
		throw new Error('rollback starter content');
	}), /rollback starter content/);
	assert.equal(await User.exists({ _id: user._id }), null); assert.equal(await Account.exists({ _id: account._id }), null); assert.equal(await Member.exists({ account: account._id }), null);
	assert.equal(await Library.exists({ account: account._id }), null); assert.equal(await Snippet.exists({ account: account._id }), null); assert.equal(await SnippetAsset.exists({ account: account._id }), null); assert.equal(await Change.exists({ account: account._id }), null);
});
test('team admins directly add new or existing users without replacing existing passwords', async t => {
	const owner = await User.create({ email: randomUUID() + '@example.test', name: 'Team Owner' });
	const account = await Account.create({ name: 'Direct team' });
	await Member.create({ user: owner._id, account: account._id, role: 'owner' });
	const ctx = await Support.context(String(owner._id), String(account._id));
	const generatedEmail = randomUUID() + '@example.test';
	const invite = await Ticket.create({ hash: Support.hash(Support.token()), kind: 'invite', email: generatedEmail, account: account._id, expires: new Date(Date.now() + 60000) });
	const generated = await Team.add(ctx, { name: 'Generated User', email: generatedEmail, password: '', send_welcome_email: false });
	assert.deepEqual(generated.revoked_invitations, [String(invite._id)]);
	assert.ok(generated.temporary_password.length >= 20); assert.equal(generated.member.profile.name, 'Generated User');
	const generatedUser = await User.findOne({ email: generatedEmail }).select('+password').lean();
	assert.ok(!JSON.stringify(generated).includes('$2')); assert.ok(await bcrypt.compare(generated.temporary_password, generatedUser.password)); assert.equal((await User.findById(generatedUser._id).lean()).password, undefined); assert.equal(await Ticket.exists({ kind: 'invite', email: generatedEmail, account: account._id }), null);
	assert.ok(!Fixture.mails.some(mail => mail.to === generatedEmail));
	await assert.rejects(Team.add(ctx, { name: 'Duplicate', email: generatedEmail, password: '', send_welcome_email: false }), /already a member/);
	await assert.rejects(Team.add(ctx, { name: '', email: randomUUID() + '@example.test', password: '', send_welcome_email: false }), /Invalid text/);
	await assert.rejects(Team.add(ctx, { name: 'Short password', email: randomUUID() + '@example.test', password: 'short', send_welcome_email: false }), /at least 8 characters/);
	await assert.rejects(Team.add({ ...ctx, role: 'member' }, { name: 'Blocked', email: randomUUID() + '@example.test', password: '', send_welcome_email: false }), /Admin required/);
	const customEmail = randomUUID() + '@example.test';
	const custom = await Team.add(ctx, { name: 'Custom User', email: customEmail, password: 'custom-password', send_welcome_email: true });
	assert.equal(custom.temporary_password, 'custom-password'); assert.ok(Fixture.mails.some(mail => mail.to === customEmail && mail.subject.includes('access')));
	const existingPassword = await Security.password('existing-password');
	const existing = await User.create({ email: randomUUID() + '@example.test', name: 'Existing User', password: existingPassword.hash });
	t.mock.method(AdminSettings, 'send', async () => { throw new Error('Mail failed'); });
	const linked = await Team.add(ctx, { name: '', email: existing.email, password: 'replacement-password', send_welcome_email: true });
	assert.equal(linked.welcome_email_failed, true);
	assert.deepEqual(linked.revoked_invitations, []);
	assert.equal(linked.temporary_password, undefined); assert.equal(linked.member.profile.name, 'Existing User');
	const publicFields = ['_id', 'name', 'email', 'avatar_style', 'last_login'].sort();
	assert.deepEqual(Object.keys(linked.member.profile).sort(), publicFields);
	await User.updateOne({ _id: existing._id }, { $set: { 'deletion.review_accounts': [new Account()._id], totp_enabled: true } });
	const listed = (await Team.list(ctx)).members.find(member => String(member.user) === String(existing._id));
	assert.deepEqual(Object.keys(listed.profile).sort(), publicFields);
	await assert.rejects(Team.invite(ctx, existing.email), { status: 409, message: 'User is already a member of this account' });
	assert.equal(await Ticket.exists({ account: account._id, email: existing.email, kind: 'invite' }), null);
	assert.ok(await bcrypt.compare(existingPassword.password, (await User.findById(existing._id).select('+password').lean()).password));
});
test('unconfirmed signups get access, confirm once through the form, and existing addresses get no session', async () => {
	// A separate client address keeps these requests out of the suite's shared sign-in limit.
	const browser = Object.assign(new Browser(), { ip: '203.0.113.10' }); await browser.page(); const email = randomUUID() + '@example.test';
	assert.equal((await browser.json('/auth/signup', 'POST', { name: 'Pending', email })).redirect, '/');
	await browser.page(); assert.ok(browser.account, 'signed in without confirming');
	let user = await User.findOne({ email }).lean(); assert.ok(user.email_confirm_by > new Date(Date.now() + 86000000));
	assert.deepEqual(await browser.json('/api/v2/email-confirmation', 'GET', null), { email, confirmed: false, confirm_by: user.email_confirm_by.toISOString() });
	await browser.json('/api/v2/email-confirmation', 'POST', {}, 429);
	await browser.json('/api/v2/team/invitations', 'POST', { email: randomUUID() + '@example.test' }, 403);
	await browser.json('/api/v2/team/members', 'POST', { email: randomUUID() + '@example.test', name: 'Silent', send_welcome_email: false }, 403);
	await browser.json('/api/v2/access-tokens', 'POST', { name: 'Early token' }, 403);
	await browser.json('/api/v2/billing/checkout', 'POST', { plan: 'pro' }, 403);
	await browser.json('/api/v2/security/totp/setup', 'POST', {}, 403);
	const link = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email && /Confirm your Type Relay email/.test(mail.subject)));
	assert.equal(link.pathname, '/auth/confirm-email');
	assert.equal((await browser.call(link.pathname + link.search)).status, 200); assert.ok((await User.findById(user._id).lean()).email_confirm_by, 'GET alone never confirms');
	const confirmed = await Auth.confirmSignup(link.searchParams.get('token'));
	assert.equal(confirmed.user, String(user._id)); assert.equal((await User.findById(user._id).lean()).email_confirm_by, undefined);
	await assert.rejects(Auth.confirmSignup(link.searchParams.get('token')), /expired or already used/);
	assert.equal((await browser.json('/api/v2/email-confirmation', 'GET', null)).confirmed, true);
	await assert.rejects(Auth.sendConfirmation({ _id: user._id }), /already confirmed/);
	const existing = Object.assign(new Browser(), { ip: '203.0.113.11' }); await existing.page();
	assert.match((await existing.json('/auth/signup', 'POST', { name: 'Intruder', email })).message, /Check your email/);
	await existing.page(); assert.equal(existing.account, '', 'an existing address never receives a session');
	// A magic link proves the address and removes access whoever signed up first may have kept.
	const squatter = Object.assign(new Browser(), { ip: '203.0.113.12' }); await squatter.page(); const pending = randomUUID() + '@example.test';
	await squatter.json('/auth/signup', 'POST', { name: 'Squatter', email: pending }); await squatter.page();
	await squatter.json('/api/v2/security/password', 'POST', {}, 403);
	const before = (await User.findOne({ email: pending }).lean()).auth_version || 0;
	await User.updateOne({ email: pending }, { $set: { email_confirm_by: new Date(Date.now() - 1000) } });
	const expired = await squatter.json('/api/v2/email-confirmation', 'POST', {}, 410);
	assert.equal(expired.code, 'confirmation_expired');
	assert.match(expired.error, /deadline.*magic link/);
	assert.equal((await squatter.json('/api/v2/email-confirmation', 'GET', null)).confirmed, false);
	const page = new JSDOM(await (await squatter.call('/')).text());
	assert.equal(page.window.document.querySelector('#email-confirmation-resend').hidden, true);
	assert.equal(page.window.document.querySelector('[data-confirm-expired] a').getAttribute('href'), '/login');
	page.window.close();
	await Auth.login(pending); const magic = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === pending && /Sign in/.test(mail.subject)));
	const owner = await Auth.consume(magic.searchParams.get('token'));
	const claimed = await User.findById(owner).select('+password').lean();
	assert.equal(claimed.email_confirm_by, undefined); assert.equal(claimed.password, undefined); assert.equal(claimed.auth_version, before + 1);
	squatter.account = ''; await squatter.page(); assert.equal(squatter.account, '', 'the earlier session no longer works');
});

test('hosted signups queue the Helpmonks sequence once with first email confirmation', async t => {
	t.mock.method(Billing, 'hosted', () => true);
	t.mock.method(Billing, 'initializeAccount', async () => {});
	for (const method of ['confirmation form', 'Magic Link', 'profile email change']) {
		const user = await Auth.signup(randomUUID() + '@example.test', method);
		const member = await Member.findOne({ user: user._id, role: 'owner' }).lean();
		const account = () => Account.findById(member.account).lean();
		assert.equal((await account()).billing.helpmonks_sequence.status, null);
		const email = method === 'profile email change' ? randomUUID() + '@example.test' : user.email;
		const session = { user: String(user._id) };
		if (method === 'Magic Link') await Auth.login(user.email);
		if (email !== user.email) await Security.profile({ ctx: { user: session.user }, session, body: { email } });
		const token = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email)).searchParams.get('token');
		const confirm = () => method === 'Magic Link' ? Auth.consume(token) : method === 'profile email change' ? Security.confirmEmail({ session, body: { token } }) : Auth.confirmSignup(token);
		const notification = t.mock.method(SignupNotifications, 'create', async () => { throw new Error('Outbox unavailable'); });
		await assert.rejects(confirm(), /Outbox unavailable/);
		notification.mock.restore();
		const rolledBack = await User.findById(user._id).lean();
		assert.ok(rolledBack.email_confirm_by); assert.equal(rolledBack.email, user.email);
		assert.equal((await account()).billing.helpmonks_sequence.status, null);
		await confirm();
		const confirmed = await User.findById(user._id).lean();
		assert.equal(confirmed.email_confirm_by, undefined); assert.equal(confirmed.email, email);
		const queued = (await account()).billing.helpmonks_sequence;
		assert.equal(queued.status, 'pending'); assert.equal(queued.attempts, 0); assert.ok(queued.next_attempt_at instanceof Date);
		await assert.rejects(confirm(), /expired or already used/);
		await Auth.login(email);
		await Auth.consume(Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email)).searchParams.get('token'));
		assert.deepEqual((await account()).billing.helpmonks_sequence, queued);
		if (method === 'profile email change') {
			const replacement = randomUUID() + '@example.test';
			await Security.profile({ ctx: { user: session.user }, session, body: { email: replacement } });
			const token = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === replacement)).searchParams.get('token');
			await Security.confirmEmail({ session, body: { token } });
			assert.equal((await User.findById(user._id).lean()).email, replacement);
			assert.deepEqual((await account()).billing.helpmonks_sequence, queued);
		}
	}
});

test('unconfirmed signups are purged silently after the deadline; confirmed and team users stay', async () => {
	const make = async (label, confirmed) => { const user = await Auth.signup(randomUUID() + '@example.test', label, undefined); if (confirmed) await User.updateOne({ _id: user._id }, { $unset: { email_confirm_by: 1 } }); return user; };
	const [expired, confirmed, joined, fresh] = [await make('Expired'), await make('Confirmed', true), await make('Joined'), await make('Fresh')];
	const other = await Account.create({ name: 'Other team' }); await Member.create({ account: other._id, user: joined._id, role: 'member' });
	await User.updateMany({ _id: { $in: [expired._id, joined._id] } }, { $set: { email_confirm_by: new Date(Date.now() - 1000) } });
	const summary = await AdminAccounts.expireUnconfirmed();
	assert.ok(summary.deleted >= 1 && summary.kept >= 1);
	const marked = await User.findById(expired._id).lean(); assert.ok(marked.deletion.requested_at); assert.equal(marked.deletion.silent, true);
	const owned = await Member.findOne({ user: expired._id, role: 'owner' }).lean(); assert.ok((await Account.findById(owned.account).lean()).deletion.requested_at);
	const retained = await User.findById(joined._id).lean();
	assert.equal(retained.email_confirmation_retained, true);
	await assert.rejects(Security.assertConfirmed(joined._id, 'inviting a member'), { status: 403 });
	assert.equal((await AdminAccounts.expireUnconfirmed()).kept, 0);
	await Ticket.deleteMany({ kind: 'email-confirm', email: joined.email });
	await Auth.sendConfirmation(retained);
	const link = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === joined.email));
	await Auth.confirmSignup(link.searchParams.get('token'));
	await Security.assertConfirmed(joined._id, 'inviting a member');
	assert.equal((await User.findById(joined._id).lean()).email_confirmation_retained, undefined);
	for (const user of [confirmed, fresh]) assert.equal((await User.findById(user._id).lean()).deletion?.requested_at, undefined);
	for (let index = 0; index < 5 && await User.exists({ _id: expired._id }); index++) await AdminAccounts.recover();
	assert.equal(await User.exists({ _id: expired._id }), null);
	assert.equal(await Ticket.exists({ kind: 'deletion-complete', email: marked.email }), null, 'no deletion email for an unconfirmed address');
});

test('signup cleanup retains a solo owner with a paid subscription or an outstanding checkout', async () => {
	for (const billing of [{ stripe_subscription_id: 'sub_retained', status: 'active' }, { checkout: { session_id: 'cs_retained' } }]) {
		const user = await User.create({ email: randomUUID() + '@example.test', email_confirm_by: new Date(Date.now() - 60000) });
		const account = await Account.create({ name: 'Existing checkout', plan: billing.stripe_subscription_id ? 'pro' : 'free', billing });
		await Member.create({ account: account._id, user: user._id, role: 'owner' });
		await AdminAccounts.expireUnconfirmed();
		const retained = await User.findById(user._id).lean();
		assert.equal(retained.email_confirmation_retained, billing.stripe_subscription_id ? true : undefined);
		assert.equal(retained.deletion?.requested_at, undefined);
		assert.equal((await Account.findById(account._id).lean()).deletion?.requested_at, undefined);
		if (billing.checkout) {
			await Account.updateOne({ _id: account._id }, { $unset: { 'billing.checkout': '' } });
			await AdminAccounts.expireUnconfirmed(new Date(retained.email_confirm_by.getTime() + 1));
			assert.ok((await User.findById(user._id).lean()).deletion?.requested_at);
		}
	}
});

test('signup, generated password, password login, OAuth continuation and recovery', async () => {
	const { browser, email, user } = await Fixture.account();
	await browser.tokens();
	assert.equal(user.name, 'Original Name');
	const password = (await browser.json('/api/v2/security/password')).password;
	assert.ok(password.length >= 20);
	assert.equal((await User.findById(user._id).lean()).password, undefined);
	const login = new Browser();
	await login.page();
	await login.json('/auth/password', 'POST', { email, password: 'wrong' }, 401);
	const challenge = 'A'.repeat(43);
	const params = new URLSearchParams({ client_id: 'typerelay-desktop', redirect_uri: 'http://127.0.0.1:34000/callback', code_challenge_method: 'S256', code_challenge: challenge, state: 'B'.repeat(32) });
	await login.page('/oauth/authorize?' + params);
	const result = await login.json('/auth/password', 'POST', { email, password });
	assert.ok(result.redirect.startsWith('/oauth/authorize?'));
	await login.page('/');
	assert.ok(login.account);
	await login.tokens();
	await login.json('/auth/forgot-password', 'POST', { email });
	const reset = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.subject.startsWith('Reset')));
	const fresh = (await login.json('/auth/reset-password', 'POST', { token: reset.searchParams.get('token') })).password;
	assert.notEqual(fresh, password);
	await login.json('/auth/reset-password', 'POST', { token: reset.searchParams.get('token') }, 400);
	assert.equal((await browser.call('/api/v2/libraries')).status, 403, 'Password reset invalidates other browser sessions');
	await login.json('/auth/password', 'POST', { email, password }, 401);
	await login.json('/auth/password', 'POST', { email, password: fresh });
});
test('Magic Link carries desktop authorization into another browser', async () => {
	const email = randomUUID() + '@example.test'; const user = await User.create({ email, name: 'Cross-browser owner' }); const account = await Account.create({ name: 'Cross-browser' }); await Member.create({ user: user._id, account: account._id, role: 'owner' });
	const requester = new Browser();
	const verifier = Support.token();
	const params = new URLSearchParams({ client_id: 'typerelay-desktop', redirect_uri: 'typerelay://oauth/callback', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: randomUUID(), client_type: 'desktop', os: 'macos' });
	await requester.page('/oauth/authorize?' + params);
	await Auth.login(email, null, { return_to: '/oauth/authorize?' + params });
	const link = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email));
	const receiver = new Browser();
	const callback = await receiver.call(link.pathname + link.search);
	assert.equal(callback.status, 302);
	assert.equal(callback.headers.get('location'), '/oauth/authorize?' + params);
	const approval = await receiver.call(callback.headers.get('location'));
	assert.equal(approval.status, 200);
	assert.match(await approval.text(), /Connect device/);
	await assert.rejects(Auth.login(email, null, { return_to: 'https://example.test/oauth/authorize' }), /Invalid sign-in continuation/);
});
test('Magic Link browser authorization finishes on the app origin in a normal tab', async () => {
	const email = randomUUID() + '@example.test'; const user = await User.create({ email, name: 'Browser owner' }); const account = await Account.create({ name: 'Browser account' }); await Member.create({ user: user._id, account: account._id, role: 'owner' });
	const requester = new Browser();
	const verifier = Support.token();
	const redirect_uri = new URL('/oauth/browser-callback', Auth.origin).href;
	const params = new URLSearchParams({ client_id: 'typerelay-browser', redirect_uri, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: randomUUID(), client_type: 'browser', os: 'web' });
	await requester.page('/oauth/authorize?' + params);
	await Auth.login(email, null, { return_to: '/oauth/authorize?' + params });
	const link = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email));
	const receiver = new Browser();
	const login = await receiver.call(link.pathname + link.search);
	assert.equal(login.headers.get('location'), '/oauth/authorize?' + params);
	await receiver.page(login.headers.get('location'));
	const approval = await receiver.call('/oauth/authorize', 'POST', { ...Object.fromEntries(params), account: String(account._id) });
	assert.equal(approval.status, 302);
	const callback = new URL(approval.headers.get('location'));
	assert.equal(callback.origin, new URL(Auth.origin).origin);
	assert.equal(callback.pathname, '/oauth/browser-callback');
	assert.equal(callback.searchParams.get('state'), params.get('state'));
	const page = await receiver.call(callback.pathname + callback.search);
	assert.equal(page.status, 200);
	assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
	assert.match(await page.text(), /The extension is finishing sign-in/);
	const tokens = await Auth.exchange({ grant_type: 'authorization_code', client_id: 'typerelay-browser', redirect_uri, code_verifier: verifier, code: callback.searchParams.get('code') });
	assert.equal((await Auth.bearer(tokens.access_token)).account, String(account._id));
});
test('profile name updates incrementally, email requires confirmation and cannot steal an existing address', async () => {
	const { browser, email, user } = await Fixture.account();
	const replacement = randomUUID() + '@example.test';
	const result = await browser.json('/api/v2/profile', 'PATCH', { name: 'Updated Name', email: replacement, avatar_style: 'bottts' });
	assert.equal(result.avatar_style, 'bottts');
	assert.match(result.avatar, new RegExp('/bottts/svg\\?seed=' + encodeURIComponent(email)));
	await browser.json('/api/v2/profile', 'PATCH', { avatar_style: '__proto__' }, 400);
	await browser.json('/api/v2/profile', 'PATCH', { avatar_style: ['initials'] }, 400);
	await browser.json('/api/v2/profile', 'PATCH', { name: 'Updated Name' });
	assert.equal((await User.findById(user._id).lean()).avatar_style, 'bottts');
	assert.equal(result.pending_email, replacement);
	assert.equal((await User.findById(user._id).lean()).email, email);
	assert.match(result.avatar, /UN/);
	const confirm = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === replacement));
	const anonymous = new Browser(); await anonymous.page();
	await anonymous.json('/auth/email', 'POST', { token: confirm.searchParams.get('token') }, 401);
	await browser.json('/auth/email', 'POST', { token: confirm.searchParams.get('token') });
	assert.equal((await User.findById(user._id).lean()).email, replacement);
	assert.equal((await User.findById(user._id).lean()).avatar_style, 'bottts');
	assert.match(await (await browser.call('/')).text(), new RegExp('/bottts/svg\\?seed=' + encodeURIComponent(replacement)));
	await browser.json('/auth/email', 'POST', { token: confirm.searchParams.get('token') }, 400);
	const other = await Fixture.account();
	await browser.json('/api/v2/profile', 'PATCH', { name: 'Updated Name', email: other.email }, 409);
	const html = await (await browser.call('/')).text();
	const dom = new JSDOM(html, { url: Fixture.origin, runScripts: 'outside-only' });
	dom.window.Swal = { fire: async () => ({ isConfirmed: true }) };
	dom.window.bootstrap = { Modal: { getOrCreateInstance: () => ({ show() {}, hide() {} }) } };
	dom.window.fetch = (path, options = {}) => fetch(new URL(path, Fixture.origin), { ...options, headers: { ...options.headers, Cookie: browser.cookie } });
	dom.window.eval((await BrowserSource.script()).replace('new TypeRelay();', 'window.client = new TypeRelay();').replace('export { client };', ''));
	const settings = dom.window.document.querySelector('#settings');
	const name = dom.window.document.querySelector('#profile-name');
	name.value = 'Avatar Changed'; name.focus();
	const form = dom.window.document.querySelector('#profile-form');
	await dom.window.client.onSubmit({ target: form, preventDefault() {}, submitter: form.querySelector('button') });
	assert.equal(dom.window.document.querySelector('#settings'), settings);
	assert.equal(dom.window.document.activeElement, name);
	assert.equal(dom.window.document.querySelector('#account-avatar span').textContent, 'AC');
	assert.ok(dom.window.document.querySelector('#members').textContent.includes('Avatar Changed'));
	assert.match(dom.window.document.querySelector('#account-avatar img').src, /\/bottts\/svg/);
	assert.equal((await User.findById(other.user._id).lean()).avatar_style, 'initials');
	const originalAvatar = dom.window.document.querySelector('#account-avatar');
	dom.window.client.request = async () => { throw Error('Save failed'); };
	await dom.window.client.onSubmit({ target: form, preventDefault() {}, submitter: form.querySelector('button') });
	assert.equal(dom.window.document.querySelector('#account-avatar'), originalAvatar);
	assert.equal(dom.window.client.profileSaving, false);
	assert.equal(form.querySelector('button').disabled, false);
	dom.window.close();
});
test('TOTP accepts one adjacent window and records the matched step against replay', async () => {
	const secret = generateSecret(); const user = await User.create({ email: 'totp-window-' + randomUUID() + '@example.test', totp_secret: secret, totp_enabled: true });
	const now = Math.floor(Date.now() / 1000); const step = Math.floor(now / 30);
	await Security.verifyCode({ _id: user._id, totp_secret: secret }, generateSync({ secret, epoch: now + 30 }));
	assert.equal((await User.findById(user._id).select('+totp_step').lean()).totp_step, step + 1);
	await assert.rejects(Security.verifyCode({ _id: user._id, totp_secret: secret }, generateSync({ secret, epoch: now })), /already used/);
	await assert.rejects(Security.verifyCode({ _id: user._id, totp_secret: secret }, generateSync({ secret, epoch: now + 90 })), /Invalid authentication code/);
});

test('TOTP setup, password and magic-link challenges, invalid codes, replay prevention and disable', async () => {
	const { browser, email, user } = await Fixture.account();
	const password = (await browser.json('/api/v2/security/password')).password;
	const setup = await browser.json('/api/v2/security/totp/setup');
	assert.ok(setup.qr.startsWith('data:image/png;base64,'));
	const code = generateSync({ secret: setup.secret });
	await browser.json('/api/v2/security/totp/confirm', 'POST', { code });
	assert.equal((await User.findById(user._id).lean()).totp_secret, undefined);
	// Confirm records its step, so the setup code cannot be replayed at sign-in.
	assert.equal(typeof (await User.findById(user._id).select('+totp_step').lean()).totp_step, 'number');
	await browser.json('/api/v2/security/totp/setup', 'POST', {}, 400);
	const login = new Browser(); await login.page();
	const pending = await login.json('/auth/password', 'POST', { email, password });
	assert.equal(pending.requires2FA, true);
	assert.equal((await login.call('/api/v2/libraries')).status, 400);
	await login.json('/auth/two-factor', 'POST', { code: 'abcdef' }, 400);
	const next = generateSync({ secret: setup.secret, epoch: Math.floor(Date.now() / 1000) + 30 });
	await login.json('/auth/two-factor', 'POST', { code: next });
	await login.page();
	await login.tokens();
	await login.json('/api/v2/security/totp/disable', 'POST', { code: next }, 401);
	// Simulate a new time window without delaying the suite.
	await User.updateOne({ _id: user._id }, { $unset: { totp_step: 1 } });
	await login.json('/api/v2/security/totp/disable', 'POST', { code: generateSync({ secret: setup.secret }) });
	assert.equal((await User.findById(user._id).lean()).totp_enabled, false);
	// Magic-link sign-in also honors enabled 2FA.
	await User.updateOne({ _id: user._id }, { $set: { totp_secret: setup.secret, totp_enabled: true } });
	const token = Support.token();
	await Ticket.create({ hash: Support.hash(token), kind: 'login', email, expires: new Date(Date.now() + 60000) });
	const magic = new Browser(); await magic.page();
	const response = await magic.call('/auth/callback?token=' + token);
	assert.equal(response.headers.get('location'), '/auth/two-factor');
	await magic.page('/auth/two-factor');
	await User.updateOne({ _id: user._id }, { $unset: { totp_step: 1 } });
	await magic.json('/auth/two-factor', 'POST', { code: generateSync({ secret: setup.secret }) });
	await magic.page();
	await magic.tokens();
});
test('real signed passkey registration/login, challenge replay and ownership', async () => {
	const { browser, user } = await Fixture.account();
	const options = await browser.json('/api/v2/security/passkeys/options');
	const credential = Fixture.credential(options.challenge);
	const result = await browser.json('/api/v2/security/passkeys/verify', 'POST', { name: 'Test passkey', response: credential.response });
	assert.ok(result.key._id);
	await browser.json('/api/v2/security/passkeys/verify', 'POST', { name: 'Replay', response: credential.response }, 400);
	assert.equal((await Passkey.findById(result.key._id).lean()).public_key, undefined);
	const login = new Browser(); await login.page();
	const invalidOptions = await login.json('/auth/passkey/options');
	const invalid = Fixture.assertion(credential, invalidOptions.challenge, user);
	invalid.response.signature = Fixture.b64(randomBytes(64));
	await login.json('/auth/passkey/verify', 'POST', { response: invalid }, 400);
	const request = await login.json('/auth/passkey/options');
	const authenticated = await login.json('/auth/passkey/verify', 'POST', { response: Fixture.assertion(credential, request.challenge, user) });
	assert.equal(authenticated.redirect, '/');
	await login.page();
	assert.ok(login.account);
	await login.tokens();
	const outsider = await Fixture.account();
	assert.equal((await outsider.browser.call('/api/v2/security/passkeys/' + result.key._id)).status, 404);
	await outsider.browser.json('/api/v2/security/passkeys/' + result.key._id, 'DELETE');
	assert.ok(await Passkey.exists({ _id: result.key._id }));
	await browser.json('/api/v2/security/passkeys/' + result.key._id, 'DELETE');
	assert.equal(await Passkey.exists({ _id: result.key._id }), null);
});
test('auth pages use the Mailtwine split shell and exact background collection', async () => {
	const backgrounds = (await readdir(new URL('../public/auth/backgrounds/', import.meta.url))).sort();
	assert.deepEqual(backgrounds, ['alex-shuper-4Z9xd1SoO5o-unsplash.webp', 'and-machines-KGrxK6LJ0qI-unsplash.webp', 'marko-brecic-0Mn7tjzKJws-unsplash.webp', 'oleg-ivanov-nyDHxhrbwUs-unsplash.webp', 'pawel-czerwinski--qMHrn-QiCw-unsplash.webp', 'pawel-czerwinski-OSlqY4G_sVQ-unsplash.webp', 'pawel-czerwinski-mLE5YBnUsa8-unsplash.webp', 'pawel-czerwinski-plv4_0R9-dc-unsplash.webp', 'pham-nhat-JFSJ-AtU2sM-unsplash.webp', 'philip-oroni-7e-_dFrz3-8-unsplash.webp', 'philip-oroni-9yDNQ35T_fA-unsplash.webp', 'susan-wilkinson-hBUvCP_CL5w-unsplash.webp', 'susan-wilkinson-nqxDy9r_UFo-unsplash.webp']);
	for (const name of backgrounds) { const bytes = await readFile(new URL('../public/auth/backgrounds/' + name, import.meta.url)); assert.equal(bytes.subarray(0, 4).toString(), 'RIFF'); assert.equal(bytes.subarray(8, 12).toString(), 'WEBP'); }
	const browser = new Browser();
	for (const [path, title, selector] of [['/', 'Login — Type Relay', '#password-login-form'], ['/login', 'Login — Type Relay', '#magic-link-btn'], ['/signup', 'Sign Up — Type Relay', '#signup-form'], ['/forgot-password', 'Forgot Password — Type Relay', '#forgot-form'], ['/auth/two-factor', 'Two-Factor Authentication — Type Relay', '#factor-form'], ['/auth/reset-password?token=test', 'Password Reset — Type Relay', '#redeem-reset-form']]) {
		const response = await browser.call(path); const dom = new JSDOM(await response.text()); const document = dom.window.document;
		assert.equal(document.title, title); assert.ok(document.body.classList.contains('auth-page')); assert.ok(document.querySelector('.auth-panel')); assert.ok(document.querySelector('.auth-cover')); assert.equal(document.querySelector('.auth-brand').alt, 'Type Relay'); assert.ok(document.querySelector(selector));
		const cover = document.body.getAttribute('style').match(/url\("([^"?]+\.webp)"\)/)?.[1]; assert.ok(cover); assert.ok(backgrounds.includes(decodeURIComponent(cover.split('/').at(-1)))); const image = await browser.call(cover); assert.equal(image.status, 200); assert.equal(image.headers.get('content-type'), 'image/webp'); dom.window.close();
	}
});

test('login exposes all requested methods and native OAuth form remains unaffected', async () => {
	const browser = new Browser();
	const response = await browser.call('/');
	const dom = new JSDOM(await response.text());
	const page = dom.window.document;
	assert.equal(page.querySelector('#magic-link-btn').textContent, 'Magic Link');
	assert.equal(page.querySelector('#passkey-btn').textContent, 'Passkey');
	assert.ok(page.querySelector('#password-login-form input[type=password]'));
	assert.ok(page.querySelector('a[href="/forgot-password"]'));
	assert.ok(page.querySelector('a[href="/signup"]'));
	assert.ok(page.querySelector('#magic-link-sent').classList.contains('d-none'));
	assert.match(page.querySelector('#magic-link-sent').textContent, /Magic link sent.*Check your email for a sign-in link.*You can close this window/s);
	dom.window.close();
});

test('signed-in email confirmation uses the shared auth shell', async () => {
	const { browser } = await Fixture.account(); const response = await browser.call('/auth/email?token=test'); const dom = new JSDOM(await response.text());
	assert.equal(dom.window.document.title, 'Confirm Email — Type Relay'); assert.ok(dom.window.document.body.classList.contains('auth-page')); assert.ok(dom.window.document.querySelector('.auth-cover')); assert.ok(dom.window.document.querySelector('#confirm-email-form')); dom.window.close();
});

test('signup and forgot-password requests replace every control under the logo with persistent email instructions', async () => {
	const source = (await readFile(new URL('../public/auth.js', import.meta.url), 'utf8')).replace("import { client } from './app.js';", 'const client = window.testClient;').replace('new AccountUI();', 'window.testAccountUI = new AccountUI();');
	for (const flow of [
		{ path: '/signup', form: '#signup-form', content: '#signup-content', confirmation: '#signup-confirmation', route: '/auth/signup', fields: { name: 'New Person', email: 'person@example.test' }, copy: /Check your email.*confirmation email.*Click the link.*finish creating your Typerelay account.*close this window/s },
		{ path: '/forgot-password', form: '#forgot-form', content: '#forgot-content', confirmation: '#forgot-confirmation', route: '/auth/forgot-password', fields: { email: 'person@example.test' }, copy: /Check your email.*password reset link.*Click the link.*reset your Typerelay password.*close this window/s },
	]) {
		const browser = new Browser(); const dom = new JSDOM(await (await browser.call(flow.path)).text(), { url: Fixture.origin, runScripts: 'outside-only' });
		try {
			const document = dom.window.document; const form = document.querySelector(flow.form); const panel = form.closest('.auth-panel'); const button = form.querySelector('button[type=submit]'); const href = dom.window.location.href; const calls = [];
			dom.window.testClient = { request: async (...args) => { calls.push(args); return { message: 'Check your email.' }; }, toast: () => assert.fail('Successful email request must not show a toast') };
			dom.window.eval(source);
			for (const [name, value] of Object.entries(flow.fields)) form.elements[name].value = value;
			await dom.window.testAccountUI.submit({ target: form, preventDefault() {}, submitter: button });
			assert.equal(calls.length, 1); assert.equal(calls[0][0], flow.route); assert.equal(calls[0][1], 'POST');
			for (const [name, value] of Object.entries(flow.fields)) assert.equal(calls[0][2][name], value);
			assert.ok(document.querySelector(flow.content).classList.contains('d-none'));
			assert.ok(!document.querySelector(flow.confirmation).classList.contains('d-none'));
			assert.match(document.querySelector(flow.confirmation).textContent, flow.copy);
			assert.equal(form.closest('.auth-panel'), panel); assert.equal(dom.window.location.href, href);
		} finally { dom.window.close(); }
	}
});

test('magic-link request shows a persistent confirmation and preserves the form on failure', async () => {
	const browser = new Browser();
	const dom = new JSDOM(await (await browser.call('/')).text(), { url: Fixture.origin, runScripts: 'outside-only' });
	try {
		const document = dom.window.document;
		dom.window.eval((await BrowserSource.script()).replace('export { client };', 'window.testClient = client;'));
		const client = dom.window.testClient; const form = document.querySelector('#login'); const panel = form.closest('.auth-panel'); const email = form.elements.email; const button = form.querySelector('button[type=submit]'); const href = dom.window.location.href; const calls = [];
		email.value = 'person@example.test';
		client.toast = () => assert.fail('Successful magic-link request must not show a toast');
		client.request = async (...args) => { calls.push(args); return { message: 'Check your email for a sign-in link.' }; };
		await client.onSubmit({ target: form, preventDefault() {}, submitter: button });
		assert.equal(calls.length, 1); assert.equal(calls[0][0], '/auth/login'); assert.equal(calls[0][1], 'POST'); assert.equal(calls[0][2].email, 'person@example.test');
		assert.ok(document.querySelector('#magic-link-form').classList.contains('d-none'));
		assert.ok(!document.querySelector('#magic-link-sent').classList.contains('d-none'));
		assert.equal(form.closest('.auth-panel'), panel); assert.equal(dom.window.location.href, href);
		document.querySelector('#magic-link-form').classList.remove('d-none'); document.querySelector('#magic-link-sent').classList.add('d-none');
		let error;
		client.toast = (message, icon) => { error = { message, icon }; };
		client.request = async () => { throw new Error('Delivery failed'); };
		await client.onSubmit({ target: form, preventDefault() {}, submitter: button });
		assert.ok(!document.querySelector('#magic-link-form').classList.contains('d-none'));
		assert.ok(document.querySelector('#magic-link-sent').classList.contains('d-none'));
		assert.equal(email.value, 'person@example.test'); assert.equal(button.disabled, false); assert.deepEqual(error, { message: 'Delivery failed', icon: 'error' });
	} finally { dom.window.close(); }
});

test('ENABLE_SIGNUP=false removes signup controls and blocks signup', async () => {
	process.env.ENABLE_SIGNUP = 'false';
	try {
		const browser = new Browser();
		await browser.page('/login');
		const login = await browser.call('/login');
		const loginDom = new JSDOM(await login.text());
		assert.equal(loginDom.window.document.querySelector('a[href="/signup"]'), null);
		loginDom.window.close();
		const signup = await browser.call('/signup');
		const signupDom = new JSDOM(await signup.text());
		assert.equal(signupDom.window.document.querySelector('#signup-form'), null);
		assert.match(signupDom.window.document.body.textContent, /Sign up disabled/);
		signupDom.window.close();
		await browser.json('/auth/signup', 'POST', { name: 'Disabled', email: randomUUID() + '@example.test' }, 403);
		const email = randomUUID() + '@example.test';
		await Auth.login(email);
		const link = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email));
		assert.equal((await browser.call(link.pathname + link.search)).status, 403);
		assert.equal(await User.countDocuments({ email }), 0);
		const existing = await User.create({ email: randomUUID() + '@example.test', name: 'Existing' });
		await Auth.login(existing.email);
		const existingLink = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === existing.email));
		assert.equal(await Auth.consume(existingLink.searchParams.get('token')), String(existing._id));

	} finally { process.env.ENABLE_SIGNUP = 'true'; }
});

test('login waits for persistence before returning its redirect, including pending 2FA', async () => {
	const { user } = await Fixture.account();
	for (const factor of [false, true]) {
		await User.updateOne({ _id: user._id }, { $set: { totp_enabled: factor } });
		let persisted = false;
		const req = { session: { regenerate: callback => callback(), save: callback => setTimeout(() => { persisted = true; callback(); }, 30) } };
		const result = await Security.establish(req, user._id);
		assert.equal(persisted, true);
		assert.equal(result.redirect, factor ? '/auth/two-factor' : '/');
	}
});
test('token settings use the normal session and update individual rows without reloads', async () => {
	const { browser, user } = await Fixture.account();
	const dom = new JSDOM(await (await browser.call('/')).text(), { url: Fixture.origin, runScripts: 'outside-only' });
	try {
		const document = dom.window.document;
		for (const [label, href] of [['Docs', 'https://docs.typerelay.com'], ['Apps', 'https://typerelay.com/apps/']]) {
			const link = [...document.querySelectorAll('header .dropdown a')].find(node => node.textContent === label);
			assert.equal(link.href, new URL(href).href); assert.equal(link.target, '_blank');
		}
		document.querySelector('#workspace').removeAttribute('data-account');
		dom.window.fetch = (path, options) => fetch(Fixture.origin + path, { ...options, headers: { ...options.headers, Cookie: browser.cookie }, redirect: 'manual' });
		dom.window.eval((await BrowserSource.script()).replace('export { client };', 'window.testClient = client;'));
		const client = dom.window.testClient; client.account = browser.account;
		client.toast = () => {}; client.confirm = async () => true;
		client.poll = client.loadTrash = () => assert.fail('No page or section reload');
		const pane = document.querySelector('#settings-pane-tokens');
		document.querySelector('#settings').classList.add('show');
		const form = document.querySelector('#access-token-form');
		form.elements.name.value = 'CLI';
		const sessions = await mongoose.connection.collection('web_sessions').find({}).toArray();
		const stored = sessions.find(row => JSON.parse(row.session).user === String(user._id));
		const session = JSON.parse(stored.session); session.auth_at = Date.now() - 16 * 60000;
		await mongoose.connection.collection('web_sessions').updateOne({ _id: stored._id }, { $set: { session: JSON.stringify(session) } });
		const allowed = await browser.call('/api/v2/access-tokens'); assert.equal(allowed.status, 200); assert.equal(allowed.headers.get('cache-control'), 'no-store');
		await client.onSubmit({ target: form, preventDefault() {}, submitter: form.querySelector('button[type=submit]') });
		const row = document.querySelector('[data-access-token]'); assert.ok(row);
		assert.match(row.textContent, /CLI.*Created/s); assert.doesNotMatch(row.textContent, /scope|expire/i);
		const secret = document.querySelector('#access-token-secret [data-secret-value]'); assert.match(secret.value, /^tr_pat_/);
		assert.ok(!(await browser.json('/api/v2/access-tokens', 'GET', null)).some(item => JSON.stringify(item).includes(secret.value)));
		assert.equal(document.querySelector('#settings-pane-tokens'), pane);
		let release;
		const request = client.request.bind(client);
		client.request = async (path, ...args) => path === 'access-tokens' && !args.length ? new Promise(resolve => { release = resolve; }) : request(path, ...args);
		const pending = client.tokens();
		await client.onClick({ target: row.querySelector('[data-delete-token]') });
		release([{ id: row.dataset.accessToken, html: row.outerHTML }]); await pending;
		assert.equal(document.querySelector('[data-access-token]'), null, 'Late list response cannot restore revoked token');
		assert.equal(document.querySelector('#settings-pane-tokens'), pane);
		document.querySelector('#settings').dispatchEvent(new dom.window.Event('hidden.bs.modal')); assert.equal(document.querySelector('#access-token-secret').children.length, 0);
		const anonymous = new Browser(); await anonymous.page();
		assert.notEqual((await anonymous.call('/api/v2/access-tokens')).status, 200);
	} finally { dom.window.close(); }
});
test('OAuth settings manage metadata, authorized apps and confidential clients incrementally', async () => {
	const { browser, user } = await Fixture.account(); const dom = new JSDOM(await (await browser.call('/')).text(), { url: Fixture.origin, runScripts: 'outside-only' });
	try {
		const document = dom.window.document; const pane = document.querySelector('#settings-pane-tokens'); document.querySelector('#workspace').removeAttribute('data-account');
		dom.window.fetch = (path, options) => fetch(Fixture.origin + path, { ...options, headers: { ...options.headers, Cookie: browser.cookie }, redirect: 'manual' }); dom.window.eval((await BrowserSource.script()).replace('export { client };', 'window.testClient = client;'));
		const client = dom.window.testClient; client.account = browser.account; client.toast = () => {}; client.confirm = async () => true; client.poll = client.loadTrash = () => assert.fail('No page or section reload');
		await client.oauth(); assert.equal(document.querySelector('#oauth-issuer').textContent, Auth.origin); assert.match(document.querySelector('#oauth-mcp-endpoint').textContent, /\/mcp$/);
		document.querySelector('#settings').classList.add('show');
		const form = document.querySelector('#oauth-client-form'); form.elements.client_name.value = 'Dashboard client'; form.elements.client_uri.value = 'https://example.test/'; form.elements.redirect_uris.value = 'https://example.test/callback'; form.elements.token_endpoint_auth_method.value = 'client_secret_post';
		await client.onSubmit({ target: form, preventDefault() {}, submitter: form.querySelector('button[type=submit]') });
		const clientRow = document.querySelector('[data-oauth-client]'); const secret = document.querySelector('#oauth-client-secret [data-secret-value]').value; assert.ok(clientRow); assert.ok(secret); assert.ok(!JSON.stringify(await browser.json('/api/v2/oauth/clients', 'GET', null)).includes(secret));
		const storedClient = await OAuthClient.findById(clientRow.dataset.oauthClient).lean();
		const grant = await Integration.create({ account: browser.account, user: user._id, name: storedClient.name, kind: 'oauth', client: storedClient.client_id, resource: Auth.apiResource(), scopes: ['content:read'], expires: new Date(Date.now() + 86400000) }); const delegated = await IntegrationToken.create({ grant: grant._id, hash: Support.hash(Support.token()), resource: Auth.apiResource(), expires: new Date(Date.now() + 60000) });
		await client.oauth(); const consent = document.querySelector('[data-oauth-consent="' + grant._id + '"]'); assert.ok(consent); await client.onClick({ target: consent.querySelector('[data-revoke-consent]') }); assert.equal(document.querySelector('[data-oauth-consent="' + grant._id + '"]'), null); assert.equal((await Integration.findById(grant._id).lean()).revoked, true); assert.equal(await IntegrationToken.exists({ _id: delegated._id }), null);
		const second = await Integration.create({ account: browser.account, user: user._id, name: storedClient.name, kind: 'oauth', client: storedClient.client_id, resource: Auth.apiResource(), scopes: ['content:read'], expires: new Date(Date.now() + 86400000) }); await client.onClick({ target: clientRow.querySelector('[data-delete-oauth-client]') }); assert.equal(document.querySelector('[data-oauth-client]'), null); assert.equal(await OAuthClient.exists({ _id: storedClient._id }), null); assert.equal((await Integration.findById(second._id).lean()).revoked, true); assert.equal(document.querySelector('#settings-pane-tokens'), pane);
	} finally { dom.window.close(); }
});
test('device rows expose metadata and browser-local times; legacy devices stay unknown', async () => {
	const { browser, user } = await Fixture.account();
	const known = await Device.create({ account: browser.account, user: user._id, name: 'My computer', client_type: 'desktop', os: 'macos', last_active: new Date('2026-09-01T12:00:00Z') });
	const legacy = await Device.create({ account: browser.account, user: user._id, name: 'Legacy desktop' });
	const rows = await browser.json('/api/v2/devices', 'GET', null);
	assert.equal(rows.find(row => row._id === String(known._id)).os, 'macos');
	const dom = new JSDOM(await (await browser.call('/')).text(), { url: Fixture.origin, runScripts: 'outside-only' });
	try {
		dom.window.document.querySelector('#workspace').removeAttribute('data-account');
		dom.window.eval((await BrowserSource.script()).replace('export { client };', 'window.testClient = client;'));
		const client = dom.window.testClient; const pane = dom.window.document.querySelector('#settings-pane-devices');
		client.request = async (path, method = 'GET') => path.startsWith('fragments/') ? (await browser.call('/api/v2/' + path)).text() : browser.json('/api/v2/' + path, method, null);
		await client.devices();
		const row = dom.window.document.querySelector('[data-device="' + known._id + '"]');
		assert.match(row.textContent, /Client: Desktop · OS: macOS/);
		for (const time of row.querySelectorAll('time')) assert.equal(time.textContent, new dom.window.Date(time.dateTime).toLocaleString());
		assert.match(dom.window.document.querySelector('[data-device="' + legacy._id + '"]').textContent, /Client: Unknown · OS: Unknown/);
		client.confirm = async () => true;
		await client.onClick({ target: row.querySelector('button') });
		assert.equal(dom.window.document.querySelector('[data-device="' + known._id + '"]'), null);
		assert.equal(dom.window.document.querySelector('#settings-pane-devices'), pane);
		assert.equal((await browser.call('/api/v2/fragments/device/' + known._id)).status, 404);
	} finally { dom.window.close(); }
});

test('security changes accept older browser sessions without an authentication timestamp', async () => {
	const browser = new Browser(); const email = randomUUID() + '@example.test';
	await browser.page(); await Auth.login(email);
	const link = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email));
	await browser.call(link.pathname + link.search); await browser.page();
	const user = await User.findOne({ email }).lean();
	for (const authAt of [Date.now() - 86400000, undefined]) {
		const sessions = await mongoose.connection.collection('web_sessions').find({}).toArray();
		const stored = sessions.find(row => JSON.parse(row.session).user === String(user._id));
		const session = JSON.parse(stored.session); session.auth_at = authAt;
		await mongoose.connection.collection('web_sessions').updateOne({ _id: stored._id }, { $set: { session: JSON.stringify(session) } });
		const setup = await browser.json('/api/v2/security/totp/setup');
		assert.ok(setup.secret); assert.match(setup.qr, /^data:image/);
		await browser.json('/api/v2/security/totp/confirm', 'POST', { code: generateSync({ secret: setup.secret }) });
		assert.equal((await User.findById(user._id).lean()).totp_enabled, true);
		await browser.json('/api/v2/security/totp/disable', 'POST', { code: generateSync({ secret: setup.secret }) }, 401);
		await browser.json('/api/v2/security/totp/disable', 'POST', { code: generateSync({ secret: setup.secret, epoch: Math.floor(Date.now() / 1000) + 30 }) });
		assert.equal((await User.findById(user._id).lean()).totp_enabled, false);
		const password = await browser.json('/api/v2/security/password'); assert.ok(password.password);
	}
});
test('security changes still require the matching browser identity', () => {
	for (const req of [{ session: {} }, { session: { user: 'user' }, ctx: { user: 'other' } }, { session: { user: 'user' }, ctx: { user: 'user', device: 'device' } }]) assert.throws(() => Security.browserSession(req), /Sign in/);
});

test('team additions and invitations recheck permissions after the initial request context is loaded', async () => {
	const actor = await User.create({ email: randomUUID() + '@example.test' });
	const account = await Account.create({ name: 'Admin changes' });
	const member = await Member.create({ account: account._id, user: actor._id, role: 'admin' });
	const ctx = await Support.context(String(actor._id), String(account._id));
	const email = randomUUID() + '@example.test';
	await Member.updateOne({ _id: member._id }, { $set: { role: 'member' } });
	await assert.rejects(Team.adminWrite(ctx, () => assert.fail('Revocation requires an active administrator')), { status: 403 });
	await assert.rejects(Team.invite(ctx, email), { status: 403 });
	await assert.rejects(Team.add(ctx, { email, name: 'Unexpected', send_welcome_email: false }), { status: 403 });
	await Member.deleteOne({ _id: member._id });
	await assert.rejects(Team.invite(ctx, email), { status: 403 });
	await assert.rejects(Team.add(ctx, { email, name: 'Unexpected', send_welcome_email: false }), { status: 403 });
	assert.equal(await Ticket.exists({ kind: 'invite', email }), null);
	assert.equal(await User.exists({ email }), null);
});

for (const action of ['login', 'signup']) test(`a ${action} magic link opened in a fresh browser retains only an active invitation for that recipient`, async () => {
	const email = randomUUID() + '@example.test';
	const user = await User.create({ email, name: 'Former member' });
	const target = await Account.create({ name: 'Return here' });
	const token = Support.token();
	const destination = '/?invite=' + token;
	await Ticket.create({ hash: Support.hash(token), kind: 'invite', account: target._id, email, expires: new Date(Date.now() + 60000) });
	const requester = Object.assign(new Browser(), { ip: `198.51.100.${Fixture.nextClient++}` });
	await requester.page(destination);
	await requester.json('/auth/' + action, 'POST', { email: email.toUpperCase(), name: 'Former member' });
	const link = Fixture.mailUrl(Fixture.mails.findLast(mail => mail.to === email));
	const receiver = Object.assign(new Browser(), { ip: `198.51.100.${Fixture.nextClient++}` });
	const callback = await receiver.call(link.pathname + link.search);
	assert.equal(callback.status, 302);
	assert.equal(callback.headers.get('location'), destination);
	const response = await receiver.call(destination);
	assert.equal(response.status, 200);
	assert.match(await response.text(), /id="team-invite-form"/);
	assert.equal(await Member.exists({ user: user._id }), null);
	const other = randomUUID() + '@example.test';
	await Auth.login(other, null, { return_to: destination });
	assert.equal((await Ticket.findOne({ kind: 'login', email: other }).lean()).data.return_to, undefined);
	await Ticket.updateOne({ hash: Support.hash(token) }, { $set: { expires: new Date(0) } });
	await Auth.login(email, null, { return_to: destination });
	assert.equal((await Ticket.findOne({ kind: 'login', email }).lean()).data.return_to, undefined);
});

test('an authenticated user without any remaining workspace can confirm an invitation exactly once', async () => {
	const { browser, user, email } = await Fixture.account();
	await Member.deleteMany({ user: user._id });
	browser.account = '';
	const target = await Account.create({ name: 'Rejoin here' });
	const token = Support.token();
	await Ticket.create({ hash: Support.hash(token), kind: 'invite', account: target._id, email, expires: new Date(Date.now() + 60000) });
	const response = await browser.call('/?invite=' + token);
	assert.equal(response.status, 200);
	const dom = new JSDOM(await response.text());
	const form = dom.window.document.querySelector('#team-invite-form');
	const fields = Object.fromEntries(new dom.window.FormData(form));
	const path = form.getAttribute('action');
	dom.window.close();
	assert.equal(fields.token, token);
	assert.equal(await Member.exists({ user: user._id }), null);
	const csrf = browser.csrf;
	browser.csrf = '';
	await browser.json(path, 'POST', { ...fields, _csrf: '' }, 403);
	browser.csrf = csrf;
	await browser.json(path, 'POST', { ...fields, token: Support.token() }, 400);
	const result = await browser.json(path, 'POST', fields);
	assert.equal(result.account, String(target._id));
	assert.equal(result.redirect, '/?account=' + target._id);
	assert.deepEqual(await browser.json(path, 'POST', fields), result);
	await browser.json(path, 'POST', { ...fields, token: Support.token() }, 409);
	assert.equal(await Member.countDocuments({ user: user._id, account: target._id }), 1);
	assert.equal(await Change.countDocuments({ account: target._id, kind: 'membership' }), 1);
	await Member.deleteMany({ user: user._id });
	await browser.json(path, 'POST', fields, 403);
	assert.equal(await Member.exists({ user: user._id }), null);
});

for (const outcome of ['lost database acknowledgement', 'SMTP timeout after DATA']) test(`confirmation never auto-repeats after ${outcome}`, async t => {
	const email = randomUUID() + '@example.test';
	const filter = { kind: 'email-confirm', email };
	const messages = [];
	const servers = ['first', 'second'].map(name => ({ name, host: name + '.test', port: 587, user: '' }));
	t.mock.method(Auth, 'smtpServers', () => servers);
	const transports = Auth.smtpTransports;
	const index = Auth.smtpIndex;
	t.after(() => { Auth.smtpTransports = transports; Auth.smtpIndex = index; });
	Auth.smtpTransports = new Map(servers.map(server => [server.name + ':' + server.host + ':587:', { sendMail: async message => {
		messages.push(message);
		if (messages.length === 1 && outcome.startsWith('SMTP')) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', command: 'DATA' });
		return { accepted: [email] };
	} }]));
	t.mock.method(Auth.mail, 'sendMail', Auth.sendMail);
	const update = Ticket.updateOne;
	const ack = t.mock.method(Ticket, 'updateOne', function (query, changes, ...args) {
		if (outcome.startsWith('lost') && changes.$set?.['data.sent_at']) throw new Error('ack lost');
		return update.call(this, query, changes, ...args);
	});
	const user = await Auth.signup(email, 'Uncertain');
	ack.mock.restore();
	assert.equal(messages.length, 1);
	await assert.rejects(Auth.sendConfirmation(user), { status: 429 });
	await Ticket.updateOne(filter, { $set: { 'data.next_attempt_at': new Date(0) } });
	await Promise.all([Auth.retryConfirmations(), Auth.retryConfirmations()]);
	assert.equal(messages.length, 1);
	assert.equal(await Ticket.countDocuments(filter), 1);
	await Auth.sendConfirmation(user);
	assert.equal(messages.length, 2);
	await Auth.confirmSignup(Fixture.mailUrl(messages[0]).searchParams.get('token'));
	assert.equal(await Ticket.exists(filter), null);
});

test('failed signup mail is retried once across workers with a fresh token and the original deadline', async t => {
	const email = randomUUID() + '@example.test';
	const messages = [];
	t.mock.method(Auth.mail, 'sendMail', async message => { messages.push(message); if (messages.length === 1) throw Object.assign(new Error('SMTP unavailable'), { responseCode: 451 }); });
	const user = await Auth.signup(email, 'Retry');
	const filter = { kind: 'email-confirm', email };
	const token = Fixture.mailUrl(messages[0]).searchParams.get('token');
	const queued = await Ticket.findOne(filter).lean();
	assert.equal(queued.hash, Support.hash(token));
	assert.ok(!JSON.stringify(queued).includes(token));
	assert.ok(queued.data.next_attempt_at > new Date());
	assert.equal(queued.data.sending, false);
	assert.equal(queued.data.sent_at, undefined);
	await Auth.retryConfirmations();
	assert.equal(messages.length, 1);
	await Ticket.updateOne(filter, { $set: { 'data.next_attempt_at': new Date(0) } });
	await Promise.all([Auth.retryConfirmations(), Auth.retryConfirmations()]);
	assert.equal(messages.length, 2);
	const next = Fixture.mailUrl(messages[1]).searchParams.get('token');
	assert.notEqual(next, token);
	const sent = await Ticket.findOne({ ...filter, hash: Support.hash(next) }).lean();
	assert.equal(+sent.expires, +user.email_confirm_by);
	assert.equal(sent.data.attempts, 2);
	assert.ok(sent.data.sent_at);
	assert.equal(await Ticket.exists({ ...filter, 'data.next_attempt_at': { $exists: true } }), null);
	await assert.rejects(Auth.sendConfirmation(user), { status: 429 });
	await Auth.confirmSignup(next);
	assert.equal(await Ticket.exists(filter), null);
});

test('manual resend supersedes a failed confirmation immediately and expired or confirmed users stop retries', async t => {
	const messages = [];
	let offline = true;
	t.mock.method(Auth.mail, 'sendMail', async message => { messages.push(message); if (offline) throw Object.assign(new Error('SMTP unavailable'), { responseCode: 451 }); });
	const manual = await Auth.signup(randomUUID() + '@example.test', 'Manual');
	const expired = await Auth.signup(randomUUID() + '@example.test', 'Expired');
	const confirmed = await Auth.signup(randomUUID() + '@example.test', 'Confirmed');
	offline = false;
	await Auth.sendConfirmation(manual);
	assert.equal(messages.length, 4);
	assert.equal(await Ticket.exists({ email: manual.email, 'data.next_attempt_at': { $exists: true } }), null);
	await User.updateOne({ _id: expired._id }, { $set: { email_confirm_by: new Date(0) } });
	await Auth.confirmSignup(Fixture.mailUrl(messages[2]).searchParams.get('token'));
	assert.equal(await Ticket.exists({ email: confirmed.email, kind: 'email-confirm' }), null);
	await Ticket.updateMany({ email: { $in: [expired.email, confirmed.email] }, kind: 'email-confirm' }, { $set: { 'data.next_attempt_at': new Date(0) } });
	await Auth.retryConfirmations();
	assert.equal(messages.length, 4);
});
