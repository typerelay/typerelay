package com.typerelay.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class KeyboardSelectionTest {
	@Test fun typingAndErasingUseTheWholeSelectionInEitherDirection() {
		for ((anchor, cursor) in listOf(1 to 4, 4 to 1)) {
			assertEquals(1 to 4, KeyboardSelection.range("abcde", anchor, cursor, erase = true))
			assertEquals(1 to 4, KeyboardSelection.range("abcde", anchor, cursor))
		}
		assertEquals(0 to 5, KeyboardSelection.range("abcde", 0, 5, erase = true))
	}

	@Test fun aCollapsedCursorErasesOnlyThePreviousGrapheme() {
		assertEquals(1 to 3, KeyboardSelection.range("a😀b", 3, 3, erase = true))
		assertEquals(3 to 3, KeyboardSelection.range("a😀b", 3, 3))
		assertEquals(0 to 0, KeyboardSelection.range("abcde", 0, 0, erase = true))
	}
}
