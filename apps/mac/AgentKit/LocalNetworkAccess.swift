import Foundation
import Network
import Combine
import dnssd

/// Gate the discovery operation to the foreground app, once per launch. A
/// background/login launch or lack of a LAN must not consume that attempt.
public struct LocalNetworkProbeGate {
    public private(set) var attempted = false
    public init() {}
    public mutating func begin(isForeground: Bool, hasLAN: Bool) -> Bool {
        guard isForeground, hasLAN, !attempted else { return false }
        attempted = true
        return true
    }
}

/// Ask macOS about the Bonjour service declared in Info.plist. A printer being
/// offline or a browse that finds nothing says nothing about local network access.
@MainActor public final class LocalNetworkAccess: ObservableObject {
    @Published public private(set) var denied = false
    private var gate = LocalNetworkProbeGate()
    private var browser: NWBrowser?
    private let monitor = NWPathMonitor()
    private var enabled = false
    public var hasAttempted: Bool { gate.attempted }
    public init() {}

    /// Called only after the app has ruled out App Translocation. Activation
    /// alone (including the move-to-Applications alert) cannot start a browse.
    public func observeNetwork(isForeground: @escaping @MainActor () -> Bool) {
        enabled = true
        monitor.pathUpdateHandler = { [weak self] _ in
            Task { @MainActor in
                self?.requestIfNeeded(isForeground:isForeground(), hasLAN:!NetworkAddresses.current().lan.isEmpty)
            }
        }
        monitor.start(queue:.main)
    }
    deinit { monitor.cancel(); browser?.cancel() }

    public func requestIfNeeded(isForeground: Bool, hasLAN: Bool, returning: Bool = false) {
        guard enabled, isForeground, hasLAN else { return }
        // Recheck on return from System Settings, even if the previous browse is still waiting.
        if returning, denied || browser == nil { gate = LocalNetworkProbeGate() }
        guard gate.begin(isForeground:isForeground, hasLAN:hasLAN) else { return }
        browser?.cancel()
        let probe = NWBrowser(for: .bonjour(type: "_scantomake._tcp", domain: "local."), using: .tcp)
        browser = probe
        probe.stateUpdateHandler = { [weak self, weak probe] state in
            Task { @MainActor in
                guard let self, let probe, self.browser === probe else { return }
                if let value = Self.deniedByPolicy(state) { self.denied = value }
            }
        }
        probe.start(queue:.main)
        DispatchQueue.main.asyncAfter(deadline:.now() + 60) { [weak self, weak probe] in
            guard let self, let probe, self.browser === probe else { return }
            self.browser = nil
            probe.cancel()
        }
    }

    /// Apple TN3179. Only an explicit policy refusal warrants the Settings notice.
    nonisolated static func deniedByPolicy(_ state: NWBrowser.State) -> Bool? {
        switch state {
        case .waiting(.dns(DNSServiceErrorType(kDNSServiceErr_PolicyDenied))), .failed(.dns(DNSServiceErrorType(kDNSServiceErr_PolicyDenied))): return true
        case .ready: return false
        default: return nil
        }
    }
}
