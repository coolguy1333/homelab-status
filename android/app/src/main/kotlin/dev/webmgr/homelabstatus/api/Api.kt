package dev.webmgr.homelabstatus.api

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.IOException
import java.io.InputStream
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URL
import java.net.URLEncoder
import java.net.UnknownHostException
import javax.net.ssl.SSLException

/** Why a call did not work. [message] is always a sentence the app can show as it is. */
sealed class ApiError(message: String) : Exception(message) {
    /** 401 with `"revoked": true` on a call: the server no longer knows this device's token. The only error that
     *  makes the app forget its pairing; any other 401, a 403 or a 429 keeps it. */
    class NotPaired(message: String = NOT_PAIRED) : ApiError(message)

    /** A redirect to Cloudflare Access: the server is behind Access and /api/app/ is not in its bypass application. */
    class BehindAccess : ApiError(BEHIND_ACCESS)

    /** Any other redirect (for example http -> https): the address should be the one it points to. */
    class Redirected(val location: String) : ApiError(
        "The server sent the app to another address (${location.ifBlank { "no address given" }}). Enter that address instead."
    )

    /** 403: paired, but this device may only view. Carries the server's own words. */
    class NotAllowed(message: String) : ApiError(message)

    /** The server said no, in its own words (or with its status code). */
    class Server(val status: Int, message: String) : ApiError(message)

    /** It answered, but not like a Homelab Status server (HTML from a proxy, a different app, ...). */
    class NotHomelab(message: String) : ApiError(message)

    /** Nothing usable came back: no network, wrong host, TLS trouble, time-out. */
    class Unreachable(message: String) : ApiError(message)

    companion object {
        const val NOT_PAIRED =
            "This phone is not paired with the server any more (it may have been revoked in Settings). Pair it again with a new code."
        const val BEHIND_ACCESS =
            "This server is behind Cloudflare Access, and /api/app/ is not in its bypass application. Add api/app/ " +
                "to the Bypass application next to api/agent/ (see docs/CLOUDFLARE_ACCESS.md), then try again."
    }
}

/** One HTTP request and its answer, kept plain so the API layer can be tested without a network. */
data class HttpRequest(val method: String, val url: String, val headers: Map<String, String>, val body: String?)
data class HttpResponse(val status: Int, val location: String?, val body: String)

fun interface Transport {
    /** Sends [request] without following redirects. Throws [IOException] when there is no answer at all. */
    @Throws(IOException::class)
    fun send(request: HttpRequest): HttpResponse
}

/** The real transport: HttpURLConnection, which needs no extra library. Redirects are never followed. */
class UrlConnectionTransport(
    private val connectTimeoutMs: Int = 15_000,
    private val readTimeoutMs: Int = 30_000,
    private val maxBytes: Int = 32 * 1024 * 1024,
) : Transport {
    override fun send(request: HttpRequest): HttpResponse {
        val c = URL(request.url).openConnection() as HttpURLConnection
        try {
            c.instanceFollowRedirects = false
            c.useCaches = false
            c.connectTimeout = connectTimeoutMs
            c.readTimeout = readTimeoutMs
            c.requestMethod = request.method
            request.headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
            if (request.body != null) {
                val bytes = request.body.toByteArray(Charsets.UTF_8)
                c.doOutput = true
                c.setFixedLengthStreamingMode(bytes.size)
                c.outputStream.use { it.write(bytes) }
            }
            val status = c.responseCode
            val stream: InputStream? = if (status >= 400) c.errorStream else try { c.inputStream } catch (_: IOException) { c.errorStream }
            val body = stream?.use { readLimited(it) } ?: ""
            return HttpResponse(status, c.getHeaderField("Location"), body)
        } finally {
            c.disconnect()
        }
    }

    private fun readLimited(input: InputStream): String {
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
            if (out.size() > maxBytes) throw IOException("The answer was too large.")
        }
        return out.toString(Charsets.UTF_8.name())
    }
}

