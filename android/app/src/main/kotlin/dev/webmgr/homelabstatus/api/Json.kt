package dev.webmgr.homelabstatus.api

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/**
 * The server's answers are large and grow with every release, so the app reads them loosely
 * (`infra["agents"][0]["report"]["host"]["cpu"].num`) instead of with fixed classes that would break on a new or
 * missing field. Every accessor is safe: a missing key, a wrong type or null just gives null, "", false or empty.
 */
@JvmInline
value class J(val element: JsonElement?) {
    operator fun get(key: String): J = J((element as? JsonObject)?.get(key))
    operator fun get(index: Int): J = J((element as? JsonArray)?.getOrNull(index))

    val isNull: Boolean get() = element == null || element is JsonNull

    /** A string value (not a number or true/false written as text). */
    val str: String? get() = (element as? JsonPrimitive)?.takeIf { it.isString }?.content

    /** A number, also when the server sent it as a numeric string. */
    val num: Double?
        get() {
            val p = element as? JsonPrimitive ?: return null
            if (p is JsonNull) return null
            if (!p.isString && p.booleanOrNull != null) return null
            return p.content.trim().toDoubleOrNull()?.takeIf { it.isFinite() }
        }
    val long: Long? get() = num?.let { if (it >= Long.MIN_VALUE.toDouble() && it <= Long.MAX_VALUE.toDouble()) it.toLong() else null }
    val int: Int? get() = num?.let { if (it >= Int.MIN_VALUE.toDouble() && it <= Int.MAX_VALUE.toDouble()) it.toInt() else null }

    /** true only for a real JSON true. */
    val flag: Boolean get() = (element as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull ?: false
    /** Is this a real JSON boolean (true or false), rather than missing? */
    val isBool: Boolean get() = (element as? JsonPrimitive)?.let { !it.isString && it !is JsonNull && it.booleanOrNull != null } ?: false

    val arr: List<J> get() = (element as? JsonArray)?.map { J(it) } ?: emptyList()
    val obj: Map<String, J> get() = (element as? JsonObject)?.mapValues { J(it.value) } ?: emptyMap()

    /** Text for showing: strings as they are, whole numbers without ".0", true/false as yes/no, anything else "". */
    val text: String
        get() {
            val p = element as? JsonPrimitive ?: return ""
            if (p is JsonNull) return ""
            if (p.isString) return p.content
            p.booleanOrNull?.let { return if (it) "yes" else "no" }
            val n = p.content.toDoubleOrNull() ?: return p.content
            return if (n == Math.floor(n) && Math.abs(n) < 1e15) n.toLong().toString() else n.toString()
        }

    /** A time the server gives in milliseconds since 1970 (0 or less = none). */
    val millis: Long? get() = num?.takeIf { it > 0 }?.toLong()

    override fun toString(): String = element?.toString() ?: "null"

    companion object {
        val Null = J(null)
        private val parser = Json { isLenient = false }

        /**
         * Parses a whole answer; anything that is not a JSON object or array becomes [Null]. (The server always
         * answers with one, and the parser would otherwise take a bare word such as an HTML page as a literal.)
         */
        fun parse(text: String?): J {
            if (text.isNullOrBlank()) return Null
            val e = try { parser.parseToJsonElement(text) } catch (_: Exception) { return Null }
            return if (e is JsonObject || e is JsonArray) J(e) else Null
        }
    }
}
