export const hostedServers = Object.freeze({ us: 'https://app.typerelay.com', eu: 'https://app-eu.typerelay.com' });

export class ServerRegion {
	constructor(form, hostOnly = false) {
		this.control = form.querySelector('#server-region');
		this.input = form.querySelector('#server');
		this.custom = form.querySelector('[data-custom-server]');
		this.hostOnly = hostOnly;
		this.control.addEventListener('change', () => this.update());
		this.update();
	}
	set(origin) {
		const hosted = Array.from(this.control.options).find(option => option.value === origin);
		this.control.value = hosted ? origin : 'custom';
		if (!hosted) this.input.value = this.hostOnly ? new URL(origin).host : origin;
		this.update();
	}
	get value() { return this.control.value === 'custom' ? this.input.value : this.control.value; }
	update() {
		const custom = this.control.value === 'custom';
		this.custom.hidden = !custom;
		this.input.required = custom;
		this.input.disabled = !custom || this.control.disabled;
	}
	set disabled(disabled) { this.control.disabled = disabled; this.update(); }
}
