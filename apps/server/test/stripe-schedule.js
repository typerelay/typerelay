// Keep Stripe reads independent of the stored request, including after idempotent updates.
export class StripeSchedule {
	constructor(subscription, id = 'sched') {
		const item = subscription.items.data[0];
		this.subscription = subscription;
		this.schedule = { id, customer: subscription.customer, subscription: subscription.id, status: 'active', end_behavior: 'release', current_phase: { start_date: item.current_period_start }, phases: [{ start_date: item.current_period_start, end_date: item.current_period_end, items: [{ price: item.price.id, quantity: item.quantity }] }] };
	}
	async create() {
		this.subscription.schedule = this.schedule.id;
		return this.retrieve();
	}
	async retrieve() { return structuredClone(this.schedule); }
	async update(id, input) {
		Object.assign(this.schedule, structuredClone(input));
		return this.retrieve();
	}
}
