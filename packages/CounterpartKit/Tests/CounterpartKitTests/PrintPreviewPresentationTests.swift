import XCTest
@testable import CounterpartKit

final class PrintPreviewPresentationTests: XCTestCase {
    func testSpoolChipCaptionsAreConciseAndNeverShowTruncatedNozzleStrings() {
        let blueGray = PrinterFilament(slot: 28, colour: "#6B7385FF", material: "PLA", name: "Blue Gray PLA Basic",
                                       filamentId: "GFA00", destinationId: "h3c", label: "AMS-3H 1 · 0.4 mm Standard", feed: "ams")
        XCTAssertEqual(blueGray.chipSlotMaterial, "1 · PLA")
        XCTAssertEqual(blueGray.chipColorName, "Blue Gray")
        XCTAssertFalse(blueGray.chipSlotMaterial.contains("0.4 mm"))
        XCTAssertFalse(blueGray.chipSlotMaterial.contains("AMS-3H"))
        XCTAssertTrue(blueGray.title.contains("AMS-3H 1 · 0.4 mm Standard"), "wide selected header keeps full details")

        let pink = PrinterFilament(slot: 34, colour: "#F48FB180", material: "PETG", name: "Translucent Pink PETG Translucent",
                                   filamentId: "GFG01", destinationId: "h3c", label: "AMS-3H 7 · 0.6 mm High Flow", feed: "ams")
        XCTAssertEqual(pink.chipSlotMaterial, "7 · PETG")
        XCTAssertEqual(pink.chipColorName, "Pink")

        let clear = PrinterFilament(slot: 32, colour: "#00000000", material: "PETG", name: "Clear PETG Translucent",
                                    filamentId: "GFG01", destinationId: "h3c", label: "AMS-3H 5 · 0.4 mm Standard", feed: "ams")
        XCTAssertEqual(clear.chipSlotMaterial, "5 · PETG")
        XCTAssertEqual(clear.chipColorName, "Clear")

        let external = PrinterFilament(slot: 248, colour: "#7C4F35FF", material: "TPU", name: "Brown TPU 85A",
                                       filamentId: "GFU00", destinationId: "h3c", label: "8-Ext", feed: "external")
        XCTAssertEqual(external.chipSlotMaterial, "8-Ext · TPU")
        XCTAssertEqual(external.chipColorName, "Brown")

        let classic = PrinterFilament(slot: 1, colour: "#FAC71A", material: "PLA", name: "Sunflower Yellow PLA Basic",
                                      filamentId: "GFA00", destinationId: "p1s", label: "A2", feed: "ams")
        XCTAssertEqual(classic.chipSlotMaterial, "A2 · PLA")
        XCTAssertEqual(classic.chipColorName, "Sunflower Yellow")

        let plainExt = PrinterFilament(slot: 254, colour: "#C1272D", material: "PLA", name: "Bambu Red PLA Matte #C1272D",
                                       filamentId: "GFA00", destinationId: "p1s", label: "External", feed: "external")
        XCTAssertEqual(plainExt.chipSlotMaterial, "Ext · PLA")
        XCTAssertEqual(plainExt.chipColorName, "Red")
    }

    func testCopiesDisplayAlwaysShowsNumericCountNeverFromPrinterProfile() {
        XCTAssertEqual(PrintPreviewPresentation.copiesDisplay(nil), "1")
        XCTAssertEqual(PrintPreviewPresentation.copiesDisplay(0), "1")
        XCTAssertEqual(PrintPreviewPresentation.copiesDisplay(1), "1")
        XCTAssertEqual(PrintPreviewPresentation.copiesDisplay(4), "4")
        XCTAssertFalse(PrintPreviewPresentation.copiesDisplay(nil).localizedCaseInsensitiveContains("profile"))
    }

    func testInstantSingleAndMultiPartStageTintsUpdateImmediatelyWithoutWaitingForSlice() {
        let blueTint = PrintPreviewPresentation.singleTint(chosenColour: "#6B7385FF", chosenOpacity: .opaque)
        let yellowTint = PrintPreviewPresentation.singleTint(chosenColour: "#FAC71AFF", chosenOpacity: .opaque)
        let translucentTint = PrintPreviewPresentation.singleTint(chosenColour: "#F48FB180", chosenOpacity: .translucent)
        let clearTint = PrintPreviewPresentation.singleTint(chosenColour: "#00000000", chosenOpacity: .clear)

        XCTAssertEqual(blueTint?.hex, "#6B7385")
        XCTAssertEqual(blueTint?.alpha, 1.0)
        XCTAssertEqual(yellowTint?.hex, "#FAC71A")
        XCTAssertNotEqual(blueTint?.token, yellowTint?.token)
        XCTAssertEqual(translucentTint?.alpha, 0.58)
        XCTAssertEqual(clearTint?.hex, "#DCE6F2", "clear filament renders as visible frosted crystal, not invisible black")
        XCTAssertEqual(clearTint?.alpha, 0.28)

        let parts = [
            Project.ResultPart(id: "body", name: "Body", colour: "#141414", mesh: "parts/body.stl"),
            Project.ResultPart(id: "accent", name: "Accent", colour: "#FAC71A", mesh: "parts/accent.stl"),
        ]
        let filaments = [
            ModelColourFilament(index: 1, name: "Body", colour: "#141414", material: "PLA"),
            ModelColourFilament(index: 2, name: "Accent", colour: "#FAC71A", material: "PLA"),
        ]
        let initial = PrintPreviewPresentation.partTints(
            parts: parts,
            filaments: filaments,
            chosenByFilamentIndex: [1: ("#141414", .opaque), 2: ("#FAC71A", .opaque)]
        )
        let swapped = PrintPreviewPresentation.partTints(
            parts: parts,
            filaments: filaments,
            chosenByFilamentIndex: [1: ("#2E6FBB", .opaque), 2: ("#F48FB180", .translucent)]
        )
        XCTAssertEqual(initial.count, 2)
        XCTAssertEqual(swapped.count, 2)
        XCTAssertEqual(swapped[0]?.hex, "#2E6FBB")
        XCTAssertEqual(swapped[1]?.alpha, 0.58)
        XCTAssertNotEqual(initial[0], swapped[0])
    }

    func testPlateGroupDisplayUsesActualLoadedSpoolsWhenAvailable() {
        let loaded = [
            PrinterFilament(slot: 28, colour: "#6B7385FF", material: "PLA", name: "Blue Gray PLA Basic",
                            filamentId: "GFA00", destinationId: "h3c", label: "AMS-3H 1 · 0.4 mm Standard", feed: "ams"),
            PrinterFilament(slot: 29, colour: "#FAC71AFF", material: "PLA", name: "Sunflower Yellow PLA Basic",
                            filamentId: "GFA00", destinationId: "h3c", label: "AMS-3H 2 · 0.4 mm Standard", feed: "ams"),
        ]
        let first = PrintPreviewPresentation.plateGroupDisplay(group: 1, loaded: loaded)
        XCTAssertEqual(first.title, "1 · Blue Gray")
        XCTAssertEqual(first.spool?.slot, 28)

        let second = PrintPreviewPresentation.plateGroupDisplay(group: 2, loaded: loaded)
        XCTAssertEqual(second.title, "2 · Sunflower Yellow")
        XCTAssertEqual(second.spool?.slot, 29)

        let fallback = PrintPreviewPresentation.plateGroupDisplay(group: 3, loaded: loaded)
        XCTAssertEqual(fallback.title, "Spool 3")
        XCTAssertNil(fallback.spool)
    }
}
