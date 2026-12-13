import { AdminAccounts } from './admin_accounts.js';
import { ProductUpdates } from './product_updates.js';
import { Cron } from 'croner';
import { Libraries } from './libraries.js';
import { Billing } from './billing.js';
import { WhiteLabel } from './white_label.js';
import { Helpmonks } from './helpmonks.js';
import { recordException } from '@typerelay/observability';
import { SignupNotifications } from './signup_notifications.js';
import { Auth } from './auth.js';

export class Scheduler {
	static start({ CronClass = Cron, cleanup = () => Libraries.cleanup(), expireTrials = () => Billing.runTrialExpiry(), restorePendingFree = () => Billing.restorePendingFree(), retryScheduledChanges = () => Billing.retryScheduledChanges(), enrollPendingUsers = () => Helpmonks.enrollPendingUsers(), retryConfirmations = () => Auth.retryConfirmations(), reconcileSignupNotifications = () => SignupNotifications.reconcile(message => Auth.mail.sendMail(message)), reconcileWhiteLabel = () => WhiteLabel.reconcile(), purgeAccounts = () => AdminAccounts.recover(), expireUnconfirmed = () => AdminAccounts.expireUnconfirmed(), syncProductUpdates = () => ProductUpdates.syncProductUpdates(), productUpdatesEnabled = ProductUpdates.enabled(), logger = console } = {}) {
		let running = false;
		const cleanupJob = new CronClass('30 2 * * *', { protect: true }, async () => {
			if (running) return;
			running = true;
			try {
				const summary = await cleanup();
				logger.log(`Trash cleanup complete: purged ${summary.libraries} libraries and ${summary.snippets} snippets; failed accounts ${summary.failed || 0}`);
			} catch (error) {
				recordException(error);
				logger.error(`Trash cleanup failed: ${error.message}`);
			} finally {
				running = false;
			}
		});
		const trialJob = new CronClass('*/5 * * * *', { protect: true }, async () => {
			try { const summary = await expireTrials(); if (summary.expired) logger.log(`Trial lifecycle complete: downgraded ${summary.expired} accounts to Free`); } catch (error) { recordException(error); logger.error(`Trial lifecycle failed: ${error.message}`); }
			try { await retryScheduledChanges(); } catch (error) { recordException(error); logger.error(`Scheduled subscription reconciliation failed: ${error.message}`); }
			try { await restorePendingFree(); } catch (error) { recordException(error); logger.error(`Free subscription reconciliation failed: ${error.message}`); }
		});
		const helpmonksJob = new CronClass('* * * * *', { protect: true }, async () => {
			try { const summary = await enrollPendingUsers(); if (summary.checked) logger.log(`Helpmonks signup sequence complete: enrolled ${summary.enrolled}, retrying ${summary.retrying}, failed ${summary.failed}`); } catch (error) { recordException(error); logger.error(`Helpmonks signup sequence failed: ${error.message}`); }
		});
		const signupNotificationJob = new CronClass('* * * * *', { protect: true }, async () => {
			try { await retryConfirmations(); } catch (error) { recordException(error); logger.error('Email confirmation reconciliation failed'); }
			try { const summary = await reconcileSignupNotifications(); if (summary.checked) logger.log(`Signup notifications complete: sent ${summary.sent}, retrying ${summary.retrying}, failed ${summary.failed}`); } catch (error) { recordException(error); logger.error(`Signup notification reconciliation failed: ${error.message}`); }
		});
		const whiteLabelJob = new CronClass('*/5 * * * *', { protect: true }, async () => {
			try { const summary = await reconcileWhiteLabel(); if (summary.checked) logger.log(`White-label reconciliation complete: checked ${summary.checked}, updated ${summary.updated}, failed ${summary.failed}`); } catch (error) { recordException(error); logger.error(`White-label reconciliation failed: ${error.message}`); }
		});
		const deletionJob = new CronClass('* * * * *', { protect: true }, async () => { try { await purgeAccounts(); } catch (error) { recordException(error); logger.error('Account deletion recovery failed'); } });
		const unconfirmedJob = new CronClass('*/15 * * * *', { protect: true }, async () => { try { const summary = await expireUnconfirmed(); if (summary.checked) logger.log(`Unconfirmed signup cleanup complete: deleted ${summary.deleted}, kept ${summary.kept}`); } catch (error) { recordException(error); logger.error(`Unconfirmed signup cleanup failed: ${error.message}`); } });
		let productUpdatesJob = null;
		if (productUpdatesEnabled) {
			let syncing = false;
			const sync = async () => {
				if (syncing) return;
				syncing = true;
				try { const result = await syncProductUpdates(); logger.log(`Product updates synced: ${result.fetched} posts`); } catch (error) { recordException(error); logger.error(`Product update sync failed: ${error.message}`); } finally { syncing = false; }
			};
			productUpdatesJob = new CronClass('*/15 * * * *', { protect: true }, sync);
			void sync();
		}
		return { cleanupJob, trialJob, helpmonksJob, signupNotificationJob, whiteLabelJob, deletionJob, unconfirmedJob, productUpdatesJob };
	}
}
