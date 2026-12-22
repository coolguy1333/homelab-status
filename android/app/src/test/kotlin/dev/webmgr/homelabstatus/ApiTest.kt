package dev.webmgr.homelabstatus

import com.sun.net.httpserver.HttpServer
import dev.webmgr.homelabstatus.api.ApiClient
import dev.webmgr.homelabstatus.api.ApiError
import dev.webmgr.homelabstatus.api.HttpRequest
import dev.webmgr.homelabstatus.api.HttpResponse
import dev.webmgr.homelabstatus.api.ServerAddress
import dev.webmgr.homelabstatus.api.Transport
import dev.webmgr.homelabstatus.api.isAccessRedirect
import dev.webmgr.homelabstatus.api.jsonBody
import dev.webmgr.homelabstatus.api.seg
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetSocketAddress

class ApiTest {
    /** Records what was sent and answers with [answer]. */
    private class Fake(var answer: HttpResponse) : Transport {
        val sent = mutableListOf<HttpRequest>()
        override fun send(request: HttpRequest): HttpResponse { sent += request; return answer }
    }

    private inline fun <reified E : ApiError> expect(block: () -> Unit): E {
        try { block() } catch (e: ApiError) {
            if (e is E) return e
            fail("expected ${E::class.simpleName}, got ${e::class.simpleName}: ${e.message}")
        }
        fail("expected ${E::class.simpleName}, nothing thrown")
        throw IllegalStateException()
    }

    // ---- addresses and URLs

    @Test fun normalizesAddresses() {
        assertEquals("https://status.example.com/", ServerAddress.normalize("status.example.com"))
        assertEquals("https://status.example.com/", ServerAddress.normalize("  Status.Example.com/  "))
        assertEquals("http://192.168.1.20:3000/", ServerAddress.normalize("http://192.168.1.20:3000"))
        assertEquals("https://example.com/status/", ServerAddress.normalize("https://example.com/status?x=1#top"))
        assertEquals("HTTP://h/".lowercase(), ServerAddress.normalize("HTTP://h"))
        assertEquals("http://[fd00::1]:3000/", ServerAddress.normalize("http://[fd00::1]:3000"))
        assertNull(ServerAddress.normalize(""))
        assertNull(ServerAddress.normalize("ftp://example.com"))
        assertNull(ServerAddress.normalize("http://"))
        assertNull(ServerAddress.normalize("not an address"))
        assertNull(ServerAddress.normalize("https://user:pw@example.com"))
    }

    @Test fun plainHttpIsNoticed() {
        assertTrue(ServerAddress.isPlainHttp("http://192.168.1.20:3000"))
        assertTrue(ServerAddress.isPlainHttp(" HTTP://lab.local"))
        assertFalse(ServerAddress.isPlainHttp("https://status.example.com"))
        assertFalse(ServerAddress.isPlainHttp("status.example.com"))
        assertTrue(ServerAddress.isPlainHttp("192.168.1.20:3000")) // no scheme on a LAN address means http
    }

    @Test fun noSchemeMeansHttpOnlyOnTheLan() {
        assertEquals("http://192.168.1.20:3000/", ServerAddress.normalize("192.168.1.20:3000"))
        assertEquals("http://10.0.2.2:18765/", ServerAddress.normalize("10.0.2.2:18765"))
        assertEquals("http://172.20.0.5/", ServerAddress.normalize("172.20.0.5"))
        assertEquals("http://127.0.0.1:3000/", ServerAddress.normalize("127.0.0.1:3000"))
        assertEquals("http://homelab.local:3000/", ServerAddress.normalize("homelab.local:3000"))
        assertEquals("http://status.lan/", ServerAddress.normalize("status.lan"))
        assertEquals("http://statusbox:3000/", ServerAddress.normalize("statusbox:3000"))
        assertEquals("https://status.example.com/", ServerAddress.normalize("status.example.com"))
        assertEquals("https://8.8.8.8/", ServerAddress.normalize("8.8.8.8"))
        assertEquals("https://172.32.0.1/", ServerAddress.normalize("172.32.0.1"))
        assertEquals("http://8.8.8.8/", ServerAddress.normalize("http://8.8.8.8")) // a typed scheme always wins
    }

