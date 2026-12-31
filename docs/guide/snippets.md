---
title: "Text, rich-text and code snippets"
description: "Create TypeRelay text, rich-text and code snippets, correct abbreviations with the keyboard or mouse, and manage your snippet libraries."
---

# Text, rich-text and code snippets

Every snippet has an expansion and may have a title and abbreviation. Titles make browsing easier. Abbreviations activate continuous expansion; entries without one remain searchable and copyable.

## Abbreviations

Store the bare abbreviation without the local prefix. It may contain lowercase letters, numbers and hyphens and is limited to 63 characters. Type the machine’s prefix, the abbreviation and Space or Enter to expand. With the default prefix, `email` expands from `;email `.

The prefix is a local setting, so the same synchronized abbreviation can use a different prefix on another machine. Active abbreviations must be unique across the libraries available on that device. A collision can prevent a restore or staged download from activating until the conflict is corrected.

The web editor shows the default semicolon beside the abbreviation because the server does not know each machine’s local prefix. It is illustrative, not stored. Leading semicolons or legacy commas pasted into the field are removed. A local prefix may be one unshifted US punctuation character from: comma, semicolon, period, slash, apostrophe, left/right bracket, backslash, backtick or equals.

### Correct a shortcut as you type

Use the arrow keys to move inside the shortcut. Insert the missing letter or use Backspace or Delete to fix a typo. Move to the end of the shortcut and press Space. You can leave the prefix in place.

For example, if you type `;helo` for `;hello`, press Left once, type `l`, press Right once and press Space. After a correction, TypeRelay ignores extra quick taps of Right at the end. To move past the shortcut, pause briefly and press Right again. Holding Right past the end cancels the match.

On macOS and Omarchy, you can also click inside the shortcut, correct it and click at its end. TypeRelay checks that the same field still contains the shortcut and that no text is selected. If your editor cannot provide those details, use the arrow keys from the start. This is especially useful in terminals.

<div v-pre>

On desktop, Enter/Return and keypad Enter expand a matching abbreviation, then send one Enter after successful insertion. In an SSH terminal this executes the expanded command. Space expands without an added Enter. A template ending with explicit `{{key:enter}}` uses that action without an extra Enter; an earlier Enter action does not suppress the final confirmation. Failure, cancellation, changed focus, and held-key repeats never append another Enter. Unmatched Enter behaves normally. Snippets containing `{{key:tab}}` consume the trigger Enter and run the explicit keypresses in snippet order.

Chrome Enter expansion continues to consume the key without submitting or adding a newline; Chrome rejects explicit `{{key:enter}}` and `{{key:tab}}` actions. Mobile keyboards retain immediate expansion.

</div>

## Text

Text snippets insert their content literally. Multiline content, Unicode, tabs, trailing whitespace and blank lines are preserved. TypeRelay never executes commands found in a Text snippet.

## Code

Code snippets also insert literally and retain a language name for web-editor highlighting. The language does not execute or format the content. The web editor can insert literal tabs or configured spaces while editing; saved existing whitespace is not reformatted. Unknown language names remain stored and display without specialized highlighting.

In the TUI, choose Code language and Code indentation from Commands. Tab inserts the selected indentation, and Enter continues the current line’s exact leading tabs or spaces. Existing whitespace stays unchanged. The TUI does not provide syntax highlighting.

## Rich text

Rich text stores portable Markdown and preserved raw-HTML blocks. The web editor supports headings, bold, italic, underline, strike, alignment, links, ordered/bullet/task lists, blockquotes, code, rules, tables and inline/block images. Raw HTML stays editable but is sanitized for preview, copy and insertion; scripts, event handlers, unsafe URLs, forms, frames, embedded objects and external CSS never execute.

Switch back from Markdown to the visual editor to format text or insert an image. If you move the cursor while an image uploads, the image stays at the original insertion point.

Uploaded and remote images are normalized, privately cached and synchronized as deduplicated binary assets. This includes reference-style Markdown images, image URLs inside angle brackets, and HTML image tags. Image preparation skips code examples and keeps ordinary links unchanged. Images are not stored as base64 in snippet records. Each paste offers HTML, RTF and plain text, so the destination application chooses the richest format it supports. The plain fallback keeps readable structure and image alt text.

Rich text supports the complete template-variable system. User answers remain literal and are escaped according to their text, link or HTML context. Keypress actions must appear on their own line between rich-text blocks.

## Variables

Text and Rich text support prompted fields, dates and explicit Enter and Tab actions through the collapsed **Variables** section. Code keeps double-brace text literal. See [Template variables](./templates).

## Copy, move and Trash

Use **Copy** on any literal snippet. Select one or more editable snippets to move them to another editable library or place them in Trash. Moving keeps identity and order while applying the destination library’s sharing rules. Trash removes the snippet from search and expansion immediately but permits restore for 30 days.

The maximum Markdown/rendered expansion is 65,536 bytes. A rich snippet may reference up to 8 MiB of normalized images. A library may contain at most 1 MiB of serialized content, and the local store supports at most 256 libraries and 8 MiB combined textual content; image bytes are stored separately.
