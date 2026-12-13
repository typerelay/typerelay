package com.typerelay.mobile

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class KeyboardImageCacheTest {
    @get:Rule val cache = TemporaryFolder()

    @Test fun revokedAndSignedOutImagesDisappear() {
        val retained = cache.newFile("${"a".repeat(64)}.png")
        val revoked = cache.newFile("${"b".repeat(64)}.gif")
        assertTrue(KeyboardImageCache.retain(cache.root.listFiles()!!, setOf(retained.nameWithoutExtension)))
        assertFalse(revoked.exists())
        assertTrue(retained.exists())
        assertTrue(KeyboardImageCache.retain(cache.root.listFiles()!!, emptySet()))
        assertFalse(retained.exists())
    }
}