    @Test fun privateHosts() {
        listOf("10.0.2.3", "192.168.1.1", "172.16.0.1", "172.31.255.255", "127.0.0.1", "169.254.1.1", "100.64.0.1",
            "localhost", "nas", "box.local", "x.home.arpa", "x.internal", "[fd00::1]", "::1", "fe80::1").forEach {
            assertTrue(it, ServerAddress.isPrivateHost(it))
        }
        listOf("8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.0.1", "status.example.com", "2001:db8::1", "").forEach {
            assertFalse(it, ServerAddress.isPrivateHost(it))
        }
    }

    @Test fun warnsAboutHttpOverTheInternet() {
        assertTrue(ServerAddress.isPlainHttpOverInternet("http://status.example.com"))
        assertTrue(ServerAddress.isPlainHttpOverInternet("http://8.8.8.8:3000"))
        assertFalse(ServerAddress.isPlainHttpOverInternet("http://192.168.1.20:3000"))
        assertFalse(ServerAddress.isPlainHttpOverInternet("192.168.1.20:3000"))
        assertFalse(ServerAddress.isPlainHttpOverInternet("https://status.example.com"))
        assertFalse(ServerAddress.isPlainHttpOverInternet("status.example.com"))
    }

    @Test fun buildsAppUrls() {
        val api = ApiClient("http://10.0.2.2:18765/", "t", Fake(HttpResponse(200, null, "{}")))
        assertEquals("http://10.0.2.2:18765/api/app/status", api.appUrl("status"))
        assertEquals("http://10.0.2.2:18765/api/app/infra/connector1/logs", api.appUrl("/infra/connector1/logs"))
        val sub = ApiClient("https://example.com/status/", "t", Fake(HttpResponse(200, null, "{}")))
        assertEquals("https://example.com/status/api/app/pair", sub.appUrl("pair"))
        assertEquals("a%20b%2Fc", seg("a b/c"))
    }

    // ---- what goes over the wire

    @Test fun getsCarryTheTokenAndNoBody() {
        val f = Fake(HttpResponse(200, null, """{"authed":true}"""))
        val r = ApiClient("http://h/", "hsd_secret", f).get("status")
        assertTrue(r["authed"].flag)
        val sent = f.sent.single()
        assertEquals("GET", sent.method)
        assertEquals("http://h/api/app/status", sent.url)
        assertEquals("Bearer hsd_secret", sent.headers["Authorization"])
        assertNull(sent.body)
        assertNull(sent.headers["Content-Type"])
    }

    @Test fun changesAlwaysSendJson() {
        val f = Fake(HttpResponse(200, null, "{}"))
        val api = ApiClient("http://h/", "t", f)
        api.call("POST", "monitors/abc/check")
        assertEquals("application/json", f.sent[0].headers["Content-Type"])
        assertEquals("{}", f.sent[0].body)
        api.call("PUT", "monitors/abc", jsonBody("paused" to true))
        assertEquals("""{"paused":true}""", f.sent[1].body)
        api.call("POST", "infra/x/actions", jsonBody("type" to "reboot", "vmid" to 214))
        assertEquals("""{"type":"reboot","vmid":214}""", f.sent[2].body)
    }

    @Test fun pairingSendsCodeNameAndPlatformWithoutToken() {
        val f = Fake(HttpResponse(200, null, """{"token":"hsd_abc","device":{"id":"d1","name":"Pixel"},"title":"Lab","version":"2.36.0"}"""))
        val r = ApiClient("http://h/", null, f).pair("ABCD-EFGH", "Pixel")
        assertEquals("hsd_abc", r.token)
        assertEquals("Lab", r.title)
        assertEquals("d1", r.device["id"].str)
        val sent = f.sent.single()
        assertEquals("http://h/api/app/pair", sent.url)
        assertEquals("""{"code":"ABCD-EFGH","name":"Pixel","platform":"android"}""", sent.body)
        assertNull(sent.headers["Authorization"])
    }

