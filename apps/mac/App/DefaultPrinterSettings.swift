import SwiftUI
import CounterpartKit
#if canImport(ControlKit)
import ControlKit
#endif

/// Settings → Printers → Default printer (#913), directly under the printers: the shared control, on this Mac's companion.
/// It is there whenever there is a choice to make, with an offline printer still choosable and a status-only one listed but not.
struct DefaultPrinterSettings: View {
    @ObservedObject var objects: ObjectsModel

    /// The printers as the control lists them; nil when this companion can't save a default, or there is nothing to choose.
    var picker: DefaultPrinterPicker? {
        let printers = (objects.printerCatalog?.destinations ?? []).map {
            DefaultPrinterPicker.Printer(id: $0.id, name: $0.name, detail: $0.address ?? $0.mcpName, statusOnly: $0.isMonitoring)
        }
        guard objects.capabilities?.defaultPrinter == true,
              DefaultPrinterPicker.isUseful(printers: printers, saved: objects.savedDefaultPrinter) else { return nil }
        return DefaultPrinterPicker(printers: printers, saved: objects.savedDefaultPrinter, change: objects.defaultPrinterChange) { id in
            Task { await objects.setDefaultPrinter(id) }
        }
    }

    var body: some View {
        if let picker { Section { picker } }
    }
}
