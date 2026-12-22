import Foundation

/// The server's answers are large and grow with every release, so the app reads them as loose JSON
/// (`infra.agents[0].report.host.cpu.num`) instead of fixed structs that would break on a new field.
@dynamicMemberLookup
enum JSON: Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSON])
    case object([String: JSON])

    init(_ any: Any?) {
        switch any {
        case let n as NSNumber:
            // JSONSerialization gives true/false as NSNumber too: tell them apart by type.
            if CFGetTypeID(n) == CFBooleanGetTypeID() { self = .bool(n.boolValue) } else { self = .number(n.doubleValue) }
        case let s as String: self = .string(s)
        case let a as [Any]: self = .array(a.map(JSON.init))
        case let d as [String: Any]: self = .object(d.mapValues(JSON.init))
        default: self = .null
        }
    }

    static func parse(_ data: Data) -> JSON {
        JSON(try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]))
    }

    subscript(key: String) -> JSON { if case .object(let o) = self { return o[key] ?? .null }; return .null }
    subscript(index: Int) -> JSON { if case .array(let a) = self, a.indices.contains(index) { return a[index] }; return .null }
    subscript(dynamicMember key: String) -> JSON { self[key] }

    var isNull: Bool { self == .null }
    var str: String? { if case .string(let s) = self { return s }; return nil }
    var num: Double? {
        switch self {
        case .number(let n): return n
        case .string(let s): return Double(s)
        default: return nil
        }
    }
    var int: Int? { num.flatMap { $0.isFinite ? Int($0) : nil } }
    var flag: Bool { if case .bool(let b) = self { return b }; return false }
    var arr: [JSON] { if case .array(let a) = self { return a }; return [] }
    var obj: [String: JSON] { if case .object(let o) = self { return o }; return [:] }
    /// Text for showing: strings as they are, whole numbers without ".0".
    var text: String {
        switch self {
        case .string(let s): return s
        case .number(let n): return n == n.rounded() && abs(n) < 1e15 ? String(Int(n)) : String(n)
        case .bool(let b): return b ? "yes" : "no"
        default: return ""
        }
    }
    /// A time the server gives in milliseconds since 1970.
    var date: Date? { num.flatMap { $0 > 0 ? Date(timeIntervalSince1970: $0 / 1000) : nil } }
}
