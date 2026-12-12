import XCTest

/// Run on the Duo simulator after verifying the active display with agent-device. The runner variable
/// selects assertions only. It never enters the app and never changes the window, size class or hinge.
extension LayoutParityUITests {
    private func duoApp(set: String, screen: String?, extra: [String] = []) throws -> XCUIApplication {
        let inner = try duoInner()
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        for file in ["mic.stl", "dad-part-1.stl", "dad-part-2.stl"] {
            try Self.boxSTL().write(to: folder.appendingPathComponent(file))
        }
        let app = XCUIApplication()
        app.launchArguments = ["-CounterpartFixtures", folder.path, "-CounterpartFixtureSet", set] + extra
        if let screen { app.launchArguments += ["-CounterpartScreen", screen] }
        if set == "ask-bottle" { app.launchEnvironment["COUNTERPART_ASK_SIZES"] = "1" }
        app.launch()
        let search = app.textFields["project-search"]
        if inner { XCTAssertTrue(search.waitForExistence(timeout: 20)) }
        return app
    }

    private func duoInner() throws -> Bool {
        let panel = ProcessInfo.processInfo.environment["STM_DUO_PANEL"]
        try XCTSkipUnless(panel == "inner" || panel == "outer", "Run with TEST_RUNNER_STM_DUO_PANEL=inner or outer on iPhone Duo.")
        return panel == "inner"
    }

    func testDuoProjectAndAppActionsHaveDistinctPositionsWithProjectsPresent() throws {
        let app = try duoApp(set: "all", screen: "ready")
        let share = app.buttons["Share"].firstMatch
        let settings = app.buttons["Settings"].firstMatch
        let more = app.buttons["More"].firstMatch
        XCTAssertTrue(share.waitForExistence(timeout: 20))
        XCTAssertTrue(settings.waitForExistence(timeout: 10))
        XCTAssertTrue(share.isHittable && settings.isHittable)
        XCTAssertTrue(more.isHittable)
        let projectSpacing = more.frame.midY - share.frame.midY
        XCTAssertGreaterThanOrEqual(projectSpacing, 44)
        XCTAssertGreaterThan(share.frame.midY - settings.frame.midY, projectSpacing + 3,
                             "there is a visible break before the project group")
        XCTAssertTrue(app.buttons["Printers, 1 needs attention"].firstMatch.exists, "the badge has a spoken name")
        XCTAssertTrue(app.descendants(matching: .any)["ask-for-changes"].exists)
        XCTAssertTrue(app.buttons["print"].isEnabled)
        if try duoInner() {
            XCTAssertTrue(app.buttons["new-project"].isHittable)
            XCTAssertLessThan(app.buttons["new-project"].frame.maxY, app.textFields["project-search"].frame.minY)
        } else { XCTAssertFalse(app.textFields["project-search"].exists) }
    }

