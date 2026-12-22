package dev.webmgr.homelabstatus

import dev.webmgr.homelabstatus.api.J
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class JsonTest {
    private val j = J.parse(
        """{"title":"Lab","n":42,"f":0.25,"s":"17","big":1797895290485,"yes":true,"no":false,"nul":null,
           "list":[{"name":"a"},{"name":"b"}],"obj":{"24h":99.9},"t":"true"}"""
    )

    @Test fun pathsAndTypes() {
        assertEquals("Lab", j["title"].str)
        assertEquals(42, j["n"].int)
        assertEquals(0.25, j["f"].num!!, 1e-9)
        assertEquals(17.0, j["s"].num!!, 1e-9)          // numbers sent as text still read as numbers
        assertEquals(1797895290485L, j["big"].millis)
        assertEquals("b", j["list"][1]["name"].str)
        assertEquals(99.9, j["obj"]["24h"].num!!, 1e-9)
        assertEquals(2, j["list"].arr.size)
        assertEquals(setOf("24h"), j["obj"].obj.keys)
    }

    @Test fun missingAndWrongTypesAreSafe() {
        assertTrue(j["nope"].isNull)
        assertTrue(j["nope"]["deeper"][3]["x"].isNull)
        assertTrue(j["nul"].isNull)
        assertNull(j["title"].num)                        // a word is not a number
        assertNull(j["n"].str)                            // a number is not a string
        assertNull(j["yes"].num)                          // true is not 1
        assertFalse(j["t"].flag)                          // "true" as text is not true
        assertFalse(j["nope"].flag)
        assertEquals(emptyList<J>(), j["title"].arr)
        assertEquals(emptyMap<String, J>(), j["list"].obj)
        assertTrue(j["list"][9].isNull)
        assertTrue(j["title"][0].isNull)
        assertNull(j["nope"].millis)
    }

    @Test fun flagsAndBools() {
        assertTrue(j["yes"].flag)
        assertFalse(j["no"].flag)
        assertTrue(j["no"].isBool)
        assertFalse(j["nope"].isBool)
        assertFalse(j["t"].isBool)
    }

    @Test fun textForShowing() {
        assertEquals("42", j["n"].text)
        assertEquals("0.25", j["f"].text)
        assertEquals("1797895290485", j["big"].text)
        assertEquals("yes", j["yes"].text)
        assertEquals("no", j["no"].text)
        assertEquals("", j["nul"].text)
        assertEquals("", j["list"].text)
        assertEquals("", j["nope"].text)
    }

    @Test fun notJsonIsNull() {
        assertTrue(J.parse("<html>Cloudflare</html>").isNull)
        assertTrue(J.parse("").isNull)
        assertTrue(J.parse(null).isNull)
        assertEquals(3, J.parse("[1,2,3]").arr.size)
    }
}
