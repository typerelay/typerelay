---
title: "TypeRelay API workflows"
description: "Build reliable TypeRelay API workflows with cursor pagination, revision checks, idempotent operation IDs, imports, Trash, and conflict handling."
---

# Workflows

List libraries, then list snippets by library ID. Lists return `items` and `next_cursor`; send that cursor with the next request and a limit from 1 to 100. Snippets include position for display ordering. Search matches the shared abbreviation, your personal abbreviation, the title and the content, including Markdown in rich text snippets.

Save `operation_id` before sending a request that makes a change. Retry with the same ID, method, path and body. Changing any part of the request while reusing the ID returns 409. New operation receipts expire after 30 days. After expiry, the same ID can start a new operation. Check the current state before retrying an old request. Read current revisions before writing. Snippet changes require the library base revision and, for edits, the snippet revision. Concurrent edits can return conflict IDs without replacing either version. When an upload returns conflicts, `conflict_snippets` lists the snippet IDs that need review. Other edits in the same upload can succeed. Moves require edit access to both libraries and preserve snippet identity.

When someone chooses a library for a new snippet, edit or move, save the library’s `audience` value. Send it as `destination_audience` with the write. This optional check returns 409 if the library became shared or its grants changed. Show the new sharing settings and ask the user to review them before sending a new request.

If an admin disables sharing on another user’s library, the [update response](/api/operations/update_library) contains `access_removed` with the library’s `id` and `revision`. Remove that library from the admin’s view unless you already have a newer revision. The creator still has access.

When you [create a library](/api/operations/create_library), supply `snippets` or `yaml`. Sending both returns 400. Omit both to start with an empty library.

When you [change a team member’s role](/api/operations/update_member), set `role` to `member` or `admin`. **Omitting `role` removes the member from the team** and revokes their account access.

Imports use preview followed by commit with selected entry keys and optional corrected triggers. Ordinary removal uses Trash. Purge requires its own scope. For a library Trash target, set both `id` and `library` to the selected library ID. All accepted changes enter the existing desktop change log.

## Example: show an approved reply

Begin with [list libraries](/api/operations/list_libraries) and let the user choose a library they can access. Request its snippets and display their titles and abbreviations. When a user selects a reply, [get the snippet](/api/operations/get_snippet) by its library and snippet IDs. Preserve its content type so a code example is not treated as an executable command or a rich reply reduced to an unrelated preview field.

Follow each returned cursor until `next_cursor` is null. A short first page is not a substitute for checking the cursor, and a single page is not a complete inventory when another cursor is present. Keep display ordering separate from record identity.

## Example: edit content safely

Read the selected library and snippet immediately before preparing an edit. Save the intended request and its operation ID together. Submit the revisions required by the endpoint, then use the server response as the result of the change. If the connection drops, repeat the identical request rather than constructing a second edit from memory.

If the response includes conflict IDs, the affected edits still need review. Use [list conflicts](/api/operations/list_conflicts) to compare `local` (the draft), `base` (the original) and `server` (the current snippet). Any of these values can be `null`. A trashed snippet has `server.state` set to `trashed`. When you [resolve a conflict](/api/operations/resolve_conflict), send the reviewed row’s `library` as `base_library` and its `base_revision` unchanged. If the snippet moves or the library changes, review the latest version before deciding again.

## Example: transfer a library

Choose [YAML export](/api/operations/export_library) for supported text content without binary images. Choose a [library bundle](/api/operations/export_library_bundle) when images must travel with rich snippets. Importing creates private libraries; it is not an update to the source library or a replacement for synchronization. Review the [import and export guide](../guide/imports) before selecting a format, and handle failures using [errors and limits](./errors).
