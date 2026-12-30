#if canImport(SwiftUI)
import SwiftUI

/// Shared by Filament Library on Mac, iPhone and iPad. Definitions and calculations come from the selected MCP.
public struct MaterialLabView: View {
    private let send: @MainActor (MaterialLabCommand) async throws -> MaterialLabReply
    private let destination: String?
    @Environment(\.dismiss) private var dismiss
    @State private var reply: MaterialLabReply?
    @State private var busy = false
    @State private var errorText: String?
    @State private var message: String?
    @State private var spoolID = ""
    @State private var partnerID = ""
    @State private var testID = ""
    @State private var source = ""
    @State private var conditions = ""
    @State private var readings = ""
    @State private var question = ""
    @State private var asked = ""
    @State private var askedSpool: String?
    @State private var askedPrinter: String?
    @State private var clarification = ""
    @State private var toolName = ""
    @State private var diameter = ""
    @State private var availability = "spare"
    @State private var renewal = false
    @State private var lookingUp = ""
    @State private var project = ""
    @State private var matching: [String: String] = [:]
    @State private var removing: MaterialLabReply.Record?

    public init(destination: String? = nil,
                send: @escaping @MainActor (MaterialLabCommand) async throws -> MaterialLabReply) {
        self.destination = destination
        self.send = send
    }

