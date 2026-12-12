// Headless Mac model and socket benchmark. No NSApplication or live installation.
import Foundation
import Combine
import CounterpartKit

@main enum Refresh {
    @MainActor static func main() async throws {
        let args = CommandLine.arguments
        let source = SocketObjects(path: args[1])
        let control = try ControlClient(socketPath: args[1])
        let model = ObjectsModel(companion: source)
        var changes = 0
        let subscription = model.objectWillChange.sink { changes += 1 }
        defer { subscription.cancel() }
        while let line = readLine() {
            let initial = changes, start = DispatchTime.now().uptimeNanoseconds, cpu = clock()
            let projects: [Project]
            if line == "hidden" {
                model.setVisible(false)
                precondition(!model.isPolling)
                let page = try await control.waitForEvents(after: 0, timeoutMs: 1000)
                precondition(page.events.isEmpty)
                projects = model.objects
            } else if line == "relay" {
                let read = model.startRead()
                let (list, extras) = try await control.objectsAndExtras()
                model.apply(read: read, list, extras)
                projects = list
            } else {
                _ = await model.refresh()
                precondition(model.availability == .ready)
                projects = model.objects
            }
            let elapsed = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
            let used = 1000 * Double(clock() - cpu) / Double(CLOCKS_PER_SEC)
            var info = rusage()
            getrusage(RUSAGE_SELF, &info)
            let sample = projects.first(where: { $0.title?.hasPrefix("Sample ") == true })
            let response: [String: Any] = ["wall": elapsed, "cpu": used, "rssPeak": info.ru_maxrss,
                "changes": changes - initial, "projects": projects.count,
                "sample": sample?.title ?? "", "progress": sample?.print?.printerStatus?.percent ?? -1]
            FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: response) + Data([10]))
        }
    }
}