    func testDuoKeepsTheWholeModelAndChangeAboveTheKeyboard() throws {
        let app = try duoApp(set: "parts-sign", screen: "ready")
        let stage = app.descendants(matching: .any).matching(identifier: "model-stage").firstMatch
        XCTAssertTrue(stage.waitForExistence(timeout: 20))
        XCTAssertLessThanOrEqual(stage.frame.height, 225)
        let field = app.descendants(matching: .any).matching(identifier: "ask-for-changes").firstMatch
        let note = "Keep the stitch detail"
        field.tap()
        field.typeText(note)
        let send = app.buttons["Send changes"].firstMatch
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        XCTAssertTrue(send.waitForExistence(timeout: 5))
        let frame = stage.frame
        XCTAssertGreaterThanOrEqual(frame.minY, app.frame.minY)
        XCTAssertGreaterThanOrEqual(frame.height, 124)
        XCTAssertLessThanOrEqual(frame.maxY, field.frame.minY, "the whole stage \(frame) must clear the note \(field.frame)")
        XCTAssertLessThanOrEqual(max(send.frame.maxY, field.frame.maxY), keyboard.frame.minY + 1)
        let title = app.buttons["project-title"].firstMatch
        XCTAssertTrue(title.exists, "the identity is visible while editing")
        XCTAssertGreaterThanOrEqual(title.frame.height, 44)
        XCTAssertGreaterThanOrEqual(send.frame.height, 44)
        XCTAssertLessThan(title.frame.maxY, field.frame.minY)
        XCTAssertTrue(send.isHittable)
        XCTAssertEqual(field.value as? String, note)
        if try !duoInner() {
            // With the cover keyboard up, only Back, Done and the native overflow button fit.
            XCTAssertTrue(app.buttons["Done"].firstMatch.isHittable)
            app.buttons["More"].firstMatch.tap()
            let settings = app.buttons["Settings"].firstMatch
            XCTAssertTrue(settings.waitForExistence(timeout: 5))
            XCTAssertTrue(app.buttons["Printers, 1 needs attention"].firstMatch.exists)
            XCTAssertTrue(app.buttons["Share"].firstMatch.exists)
            stage.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.3)).tap()
            XCTAssertTrue(settings.waitForNonExistence(timeout: 5))
        }
        app.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, note)
        XCTAssertTrue(app.buttons["print"].isHittable)
        XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Printers, 1 needs attention"].firstMatch.isHittable)
    }

    func testDuoLargestTextKeepsTheTitleViewSelectorAndPrintOnScreen() throws {
        let app = try duoApp(set: "parts-sign", screen: "ready", extra: [
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"
        ])
        let stage = app.descendants(matching: .any).matching(identifier: "model-stage").firstMatch
        let selector = app.descendants(matching: .any).matching(identifier: "gallery-views").firstMatch
        let ar = app.buttons["gallery-ar"]
        let action = app.buttons["print"]
        XCTAssertTrue(stage.waitForExistence(timeout: 20))
        XCTAssertTrue(ar.waitForExistence(timeout: 10))
        XCTAssertTrue(selector.isHittable)
        XCTAssertGreaterThanOrEqual(selector.frame.minY, stage.frame.maxY - 1)
        XCTAssertLessThan(ar.frame.maxX, stage.frame.midX)
        XCTAssertTrue(app.buttons["Printers, 1 needs attention"].firstMatch.isHittable)
        let overview = XCTAttachment(screenshot: app.screenshot())
        overview.name = "Duo full toolbar at maximum text"
        overview.lifetime = .keepAlways
        add(overview)
        if try duoInner() {
            let reference = app.buttons["duo-reference"]
            XCTAssertEqual(reference.label, "What you scanned", "keep the full name for VoiceOver")
            XCTAssertLessThan(reference.frame.height, 110, "leave room for the actual projects")
        }
        XCTAssertTrue(action.isHittable)
        let page = app.scrollViews.containing(.button, identifier: "print").firstMatch
        XCTAssertLessThanOrEqual(action.frame.maxY, page.frame.maxY + 1, "the entire button \(action.frame) fits at maximum text in \(page.frame)")
        XCTAssertLessThanOrEqual(app.buttons["project-title"].frame.maxY, action.frame.minY + 1)
    }

    func testDuoCoverOverflowNamesThePrinterAlertAtLargestText() throws {
        try XCTSkipIf(duoInner(), "The cover keyboard moves the alert into the overflow menu.")
        let app = try duoApp(set: "parts-sign", screen: "ready", extra: [
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"
        ])
        let field = app.descendants(matching: .any).matching(identifier: "ask-for-changes").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        let page = app.scrollViews.containing(.button, identifier: "print").firstMatch
        for _ in 0..<4 where !field.isHittable { page.swipeUp(velocity: .slow) }
        field.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        let more = app.buttons["More"].firstMatch
        // The keyboard can exist in the accessibility tree before the rail finishes moving.
        let aboveKeys = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            guard more.exists, more.isHittable, keyboard.exists, !keyboard.frame.isEmpty else { return false }
            return more.frame.maxY <= keyboard.frame.minY + 1
        }, object: more)
        XCTAssertEqual(XCTWaiter().wait(for: [aboveKeys], timeout: 10), .completed)
        let before = XCTAttachment(screenshot: app.screenshot())
        before.name = "Duo cover, project controls above keyboard"
        before.lifetime = .keepAlways
        add(before)
        let alert = app.buttons["Printers, 1 needs attention"].firstMatch
        // The rail can hold the printer action if suggestions are disabled.
        if !alert.exists || !alert.isHittable || alert.frame.maxY > keyboard.frame.minY {
            more.tap()
            XCTAssertTrue(app.buttons["Settings"].firstMatch.waitForExistence(timeout: 5))
        }
        let printers = app.buttons.matching(NSPredicate(
            format: "label == %@ OR label == %@", "Printers, 1 needs attention", "Printers (1)"
        )).firstMatch
        XCTAssertTrue(printers.waitForExistence(timeout: 5))
        XCTAssertTrue(printers.isHittable)
        XCTAssertLessThanOrEqual(printers.frame.maxY, keyboard.frame.minY + 1)
        XCTAssertLessThan(printers.frame.height, 155, "The entire title has to fit above the keyboard")
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "Duo cover, printer alert at maximum text"
        shot.lifetime = .keepAlways
        add(shot)
        printers.tap()
        XCTAssertTrue(app.navigationBars["Printers"].waitForExistence(timeout: 10))
    }

    func testDuoScanAndAssemblySwitchInTheSameGalleryWithProjectsPresent() throws {
        try XCTSkipUnless(duoInner(), "The comparison belongs beside the open project.")
        let app = try duoApp(set: "parts-sign", screen: "ready")
        let together = app.buttons["gallery-together"]
        let scan = app.buttons["gallery-scan-0"]
        XCTAssertTrue(together.waitForExistence(timeout: 20))
        together.tap()
        let reference = app.buttons["duo-reference"]
        XCTAssertTrue(reference.waitForExistence(timeout: 10))
        XCTAssertEqual(reference.label, "What you scanned")
        reference.tap()
        XCTAssertTrue(scan.wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertGreaterThanOrEqual(scan.frame.height, 44)
        XCTAssertEqual(reference.label, "Together")
        reference.tap()
        XCTAssertTrue(together.wait(for: \.isSelected, toEqual: true, timeout: 5))
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "model-stage").count, 1)
        let search = app.textFields["project-search"]
        search.tap()
        search.typeText("DAD")
        XCTAssertTrue(reference.waitForNonExistence(timeout: 5), "the keyboard leaves room for search results")
    }

    func testDuoSizeConfirmationIsReachableImmediatelyWithProjectsPresent() throws {
        let app = try duoApp(set: "ask-bottle", screen: "ask")
        let confirm = app.buttons["ask-sizes-confirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 20))
        XCTAssertTrue(confirm.isHittable, "the full request and photograph must not push the answer off screen")
        let page = app.scrollViews.containing(.button, identifier: "ask-sizes-confirm").firstMatch
        XCTAssertLessThanOrEqual(confirm.frame.maxY, page.frame.maxY - 4, "the complete button \(confirm.frame) must fit within \(page.frame)")
        let waist = app.textFields["ask-size-size-2"]
        XCTAssertEqual(waist.value as? String, "53.5")
        waist.tap()
        waist.typeText("51")
        XCTAssertEqual(waist.value as? String, "51")
        XCTAssertEqual(confirm.label, "Send These Sizes")
    }

    func testDuoDraftOpensOnTheReasonWithProjectsPresent() throws {
        let app = try duoApp(set: "draft-design", screen: nil, extra: [
            "-CounterpartOpen", "counterpart://project/7a1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01"
        ])
        let reason = app.descendants(matching: .any).matching(identifier: "draft-design-reason").firstMatch
        XCTAssertTrue(reason.waitForExistence(timeout: 20))
        XCTAssertTrue(reason.label.contains("Model the dash as world:dash in use()"))
        XCTAssertLessThan(reason.frame.maxY, app.buttons["print"].frame.minY, "the first reason is wholly above Print")
        let line = app.descendants(matching: .any).matching(identifier: "draft-design-line").firstMatch
        XCTAssertEqual(line.label, "Not finished: the design engine couldn't check everything")
        XCTAssertGreaterThanOrEqual(line.frame.minY, app.frame.minY)
        // The selectable text expands its accessibility frame 16 pt on both edges.
        // Check the order of the actual lines, not the edges of those hit targets.
        XCTAssertLessThan(line.frame.midY, reason.frame.midY)
        XCTAssertTrue(line.isHittable)
    }
}
