---
title: "TypeRelay MCP tools"
description: "Reference TypeRelay MCP tools for libraries, snippets, rich-text assets, imports, exports, search, teams, devices, conflicts, and account identity."
---

# Tools

Tools call the public API and preserve its permissions and revisions.

## Choose a tool for the task

Start with library discovery and snippet search when an assistant needs approved wording. `list_libraries` identifies the collections available to the connected user, while `search_snippets` finds matching content. Retrieve the selected snippet before using its saved value, especially when the result could be confused with another similarly titled entry.

For edits, use the current library and snippet revisions required by the operation. Save an operation ID with the exact intended mutation before sending it. A timeout does not prove that the edit failed; an identical retry must reuse the original ID. Read [API workflows](../api/workflows) for the sequence and conflict handling.

Use `list_conflicts` to review the current `server` snippet alongside `local` and `base`. Any of these values can be `null`. Pass the reviewed row’s `library` as `base_library` and its `base_revision` to `resolve_conflict`. If the library changes, list the conflicts again and ask the user to review the latest version.

When `preview_import` returns `trigger_error`, correct the abbreviation or clear it before sending that entry to `commit_import`.

## Understand scope and permission checks

Each entry below identifies its required scope. Read access does not grant edit access, and content editing does not grant permanent-purge permission. The connected user's library permissions remain in force even when the credential has a broad set of scopes. Consult [MCP setup](./setup) to choose OAuth or a personal token and review [agent configuration](./agents) before enabling changes.

The list is generated from the API operation catalog and contains the operations exposed as MCP content tools. The REST API includes additional endpoints, so an API reference page does not by itself mean a matching MCP tool is available.

## Available content tools

<!--@include: ./tools-list.md-->

## OpenAI app tools

The `/mcp/app` endpoint preserves the content tools above except for these fixed-action replacements. It validates the advertised input schema and rejects caller-supplied `action` selectors. Permissions, revisions and operation IDs match the underlying API operation.

| Existing `/mcp` tool | `/mcp/app` tool | Behavior |
| --- | --- | --- |
| `batch_snippets` | `move_snippets` | Move selected snippets to a destination library. Pass its reviewed `audience` as `destination_audience` to detect sharing changes. |
| `batch_snippets` | `trash_snippets` | Trash selected snippets; accepts no destination library. |
| `change_trash` | `trash_item` | Trash one selected library or snippet. |
| `change_trash` | `restore_item` | Restore one selected unexpired Trash item. |
| `empty_trash` | `permanently_delete_trash_items` | Permanently delete only the explicitly supplied Trash targets and revisions. |

The three replaced tool names cannot be called on `/mcp/app`. Restoration is annotated as a non-destructive write; moves, edits, Trash and permanent deletion are destructive writes. All tools operate on the connected account’s bounded private data.

## Use recovery tools carefully

Trash and restore are distinct from permanent deletion. Review the selected records and their current revisions before acting, and use the dedicated purge scope only for deliberate permanent removal. The [Trash guide](../guide/trash) explains recovery behavior. For examples of organizing the content an assistant can retrieve, read [shared snippet libraries for teams](https://typerelay.com/blog/shared-snippet-library-for-teams-one-source-always-current/).
