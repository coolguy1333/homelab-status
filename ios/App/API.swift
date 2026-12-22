import Foundation

enum SignInKind: String { case device, password }

enum APIError: LocalizedError {
    case signInNeeded            // the password session ended (401)
    case revoked                 // the server does not know this device's token (any more): pair again
    case cancelled               // the screen that asked went away: nothing to tell anyone
    case notAllowed(String)      // 403: signed in, but may only view
    case server(String)          // the server said no, with its own words
    case unreachable(String)

    var errorDescription: String? {
        switch self {
        case .signInNeeded: return "Your sign-in has expired. Sign in again."
        case .revoked: return "This device is not paired any more. Pair it again with a new code from Settings on the dashboard."
        case .cancelled: return nil
        case .notAllowed(let m), .server(let m), .unreachable(let m): return m
        }
    }
}

/// Talks to one Homelab Status server.
///
/// Paired with a code (the usual way), the app holds a device token and calls the API under `api/app/...` with
/// `Authorization: Bearer <token>`: the server treats the device as the person who paired it.
///
/// That is also how it works behind Cloudflare Access: you sign in to Access on the dashboard, get a code there, and
/// the `api/app/` path is let through by an Access bypass rule (the device token is checked by the server).
/// With `AUTH_MODE=password` the app can also sign in with the password and carries the `hs_session` cookie.
final class API: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let base: URL
    private(set) var kind: SignInKind?
    private var token: String?
    private var session: URLSession!

    init(base: URL) {
        self.base = base
        super.init()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false          // the app sets its one cookie itself; nothing a server sends is kept
        cfg.httpCookieAcceptPolicy = .never
        cfg.timeoutIntervalForRequest = 20
        cfg.waitsForConnectivity = false
        session = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
        if let k = Keychain.get("kind").flatMap(SignInKind.init(rawValue:)), let t = Keychain.get("token"), Keychain.get("server") == base.absoluteString {
            kind = k; token = t
        }
    }

    var signedIn: Bool { token != nil }
    /// What a widget needs to refresh itself: only a paired device has it (a password session stays in the app).
    var widgetLink: WidgetStore.Link? { kind == .device ? token.map { WidgetStore.Link(server: base, token: $0) } : nil }

    func setSignIn(kind: SignInKind, token: String) {
        self.kind = kind; self.token = token
        Keychain.set(base.absoluteString, for: "server")
        Keychain.set(kind.rawValue, for: "kind")
        Keychain.set(token, for: "token")
    }

    func clearSignIn() {
        kind = nil; token = nil
        Keychain.set(nil, for: "kind"); Keychain.set(nil, for: "token")
    }

    /// Never follow a redirect: an Access login redirect has to be seen as "sign in again", not followed to a web page.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }

    private func request(_ method: String, _ path: String, body: [String: Any]? = nil, signed: Bool = true, timeout: TimeInterval? = nil) -> URLRequest {
        // A paired device reaches the same API under api/app/ (see lib/devices.js on the server).
        let path = signed && kind == .device && path.hasPrefix("api/") ? "api/app/" + path.dropFirst(4) : path
        var r = URLRequest(url: URL(string: path, relativeTo: base) ?? base)
        r.httpMethod = method
        if let timeout { r.timeoutInterval = timeout }
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        r.setValue("HomelabStatus-iOS", forHTTPHeaderField: "User-Agent")
        if let body {
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = try? JSONSerialization.data(withJSONObject: body)
        } else if method != "GET" {
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")   // the server's cross-site check
            r.httpBody = Data("{}".utf8)
        }
        if signed, let token, let kind {
            switch kind {
            case .device:
                r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            case .password:
                r.setValue("hs_session=\(token)", forHTTPHeaderField: "Cookie")
            }
        }
        return r
    }

    private static func looksLikeAccessLogin(_ http: HTTPURLResponse) -> Bool {
        guard (300..<400).contains(http.statusCode) else { return false }
        let to = http.value(forHTTPHeaderField: "Location") ?? ""
        return to.contains("cloudflareaccess.com") || to.contains("/cdn-cgi/access/")
    }

    private func send(_ r: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, resp) = try await session.data(for: r)
            guard let http = resp as? HTTPURLResponse else { throw APIError.unreachable("No answer from the server.") }
            return (data, http)
        } catch let e as APIError { throw e } catch is CancellationError { throw APIError.cancelled } catch let e as URLError where e.code == .cancelled { throw APIError.cancelled } catch {
            throw APIError.unreachable("Can't reach \(base.host ?? "the server"): \(error.localizedDescription)")
        }
    }

    @discardableResult
    func call(_ method: String, _ path: String, body: [String: Any]? = nil, timeout: TimeInterval? = nil) async throws -> JSON {
        let wasDevice = kind == .device
        let (data, http) = try await send(request(method, path, body: body, timeout: timeout))
        if API.looksLikeAccessLogin(http) { throw APIError.server(API.accessInTheWay) }
        let json = JSON.parse(data)
        if http.statusCode == 401 {
            // Only "revoked" from the server itself makes a paired device forget its token: a lockout, a proxy's
            // 401 or a server that is half set up must not cost the pairing.
            if !wasDevice { throw APIError.signInNeeded }
            if json.revoked.flag { throw APIError.revoked }
            throw APIError.server(json.error.str ?? "The server did not accept this device just now (401).")
        }
        if (200..<300).contains(http.statusCode) { return json }
        let said = json.error.str ?? "The server answered \(http.statusCode)."
        if http.statusCode == 403 { throw APIError.notAllowed(said) }
        throw APIError.server(said)
    }

    func get(_ path: String) async throws -> JSON { try await call("GET", path) }

    static let accessInTheWay = "This server is behind Cloudflare Access, and Access is not letting the app through. Add the path api/app/ to the Access bypass application (docs/CLOUDFLARE_ACCESS.md in the project), then pair with a code."

    /// Does this server sign in with its admin password (AUTH_MODE=password)? Asked without any sign-in.
    /// Every other server is paired with a code. `title` is the site's name when it says.
    func probe() async throws -> (kind: SignInKind, title: String?) {
        let (data, http) = try await send(request("GET", "api/status", signed: false))
        if API.looksLikeAccessLogin(http) { return (.device, nil) }
        let json = JSON.parse(data)
        guard http.statusCode == 200, !json.version.isNull else {
            throw APIError.unreachable("That address answered, but not like a Homelab Status server (\(http.statusCode)).")
        }
        if json.auth.mode.str == "password" || (json.auth.password.flag && !json.auth.cloudflare.flag) { return (.password, json.title.str) }
        return (.device, json.title.str)
    }

    /// Trade a pairing code (Settings > Phone app on the dashboard) for this device's token.
    func pair(code: String, deviceName: String) async throws -> JSON {
        let (data, http) = try await send(request("POST", "api/app/pair", body: ["code": code, "name": deviceName, "platform": "ios"], signed: false))
        if API.looksLikeAccessLogin(http) {
            throw APIError.server(API.accessInTheWay)
        }
        let json = JSON.parse(data)
        guard http.statusCode == 200, let token = json.token.str, token.hasPrefix("hsd_") else {
            if http.statusCode == 404 { throw APIError.server("This server is too old for pairing. Update Homelab Status first.") }
            throw APIError.server(json.error.str ?? "Pairing failed (\(http.statusCode)).")
        }
        setSignIn(kind: .device, token: token)
        return json
    }

    /// AUTH_MODE=password: trade the password for a session.
    func signIn(password: String) async throws {
        let (data, http) = try await send(request("POST", "api/auth/login", body: ["password": password], signed: false))
        guard http.statusCode == 200 else {
            throw APIError.server(JSON.parse(data).error.str ?? "Sign-in failed (\(http.statusCode)).")
        }
        let cookies = HTTPCookie.cookies(withResponseHeaderFields: (http.allHeaderFields as? [String: String]) ?? [:], for: base)
        guard let s = cookies.first(where: { $0.name == "hs_session" })?.value, !s.isEmpty else {
            throw APIError.server("The server accepted the password but gave no session.")
        }
        setSignIn(kind: .password, token: s)
    }

    func signOut() async {
        if kind == .password { _ = try? await call("POST", "api/auth/logout") }
        if kind == .device { _ = try? await call("DELETE", "api/self") }   // takes it off the dashboard's list too
        clearSignIn()
    }
}