/** The server's address as the person typed it, made into a base URL ending in "/". */
object ServerAddress {
    /**
     * "status.example.com" -> "https://status.example.com/", "192.168.1.20:3000" -> "http://192.168.1.20:3000/".
     * Without a scheme: http:// for a LAN address (private IPv4, .local and similar, a bare hostname), https:// for
     * anything else. Query and fragment are dropped. Returns null for anything that is not an http(s) address.
     */
    fun normalize(text: String): String? {
        var t = text.trim()
        if (t.isEmpty() || t.any { it.isWhitespace() }) return null
        if (!t.contains("://")) {
            val host = try { URI("http://$t").host } catch (_: Exception) { null }
            t = (if (host != null && isPrivateHost(host)) "http://" else "https://") + t
        }
        val uri = try { URI(t) } catch (_: Exception) { return null }
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host ?: return null
        if (host.isEmpty() || uri.rawUserInfo != null) return null
        val port = if (uri.port > 0) ":${uri.port}" else ""
        var path = uri.rawPath ?: ""
        if (!path.endsWith("/")) path += "/"
        val h = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host.lowercase()
        return "$scheme://$h$port$path"
    }

    /** Plain http (as typed, or as [normalize] would make it): worth a "not encrypted" note under the field. */
    fun isPlainHttp(text: String): Boolean = normalize(text)?.startsWith("http://") ?: text.trim().lowercase().startsWith("http://")

    /** Plain http to an address that is not on the LAN: the device key would cross the internet unencrypted. */
    fun isPlainHttpOverInternet(text: String): Boolean {
        val base = normalize(text) ?: return false
        if (!base.startsWith("http://")) return false
        val host = try { URI(base).host } catch (_: Exception) { null } ?: return false
        return !isPrivateHost(host)
    }

    /** A LAN or local name: private IPv4, loopback/link-local, IPv6 ULA/link-local, .local/.lan/.home/.internal, no dot. */
    fun isPrivateHost(hostIn: String): Boolean {
        val h = hostIn.trim().removePrefix("[").removeSuffix("]").lowercase()
        if (h.isEmpty()) return false
        if (h == "localhost") return true
        if (h.contains(':')) return h == "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")
        val ip = h.split('.').takeIf { it.size == 4 }?.map { it.toIntOrNull() ?: -1 }
        if (ip != null && ip.all { it in 0..255 }) {
            return ip[0] == 10 || ip[0] == 127 || (ip[0] == 192 && ip[1] == 168) || (ip[0] == 169 && ip[1] == 254) ||
                (ip[0] == 172 && ip[1] in 16..31) || (ip[0] == 100 && ip[1] in 64..127) // last: CGNAT / Tailscale
        }
        if (!h.contains('.')) return true
        return listOf(".local", ".lan", ".home", ".home.arpa", ".internal", ".localdomain").any { h.endsWith(it) }
    }

    /** The host (and port) for showing. */
    fun hostOf(base: String): String = try {
        URI(base).let { u -> (u.host ?: base) + if (u.port > 0) ":${u.port}" else "" }
    } catch (_: Exception) { base }
}

/** Is this answer Cloudflare Access sending the app to its login page? */
fun isAccessRedirect(status: Int, location: String?): Boolean {
    if (status !in 300..399) return false
    val to = location ?: return false
    return to.contains("cloudflareaccess.com", ignoreCase = true) || to.contains("/cdn-cgi/access/", ignoreCase = true)
}

/** A JSON body from plain values (String, Number, Boolean, null, or a JsonElement). */
fun jsonBody(vararg pairs: Pair<String, Any?>): JsonObject = JsonObject(pairs.associate { (k, v) ->
    k to when (v) {
        null -> JsonNull
        is JsonElement -> v
        is String -> JsonPrimitive(v)
        is Number -> JsonPrimitive(v)
        is Boolean -> JsonPrimitive(v)
        else -> JsonPrimitive(v.toString())
    }
})

/** One path segment, encoded (agent names and ids come from the server, but are still put in the URL safely). */
fun seg(s: String): String = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

data class PairResult(val token: String, val title: String?, val version: String?, val device: J)

/**
 * Talks to one Homelab Status server as a paired device: POST {base}/api/app/pair once, then every call is
 * {base}/api/app/<path> with "Authorization: Bearer <token>", where <path> is the dashboard's /api/<path>.
 * Blocking calls: run them off the main thread.
 */
