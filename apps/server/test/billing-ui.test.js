import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pug from 'pug';
import { JSDOM } from 'jsdom';
import { Billing } from '../services/billing.js';

class Fixture {
	static async open(plan = 'free', quantity = 1, pending = {}) {
		const entitlements = { ...Billing.plans[plan], plan, billing_enabled: true };
		const account = Billing.forReview({ plan, billing: { status: 'active', seat_quantity: quantity, ...pending } });
		const usage = { people: 1, invitations: 0, libraries: 1, snippets: 2, machines: 1 };
		const locals = { ...Billing.locals(account, { role: 'owner' }, usage), entitlements, seatCapacity: quantity, plan, trialAvailable: true, billingEnabled: true };
		const dom = new JSDOM(pug.renderFile('./views/ajax/subscription.pug', locals), { runScripts: 'outside-only', url: 'https://tr.n.lan' });
		const source = (await readFile('./public/app.js', 'utf8')).replace(/^import .*;$/gm, '').replace('const client = new TypeRelay();', '').replace('export { client };', 'window.TypeRelay = TypeRelay;');
		dom.window.eval(source);
		const client = Object.create(dom.window.TypeRelay.prototype);
		client.billingPending = 0;
		client.billingVersion = 0;
		const calls = [];
		client.request = async (...args) => { calls.push(args); return { scheduled_change: { plan, seat_quantity: quantity } }; };
		client.applyBilling = () => {};
		client.toast = () => {};
		return { dom, client, calls, document: dom.window.document };
	}
}

test('checkout forms expose per-user prices and Pro/Team seat ranges', async () => {
	const { dom, document } = await Fixture.open();
	try {
		assert.match(document.body.textContent, /Pro — \$4\/user\/month/);
		assert.match(document.body.textContent, /Team — \$8\/user\/month/);
		assert.equal(document.querySelector('#checkout-pro-seats').min, '1');
		assert.equal(document.querySelector('#checkout-pro-seats').max, '5');
		assert.equal(document.querySelector('#checkout-team-seats').min, '1');
		assert.equal(document.querySelector('#checkout-team-seats').value, '1');
		assert.doesNotMatch(document.body.textContent, /\$39|\$6\/month|5 people included/);
	} finally { dom.window.close(); }
});

test('both checkout and existing-plan changes send selected Pro/Team quantities', async () => {
	for (const [plan, selector, target, seats, endpoint] of [['free', '#checkout-pro-form', 'pro', 5, 'billing/checkout'], ['free', '#checkout-team-form', 'team', 1, 'billing/checkout'], ['pro', '#subscription-seats-form', 'pro', 3, 'billing/change'], ['team', '#change-plan-form', 'pro', 4, 'billing/change']]) {
		const { dom, client, calls, document } = await Fixture.open(plan, 2);
		try {
			const form = document.querySelector(selector);
			form.elements.seats.value = String(seats);
			const submitter = form.querySelector('[type="submit"]');
			await client.onSubmit({ target: form, submitter, preventDefault() {} });
			assert.equal(calls.length, 1);
			assert.equal(calls[0][0], endpoint);
			assert.equal(calls[0][2].plan, target);
			assert.equal(calls[0][2].seats, seats);
			assert.equal(calls[0][2].version, plan === 'free' ? undefined : Billing.changeVersion({ plan, billing: { status: 'active', seat_quantity: 2 } }));
			assert.equal(submitter.disabled, false);
		} finally { dom.window.close(); }
	}
});

