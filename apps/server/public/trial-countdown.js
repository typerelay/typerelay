export class TrialCountdown {
	constructor(app) { this.app = app; this.timer = null; }
	static text(startedAt, now, trialDays) {
		const startDay = Date.UTC(startedAt.getFullYear(), startedAt.getMonth(), startedAt.getDate());
		const currentDay = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
		const elapsed = Math.max(0, Math.floor((currentDay - startDay) / 86400000));
		const days = Math.max(0, trialDays - elapsed);
		return days === 0 ? 'Trial ends today' : `Trial ends in ${days} day${days === 1 ? '' : 's'}`;
	}
	refresh(now = new Date()) {
		const button = document.querySelector('[data-trial-countdown]');
		if (!button) return this.stop();
		const startedAt = new Date(button.dataset.trialStartedAt);
		const endsAt = new Date(button.dataset.trialEndsAt);
		const trialDays = Number(button.dataset.trialDays);
		if (![startedAt.getTime(), endsAt.getTime(), trialDays].every(Number.isFinite)) return this.stop();
		// Applying billing fragments may re-enter refresh during a request or its retry delay.
		if (now >= endsAt && this.expiry === +endsAt) return;
		this.stop();
		if (now >= endsAt) {
			this.expiry = +endsAt;
			void this.checkExpiry(this.expiry);
			return;
		}
		button.textContent = TrialCountdown.text(startedAt, now, trialDays);
		const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
		const delay = Math.min(midnight - now, endsAt - now);
		this.timer = setTimeout(() => this.refresh(), Math.max(1, delay + 100));
	}
	async checkExpiry(expiry, delay = 60000) {
		this.timer = null;
		try { await this.app.refreshBilling(); }
		catch (error) { this.app.toast(error.message, 'error'); }
		if (this.expiry !== expiry || !document.querySelector('[data-trial-countdown]')) return;
		this.timer = setTimeout(() => this.checkExpiry(expiry, Math.min(delay * 2, 300000)), delay);
	}
	stop() { clearTimeout(this.timer); this.timer = null; this.expiry = null; }
}
