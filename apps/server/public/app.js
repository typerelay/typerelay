import { Statistics } from './statistics.js';
import { ProductNews } from './product-updates.js';
import { TrialCountdown } from './trial-countdown.js';
import { EmailConfirmation } from './email-confirmation.js';
import { TemplateRuntime } from './template-runtime.js';
import { TemplateEditor, TemplateFill } from './template-editor.js';
import { Abbreviation } from './abbreviation.js';
import { RichTextRuntime } from './rich-text-runtime.js';
import { PasswordField } from './password-field.js';
import { AiClient } from './ai.js';
class TypeRelay {
	account = document.querySelector('#workspace')?.dataset.account;
	avatarStyle = document.querySelector('#profile-avatar-style')?.value || 'initials';
	libraries = new Map();
	tombstones = new Map();
	formOperation = null;
	submitting = false;
	selected = document.querySelector('[data-editor]')?.dataset.editor || null;
	selectedSnippets = new Set();
	selectionAnchor = null;
	cursor = Number(document.querySelector('#workspace')?.dataset.cursor || 0);
	polling = false;
	trashItems = [];
	searchVersion = 0;
	settingsVersion = 0;
	settingsPending = 0;
	billingVersion = 0;
	billingPending = 0;
	tokensVersion = 0;
	oauthConsentsVersion = 0;
	oauthClientsVersion = 0;
	devicesVersion = 0;
	openVersion = 0;
	searchTimer = null;
	searchFocus = null;
	submit = null;
	constructor() {
		this.avatarPicker();
		document.addEventListener('error', event => { if (event.target.matches?.('.avatar-image')) event.target.hidden = true; }, true);
		this.ai = new AiClient({ local: false, request: (path, method, body, signal) => this.request('ai' + path, method, body, false, signal), identity: () => location.origin + ':' + this.account + ':' + document.querySelector('#workspace')?.dataset.user, notify: (message, icon) => this.toast(message, icon), manage: () => { bootstrap.Modal.getOrCreateInstance(document.querySelector('#settings')).show(); this.settingsTab('ai'); } });
		this.ai.bindSearch(document.querySelector('[data-ai-search]'), async () => ({}), result => this.openSearchResult(result.library, result.id, result.revision));
		this.statistics = new Statistics(this);
		this.templateEditor = new TemplateEditor(this); this.templateFill = new TemplateFill(this);
		this.trialCountdown = new TrialCountdown(this);
		this.emailConfirmation = new EmailConfirmation(this);
		document.querySelectorAll('.library').forEach(node => this.storeLibrary(JSON.parse(node.dataset.record)));
		document.addEventListener('input', event => {
			if (event.target.id === 'yaml') document.querySelector('#preview-result').textContent = '';
			if ((['trigger', 'personal-trigger'].includes(event.target.id) || event.target.hasAttribute('data-import-trigger')) && !event.isComposing) Abbreviation.field(event.target);
		});
		document.addEventListener('compositionend', event => { if (event.target.id === 'trigger') Abbreviation.field(event.target); });
		document.addEventListener('submit', event => this.onSubmit(event));
		document.addEventListener('invalid', event => {
			const row = event.target.closest('[data-import-entry]');
			if (!row?.hidden || event.target !== document.querySelector('#import-preview input:invalid')) return;
			this.renderImportPage(Math.floor([...document.querySelectorAll('#import-preview [data-import-entry]')].indexOf(row) / 15));
			event.target.focus();
		}, true);
		const settings = document.querySelector('#settings');
		settings?.addEventListener('hide.bs.modal', event => { if (this.settingsPending) event.preventDefault(); });
		settings?.addEventListener('hidden.bs.modal', () => { this.settingsVersion++; for (const secret of settings.querySelectorAll('[data-secret-value]')) secret.value = ''; settings.querySelector('#access-token-secret')?.replaceChildren(); settings.querySelector('#oauth-client-secret')?.replaceChildren(); });
		document.addEventListener('click', event => this.onClick(event).catch(error => this.toast(error.message, 'error')));
		document.querySelector('#search')?.addEventListener('input', () => {
			this.searchSelection = null;
			this.searchVersion++;
			this.searchAbort?.abort();
			document.querySelector('#search-results').replaceChildren();
			clearTimeout(this.searchTimer);
			this.searchTimer = setTimeout(() => this.filter().catch(error => this.toast(error.message, 'error')), 150);
		});
		document.addEventListener('keydown', event => this.keyboard(event));
		document.querySelector('#search-modal')?.addEventListener('shown.bs.modal', () => {
			document.querySelector('#search').focus();
			this.filter().catch(error => this.toast(error.message, 'error'));
		});
		document.querySelector('#search-modal')?.addEventListener('hide.bs.modal', () => { if (!this.searchClosing) this.searchSelection = null; });
		document.querySelector('#search-modal')?.addEventListener('hidden.bs.modal', () => { this.searchVersion++; clearTimeout(this.searchTimer); this.searchAbort?.abort(); this.searchFocus?.focus?.({ preventScroll: true }); if (this.searchFocus?.matches?.('[data-snippet]')) this.searchFocus.scrollIntoView({ block: 'center' }); });
		const shortcut = document.querySelector('#search-shortcut');
		if (shortcut && /Mac|iPhone|iPad/.test(navigator.platform)) shortcut.textContent = '⌘ K';
		document.querySelector('#account-switch')?.addEventListener('change', event => { location.href = '/?account=' + event.target.value; });
		document.addEventListener('change', async event => {
			if (event.target.id === 'trigger') Abbreviation.field(event.target);
			if (['snippet-type', 'code-language', 'code-indent', 'code-width'].includes(event.target.id)) await this.codeEditor().catch(error => this.toast(error.message, 'error'));
			if (event.target.id === 'shared') document.querySelectorAll('#members-select,#groups-select').forEach(field => { field.disabled = !event.target.checked; });
			if (event.target.hasAttribute('data-import-key')) { const field = document.querySelector('[data-import-trigger="' + event.target.dataset.importKey + '"]'); if (field) field.disabled = !event.target.checked || field.dataset.review === 'true'; this.syncImportButtons(); }
			if (event.target.id === 'import-file') { this.importSource = null; document.querySelector('#preview-import').disabled = false; document.querySelector('#import-preview').replaceChildren(); this.syncImportButtons(); }
			if (event.target.id === 'yaml-file') {
				const input = event.target, file = input.files[0], yaml = document.querySelector('#yaml'), version = this.formVersion;
				const current = () => input.isConnected && input.files[0] === file && version === this.formVersion;
				const preview = document.querySelector('#preview'), save = document.querySelector('#record-form button[type=submit]');
				document.querySelector('#preview-result').textContent = '';
				preview.disabled = save.disabled = !!file;
				yaml.readOnly = !!file;
				if (!file) return;
				try { const source = await file.text(); if (current()) yaml.value = source; }
				catch (error) { if (current()) { input.value = ''; this.toast(error.message, 'error'); } }
				if (input.isConnected && version === this.formVersion && (!input.files.length || input.files[0] === file)) yaml.readOnly = preview.disabled = save.disabled = false;
			}
			if (event.target.hasAttribute('data-white-label-file') && event.target.files[0]) await this.whiteLabelUpload(event.target).catch(error => this.toast(error.message, 'error'));
		});
		document.querySelector('#form-modal')?.addEventListener('hide.bs.modal', event => {
			if (this.submitting) return event.preventDefault();
			if (event.target.dataset.preserveEditor === 'true') return;
			this.ai.cancel();
			this.formVersion = (this.formVersion || 0) + 1;
			this.importSource = null; this.formAttempt = null;
		});
		document.querySelector('#form-modal')?.addEventListener('hidden.bs.modal', () => {
			const modal = document.querySelector('#form-modal');
			if (modal.dataset.preserveEditor === 'true') { delete modal.dataset.preserveEditor; return; }
			this.codeVersion = (this.codeVersion || 0) + 1; this.codeView?.destroy(); this.codeView = null; this.richView?.destroy(); this.richView = null;
			if (this.returnSettings) { this.returnSettings = false; bootstrap.Modal.getOrCreateInstance(document.querySelector('#settings')).show(); }
		});
		document.querySelector('#trash')?.addEventListener('show.bs.modal', () => this.loadTrash().catch(error => this.toast(error.message, 'error')));
		document.querySelector('#mobile-apps-modal')?.addEventListener('show.bs.modal', () => this.mobileApps());
		window.addEventListener('scroll', () => this.updateScrollTop(), { passive: true });
		window.addEventListener('resize', () => this.updateScrollTop());
		this.updateScrollTop();
		if (document.querySelector('#team-member-form')) this.rotateTeamPassword(false);
		if (this.account) {
			this.ai.refresh().catch(() => this.ai.update());
			if (location.hash === '#settings-ai') { bootstrap.Modal.getOrCreateInstance(document.querySelector('#settings')).show(); this.settingsTab('ai'); }
			if (location.hash === '#ai-create') { const library = [...this.libraries.values()].find(item => item.permissions.edit); if (library) this.editSnippet(library, null).catch(error => this.toast(error.message, 'error')); }
			if (location.hash === '#ai-edit') { const query = new URL(location.href).searchParams; const library = this.libraries.get(query.get('library')); if (library?.permissions.edit) this.editSnippet(library, query.get('snippet')).catch(error => this.toast(error.message, 'error')); }
			this.poll().catch(error => this.toast(error.message, 'error'));
			setInterval(() => this.poll().catch(() => {}), 30000);
			this.devices().catch(() => {});
			const invitation = new URL(location.href).searchParams.get('invite');
			if (invitation) this.accept(invitation);
			this.productNews = new ProductNews(this);
			this.trialCountdown.refresh();
			if (location.hash === '#settings-subscription') { bootstrap.Modal.getOrCreateInstance(document.querySelector('#settings')).show(); this.settingsTab('subscription'); }
			if (location.hash === '#settings-sso') { bootstrap.Modal.getOrCreateInstance(document.querySelector('#settings')).show(); this.settingsTab('sso'); }
		}
	}
	updateScrollTop() {
		const button = document.querySelector('#scroll-top');
		if (!button) return;
		const distance = document.documentElement.scrollHeight - window.innerHeight;
		const visible = distance > 0 && window.scrollY / distance > .5;
		button.classList.toggle('is-visible', visible);
		button.setAttribute('aria-hidden', String(!visible));
		button.tabIndex = visible ? 0 : -1;
	}
	async mobileApps() {
		const body = document.querySelector('#mobile-apps-modal-body');
		if (!body || body.dataset.loaded === 'true' || body.dataset.loading === 'true') return;
		body.dataset.loading = 'true';
		const loading = body.querySelector('.mobile-beta-loading');
		const error = body.querySelector('.mobile-beta-error');
		body.setAttribute('aria-busy', 'true');
		loading.classList.remove('d-none'); error.classList.add('d-none');
		try { body.innerHTML = await this.request('mobile-apps', 'GET', null, true); body.dataset.loaded = 'true'; }
		catch (failure) { loading.classList.add('d-none'); error.classList.remove('d-none'); }
		finally { body.setAttribute('aria-busy', 'false'); delete body.dataset.loading; }
	}
	toast(title, icon = 'success') { return Swal.fire({ toast: true, position: 'top-end', title, icon, timer: 3500, showConfirmButton: false }); }
	rotateTeamPassword(announce = true) {
		const input = document.querySelector('#team-member-password'); const status = document.querySelector('#team-member-password-status'); const submit = document.querySelector('#team-member-form button[type="submit"]');
		PasswordField.fill(input, status, submit, announce);
	}
	async copyTeamPassword() {
		const input = document.querySelector('#team-member-password'); const status = document.querySelector('#team-member-password-status');
		await PasswordField.copy(input, status, () => this.toast('Password copied'));
	}
	avatarPicker() {
		const select = document.querySelector('#profile-avatar-style');
		if (!select || select.tomselect || !globalThis.TomSelect) return;
		const render = item => document.querySelector('template[data-avatar-option="' + CSS.escape(item.value) + '"]').content.firstElementChild.cloneNode(true);
		new globalThis.TomSelect(select, { plugins: ['dropdown_input'], maxItems: 1, maxOptions: 30, create: false, sortField: { field: '$order', direction: 'asc' }, render: { option: render, item: render }, onChange: value => { const option = document.querySelector('template[data-avatar-option="' + CSS.escape(value) + '"]'); if (!option) return; const picture = option.content.querySelector('.avatar-picture').cloneNode(true); picture.dataset.viewerAvatar = 'preview'; document.querySelector('#profile-avatar-preview').replaceChildren(picture); }, onInitialize() { this.control_input.removeAttribute('placeholder'); this.control_input.setAttribute('aria-label', 'Search avatar styles'); } });
	}
	async request(path, method = 'GET', body, raw = false, signal) {
		const response = await fetch(path.startsWith('/') ? path : '/api/v2/' + path, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content, 'X-Account-Id': this.account || '', 'X-TypeRelay-Personal-Abbreviations': '1', 'X-TypeRelay-Web': '1' }, body: body ? JSON.stringify({ operation_id: crypto.randomUUID(), ...body }) : undefined, signal });
		if (!response.ok) { const result = await response.json(); const error = new Error(result.error); Object.assign(error, result); throw error; }
		if (response.headers.get('X-CSRF-Token')) document.querySelector('meta[name=csrf-token]').content = response.headers.get('X-CSRF-Token');
		return raw ? response.text() : response.json();
	}
	async recordRequest(path, method, body) {
		if (!this.submitting || !this.formOperation) return this.request(path, method, body);
		const fingerprint = JSON.stringify([path, method, body]);
		const prior = this.formAttempt?.id === this.formOperation && this.formAttempt;
		let base = prior?.base;
		if (prior && prior.fingerprint !== fingerprint) {
			const receipt = await this.request('operations/' + prior.id);
			if (receipt.found) {
				const saved = receipt.saved_revision;
				const change = body.changes?.[0];
				const snippet = receipt.library?.snippets.find(item => item.id === change?.id);
				if (path === prior.path && change && snippet && saved === snippet.revision && !receipt.conflicts?.length && receipt.library.audience === body.destination_audience) {
					const { id, revision, title, trigger, content } = snippet;
					base = { id, revision, title, trigger, content };
				} else if (path === prior.path && saved && body.base_revision != null && !body.conflict && !body.changes && (receipt.library?.revision === saved || receipt.personal_abbreviations?.some(row => row.snippet === receipt.personal_snippet && row.revision === saved))) {
					base = { revision: saved };
				} else {
					await this.poll();
					throw Error('The previous save completed. Review the saved version before submitting your changes.');
				}
				this.formOperation = crypto.randomUUID();
			}
			// A missing receipt may still be in flight. Keep its ID so only one request can commit.
		}
		if (base && body.changes) Object.assign(body.changes[0], { base, base_revision: base.revision });
		else if (base && body.items) body.items[0].base_revision = base.revision;
		else if (base) body.base_revision = base.revision;
		this.formAttempt = { id: this.formOperation, path, fingerprint, base };
		try { return await this.request(path, method, { operation_id: this.formOperation, ...body }); }
		catch (error) {
			if (error.message === 'Operation ID already used with different content') this.formAttempt.fingerprint = null;
			throw error;
		}
	}
	async upload(path, data) {
		const response = await fetch('/api/v2/' + path, { method: 'POST', headers: { 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content, 'X-Account-Id': this.account || '', 'X-TypeRelay-Personal-Abbreviations': '1' }, body: data });
		if (!response.ok) { const result = await response.json(); const error = new Error(result.error); Object.assign(error, result); throw error; }
		return response.json();
	}
	async bundle(file) { const response = await fetch('/api/v2/import/bundle', { method: 'POST', headers: { 'Content-Type': 'application/zip', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content, 'X-Account-Id': this.account || '', 'X-TypeRelay-Web': '1', 'X-Operation-Id': this.formOperation }, body: file }); const result = await response.json(); if (!response.ok) throw new Error(result.error); return result; }
	fragment(html) { const template = document.createElement('template'); template.innerHTML = html; for (const image of template.content.querySelectorAll('[data-viewer-avatar] .avatar-image')) { if (this.avatarStyle) { const url = new URL(image.src); const path = url.pathname.split('/'); path[2] = this.avatarStyle; url.pathname = path.join('/'); image.src = url.href; } } for (const time of template.content.querySelectorAll('time[data-local-time]')) time.textContent = new Date(time.dateTime).toLocaleString(); for (const time of template.content.querySelectorAll('time[data-local-date]')) time.textContent = new Date(time.dateTime).toLocaleDateString(); return template.content.firstElementChild; }
	update(selector, container, html, before) {
		const old = typeof selector === 'string' ? document.querySelector(selector) : selector;
		const next = this.fragment(html);
		const outerFocused = old === document.activeElement;
		const action = old?.matches('[data-snippet]') && old.contains(document.activeElement) && document.activeElement.getAttributeNames().find(name => name.endsWith('-snippet'));
		const focused = old?.contains(document.activeElement) ? [...old.querySelectorAll('button,input,select,textarea,a')].indexOf(document.activeElement) : -1;
		const scroll = { x: window.scrollX, y: window.scrollY };
		if (old) old.replaceWith(next); else document.querySelector(container).append(next);
		if (before !== undefined) document.querySelector(container).insertBefore(next, before);
		if (outerFocused) next.focus({ preventScroll: true });
		else if (action) (next.querySelector('[' + action + ']:not(:disabled)') || next).focus({ preventScroll: true });
		else if (focused >= 0) next.querySelectorAll('button,input,select,textarea,a')[focused]?.focus({ preventScroll: true });
		if (window.scrollX !== scroll.x || window.scrollY !== scroll.y) window.scrollTo(scroll.x, scroll.y);
		return next;
	}
	storeLibrary(library) {
		// Keep the editor alias in memory without transmitting the expansion twice.
		for (const snippet of library.snippets || []) snippet.replace ??= snippet.content?.markdown ?? snippet.content?.text;
		this.libraries.set(library._id, library);
	}
	applyPersonal(overrides, sequence, retained = []) {
		if (sequence < (this.personalSequence || 0)) return;
		this.personalSequence = sequence ?? this.personalSequence;
		const personal = new Map(overrides.map(row => [row.snippet, row]));
		for (const row of retained) if (row.revision > (personal.get(row.snippet)?.revision || 0)) personal.set(row.snippet, row);
		const counts = new Map();
		const changes = [];
		for (const library of this.libraries.values()) for (const snippet of library.snippets) {
			const override = library.shared && personal.get(snippet.id);
			const current = override && override.revision > (snippet.personal?.revision || 0) ? override : snippet.personal;
			const trigger = (library.shared ? current?.trigger : null) ?? snippet.trigger;
			if (trigger) counts.set(trigger, (counts.get(trigger) || 0) + 1);
			changes.push({ library, snippet, current, trigger });
		}
		let changed = false;
		for (const { library, snippet, current, trigger } of changes) {
			const collision = counts.get(trigger) > 1;
			if (snippet.personal === current && (snippet.effective_trigger ?? snippet.trigger) === trigger && !!snippet.abbreviation_collision === collision) continue;
			changed = true;
			Object.assign(snippet, { personal: current, effective_trigger: trigger, abbreviation_collision: collision });
			if (this.selected !== library._id) continue;
			const node = document.querySelector('#snippets [data-snippet="' + snippet.id + '"]');
			if (node) this.updateAbbreviation(node, snippet);
		}
		return changed;
	}
	keepNewerOverrides(previous, library) {
		if (!previous?.shared || !library.shared) return;
		// A personal edit does not advance the shared library or snippet revision.
		const revisions = new Map(library.snippets.map(row => [row.id, row.personal?.revision || 0]));
		const newer = previous.snippets.filter(row => row.personal?.revision > revisions.get(row.id)).map(row => row.personal);
		if (newer.length) this.applyPersonal(newer);
	}
	updateAbbreviation(node, snippet) {
		const trigger = snippet.effective_trigger ?? snippet.trigger;
		const title = snippet.title || trigger || 'Untitled snippet';
		const heading = node.querySelector('h3');
		if (heading.textContent !== title) {
			heading.textContent = title;
			node.setAttribute('aria-label', 'Snippet ' + title + ' — Enter to edit');
			node.querySelector('[data-select-snippet]').setAttribute('aria-label', 'Select ' + title);
		}
		const label = node.querySelector('[data-abbreviation]');
		if (label.textContent !== (trigger || '')) label.textContent = trigger || '';
		label.hidden = !snippet.title || !trigger;
		node.querySelector('[data-collision]').hidden = !snippet.abbreviation_collision;
		node.querySelector('[data-personal-conflict]').hidden = !snippet.personal?.conflicts?.length;
	}
	async apply(result, accessConfirmed = false, deferSearch = false, retained) {
		const personalChanged = result.personal_abbreviations && this.applyPersonal(result.personal_abbreviations, result.personal_sequence);
		if (result.purged) for (const id of result.purged) {
			const previous = this.libraries.get(id);
			if (previous) await this.apply({ library: { ...previous, deleted: true } }, false, true);
		}
		const removed = result.access_removed;
		const library = removed ? { _id: removed.id, revision: removed.revision, deleted: true } : result.library;
		if (!library) {
			if (personalChanged || this.searchDirty) await this.refreshSearch(deferSearch);
			return;
		}
		const prior = this.libraries.get(library._id);
		// Trash and restore both bump the revision, so order every update, deletions included, by revision.
		if (prior && prior.revision > library.revision) return;
		// Only a fresh access manifest can reverse a revocation. An older request can return the same or a newer revision.
		const tombstone = this.tombstones.get(library._id);
		if (!library.deleted && this.revoked?.has(library._id) && !accessConfirmed) return;
		if (tombstone > library.revision || (tombstone === library.revision && (library.deleted || !accessConfirmed))) return;
		// A moved snippet can arrive in a different library later in this batch.
		if (retained && prior?.shared) for (const row of prior.snippets) if (row.personal?.revision) retained.push(row.personal);
		this.storeLibrary(library);
		if (library.deleted) {
			if (removed) {
				(this.revoked ??= new Set()).add(library._id);
				for (const button of document.querySelectorAll('[data-resolve][data-library="' + library._id + '"]')) button.closest('[data-conflict]')?.remove();
			}
			this.tombstones.set(library._id, library.revision);
			this.ai?.removeLibrary(library._id);
			for (const row of document.querySelectorAll('[data-search-library="' + library._id + '"]')) row.remove();
			document.querySelector('[data-id="' + library._id + '"]')?.remove();
			this.libraries.delete(library._id);
			if (this.selected === library._id) { document.querySelector('[data-editor]')?.remove(); this.selected = null; }
			return this.refreshSearch(deferSearch);
		}
		this.revoked?.delete(library._id);
		this.tombstones.delete(library._id);
		const html = result.html || await this.request('fragments/library/' + library._id, 'GET', null, true);
		if (this.tombstones.get(library._id) >= library.revision || this.libraries.get(library._id)?.revision > library.revision) return;
		this.update('[data-id="' + library._id + '"]', '#libraries', html);
		if (this.selected === library._id && result.fragments) {
			document.querySelector('[data-library-title]').textContent = library.name;
			document.querySelector('[data-library-settings]').hidden = !library.permissions.manage;
			document.querySelector('[data-add-snippet]').hidden = !library.permissions.edit;
			const ids = new Set(library.snippets.map(snippet => snippet.id));
			const nodes = new Map();
			for (const node of document.querySelectorAll('#snippets [data-snippet]')) {
				if (ids.has(node.dataset.snippet)) nodes.set(node.dataset.snippet, node);
				else node.remove();
			}
			let before = null;
			const previous = new Map(prior?.snippets?.map(row => [row.id, row]));
			const fragments = new Map(result.fragments.map(fragment => [fragment.id, fragment]));
			for (const snippet of [...library.snippets].reverse()) {
				const fragment = fragments.get(snippet.id);
				if (!fragment) continue;
				let node = nodes.get(fragment.id);
				if (!node || Number(node.dataset.revision) < fragment.revision || prior?.permissions.edit !== library.permissions.edit || prior?.shared !== library.shared) node = this.update(node, '#snippets', fragment.html, before);
				else {
					const old = previous.get(snippet.id);
					if (old?.abbreviation_collision !== snippet.abbreviation_collision || old?.effective_trigger !== snippet.effective_trigger || old?.personal?.revision !== snippet.personal?.revision) this.updateAbbreviation(node, snippet);
				}
				before = node;
			}
		}
		if (!retained) this.keepNewerOverrides(prior, library);
		const node = document.querySelector('[data-id="' + library._id + '"]');
		node?.classList.toggle('active-library', this.selected === library._id);
		node?.setAttribute('aria-pressed', String(this.selected === library._id));
		this.syncSelection();
		this.updateScrollTop();
		await this.refreshSearch(deferSearch);
	}
	async refreshSearch(defer = false) {
		this.searchDirty = !!document.querySelector('#search-modal')?.classList.contains('show');
		if (!this.searchDirty || defer) { ++this.searchVersion; this.searchAbort?.abort(); clearTimeout(this.searchTimer); return; }
		try { await this.filter(); }
		catch { this.toast('Could not refresh search results. Sync will retry.', 'warning'); }
	}
	async filter() {
		const input = document.querySelector('#search');
		if (!input) return;
		const query = input.value;
		clearTimeout(this.searchTimer);
		const version = ++this.searchVersion;
		this.searchAbort?.abort();
		const abort = this.searchAbort = new AbortController();
		let html;
		try { html = await this.request('search?q=' + encodeURIComponent(query), 'GET', null, true, abort.signal); } catch (error) { if (error.name === 'AbortError') return; throw error; }
		if (version !== this.searchVersion || query !== input.value) return;
		const results = document.querySelector('#search-results');
		const focused = results.contains(document.activeElement) && document.activeElement.dataset;
		results.replaceChildren(this.fragment(html));
		this.searchDirty = false;
		if (focused?.searchLibrary) {
			const replacement = [...results.querySelectorAll('[data-search-library]')].find(row => row.dataset.searchLibrary === focused.searchLibrary && row.dataset.searchSnippet === focused.searchSnippet);
			(replacement || input).focus({ preventScroll: true });
		}
		return version;
	}
	openSearch() {
		if (!this.account || document.querySelector('.modal.show:not(#search-modal)')) return;
		if (!document.querySelector('#search-modal').classList.contains('show')) {
			this.formVersion = (this.formVersion || 0) + 1;
			this.searchSelection = null;
			this.searchFocus = document.activeElement;
		}
		bootstrap.Modal.getOrCreateInstance(document.querySelector('#search-modal')).show();
		document.querySelector('#search').focus();
	}
	checkSearchSnippet(library, id, revision) {
		const snippet = library?.state === 'active' && library.snippets.find(entry => entry.id === id);
		if (!snippet || (revision !== undefined && snippet.revision !== revision)) throw new Error('This snippet changed. Search again.');
	}
	async openSearchResult(id, snippet, revision) {
		const modal = document.querySelector('#search-modal');
		if (!modal.classList.contains('show')) return;
		const selection = this.searchSelection = {};
		const current = () => this.searchSelection === selection;
		const opening = this.open(id, { snippet, revision, current });
		const version = this.openVersion;
		if (!await opening || !current() || version !== this.openVersion) return;
		this.searchFocus = snippet ? null : document.querySelector('[data-id="' + id + '"]');
		await new Promise(resolve => {
			modal.addEventListener('hidden.bs.modal', resolve, { once: true });
			this.searchClosing = true;
			try { bootstrap.Modal.getInstance(modal).hide(); } finally { this.searchClosing = false; }
		});
		if (!snippet || !current() || version !== this.openVersion) return;
		const library = this.libraries.get(id);
		this.checkSearchSnippet(library, snippet, revision);
		if (revision === undefined) await this.editSnippet(library, snippet);
		else {
			const node = document.querySelector('#snippets [data-snippet="' + CSS.escape(snippet) + '"]');
			node?.focus();
			node?.scrollIntoView?.({ block: 'center' });
		}
	}
	settingsTab(id, focus = false) {
		const tab = document.querySelector('[data-settings-tab="' + id + '"]');
		if (!tab) return;
		document.querySelectorAll('[data-settings-tab]').forEach(button => {
			const selected = button === tab;
			button.classList.toggle('active', selected);
			button.setAttribute('aria-selected', String(selected));
			button.tabIndex = selected ? 0 : -1;
		});
		document.querySelectorAll('.settings-pane').forEach(pane => { pane.hidden = pane.id !== 'settings-pane-' + id; });
		if (focus) tab.focus();
		if (id === 'tokens') Promise.all([this.tokens(), this.oauth()]).catch(error => this.toast(error.message, 'error'));
		if (id === 'devices') this.devices().catch(error => this.toast(error.message, 'error'));
		if (id === 'ai') this.ai.loadSettings(document.querySelector('#settings-pane-ai')).catch(error => this.toast(error.message, 'error'));
		if (id === 'whiteLabel') this.refreshWhiteLabel().catch(error => this.toast(error.message, 'error'));
		if (id === 'subscription') this.refreshBilling().catch(error => this.toast(error.message, 'error'));
		if (id === 'sso') document.dispatchEvent(new Event('sso-settings-open'));
	}
	applyBilling(result, submitted) {
		const pane = document.querySelector('#settings-pane-subscription');
		if (result.subscription_html && pane) {
			const old = pane.querySelector('#subscription-content');
			const focused = document.activeElement;
			const focusedForm = focused.form;
			this.update('#subscription-content', '#settings-pane-subscription', result.subscription_html);
			for (const form of old?.querySelectorAll('[data-billing-change], [data-billing-checkout]') || []) {
				const next = document.getElementById(form.id);
				if (!next || next.dataset.plan !== form.dataset.plan) continue;
				const seats = form.elements.seats;
				if (seats.value !== seats.defaultValue && (form !== submitted?.form || seats.value !== submitted.value)) next.elements.seats.value = seats.value;
				if (form.hasAttribute('data-billing-checkout')) next.hidden = form.hidden;
				if (focusedForm === form && !next.hidden) [...next.elements][[...form.elements].indexOf(focused)]?.focus({ preventScroll: true });
			}
		}
		if (result.trial_html) this.update('#billing-nav-action', 'header .d-flex', result.trial_html);
		this.trialCountdown.refresh();
		const teamControl = document.querySelector('#team-add-container');
		if (teamControl && result.team_add_html && teamControl.dataset.teamCapability !== String(result.entitlements.capabilities.team)) {
			this.update('#team-plan-notice', '#settings-pane-team', result.team_notice_html);
			this.update('#team-add-container', '#team-controls', result.team_add_html);
			this.update('#team-groups-container', '#team-groups-row', result.team_groups_html);
			for (const member of result.member_actions || []) { const actions = document.getElementById('member-actions-' + member.id); if (actions) actions.replaceWith(this.fragment(member.html)); }
			document.querySelector('#team-members-column')?.classList.toggle('col-lg-7', !document.querySelector('#team-add-container').hidden);
			if (document.querySelector('#team-member-form')) this.rotateTeamPassword(false);
			const scope = document.querySelector('#statistics-scope');
			if (scope) { const selected = scope.value; scope.replaceWith(this.fragment(result.statistics_scope_html)); const replacement = document.querySelector('#statistics-scope'); replacement.value = [...replacement.options].some(option => option.value === selected) ? selected : 'personal'; }
		}
		if (Object.hasOwn(result, 'tokens_form_html')) { if (result.tokens_form_html && !document.querySelector('#access-token-form')) document.querySelector('#access-token-form-container')?.replaceChildren(this.fragment(result.tokens_form_html)); else if (!result.tokens_form_html) document.querySelector('#access-token-form')?.remove(); }
		if (Object.hasOwn(result, 'oauth_client_form_html')) { if (result.oauth_client_form_html && !document.querySelector('#oauth-client-form')) document.querySelector('#oauth-client-form-container')?.replaceChildren(this.fragment(result.oauth_client_form_html)); else if (!result.oauth_client_form_html) document.querySelector('#oauth-client-form')?.remove(); }
	}
	async refreshBilling() {
		if (!document.querySelector('#settings-pane-subscription') || this.billingPending) return;
		const version = ++this.billingVersion;
		const result = await this.request('billing/fragments');
		if (version === this.billingVersion) this.applyBilling(result);
	}
	async changeBilling(path, body, submitted) {
		this.billingVersion++;
		this.billingPending++;
		try {
			const result = await this.request(path, 'POST', body);
			if (!result.url) this.applyBilling(result, submitted);
			return result;
		} finally { this.billingPending--; }
	}
	applyWhiteLabel(result, savedHostname) {
		const hostname = document.querySelector('#white-label-hostname');
		const draft = hostname && hostname.value !== (savedHostname ?? hostname.defaultValue) ? hostname.value : null;
		const focused = document.querySelector('#white-label-content')?.contains(document.activeElement) ? document.activeElement : null;
		const focusSelector = focused?.id ? '#' + CSS.escape(focused.id) : null;
		const selection = focused?.selectionStart == null ? null : [focused.selectionStart, focused.selectionEnd, focused.selectionDirection];
		if (result.html) {
			const content = this.update('#white-label-content', '#settings-pane-whiteLabel', result.html);
			const next = content.querySelector('#white-label-hostname');
			if (next && draft !== null) next.value = draft;
		}
		if (focusSelector) { const next = document.querySelector(focusSelector); next?.focus({ preventScroll: true }); if (selection && next?.setSelectionRange) next.setSelectionRange(...selection); }
		if (result.brand_html) this.update('header .brand', '.brand-link', result.brand_html);
		if (result.settings) document.querySelector('link[rel="icon"]').href = result.settings.favicon_url || '/assets/favicon.ico';
	}
	async whiteLabelRequest(path, method = 'GET', body, button) {
		let restoreFocus = button && button === document.activeElement;
		const trackFocus = event => { if (event.target !== button && event.target !== document.body) restoreFocus = false; };
		if (restoreFocus) document.addEventListener('focusin', trackFocus);
		if (button) button.disabled = true;
		try { return await this.loadWhiteLabel(() => this.request(path, method, body), method !== 'GET', path === 'white-label/domain' && method === 'PUT' ? body.hostname : undefined); }
		finally { if (button) button.disabled = false; document.removeEventListener('focusin', trackFocus); if (restoreFocus && document.activeElement === document.body) document.getElementById(button.id)?.focus({ preventScroll: true }); }
	}
	async loadWhiteLabel(load, write, savedHostname) {
		if (!write && this.whiteLabelPending) return;
		const version = this.whiteLabelVersion = (this.whiteLabelVersion || 0) + 1;
		if (write) this.whiteLabelPending = (this.whiteLabelPending || 0) + 1;
		try {
			const result = await load();
			if (version === this.whiteLabelVersion) this.applyWhiteLabel(result, savedHostname);
			else if (write) this.whiteLabelRecheck = true;
			return result;
		} catch (error) {
			if (version === this.whiteLabelVersion) this.applyWhiteLabel(error);
			else if (write && error.settings) this.whiteLabelRecheck = true;
			if (write || version === this.whiteLabelVersion) throw error;
		} finally {
			if (write) this.whiteLabelPending--;
			if (write && !this.whiteLabelPending && this.whiteLabelRecheck) {
				this.whiteLabelRecheck = false;
				void this.refreshWhiteLabel().catch(() => this.toast('Could not refresh branding settings.', 'warning'));
			}
		}
	}
	async refreshWhiteLabel() { await this.whiteLabelRequest('white-label'); }
	async whiteLabelUpload(input) {
		input.disabled = true;
		try { const data = new FormData(); data.append('file', input.files[0]); data.append('url', input.dataset.url); await this.loadWhiteLabel(() => this.upload('white-label/assets/' + input.dataset.whiteLabelFile, data), true); this.toast('Brand asset saved'); } finally { input.disabled = false; }
	}
	async tokens() {
		await this.rows('access-tokens', 'data-access-token', '#access-tokens', 'tokensVersion');
	}
	showSettingsSecret(form, version, container, html) {
		if (version !== this.settingsVersion || !form.isConnected || !form.closest('#settings.show')) return;
		document.querySelector(container).replaceChildren(...(html ? [this.fragment(html)] : []));
		form.reset();
	}
	async rows(path, attribute, container, versionName) {
		if (!document.querySelector(container)) return;
		const version = ++this[versionName]; const rows = await this.request(path); if (version !== this[versionName]) return;
		const ids = new Set(rows.map(row => row.id));
		for (const row of rows) this.update('[' + attribute + '="' + row.id + '"]', container, row.html);
		for (const node of document.querySelectorAll('[' + attribute + ']')) if (!ids.has(node.getAttribute(attribute))) node.remove();
	}
	async oauth() {
		if (!document.querySelector('#oauth-pane')) return;
		const config = await this.request('oauth/config');
		for (const [id, value] of [['oauth-mcp-endpoint', config.mcp_endpoint], ['oauth-issuer', config.issuer], ['oauth-resource-metadata', config.resource_metadata_url], ['oauth-auth-metadata', config.authorization_server_metadata_url]]) { const node = document.querySelector('#' + id); if (node) node.textContent = value; }
		await Promise.all([this.rows('oauth/consents', 'data-oauth-consent', '#oauth-consents', 'oauthConsentsVersion'), this.rows('oauth/clients', 'data-oauth-client', '#oauth-clients', 'oauthClientsVersion')]);
	}
	async copySecret(button) {
		const input = button.closest('[data-token-secret],[data-oauth-client-secret]')?.querySelector('[data-secret-value]');
		if (!input?.value) throw new Error('Secret is unavailable');
		if (navigator.clipboard?.writeText && window.isSecureContext) { try { await navigator.clipboard.writeText(input.value); this.toast('Secret copied'); return; } catch {} }
		input.focus({ preventScroll: true }); input.select(); input.setSelectionRange?.(0, input.value.length); if (typeof document.execCommand !== 'function' || !document.execCommand('copy')) throw new Error('Could not copy secret');
		this.toast('Secret copied');
	}
	keyboard(event) {
		if (!this.account || event.isComposing) return;
		const editing = event.target.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]');
		const command = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !event.altKey;
		if (command || (event.key === '/' && !editing && !event.ctrlKey && !event.metaKey && !event.altKey)) {
			if (document.querySelector('.modal.show:not(#search-modal)')) return;
			event.preventDefault(); this.openSearch(); return;
		}
		const tab = event.target.closest?.('[data-settings-tab]');
		if (tab && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
			const tabs = [...document.querySelectorAll('[data-settings-tab]')];
			const current = tabs.indexOf(tab);
			const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + tabs.length) % tabs.length;
			event.preventDefault(); this.settingsTab(tabs[index].dataset.settingsTab, true); return;
		}
		if (document.querySelector('#search-modal').classList.contains('show')) {
			const results = [...document.querySelectorAll('.search-result')];
			const index = results.indexOf(document.activeElement);
			if (['ArrowDown', 'ArrowUp'].includes(event.key) && results.length) {
				event.preventDefault();
				results[index < 0 ? (event.key === 'ArrowDown' ? 0 : results.length - 1) : (index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length].focus();
			} else if (event.key === 'Enter' && event.target.id === 'search') {
				event.preventDefault();
				if (event.repeat) return;
				if (results.length) results[0].click();
				else this.filter().then(version => {
					if (version === this.searchVersion && document.activeElement === event.target && document.querySelector('#search-modal').classList.contains('show')) document.querySelector('.search-result')?.click();
				}).catch(error => this.toast(error.message, 'error'));
			}
			return;
		}
		if (event.target.matches?.('.snippet[data-snippet]') && ['Enter', ' '].includes(event.key)) {
			event.preventDefault(); this.editSnippet(this.libraries.get(this.selected), event.target.dataset.snippet).catch(error => this.toast(error.message, 'error')); return;
		}
		if (event.target.matches?.('.library') && ['Enter', ' '].includes(event.key)) {
			event.preventDefault(); this.open(event.target.dataset.id).catch(error => this.toast(error.message, 'error'));
		}
	}
	samePermissions(a, b) {
		return a.permissions?.edit === b.permissions?.edit && a.permissions?.manage === b.permissions?.manage;
	}
	async open(id, { snippet, revision, current: wanted = () => true } = {}) {
		this.formVersion = (this.formVersion || 0) + 1;
		const version = ++this.openVersion;
		const initial = this.libraries.get(id);
		const currentRequest = () => version === this.openVersion && wanted();
		let result;
		try { result = await this.request('editor/' + id + '?format=json'); }
		catch (error) { if (currentRequest()) throw error; return; }
		if (!currentRequest()) return;
		const current = this.libraries.get(id);
		if (this.revoked?.has(id) || this.tombstones.get(id) >= result.library.revision || current?.revision > result.library.revision || (current !== initial && current?.revision === result.library.revision && !this.samePermissions(current, result.library))) throw new Error('Library changed. Open it again.');
		if (snippet) this.checkSearchSnippet(result.library, snippet, revision);
		if (this.selected !== id) { this.selectedSnippets.clear(); this.selectionAnchor = null; }
		this.selected = id;
		this.storeLibrary(result.library);
		this.update('[data-id="' + id + '"]', '#libraries', result.card);
		document.querySelector('#editor').replaceChildren(this.fragment(result.html));
		this.keepNewerOverrides(current, result.library);
		this.syncSelection();
		this.updateScrollTop();
		document.querySelectorAll('.library').forEach(node => {
			node.classList.toggle('active-library', node.dataset.id === id);
			node.setAttribute('aria-pressed', String(node.dataset.id === id));
		});
		return result.library;
	}
	async snippetValue(fields) {
		const text = fields.get('replace');
		const type = TemplateRuntime.storageType(fields.get('type') || 'plain_text', text, this.templateEditor.variables, this.templateEditor.original);
		const template = text && ['template', 'rich_text'].includes(type) ? await this.templateEditor.content() : this.templateEditor;
		const value = { trigger: fields.get('trigger') || null, title: fields.get('title') || '' };
		if (type === 'rich_text') return { ...value, content: { version: 2, type, markdown: this.richView?.content() || text, variables: template?.variables || {} } };
		return { ...value, content: { version: 1, type, text, ...(type === 'template' ? { variables: template.variables || {} } : {}), ...(type === 'code' ? { language: fields.get('language') || 'plain_text' } : {}) } };
	}
	async assetFile(file) { const response = await fetch('/api/v2/assets', { method: 'POST', headers: { 'Content-Type': file.type, 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content, 'X-Account-Id': this.account || '', 'X-TypeRelay-Personal-Abbreviations': '1' }, body: file }); if (!response.ok) throw new Error((await response.json()).error); return response.json(); }
	async richAssets(content) { const first = await RichTextRuntime.render(content, {}, true); const assets = {}; for (const id of first.assets) { const response = await fetch('/api/v2/assets/' + id, { headers: { 'X-Account-Id': this.account || '' } }); if (!response.ok) throw new Error('Could not load rich-text image'); const blob = await response.blob(); assets[id] = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(blob); }); } return assets; }
	async copyRich(content, values, current) {
		const assets = await this.richAssets(content);
		const rendered = await RichTextRuntime.render(content, values, false, new Date(), assets);
		if (!current()) return;
		try { await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([rendered.text], { type: 'text/plain' }), 'text/html': new Blob([rendered.html], { type: 'text/html' }) })]); }
		catch {
			if (!current()) return;
			await navigator.clipboard.writeText(rendered.text);
			if (current()) this.toast('This browser copied the plain-text fallback');
		}
		return rendered;
	}
	async codeEditor() {
		this.templateEditor.attach();
		const version = this.codeVersion = (this.codeVersion || 0) + 1;
		if (!document.querySelector('#snippet-type')) return;
		const code = document.querySelector('#snippet-type').value === 'code';
		const rich = document.querySelector('#snippet-type').value === 'rich_text';
		document.querySelector('#code-options').hidden = !code;
		document.querySelector('#rich-options').hidden = !rich;
		if (!code) { this.codeView?.destroy(); this.codeView = null; }
		if (!rich) { this.richView?.destroy(); this.richView = null; }
		if (rich) {
			const { RichEditor } = await import('./generated/rich-editor.js');
			if (version !== this.codeVersion || !document.querySelector('#snippet-type')) return;
			if (!this.richView) {
				this.richView = new RichEditor(document.querySelector('#replace'), document.querySelector('#rich-editor'), document.querySelector('#rich-toolbar'), { readonly: !!this.codeReadonly, upload: file => this.assetFile(file), remote: url => this.request('assets/remote', 'POST', { url }), refresh: id => this.request('assets/' + id + '/refresh', 'POST', {}), onError: error => this.toast(error.message, 'error') });
			}
			return;
		}
		if (!code) return;
		const { CodeEditor } = await import('./generated/code-editor.js');
		if (version !== this.codeVersion || !document.querySelector('#snippet-type')) return;
		const selector = document.querySelector('#code-language');
		if (!selector.dataset.loaded) {
			for (const language of CodeEditor.languages) selector.add(new Option(language.name, language.name));
			const original = selector.dataset.language;
			if (![...selector.options].some(option => option.value === original)) selector.add(new Option(original, original));
			selector.value = original; selector.dataset.loaded = 'true';
		}
		if (!this.codeView) this.codeView = new CodeEditor(document.querySelector('#replace'), document.querySelector('#code-editor'), !!this.codeReadonly);
		await this.codeView.configure(selector.value, document.querySelector('#code-indent').value === 'spaces', document.querySelector('#code-width').value);
	}
	moveDestination() {
		const option = document.querySelector('#destination-library').selectedOptions[0];
		return { destination_library: option.value, destination_audience: option.dataset.audience };
	}
	async editSnippet(library, id) {
		const snippetId = id || crypto.randomUUID();
		const opened = await this.form('snippet', { library: library._id, snippet: id || '' }, async fields => {
			const previous = JSON.parse(fields.get('snippet_base'));
			const move = id && fields.get('destination_library') && fields.get('destination_library') !== library._id && this.moveDestination();
			const value = await this.snippetValue(fields);
			if (move) {
				await this.applyBatch(await this.recordRequest('snippets/batch', 'POST', { action: 'move', source_library: library._id, ...move, items: [{ id, base_revision: previous.revision, value }] }));
			} else return this.snippet(snippetId, value, { _id: library._id, revision: Number(fields.get('library_revision')), audience: fields.get('library_audience') }, previous);
		});
		if (opened === false) return;
		const author = document.querySelector('#record-form [data-ai-author]');
		if (library.permissions.edit && author) {
			const form = author.closest('form');
			this.ai.bindAuthor(author, async () => {
				this.richView?.content();
				return { library: library._id, entry: await this.snippetValue(new FormData(form)) };
			}, async proposal => {
				this.codeView?.destroy(); this.codeView = null; this.richView?.destroy(); this.richView = null;
				const source = form.querySelector('#replace');
				source.value = proposal.content.markdown ?? proposal.content.text;
				form.querySelector('#snippet-title').value = proposal.title;
				this.templateEditor.variables = proposal.content.variables || {};
				form.querySelector('#template-options').dataset.variables = JSON.stringify(this.templateEditor.variables);
				await this.codeEditor();
				if (author.isConnected && source.isConnected) source.dispatchEvent(new Event('input', { bubbles: true }));
			});
		}
		if (!library.permissions.edit) {
			if (author) author.hidden = true;
			this.codeReadonly = true; this.codeView?.setReadonly(true); this.richView?.setReadonly(true);
			document.querySelectorAll('[data-vfield],#insert-variable,#variable-kind,#variable-name').forEach(field => field.disabled = true);
			document.querySelectorAll('#form-fields select').forEach(field => { field.disabled = true; });
			document.querySelector('#form-title').textContent = 'Snippet · Read-only';
			document.querySelectorAll('#form-fields input,#form-fields textarea').forEach(field => { field.readOnly = true; });
			document.querySelector('#record-form button[type="submit"]').disabled = true;
		}
	}
	async form(kind, params, submit) {
		if (this.submitting) return false;
		const version = this.formVersion = (this.formVersion || 0) + 1;
		const template = document.createElement('template');
		try { template.innerHTML = await this.request('forms/' + kind + '?' + new URLSearchParams(params), 'GET', null, true); }
		catch (error) { if (version === this.formVersion) throw error; return false; }
		if (version !== this.formVersion || this.submitting) return false;
		const [title, feature, section] = {
			library: ['Library', 'libraries', 'library_form'],
			snippet: ['Snippet', 'snippets', 'snippet_editor'],
			personal: ['My abbreviation', 'snippets', 'personal_abbreviations'],
			conflict: ['Resolve conflict', 'snippets', 'sync_conflicts'],
			move: ['Move snippets', 'snippets', 'move_snippets'],
			snippetslab: ['Import SnippetsLab', 'import', 'snippet_import'],
			import: ['Import snippets', 'import', 'snippet_import'],
		}[kind];
		this.submit = null; this.codeView?.destroy(); this.codeView = null; this.richView?.destroy(); this.richView = null; this.codeReadonly = false;
		const modal = document.querySelector('#form-modal');
		Object.assign(modal.dataset, { managaniFeature: feature, managaniSection: section, managaniLabel: title });
		document.querySelector('#form-title').textContent = title;
		document.querySelector('#form-fields').replaceChildren(template.content);
		document.querySelector('#record-form button[type="submit"]').disabled = ['snippetslab', 'import'].includes(kind) || (kind === 'move' && !document.querySelector('#destination-library option'));
		document.querySelector('#record-form button[type="submit"]').textContent = kind === 'move' ? 'Move' : ['import', 'snippetslab'].includes(kind) ? 'Import' : 'Save';
		if (kind === 'conflict') {
			const choice = document.querySelector('#choice');
			const fields = document.querySelector('#merge-fields');
			choice.onchange = () => { fields.disabled = fields.inert = choice.value !== 'merged'; };
			choice.onchange();
		}
		await this.codeEditor();
		if (version !== this.formVersion || this.submitting) return false;
		document.querySelector('#record-form button[type=submit]').hidden = false;
		document.querySelector('#record-form [data-bs-dismiss=modal]').textContent = 'Cancel';
		const settings = document.querySelector('#settings');
		this.returnSettings = settings.classList.contains('show');
		if (this.returnSettings) await new Promise(resolve => { settings.addEventListener('hidden.bs.modal', resolve, { once: true }); bootstrap.Modal.getInstance(settings).hide(); });
		if (version !== this.formVersion || this.submitting) return false;
		this.submit = submit;
		this.formAttempt = null;
		this.formOperation = crypto.randomUUID();
		bootstrap.Modal.getOrCreateInstance(modal).show();
	}
	renderImportPage(page) {
		const entries = [...document.querySelectorAll('#import-preview [data-import-entry]')];
		const pages = Math.max(1, Math.ceil(entries.length / 15));
		const current = Math.max(0, Math.min(page, pages - 1));
		entries.forEach((entry, index) => { entry.hidden = Math.floor(index / 15) !== current; });
		const controls = document.querySelector('[data-import-pagination]');
		if (!controls) return;
		controls.dataset.page = String(current);
		controls.hidden = pages <= 1;
		controls.querySelector('[data-import-page-label]').textContent = 'Page ' + (current + 1) + ' of ' + pages;
		controls.querySelector('[data-import-page="previous"]').disabled = current === 0;
		controls.querySelector('[data-import-page="next"]').disabled = current === pages - 1;
	}
	syncImportButtons() {
		const disabled = !document.querySelector('#import-preview [data-import-key]:checked');
		for (const button of document.querySelectorAll('#record-form button[type="submit"]')) button.disabled = disabled;
	}
	async onSubmit(event) {
		const form = event.target;
		const groupForm = form.hasAttribute('data-group-form');
		const billingForm = form.hasAttribute('data-billing-change') || form.hasAttribute('data-billing-checkout');
		if (!groupForm && !billingForm && !['login', 'access-token-form', 'oauth-client-form', 'profile-form', 'account-form', 'team-member-form', 'record-form', 'white-label-domain-form'].includes(form.id)) return;
		event.preventDefault();
		const abbreviation = form.querySelector('#trigger');
		if (abbreviation) Abbreviation.field(abbreviation);
		if (form.id === 'profile-form' && this.profileSaving) return;
		if (form.id === 'profile-form') this.profileSaving = true;
		const addingMember = form.id === 'team-member-form';
		if ((addingMember || groupForm) && form.inert) return;
		if (groupForm) { form.inert = true; this.settingsPending = (this.settingsPending || 0) + 1; }
		const record = form.id === 'record-form';
		if (record && (this.submitting || !this.submit || form.querySelector('#yaml')?.readOnly)) return;
		const modal = record && document.querySelector('#form-modal');
		const version = record && (this.formVersion = (this.formVersion || 0) + 1);
		if (record) { this.submitting = true; modal.inert = true; }
		const button = event.submitter || ((addingMember || groupForm) && form.querySelector('button[type=submit]'));
		let restoreSubmitFocus = button === document.activeElement;
		const trackSubmitFocus = event => { if (event.target !== button && event.target !== document.body) restoreSubmitFocus = false; };
		if (restoreSubmitFocus) document.addEventListener('focusin', trackSubmitFocus);
		if (button) button.disabled = true;
		const credentialForm = form.matches('#access-token-form, #oauth-client-form');
		if (credentialForm) this.settingsPending++;
		try {
			if (record && !form.querySelector('#merge-fields:disabled') && this.richView?.pending) await Promise.all(this.richView.pending);
			const data = new FormData(form);
			if (billingForm) {
				const checkout = form.hasAttribute('data-billing-checkout');
				const result = await this.changeBilling(checkout ? 'billing/checkout' : 'billing/change', { plan: form.dataset.plan, seats: Number(data.get('seats')), ...(!checkout ? { version: form.dataset.version } : {}) }, { form, value: data.get('seats') });
				if (result.url) location.assign(result.url);
				else this.toast(result.canceled ? 'Change canceled' : result.scheduled_change?.pending ? 'Change pending' : result.scheduled_change ? 'Change scheduled' : 'Billing updated');
				return;
			}
			if (form.id === 'white-label-domain-form') { await this.whiteLabelRequest('white-label/domain', 'PUT', { hostname: data.get('hostname'), version: form.dataset.version }); this.toast('Domain saved'); return; }
			if (form.id === 'login') { await this.request('/auth/login', 'POST', { email: data.get('email') }); document.querySelector('#magic-link-form').classList.add('d-none'); document.querySelector('#magic-link-sent').classList.remove('d-none'); }
			if (form.id === 'access-token-form') { const version = this.settingsVersion; ++this.tokensVersion; const row = await this.request('access-tokens', 'POST', { name: form.elements.name.value }); ++this.tokensVersion; this.update('[data-access-token="' + row.id + '"]', '#access-tokens', row.html); this.showSettingsSecret(form, version, '#access-token-secret', row.secret_html); return; }
			if (form.id === 'oauth-client-form') { const version = this.settingsVersion; ++this.oauthClientsVersion; const row = await this.request('oauth/clients', 'POST', { client_name: data.get('client_name'), client_uri: data.get('client_uri') || undefined, redirect_uris: String(data.get('redirect_uris')).split(/\n|,/).map(value => value.trim()).filter(Boolean), token_endpoint_auth_method: data.get('token_endpoint_auth_method') }); ++this.oauthClientsVersion; this.update('[data-oauth-client="' + row.id + '"]', '#oauth-clients', row.html, document.querySelector('#oauth-clients').firstElementChild); this.showSettingsSecret(form, version, '#oauth-client-secret', row.secret_html); return; }
			if (form.id === 'profile-form') {
				const result = await this.request('profile', 'PATCH', { name: data.get('name'), email: data.get('email'), avatar_style: data.get('avatar_style') || undefined });
				this.avatarStyle = result.avatar_style || 'initials';
				this.update('#account-avatar', 'header .dropdown', result.avatar);
				if (document.querySelector('[data-member="' + result.member.id + '"]')) this.update('[data-member="' + result.member.id + '"]', '#members', result.member.html);
				for (const avatar of result.avatars || []) { const selector = '[data-viewer-avatar="' + CSS.escape(avatar.id) + '"]'; if (document.querySelector(selector)) this.update(selector, '#members', avatar.html); }
				if (result.preview && data.get('avatar_style') === document.querySelector('#profile-avatar-style')?.value) document.querySelector('#profile-avatar-preview').replaceChildren(this.fragment(result.preview));
				document.querySelector('#profile-status').textContent = result.pending_email ? 'Verification sent to ' + result.pending_email + '. Your current email remains ' + result.email + ' until confirmed.' : 'Profile saved.';
				this.toast(result.pending_email ? 'Name saved. Check your new email to confirm the change.' : 'Profile saved');
			}
			if (form.id === 'account-form') {
				await this.request('account', 'PATCH', { name: data.get('name') });
				const selectedAccount = document.querySelector('#account-switch')?.selectedOptions[0];
				if (selectedAccount) selectedAccount.textContent = data.get('name');
				this.toast('Account saved');
			}
			if (addingMember) {
				form.inert = true;
				const result = await this.request('team/members', 'POST', { name: data.get('name'), email: data.get('email'), password: data.get('password'), send_welcome_email: data.has('send_welcome_email') });
				this.update('[data-member="' + result.member._id + '"]', '#members', result.html);
				const option = this.fragment(result.option_html);
				this.updateGroupMembers(row => {
					const list = row.querySelector('select[name="users"]');
					if (list && !list.querySelector('option[value="' + option.value + '"]')) list.append(option.cloneNode(true));
				});
				for (const id of result.revoked_invitations || []) this.removeInvitation(id);
				const warnings = [];
				if (result.welcome_email_failed) warnings.push('Could not send the welcome email.');
				try { await this.refreshBilling(); } catch { warnings.push('Could not refresh billing.'); }
				if (form.isConnected) { form.reset(); this.rotateTeamPassword(false); }
				if (warnings.length) this.toast('User added. ' + warnings.join(' '), 'warning');
				else this.toast('User added');
			}
			if (groupForm) {
				const id = form.dataset.groupId;
				const body = { name: data.get('name'), users: data.getAll('users'), ...(id ? { base_revision: Number(form.closest('[data-group]').dataset.revision) } : {}) };
				const fingerprint = JSON.stringify(body);
				const operations = this.groupOperations ??= new WeakMap();
				let operation = operations.get(form);
				if (operation?.fingerprint !== fingerprint) operations.set(form, operation = { fingerprint, id: crypto.randomUUID() });
				const changes = [];
				(this.pendingGroups ??= new Set()).add(changes);
				try {
					const result = await this.request('team/groups' + (id ? '/' + id : ''), id ? 'PATCH' : 'POST', { ...body, operation_id: operation.id });
					operations.delete(form);
					if (result.deleted) {
						document.querySelector('[data-group="' + result.deleted + '"]')?.remove();
						this.toast('This group was deleted.', 'warning');
						return;
					}
					const row = this.update('[data-group="' + result.group._id + '"]', '#groups', result.html);
					for (const change of changes) change(row);
				} finally { this.pendingGroups.delete(changes); }
				if (!id) { form.reset(); form.classList.add('d-none'); }
				this.toast('Group saved');
			}
			const outcome = record && await this.submit(data);
			if (record && outcome !== false && version === this.formVersion) {
				this.submitting = false; modal.inert = false;
				bootstrap.Modal.getInstance(modal).hide();
				if (outcome?.warning) this.toast(outcome.warning, 'warning'); else this.toast('Saved');
			}
		} catch (error) { const warning = form.querySelector('#import-error'); if (warning) { warning.textContent = error.message; warning.hidden = false; warning.scrollIntoView?.({ block: 'nearest' }); } this.toast(error.message, 'error'); }
		finally { if (record) { this.submitting = false; modal.inert = false; } if (credentialForm || groupForm) this.settingsPending--; if (form.id === 'profile-form') this.profileSaving = false; if (addingMember || groupForm) form.inert = false; if (button) button.disabled = addingMember && !form.elements.password.value; document.removeEventListener('focusin', trackSubmitFocus); const focusButton = button?.isConnected ? button : form.id === 'white-label-domain-form' ? document.querySelector('#white-label-save') : null; if (restoreSubmitFocus && focusButton && document.activeElement === document.body && !focusButton.closest('[hidden], [aria-hidden="true"], .modal:not(.show)')) focusButton.focus({ preventScroll: true }); }
	}
	updateGroupMembers(change) {
		for (const changes of this.pendingGroups || []) changes.push(change);
		for (const row of document.querySelectorAll('[data-group], #group-create-form')) change(row);
	}
	removeGroupMember(row, removed) {
		row.querySelector('select[name="users"] option[value="' + removed.user + '"]')?.remove();
		const group = removed.groups.find(item => item.id === row.dataset.group);
		if (!group || group.revision <= Number(row.dataset.revision)) return;
		// Advance through consecutive removals only. A gap may be an unseen group edit.
		const pending = this.groupRevisions ??= new WeakMap();
		if (!pending.has(row)) pending.set(row, new Set());
		const revisions = pending.get(row);
		revisions.add(group.revision);
		let revision = Number(row.dataset.revision);
		while (revisions.delete(revision + 1)) revision++;
		row.dataset.revision = revision;
	}
	removeInvitation(id) {
		document.querySelector('[data-invitation="' + id + '"]')?.remove();
		const heading = document.querySelector('#invitations-heading');
		if (heading && !document.querySelector('#invitations [data-invitation]')) heading.hidden = true;
	}
	async confirm(title) { return (await Swal.fire({ title, icon: 'warning', showCancelButton: true, allowOutsideClick: false, allowEscapeKey: false, confirmButtonText: 'Confirm' })).isConfirmed; }
	async snippet(id, value, library = this.libraries.get(this.selected), previous = library.snippets.find(snippet => snippet.id === id)) {
		const result = await this.recordRequest('libraries/' + library._id + '/snippets', 'POST', { base_revision: library.revision, destination_audience: library.audience, changes: [{ id: id || crypto.randomUUID(), base_revision: previous?.revision ?? null, base: previous || null, value }] });
		await this.apply(result);
		if (result.conflicts?.length) {
			this.submitting = false;
			this.toast('Your change conflicts with another edit. Review both versions.', 'warning');
			await this.reviewConflict(library._id, result.conflicts[0]);
			return false;
		}
		void this.poll().catch(() => this.toast('Saved. Could not refresh other changes. Sync will retry automatically.', 'warning'));
	}
	async reviewConflict(library, id) {
		return this.form('conflict', { library, conflict: id }, async fields => {
			const choice = fields.get('choice');
			const body = { base_library: library, base_revision: Number(fields.get('base_revision')), choice };
			if (choice === 'merged') body.value = await this.snippetValue(fields);
			const result = await this.recordRequest('conflicts/' + id, 'POST', body);
			await this.apply(result);
			document.querySelector('[data-conflict="' + id + '"]')?.remove();
		});
	}
	selectionItems() {
		const library = this.libraries.get(this.selected);
		return library?.snippets.filter(item => this.selectedSnippets.has(item.id)).map(item => ({ id: item.id, base_revision: item.revision })) || [];
	}
	syncSelection() {
		const library = this.libraries.get(this.selected);
		const allowed = new Set(library?.permissions.edit ? library.snippets.map(item => item.id) : []);
		for (const id of this.selectedSnippets) if (!allowed.has(id)) this.selectedSnippets.delete(id);
		if (!allowed.has(this.selectionAnchor)) this.selectionAnchor = null;
		for (const input of document.querySelectorAll('[data-select-snippet]')) input.checked = this.selectedSnippets.has(input.dataset.selectSnippet);
		const all = document.querySelector('[data-select-all]');
		if (all) {
			all.disabled = !allowed.size;
			all.checked = allowed.size > 0 && this.selectedSnippets.size === allowed.size;
			all.indeterminate = this.selectedSnippets.size > 0 && !all.checked;
			document.querySelector('[data-select-all-label]').textContent = all.checked ? 'Deselect all' : 'Select all';
			document.querySelector('.bulk-actions').hidden = !this.selectedSnippets.size;
			document.querySelector('[data-bulk-move-label]').textContent = this.selectedSnippets.size === 1 ? 'Move snippet to...' : 'Move snippets to...';
			document.querySelector('[data-selection-count]').textContent = all.checked ? 'All snippets selected.' : this.selectedSnippets.size + (this.selectedSnippets.size === 1 ? ' is selected. Do you want to' : ' are selected. Do you want to');
			document.querySelector('[data-selection-toggle]').textContent = all.checked ? 'Clear selection' : 'select all';
			document.querySelector('[data-selection-question]').hidden = all.checked;
		}
	}
	selectSnippet(id, checked, range) {
		const library = this.libraries.get(this.selected);
		if (!library?.permissions.edit) return;
		const ids = [...document.querySelectorAll('[data-select-snippet]')].map(input => input.dataset.selectSnippet);
		const index = ids.indexOf(id);
		if (index < 0) return;
		const anchor = range ? ids.indexOf(this.selectionAnchor) : index;
		for (const item of ids.slice(Math.min(anchor < 0 ? index : anchor, index), Math.max(anchor < 0 ? index : anchor, index) + 1)) {
			if (checked) this.selectedSnippets.add(item); else this.selectedSnippets.delete(item);
		}
		if (!range || anchor < 0) this.selectionAnchor = id;
		this.syncSelection();
	}
	async applyBatch(result) {
		for (const update of result.updates || []) await this.apply(update, false, true);
		if (this.searchDirty) await this.refreshSearch();
		this.syncSelection();
	}
	async batchAction(action) {
		const source = this.selected;
		const items = this.selectionItems();
		if (!items.length) return;
		if (action === 'trash') {
			if (await this.confirm('Move ' + items.length + ' selected snippets to Trash?')) await this.applyBatch(await this.request('snippets/batch', 'POST', { action, source_library: source, items }));
		} else await this.form('move', { library: source }, async fields => this.applyBatch(await this.recordRequest('snippets/batch', 'POST', { action, source_library: source, ...this.moveDestination(), items })));
	}
	async onClick(event) {
		const input = event.target.closest('[data-select-snippet],[data-select-all],[data-clear-selection],[data-selection-toggle]');
		if (input) {
			if (input.disabled) return;
			if (!input.hasAttribute('data-select-snippet')) {
				const selectAll = input.checked || (input.hasAttribute('data-selection-toggle') && !document.querySelector('[data-select-all]').checked);
				const focus = !selectAll && input.tagName === 'BUTTON' ? document.querySelector('[data-select-snippet]:checked') : null;
				this.selectedSnippets.clear();
				if (selectAll) for (const item of this.libraries.get(this.selected)?.snippets || []) this.selectedSnippets.add(item.id);
				this.selectionAnchor = null; this.syncSelection();
				focus?.focus({ preventScroll: true });
			} else this.selectSnippet(input.dataset.selectSnippet, input.checked, event.shiftKey);
			return;
		}
		if (event.target.closest('label.snippet-selection')) return;
		const row = event.target.closest('.snippet[data-snippet]');
		if (row && event.shiftKey && !event.target.closest('button,a,input')) { this.selectSnippet(row.dataset.snippet, !this.selectedSnippets.has(row.dataset.snippet), true); return; }
		if (row && !event.target.closest('button,a,input,textarea,select,[contenteditable="true"]') && !window.getSelection()?.toString()) return this.editSnippet(this.libraries.get(this.selected), row.dataset.snippet);
		const card = event.target.closest('.library');
		if (card && !window.getSelection()?.toString()) return this.open(card.dataset.id);
		const button = event.target.closest('button');
		if (!button) return;
		if (button.dataset.exportLibrary) {
			button.disabled = true;
			try { const response = await fetch('/api/v2/libraries/' + button.dataset.exportLibrary + '/export-bundle', { headers: { 'X-Account-Id': this.account } }); if (!response.ok) throw new Error((await response.json()).error || 'Export failed'); const url = URL.createObjectURL(await response.blob()); const link = document.createElement('a'); link.href = url; link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'snippets.typerelay.zip'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); } finally { button.disabled = false; }
			return;
		}
		if (button.dataset.settingsOpen) { bootstrap.Modal.getOrCreateInstance(document.querySelector('#settings')).show(); this.settingsTab(button.dataset.settingsOpen); return; }
		if (button.hasAttribute('data-start-trial')) { button.disabled = true; try { await this.changeBilling('billing/trial', {}); this.toast('Pro trial started'); } finally { button.disabled = false; } return; }
		if (button.dataset.checkoutPlan) { for (const form of document.querySelectorAll('[data-billing-checkout]')) form.hidden = form.dataset.plan !== button.dataset.checkoutPlan; document.querySelector(`#checkout-${button.dataset.checkoutPlan}-seats`).focus(); return; }
		if (button.hasAttribute('data-billing-portal')) { button.disabled = true; try { location.assign((await this.request('billing/portal', 'POST', {})).url); } finally { button.disabled = false; } return; }
		if (button.hasAttribute('data-cancel-checkout')) { button.closest('[data-billing-checkout]').hidden = true; return; }
		if (button.hasAttribute('data-cancel-pending-checkout') && await this.confirm('Cancel the open checkout?')) { button.disabled = true; try { await this.changeBilling('billing/checkout/cancel', { version: button.dataset.cancelPendingCheckout }); this.toast('Checkout canceled'); } finally { button.disabled = false; } return; }
		if (button.hasAttribute('data-cancel-billing-change') && await this.confirm('Cancel the scheduled subscription change?')) {
			button.disabled = true;
			try {
				const result = await this.changeBilling('billing/change/cancel', { version: button.dataset.cancelBillingChange });
				if (result.warning) this.toast(result.warning, 'warning');
				else this.toast('Scheduled change canceled');
			} finally { button.disabled = false; }
			return;
		}
		if (button.dataset.whiteLabelDelete && await this.confirm('Remove this brand asset?')) { await this.whiteLabelRequest('white-label/assets/' + button.dataset.whiteLabelDelete, 'DELETE', { url: button.dataset.url }, button); return; }
		if (button.hasAttribute('data-white-label-verify')) { await this.whiteLabelRequest('white-label/domain/verify', 'POST', {}, button); this.toast('Domain verification started'); return; }
		if (button.hasAttribute('data-white-label-refresh')) { await this.whiteLabelRequest('white-label/domain/refresh', 'POST', {}, button); return; }
		if (button.hasAttribute('data-white-label-remove-domain') && await this.confirm('Remove this custom domain?')) { await this.whiteLabelRequest('white-label/domain', 'DELETE', { version: button.dataset.whiteLabelRemoveDomain }, button); return; }
		if (button.hasAttribute('data-bulk-move')) return this.batchAction('move');
		if (button.hasAttribute('data-bulk-trash')) return this.batchAction('trash');
		if (button.hasAttribute('data-restore-trash')) {
			const target = JSON.parse(button.closest('[data-trash-id]').dataset.target);
			const result = await this.request('trash/action', 'POST', { target, action: 'restore' });
			this.removeTrashItems(result.affected);
			this.toast('Restored');
			await this.apply(result).catch(() => this.toast('Could not refresh the restored library.', 'warning'));
			await this.loadTrash().catch(() => this.toast('Could not refresh Trash.', 'warning'));
			return;
		}
		if (button.id === 'empty-trash') {
			const targets = this.trashItems.filter(item => item.can_purge);
			if (!targets.length || !await this.confirm('Permanently remove ' + targets.length + ' eligible Trash items? This cannot be undone.')) return;
			const result = await this.request('trash/empty', 'POST', { targets });
			this.removeTrashItems(result.affected);
			this.toast('Trash emptied');
			await this.loadTrash().catch(() => this.toast('Could not refresh Trash.', 'warning'));
			return;
		}
		if (button.id === 'scroll-top') { window.scrollTo({ top: 0, behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); return; }
		if (button.id === 'search-trigger') return this.openSearch();
		if (button.dataset.settingsTab) return this.settingsTab(button.dataset.settingsTab);
		if (button.hasAttribute('data-copy-secret')) { await this.copySecret(button); return; }
		if (button.hasAttribute('data-dismiss-secret')) { const secret = button.closest('[data-token-secret],[data-oauth-client-secret]'); const input = secret?.querySelector('[data-secret-value]'); if (input) input.value = ''; secret?.remove(); return; }
		if (button.id === 'team-member-copy-password') { await this.copyTeamPassword(); return; }
		if (button.id === 'team-member-rotate-password') { if (!button.form.inert) this.rotateTeamPassword(); return; }
		if (button.dataset.deleteToken && await this.confirm('Delete Token? This token will stop working immediately.')) { button.disabled = true; ++this.tokensVersion; try { await this.request('access-tokens/' + button.dataset.deleteToken, 'DELETE'); ++this.tokensVersion; document.querySelector('[data-access-token="' + button.dataset.deleteToken + '"]')?.remove(); document.querySelector('[data-token-secret="' + button.dataset.deleteToken + '"]')?.remove(); this.toast('Token deleted'); } finally { button.disabled = false; } return; }
		if (button.dataset.revokeConsent && await this.confirm('Revoke app access? This app will need a new OAuth approval before it can connect again.')) { button.disabled = true; ++this.oauthConsentsVersion; try { await this.request('oauth/consents/' + button.dataset.revokeConsent, 'DELETE'); ++this.oauthConsentsVersion; document.querySelector('[data-oauth-consent="' + button.dataset.revokeConsent + '"]')?.remove(); this.toast('Authorized app revoked'); } finally { button.disabled = false; } return; }
		if (button.dataset.deleteOauthClient && await this.confirm('Delete OAuth client? This client will stop working immediately and its grants will be revoked.')) { button.disabled = true; ++this.oauthClientsVersion; ++this.oauthConsentsVersion; try { await this.request('oauth/clients/' + button.dataset.deleteOauthClient, 'DELETE'); ++this.oauthClientsVersion; document.querySelector('[data-oauth-client="' + button.dataset.deleteOauthClient + '"]')?.remove(); await this.rows('oauth/consents', 'data-oauth-consent', '#oauth-consents', 'oauthConsentsVersion'); this.toast('OAuth client deleted'); } finally { button.disabled = false; } return; }
		if (button.dataset.searchLibrary) return this.openSearchResult(button.dataset.searchLibrary, button.dataset.searchSnippet);
		const data = button.dataset;
		const library = this.libraries.get(this.selected);
		if (button.dataset.copySnippet) {
			const library = this.libraries.get(this.selected);
			const entry = library.snippets.find(item => item.id === button.dataset.copySnippet);
			if (['template', 'rich_text'].includes(entry.content.type)) {
				const unchanged = row => row?.state === 'active' && row.snippets.some(item => item.id === entry.id && item.revision === entry.revision);
				const verify = async () => {
					const current = await this.request('library-view/' + library._id);
					if (!unchanged(current.library)) throw new Error('Snippet changed; reopen it before copying.');
				};
				return this.templateFill.open(entry.content, verify, (text, characters) => this.statistics.record(library, entry, text, characters), () => unchanged(this.libraries.get(library._id)));
			}
			await navigator.clipboard.writeText(entry.replace);
			this.statistics.record(library, entry, entry.replace);
			return this.toast('Copied');
		}
		if (button.dataset.importPage) { const controls = button.closest('[data-import-pagination]'); this.renderImportPage(Number(controls.dataset.page) + (button.dataset.importPage === 'next' ? 1 : -1)); return; }
		if (button.dataset.importFormat) { this.importSource = null; this.importFormat = button.dataset.importFormat; return this.form('import', { format: this.importFormat }, async () => {
			if (!this.importSource || document.querySelector('#import-file').files[0] !== this.importSource.file) throw new Error('Preview the selected file before importing.');
			const selected = [...document.querySelectorAll('[data-import-key]:checked')].map(input => ({ key: input.dataset.importKey, trigger: Abbreviation.normalize(document.getElementById('abbr-' + input.dataset.importKey).value) }));
			document.querySelector('#import-error').hidden = true;
			const result = await this.recordRequest('import/' + this.importFormat, 'POST', { source: this.importSource.text, filename: this.importSource.file.name, selected });
			await this.applyBatch(result);
			document.querySelector('#import-summary').replaceChildren(this.fragment(result.import_summary_html));
			document.querySelector('#import-preview').hidden = true;
			document.querySelector('#import-file').disabled = true;
			document.querySelector('#preview-import').disabled = true;
			for (const button of document.querySelectorAll('#record-form button[type=submit]')) button.hidden = true;
			document.querySelector('#record-form [data-bs-dismiss=modal]').textContent = 'Close';
			document.querySelector('#import-summary').scrollIntoView?.({ block: 'start' });
			return false;
		}); }
		if (button.id === 'preview-import') {
			const input = document.querySelector('#import-file'), file = input.files[0], version = this.formVersion;
			const current = () => input.isConnected && input.files[0] === file && version === this.formVersion;
			if (!file || file.size > (this.importFormat === 'typerelay' ? 16 : 8) * 1048576) throw new Error('Choose an export within the size limit');
			button.disabled = true; document.querySelector('#record-form button[type=submit]').disabled = true;
			try {
				if (this.importFormat === 'typerelay') {
					const modal = document.querySelector('#form-modal');
					this.submitting = true; modal.inert = true;
					try { await this.apply(await this.bundle(file)); }
					finally { this.submitting = false; modal.inert = false; }
					if (current()) bootstrap.Modal.getInstance(modal).hide();
					this.toast('Bundle imported'); return;
				}
				const source = await file.text();
				if (!current()) return;
				const preview = await this.request('import/' + this.importFormat + '/preview', 'POST', { source, filename: file.name });
				if (!current()) return;
				this.importSource = { file, text: source };
				document.querySelector('#import-preview').replaceChildren(this.fragment(preview.html));
				this.renderImportPage(0);
				this.syncImportButtons();
			} catch (error) { if (current()) throw error; }
			finally { if (current()) button.disabled = false; }
			return;
		}
		if (button.id === 'new-library') return this.form('library', {}, async fields => this.apply(await this.recordRequest('libraries', 'POST', { name: fields.get('name'), yaml: fields.get('yaml') })));
		if ('librarySettings' in data) return this.form('library', { library: library._id }, async fields => this.apply(await this.recordRequest('libraries/' + library._id, 'PATCH', { base_revision: Number(fields.get('base_revision')), name: fields.get('name'), shared: fields.has('shared'), editable: fields.get('editable') === 'true', members: fields.getAll('members'), groups: fields.getAll('groups') })));
		if ('resetPersonal' in data) { document.querySelector('#personal-trigger').value = ''; return; }
		if ('usePersonalConflict' in data) { document.querySelector('#personal-trigger').value = document.querySelector('#personal-conflict').selectedOptions[0].dataset.trigger; return; }
		if (data.personalSnippet) return this.form('personal', { library: library._id, snippet: data.personalSnippet }, async fields => {
			const result = await this.recordRequest('snippets/' + data.personalSnippet + '/personal-abbreviation', 'POST', { trigger: fields.get('trigger') || null, base_revision: Number(fields.get('base_revision')), conflict: fields.get('conflict') || undefined });
			await this.apply(result);
			const conflicts = result.personal_abbreviations.find(row => row.snippet === data.personalSnippet)?.conflicts;
			if (conflicts?.some(conflict => conflict.id === this.formOperation)) return { warning: 'Your abbreviation conflicts with another edit. Reopen My abbreviation to review it.' };
		});
		if ('addSnippet' in data || data.editSnippet) return this.editSnippet(library, data.editSnippet);
		if (data.deleteSnippet && await this.confirm('Move this snippet to Trash?')) return this.snippet(data.deleteSnippet, null, library);
		if (data.deleteLibrary) {
			if (button.disabled) return;
			const version = this.formVersion;
			button.disabled = true;
			try {
				if (!await this.confirm('Move this library and its active snippets to Trash?') || version !== this.formVersion || !button.isConnected) return;
				await this.apply(await this.request('libraries/' + data.deleteLibrary, 'PATCH', { base_revision: Number(data.revision), deleted: true }));
				if (version === this.formVersion && button.isConnected) bootstrap.Modal.getInstance(button.closest('#form-modal'))?.hide();
			} finally { button.disabled = false; }
			return;
		}
		if (button.id === 'preview') {
			const field = document.querySelector('#yaml'), yaml = field.value, input = document.querySelector('#yaml-file'), file = input.files[0], version = this.formVersion;
			if (field.readOnly) return;
			const current = () => field.isConnected && !field.readOnly && field.value === yaml && input.files[0] === file && this.formVersion === version;
			try {
				const preview = await this.request('import/preview', 'POST', { yaml });
				if (current()) document.querySelector('#preview-result').textContent = 'Valid: ' + preview.matches.length + ' snippets';
			} catch (error) { if (current()) throw error; }
			return;
		}
		if (data.role || data.removeMember) {
			if (data.removeMember && !await this.confirm('Remove team access?')) return;
			const id = data.role || data.removeMember;
			const selector = '[data-member="' + id + '"]';
			const { removed } = await this.request('team/members/' + id, 'PATCH', data.role ? { role: data.next } : {});
			if (data.removeMember) {
				document.querySelector(selector)?.remove();
				if (removed) this.updateGroupMembers(row => this.removeGroupMember(row, removed));
			} else if (document.querySelector(selector)) {
				try {
					const html = await this.request('fragments/member/' + id, 'GET', null, true);
					const member = document.querySelector(selector);
					if (member) this.update(member, '#members', html);
				} catch (error) { if (document.querySelector(selector)) throw error; }
			}
			await this.refreshBilling();
		}
		if (button.id === 'new-group') { const form = document.querySelector('#group-create-form'); form.classList.remove('d-none'); form.elements.name.focus(); return; }
		if ('editGroup' in data) { const row = button.closest('[data-group]'); row.querySelector('.group-display').hidden = true; const form = row.querySelector('[data-group-form]'); form.classList.remove('d-none'); form.elements.name.focus(); return; }
		if ('cancelGroup' in data) { const form = button.closest('[data-group-form]'); if (form.inert) return; form.reset(); form.classList.add('d-none'); form.closest('[data-group]')?.querySelector('.group-display').removeAttribute('hidden'); return; }
		if (data.deleteGroup && await this.confirm('Delete this group and its grants?')) {
			await this.request('team/groups/' + data.deleteGroup, 'PATCH', { deleted: true, base_revision: Number(button.closest('[data-group]').dataset.revision) });
			document.querySelector('[data-group="' + data.deleteGroup + '"]').remove();
		}
		if (data.revokeInvitation && await this.confirm('Revoke this invitation?')) { await this.request('team/invitations/' + data.revokeInvitation, 'DELETE'); this.removeInvitation(data.revokeInvitation); await this.refreshBilling(); }
		if (data.revokeDevice && await this.confirm('Revoke this device?')) { button.disabled = true; ++this.devicesVersion; try { await this.request('devices/' + data.revokeDevice, 'DELETE'); ++this.devicesVersion; document.querySelector('[data-device="' + data.revokeDevice + '"]')?.remove(); } finally { button.disabled = false; } }
		if (data.resolve) return this.reviewConflict(data.library, data.resolve);
		if (button.id === 'logout') { await this.request('/auth/logout', 'POST', {}); location.href = '/'; }
	}
	async poll(recheck = true) {
		if (this.polling) return;
		this.polling = true;
		let uncertain = false;
		try {
		const atStart = new Map(this.libraries);
		const result = await this.request('sync?cursor=' + this.cursor);
		const retained = [];
		let personalChanged, complete = false;
		try {
			const accessible = new Set(result.accessible);
			for (const [id, prior] of atStart) {
				if (accessible.has(id) || !this.libraries.has(id)) continue;
				if (this.libraries.get(id) !== prior) { uncertain = true; continue; }
				(this.revoked ??= new Set()).add(id);
				await this.apply({ library: { ...prior, deleted: true } }, false, true, retained);
			}
			for (const update of result.updates ?? result.libraries.map(library => ({ library }))) {
				const { library } = update;
				if (library.state !== 'active') { await this.apply({ library }, false, true, retained); continue; }
				const prior = this.libraries.get(library._id);
				if (prior && (prior.revision > library.revision || (prior.revision === library.revision && this.samePermissions(prior, library)))) continue;
				const detail = update.html ? update : await this.request('library-view/' + library._id);
				await this.apply(detail, accessible.has(library._id), true, retained);
			}
			complete = true;
		} finally {
			// Reconcile once, even if a later fragment fails after some libraries were replaced.
			const fresh = complete && result.personal_abbreviations && (this.personalSequence === undefined || result.cursor > this.personalSequence || (result.cursor === this.personalSequence && result.cursor !== this.cursor));
			if (fresh || retained.length) personalChanged = this.applyPersonal(fresh ? result.personal_abbreviations : [], fresh ? result.cursor : undefined, retained);
		}
		const conflicts = new Set(result.conflicts.map(conflict => conflict._id));
		document.querySelectorAll('[data-conflict]').forEach(node => { if (!conflicts.has(node.dataset.conflict)) node.remove(); });
		for (const conflict of result.conflicts) {
			const selector = '[data-conflict="' + conflict._id + '"]';
			if (document.querySelector(selector + ' [data-resolve]')?.dataset.library === conflict.library || this.revoked?.has(conflict.library)) continue;
			const html = await this.request('fragments/conflict/' + conflict._id, 'GET', null, true);
			if (!this.revoked?.has(conflict.library)) this.update(selector, '#conflicts', html);
		}
		if (document.querySelector('#trash')?.classList.contains('show')) await this.loadTrash();
		this.cursor = result.cursor;
		if (personalChanged || this.searchDirty) await this.refreshSearch();
		} finally { this.polling = false; }
		// A view changed during this request. Check once more before treating it as a new grant.
		if (uncertain && recheck) await this.poll(false);
	}
	async loadTrash() {
		const version = this.trashVersion = (this.trashVersion || 0) + 1;
		const result = await this.request('trash');
		if (version !== this.trashVersion) return;
		const template = this.fragment(result.html);
		const ids = new Set(result.items.map(item => item.type + '-' + item.id));
		document.querySelectorAll('[data-trash-id]').forEach(node => { if (!ids.has(node.dataset.trashId)) node.remove(); });
		for (const node of template.querySelectorAll('[data-trash-id]')) {
			const previous = document.querySelector('[data-trash-id="' + node.dataset.trashId + '"]');
			if (!previous) document.querySelector('#trash-items').append(node);
			else if (previous.dataset.target !== node.dataset.target) previous.replaceWith(node);
		}
		this.trashItems = result.items;
		this.updateTrashSummary();
	}
	removeTrashItems(items) {
		this.trashVersion = (this.trashVersion || 0) + 1;
		const revisions = new Map(items.map(item => [item.type + '-' + item.id, item.revision]));
		this.trashItems = this.trashItems.filter(item => item.revision > (revisions.get(item.type + '-' + item.id) ?? -1));
		for (const node of document.querySelectorAll('[data-trash-id]')) {
			if (JSON.parse(node.dataset.target).revision <= revisions.get(node.dataset.trashId)) node.remove();
		}
		this.updateTrashSummary();
	}
	updateTrashSummary() {
		const count = this.trashItems.filter(item => item.can_purge).length;
		document.querySelector('#empty-trash').disabled = count === 0;
		document.querySelector('#empty-trash').textContent = 'Empty Trash (' + count + ')';
		document.querySelector('#trash-empty').hidden = this.trashItems.length !== 0;
	}
	async devices() {
		await this.rows('devices?format=rows', 'data-device', '#devices', 'devicesVersion');
	}
	async accept(token) { if (await this.confirm('Join this TypeRelay team?')) { const result = await this.request('team/accept', 'POST', { token }); location.href = '/?account=' + result.account; } }
}
const client = new TypeRelay();
export { client };
