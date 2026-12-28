---
title: "TypeRelay Desktop launcher | Preview, edit and pin snippets"
description: "Learn TypeRelay Desktop shortcuts, preview snippets with Space, and add snippets to custom lists from the preview or by dragging them onto a tab."
---

# Search panel

Press **Ctrl+Shift+;** or click the **T** icon in the tray or menu bar. **All snippets** opens with the first available snippet selected. Scroll or use the arrow keys to browse. Type an abbreviation, title or part of the text to search the current tab. Each result shows its library and a preview.

Click a result once, or use the arrow keys and **Enter**, to insert it into the previously active application. **Copy**, **Ctrl+C** and **Super/Command+C** copy the highlighted result, even while the search field has focus. TypeRelay rechecks the snippet revision and access before using it. From the results, press **Escape** or click outside the panel to close it.

Click **?** next to Settings for keyboard shortcuts and tips on using lists. The first shortcut shows how to open TypeRelay on your device.

## Preview and edit a snippet

Press **Space** while browsing or click **Preview** to read the full snippet. While you type a search, **Space** adds a space between words. Press **↑** or **↓** to select a result, then press **Space** to preview it.

Scroll through long snippets with the arrow keys. The preview shows template fields and key actions without running them.

- Choose **Manage lists**. Check a list to add the snippet or uncheck it to remove it from that list. Each change saves immediately. The snippet stays in its library. Choose **+ New list** to start a list with the snippet already selected.
- Choose **Edit** to open this snippet in the TypeRelay terminal editor (TUI). Read-only libraries disable **Edit**.
- Choose **Copy** to copy the snippet or press **Enter** to insert it. If the template needs answers, TypeRelay opens the fill form.
- Press **Space** or **Escape** to return to the same tab, search and scroll position.

If you switch previews during sync, the new preview stays open even if the snippet moves to another page. If sync changes or removes that snippet, the preview closes so you can check the updated results.

## Pin snippets and switch tabs

Click the pin next to a snippet to add it to **Pinned**. Click the filled pin to remove it. Clicking the pin leaves the launcher open and keeps the snippet in its original library.

Drag a search result onto a custom tab to add the snippet to that list. Hold it near an edge of the tab row to reach more lists. Release it on the highlighted tab or press **Escape** to cancel. The snippet stays in its original library and any other lists.

The number on **Pinned** and each custom tab shows how many snippets the list contains. Searching leaves the count unchanged. If the tabs don’t fit, click the arrows at either end or use the mouse wheel over the tabs to scroll sideways. Your selected list stays open.

Drag a custom tab to move it. Hold it near either end of the row to scroll to more tabs. You can also focus a custom tab and press `Alt+Left` or `Alt+Right`. TypeRelay remembers the order on this device. **All snippets** and **Pinned** stay first.

Press `Ctrl+]` for the next tab or `Ctrl+[` for the previous tab. The shortcuts cycle through **All snippets**, **Pinned** and your custom lists. The search text stays in place as you switch tabs. Clear the search to see everything in the current tab.

## Create and edit a list

1. Click **+** next to the tabs.
2. Enter a name for the list.
3. Check the snippets to include. You can search again without losing your selections.
4. Click **Create list**.

Open a custom tab and click the pencil to rename the list or change its snippets. Click **Save changes** to finish. **Delete list** removes only the list. **Escape** cancels an edit.

While TypeRelay saves the list, the name and checkboxes are locked. If the save fails, you can edit your selections and try again.

Pins and lists stay on this device. A snippet can belong to several lists, even if its library is read-only. Other people who use the library keep their own lists.

## Launcher settings

Right-click the T icon for **Sync now**, **Settings**, **Check for updates** and **Quit**. Settings controls the shortcut, launch at login and account connection. About shows the installed version, TypeRelay help and documentation links, and related products. **Authenticate** signs in through the browser and links this desktop to the selected account.

Closing the panel hides it. On Omarchy, quitting the panel leaves the separate expansion service running. Search works offline. Read-only snippets and entries without abbreviations remain searchable.

Background sync refreshes the pages you’ve loaded and keeps your scroll position. TypeRelay can load more pages to find a snippet you previewed or a template you just copied. If the highlight disappears, select a snippet before copying or inserting again. TypeRelay keeps the search index when searchable content and personal abbreviations are unchanged.

The default shortcut can be changed to Ctrl, Shift, Alt or Super plus another key. If registration fails because the operating system or another application already owns it, choose a different shortcut. **Start at login** manages the platform’s user startup entry.

The resident app also performs prefix + abbreviation + Space or Enter expansion on macOS and Windows. Enter expands and then sends one Enter after successful insertion; Space only expands. Templates already ending in an explicit Enter action receive no extra Enter. Omarchy uses the separate expansion service. See [Operating system notes](./platforms) for permissions, remote-session and clipboard behavior.

## Filling templates

A Template result with text fields opens a fill form. Repeated names share one answer. Enter confirms a single-line form; Ctrl+Enter confirms from multiline fields. Escape cancels. Dates use the confirmation time. Explicit Enter actions run in source order after text insertion; Copy filled text omits them.

A lost original target leaves the filled draft available for Copy and never redirects insertion into another application. Runtime answers are not synchronized or saved. Rich text and templates require client/server sync protocol 6.

Choose **Copy filled text** to return to your search. TypeRelay keeps the same snippet selected even if sync moves it to another page while the form opens or while you fill it in. If you switch tabs or change your search while the form opens, TypeRelay keeps your new selection.

If the snippet changes or disappears during the refresh, TypeRelay cancels any pending insert or copy. If you opened the form by typing an abbreviation, TypeRelay returns to **All snippets**.

For macOS/Windows pilot checks, test a date-only template, repeated and multiline fields, literal answers containing braces, text/Enter/text order, cancellation, a closed original target and clipboard ownership. Builds alone do not mark these platforms runtime-verified.

Manual **Sync now** from the tray or panel sends a desktop notification when syncing starts and when it finishes. Failed syncs and changes needing attention are reported separately. Automatic background sync does not send these notifications. The panel also retains the latest manual-sync message; desktop notifications follow your operating system’s notification settings.
