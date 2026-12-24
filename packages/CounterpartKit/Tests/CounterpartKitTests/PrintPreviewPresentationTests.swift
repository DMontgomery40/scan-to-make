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

    func testResolvedCopiesAlwaysSendsExplicitOneWhenDisplayedOnEstimateAndPrint() {
        XCTAssertEqual(
            PrintPreviewPresentation.resolvedCopies(slicedOriginal: false, offersCopies: true, copies: nil, hasSavedDefaultCopies: false),
            1,
            "untouched Copies displaying 1 must explicitly send 1, never nil"
        )
        XCTAssertEqual(
            PrintPreviewPresentation.resolvedCopies(slicedOriginal: false, offersCopies: true, copies: 0, hasSavedDefaultCopies: false),
            1
        )
        XCTAssertEqual(
            PrintPreviewPresentation.resolvedCopies(slicedOriginal: false, offersCopies: true, copies: 1, hasSavedDefaultCopies: false),
            1
        )
        XCTAssertEqual(
            PrintPreviewPresentation.resolvedCopies(slicedOriginal: false, offersCopies: true, copies: 4, hasSavedDefaultCopies: false),
            4
        )
        XCTAssertEqual(
            PrintPreviewPresentation.resolvedCopies(slicedOriginal: true, offersCopies: true, copies: 3, hasSavedDefaultCopies: true),
            1,
            "sliced originals always send 1"
        )
        XCTAssertEqual(
            PrintPreviewPresentation.resolvedCopies(slicedOriginal: false, offersCopies: false, copies: nil, hasSavedDefaultCopies: true),
            1,
            "saved defaults must still be overridden with explicit 1"
        )
        XCTAssertNil(
            PrintPreviewPresentation.resolvedCopies(slicedOriginal: false, offersCopies: false, copies: nil, hasSavedDefaultCopies: false),
            "printers without copies capability and without saved defaults omit copies"
        )

        let explicit = PrintPreviewPresentation.resolvedCopies(slicedOriginal: false, offersCopies: true, copies: nil, hasSavedDefaultCopies: false)
        let choice = PrintChoice(colour: nil, copies: explicit)
        XCTAssertEqual(choice.copies, 1)
        XCTAssertEqual(choice.body["copies"] as? Int, 1)
    }

    func testMultipartPartTintsMatchExplicitFilamentIndexWhenOriginalColorsAreIdentical() throws {
        let json = """
        [
            {"id":"p1","name":"Left","colour":"#FFFFFF","filament":1,"mesh":"parts/p1.stl"},
            {"id":"p2","name":"Right","colour":"#FFFFFF","filament":2,"mesh":"parts/p2.stl"}
        ]
        """
        let parts = try JSONDecoder().decode([Project.ResultPart].self, from: Data(json.utf8))
        XCTAssertEqual(parts.map(\.filament), [1, 2])

        let filaments = [
            ModelColourFilament(index: 1, name: "Part 1", colour: "#FFFFFF", material: "PLA"),
            ModelColourFilament(index: 2, name: "Part 2", colour: "#FFFFFF", material: "PLA"),
        ]
        let tints = PrintPreviewPresentation.partTints(
            parts: parts,
            filaments: filaments,
            chosenByFilamentIndex: [1: ("#FF0000", .opaque), 2: ("#00FF00", .opaque)]
        )
        XCTAssertEqual(tints.count, 2)
        XCTAssertEqual(tints[0]?.hex, "#FF0000")
        XCTAssertEqual(tints[1]?.hex, "#00FF00")

        // If only filament 1 is mapped, filament 2 must keep its own colour instead of stealing filament 1's spool.
        let partial = PrintPreviewPresentation.partTints(
            parts: parts,
            filaments: filaments,
            chosenByFilamentIndex: [1: ("#FF0000", .opaque)]
        )
        XCTAssertEqual(partial[0]?.hex, "#FF0000")
        XCTAssertEqual(partial[1]?.hex, "#FFFFFF")

        // Direct filament index matching works even before a filament list is supplied.
        let direct = PrintPreviewPresentation.partTints(
            parts: parts,
            filaments: [],
            chosenByFilamentIndex: [1: ("#FF0000", .opaque), 2: ("#00FF00", .opaque)]
        )
        XCTAssertEqual(direct[0]?.hex, "#FF0000")
        XCTAssertEqual(direct[1]?.hex, "#00FF00")
    }

    func testInitialSingleSpoolSlotPreventsFallbackWhenNoticeWarnsOfMissingMaterial() {
        let pla = PrinterFilament(slot: 0, colour: "#141414", material: "PLA", name: "Black PLA Basic",
                                  filamentId: "GFA00", destinationId: "h3c", label: "Dock 1", feed: "ams")
        let petg = PrinterFilament(slot: 1, colour: "#2E6FBB", material: "PETG", name: "Blue PETG",
                                   filamentId: "GFG01", destinationId: "h3c", label: "Dock 2", feed: "ams")
        let tpuSuggested = PrinterFilament(slot: 5, colour: "#7C4F35", material: "TPU", name: "Brown TPU 90A",
                                           filamentId: "GFU00", destinationId: "h3c", suggested: true, label: "Dock 6", feed: "ams")

        let missingTpuMenu = FilamentMenu(
            filaments: [pla, petg],
            notice: "This design calls for TPU 90A, which isn't loaded. Load TPU 90A and refresh, or choose a spool to override."
        )
        XCTAssertNil(
            PrintPreviewPresentation.initialSingleSpoolSlot(menu: missingTpuMenu, for: "h3c", savedSlot: 0),
            "notice without a suggested spool must never fall back to slot 0 PLA or savedSlot"
        )
        XCTAssertNil(
            PrintPreviewPresentation.initialSingleSpoolSlot(menu: missingTpuMenu, for: "h3c"),
            "notice without a suggested spool leaves selection unset"
        )

        // Explicit user override stays selected across a refresh while that exact spool is still loaded.
        XCTAssertEqual(
            PrintPreviewPresentation.initialSingleSpoolSlot(menu: missingTpuMenu, for: "h3c", keeping: pla),
            0
        )

        // Once TPU is loaded and suggested, it is selected automatically.
        let loadedTpuMenu = FilamentMenu(filaments: [pla, petg, tpuSuggested])
        XCTAssertEqual(
            PrintPreviewPresentation.initialSingleSpoolSlot(menu: loadedTpuMenu, for: "h3c"),
            5
        )
        // Even if a notice is present alongside a suggested spool, the suggested spool is honored.
        let suggestedWithNotice = FilamentMenu(filaments: [pla, tpuSuggested], notice: "Check nozzle for TPU.")
        XCTAssertEqual(
            PrintPreviewPresentation.initialSingleSpoolSlot(menu: suggestedWithNotice, for: "h3c"),
            5
        )

        // Without notice and without suggestion, savedSlot fallback still works when valid.
        let quietMenu = FilamentMenu(filaments: [pla, petg])
        XCTAssertEqual(PrintPreviewPresentation.initialSingleSpoolSlot(menu: quietMenu, for: "h3c", savedSlot: 1), 1)
        XCTAssertNil(PrintPreviewPresentation.initialSingleSpoolSlot(menu: quietMenu, for: "h3c", savedSlot: 99))
        XCTAssertNil(PrintPreviewPresentation.initialSingleSpoolSlot(menu: quietMenu, for: "h3c"))
    }

    func testTargetPrinterLabelShowsModelOnlyWhenDistinctFromName() {
        XCTAssertEqual(PrintPreviewPresentation.targetPrinterLabel(name: "Workshop", model: "H3C"), "Workshop (H3C)")
        XCTAssertEqual(PrintPreviewPresentation.targetPrinterLabel(name: "Bambu P1S", model: "p1s"), "Bambu P1S")
        XCTAssertEqual(PrintPreviewPresentation.targetPrinterLabel(name: "H3C", model: nil), "H3C")
        XCTAssertEqual(PrintPreviewPresentation.targetPrinterLabel(name: "H3C", model: "  "), "H3C")
    }
}
