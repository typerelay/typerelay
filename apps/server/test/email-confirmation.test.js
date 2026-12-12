import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import pug from 'pug';
import { Auth } from '../services/auth.js';
import { mongoose, User, Ticket } from '../model/index.js';
import { EmailConfirmation } from '../public/email-confirmation.js';

test('email confirmation banner is removed in place once confirmed and Resend posts', async () => {
	const dom = new JSDOM('<div id="email-confirmation-banner"><button id="email-confirmation-resend">Resend</button></div>');
	Object.assign(globalThis, { window: dom.window, document: dom.window.document });
	const calls = [];
	const toasts = [];
	let confirmed = false;
	const app = { request: async (path, method = 'GET') => { calls.push(method); return method === 'GET' ? { confirmed } : { message: 'Sent' }; }, toast: (message, icon) => toasts.push([message, icon]) };
	try {
		const banner = new EmailConfirmation(app);
		dom.window.document.querySelector('#email-confirmation-resend').click();
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(calls, ['POST']);
		assert.deepEqual(toasts, [['Sent', undefined]]);
		await banner.refresh();
		assert.ok(dom.window.document.querySelector('#email-confirmation-banner'));
		confirmed = true;
		dom.window.dispatchEvent(new dom.window.Event('focus'));
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(dom.window.document.querySelector('#email-confirmation-banner'), null);
	} finally {
		delete globalThis.window;
		delete globalThis.document;
		dom.window.close();
	}
});

test('deadline, expired sign-in recovery, and retained accounts update the same banner', async () => {
	const deadline = new Date(Date.now() + 3600000);
	const account = { _id: 'account' };
	const ctx = { user: 'user', role: 'member', entitlements: { capabilities: {} } };
	const dom = new JSDOM(pug.renderFile('./views/app.pug', { ctx, account, accounts: [account], profile: { name: 'Name', email: 'user@example.test', email_confirm_by: deadline }, avatarStyles: {}, team: { members: [], invitations: [], groups: [] }, libraries: [], importFormats: {} }));
	Object.assign(globalThis, { window: dom.window, document: dom.window.document });
	const button = document.querySelector('#email-confirmation-resend');
	const recovery = document.querySelector('[data-confirm-expired]');
	let confirm_by = null;
	const app = { request: async (_, method) => {
		if (method === 'POST') throw Object.assign(new Error('Expired'), { code: 'confirmation_expired' });
		return { confirmed: false, confirm_by };
	} };
	try {
		const banner = new EmailConfirmation(app);
		assert.equal(document.querySelector('[data-confirm-deadline] time').textContent, deadline.toLocaleString());
		assert.equal(button.hidden, false);
		assert.equal(recovery.hidden, true);
		await banner.resend(button);
		assert.equal(recovery.hidden, false);
		assert.equal(button.hidden, true);
		await banner.refresh();
		assert.equal(recovery.hidden, true);
		assert.equal(button.hidden, false);
		assert.equal(document.querySelector('[data-confirm-deadline]').hidden, true);
		confirm_by = new Date(Date.now() - 1000).toISOString();
		await banner.refresh();
		assert.equal(recovery.hidden, false);
		assert.equal(button.hidden, true);
	} finally {
		delete globalThis.window;
		delete globalThis.document;
		dom.window.close();
	}
});

test('expired signup cannot resend before cleanup and remains distinct from a confirmed address', async t => {
	const user = { _id: 'user', email_confirm_by: new Date(Date.now() - 1000) };
	t.mock.method(mongoose.connection, 'transaction', async action => action({}));
	t.mock.method(User, 'findOneAndUpdate', () => ({ lean: async () => user }));
	t.mock.method(Ticket, 'exists', () => assert.fail('Expired and confirmed addresses cannot issue a new ticket'));
	await assert.rejects(Auth.sendConfirmation(user), { status: 410, code: 'confirmation_expired', message: /deadline.*magic link/ });
	delete user.email_confirm_by;
	await assert.rejects(Auth.sendConfirmation(user), { status: 409, message: /already confirmed/ });
});
