---
title: "TypeRelay sync and offline use"
description: "Connect TypeRelay Desktop, enroll local libraries, synchronize offline changes, resolve conflicts, handle permission changes, and disconnect safely."
---

# Sync and offline use

TypeRelay is local-first. The desktop reads and writes SQLite; the server is used to synchronize enrolled libraries, distribute accessible server libraries and coordinate team permissions. Exported YAML is a portable copy, not live storage.

## What synchronizes

- Library names, snippets, ordering, content type, code language and template definitions.
- Sharing grants and read/edit/manage permissions.
- Trash state, restore deadlines, moves and conflict resolutions.
- Template defaults and definitions, but never answers entered while filling a template.

The trigger prefix, panel shortcut and launch-at-login setting are local to each machine.

Downloaded libraries receive an available local name when their server name is already in use. Existing local libraries are retained.

Each library can hold up to 1 MiB of snippet data. Each person can sync up to 256 active libraries and 8 MiB in total, including shared libraries. If a change would put someone over a limit, TypeRelay leaves the libraries unchanged. Split an oversized library or reduce the number of libraries you share with that person. Resolve pending conflicts before moving a snippet to a library with additional editors.

## Connect a machine

In the desktop panel, open **Settings → Sync**, select [your US, EU, or Custom server](/guide/accounts#choose-your-server) and choose **Authenticate**. Sign in in the browser, select an account and approve the device. The connection uses short-lived access tokens and a rotating refresh token stored in the private local sync directory.

The CLI equivalent is:

```fish
typerelay connect --server https://app.example.com
```

Use `--no-browser` to print the approval URL without opening it. Authentication waits up to five minutes for the loopback callback.

## Enroll local libraries

Local libraries are never uploaded merely because the desktop is connected. Select them under **Desktop Settings → Sync → Local libraries** and choose **Upload selected**, or run:

```fish
typerelay enroll "Library name"
```

Enrollment queues creation of a private server library. Snippets already in Trash stay on this device until you restore them. If the server declines enrollment, the library and its edits stay on this device. Configure team sharing later in the web app. A library already synchronized does not appear in the local enrollment list.

Server libraries you are allowed to read download automatically. This includes your synchronized libraries and shared libraries assigned directly or through a group.

## Automatic and manual sync

The resident desktop worker checks every 30 seconds. Pending local changes trigger a faster retry after about two seconds. **Sync now** requests an immediate cycle; it does not replace or reload the current view.

If the connection drops while TypeRelay Desktop renews your sign-in, it retries automatically. With an updated desktop app and server, the app can recover the same sign-in for up to 10 minutes after the server renews it, even if you restart the app. Leave the app signed in and select **Sync now** when your connection returns. If the error persists, back up your local changes before disconnecting.

The server retains an incremental window of 10,000 sequence steps. An older cursor receives a full snapshot automatically, including the current access manifest and deletion records. Pending local edits still follow the normal conflict and recovery rules. Compact deletion records remain on the server to prevent old uploads from restoring permanently removed snippets.

Manual sync reports start, success, failure or changes needing attention through desktop notifications and the panel status. Automatic background sync stays quiet. Notifications still depend on operating-system notification settings.

The CLI equivalent is:

```fish
typerelay sync
```

## Work offline

If someone adds snippets to a library while your merge is waiting to sync, TypeRelay moves the selected snippets and keeps the source library for the new ones. Check the source before you merge again.

Search, expansion and editing continue without a network connection. Each change and its stable operation ID are committed to SQLite together, then retried unchanged. Temporary network and server failures leave the queue intact.

When a server rejects a stale or unauthorized operation, TypeRelay keeps recoverable local content in its recovery store, removes the rejected queue item and refreshes authoritative state. This includes edits rejected because a library is gone (HTTP 410) and invalid edits the server cannot accept (HTTP 400 or 422), such as rich text whose images exceed the size limit, so later changes continue to sync. If an image exceeds the server quota, the desktop client saves the affected edit in recovery and continues syncing independent edits. The TUI sync status reports the failure. Permanently purged server content cannot be restored locally. Before a detached library is reconciled after reconnecting, TypeRelay creates a SQLite backup under the local `backups` directory. If reconnection fails, TypeRelay removes the backup from that attempt and keeps earlier backups.

## Recover rejected edits

If you edit a snippet and move it in one step, Recovery keeps the edited version, including its images. Check Recovery if another device permanently deleted the destination library or the server declined to enroll it. You can recover your local edits if the original snippet still exists.

If you create a snippet while disconnected and move it to Trash before reconnecting, it stays in local Trash for the rest of its 30 days.

On mobile, tap **Review recovered edits** above the snippet list. Read the reason, then choose **Restore as new snippet**. TypeRelay selects the original library if you can still edit it. Otherwise, choose a destination. Check who can read that library before you save the copy. Dismiss the recovered edit after saving.

If a library becomes read-only while you have an unfinished draft, tap **Resume draft** to read it. Choose **Save as new** to copy the draft to a library you can edit. The original snippet stays unchanged.

Open **Desktop Settings → Sync → Recovered edits** to read the saved content and rejection reason. Choose **Copy** to save the text. For an edit with images, choose **Export with images** and save a new file ending in `.typerelay.zip`. The bundle includes the snippet and its images. Copying text alone leaves **Dismiss** disabled for these edits.

**Dismiss** removes the recovery record from this device. Dismissing the last recovered edit linked to a sync error clears that error, even from an older desktop tool sharing the local database. Sync errors from other operations stay visible.

When you open the updated client, TypeRelay also clears linked warnings for edits you already dismissed before upgrading.

In the TUI, choose **Recovery (F12)** outside the editor. Use the arrow or Page Up/Page Down keys to read the records, `r` to resume one as a draft, `c` to copy, `e` to export, `d` to dismiss a preserved record, and Esc to return.

Save a resumed draft before dismissing the recovery record. If you discard the draft, the record stays in Recovery. To keep a copy with images outside TypeRelay, export a `.typerelay.zip` bundle. A JSON copy leaves out the images and does not unlock dismissal.

The CLI prints the same records as JSON:

```fish
typerelay recovery
typerelay recovery --dismiss RECOVERY_ID
```

If a record shows `"has_images": true` and `"preserved": false`, the CLI blocks dismissal. In the TUI, press **F12**, select the edit and press `e` to export a `.typerelay.zip` bundle. You can also resume the edit and save it as a snippet. Then run the dismissal command again.

Recovery does not retry a rejected operation or restore server permissions.

## Conflicts

Different snippet IDs merge independently. If the same snippet changed from an older base on two devices, the server retains the local, base and current server versions as a conflict. Open the web app and choose **Resolve** and one of these options. Resolving a conflict deletes the stored versions.

- keep the local version, including a local deletion;
- keep the current server version; or
- edit and save a merged version.

If you saved several versions while offline, check **Needs review** for the latest local text. A conflict in one snippet does not stop independent edits to other snippets from syncing.

If the library changes or the snippet moves while you review a conflict, reopen it to see the latest version before saving. Desktop and terminal editors also check the library and version you reviewed. You can save an older terminal merge draft as a new snippet.

Review conflicts in **Desktop Settings → Sync → Needs review**. It shows the base, local and server records and lets you keep either side or edit a merged record. You need current edit access to resolve a conflict. Other libraries and non-conflicting changes continue to sync.

## Permission changes and revocation

The server sends a complete access manifest. After a successful sync, a library you can no longer read is removed from active local search and expansion. Pending edits for that library are removed from the upload queue and retained in recovery. A read-only library remains searchable but local edits cannot upload.

Removing a team member revokes that member’s devices for the account. Revoking a single device blocks further sync without signing the user out elsewhere.

## Disconnect

Use the account’s **Connected devices** settings to revoke a machine remotely, or run locally:

```fish
typerelay disconnect
```

Local disconnect revokes the current device, removes its credentials, marks synchronized libraries as local and preserves snippets and their last server baselines. Pending changes are moved to recovery. When the same user reconnects to the same account and server, TypeRelay merges independent edits by snippet ID. If two people changed the same snippet, review the conflict. Offline Trash and restore actions for snippets and libraries sync when the server version still matches. If you edited a snippet before moving it to Trash, restoring it brings back the edited text. If someone changed the library, review its current state before trying again.

Libraries from another user, account or server remain local. TypeRelay also keeps older libraries locally when it cannot verify who disconnected them. To review older terminal drafts that have no saved owner, open **Drafts** while disconnected. Changing only the server URL never redirects existing credentials.

Disconnect discards usage statistics that have not uploaded yet. Connecting to another account or server also removes usage queued for the previous identity. This applies to native clients and the browser extension.

## Compatibility

Desktop and server must both support sync protocol 6. A mismatch stops sync with an upgrade message before content is exchanged. Upgrade the engine, TUI and panel together on Omarchy. Rich-text image manifests sync with library records; authenticated binary transfers are deduplicated and completed before a changed snapshot becomes active. If an image download fails, the device still applies access restrictions and permanent deletions that the server sent.
