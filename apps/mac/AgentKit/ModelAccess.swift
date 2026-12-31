import Foundation
import Darwin

public enum ModelAPIProvider: String, Codable, Sendable, CaseIterable {
    case anthropic, openai, openrouter
}

public enum ModelReasoningEffort: String, Codable, Sendable, CaseIterable {
    case low, medium, high, xhigh

    public var displayName: String {
        switch self {
        case .low: return "Low"
        case .medium: return "Medium"
        case .high: return "High"
        case .xhigh: return "Extra high"
        }
    }
}

/// Persisted metadata. A reference identifies one item in our Keychain service;
/// neither this type nor the control protocol can contain an API key.
public struct ModelAccessChoice: Equatable, Sendable, Codable {
    public enum Kind: Equatable, Sendable {
        case none, automatic, claudeCode, codexCLI, antigravityCLI
        case api(provider: ModelAPIProvider, model: String, keychainRef: UUID)
        case endpoint(url: URL, model: String, keychainRef: UUID?)
    }

    public let kind: Kind
    public let reasoningEffort: ModelReasoningEffort?

    public init(kind: Kind, reasoningEffort: ModelReasoningEffort? = nil) {
        self.kind = kind
        self.reasoningEffort = kind == .none ? nil : reasoningEffort
    }

    public static let none = Self(kind: .none)
    public static let automatic = Self(kind: .automatic)
    public static let claudeCode = Self(kind: .claudeCode)
    public static let codexCLI = Self(kind: .codexCLI)
    public static let antigravityCLI = Self(kind: .antigravityCLI)

    public static func automatic(reasoningEffort: ModelReasoningEffort? = nil) -> Self { Self(kind: .automatic, reasoningEffort: reasoningEffort) }
    public static func claudeCode(reasoningEffort: ModelReasoningEffort? = nil) -> Self { Self(kind: .claudeCode, reasoningEffort: reasoningEffort) }
    public static func codexCLI(reasoningEffort: ModelReasoningEffort? = nil) -> Self { Self(kind: .codexCLI, reasoningEffort: reasoningEffort) }
    public static func antigravityCLI(reasoningEffort: ModelReasoningEffort? = nil) -> Self { Self(kind: .antigravityCLI, reasoningEffort: reasoningEffort) }
    public static func api(provider: ModelAPIProvider, model: String, keychainRef: UUID, reasoningEffort: ModelReasoningEffort? = nil) -> Self {
        Self(kind: .api(provider: provider, model: model, keychainRef: keychainRef), reasoningEffort: reasoningEffort)
    }
    public static func endpoint(url: URL, model: String, keychainRef: UUID?, reasoningEffort: ModelReasoningEffort? = nil) -> Self {
        Self(kind: .endpoint(url: url, model: model, keychainRef: keychainRef), reasoningEffort: reasoningEffort)
    }

    public func withReasoningEffort(_ effort: ModelReasoningEffort?) -> Self {
        Self(kind: kind, reasoningEffort: effort)
    }

    /// Destination, provider, model, and keychain reference match (ignoring reasoningEffort).
    public func sameBinding(as other: Self) -> Bool {
        kind == other.kind
    }

    private enum Keys: String, CodingKey { case kind, provider, model, keychainRef, url, reasoningEffort }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let effort = try c.decodeIfPresent(ModelReasoningEffort.self, forKey: .reasoningEffort)
        switch try c.decode(String.self, forKey: .kind) {
        case "none":
            if effort != nil { throw ModelAccessError.invalidChoice }
            self = .none
        case "claude-code": self = Self(kind: .claudeCode, reasoningEffort: effort)
        case "codex-cli": self = Self(kind: .codexCLI, reasoningEffort: effort)
        case "antigravity-cli": self = Self(kind: .antigravityCLI, reasoningEffort: effort)
        case "automatic": self = Self(kind: .automatic, reasoningEffort: effort)
        case "api":
            self = Self(kind: .api(provider: try c.decode(ModelAPIProvider.self, forKey: .provider), model: try c.decode(String.self, forKey: .model), keychainRef: try c.decode(UUID.self, forKey: .keychainRef)), reasoningEffort: effort)
        case "endpoint":
            self = Self(kind: .endpoint(url: try Self.endpointURL(c.decode(String.self, forKey: .url)), model: try c.decode(String.self, forKey: .model), keychainRef: try c.decodeIfPresent(UUID.self, forKey: .keychainRef)), reasoningEffort: effort)
        default: throw ModelAccessError.invalidChoice
        }
        try validate()
    }
    public func encode(to encoder: Encoder) throws {
        try validate()
        var c = encoder.container(keyedBy: Keys.self)
        switch kind {
        case .none: try c.encode("none", forKey: .kind)
        case .claudeCode: try c.encode("claude-code", forKey: .kind)
        case .codexCLI: try c.encode("codex-cli", forKey: .kind)
        case .antigravityCLI: try c.encode("antigravity-cli", forKey: .kind)
        case .automatic: try c.encode("automatic", forKey: .kind)
        case let .api(provider, model, reference):
            try c.encode("api", forKey: .kind); try c.encode(provider, forKey: .provider)
            try c.encode(model, forKey: .model); try c.encode(reference, forKey: .keychainRef)
        case let .endpoint(url, model, reference):
            try c.encode("endpoint", forKey: .kind); try c.encode(url, forKey: .url)
            try c.encode(model, forKey: .model); try c.encodeIfPresent(reference, forKey: .keychainRef)
        }
        if kind != .none {
            try c.encodeIfPresent(reasoningEffort, forKey: .reasoningEffort)
        }
    }
    public var keychainReference: UUID? {
        switch kind {
        case let .api(_, _, reference), let .endpoint(_, _, reference?): return reference
        default: return nil
        }
    }
    /// Validate the wire string before Foundation can percent-encode it.
    static func endpointURL(_ value: String) throws -> URL {
        guard value.hasPrefix("http://") || value.hasPrefix("https://"),
              value.utf8.count <= 2048,
              !value.unicodeScalars.contains(where: { $0.value <= 32 || $0.value == 127 || "?#\\".unicodeScalars.contains($0) }),
              let parts = URLComponents(string: value), let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.port.map({ (0...65535).contains($0) }) ?? true,
              let url = parts.url else { throw ModelAccessError.invalidChoice }
        return url
    }
    public func validate() throws {
        let model: String
        switch kind {
        case let .api(_, value, _): model = value
        case let .endpoint(url, value, _):
            _ = try Self.endpointURL(url.absoluteString)
            model = value
        default: return
        }
        guard model.range(of: "^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$", options: .regularExpression) != nil else { throw ModelAccessError.invalidChoice }
    }
}