test('starting Pro access updates collaboration controls without replacing members or report filters', async () => {
	const { dom, client, document } = await Fixture.open();
	try {
		const locals = { ctx: { role: 'owner', entitlements: { capabilities: { team: false } } }, team: { groups: [], members: [] } };
		locals.member = { _id: 'retained-member', user: 'another-user', role: 'member', profile: { name: 'Retained member', email: 'retained@example.test' } };
		const render = name => pug.renderFile(`./views/ajax/${name}.pug`, locals);
		document.body.insertAdjacentHTML('beforeend', `<section id="settings-pane-team">${render('team-plan-notice')}<div id="team-controls">${render('team-add')}<div id="team-members-column"><input id="member-filter" value="kept"></div></div><div id="team-groups-row">${render('team-groups')}</div></section><div>${render('statistics-scope')}<input id="report-filter" value="30"></div>`);
		const memberFilter = document.querySelector('#member-filter');
		const reportFilter = document.querySelector('#report-filter');
		document.querySelector('#team-members-column').insertAdjacentHTML('beforeend', render('member'));
		const memberRow = document.querySelector('[data-member="retained-member"]');
		const memberName = memberRow.querySelector('strong');
		assert.equal(memberRow.querySelector('[data-role]'), null);
		locals.ctx.entitlements.capabilities.team = true;
		delete client.applyBilling;
		client.trialCountdown = { refresh() {} };
		let initialized = false;
		client.rotateTeamPassword = () => { initialized = true; };
		const result = () => ({ entitlements: locals.ctx.entitlements, team_notice_html: render('team-plan-notice'), team_add_html: render('team-add'), team_groups_html: render('team-groups'), statistics_scope_html: render('statistics-scope'), member_actions: [{ id: locals.member._id, html: render('member-actions') }] });
		client.applyBilling(result());
		assert.ok(document.querySelector('#team-member-form'));
		assert.ok(document.querySelector('#new-group'));
		assert.ok(document.querySelector('#statistics-scope option[value="team"]'));
		assert.equal(initialized, true);
		assert.equal(document.querySelector('#member-filter'), memberFilter);
		assert.equal(document.querySelector('#report-filter'), reportFilter);
		assert.equal(document.querySelector('[data-member="retained-member"]'), memberRow);
		assert.equal(memberRow.querySelector('strong'), memberName);
		assert.equal(memberRow.querySelector('[data-role]').textContent, 'Make admin');
		locals.ctx.entitlements.capabilities.team = false;
		client.applyBilling(result());
		assert.equal(memberRow.querySelector('[data-role]'), null);
		assert.ok(memberRow.querySelector('[data-remove-member]'));
	} finally { dom.window.close(); }
});

for (const [key, selector, endpoint, identity] of [
	['checkout', '[data-cancel-pending-checkout]', 'billing/checkout/cancel', { session_id: 'secret-checkout' }],
	['scheduled_change', '[data-cancel-billing-change]', 'billing/change/cancel', { request: { key: 'secret-change' }, schedule_id: 'secret-schedule' }],
]) test(`cancel ${key} submits the rendered version even if the panel refreshes during confirmation`, async () => {
	const item = { ...identity, plan: 'pro', seat_quantity: 2, pending: true };
	const version = Billing.cancellationVersion(item);
	const { dom, client, calls, document } = await Fixture.open('free', 1, { [key]: item });
	try {
		assert.doesNotMatch(dom.serialize() + JSON.stringify(item), /secret-/);
		const button = document.querySelector(selector);
		client.confirm = async () => { button.replaceWith(document.createElement('button')); return true; };
		await client.onClick({ target: button });
		assert.equal(calls[0][0], endpoint);
		assert.equal(calls[0][2].version, version);
		assert.match(version, /^[a-f0-9]{64}$/);
	} finally { dom.window.close(); }
});

test('billing returns to the selected account on the verified origin', async () => {
	const { Server } = await import('../app.js');
	const { Auth } = await import('../services/auth.js');
	const ctx = { account: '0123456789abcdef01234567' };
	assert.equal(Server.subscriptionUrl({ ctx }), Auth.origin + '/?account=' + ctx.account + '#settings-subscription');
	assert.equal(Server.subscriptionUrl({ ctx, boundOrigin: 'https://team.example.test' }), 'https://team.example.test/?account=' + ctx.account + '#settings-subscription');
});

