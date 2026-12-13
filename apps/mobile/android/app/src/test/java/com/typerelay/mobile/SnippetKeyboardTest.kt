package com.typerelay.mobile

import android.view.inputmethod.EditorInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SnippetKeyboardTest {
	@Test fun noEnterActionUsesNewlineEvenWhenTheEditorDeclaresSend() {
		assertNull(SnippetKeyboard.returnAction(EditorInfo.IME_ACTION_SEND or EditorInfo.IME_FLAG_NO_ENTER_ACTION))
		assertEquals(EditorInfo.IME_ACTION_SEND, SnippetKeyboard.returnAction(EditorInfo.IME_ACTION_SEND))
		assertEquals(EditorInfo.IME_ACTION_DONE, SnippetKeyboard.returnAction(EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI))
		assertNull(SnippetKeyboard.returnAction(EditorInfo.IME_ACTION_NONE))
		assertNull(SnippetKeyboard.returnAction(EditorInfo.IME_ACTION_UNSPECIFIED))
	}
}
