package com.typerelay.mobile

import android.content.ClipDescription
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.inputmethodservice.InputMethodService
import android.os.Build
import android.text.Html
import android.text.InputType
import android.text.TextUtils
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputContentInfo
import android.view.inputmethod.InputConnection
import android.widget.*
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

class SnippetKeyboard: InputMethodService() {
	companion object {
		internal fun returnAction(imeOptions: Int): Int? {
			if (imeOptions and EditorInfo.IME_FLAG_NO_ENTER_ACTION != 0) return null
			val action = imeOptions and EditorInfo.IME_MASK_ACTION
			return action.takeUnless { it == EditorInfo.IME_ACTION_NONE || it == EditorInfo.IME_ACTION_UNSPECIFIED }
		}
	}
	private enum class KeyboardMode { TYPING, SEARCH, PREVIEW, FIELD_EDITING }
	private data class SnippetMatch(val id: String, val library: String, val title: String, val trigger: String, val preview: String)
	private data class KeyboardPalette(val surface: Int, val key: Int, val special: Int, val text: Int, val muted: Int, val specialText: Int)
	private lateinit var palette: KeyboardPalette
	private lateinit var root: FrameLayout
	private lateinit var typingLayer: LinearLayout
	private lateinit var overlayLayer: LinearLayout
	private lateinit var overlayBody: LinearLayout
	private lateinit var overlayFooter: LinearLayout
	private lateinit var candidateStrip: LinearLayout
	private lateinit var candidateScroll: HorizontalScrollView
	private lateinit var stripRow: LinearLayout
	private lateinit var searchButton: ImageButton
	private lateinit var allDivider: View
	private lateinit var allButton: Button
	private lateinit var searchPanel: LinearLayout
	private lateinit var searchBackButton: Button
	private lateinit var search: EditText
	private lateinit var status: TextView
	private lateinit var keys: LinearLayout
	private lateinit var resultListScroll: ScrollView
	private lateinit var previewScroll: ScrollView
	private var snapshot = JSONObject()
	private var selected: JSONObject? = null
	private var selectedLibrary = ""
	private var selectionKey = ""
	private var renderedGeneration = ""
	private var values = JSONObject()
	private var activeField: EditText? = null
	private var matches = emptyList<SnippetMatch>()
	private var fragment = ""
	private var anchorContext: String? = null
	private var anchorAfter: String? = null
	private var anchorFragment = ""
	private var anchorCursor = -1
	private var anchorValid = false
	private var lastSelectionStart = -1
	private var lastSelectionEnd = -1
	private var returnKey: Button? = null
	private val returnTitle: String get() = if (mode == KeyboardMode.FIELD_EDITING && editingField?.third == false) "Done" else "Return"
	private var mode = KeyboardMode.TYPING
		set(value) { field = value; returnKey?.text = returnTitle }
	private var browseAll = false
	private var previewReturnMode = KeyboardMode.TYPING
	private var shifted = false
	private var numbers = false
	private var blocked = false
	private var editingField: Triple<String, String, Boolean>? = null
	override fun onCreateInputView(): View {
		palette = keyboardPalette()
		root = FrameLayout(this).apply { setBackgroundColor(palette.surface); clipChildren = true }
		typingLayer = column(); root.addView(typingLayer, FrameLayout.LayoutParams(-1, -2))
		stripRow = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
		searchButton = ImageButton(this).apply { setImageResource(R.drawable.ic_keyboard_search); contentDescription = "Search snippets"; setPadding(dp(6), dp(6), dp(6), dp(6)); setOnClickListener { showSearch(false) } }; styleSearchButton()
		stripRow.addView(searchButton, LinearLayout.LayoutParams(dp(44), dp(44)))
		candidateScroll = HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; candidateStrip = LinearLayout(this@SnippetKeyboard).apply { gravity = Gravity.CENTER_VERTICAL }; addView(candidateStrip, ViewGroup.LayoutParams(-2, dp(48))) }
		stripRow.addView(candidateScroll, LinearLayout.LayoutParams(0, dp(48), 1f))
		allDivider = View(this).apply { setBackgroundColor(palette.muted) }; stripRow.addView(allDivider, LinearLayout.LayoutParams(dp(1), dp(24)).apply { marginStart = dp(8); marginEnd = dp(8) })
		allButton = button("All") { showSearch(true) }; styleAllButton(); stripRow.addView(allButton, LinearLayout.LayoutParams(dp(64), dp(44)))
		typingLayer.addView(stripRow)
		searchPanel = column().apply { visibility = View.GONE }
		searchBackButton = button("Back") { showTyping() }; searchPanel.addView(searchBackButton, LinearLayout.LayoutParams(dp(90), dp(44)))
		search = input("Snippet search")
		search.addTextChangedListener(object: android.text.TextWatcher {
			override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
			override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) { if (mode == KeyboardMode.SEARCH) updateSearch() }
			override fun afterTextChanged(s: android.text.Editable?) {}
		})
		searchPanel.addView(search, LinearLayout.LayoutParams(-1, dp(42)))
		resultListScroll = ScrollView(this)
		searchPanel.addView(resultListScroll, LinearLayout.LayoutParams(-1, dp(156)))
		typingLayer.addView(searchPanel)
		status = TextView(this).apply { visibility = View.GONE; setTextColor(palette.muted); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f); maxLines = 2; setPadding(dp(4), 0, dp(4), 0) }; typingLayer.addView(status)
		keys = column().apply { setPadding(dp(2), dp(2), dp(2), dp(2)) }; typingLayer.addView(keys); drawKeys()
		overlayLayer = column().apply { visibility = View.GONE }
		root.addView(overlayLayer, FrameLayout.LayoutParams(-1, dp(300)))
		applySafeArea()
		styleNavigation()
		return root
	}
	override fun onStartInputView(info: EditorInfo?, restarting: Boolean) {
		super.onStartInputView(info, restarting)
		val variation = (info?.inputType ?: 0) and InputType.TYPE_MASK_VARIATION
		val type = (info?.inputType ?: 0) and InputType.TYPE_MASK_CLASS
		blocked = (type == InputType.TYPE_CLASS_TEXT && variation in listOf(InputType.TYPE_TEXT_VARIATION_PASSWORD, InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD, InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD)) || (type == InputType.TYPE_CLASS_NUMBER && variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD)
		lastSelectionStart = info?.initialSelStart ?: -1; lastSelectionEnd = info?.initialSelEnd ?: -1
		anchorValid = false; search.setText("")
		refresh()
		styleNavigation()
		ViewCompat.requestApplyInsets(root)
	}
	override fun onWindowShown() { super.onWindowShown(); if (::root.isInitialized) styleNavigation() }
	override fun onFinishInputView(finishingInput: Boolean) { super.onFinishInputView(finishingInput); values = JSONObject(); selected = null; snapshot = JSONObject(); activeField = null; matches = emptyList(); fragment = ""; anchorValid = false; mode = KeyboardMode.TYPING }
	override fun onUpdateSelection(oldSelStart: Int, oldSelEnd: Int, newSelStart: Int, newSelEnd: Int, candidatesStart: Int, candidatesEnd: Int) {
		super.onUpdateSelection(oldSelStart, oldSelEnd, newSelStart, newSelEnd, candidatesStart, candidatesEnd)
		if (mode != KeyboardMode.TYPING && (hostContext() != anchorContext || hostAfter() != anchorAfter || !KeyboardSelection.sameCursor(anchorCursor, newSelStart, newSelEnd))) anchorValid = false
		if (anchorValid && anchorCursor < 0 && newSelStart == newSelEnd) anchorCursor = newSelStart
		lastSelectionStart = newSelStart; lastSelectionEnd = newSelEnd
		if (mode == KeyboardMode.TYPING && ::root.isInitialized) updateMatches()
	}
	override fun onConfigurationChanged(newConfig: Configuration) { super.onConfigurationChanged(newConfig); palette = keyboardPalette(); if (::root.isInitialized) { root.setBackgroundColor(palette.surface); styleInput(search); styleAllButton(); styleSearchButton(); allDivider.setBackgroundColor(palette.muted); searchBackButton.background = rounded(palette.key); searchBackButton.setTextColor(palette.text); styleNavigation(); status.setTextColor(palette.muted); drawKeys(); renderMode(); ViewCompat.requestApplyInsets(root) } }
	private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
	private fun column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(4), dp(2), dp(4), dp(2)) }
	private fun rounded(color: Int) = GradientDrawable().apply { cornerRadius = dp(6).toFloat(); setColor(color) }
	private fun button(label: String, action: () -> Unit) = Button(this).apply { text = label; isAllCaps = false; minWidth = 0; minimumWidth = 0; minHeight = 0; minimumHeight = 0; background = rounded(palette.key); elevation = 0f; setTextColor(palette.text); setPadding(dp(6), 0, dp(6), 0); setOnClickListener { action() } }
	private fun styleAllButton() { allButton.background = rounded(palette.surface); allButton.elevation = 0f; allButton.setTextColor(palette.muted) }
	private fun styleSearchButton() { searchButton.background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(palette.special) }; searchButton.imageTintList = ColorStateList.valueOf(palette.specialText) }
	private fun styleInput(field: EditText) { field.background = rounded(palette.key); field.setTextColor(palette.text); field.setHintTextColor(palette.muted) }
	private fun input(label: String) = EditText(this).apply { contentDescription = label; showSoftInputOnFocus = false; isSingleLine = true; setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f); styleInput(this); setOnFocusChangeListener { _, focused -> if (focused) activeField = this }; setOnClickListener { activeField = this } }
	private fun keyboardPalette(): KeyboardPalette {
		val dark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return if (dark) KeyboardPalette(getColor(android.R.color.system_neutral1_900), getColor(android.R.color.system_neutral1_700), getColor(android.R.color.system_accent2_700), getColor(android.R.color.system_neutral1_50), getColor(android.R.color.system_neutral2_200), getColor(android.R.color.system_accent2_50)) else KeyboardPalette(getColor(android.R.color.system_neutral1_50), Color.WHITE, getColor(android.R.color.system_accent2_100), getColor(android.R.color.system_neutral1_900), getColor(android.R.color.system_neutral2_700), getColor(android.R.color.system_accent2_900))
		return if (dark) KeyboardPalette(Color.rgb(40, 42, 46), Color.rgb(92, 94, 98), Color.rgb(66, 68, 72), Color.WHITE, Color.rgb(210, 214, 220), Color.WHITE) else KeyboardPalette(Color.rgb(239, 241, 235), Color.WHITE, Color.rgb(220, 231, 199), Color.rgb(38, 40, 42), Color.rgb(92, 94, 98), Color.rgb(38, 40, 42))
	}
	private fun styleNavigation() { window.window?.let { bar -> val light = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) != Configuration.UI_MODE_NIGHT_YES; WindowCompat.getInsetsController(bar, root).isAppearanceLightNavigationBars = light && Build.VERSION.SDK_INT >= 26; if (Build.VERSION.SDK_INT < 35) bar.navigationBarColor = if (light && Build.VERSION.SDK_INT < 26) Color.rgb(40, 42, 46) else palette.surface } }
	private fun key(label: String, special: Boolean = false, action: () -> Unit) = button(label, action).apply { val tinted = special && label != "Space"; background = rounded(if (tinted) palette.special else palette.key); gravity = Gravity.CENTER; setTextColor(if (tinted) palette.specialText else palette.text); setTextSize(TypedValue.COMPLEX_UNIT_SP, if (label == "⇧") 26f else if (special || label == "Space") 17f else 24f); typeface = Typeface.create(Typeface.DEFAULT, Typeface.NORMAL); setPadding(0, 0, 0, 0) }
	private fun keyParams(weight: Float = 1f, margin: Int = 3) = LinearLayout.LayoutParams(0, dp(52), weight).apply { setMargins(dp(margin), dp(3), dp(margin), dp(3)) }
	private fun applySafeArea() {
		ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
			val bars = insets.getInsets(WindowInsetsCompat.Type.navigationBars() or WindowInsetsCompat.Type.mandatorySystemGestures())
			view.setPadding(0, 0, 0, bars.bottom + dp(22))
			insets
		}
		ViewCompat.requestApplyInsets(root)
	}
	private fun erase() {
		if (mode == KeyboardMode.SEARCH || mode == KeyboardMode.FIELD_EDITING) { val field = activeField ?: search; val (start, end) = KeyboardSelection.range(field.text, field.selectionStart, field.selectionEnd, erase = true); field.text.delete(start, end); return }
		val connection = currentInputConnection ?: return
		if (!connection.getSelectedText(0).isNullOrEmpty()) connection.commitText("", 1) else { val before = connection.getTextBeforeCursor(32, 0); if (before.isNullOrEmpty()) connection.deleteSurroundingTextInCodePoints(1, 0) else connection.deleteSurroundingText(before.length - KeyboardSelection.previousGrapheme(before, before.length), 0) }
		updateMatches()
	}
	private fun drawKeys() {
		keys.removeAllViews()
		val rows = if (numbers) listOf("1234567890", "@#%&*()-+=", ".,!?/:;_'\"") else listOf("qwertyuiop", "asdfghjkl", "zxcvbnm")
		for ((index, text) in rows.withIndex()) {
			val row = LinearLayout(this).apply { gravity = Gravity.CENTER }
			if (!numbers && index == 1) row.addView(View(this), LinearLayout.LayoutParams(0, 1, 0.5f))
			if (!numbers && index == 2) row.addView(key("⇧", true) { shifted = !shifted; drawKeys() }, keyParams(1.35f))
			for (character in text) { val label = if (shifted) character.uppercase() else character.toString(); row.addView(key(label) { type(label) }, keyParams(margin = if (index == 0) 4 else 3)) }
			if (!numbers && index == 2) row.addView(key("⌫", true) { erase() }, keyParams(1.35f))
			if (!numbers && index == 1) row.addView(View(this), LinearLayout.LayoutParams(0, 1, 0.5f))
			keys.addView(row)
		}
		val controls = LinearLayout(this)
		val controlKeys = if (numbers) listOf<Pair<Pair<String, Float>, () -> Unit>>(Pair("ABC", 1.4f) to { numbers = false; drawKeys() }, Pair("Space", 4f) to { type(" ") }, Pair("Delete", 1.4f) to { erase() }) else listOf(Pair("?123", 1.4f) to { numbers = true; shifted = false; drawKeys() }, Pair(",", 1f) to { type(",") }, Pair("Space", 4f) to { type(" ") }, Pair(".", 1f) to { type(".") })
		for ((definition, action) in controlKeys) controls.addView(key(definition.first, true, action), keyParams(definition.second))
		returnKey = key(returnTitle, true) { type("\n") }
		controls.addView(returnKey, keyParams(1.4f))
		keys.addView(controls)
	}
	private fun type(text: String) {
		if (mode == KeyboardMode.FIELD_EDITING && text == "\n" && editingField?.third == false) return showPreview()
		if (mode == KeyboardMode.SEARCH || mode == KeyboardMode.FIELD_EDITING) { if (mode == KeyboardMode.SEARCH && text == "\n") return; val field = activeField ?: search; val (start, end) = KeyboardSelection.range(field.text, field.selectionStart, field.selectionEnd); field.text.replace(start, end, text); return }
		val connection = currentInputConnection ?: return
		val action = if (text == "\n") currentInputEditorInfo?.imeOptions?.let(::returnAction) else null
		if (action != null) connection.performEditorAction(action) else connection.commitText(text, 1)
		updateMatches(text.length == 1 && (text[0].isLetterOrDigit() || text == "-"))
	}
	private fun refresh() {
		try { loadSnapshot(); selected = null; values = JSONObject(); showTyping() }
		catch (error: Exception) { snapshot = JSONObject(); matches = emptyList(); candidateStrip.removeAllViews(); allButton.visibility = View.GONE; showTyping(false); status.text = "Open TypeRelay and sync. ${error.message}"; status.visibility = View.VISIBLE }
	}
	private fun loadSnapshot() { snapshot = NativeCore.execute(this, JSONObject().put("action", "keyboard"), true).getJSONObject("data") }
	private fun clearStaleSelection(error: Exception): Boolean {
		if ((error as? NativeCore.CoreException)?.status != 409) return false
		values = JSONObject(); refresh(); status.text = error.message; status.visibility = View.VISIBLE
		return true
	}
	private fun parseMatch(value: JSONObject) = SnippetMatch(value.getString("id"), value.getString("library"), value.optString("title"), value.optString("trigger"), value.optString("preview"))
	private fun resultRow(match: SnippetMatch): View {
		val label = match.trigger.ifEmpty { match.title }
		val row = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL; background = rounded(palette.key); setPadding(dp(12), 0, dp(12), 0); contentDescription = "$label, ${match.preview}"; setOnClickListener { select(match, KeyboardMode.SEARCH) } }
		row.addView(TextView(this).apply { text = label; setTextColor(palette.text); setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f); typeface = Typeface.DEFAULT_BOLD; maxWidth = dp(120); maxLines = 1; ellipsize = TextUtils.TruncateAt.END; gravity = Gravity.CENTER_VERTICAL }, LinearLayout.LayoutParams(-2, -1))
		row.addView(TextView(this).apply { text = "—"; setTextColor(palette.muted); setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f); gravity = Gravity.CENTER_VERTICAL }, LinearLayout.LayoutParams(-2, -1).apply { marginStart = dp(8); marginEnd = dp(8) })
		row.addView(TextView(this).apply { text = match.preview; setTextColor(palette.text); setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f); maxLines = 1; ellipsize = TextUtils.TruncateAt.END; gravity = Gravity.CENTER_VERTICAL }, LinearLayout.LayoutParams(0, -1, 1f))
		return row
	}
	private fun matchRequest(kind: String, input: String): JSONObject {
		val request = JSONObject().put("action", "keyboard_matches").put("mode", kind).put(if (kind == "typing") "context" else "query", input)
		fun match() = NativeCore.execute(this, request.put("generation", snapshot.optString("generation")), true).getJSONObject("data")
		return try { match() } catch (error: NativeCore.CoreException) { if (error.status != 409) throw error; loadSnapshot(); match() }
	}
	private fun hostContext() = currentInputConnection?.getTextBeforeCursor(128, 0)?.toString()
	private fun hostAfter() = currentInputConnection?.getTextAfterCursor(128, 0)?.toString()
	private fun hostSelection(): Pair<Int, Int> {
		if (Build.VERSION.SDK_INT >= 31) {
			val text = currentInputConnection?.getSurroundingText(0, 0, 0)
			if (text != null && text.offset >= 0) return text.offset + text.selectionStart to text.offset + text.selectionEnd
		}
		val request = android.view.inputmethod.ExtractedTextRequest().apply { hintMaxChars = 1; hintMaxLines = 1 }
		val text = currentInputConnection?.getExtractedText(request, 0)
		if (text != null && text.startOffset >= 0 && text.selectionStart >= 0 && text.selectionEnd >= 0) return text.startOffset + text.selectionStart to text.startOffset + text.selectionEnd
		return lastSelectionStart to lastSelectionEnd
	}
	private fun captureAnchor(part: String) {
		val (start, end) = hostSelection()
		anchorCursor = start; anchorContext = hostContext(); anchorAfter = hostAfter(); anchorFragment = part
		anchorValid = start == end && anchorContext != null && currentInputConnection?.getSelectedText(0).isNullOrEmpty() && anchorContext!!.endsWith(part, ignoreCase = true)
	}
	private fun validAnchor(): Boolean {
		val (start, end) = hostSelection()
		return anchorValid && KeyboardSelection.sameCursor(anchorCursor, start, end) && hostContext() == anchorContext && hostAfter() == anchorAfter && currentInputConnection?.getSelectedText(0).isNullOrEmpty()
	}
	private fun recordFor(match: SnippetMatch): JSONObject? { val libraries = snapshot.optJSONArray("libraries") ?: return null; for (index in 0 until libraries.length()) { val library = libraries.getJSONObject(index); if (library.optString("_id") != match.library) continue; val records = library.optJSONArray("records") ?: continue; for (recordIndex in 0 until records.length()) { val record = records.getJSONObject(recordIndex); if (record.optString("id") == match.id) return record } }; return null }
	private fun updateMatches(autoExpand: Boolean = false) {
		if (mode != KeyboardMode.TYPING) return
		candidateStrip.removeAllViews(); status.visibility = View.GONE
		if (blocked) { matches = emptyList(); fragment = ""; stripRow.visibility = View.GONE; return }
		stripRow.visibility = View.VISIBLE; allButton.visibility = View.VISIBLE; allDivider.visibility = View.VISIBLE; allButton.text = "All"; allButton.setOnClickListener { showSearch(true) }
		try {
			val generation = snapshot.optString("generation")
			val result = matchRequest("typing", hostContext() ?: "")
			fragment = result.optString("fragment")
			val found = result.getJSONArray("matches"); matches = (0 until found.length()).map { parseMatch(found.getJSONObject(it)) }
			for (match in matches) candidateStrip.addView(button("${match.trigger}  ${match.title}") { select(match, KeyboardMode.TYPING) }, LinearLayout.LayoutParams(dp(148), dp(44)).apply { marginEnd = dp(4) })
			candidateScroll.visibility = if (matches.isEmpty()) View.INVISIBLE else View.VISIBLE
			if (autoExpand && generation == snapshot.optString("generation") && !result.isNull("exact")) select(parseMatch(result.getJSONObject("exact")), KeyboardMode.TYPING)
		} catch (error: Exception) { candidateScroll.visibility = View.INVISIBLE; status.text = error.message ?: "Snippets unavailable"; status.visibility = View.VISIBLE }
	}
	private fun showTyping(update: Boolean = true) { mode = KeyboardMode.TYPING; selected = null; activeField = null; anchorValid = false; browseAll = false; typingLayer.visibility = View.VISIBLE; overlayLayer.visibility = View.GONE; searchPanel.visibility = View.GONE; search.setText(""); if (update) updateMatches() }
	private fun showSearch(browse: Boolean, newSearch: Boolean = true) {
		if (blocked) return
		if (newSearch) { captureAnchor(""); browseAll = browse }
		mode = KeyboardMode.SEARCH; selected = null; activeField = search; typingLayer.visibility = View.VISIBLE; overlayLayer.visibility = View.GONE; stripRow.visibility = View.GONE; searchPanel.visibility = View.VISIBLE; status.visibility = View.GONE
		if (newSearch) search.setText("")
		updateSearch()
	}
	private fun updateSearch() {
		if (mode != KeyboardMode.SEARCH) return
		try {
			val list = column(); val query = search.text.toString()
			if (query.isEmpty() && !browseAll) list.addView(TextView(this).apply { text = "Type to search snippets"; setTextColor(palette.muted); setPadding(dp(8), dp(12), dp(8), dp(12)) })
			else { val result = matchRequest("search", query); val found = result.getJSONArray("matches"); for (index in 0 until found.length()) { val match = parseMatch(found.getJSONObject(index)); list.addView(resultRow(match), LinearLayout.LayoutParams(-1, dp(44)).apply { bottomMargin = dp(4) }) }; if (result.optBoolean("truncated")) list.addView(TextView(this).apply { text = "Refine search to see more"; setTextColor(palette.muted) }) }
			resultListScroll.removeAllViews(); resultListScroll.addView(list)
			status.visibility = View.GONE
		} catch (error: Exception) { resultListScroll.removeAllViews(); status.text = error.message ?: "Search unavailable"; status.visibility = View.VISIBLE }
	}
	private fun renderMode() { when (mode) { KeyboardMode.TYPING -> showTyping(); KeyboardMode.SEARCH -> showSearch(browseAll, false); KeyboardMode.PREVIEW -> showPreview(); KeyboardMode.FIELD_EDITING -> editingField?.let { showFieldEditing(it.first, it.second, it.third) } ?: showPreview() } }
	private fun prepareOverlay(title: String, back: () -> Unit) {
		overlayLayer.removeAllViews()
		val header = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
		header.addView(button("← Back", back), LinearLayout.LayoutParams(dp(90), dp(46)))
		header.addView(TextView(this).apply { text = title; setTextColor(palette.text); setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f); maxLines = 1; gravity = Gravity.CENTER_VERTICAL }, LinearLayout.LayoutParams(0, dp(46), 1f))
		overlayLayer.addView(header)
		overlayBody = column(); overlayFooter = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
		typingLayer.visibility = View.GONE; overlayLayer.visibility = View.VISIBLE
	}
	private fun select(match: SnippetMatch, returnMode: KeyboardMode) {
		if (returnMode == KeyboardMode.TYPING) captureAnchor(fragment)
		if (!validAnchor()) { if (mode == KeyboardMode.SEARCH) showTyping(); status.text = "Text changed. Select the snippet again."; status.visibility = View.VISIBLE; return }
		selected = recordFor(match) ?: return; selectedLibrary = match.library; selectionKey = ""; values = JSONObject(); previewReturnMode = returnMode
		try { val rendered = render(true); if ((rendered.optJSONArray("fields")?.length() ?: 0) > 0 || rendered.has("html") || (rendered.optJSONArray("assets")?.length() ?: 0) > 0 || keyActions(rendered).isNotEmpty()) showPreview() else insert(false) }
		catch (error: Exception) { if (!clearStaleSelection(error)) { status.text = error.message ?: "This snippet could not be rendered."; status.visibility = View.VISIBLE } }
	}
	private fun render(preview: Boolean, answers: JSONObject = values): JSONObject {
		val request = JSONObject().put("action", "keyboard_render").put("generation", snapshot.getString("generation")).put("selection_key", selectionKey).put("library", selectedLibrary).put("id", selected!!.getString("id")).put("values", answers).put("preview", preview)
		val rendered = NativeCore.execute(this, request, true).getJSONObject("data")
		selectionKey = rendered.getString("selection_key")
		renderedGeneration = rendered.getString("generation")
		return rendered
	}
	private fun keyActions(rendered: JSONObject): String = listOfNotNull("Enter".takeIf { rendered.optInt("enter_actions") > 0 }, "Tab".takeIf { rendered.optInt("tab_actions") > 0 }).joinToString(" and ")
	private fun previewText(rendered: JSONObject): String {
		val source = rendered.optString("text"); val cursor = rendered.optJSONObject("cursor")
		if (cursor != null) return source.substring(0, cursor.getInt("utf16")) + "▏ [Cursor position]" + source.substring(cursor.getInt("utf16"))
		val steps = rendered.optJSONArray("steps") ?: return source
		return (0 until steps.length()).joinToString("") { index -> val step = steps.getJSONObject(index); when (step.optString("kind")) { "enter" -> "⏎ [Enter key]"; "tab" -> "⇥ [Tab key]"; else -> step.optString("text") } }
	}
	private fun showFields(rendered: JSONObject) {
		val definitions = rendered.optJSONObject("variables") ?: rendered.optJSONObject("template")?.optJSONObject("variables") ?: JSONObject(); val fields = rendered.optJSONArray("fields") ?: JSONArray()
		for (index in 0 until fields.length()) {
			val name = fields.getString(index); val definition = definitions.optJSONObject(name) ?: JSONObject(); val label = definition.optString("label").ifEmpty { name }
			if (!values.has(name)) values.put(name, definition.optString("default"))
			overlayBody.addView(button("$label: ${values.optString(name)}") { showFieldEditing(name, label, definition.optBoolean("multiline")) }, LinearLayout.LayoutParams(-1, dp(48)))
		}
	}
	private fun showPreview(message: String? = null, messageIsError: Boolean = true) {
		val record = selected ?: return showTyping()
		mode = KeyboardMode.PREVIEW; activeField = null
		val title = record.optString("title").ifEmpty { record.optString("trigger").ifEmpty { "Snippet preview" } }
		prepareOverlay(title) { if (previewReturnMode == KeyboardMode.SEARCH) showSearch(browseAll, false) else showTyping() }
		previewScroll = ScrollView(this).apply { isFillViewport = true; addView(overlayBody) }
		try {
			val rendered = render(true)
			showFields(rendered)
			if (message != null) overlayBody.addView(TextView(this).apply { text = message; setTextColor(if (messageIsError) Color.RED else palette.muted); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f); setPadding(dp(8), dp(4), dp(8), dp(4)) })
			overlayBody.addView(TextView(this).apply { text = previewText(rendered); setTextColor(palette.text); setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f); setPadding(dp(8), dp(8), dp(8), dp(8)) })
			val keys = keyActions(rendered); val supported = keys.isEmpty()
			overlayBody.addView(TextView(this).apply { text = if (supported) "Formatting and images depend on the destination app." else "$keys key actions cannot run on mobile."; setTextColor(palette.muted); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f); setPadding(dp(8), 0, dp(8), dp(4)) })
			overlayFooter.addView(button("Cancel") { values = JSONObject(); showTyping() }, LinearLayout.LayoutParams(0, dp(48), 1f))
			val assets = rendered.optJSONArray("assets") ?: JSONArray()
			if (rendered.has("html") || assets.length() > 0) {
				lateinit var more: Button
				more = button("More") {
					PopupMenu(this, more).apply {
						if (rendered.has("html")) menu.add("Insert formatted text").setOnMenuItemClickListener { insert(true); true }
						for (assetIndex in 0 until assets.length()) { val id = assets.getString(assetIndex); menu.add("Insert image ${assetIndex + 1}").setOnMenuItemClickListener { insertImage(id); true } }
						show()
					}
				}
				more.isEnabled = supported; overlayFooter.addView(more, LinearLayout.LayoutParams(0, dp(48), 1f))
			}
			val insert = button("Insert text") { insert(false) }.apply { isEnabled = supported }
			overlayFooter.addView(insert, LinearLayout.LayoutParams(0, dp(48), 1.4f))
		} catch (error: Exception) {
			if (clearStaleSelection(error)) return
			runCatching { render(true, JSONObject()) }.getOrNull()?.let { showFields(it) }
			overlayBody.addView(TextView(this).apply { text = error.message ?: "This snippet could not be rendered."; setTextColor(palette.text); setPadding(dp(8), dp(8), dp(8), dp(8)) })
			overlayFooter.addView(button("Cancel") { values = JSONObject(); showTyping() }, LinearLayout.LayoutParams(-1, dp(48)))
		}
		overlayLayer.addView(previewScroll, LinearLayout.LayoutParams(-1, 0, 1f)); overlayLayer.addView(overlayFooter)
	}
	private fun showFieldEditing(name: String, label: String, multiline: Boolean) {
		editingField = Triple(name, label, multiline); mode = KeyboardMode.FIELD_EDITING; typingLayer.visibility = View.VISIBLE; overlayLayer.visibility = View.GONE; searchPanel.visibility = View.GONE; stripRow.visibility = View.VISIBLE; candidateStrip.removeAllViews(); candidateScroll.visibility = View.VISIBLE; status.visibility = View.GONE
		val field = input(label).apply { isSingleLine = !multiline; setText(values.optString(name)); setSelection(text.length); addTextChangedListener(object: android.text.TextWatcher { override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}; override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) { values.put(name, s.toString()) }; override fun afterTextChanged(s: android.text.Editable?) {} }) }
		candidateStrip.addView(TextView(this).apply { text = label; setTextColor(palette.text); gravity = Gravity.CENTER_VERTICAL; setPadding(dp(4), 0, dp(8), 0) }, LinearLayout.LayoutParams(-2, dp(44)))
		candidateStrip.addView(field, LinearLayout.LayoutParams(dp(220), dp(44))); activeField = field; field.requestFocus()
		allButton.visibility = View.VISIBLE; allButton.text = "Done"; allButton.setOnClickListener { showPreview() }
	}
	private fun recordUsage(characters: Int) {
		try { NativeCore.recordUsage(this, JSONObject().put("action", "keyboard_usage").put("generation", renderedGeneration).put("selection_key", selectionKey).put("library", selectedLibrary).put("id", selected!!.getString("id")).put("kind", "insert").put("characters", characters.coerceAtLeast(0))) } catch (_: Exception) { }
	}
	private fun insert(rich: Boolean) {
		try {
			val rendered = render(false); if (blocked) return; if (keyActions(rendered).isNotEmpty()) { showPreview(); return }
			if (!validAnchor()) throw Exception("Text changed. Select the snippet again.")
			val text = if (rich) Html.fromHtml(rendered.getString("html").replace(Regex("<img\\b[^>]*>", RegexOption.IGNORE_CASE), "[Image]"), Html.FROM_HTML_MODE_COMPACT) else rendered.getString("text")
			val connection = currentInputConnection ?: throw Exception("This field cannot accept the snippet.")
			val cursor = rendered.optJSONObject("cursor"); val start = if (cursor != null) connection.getExtractedText(android.view.inputmethod.ExtractedTextRequest(), 0)?.let { it.startOffset + it.selectionStart - anchorFragment.length } ?: throw Exception("This field cannot position the cursor. Use copy/paste instead.") else 0
			connection.beginBatchEdit()
			try { if (anchorFragment.isNotEmpty() && !connection.deleteSurroundingText(anchorFragment.length, 0)) throw Exception("The abbreviation could not be replaced."); if (!connection.commitText(text, 1)) { if (anchorFragment.isNotEmpty()) connection.commitText(anchorFragment, 1); throw Exception("This field cannot accept the snippet.") }; if (cursor != null && !connection.setSelection(start + cursor.getInt("utf16"), start + cursor.getInt("utf16"))) { recordUsage(rendered.optInt("characters", rendered.getString("text").codePointCount(0, rendered.getString("text").length)) - anchorFragment.codePointCount(0, anchorFragment.length)); selected = null; values = JSONObject(); throw Exception("Text inserted, but this app declined cursor positioning. Nothing will be retried.") } }
			finally { connection.endBatchEdit() }
			recordUsage(rendered.optInt("characters", rendered.getString("text").codePointCount(0, rendered.getString("text").length)) - anchorFragment.codePointCount(0, anchorFragment.length))
			selected = null; values = JSONObject(); showTyping()
		} catch (error: Exception) { if (clearStaleSelection(error)) return; if (selected == null) { showTyping(); status.text = error.message; status.visibility = View.VISIBLE } else showPreview(error.message ?: "The snippet could not be inserted.") }
	}
	private fun insertImage(id: String) {
		try {
			if (Build.VERSION.SDK_INT < 25 || blocked) throw Exception("Use copy/paste from TypeRelay for this field.")
			val (uri, mime) = synchronized(NativeCore.keyboardCacheLock) {
				val rendered = render(false); if (keyActions(rendered).isNotEmpty()) { showPreview(); return }
				val assets = rendered.optJSONArray("assets") ?: JSONArray()
				require(id.matches(Regex("[a-f0-9]{64}")) && (0 until assets.length()).any { assets.optString(it) == id })
				val data = File(NativeCore.shared(this), "assets/$id").readText(); val mime = data.substringAfter("data:").substringBefore(';')
				if (currentInputEditorInfo.contentMimeTypes?.any { ClipDescription.compareMimeTypes(mime, it) } != true) throw Exception("This app does not accept this image type. Insert plain text instead.")
				val directory = File(cacheDir, "keyboard").apply { mkdirs() }; val extension = when (mime) { "image/png" -> "png"; "image/jpeg" -> "jpg"; "image/webp" -> "webp"; "image/gif" -> "gif"; else -> throw Exception("Unsupported image type") }; val output = File(directory, "$id.$extension"); output.writeBytes(Base64.decode(data.substringAfter(','), Base64.DEFAULT))
				try { render(false) } catch (error: Exception) { output.delete(); throw error }
				FileProvider.getUriForFile(this, "$packageName.fileprovider", output) to mime
			}
			if (!validAnchor()) throw Exception("Text changed. Select the snippet again.")
			val connection = currentInputConnection ?: throw Exception("This field cannot accept the image.")
			connection.beginBatchEdit()
			try { if (anchorFragment.isNotEmpty() && !connection.deleteSurroundingText(anchorFragment.length, 0)) throw Exception("The abbreviation could not be replaced."); if (!connection.commitContent(InputContentInfo(uri, ClipDescription("TypeRelay image", arrayOf(mime)), null), InputConnection.INPUT_CONTENT_GRANT_READ_URI_PERMISSION, null)) { if (anchorFragment.isNotEmpty()) connection.commitText(anchorFragment, 1); throw Exception("Image insertion was declined. Insert plain text instead.") } }
			finally { connection.endBatchEdit() }
			recordUsage(0)
			selected = null; values = JSONObject(); showTyping()
		} catch (error: Exception) { if (!clearStaleSelection(error)) showPreview(error.message ?: "The image could not be inserted.") }
	}
}
