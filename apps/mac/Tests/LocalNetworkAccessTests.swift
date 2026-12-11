import XCTest
import Network
import dnssd
@testable import AgentKit

final class LocalNetworkAccessTests: XCTestCase {
    @MainActor func testActivationBeforeLaunchCheckCannotStartDiscovery() {
        let access = LocalNetworkAccess()
        access.requestIfNeeded(isForeground:true, hasLAN:true, returning:true)
        XCTAssertFalse(access.hasAttempted)
    }

    func testOnlyPolicyDenialSendsSomeoneToSettings() {
        XCTAssertEqual(LocalNetworkAccess.deniedByPolicy(.waiting(.dns(DNSServiceErrorType(kDNSServiceErr_PolicyDenied)))), true)
        XCTAssertEqual(LocalNetworkAccess.deniedByPolicy(.failed(.dns(DNSServiceErrorType(kDNSServiceErr_PolicyDenied)))), true)
        XCTAssertEqual(LocalNetworkAccess.deniedByPolicy(.ready), false)
        XCTAssertNil(LocalNetworkAccess.deniedByPolicy(.waiting(.posix(.ENETDOWN))))
        XCTAssertNil(LocalNetworkAccess.deniedByPolicy(.failed(.dns(DNSServiceErrorType(kDNSServiceErr_Timeout)))))
        XCTAssertNil(LocalNetworkAccess.deniedByPolicy(.cancelled))
    }

    func testBackgroundAndOfflineLaunchDoNotConsumeForegroundAttempt() {
        var gate = LocalNetworkProbeGate()
        XCTAssertFalse(gate.begin(isForeground:false,hasLAN:true))
        XCTAssertFalse(gate.begin(isForeground:true,hasLAN:false))
        XCTAssertTrue(gate.begin(isForeground:true,hasLAN:true))
        XCTAssertFalse(gate.begin(isForeground:true,hasLAN:true))
        XCTAssertFalse(gate.begin(isForeground:false,hasLAN:true))
    }
}