class ApiClient(
    val base: String,
    @Volatile var token: String? = null,
    private val transport: Transport = UrlConnectionTransport(),
    private val userAgent: String = "HomelabStatus-Android",
) {
    init { require(base.endsWith("/")) { "base must end in /" } }

    /** {base}api/app/<path> */
    fun appUrl(path: String): String = base + "api/app/" + path.trimStart('/')

    private val host get() = ServerAddress.hostOf(base)

    private fun request(method: String, url: String, body: JsonObject?, signed: Boolean): HttpRequest {
        val h = linkedMapOf("Accept" to "application/json", "User-Agent" to userAgent)
        var b: String? = null
        if (method != "GET" && method != "HEAD") {
            // Every change must be JSON: it is the server's cross-site check. "{}" when there is nothing to say.
            h["Content-Type"] = "application/json"
            b = (body ?: JsonObject(emptyMap())).toString()
        }
        if (signed) token?.let { h["Authorization"] = "Bearer $it" }
        return HttpRequest(method, url, h, b)
    }

    private fun send(r: HttpRequest): HttpResponse = try {
        transport.send(r)
    } catch (e: UnknownHostException) {
        throw ApiError.Unreachable("Can't find $host. Check the address and that this phone is on the right network.")
    } catch (e: ConnectException) {
        throw ApiError.Unreachable("Nothing answered at $host. Is the server running, and is the port right?")
    } catch (e: SocketTimeoutException) {
        throw ApiError.Unreachable("$host took too long to answer.")
    } catch (e: SSLException) {
        throw ApiError.Unreachable("Can't make a secure connection to $host (${e.message ?: "TLS error"}). If the server has no certificate, use http://.")
    } catch (e: IOException) {
        throw ApiError.Unreachable("Can't reach $host: ${e.message ?: e.javaClass.simpleName}")
    }

    /** Trades a pairing code from Settings > Phone app for this device's token. Does not store it: the caller does. */
    fun pair(code: String, deviceName: String, platform: String = "android"): PairResult {
        val r = send(request("POST", appUrl("pair"), jsonBody("code" to code.trim(), "name" to deviceName, "platform" to platform), signed = false))
        val json = interpret(r, pairing = true)
        val token = json["token"].str
        if (token.isNullOrEmpty()) throw ApiError.NotHomelab("The server accepted the code but sent no token.")
        return PairResult(token, json["title"].str, json["version"].str, json["device"])
    }

    /** Any call under /api/app/. [path] is the dashboard's path without /api/, for example "infra/connector1/logs". */
    fun call(method: String, path: String, body: JsonObject? = null): J {
        if (token.isNullOrEmpty()) throw ApiError.NotPaired()
        return interpret(send(request(method, appUrl(path), body, signed = true)), pairing = false)
    }

    fun get(path: String): J = call("GET", path)

    companion object {
        /** Turns an answer into JSON or the right [ApiError]. Kept separate so it can be tested alone. */
        fun interpret(r: HttpResponse, pairing: Boolean): J {
            if (isAccessRedirect(r.status, r.location)) throw ApiError.BehindAccess()
            if (r.status in 300..399) throw ApiError.Redirected(r.location ?: "")
            val json = J.parse(r.body)
            val said = json["error"].str?.takeIf { it.isNotBlank() }
            when {
                r.status in 200..299 -> {
                    if (json.isNull) throw ApiError.NotHomelab("That address answered, but not like a Homelab Status server.")
                    return json
                }
                // Only an unknown token is "revoked": anything else (a rate limit, the pairer locked out) passes.
                r.status == 401 && !pairing && json["revoked"].flag -> throw ApiError.NotPaired(said ?: ApiError.NOT_PAIRED)
                r.status == 401 && !pairing -> throw ApiError.Server(401, said ?: "The server did not accept this device right now. Try again later.")
                r.status == 401 -> throw ApiError.Server(401, said ?: "That code is not valid or has expired. Get a new one in Settings on the dashboard.")
                r.status == 403 -> throw ApiError.NotAllowed(said ?: "The server did not allow that for this device.")
                r.status == 404 && pairing && said == null ->
                    throw ApiError.NotHomelab("That address has no phone pairing. Is it a Homelab Status server, version 2.36.0 or newer?")
                r.status == 429 -> throw ApiError.Server(429, said ?: "Too many tries. Wait a minute.")
                else -> throw ApiError.Server(r.status, said ?: "The server answered ${r.status}.")
            }
        }
    }
}