test('a pending add locks the submitted password and reports post-add failures without leaving stale invitations', async () => {
	const { dom, client, document } = await Fixture.open('team');
	try {
		const ctx = { role: 'owner', entitlements: { capabilities: { team: true } } };
		const render = (name, args = {}) => pug.renderFile('./views/ajax/' + name + '.pug', { ctx, ...args });
		const member = { _id: 'new', user: 'user', role: 'member', profile: { name: 'New user', email: 'user@example.test' } };
		document.body.insertAdjacentHTML('beforeend', render('team-add') + '<div id="members"></div><h6 id="invitations-heading"></h6><div id="invitations">' + ['revoked', 'other'].map(_id => render('invitation', { invitation: { _id } })).join('') + '</div>');
		const form = document.querySelector('#team-member-form');
		const submitter = form.querySelector('[type=submit]');
		const submit = () => client.onSubmit({ target: form, submitter, preventDefault() {} });
		form.elements.password.value = 'submitted';
		const pending = Promise.withResolvers();
		const notices = [];
		let calls = 0;
		client.request = async () => { calls++; return pending.promise; };
		client.rotateTeamPassword = () => { form.elements.password.value = 'next'; submitter.disabled = false; };
		client.refreshBilling = async () => { throw new Error('Offline'); };
		client.toast = (...args) => notices.push(args);
		const saving = submit();
		await client.onClick({ target: document.querySelector('#team-member-rotate-password') });
		await submit();
		assert.equal(form.inert, true);
		assert.equal(submitter.disabled, true);
		assert.equal(form.elements.password.value, 'submitted');
		assert.equal(calls, 1);
		pending.resolve({ member, html: render('member', { member }), option_html: render('group-member', { member, groupForm: null }), revoked_invitations: ['revoked'], welcome_email_failed: true });
		await saving;
		assert.equal(form.inert, false);
		assert.equal(form.elements.password.value, 'next');
		assert.equal(submitter.disabled, false);
		assert.ok(document.querySelector('[data-member="new"]'));
		assert.equal(document.querySelector('[data-invitation="revoked"]'), null);
		assert.ok(document.querySelector('[data-invitation="other"]'));
		assert.deepEqual(notices, [['User added. Could not send the welcome email. Could not refresh billing.', 'warning']]);
		client.removeInvitation('other');
		assert.equal(document.querySelector('#invitations-heading').hidden, true);
		client.request = async () => { throw new Error('Rejected'); };
		await submit();
		assert.equal(form.inert, false);
		assert.equal(form.elements.password.value, 'next');
		assert.equal(submitter.disabled, false);
		assert.deepEqual(notices.at(-1), ['Rejected', 'error']);
	} finally { dom.window.close(); }
});

test('adding and removing a member preserves group drafts and only advances a matching revision', async () => {
	const { dom, client, document } = await Fixture.open('team');
	try {
		const member = { _id: 'member', user: 'user', role: 'member', profile: { name: 'New teammate', email: 'member@example.test' } };
		const ctx = { role: 'owner', entitlements: { capabilities: { team: true } } };
		const team = { groups: ['current', 'stale'].map(_id => ({ _id, revision: 4, name: 'Staff', users: [] })), members: [] };
		const render = (name, args = {}) => pug.renderFile('./views/ajax/' + name + '.pug', { ctx, team, member, ...args });
		document.body.insertAdjacentHTML('beforeend', render('team-add') + render('team-groups') + '<div id="members"></div>');
		const add = document.querySelector('#team-member-form');
		const edit = document.querySelector('#group-form-current');
		edit.elements.name.value = 'Unsaved name';
		client.request = async () => ({ member, html: render('member'), option_html: render('group-member', { groupForm: null }) });
		client.rotateTeamPassword = () => {};
		await client.onSubmit({ target: add, submitter: add.querySelector('[type="submit"]'), preventDefault() {} });
		assert.equal(document.querySelectorAll('[data-group-form] option[value="user"]').length, 3);
		client.confirm = async () => true;
		client.libraries = new Map();
		client.request = async () => ({ removed: { user: member.user, groups: [{ id: 'current', revision: 5 }, { id: 'stale', revision: 6 }] } });
		await client.onClick({ target: document.querySelector('[data-remove-member]') });
		assert.equal(document.querySelector('[data-group="current"]').dataset.revision, '5');
		assert.equal(document.querySelector('[data-group="stale"]').dataset.revision, '4');
		assert.equal(document.querySelectorAll('[data-group-form] option[value="user"]').length, 0);
		assert.equal(edit.elements.name.value, 'Unsaved name');
		assert.equal(edit.isConnected, true);
	} finally { dom.window.close(); }
});