public enum ModelAccessError: Error, Equatable { case invalidChoice, invalidSecret, credentialMissing, credentialLocked, credentialUnavailable, credentialMismatch, forbiddenOverride }

/// The whole immutable choice is encrypted with the key. No unbound legacy
/// string item is accepted. Avoid accidental diagnostic interpolation of secrets.
public struct ModelCredential: Codable, CustomStringConvertible, CustomDebugStringConvertible {
    let version: Int
    public let choice: ModelAccessChoice
    let secret: String
    public init(choice: ModelAccessChoice, secret: String) { self.version = 1; self.choice = choice; self.secret = secret }
    public var description: String { "ModelCredential(redacted)" }
    public var debugDescription: String { description }
}

public protocol ModelCredentialStore {
    func read(_ reference: UUID) throws -> ModelCredential
    func save(_ secret: String, for choice: ModelAccessChoice) throws
    func remove(_ reference: UUID) throws
}

public enum ModelWorkerEnvironment {
    /// Keyed workers accept no caller environment. These two variables may be
    /// inserted by macOS itself; neither chooses code or a credential destination.
    private static let systemMetadata = Set(["__CF_USER_TEXT_ENCODING", "__CFBundleIdentifier"])
    private static func trustedEnvironment() throws -> [String: String] {
        guard let home = getpwuid(getuid())?.pointee.pw_dir else { throw ModelAccessError.credentialUnavailable }
        return ["HOME": String(cString: home), "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", "TMPDIR": "/tmp", "LANG": "en_US.UTF-8"]
    }
    /// The caller's choice is only an assertion. Once a reference is present,
    /// destination and model come exclusively from the Keychain's saved choice.
    public static func make(choice: ModelAccessChoice, base: [String: String], credentials: any ModelCredentialStore) throws -> [String: String] {
        try choice.validate()
        var selected = choice
        var secret: String?
        var env: [String: String]
        if let reference = choice.keychainReference {
            guard base.keys.allSatisfy({ systemMetadata.contains($0) }) else { throw ModelAccessError.forbiddenOverride }
            let saved = try credentials.read(reference)
            guard saved.version == 1, saved.choice.sameBinding(as: choice), saved.choice.keychainReference == reference else { throw ModelAccessError.credentialMismatch }
            try saved.choice.validate()
            try validateSecret(saved.secret)
            selected = saved.choice.withReasoningEffort(choice.reasoningEffort); secret = saved.secret
            env = try trustedEnvironment()
        } else {
            let allowed = Set(["HOME", "PATH", "TMPDIR", "LANG", "SCAN_TO_MAKE_CLAUDE_PATH", "SCAN_TO_MAKE_CODEX_PATH", "SCAN_TO_MAKE_ANTIGRAVITY_PATH", "SCAN_TO_MAKE_CAPTURE_PYTHON"])
            env = base.filter { allowed.contains($0.key) }
            if choice.kind == .claudeCode || choice.kind == .codexCLI {
                for key in ["CODEX_HOME", "CLAUDE_CONFIG_DIR"] { env[key] = base[key] }
            }
        }
        switch selected.kind {
        case .none: env["SCAN_TO_MAKE_AI_ACCESS"] = "none"
        case .claudeCode: env["SCAN_TO_MAKE_AI_ACCESS"] = "claude-code"
        case .codexCLI: env["SCAN_TO_MAKE_AI_ACCESS"] = "codex-cli"
        case .antigravityCLI: env["SCAN_TO_MAKE_AI_ACCESS"] = "antigravity-cli"
        case .automatic: throw ModelAccessError.invalidChoice // Only the companion can resolve a preference.
        case let .api(provider, model, _):
            env["SCAN_TO_MAKE_AI_ACCESS"] = "api"; env["SCAN_TO_MAKE_AI_PROVIDER"] = provider.rawValue
            env["SCAN_TO_MAKE_AI_MODEL"] = model
        case let .endpoint(url, model, _):
            env["SCAN_TO_MAKE_AI_ACCESS"] = "endpoint"; env["SCAN_TO_MAKE_AI_ENDPOINT"] = url.absoluteString
            env["SCAN_TO_MAKE_AI_MODEL"] = model
        }
        if let effort = selected.reasoningEffort {
            env["SCAN_TO_MAKE_AI_EFFORT"] = effort.rawValue
        }
        if let secret {
            env["SCAN_TO_MAKE_AI_KEY_ENV"] = "SCAN_TO_MAKE_MODEL_KEY"
            env["SCAN_TO_MAKE_MODEL_KEY"] = secret
        }
        return env
    }
    static func validateSecret(_ secret: String) throws {
        guard !secret.isEmpty, secret.utf8.count <= 16384,
              !secret.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) }) else { throw ModelAccessError.invalidSecret }
    }
}