    public var body: some View {
        NavigationStack {
            Form {
                if let data = reply {
                    setup(data)
                    if data.enabled, !data.spools.isEmpty, !data.tests.isEmpty, data.destinationId != nil {
                        linkedSpool(data)
                        experiment(data)
                    }
                    if !data.records.isEmpty { history(data) }
                } else if busy {
                    ProgressView("Reading material evidence…")
                }
                if let errorText {
                    Section {
                        Label(errorText, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                        if reply == nil { Button("Retry") { request(.init("list", destinationId: destination)) } }
                    }
                }
            }
            .formStyle(.grouped)
            .disabled(busy)
            .navigationTitle("Material Lab")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.disabled(busy)
                }
                if busy { ToolbarItem(placement: .automatic) { ProgressView().controlSize(.small) } }
            }
        }
        #if os(macOS)
        .frame(minWidth: 540, idealWidth: 575, minHeight: 505, idealHeight: 660)
        #endif
        .interactiveDismissDisabled(busy)
        .task { if reply == nil { await perform(.init("list", destinationId: destination)) } }
        .confirmationDialog("Remove measurement?", isPresented: Binding(get: { removing != nil },
            set: { if !$0 { removing = nil } }), presenting: removing) { item in
            Button("Remove", role: .destructive) {
                var command = MaterialLabCommand("remove", destinationId: reply?.destinationId)
                command.id = item.id
                request(command)
            }
            Button("Cancel", role: .cancel) {}
        } message: { item in Text(item.title + " · " + item.spool) }
    }

    @ViewBuilder private func setup(_ data: MaterialLabReply) -> some View {
        Section {
            if !data.destinations.isEmpty {
                Picker("Printer", selection: Binding(get: { data.destinationId ?? "" }, set: { id in
                    request(.init("list", destinationId: id))
                })) {
                    if data.destinationId == nil { Text("Choose a printer").tag("") }
                    ForEach(data.destinations) { Text($0.name).tag($0.id) }
                }
            }
            if data.spools.isEmpty {
                Text("Add a spool in Filament Library to see estimates and make test prints.")
            } else {
                Picker("Filament", selection: $spoolID) {
                    ForEach(data.spools) { Text($0.label).tag($0.id) }
                }
                .onChange(of: spoolID) {
                    asked = ""
                    clarification = ""
                    resetTest()
                    lookingUp = ""
                    partnerID = data.spools.first { $0.id != spoolID }?.id ?? ""
                }
                if let estimate = data.spools.first(where: { $0.id == spoolID })?.estimate {
                    Label(estimate, systemImage: "chart.bar.xaxis").font(.callout).foregroundStyle(.secondary)
                }
            }
            if let text = data.notice { Text(text).foregroundStyle(.secondary) }
        } header: { Text("Best available estimate") }
        if data.printerToken != nil {
            engineering(data)
            tooling(data)
        }
        Section {
            Toggle("Engineering measurements", isOn: Binding(get: { data.enabled }, set: { value in
                var command = MaterialLabCommand("enable", destinationId: data.destinationId)
                command.enabled = value
                request(command)
            })).accessibilityIdentifier("lab-enable")
        } footer: {
            Text(data.enabled
                ? "Designs use saved readings for this printer, spool and matching conditions. Turning this off keeps the history."
                : "Estimates work without a test. Turn this on to print a specimen and record instrument readings.")
        }
    }

    private func ask(_ data: MaterialLabReply, clarification: String? = nil) {
        var command = MaterialLabCommand("ask", destinationId: data.destinationId)
        command.printerToken = data.printerToken
        command.question = question
        command.token = spoolID.isEmpty ? nil : spoolID
        if let clarification {
            command.followUp = data.answer?.followUp
            command.history = data.answer?.history
            command.reply = clarification
        }
        request(command)
    }

    private func engineering(_ data: MaterialLabReply) -> some View {
        Section {
            TextField("Describe the part, load or finish", text: $question, axis: .vertical)
                .lineLimit(2...6)
                .onChange(of: question) {
                    asked = ""
                    clarification = ""
                }
            Button("Ask about this setup", systemImage: "text.bubble") { ask(data) }
                .disabled(question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || question.utf16.count > 5000)
            if let result = data.answer, !asked.isEmpty, asked == question, askedPrinter == data.printerToken,
               (askedSpool ?? "") == spoolID {
                Text(result.answer).textSelection(.enabled)
                if !result.assumptions.isEmpty {
                    Text(result.assumptions).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if result.calculations.isEmpty {
                    Text("Model reply without a recorded calculation").font(.caption).foregroundStyle(.secondary)
                } else {
                    DisclosureGroup("Engine results (\(result.calculations.count))") {
                        ForEach(result.calculations.indices, id: \.self) { index in
                            let row = result.calculations[index]
                            DisclosureGroup(row.title) {
                                Text(row.detail).font(.caption.monospaced()).textSelection(.enabled)
                            }
                        }
                    }
                }
                if !result.followUp.isEmpty {
                    Text(result.followUp).font(.headline)
                    ForEach(result.choices, id: \.self) { choice in
                        Button(choice) { ask(data, clarification: choice) }.buttonStyle(.bordered)
                    }
                    TextField("Your own answer", text: $clarification, axis: .vertical)
                    Button("Continue") { ask(data, clarification: clarification) }
                        .disabled(clarification.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || clarification.utf16.count > 1200)
                }
            }
        } header: {
            Text("Engineering question")
        } footer: {
            Text("Compare an existing design or check a material with your chosen AI. No project or test print required.")
        }
    }

    private func tooling(_ data: MaterialLabReply) -> some View {
        let name = toolName.trimmingCharacters(in: .whitespacesAndNewlines)
        let size = Double(diameter.replacingOccurrences(of: ",", with: "."))
        let valid = diameter.isEmpty || (size.map { (0.01...10).contains($0) } ?? false)
        return Section {
            DisclosureGroup("Nozzles and toolheads") {
                Text("Add what this printer can’t report. A spare is considered only when a swap could help.")
                    .font(.callout).foregroundStyle(.secondary)
                ForEach(data.tools ?? []) { tool in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(tool.label)
                            Text([tool.diameterMm.map { $0.formatted() + " mm" },
                                  tool.availability == "installed" ? "Installed" : "Spare"]
                                .compactMap { $0 }.joined(separator: " · "))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("Remove", role: .destructive) {
                            var command = MaterialLabCommand("removeTool", destinationId: data.destinationId)
                            command.id = tool.id
                            command.printerToken = data.printerToken
                            request(command)
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Remove \(tool.label)")
                    }
                }
                TextField("Tool name, type or dock", text: $toolName)
                TextField("Diameter in mm (optional)", text: $diameter)
                Picker("Availability", selection: $availability) {
                    Text("Spare").tag("spare")
                    Text("Installed").tag("installed")
                }.pickerStyle(.segmented)
                Button("Add tool") {
                    var command = MaterialLabCommand("addTool", destinationId: data.destinationId)
                    command.label = name
                    command.diameterMm = size
                    command.availability = availability
                    command.printerToken = data.printerToken
                    request(command)
                }.disabled(!valid || name.isEmpty || name.utf16.count > 96)
            }
        }
    }

    @ViewBuilder private func experiment(_ data: MaterialLabReply) -> some View {
        if let test = data.tests.first(where: { $0.id == testID }) {
            let valid = !spoolID.isEmpty && (!test.paired || (!partnerID.isEmpty && spoolID != partnerID))
            Section {
                Picker("What to measure", selection: $testID) {
                    ForEach(data.tests) { item in
                        Text(item.title + (item.precision ? " · Advanced" : "")).tag(item.id)
                    }
                }.onChange(of: testID) { resetTest() }
                if test.paired {
                    if data.spools.count < 2 {
                        Text("Add a second spool in Filament Library for this test.")
                    } else {
                        Picker("Second filament", selection: $partnerID) {
                            ForEach(data.spools.filter { $0.id != spoolID }) { Text($0.label).tag($0.id) }
                        }.onChange(of: partnerID) { resetTest() }
                    }
                }
                Label(test.instrument, systemImage: "ruler").font(.headline)
                Text(test.instructions).font(.callout).fixedSize(horizontal: false, vertical: true)
                Button("Create Test Project", systemImage: "cube") { submit("project", test) }
                    .disabled(!valid).accessibilityIdentifier("lab-create-project")
                if let message { Label(message, systemImage: "checkmark.circle").foregroundStyle(.secondary) }
            } header: { Text("Test specimen") } footer: {
                Text("Review the model in Projects. Print when ready, or use an existing matching specimen.")
            }
            Section {
                origin(data, test)
                TextField("Instrument and resolution", text: $source)
                TextField("Lot and test conditions", text: $conditions, axis: .vertical)
                    .lineLimit(2...5)
                matchingFields(test)
                Text(test.columns.joined(separator: ", ")).font(.headline)
                Text("Enter at least \(test.minRows) rows. Use a decimal point, commas between columns and a new line per reading.")
                    .font(.caption).foregroundStyle(.secondary)
                TextEditor(text: $readings).font(.body.monospaced()).frame(minHeight: 96)
                    .autocorrectionDisabled().accessibilityLabel("Instrument readings")
                Button("Save Measurements", systemImage: "checkmark.circle") { submit("record", test) }
                    .disabled(!valid || source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                              conditions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                              readings.split(whereSeparator: \.isNewline).count < test.minRows ||
                              readings.utf8.count > 8192 || source.utf16.count > 128 || conditions.utf16.count > 240)
                    .accessibilityIdentifier("lab-save")
            } header: { Text("Readings") }
        }
    }

    private func resetTest() {
        matching = [:]
        project = ""
        source = ""
        readings = ""
        conditions = ""
        message = nil
    }

    private func feedAction(_ action: String, _ data: MaterialLabReply, feed: String? = nil) {
        guard !spoolID.isEmpty else { return }
        var command = MaterialLabCommand(action, destinationId: data.destinationId)
        command.printerToken = data.printerToken
        if action != "feeds" { command.token = spoolID }
        command.feedToken = feed
        lookingUp = action == "feeds" ? spoolID : ""
        request(command)
    }

    @ViewBuilder private func linkedSpool(_ data: MaterialLabReply) -> some View {
        if let selected = data.spools.first(where: { $0.id == spoolID }), data.printerToken != nil {
            Section {
                DisclosureGroup("Spool identity") {
                    if let linked = selected.linkedFeed {
                        Label(linked, systemImage: "link")
                        Text("Tagged rolls follow this feed. For manual links, relink after swapping rolls or restarting the companion. An identical replacement can’t be detected.")
                            .font(.caption).foregroundStyle(.secondary)
                        Button("Unlink") { feedAction("unlink", data) }
                    } else {
                        Button("Link loaded spool") { feedAction("feeds", data) }
                        if lookingUp == spoolID, let feeds = data.feeds {
                            if feeds.isEmpty {
                                Text("No identified spools on this printer. Measurements stay with the library spool.")
                                    .font(.callout).foregroundStyle(.secondary)
                            }
                            ForEach(feeds) { item in
                                Button(item.label) { feedAction("link", data, feed: item.feedToken) }
                            }
                        }
                    }
                    Button("Start new spool") { renewal = true }
                        .confirmationDialog("Start a new spool?", isPresented: $renewal) {
                            Button("Start new spool", role: .destructive) { feedAction("renew", data) }
                            Button("Cancel", role: .cancel) {}
                        } message: {
                            Text("This removes links for this library spool and stops using its earlier measurements. Your history is preserved.")
                        }
                }
            }
        }
    }

    @ViewBuilder private func origin(_ data: MaterialLabReply, _ test: MaterialLabReply.Specimen) -> some View {
        let candidates = (data.specimens ?? []).filter {
            $0.test == test.id && $0.token == spoolID && $0.partnerToken == (test.paired ? partnerID : nil)
        }
        if !candidates.isEmpty {
            Picker("Specimen", selection: Binding(get: { project }, set: { selection in
                project = selection
                matching = candidates.first(where: { $0.id == selection })?.setup ?? [:]
            })) {
                Text("Other matching specimen").tag("")
                ForEach(candidates) { row in
                    Text(row.title + " · " + String(row.createdAt.prefix(16)).replacingOccurrences(of: "T", with: " ") + " UTC")
                        .tag(row.id)
                }
            }
            if !project.isEmpty {
                Text("Confirm how you actually printed it. A project records the intended setup.")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private func matchingFields(_ test: MaterialLabReply.Specimen) -> some View {
        if let fields = test.setupFields, !fields.isEmpty {
            DisclosureGroup("Match future designs") {
                Text("Complete the setup for automatic use under matching conditions. Partial records stay in history.")
                    .font(.caption).foregroundStyle(.secondary)
                ForEach(fields) { field in
                    let value = Binding(get: { matching[field.id] ?? field.preset ?? "" },
                                        set: { matching[field.id] = $0 })
                    if let choices = field.options {
                        Picker(field.label, selection: value) {
                            Text("Unknown").tag("")
                            ForEach(choices, id: \.self) { Text($0).tag($0) }
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(field.label).font(.caption).foregroundStyle(.secondary)
                            TextField(field.label, text: value, prompt: Text(field.example ?? "Unknown"))
                                .labelsHidden().autocorrectionDisabled()
                                .accessibilityLabel(field.label)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private func recordSetup(_ item: MaterialLabReply.Record, _ data: MaterialLabReply) -> some View {
        if let note = item.scopeNote { Text(note).foregroundStyle(.secondary) }
        if let geometry = item.geometry { Text(geometry).font(.callout) }
        if let regime = item.regime { Text(regime).font(.callout) }
        if let setup = item.setup {
            let fields = data.tests.first(where: { $0.id == item.test })?.setupFields ?? []
            ForEach(setup.keys.sorted(), id: \.self) { key in
                LabeledContent(fields.first(where: { $0.id == key })?.label ?? key, value: setup[key] ?? "")
                    .font(.callout)
            }
        }
    }

    private func history(_ data: MaterialLabReply) -> some View {
        Section("Saved measurements") {
            ForEach(data.records) { item in
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 7) {
                        Text(item.printer + " · " + item.spool)
                        if let partner = item.partner { Text(partner) }
                        recordSetup(item, data)
                        Text(item.source + " · " + item.conditions)
                        Text(String(item.recordedAt.prefix(10)) + " · \(item.count) readings")
                        Text(item.readings).font(.callout.monospaced()).textSelection(.enabled)
                        Button("Remove Measurement", role: .destructive) { removing = item }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.title + (item.reusable == false ? " · History only" :
                            item.active ? " · Available for matching setups" : " · Inactive")).font(.headline)
                        Text(item.summary).font(.callout).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    private func submit(_ action: String, _ test: MaterialLabReply.Specimen) {
        var command = MaterialLabCommand(action, destinationId: reply?.destinationId)
        command.token = spoolID
        command.test = test.id
        if test.paired { command.partnerToken = partnerID }
        if action == "record" {
            command.source = source
            command.conditions = conditions
            command.readings = readings
            if !project.isEmpty { command.projectId = project }
            if let fields = test.setupFields {
                var setup = [String: String]()
                for field in fields {
                    let value = (matching[field.id] ?? field.preset ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !value.isEmpty { setup[field.id] = value }
                }
                if !setup.isEmpty { command.setup = setup }
            }
        }
        request(command)
    }

    private func request(_ command: MaterialLabCommand) {
        Task { await perform(command) }
    }

    @MainActor private func perform(_ command: MaterialLabCommand) async {
        guard !busy else { return }
        busy = true
        errorText = nil
        message = nil
        defer { busy = false }
        do {
            let data = try await send(command)
            guard !Task.isCancelled else { return }
            if command.action == "addTool" || reply?.printerToken != data.printerToken {
                toolName = ""
                diameter = ""
                availability = "spare"
            }
            asked = command.question ?? ""
            askedSpool = command.token
            askedPrinter = command.printerToken
            clarification = ""
            if data.printerToken != reply?.printerToken || data.destinationId != reply?.destinationId ||
                data.enabled != reply?.enabled || command.action == "renew" {
                lookingUp = ""
                resetTest()
            } else if !project.isEmpty && data.specimens?.contains(where: { $0.id == project }) != true {
                project = ""
                matching = [:]
            }
            if command.action == "renew", let index = reply?.spools.firstIndex(where: { $0.id == spoolID }),
               data.spools.indices.contains(index) { spoolID = data.spools[index].id }
            reply = data
            if !data.spools.contains(where: { $0.id == spoolID }) { spoolID = data.spools.first?.id ?? "" }
            if !data.spools.contains(where: { $0.id == partnerID && $0.id != spoolID }) {
                partnerID = data.spools.first { $0.id != spoolID }?.id ?? ""
            }
            if !data.tests.contains(where: { $0.id == testID }) { testID = data.tests.first?.id ?? "" }
            if command.action == "record" {
                readings = ""
                message = data.records.first?.summary
            } else if let title = data.projectTitle {
                message = "\(title) is ready in Projects."
            }
        } catch {
            if !Task.isCancelled { errorText = error.localizedDescription }
        }
    }
}

#if DEBUG
#Preview("Material estimates") {
    MaterialLabView { _ in
        MaterialLabReply(enabled: false, destinations: [.init(id: "demo", name: "Workshop")], destinationId: "demo",
            spools: [.init(token: "example", label: "Example spool", estimate: "Example published range")],
            tests: [], records: [], notice: nil, projectId: nil, projectTitle: nil)
    }
}
#Preview("No printer") {
    MaterialLabView { _ in
        MaterialLabReply(enabled: false, destinations: [], destinationId: nil, spools: [], tests: [], records: [],
            notice: "Choose a configured printer.", projectId: nil, projectTitle: nil)
    }
}
#endif
#endif
