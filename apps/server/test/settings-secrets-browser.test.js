import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { BrowserSource } from './browser-source.js';

for (const [formId, fields, listId, rowAttribute, secretId, endpoint] of [
	['access-token-form', '<input name="name" value="CLI">', 'access-tokens', 'data-access-token', 'access-token-secret', 'access-tokens'],
	['oauth-client-form', '<input name="client_name" value="Integration"><input name="redirect_uris" value="https://example.test/callback"><input name="token_endpoint_auth_method" value="client_secret_post">', 'oauth-clients', 'data-oauth-client', 'oauth-client-secret', 'oauth/clients'],
]) test(`${formId} keeps Settings open while creating a credential and discards a response from a closed modal`, async () => {
	const dom = new JSDOM(`<div id="settings" class="modal show"><form id="${formId}">${fields}<button type="submit">Create</button></form><div id="${listId}"></div><div id="${secretId}"></div></div>`, { runScripts: 'outside-only', url: 'https://tr.n.lan' });
	try {
		const { document, Event } = dom.window;
		dom.window.eval((await BrowserSource.script()).replace('export { client };', 'window.testClient = client;'));
		const client = dom.window.testClient;
		client.toast = message => assert.fail(message);
		const settings = document.getElementById('settings');
		const form = document.getElementById(formId);
		const secret = document.getElementById(secretId);
		const submit = () => client.onSubmit({ target: form, submitter: form.querySelector('button'), preventDefault() {} });
		const response = id => ({ id, html: `<div ${rowAttribute}="${id}">Created</div>`, secret_html: '<div><input data-secret-value value="one-time-secret"></div>' });
		const close = () => settings.dispatchEvent(new Event('hide.bs.modal', { cancelable: true }));
		const hidden = () => { settings.classList.remove('show'); settings.dispatchEvent(new Event('hidden.bs.modal')); };
		let request = Promise.withResolvers();
		client.request = (path, method) => { assert.equal(path, endpoint); assert.equal(method, 'POST'); return request.promise; };
		const pending = submit();
		assert.equal(close(), false);
		request.resolve(response('visible'));
		await pending;
		assert.equal(secret.querySelector('input').value, 'one-time-secret');
		assert.equal(close(), true);
		hidden();
		assert.equal(secret.childElementCount, 0);
		settings.classList.add('show');
		request = Promise.withResolvers();
		const late = submit();
		hidden();
		settings.classList.add('show');
		form.elements[0].value = 'Another draft';
		request.resolve(response('late'));
		await late;
		assert.ok(document.querySelector(`[${rowAttribute}="late"]`));
		assert.equal(secret.childElementCount, 0);
		assert.equal(form.elements[0].value, 'Another draft');
	} finally { dom.window.close(); }
});
