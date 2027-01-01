import Foundation
import ServiceManagement
import AgentKit

struct Installation {
    let bundle: Bundle
    var variant: String { bundle.object(forInfoDictionaryKey: "STMVariant") as? String ?? "" }
    var label: String { "com.scantomake.mac\(variant).companion" }
    var state: URL {
        for plist in [legacy,legacy.appendingPathExtension("pre-app")] {
            if let previous = try? LegacyInstallation(plist:plist) { return previous.state }
        }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Scan to Make\(variant)")
    }
    var resources: URL { bundle.resourceURL! }
    var node: URL { resources.appendingPathComponent("Payload/node/bin/node") }
    var script: URL { resources.appendingPathComponent("agent.mjs") }
    var marker: URL { state.appendingPathComponent("app-agent-enabled") }
    var legacy: URL { FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents/\(variant.isEmpty ? "org.scantomake.companion" : label + ".legacy").plist") }
    var service: SMAppService { .agent(plistName: "\(label).plist") }
    func arguments(_ mode: String, extra: [String] = []) -> [String] { [script.path, mode] + extra }
    var environment: [String: String] { ["HOME": FileManager.default.homeDirectoryForCurrentUser.path,"PATH":"/usr/bin:/bin","STM_STATE":state.path, "STM_TEST_PORT":variant.isEmpty ? "9077" : "19077"] }
}

struct RegisteredAgent: AgentService {
    let service: SMAppService
    var enabled: Bool { service.status == .enabled }
    func register() throws {
        if service.status == .requiresApproval { throw AgentError.approvalRequired }
        if service.status != .enabled { try service.register() }
    }
    func unregister() throws { try service.unregister() }
}

/// Never include captured output or arguments in errors (pairing output is secret).
func command(_ executable: URL, _ args: [String], environment: [String: String]? = nil, input: Data? = nil) throws -> Data {
    let task = Process()
    let output = Pipe()
    task.executableURL = executable
    task.arguments = args
    task.environment = environment
    task.standardOutput = output
    task.standardError = FileHandle.nullDevice
    let inputPipe = input == nil ? nil : Pipe()
    task.standardInput = inputPipe?.fileHandleForReading ?? FileHandle.nullDevice
    try task.run()
    let timeout = DispatchWorkItem { if task.isRunning { task.terminate() } }
    DispatchQueue.global().asyncAfter(deadline: .now() + 20, execute: timeout)
    defer {
        timeout.cancel()
        try? inputPipe?.fileHandleForWriting.close()
        if task.isRunning { task.terminate() }
    }
    if let input, let inputPipe {
        try inputPipe.fileHandleForWriting.write(contentsOf:input)
        try inputPipe.fileHandleForWriting.close()
    }
    let data = output.fileHandleForReading.readDataToEndOfFile()
    task.waitUntilExit()
    guard task.terminationStatus == 0 else { throw AgentError.commandFailed }
    return data
}

func launchAgent(_ installation: Installation) -> Never {
    umask(0o077)
    // Keep the signed app executable alive as the responsible code and supervise
    // Node as its child, rather than replacing the app process with Node.
    let child = Process()
    child.executableURL = installation.node
    child.arguments = installation.arguments("serve", extra:["--owner-pipe"])
    child.environment = installation.environment
    child.environment?["SCAN_TO_MAKE_MODEL_WORKER"] = installation.bundle.executableURL?.path
    // #850: which app launched it, so an app replaced by hand can tell its companion is still the old one (status.get).
    child.environment?["SCAN_TO_MAKE_APP_BUILD"] = installation.bundle.object(forInfoDictionaryKey:"CFBundleVersion") as? String
    child.environment?["SCAN_TO_MAKE_APP_PAYLOAD"] = installation.resources.appendingPathComponent("Payload").path
    // Foundation closes the parent's read end at launch. Node sees EOF
    // even if the supervisor dies without a chance to forward a signal.
    let lifetime = Pipe()
    child.standardInput = lifetime
    // The companion's own log lines (refused control requests, refused print controls) land in the files Settings and
    // Diagnostics show. previously they went to /dev/null, so a refusal was invisible.
    child.standardOutput = companionLog(installation.state, "companion.log")
    child.standardError = companionLog(installation.state, "companion-error.log")
    child.terminationHandler = { process in exit(process.terminationStatus) }
    var sources: [DispatchSourceSignal] = []
    for number in [SIGTERM,SIGINT] {
        signal(number,SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal:number,queue:.main)
        source.setEventHandler { if child.isRunning { kill(child.processIdentifier,number) } }
        source.resume(); sources.append(source)
    }
    do { try child.run() } catch { exit(1) }
    // The child has its own copies. Do not pin two extra log descriptors.
    for case let log as FileHandle in [child.standardOutput, child.standardError] where log !== FileHandle.nullDevice {
        try? log.close()
    }
    withExtendedLifetime((sources, lifetime)) { RunLoop.main.run() }
    exit(1)
}

/// A private log in the state folder's `logs/`, appended to; past 5 MB it starts again, so it never grows without bound.
func companionLog(_ state: URL, _ name: String) -> FileHandle {
    let folder = state.appendingPathComponent("logs")
    let file = folder.appendingPathComponent(name)
    let fm = FileManager.default
    try? fm.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    // Two supervisors can briefly overlap during a restart. Append on every
    // write, even if the other one truncated the old log since launch.
    let fd = Darwin.open(file.path, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0o600)
    guard fd >= 0 else { return FileHandle.nullDevice }
    var info = stat()
    guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1 else {
        Darwin.close(fd)
        return FileHandle.nullDevice
    }
    if info.st_size > 5 * 1024 * 1024 { _ = ftruncate(fd, 0) }
    return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
}

/// Headless signed entry point; it does not initialize SwiftUI or open windows.
/// The secret exists only in this short-lived helper and the worker it spawns.
func launchModelWorker(_ installation: Installation) -> Never {
    umask(0o077)
    do {
        let args = Array(CommandLine.arguments.dropFirst(2))
        guard let mode = args.first, ["check", "project"].contains(mode), mode != "check" || args.count == 1 else { exit(2) }
        var input = Data()
        while let chunk = try FileHandle.standardInput.read(upToCount: 4096), !chunk.isEmpty {
            input.append(chunk)
            guard input.count <= 65536 else { exit(2) }
        }
        let choice = try JSONDecoder().decode(ModelAccessChoice.self, from: input)
        var environment = try ModelWorkerEnvironment.make(choice: choice, base: ProcessInfo.processInfo.environment, credentials: ModelKeychain())
        if choice.keychainReference != nil {
            // An app-owned path, never a value supplied by the helper caller.
            environment["SCAN_TO_MAKE_CAPTURE_PYTHON"] = installation.resources.appendingPathComponent("Payload/python/bin/python3").path
        }
        let arguments = [installation.node.path, installation.resources.appendingPathComponent("Payload/source/services/companion/dist/ai-tweak-cli.js").path] + args
        let null = open("/dev/null", O_RDWR)
        guard null >= 0, dup2(null, STDIN_FILENO) >= 0, dup2(null, STDERR_FILENO) >= 0 else { exit(2) }
        if null > STDERR_FILENO { close(null) }
        var argv = arguments.map { strdup($0) } + [nil]
        var envp = environment.map { strdup($0.key + "=" + $0.value) } + [nil]
        defer { for value in argv + envp { free(value) } }
        // Replace this process: Foundation.Process would create a second process
        // group, outside the companion's cancellation/SIGKILL target.
        installation.node.path.withCString { executable in
            argv.withUnsafeMutableBufferPointer { arguments in
                envp.withUnsafeMutableBufferPointer { environment in
                    _ = execve(executable, arguments.baseAddress!, environment.baseAddress!)
                }
            }
        }
    } catch {
        // Never include Keychain errors, input metadata, keys or provider output.
    }
    exit(2)
}

/// Headless signed credential helper invoked by the companion for phone-submitted API keys.
/// Secrets cross stdin only and are never echoed to stdout, stderr, or disk.
func handleModelCredentials() -> Never {
    umask(0o077)
    struct StoreInput: Decodable { let choice: ModelAccessChoice; let secret: String }
    struct StoreOutput: Encodable { let choice: ModelAccessChoice }
    struct RemoveInput: Decodable { let reference: UUID }
    struct RemoveOutput: Encodable { let removed: Bool }
    func fail(_ message: String) -> Never {
        fputs(message + "\n", stderr)
        exit(1)
    }
    do {
        let args = Array(CommandLine.arguments.dropFirst(2))
        guard args.count == 1, let action = args.first, ["store", "remove"].contains(action) else {
            fail("Invalid credential request.")
        }
        var input = Data()
        while let chunk = try FileHandle.standardInput.read(upToCount: 4096), !chunk.isEmpty {
            input.append(chunk)
            guard input.count <= 65536 else { fail("The request is too large.") }
        }
        let keychain = ModelKeychain()
        if action == "store" {
            let req = try JSONDecoder().decode(StoreInput.self, from: input)
            let reference = UUID()
            let bound: ModelAccessChoice
            switch req.choice.kind {
            case let .api(provider, model, _):
                bound = .api(provider: provider, model: model, keychainRef: reference, reasoningEffort: req.choice.reasoningEffort)
            case let .endpoint(url, model, _):
                bound = .endpoint(url: url, model: model, keychainRef: reference, reasoningEffort: req.choice.reasoningEffort)
            default:
                fail("Only API and endpoint choices take a saved key.")
            }
            try keychain.save(req.secret, for: bound)
            let encoded = try JSONEncoder().encode(StoreOutput(choice: bound))
            FileHandle.standardOutput.write(encoded)
            FileHandle.standardOutput.write(Data("\n".utf8))
            exit(0)
        } else {
            let req = try JSONDecoder().decode(RemoveInput.self, from: input)
            try keychain.remove(req.reference)
            let encoded = try JSONEncoder().encode(RemoveOutput(removed: true))
            FileHandle.standardOutput.write(encoded)
            FileHandle.standardOutput.write(Data("\n".utf8))
            exit(0)
        }
    } catch let error as ModelAccessError {
        switch error {
        case .invalidSecret: fail("That key doesn't look right.")
        case .invalidChoice: fail("Check the model name and provider.")
        case .credentialLocked: fail("Unlock your Mac's keychain, then try again.")
        default: fail("Couldn't save the key in your Mac's keychain.")
        }
    } catch {
        fail("Couldn't save the key in your Mac's keychain.")
    }
}
