---
title: "Import and export TypeRelay snippets"
description: "Import and export TypeRelay libraries with YAML, bundles, SnippetsLab, Raycast, Keyboard Maestro, TextExpander, Text Blaze, and TypeIt4Me while preserving supported content."
---

# Import and export

Choose **Import** below the web library list. For a TypeRelay bundle, select the ZIP file and choose **Import bundle**. For other formats, choose **Preview import**, then select the entries to keep. If an abbreviation is invalid, TypeRelay opens the page that needs your attention. Correct or clear the abbreviation and try again. Changing the file clears the previous preview.

SnippetsLab entries with missing folders go into one library named **SnippetsLab**.

Imports always create private libraries and never replace a matching name. A numeric suffix is added when needed. Up to 1,000 entries, 256 libraries/folders, 20 folder levels and 8 MiB of serialized source may be imported in one operation.

## Formats

| Format | Status | Notes |
| --- | --- | --- |
| TypeRelay bundle | Supported | ZIP manifest plus deduplicated images; preserves rich Markdown, raw HTML, variables, asset hashes and library-specific remote image sources |
| TypeRelay YAML | Supported | Preserves Text, Rich text without images, Code, Template variables, titles, abbreviations and code language |
| SnippetsLab JSON library export | Supported | Folders become libraries; fragments become separate snippets; tags, smart groups, shortcuts, pinning and notes are omitted with warnings |
| Raycast JSON | Supported | Names, text and optional keywords; placeholders remain literal Code marked Needs review, without an abbreviation |
| Keyboard Maestro .kmmacros | Supported | Single typing/pasting actions; groups become libraries; supported rich formatting and images are preserved; complex automation is skipped with reasons |
| TextExpander CSV | Beta | Requires `abbreviation` and `snippet` headers; optional `label`; native `.textexpander` files are unsupported |
| Text Blaze JSON | Beta | Recognized folder exports; supported HTML becomes Rich text and remote images are cached when committed |
| TypeIt4Me XML | Beta | Recognized XML/plist sets; embedded RTF formatting and PNG/JPEG pictures become Rich text; binary archives remain unsupported |

Beta vendor formats vary between application versions. Review the preview, especially folder names, line breaks and abbreviations.

Keyboard Maestro imports XML exports, with up to 1,000 macros including skipped macros. A single ordinary typed-string trigger supplies the abbreviation; other triggers remain unassigned. Disabled or app-restricted macros require review before assigning an abbreviation. Styled content that cannot be decoded is disabled in preview; unsupported attachments and formatting are reported. Fonts, colors and advanced layout are not preserved.

## Dynamic content

TypeRelay does not execute imported scripts, formulas, macros or vendor commands. Suspected dynamic entries become literal Code snippets, receive **(Needs review)** in the title and import without an abbreviation. Review the literal text, translate it to a [TypeRelay Template](./templates) if appropriate, then assign an abbreviation manually.

## YAML import and export

The web **New library** form can validate and import TypeRelay YAML. Code and plain text keep their declared type, including snippets that contain literal RTF source. On a desktop, use:

```fish
typerelay import yaml ./snippets.yml --name "Imported"
typerelay export "Imported" ./imported-export.yml
typerelay export "Imported" ./imported.typerelay.zip
typerelay import bundle ./imported.typerelay.zip --name "Imported bundle"
```

Export refuses to overwrite an existing destination. Use YAML for snippets without binary assets. If a library contains an image, use a `.typerelay.zip` destination. The desktop exporter checks this before writing the file. An export includes a remote image URL only when TypeRelay can associate it with both you and the exported library. Images with older, unscoped URLs still export as files.

Editing an export does not synchronize changes or alter the SQLite database. Import it as a new library if you want those changes in TypeRelay.

## Conflicting abbreviations

Imports preserve existing abbreviations. Incoming conflicts receive the first available numeric suffix, such as `hello-2`. Snippets without an abbreviation, including entries that need review, remain unassigned. The completion summary lists imported snippets, skipped macros and renamed abbreviations. Failed imports keep the preview open with a persistent error; successful retries of the same request do not import twice.
