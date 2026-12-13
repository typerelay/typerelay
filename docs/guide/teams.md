---
title: "TypeRelay teams and roles"
description: "Manage TypeRelay team roles, invitations, groups, shared-library access, member changes, and plan limits without exposing private libraries."
---

# Teams and roles

Team management and library sharing are included in Pro and Team. Open the avatar menu, choose **Settings → My team**, and confirm the correct account is selected.

## Roles

| Capability | Owner | Admin | Member |
| --- | ---: | ---: | ---: |
| Rename the account | Yes | Yes | No |
| Invite members and revoke invitations | Yes | Yes | No |
| Create and edit groups | Yes | Yes | No |
| Promote or demote admins | Yes | No | No |
| Remove a member | Yes | Yes, except admins | No |
| Manage any shared library | Yes | Yes | No |
| Read another person’s private library | No | No | No |
| Use assigned shared libraries | Yes | Yes | Yes |
| Manage subscription and white-label settings | Yes | Yes | No |

The initial account creator is its owner. The owner cannot be removed. Only the owner can promote a member to admin or demote an admin. There is currently no ownership-transfer control.

## Invite someone

Under **Settings → My team → Add teammate**, enter the person’s name and email to add them directly. Use **Send email notification** to send a welcome message. Adding someone directly cancels any invitation for that address. If the welcome email or billing refresh fails, the person is still a member. They can sign in with a magic link.

For invitations that require acceptance, a signed-in owner or admin can send the email address to `POST /api/v2/team/invitations`. Repeat the request with the same address to resend. A pending invitation reserves one seat and expires after seven days. Owners and admins can revoke it under **Settings → My team**.

If the first send stops before TypeRelay can confirm delivery, the seat reservation ends after 10 minutes. **Delivery unconfirmed** means the invitation holds no seat. You can resend or revoke it. If the email arrived, the recipient can still join while a seat is available.

The recipient opens the link, signs in with the invited email address, and confirms **Join this TypeRelay team?**. Acceptance uses the reserved seat if the invitation has one. If you no longer belong to a workspace, open the invitation on the main TypeRelay site, sign in with the invited address and select **Join team**.

## Remove or change a member

The owner can change a member between Member and Admin. Owners and admins can remove ordinary members; admins cannot change or remove other admins. Removing a member clears their direct library assignments and group memberships and revokes their connected devices, personal access tokens and OAuth grants for that account. If they rejoin, assign any direct shares they need again.

On the removed person’s next successful desktop sync, shared libraries they can no longer read are removed from active search and expansion. Unsent edits are retained in local recovery instead of being uploaded to a library they no longer have permission to change.

## Groups

Groups are flat collections of existing account members. Owners and admins can create, rename, change membership or delete a group. Assign a group under a library’s **Sharing and settings** to avoid maintaining the same member list on each library.

Deleting a group removes that grant. A member may retain access through a direct assignment, another group, library ownership or an account owner/admin role.

## Share safely

Library sharing is explicit. Team membership alone does not reveal private libraries or grant access to shared libraries. For each library, verify both the assignees and the **Editing** choice:

- **Creator and account admins only** gives assigned members read-only access.
- **Assigned members may edit** lets assigned members change, move and trash snippets in that library.

Moving a snippet into a shared library shares it under the destination’s rules. Moving one out requires edit access to both libraries.

## Personal abbreviations

An existing personal abbreviation replaces a shared snippet's default only for its owner; the expansion stays shared. In the web app, open a shared snippet you can edit and choose **My abbreviation** to set, reset or resolve your override. The desktop interface does not yet expose a control for managing these overrides.

Personal abbreviations sync to your devices, browser extension, and mobile keyboard. Concurrent changes are retained as personal conflicts rather than changing the shared abbreviation.

You cannot assign an abbreviation already used by another active snippet. If a later shared update introduces a duplicate, automatic expansion pauses for that abbreviation. Both snippets remain available through search and manual insertion.

An existing personal abbreviation remains usable if your access becomes read-only. It follows the snippet between shared libraries, is suspended while private or in Trash, and is removed on permanent deletion. Copies and exports retain the shared default.

## Plan changes

Pro costs $4 USD or €4 EUR per user per month for 1–5 users. Team costs $8 USD or €8 EUR per user per month from the first seat. Billing currency follows your app region. Prices exclude applicable taxes. The owner and pending invitations count toward purchased capacity; buy enough seats before adding more people. Seat reductions and Team-to-Pro changes take effect at renewal only after active members and pending invitations fit the requested capacity.

After a downgrade from Team, non-owner memberships cannot use that account and sharing controls are disabled. Existing content is retained. Upgrade again or remove extra members and sharing grants as appropriate.
