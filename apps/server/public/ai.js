export class AiClient {
	constructor({ request, identity, notify, manage, admin = false, local = true }) {
		this.request = request; this.identity = identity; this.notify = notify; this.manage = manage; this.admin = admin; this.local = local; this.jobs = new Set(); this.modelJobs = new Set(); this.models = new WeakMap(); this.settingsLoads = new WeakMap(); this.authorForms = new WeakSet(); this.bindings = new WeakMap(); this.results = new WeakMap(); this.status = null; this.generation = 0;
		document.addEventListener('change', event => this.change(event).catch(error => this.notify(error.message, 'error')));
		document.addEventListener('click', event => this.click(event).catch(error => this.notify(error.message, 'error')));
		document.addEventListener('submit', event => { const form = event.target; if (form.matches('[data-ai-routes-form],[data-ai-connection-form],[data-ai-endpoints-form]')) { event.preventDefault(); event.stopImmediatePropagation(); void this.busy(event.submitter, () => this.submit(form)); } });
		window.addEventListener('storage', event => { if (event.key === this.localKey()) this.update(); });
		window.addEventListener('focus', () => { if (!this.admin) void this.refresh().catch(() => {}); });
	}
	localKey() { return 'typerelay.ai.enabled'; }
	localEnabled() { return !this.local || localStorage.getItem(this.localKey()) !== 'false'; }
	cancel() { for (const job of this.jobs) job.abort(); this.jobs.clear(); }
	reset() { this.generation++; this.pendingPolicy = this.pendingStatus = null; this.cancel(); for (const job of this.modelJobs) job.abort(); this.modelJobs.clear(); this.status = null; this.context = null; for (const node of document.querySelectorAll('[data-ai-results]')) node.replaceChildren(); for (const node of document.querySelectorAll('[data-ai-proposal]')) node.hidden = true; this.update(); }
	update() {
		const enabled = this.localEnabled() && this.status?.enabled;
		if (!enabled) this.cancel();
		for (const root of document.querySelectorAll('[data-ai-configuration]')) { const control = root.querySelector('[data-ai-managed]'); if (!control) continue; control.disabled = control.dataset.aiBusy === 'true' || (!this.status?.managed?.available && !control.checked); root.querySelector('[data-ai-managed-status]').textContent = this.status?.managed?.available ? (control.checked ? 'Using private Typerelay AI. Your own provider settings are saved for later.' : 'Use AI included with your paid plan, or choose your own provider below.') : this.status?.managed?.reason || 'Checking availability…'; }
		for (const control of document.querySelectorAll('[data-ai-local]')) control.checked = this.localEnabled();
		for (const control of document.querySelectorAll('[data-ai-personal]')) { control.checked = this.status?.personal_enabled !== false; control.disabled = !this.status || !!this.pendingPolicy; }
		for (const node of document.querySelectorAll('[data-ai-status]')) {
			const usage = Object.values(this.status?.effective || {}).some(route => route.managed) ? this.status?.allowance : null;
			node.textContent = !this.status ? 'Connect to your server to use AI.' : !enabled ? 'AI is disabled.' : Object.values(this.status.effective).map(value => value.error || value.name + ' · ' + value.model).filter((value, index, all) => all.indexOf(value) === index).join(' / ') + (usage ? ' · Managed allowance: ' + usage.used + '/' + usage.limit + ' today (UTC)' : '');
		}
		for (const workflow of ['authoring', 'search']) {
			const route = this.status?.effective[workflow];
			for (const node of document.querySelectorAll('[data-ai-effective="' + workflow + '"]')) node.textContent = !enabled ? 'AI is disabled.' : route?.error || (route ? route.name + ' · ' + route.model + ' · ' + route.scope : 'Connect to use AI.');
			for (const button of document.querySelectorAll(workflow === 'authoring' ? '[data-ai-generate],[data-ai-apply]' : '[data-ai-search-run]')) if (button.dataset.aiBusy !== 'true') button.disabled = !enabled || !!route?.error || !!this.bindings.get(button.closest('[data-ai-author]'))?.applying;
		}
		for (const control of document.querySelectorAll('[data-ai-launch]')) { control.disabled = !enabled; control.setAttribute('aria-disabled', String(!enabled)); }
	}
	acceptStatus(status) { if (!status) return; if (this.pendingPolicy) { if (!this.pendingStatus || Object.entries(this.pendingStatus.revisions || {}).every(([scope, revision]) => revision <= (status.revisions?.[scope] || 0))) this.pendingStatus = status; return; } const same = JSON.stringify(this.status?.identity) === JSON.stringify(status.identity) && this.context === this.identity(); if (same && Object.entries(this.status?.revisions || {}).some(([scope, revision]) => revision > (status.revisions?.[scope] || 0))) return; if (!same) this.cancel(); this.status = status; this.context = this.identity(); this.update(); }
	async refresh(signal, current = () => true) { const generation = this.generation; const identity = this.identity(); const result = await this.request('/settings', undefined, undefined, signal); if (generation === this.generation && identity === this.identity() && current()) this.acceptStatus(result.status); return result; }
	async ready(workflow, signal, current = () => true) { if (!this.localEnabled()) throw Error('AI is disabled in this app'); await this.refresh(signal, current); if (!current()) return; if (!this.localEnabled()) throw Error('AI is disabled in this app'); if (!this.status.enabled) throw Error('AI is disabled for this account or user'); if (this.status.effective[workflow].error) throw Error(this.status.effective[workflow].error); }
	fragment(html) { return new DOMParser().parseFromString(html, 'text/html').body.firstElementChild; }
	async busy(control, action) {
		if (!control || control.dataset.aiBusy === 'true') return;
		const spinner = control.querySelector('[data-ai-spinner]');
		control.dataset.aiBusy = 'true'; control.disabled = true; control.setAttribute('aria-busy', 'true'); if (spinner) spinner.hidden = false;
		try { await action(); } catch (error) { if (error.name !== 'AbortError' && !/cancelled/.test(error.message)) this.notify(error.message, 'error'); }
		finally { delete control.dataset.aiBusy; control.removeAttribute('aria-busy'); if (spinner) spinner.hidden = true; if (control.isConnected) { control.disabled = false; const root = this.config(control); if (root) this.routeControls(root); } this.update(); }
	}
	async change(event) {
		const control = event.target;
		if (control.matches('[data-ai-managed]')) { const root = this.config(control); const previous = this.configValue(root).use_managed === true; await this.busy(control, async () => { try { const result = await this.request('/settings', 'PATCH', { scope: root.dataset.aiConfiguration, use_managed: control.checked, revision: this.configValue(root).revision }); this.updateConfig(root, result); control.checked = result.settings.use_managed; } catch (error) { control.checked = previous; throw error; } }); return; }
		if (control.matches('[data-ai-local]')) { localStorage.setItem(this.localKey(), String(control.checked)); this.update(); }
		if (control.matches('[data-ai-personal]') && this.status && !this.pendingPolicy) {
			const generation = this.generation; const identity = this.identity(); const enabled = control.checked; const previous = this.status;
			const active = () => this.generation === generation && this.identity() === identity;
			this.cancel(); this.pendingPolicy = true; this.pendingStatus = null;
			this.status = { ...previous, personal_enabled: enabled, enabled: enabled && previous.team_enabled && previous.installation_enabled }; this.update();
			try {
				const current = await this.request('/settings?scope=personal');
				if (!active()) return;
				const result = await this.request('/settings', 'PATCH', { scope: 'personal', enabled, routes: current.settings.routes, revision: current.settings.revision });
				if (!active()) return;
				this.pendingPolicy = null; this.acceptStatus(result.status);
				for (const root of document.querySelectorAll('[data-ai-configuration="personal"]')) { this.updateConfig(root, result); const field = root.querySelector('[name="enabled"]'); if (field) field.checked = result.settings.enabled; }
			} catch (error) {
				if (!active()) return;
				this.status = previous; throw error;
			} finally {
				if (this.generation === generation) {
					this.pendingPolicy = null; const status = this.pendingStatus; this.pendingStatus = null;
					if (active()) this.acceptStatus(status);
					this.update();
				}
			}
		}
		if (control.matches('[data-ai-configuration] select[name$="_connection"]')) this.routeControls(this.config(control));
		if (control.matches('[data-ai-model],select[name$="_protocol"]')) { const row = control.closest('[data-ai-route]'); if (row) { if (row.querySelector('[name$="_connection"]').value) row.querySelector('[data-ai-model-status]').textContent = 'Verify this model before saving.'; this.routeControls(this.config(control)); } }
		if (control.matches('[data-ai-connection-form] select[name="provider"]')) this.providerControls(control.closest('form'));
	}
	providerControls(form) { const compatible = form.elements.provider.value === 'compatible'; for (const node of form.querySelectorAll('[data-ai-compatible]')) node.hidden = !compatible; const url = form.querySelector('[name="base_url"]'); url.required = compatible; url.disabled = !compatible; form.elements.no_auth.disabled = !compatible; }
	routeControls(root) {
		for (const form of root.querySelectorAll('[data-ai-connection-form]')) this.providerControls(form);
		for (const row of root.querySelectorAll('[data-ai-route]')) {
			const selected = row.querySelector('select[name$="_connection"]').value; const model = row.querySelector('[data-ai-model]'); const status = row.querySelector('[data-ai-model-status]');
			if (!model.tomselect) new globalThis.TomSelect(model, { maxItems: 1, create: true, createOnBlur: true, createFilter: value => value.trim().length > 0 && value.trim().length <= 200, sortField: { field: 'text', direction: 'asc' }, maxOptions: 1000 });
			let state = this.models.get(row);
			if (!state || state.connection !== selected) {
				if (state) { state.job?.abort(); model.tomselect.clear(true); model.tomselect.clearOptions(); model.tomselect.wrapper.classList.remove('loading'); model.tomselect.wrapper.removeAttribute('aria-busy'); row.querySelector('[name$="_protocol"]').value = 'auto'; }
				state = { connection: selected, attempted: false }; this.models.set(row, state);
				status.textContent = selected ? 'Choose a model, or type its ID and press Enter.' : row.dataset.aiRoute === 'search' ? 'Uses the authoring provider and model.' : 'Uses the inherited provider and model.';
			}
			if (selected) model.tomselect.enable(); else model.tomselect.disable();
			for (const control of row.querySelectorAll('select[name$="_protocol"],button')) control.disabled = !selected || control.dataset.aiBusy === 'true' || (control.hasAttribute('data-ai-models') && !!state.job) || (control.hasAttribute('data-ai-verify') && !model.value);
			if (selected && !state.attempted) void this.loadModels(row);
		}
	}
	async loadModels(row) {
		const state = this.models.get(row); if (!state?.connection) return;
		state.job?.abort(); const job = new AbortController(); state.job = job; state.attempted = true; this.modelJobs.add(job);
		const root = this.config(row); const identity = this.identity(); const model = row.querySelector('[data-ai-model]'); const status = row.querySelector('[data-ai-model-status]'); const refresh = row.querySelector('[data-ai-models]');
		status.textContent = 'Loading models…'; model.tomselect.wrapper.classList.add('loading'); model.tomselect.wrapper.setAttribute('aria-busy', 'true'); refresh.disabled = true;
		const current = () => !job.signal.aborted && row.isConnected && this.identity() === identity && this.models.get(row) === state && state.job === job && row.querySelector('[name$="_connection"]').value === state.connection;
		try {
			const response = await this.request('/models', 'POST', { scope: root.dataset.aiConfiguration, connection: state.connection }, job.signal);
			if (!current()) return;
			model.tomselect.clearOptions(); model.tomselect.addOptions(response.models.map(value => ({ value: value.id, text: value.name === value.id ? value.id : value.name + ' · ' + value.id }))); model.tomselect.refreshOptions(false);
			status.textContent = response.models.length ? 'Choose a model, or type its ID and press Enter, then Verify.' : 'No models listed. Type the model ID and press Enter, then Verify.';
		} catch (error) { if (current() && error.name !== 'AbortError') { status.textContent = 'Could not load models. ' + error.message + ' Click the Model field, type an ID and press Enter, or refresh to retry.'; this.notify(error.message, 'error'); } }
		finally { this.modelJobs.delete(job); if (state.job === job) { state.job = null; if (row.isConnected && this.models.get(row) === state) { model.tomselect.wrapper.classList.remove('loading'); model.tomselect.wrapper.removeAttribute('aria-busy'); refresh.disabled = !state.connection; } } }
	}
	destroyConfig(root) { for (const row of root.querySelectorAll('[data-ai-route]')) { this.models.get(row)?.job?.abort(); row.querySelector('[data-ai-model]').tomselect?.destroy(); } }
	async loadSettings(root) {
		for (const slot of root.querySelectorAll('[data-ai-configuration-slot]')) {
			if (slot.firstElementChild) continue;
			if (!this.settingsLoads.has(slot)) {
				const scope = slot.dataset.aiConfigurationSlot;
				const load = this.request(this.admin ? '/settings' : '/settings?scope=' + scope).then(result => {
					if (!slot.isConnected || slot.firstElementChild) return;
					slot.append(this.fragment(result.html));
					this.acceptStatus(result.status);
				}).finally(() => this.settingsLoads.delete(slot));
				this.settingsLoads.set(slot, load);
			}
			await this.settingsLoads.get(slot);
		}
		this.routeControls(root);
		this.update();
	}
	config(node) { return node.closest('[data-ai-configuration]'); }
	configValue(root) { return JSON.parse(root.dataset.settings); }
	updateConfig(root, result) {
		if (!root.isConnected || result.settings.revision <= this.configValue(root).revision) return;
		if (result.settings) root.dataset.settings = JSON.stringify(result.settings);
		this.acceptStatus(result.status);
		if (result.id) {
			const container = root.querySelector('[data-ai-connections]'); const previous = [...container.children].find(node => node.dataset.aiConnection === result.id);
			if (result.deleted) previous?.remove(); else { const node = this.fragment(result.html); if (previous) previous.replaceWith(node); else container.append(node); }
		}
		for (const select of root.querySelectorAll('[name$="_connection"]')) {
			const selected = select.value; const connections = result.settings.connections;
			for (const option of [...select.options]) if (option.value && !connections.some(connection => connection.id === option.value)) option.remove();
			for (const connection of connections) { let option = [...select.options].find(option => option.value === connection.id); if (!option) { option = new Option(connection.name, connection.id); select.add(option); } option.textContent = connection.name; }
			select.value = connections.some(connection => connection.id === selected) ? selected : '';
			if (result.id === selected) { const state = this.models.get(select.closest('[data-ai-route]')); if (state) { state.job?.abort(); state.attempted = false; } }
		}
		this.routeControls(root);
		this.update();
	}
	async submit(form) {
		this.cancel();
		const root = this.config(form); const scope = root.dataset.aiConfiguration; const data = new FormData(form);
		if (form.matches('[data-ai-connection-form]')) {
			const result = await this.request('/connections', 'POST', { scope, revision: this.configValue(root).revision, id: form.dataset.id || undefined, name: data.get('name'), provider: data.get('provider'), base_url: data.get('base_url') || '', api_key: data.get('api_key'), clear_key: data.has('clear_key'), no_auth: data.has('no_auth') });
			this.updateConfig(root, result);
			if (form.isConnected) form.querySelector('[name="api_key"]').value = '';
			if (form.isConnected && !form.dataset.id) { form.reset(); this.providerControls(form); form.closest('details').open = false; }
		} else if (form.matches('[data-ai-endpoints-form]')) {
			this.updateConfig(root, await this.request('/settings', 'PATCH', { scope, revision: this.configValue(root).revision, private_endpoints: data.get('private_endpoints') }));
		} else {
			const routes = {};
			for (const workflow of ['authoring', 'search']) if (data.get(workflow + '_connection')) routes[workflow] = { connection: data.get(workflow + '_connection'), model: data.get(workflow + '_model'), protocol: data.get(workflow + '_protocol') };
			const result = await this.request('/settings', 'PATCH', { scope, ...(form.elements.enabled ? { enabled: data.has('enabled') } : {}), routes, revision: this.configValue(root).revision, ...(this.admin ? { daily_limit: Number(data.get('daily_limit')) } : {}) });
			this.updateConfig(root, result);
		}
		this.notify('AI settings saved');
	}
	async click(event) {
		const launch = event.target.closest('[data-ai-launch]'); if (launch && (!this.localEnabled() || !this.status?.enabled)) { event.preventDefault(); return; }
		const button = event.target.closest('button'); if (!button) return;
		if (button.matches('[data-ai-edit-action]')) {
			const root = button.closest('[data-ai-author]');
			if (button.getAttribute('aria-pressed') !== 'true') this.bindings.get(root)?.job?.abort();
			for (const choice of root.querySelectorAll('[data-ai-edit-action]')) choice.setAttribute('aria-pressed', String(choice === button));
			root.querySelector('[data-ai-language-field]').hidden = button.dataset.aiEditAction !== 'translate'; root.querySelector('[data-ai-author-hint]').textContent = button.dataset.aiHint;
			return;
		}
		if (button.matches('[data-ai-refresh-scope]')) return this.busy(button, async () => { if (!await this.confirm('Refresh saved AI settings? Unsaved changes in this section will be discarded.', 'Refresh')) return; const root = this.config(button); const result = await this.request(this.admin ? '/settings' : '/settings?scope=' + root.dataset.aiConfiguration); const node = this.fragment(result.html); this.destroyConfig(root); root.replaceWith(node); this.routeControls(node); this.acceptStatus(result.status); this.update(); });
		if (button.matches('[data-ai-manage]')) { event.preventDefault(); await this.manage(); return; }
		if (button.matches('[data-ai-edit-connection]')) { button.closest('[data-ai-connection]').querySelector('form').hidden = false; return; }
		if (button.matches('[data-ai-cancel-connection]')) { const form = button.closest('form'); form.reset(); this.providerControls(form); if (form.dataset.id) form.hidden = true; else form.closest('details').open = false; return; }
		if (button.matches('[data-ai-delete-connection]')) {
			return this.busy(button, async () => { if (!await this.confirm('Remove this AI provider?')) return; this.cancel(); const root = this.config(button); this.updateConfig(root, await this.request('/connections/' + encodeURIComponent(button.dataset.aiDeleteConnection), 'DELETE', { scope: root.dataset.aiConfiguration, revision: this.configValue(root).revision })); });
		}
		if (button.matches('[data-ai-models]')) return this.loadModels(button.closest('[data-ai-route]'));
		if (button.matches('[data-ai-verify]')) {
			return this.busy(button, async () => {
				const root = this.config(button); const row = button.closest('[data-ai-route]'); const workflow = button.dataset.aiVerify; const form = root.querySelector('[data-ai-routes-form]'); const connection = form.elements[workflow + '_connection'].value; const model = form.elements[workflow + '_model'].value; const protocol = form.elements[workflow + '_protocol'].value; const identity = this.identity();
				await this.request('/verify', 'POST', { scope: root.dataset.aiConfiguration, connection, model, protocol });
				if (row.isConnected && identity === this.identity() && form.elements[workflow + '_connection'].value === connection && form.elements[workflow + '_model'].value === model && form.elements[workflow + '_protocol'].value === protocol) row.querySelector('[data-ai-model-status]').textContent = 'Selected model verified.';
			});
		}
		if (button.matches('[data-ai-generate],[data-ai-apply],[data-ai-discard]')) return this.author(button);
		if (button.matches('[data-ai-search-run]')) {
			const root = button.closest('[data-ai-search]'); const binding = this.bindings.get(root); if (!binding) return;
			return this.busy(button, async () => {
				binding.job?.abort();
				const field = root.querySelector('[data-ai-query]'), query = field.value, identity = this.identity();
				const job = new AbortController(); binding.job = job; this.jobs.add(job);
				const current = () => !job.signal.aborted && root.isConnected && root.querySelector('details').open && this.bindings.get(root) === binding && binding.job === job && identity === this.identity() && query === field.value && this.localEnabled();
				try {
					await this.ready('search', job.signal, current);
					if (!current()) return;
					const payload = await binding.payload();
					if (!current() || !this.status.enabled) return;
					const result = await this.request('/search', 'POST', { request_id: crypto.randomUUID(), query, ...payload }, job.signal);
					if (!current()) return;
					this.acceptStatus(result.status); if (!this.status.enabled || job.signal.aborted) return; this.results.set(root, result.results); root.querySelector('[data-ai-results]').replaceChildren(this.fragment(result.html)); root.querySelector('[data-ai-search-status]').textContent = result.results.length + ' matching snippets';
				} catch (error) {
					if (current()) throw error;
				} finally { this.jobs.delete(job); }
			});
		}
		if (button.matches('[data-ai-result]')) {
			const root = button.closest('[data-ai-search]'); const binding = this.bindings.get(root); const result = this.results.get(root)?.find(result => result.id === button.dataset.snippet && result.library === button.dataset.library && result.source === button.dataset.source);
			if (result && binding) return this.busy(button, () => binding.select(result));
		}
	}
	async author(button) {
		const root = button.closest('[data-ai-author]'); const binding = this.bindings.get(root);
		if (!binding || binding.applying || !root.isConnected) return;
		const panel = root.querySelector('[data-ai-proposal]'); const draft = root.querySelector('[data-ai-draft]'); const status = root.querySelector('[data-ai-author-status]');
		if (button.hasAttribute('data-ai-discard')) { binding.job?.abort(); binding.proposal = null; panel.hidden = true; return; }
		return this.busy(button, async () => {
			const apply = button.hasAttribute('data-ai-apply');
			if (apply && !binding.proposal) return;
			const selected = root.querySelector('[data-ai-edit-action][aria-pressed="true"]'); const action = selected?.dataset.aiEditAction || root.querySelector('[data-ai-action]')?.value || 'generate'; let prompt = root.querySelector('[data-ai-prompt]').value;
			if (selected && !apply) {
				const language = root.querySelector('[data-ai-language]');
				if (action === 'translate' && !language.value.trim()) { language.focus(); throw Error('Enter the language to translate into.'); }
				const instruction = action === 'translate' ? 'Translate the snippet into ' + language.value.trim() + '.' : action === 'template' ? 'Replace reusable values with named fields such as {{name}}.' : 'Improve the snippet’s wording, tone, grammar, or length.';
				prompt = instruction + (prompt.trim() ? '\nCustom instructions: ' + prompt.trim() : '');
			}
			const previousDraft = draft.value;
			binding.job?.abort();
			const job = new AbortController(); binding.job = job; this.jobs.add(job);
			const identity = this.identity();
			const attached = () => root.isConnected && this.identity() === identity && this.bindings.get(root) === binding && binding.job === job;
			const current = () => attached() && !job.signal.aborted;
			const discard = root.querySelector('[data-ai-discard]');
			if (apply) { binding.applying = true; draft.readOnly = discard.disabled = true; this.update(); }
			try {
				await this.ready('authoring', job.signal, current);
				if (!current()) return;
				const entry = await binding.read();
				if (!current() || !this.localEnabled() || !this.status.enabled) return;
				const snapshot = JSON.stringify(entry);
				if (apply) {
					if (snapshot !== binding.snapshot) throw Error('The snippet changed. Generate a new proposal to preserve your edits.');
					const proposal = structuredClone(binding.proposal);
					if (proposal.content.type === 'rich_text') proposal.content.markdown = draft.value; else proposal.content.text = draft.value;
					await binding.apply(proposal);
					if (!attached()) return;
					binding.proposal = null; panel.hidden = true; status.textContent = 'Draft applied. Review it, then Save.';
					if (root.classList.contains('ai-author-compact')) root.hidden = true;
					return;
				}
				const result = await this.request('/author', 'POST', { request_id: crypto.randomUUID(), action, prompt, entry: entry.entry || entry, library: entry.library }, job.signal);
				if (!current()) return;
				const latest = await binding.read();
				if (!current() || JSON.stringify(latest) !== snapshot || !this.localEnabled()) return;
				this.acceptStatus(result.status);
				if (!current() || !this.status.enabled) return;
				if (draft.value !== previousDraft) { status.textContent = 'Your draft edits were kept.'; return; }
				binding.proposal = result.proposal; binding.snapshot = snapshot;
				draft.value = result.proposal.content.markdown ?? result.proposal.content.text;
				panel.hidden = false; status.textContent = 'Review the proposal before applying it.';
			} catch (error) {
				if (current()) throw error;
			} finally {
				this.jobs.delete(job);
				if (apply) { binding.applying = false; draft.readOnly = discard.disabled = false; }
			}
		});
	}
	async confirm(message, label = 'Remove') { if (globalThis.Swal) return (await globalThis.Swal.fire({ title: message, showCancelButton: true, reverseButtons: true, confirmButtonText: label })).isConfirmed; return globalThis.confirm(message); }
	bindAuthor(root, read, apply) {
		if (!root) return;
		this.bindings.get(root)?.job?.abort();
		this.bindings.set(root, { read, apply });
		const form = root.closest('form');
		if (form && !this.authorForms.has(form)) {
			this.authorForms.add(form);
			const invalidate = event => {
				const author = event.currentTarget.querySelector('[data-ai-author]');
				const binding = this.bindings.get(author);
				if (!binding) return;
				if (author.contains(event.target)) {
					if (event.target.matches('[data-ai-prompt],[data-ai-language],[data-ai-action]')) binding.job?.abort();
					return;
				}
				binding.job?.abort(); binding.proposal = null; author.querySelector('[data-ai-proposal]').hidden = true;
			};
			form.addEventListener('input', invalidate);
			form.addEventListener('change', invalidate);
		}
		this.update();
	}
	removeLibrary(id) {
		for (const root of document.querySelectorAll('[data-ai-search]')) {
			this.bindings.get(root)?.job?.abort();
			const results = this.results.get(root);
			if (!results) continue;
			const remaining = results.filter(result => result.library !== id);
			if (remaining.length === results.length) continue;
			this.results.set(root, remaining);
			for (const button of root.querySelectorAll('[data-ai-result]')) if (button.dataset.library === id) button.remove();
			root.querySelector('[data-ai-search-status]').textContent = remaining.length + ' matching snippets';
		}
	}
	bindSearch(root, payload, select) {
		if (!root) return;
		const previous = this.bindings.get(root);
		previous?.job?.abort();
		this.bindings.set(root, { payload, select });
		if (!previous) {
			const cancel = () => this.bindings.get(root)?.job?.abort();
			root.querySelector('[data-ai-query]').addEventListener('input', cancel);
			root.querySelector('details').addEventListener('toggle', event => { if (!event.target.open) cancel(); });
			root.closest('.modal')?.addEventListener('hide.bs.modal', cancel);
		}
		this.update();
	}
}
