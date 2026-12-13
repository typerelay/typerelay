export class EmailConfirmation {
	constructor(app) {
		this.app = app;
		const banner = document.querySelector('#email-confirmation-banner');
		if (!banner) return;
		this.deadline(banner.querySelector('time')?.dateTime);
		const refresh = () => this.refresh().catch(() => {});
		window.addEventListener('focus', refresh);
		document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
		document.querySelector('#email-confirmation-resend')?.addEventListener('click', event => this.resend(event.currentTarget));
	}
	deadline(value, expired = value && new Date(value) <= new Date()) {
		const banner = document.querySelector('#email-confirmation-banner');
		const time = banner?.querySelector('time');
		if (!time) return;
		window.clearTimeout(this.timer);
		if (value) {
			const date = new Date(value);
			time.dateTime = value;
			time.textContent = date.toLocaleString();
			if (!expired) this.timer = window.setTimeout(() => this.deadline(value), date - Date.now());
		}
		banner.querySelector('[data-confirm-deadline]').hidden = !value;
		banner.querySelector('[data-confirm-pending]').hidden = !!expired;
		banner.querySelector('[data-confirm-expired]').hidden = !expired;
		banner.querySelector('#email-confirmation-resend').hidden = !!expired;
	}
	async refresh() {
		if (!document.querySelector('#email-confirmation-banner')) return;
		const status = await this.app.request('email-confirmation');
		if (status.confirmed) {
			window.clearTimeout(this.timer);
			document.querySelector('#email-confirmation-banner')?.remove();
		} else this.deadline(status.confirm_by);
	}
	async resend(button) {
		button.disabled = true;
		try { this.app.toast((await this.app.request('email-confirmation', 'POST', {})).message); }
		catch (error) {
			if (error.code === 'confirmation_expired') this.deadline(null, true);
			else this.app.toast(error.message, 'error');
		} finally { button.disabled = false; }
	}
}