test('an externally edited subscription schedule refreshes billing with a warning', async () => {
	const { dom, client, document } = await Fixture.open('free', 1, { scheduled_change: { schedule_id: 'secret-schedule', plan: 'pro', seat_quantity: 2, pending: true } });
	try {
		const result = { canceled: false, warning: 'Review the schedule in Stripe.' };
		const notices = [];
		let refreshed;
		client.confirm = async () => true;
		client.request = async () => result;
		client.applyBilling = response => { refreshed = response; };
		client.toast = (...args) => notices.push(args);
		await client.onClick({ target: document.querySelector('[data-cancel-billing-change]') });
		assert.equal(refreshed, result);
		assert.deepEqual(notices, [[result.warning, 'warning']]);
	} finally { dom.window.close(); }
});

test('billing change reports cancellation and pending status without announcing success', async () => {
	const { dom, client, document } = await Fixture.open('pro', 2);
	try {
		const form = document.querySelector('#subscription-seats-form');
		const messages = [];
		client.toast = message => messages.push(message);
		for (const result of [{ canceled: true }, { scheduled_change: { pending: true } }, { scheduled_change: { pending: false } }]) {
			client.request = async () => result;
			await client.onSubmit({ target: form, submitter: form.querySelector('[type="submit"]'), preventDefault() {} });
		}
		assert.deepEqual(messages, ['Change canceled', 'Change pending', 'Change scheduled']);
	} finally { dom.window.close(); }
});

test('a late billing refresh cannot overwrite the trial or clear an open checkout draft', async () => {
	const { dom, client, document } = await Fixture.open();
	try {
		const old = document.querySelector('#subscription-content');
		const staleHtml = old.outerHTML;
		const trial = old.cloneNode(true);
		trial.querySelector('[data-start-trial]').remove();
		trial.querySelector('.alert').textContent = 'Your Pro trial is active.';
		old.insertAdjacentHTML('beforebegin', '<section id="settings-pane-subscription"></section>');
		document.querySelector('#settings-pane-subscription').append(old);
		delete client.applyBilling;
		client.trialCountdown = { refresh() {} };
		const fragments = Promise.withResolvers();
		const startTrial = Promise.withResolvers();
		const calls = [];
		client.request = path => { calls.push(path); return path === 'billing/fragments' ? fragments.promise : startTrial.promise; };
		const staleRefresh = client.refreshBilling();
		await client.onClick({ target: document.querySelector('[data-checkout-plan="team"]') });
		document.querySelector('#checkout-team-seats').value = '4';
		const starting = client.onClick({ target: document.querySelector('[data-start-trial]') });
		await client.refreshBilling();
		assert.deepEqual(calls, ['billing/fragments', 'billing/trial']);
		startTrial.resolve({ subscription_html: trial.outerHTML });
		await starting;
		fragments.resolve({ subscription_html: staleHtml });
		await staleRefresh;
		assert.match(document.querySelector('#subscription-content .alert').textContent, /Pro trial is active/);
		assert.equal(document.querySelector('#checkout-team-form').hidden, false);
		assert.equal(document.activeElement, document.querySelector('#checkout-team-seats'));
		assert.equal(document.activeElement.value, '4');
	} finally { dom.window.close(); }
});

test('a current billing refresh applies new seat defaults and preserves a draft entered during the request', async () => {
	const { dom, client, document } = await Fixture.open('pro', 2);
	const next = await Fixture.open('pro', 3);
	try {
		const old = document.querySelector('#subscription-content');
		old.insertAdjacentHTML('beforebegin', '<section id="settings-pane-subscription"></section>');
		document.querySelector('#settings-pane-subscription').append(old);
		delete client.applyBilling;
		client.trialCountdown = { refresh() {} };
		const response = Promise.withResolvers();
		client.request = () => response.promise;
		const refresh = client.refreshBilling();
		const seats = document.querySelector('#subscription-seats');
		seats.focus();
		seats.value = '5';
		response.resolve({ subscription_html: next.document.querySelector('#subscription-content').outerHTML });
		await refresh;
		const form = document.querySelector('#subscription-seats-form');
		assert.equal(form.dataset.version, next.document.querySelector('#subscription-seats-form').dataset.version);
		assert.equal(document.activeElement, form.elements.seats);
		assert.equal(form.elements.seats.value, '5');
		form.reset();
		assert.equal(form.elements.seats.value, '3');
	} finally { dom.window.close(); next.dom.window.close(); }
});
