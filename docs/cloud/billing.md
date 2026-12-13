---
title: "TypeRelay Cloud billing"
description: "Understand TypeRelay Cloud plans, USD and EUR pricing, trials, seat limits, cancellation, Stripe Tax, and custom-domain CNAME and ownership TXT verification."
---

# Billing

Hosted TypeRelay accounts start on Free. Account owners and admins can open **Settings → Subscription** to start the one-time seven-day Pro trial, buy Pro or Team, change purchased seat capacity, update payment details, view invoices, or cancel at the end of the billing period.

If your subscription status is **Unpaid** or **Incomplete**, choose **Review payment in Stripe**. For a past-due subscription, choose **Manage billing, invoices, or cancellation** to update your payment method.

If a billing action reports that billing changed, refresh Subscription and retry. An older confirmation cannot overwrite a newer subscription update or cancellation.

Free includes one person, 250 active snippets, one active library, and one connected machine. API and MCP access require Pro or Team. Pro costs $4 USD or €4 EUR per user per month for 1–5 users, including the owner. Team costs $8 USD or €8 EUR per user per month with no plan user cap. The US app bills in USD and the EU app bills in EUR. Both paid plans include sharing, team management, team statistics and private web AI; local AI is available on all plans. Team accounts in the US can add brand assets and custom domains. Trashed content does not count until restored; existing data is retained after a downgrade.

If you are over the Free snippet limit after a downgrade, you can edit existing snippets and move them to Trash. Add or restore snippets once you have room.

Both paid plans start at one purchased seat. Pending invitations reserve seats. Purchase enough seats in Subscription before inviting or adding people. An active Pro trial allows up to five users. Seat reductions and Team-to-Pro changes take effect at renewal after current members and invitations fit the target.

Scheduled reductions reserve the future capacity immediately. Cancel a scheduled change in Subscription before choosing another plan or seat count. If Stripe already applied the change at renewal, check the current plan and seat count. Canceling the schedule leaves that renewal in place. Stripe confirms upgrades using the exact plan and seat count selected in TypeRelay. The general customer portal manages invoices, payment details, billing details, and cancellation; plan and seat selection starts in TypeRelay.

If someone edits the schedule directly in Stripe, TypeRelay leaves those changes in place. Review the schedule in Stripe before changing your plan or seat count again. A pending change still needs confirmation. A canceled request does not change your plan.

Confirm your email address before opening paid Checkout. If payment is incomplete, your existing no-card trial continues until its original expiry.

Opening Checkout reserves its selected capacity during a trial. Finish the existing checkout or cancel it in Subscription before choosing another quantity. The reservation also clears if checkout expires or its subscription is canceled or expires before activation. You can then start a new checkout.

If retained memberships exceed a plan's capacity, the owner and earliest members within that capacity keep access. Other memberships remain stored and regain access when enough seats become available; a Pro trial never activates more than five people.

The no-card Pro trial becomes paid immediately when Checkout completes. Without Checkout, request-time checks end Pro access at the exact expiry timestamp and a protected scheduler persists the return to Free every five minutes. A canceled paid subscription returns to Free after Stripe confirms the subscription ended.

TypeRelay Cloud queues the getting-started emails when a new account owner confirms their email address. TypeRelay retries failed enrollments every five minutes, up to twelve attempts. Starting a Pro trial preserves any existing enrollment. For an older account without an enrollment, starting a trial queues the emails if the owner's address is confirmed.

Stripe Tax is enabled for Checkout. Keep the live account's registrations active. Prices exclude applicable taxes. Existing product tax categories are preserved when updating the catalog.

## White-label domains

On the US app, Team owners and admins can upload a navigation logo, login logo, and favicon in **Settings → White-label**. For a custom hostname, save the hostname first. Add both DNS records shown in these settings:

| Type | Name | Value |
| --- | --- | --- |
| CNAME | Your custom hostname, for example `app.example.com` | `custom.typerelay.com` (DNS-only) |
| TXT | `_typerelay.<custom-hostname>`, for example `_typerelay.app.example.com` | `typerelay-domain-verification=<account-id>` |

Copy the exact TXT value from settings. It identifies the account that may claim this hostname. Some DNS providers add the zone name automatically; enter the record name so its full name matches the name in settings. Keep both records in DNS, then select **Verify**. TypeRelay shows the domain as active only after Cloudflare reports both hostname and SSL status active. A saved hostname that is not verified does not reserve the domain. After an account verifies both the CNAME and its ownership TXT record, other accounts cannot connect the same hostname.

Brand assets accept PNG, JPG, WebP, AVIF, GIF or ICO images up to 5 MB and are normalized to PNG storage. Removing an asset returns that location to the TypeRelay default. The hostname field accepts only a hostname on your own domain, not a URL, path, TypeRelay-owned name or hostname already connected to another account.

Branding changes retain files that may still be selected. If a save reports an error, reload White-label settings before retrying because the change may already have completed.

Domain states distinguish missing DNS from pending SSL. **Refresh** rechecks the existing Cloudflare hostname; **Verify** checks the DNS CNAME and creates or recovers the Cloudflare custom hostname. A new hostname requires the matching CNAME and account TXT record before TypeRelay reserves it or creates a Cloudflare hostname. Missing, incorrect, or unavailable DNS cannot create a provider hostname. Existing working domains continue to refresh without a new TXT check. If Cloudflare reports that the provider hostname is missing, recreation requires both records again, even for a previously verified domain. A failed DNS recheck preserves an existing verified reservation and does not disable a working provider hostname. Remove or change the hostname to release it after external cleanup finishes. Removing the domain stops branded-host routing but does not remove the account or its libraries. A Team-plan loss disables the custom hostname until the entitlement returns.

Domain changes run one at a time per account. A conflicting request returns 409; retry after the current operation finishes. If a provider request has an uncertain outcome, TypeRelay keeps its reservation and cleanup details. **Verify** or **Refresh** can recover a provider record only when its account and claim metadata match. A pending create is never repeated or discarded merely because time passed. If no exact record can be confirmed, an operator must reconcile the provider state before the hostname can be changed or removed.

Older Cloudflare records without account and claim metadata require operator reconciliation before domain changes or cleanup. TypeRelay preserves their existing routing and reservation and does not automatically adopt or delete them. A disabled domain stays disabled until its pending cleanup is resolved, even if the Team entitlement returns.

Passkeys are bound to the regional application hostname (`app.typerelay.com` for US or `app-eu.typerelay.com` for EU); branded domains support password, magic-link, and authenticator-code sign-in.

## Single sign-on

[SAML SSO](../guide/sso) is available on Pro and Team, including the Pro trial. A custom domain is optional and remains a Team feature. SSO sign-in and enforcement are inactive on Free; configuration is retained and owners can use ordinary sign-in.