    @Test fun callsWithoutTokenAreNotPaired() {
        expect<ApiError.NotPaired> { ApiClient("http://h/", null, Fake(HttpResponse(200, null, "{}"))).get("status") }
    }

    // ---- Cloudflare Access and other redirects

    @Test fun detectsAccessRedirects() {
        assertTrue(isAccessRedirect(302, "https://your-team.cloudflareaccess.com/cdn-cgi/access/login/status.example.com?kid=1"))
        assertTrue(isAccessRedirect(302, "https://status.example.com/cdn-cgi/access/login?redirect_url=%2Fapi"))
        assertTrue(isAccessRedirect(307, "https://YOUR-TEAM.CloudflareAccess.com/x"))
        assertFalse(isAccessRedirect(302, "https://status.example.com/"))
        assertFalse(isAccessRedirect(302, null))
        assertFalse(isAccessRedirect(200, "https://your-team.cloudflareaccess.com/"))
    }

    @Test fun mapsAccessRedirectToItsOwnError() {
        val f = Fake(HttpResponse(302, "https://team.cloudflareaccess.com/cdn-cgi/access/login/x", ""))
        val e = expect<ApiError.BehindAccess> { ApiClient("https://h/", "t", f).get("status") }
        assertTrue(e.message!!.contains("/api/app/"))
        assertTrue(e.message!!.contains("docs/CLOUDFLARE_ACCESS.md"))
        // also when pairing
        expect<ApiError.BehindAccess> { ApiClient("https://h/", null, f).pair("ABCD-EFGH", "x") }
    }

    @Test fun otherRedirectsSayWhere() {
        val e = expect<ApiError.Redirected> { ApiClient("http://h/", "t", Fake(HttpResponse(301, "https://h/api/app/status", ""))).get("status") }
        assertEquals("https://h/api/app/status", e.location)
    }

    // ---- status codes

    @Test fun mapsStatusCodes() {
        fun api(code: Int, body: String) = ApiClient("http://h/", "t", Fake(HttpResponse(code, null, body)))
        expect<ApiError.NotPaired> { api(401, """{"error":"This device is not paired (any more).","revoked":true}""").get("status") }
        val forbidden = expect<ApiError.NotAllowed> { api(403, """{"error":"Only the emails in ADMIN_EMAILS can do this."}""").call("POST", "x") }
        assertEquals("Only the emails in ADMIN_EMAILS can do this.", forbidden.message)
        val conflict = expect<ApiError.Server> { api(409, """{"error":"That is already queued"}""").call("POST", "x") }
        assertEquals(409, conflict.status)
        assertEquals("That is already queued", conflict.message)
        val noWords = expect<ApiError.Server> { api(500, "<html>oops</html>").get("x") }
        assertEquals("The server answered 500.", noWords.message)
        expect<ApiError.NotHomelab> { api(200, "<html>a login page</html>").get("status") }
    }

    /** Only 401 + "revoked": true forgets the token; everything else shows the server's words and keeps it. */
    @Test fun onlyRevokedForgetsThePairing() {
        fun api(code: Int, body: String) = ApiClient("http://h/", "t", Fake(HttpResponse(code, null, body)))
        val notRevoked = expect<ApiError.Server> { api(401, """{"error":"Not right now."}""").get("status") }
        assertEquals(401, notRevoked.status)
        assertEquals("Not right now.", notRevoked.message)
        expect<ApiError.Server> { api(401, """{"error":"x","revoked":false}""").get("status") }
        expect<ApiError.Server> { api(401, "").get("status") }
        val limited = expect<ApiError.Server> { api(429, """{"error":"Too many wrong tries from this address. Wait a minute."}""").get("status") }
        assertEquals(429, limited.status)
        assertEquals("Too many wrong tries from this address. Wait a minute.", limited.message)
        val locked = expect<ApiError.NotAllowed> { api(403, """{"error":"Ann, who paired this device, may not sign in to this server right now."}""").get("status") }
        assertEquals("Ann, who paired this device, may not sign in to this server right now.", locked.message)
        // a 401 while pairing is a wrong code, never "revoked"
        expect<ApiError.Server> { ApiClient("http://h/", null, Fake(HttpResponse(401, null, """{"error":"bad code","revoked":true}"""))).pair("ABCD-EFGH", "x") }
    }

