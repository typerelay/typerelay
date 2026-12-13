package com.typerelay.mobile

import java.text.BreakIterator

internal object KeyboardSelection {
	fun sameCursor(anchor: Int, start: Int, end: Int) = start == end && (anchor < 0 || start < 0 || anchor == start)

	fun range(text: CharSequence, anchor: Int, cursor: Int, erase: Boolean = false): Pair<Int, Int> {
		val start = minOf(anchor, cursor).coerceIn(0, text.length)
		val end = maxOf(anchor, cursor).coerceIn(0, text.length)
		return if (erase && start == end && start > 0) previousGrapheme(text, start) to end else start to end
	}

	// Code points split emoji such as 👍🏽, 🇺🇸 and 👩‍💻; delete one user-perceived character.
	fun previousGrapheme(text: CharSequence, end: Int) = BreakIterator.getCharacterInstance().run { setText(text.toString()); preceding(end).coerceAtLeast(0) }
}
