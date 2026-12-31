---
title: "Troubleshoot TypeRelay Desktop"
description: "Troubleshoot TypeRelay Desktop panel, expansion, insertion, synchronization, and update problems on Omarchy, macOS, and Windows."
---

# Troubleshooting

## The panel does not open

- Left-click the **T** icon or open TypeRelay from the application launcher.
- Try the tray/menu-bar **Settings** action and choose a different global shortcut if the current one conflicts.
- On Omarchy, confirm the panel is running separately from the expansion service.

## Expansion does not run

- Confirm the snippet has an abbreviation and that you type the local prefix, abbreviation and Space or Enter.
- Confirm the library is active and readable, and no other active snippet uses the same abbreviation.
- To [correct a shortcut](../guide/snippets#correct-a-shortcut-as-you-type), move back with the arrow keys, fix the text and return to the end before pressing Space. On macOS and Omarchy, you can also click inside the shortcut if the editor lets TypeRelay verify the text and cursor position.
- If a click cancels the match, start again with the prefix and use the arrow keys. Use the keyboard in terminals and for Omarchy templates that open a form.
- Switching fields, clicking outside the shortcut, using a modifier shortcut or typing an unsupported character cancels the match.
- On Omarchy, if you correct a shortcut with the mouse and focus moves during expansion, TypeRelay discards any typing still waiting to reach the original field. This includes a second shortcut you typed while waiting. If you keep holding Shift, it still applies to the next key you press.
- On Omarchy, run `systemctl --user status typerelay` and check that Espanso is not running.
- On macOS, grant Input Monitoring and test with a physical/local keyboard. Apple Screen Sharing/VNC input may bypass abbreviation detection.
- On Windows, leave the TypeRelay TUI and test a non-elevated target application.

## Insertion fails or goes to Copy

TypeRelay inserts only after restoring and rechecking the original window. A closed window, operating-system focus refusal, permission denial, protected application or unsupported clipboard state causes a safe failure. Reopen the target and retry, or use **Copy**.

On macOS, confirm Accessibility for focus restoration/insertion; Input Monitoring is also needed for continuous expansion. On Windows, TypeRelay cannot insert from a normal process into an elevated/protected application. On Remote Desktop, prior clipboard content may not be restorable.

On Linux, clipboard-based insertion leaves the inserted snippet on the clipboard. Typerelay does not read or restore the previous clipboard, so an unresponsive previous owner cannot block preparation and restoration cannot overwrite a newer copy. If insertion is cancelled after the snippet is placed on the clipboard, it stays there until your next copy. Delayed insertion requests expire before further keystrokes are sent.

On local Windows, insertion stops if TypeRelay cannot preserve the clipboard, including unsupported bitmap formats or content over 16 MiB. Use **Copy** only when you want to replace the clipboard. A newer copy takes priority over clipboard restoration.

## Sync fails

Check the server origin, network connection, selected account, plan/device limit and current library permission. The URL must be an HTTPS origin without a path, except loopback HTTP for development.

Read-only libraries cannot upload edits. After access revocation, the next successful sync removes the library from active search and expansion and preserves unsent edits in recovery. Resolve same-snippet conflicts in the web app. If the server reports protocol 6 is required, upgrade the engine, TUI and panel together.

Use **Settings → Connected devices** to confirm the device is still active. A revoked device must disconnect locally and authenticate again if access should be restored.

## Updates fail

Use **Check for updates** to see the immediate error. Verify network access to the configured updater endpoint and install only matching signed artifacts. On Omarchy, never update the engine, TUI or panel independently.

The menu is disabled while a check, download, or installation prompt is active. Checks time out after 30 seconds and downloads after 10 minutes on every desktop platform. An error restores the menu for retry; dismissing an error or an up-to-date message is not required to enable it again.

See [Operating system notes](./platforms) for platform-specific limits and [Sync and offline use](../guide/sync) for queue/recovery behavior.
