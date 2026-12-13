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
		clearTimeout(this.timer);
		this.timer = null;
		const button = document.querySelector('[data-trial-countdown]');
		if (!button) return;
		const startedAt = new Date(button.dataset.trialStartedAt);
		const endsAt = new Date(button.dataset.trialEndsAt);
		const trialDays = Number(button.dataset.trialDays);
		if (![startedAt.getTime(), endsAt.getTime(), trialDays].every(Number.isFinite)) return;
		if (now >= endsAt) {
			if (this.expiry !== +endsAt) { this.expiry = +endsAt; this.attempts = 0; }
			// Applying billing fragments can re-enter refresh while the server still sees an active trial.
			if (this.refreshing || this.attempts >= 3) return;
			if (this.attempts) this.timer = setTimeout(() => this.checkExpiry(), 60000);
			else this.checkExpiry();
			return;
		}
		this.expiry = null;
		button.textContent = TrialCountdown.text(startedAt, now, trialDays);
		const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
		const delay = Math.min(midnight - now, endsAt - now);
		this.timer = setTimeout(() => this.refresh(), Math.max(1, delay + 100));
	}
	async checkExpiry() {
		this.timer = null;
		this.refreshing = true;
		this.attempts++;
		try { await this.app.refreshBilling(); }
		catch (error) { this.app.toast(error.message, 'error'); }
		finally {
			this.refreshing = false;
			if (this.expiry && this.attempts < 3 && document.querySelector('[data-trial-countdown]')) this.timer = setTimeout(() => this.checkExpiry(), 60000);
		}
	}
	stop() { clearTimeout(this.timer); this.timer = null; this.expiry = null; }
}