    @Test fun unpairSendsDeleteSelf() {
        val f = Fake(HttpResponse(200, null, """{"ok":true}"""))
        ApiClient("http://h/", "hsd_x", f).call("DELETE", "self")
        val sent = f.sent.single()
        assertEquals("DELETE", sent.method)
        assertEquals("http://h/api/app/self", sent.url)
        assertEquals("Bearer hsd_x", sent.headers["Authorization"])
        assertEquals("{}", sent.body)
    }

    @Test fun pairingErrorsShowTheServersWords() {
        fun pair(code: Int, body: String) = ApiClient("http://h/", null, Fake(HttpResponse(code, null, body))).pair("ABCD-EFGH", "x")
        val wrong = expect<ApiError.Server> { pair(401, """{"error":"That code is not valid or has expired."}""") }
        assertEquals("That code is not valid or has expired.", wrong.message)
        val slow = expect<ApiError.Server> { pair(429, """{"error":"Too many wrong codes. Wait a minute."}""") }
        assertEquals(429, slow.status)
        assertEquals("Too many wrong codes. Wait a minute.", slow.message)
        expect<ApiError.NotHomelab> { pair(404, "Not found") }                  // an older server, or not ours
        expect<ApiError.NotHomelab> { pair(200, """{"device":{}}""") }         // no token
    }

    // ---- the real transport, against a real (local) HTTP server

    @Test fun realTransportDoesNotFollowRedirectsAndReadsErrorBodies() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        var seenAuth: String? = null
        var seenType: String? = null
        var seenBody: String? = null
        server.createContext("/api/app/status") { ex ->
            seenAuth = ex.requestHeaders.getFirst("Authorization")
            val b = """{"authed":true,"title":"Lab"}""".toByteArray()
            ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
        }
        server.createContext("/api/app/infra") { ex ->
            ex.responseHeaders.add("Location", "https://team.cloudflareaccess.com/cdn-cgi/access/login/h")
            ex.sendResponseHeaders(302, -1); ex.close()
        }
        server.createContext("/api/app/monitors/abc/check") { ex ->
            seenType = ex.requestHeaders.getFirst("Content-Type")
            seenBody = ex.requestBody.readBytes().decodeToString()
            val b = """{"error":"Only the emails in ADMIN_EMAILS can do this."}""".toByteArray()
            ex.sendResponseHeaders(403, b.size.toLong()); ex.responseBody.use { it.write(b) }
        }
        server.start()
        try {
            val api = ApiClient("http://127.0.0.1:${server.address.port}/", "hsd_tok")
            assertEquals("Lab", api.get("status")["title"].str)
            assertEquals("Bearer hsd_tok", seenAuth)
            expect<ApiError.BehindAccess> { api.get("infra") }
            val e = expect<ApiError.NotAllowed> { api.call("POST", "monitors/abc/check") }
            assertEquals("Only the emails in ADMIN_EMAILS can do this.", e.message)
            assertEquals("application/json", seenType)
            assertEquals("{}", seenBody)
        } finally {
            server.stop(0)
        }
    }

    @Test fun nothingListeningIsUnreachable() {
        val s = java.net.ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1"))
        val port = s.localPort
        s.close()
        val e = expect<ApiError.Unreachable> { ApiClient("http://127.0.0.1:$port/", "t").get("status") }
        assertTrue(e.message!!.contains("127.0.0.1:$port"))
    }
}
