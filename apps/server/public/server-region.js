export const hostedServers = Object.freeze({ us: 'https://app.typerelay.com', eu: 'https://app-eu.typerelay.com' });

export class ServerRegion {
	constructor(form, hostOnly = false) {
		this.buttons = form.querySelectorAll('[data-region]');
		this.advanced = form.querySelector('.server-advanced');
		this.input = form.querySelector('#server');
		this.custom = form.querySelector('[data-custom-server]');
		this.login = form.querySelector('[data-custom-login]');
		this.hostOnly = hostOnly;
		this.region = 'us';
		for (const button of this.buttons) button.onclick = () => {
			this.region = button.dataset.region;
			this.update(false);
			form.requestSubmit();
		};
		this.advanced.onclick = () => this.update(this.custom.hidden);
		this.update(false);
	}
	set(origin) {
		const match = Object.entries(hostedServers).find(([, url]) => url === origin);
		if (!match) this.input.value = this.hostOnly ? new URL(origin).host : origin;
		this.update(!match);
	}
	get value() { return this.custom.hidden ? hostedServers[this.region] : this.input.value; }
	update(custom) {
		this.custom.hidden = !custom;
		this.advanced.setAttribute('aria-expanded', String(custom));
		this.login.hidden = !custom;
		this.input.required = custom;
		this.input.disabled = !custom || this.advanced.disabled;
	}
	set disabled(value) {
		for (const button of this.buttons) button.disabled = value;
		this.advanced.disabled = value;
		this.update(!this.custom.hidden);
	}
}
