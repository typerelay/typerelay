// Keep Stripe reads independent of the stored request, including after idempotent updates.
export class StripeSchedule {
	constructor(subscription, id = 'sched') {
		const item = subscription.items.data[0];
		this.subscription = subscription;
		this.schedule = { id, customer: subscription.customer, subscription: subscription.id, status: 'active', end_behavior: 'release', current_phase: { start_date: item.current_period_start }, phases: [{ start_date: item.current_period_start, end_date: item.current_period_end, trial_end: subscription.trial_end ?? null, proration_behavior: 'create_prorations', items: [{ price: item.price.id, quantity: item.quantity }] }] };
	}
	async create() {
		this.subscription.schedule = this.schedule.id;
		return this.retrieve();
	}
	async retrieve() { return structuredClone(this.schedule); }
	async update(id, input) {
		Object.assign(this.schedule, structuredClone(input));
		const renewal = this.schedule.phases[1];
		// These fixtures start in January 1970.
		renewal.end_date = renewal.start_date + 31 * 86400;
		delete renewal.duration;
		return this.retrieve();
	}
}
