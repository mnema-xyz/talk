// The fingers: opens the page in each kind of window, presses its buttons, answers the questions of the system, goes home,
// locks the phone. What happens to the page the page tells by itself; here only what is on the screen.
import XCTest

final class PhoneTests: XCTestCase {
    let out = ProcessInfo.processInfo.environment["PHONE_OUT"] ?? "/tmp/phone-out"
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    let viewService = XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")
    var name_ = ""

    override func setUp() { continueAfterFailure = true }

    func note(_ text: String) {
        let line = "\(Int(Date().timeIntervalSince1970 * 1000)) \(name_): \(text)\n"
        print("NOTE \(line)", terminator: "")
        let file = "\(out)/fingers.txt"
        if !FileManager.default.fileExists(atPath: file) { FileManager.default.createFile(atPath: file, contents: nil) }
        if let handle = FileHandle(forWritingAtPath: file) { handle.seekToEndOfFile(); handle.write(line.data(using: .utf8)!); handle.closeFile() }
    }

    func shot(_ what: String) {
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(out)/\(name_)-\(what).png"))
    }

    /// Answers every question that comes up within some seconds, and writes down what it said.
    func answer(_ apps: [XCUIApplication], seconds: TimeInterval, tag: String) {
        let end = Date().addingTimeInterval(seconds)
        var count = 0
        while Date() < end {
            for app in apps + [springboard] {
                let alert = app.alerts.firstMatch
                guard alert.exists else { continue }
                count += 1
                let texts = alert.staticTexts.allElementsBoundByIndex.map(\.label).joined(separator: " / ")
                let buttons = alert.buttons.allElementsBoundByIndex.map(\.label)
                note("question \(count) (\(tag)): \"\(texts)\" buttons \(buttons)")
                shot("\(tag)-question\(count)")
                let yes = ["Allow", "Allow While Using App", "Allow Once", "OK", "Open", "Continue"].first { buttons.contains($0) }
                if let yes { alert.buttons[yes].tap(); note("pressed \(yes)") } else { return }
            }
            usleep(200_000)
        }
        if count == 0 { note("no question (\(tag))") }
    }

    func press(_ label: String, in web: XCUIApplication) -> Bool {
        for kind in [web.webViews.buttons[label], web.webViews.links[label], web.buttons[label], web.links[label]] where kind.firstMatch.exists {
            let element = kind.firstMatch
            for _ in 0..<4 where !element.isHittable { web.swipeUp() }
            element.tap()
            return true
        }
        note("no button \(label)")
        return false
    }

    func url(_ name: String) -> String { "http://127.0.0.1:8090/phone?as=\(name)" }

    /// `web`: whose window the page is in. `front`: brings that window back to the front.
    func walk(_ name: String, web: XCUIApplication, front: () -> Void, ways: [Int] = Array(1...7), short: Bool = false) {
        let start = web.webViews.buttons["Start microphone"].firstMatch
        note("page \(start.waitForExistence(timeout: 40) ? "is there" : "is NOT there")")
        shot("loaded")
        guard press("Start microphone", in: web) else { return }
        note("pressed start")
        answer([web], seconds: 9, tag: "first")
        sleep(5)
        shot("running")
        if !short { leaveAndLock(front) }
        note("load again")
        web.swipeDown()
        if press("Load again", in: web) {
            sleep(4)
            _ = press("Start microphone", in: web)
            answer([web], seconds: 7, tag: "again")
            sleep(3)
        }
        for way in ways { take(way, web: web, front: front) }
    }

    func leaveAndLock(_ front: () -> Void) {
        note("home")
        XCUIDevice.shared.press(.home)
        sleep(12)
        note("back")
        front()
        sleep(6)
        shot("back")
        note("lock")
        XCUIDevice.shared.perform(NSSelectorFromString("pressLockButton"))
        sleep(12)
        note("unlock")
        XCUIDevice.shared.press(.home)
        sleep(1)
        XCUIDevice.shared.press(.home)
        sleep(1)
        front()
        sleep(6)
        shot("unlocked")
    }

    /// Tries one way out of the window and says who is in front then.
    func take(_ way: Int, web: XCUIApplication, front: () -> Void) {
        note("way \(way)")
        guard press("Way \(way)", in: web) else { return }
        sleep(1)
        answer([web, viewService], seconds: 4, tag: "way\(way)")
        note("way \(way): Safari in front \(safari.state == .runningForeground)")
        shot("way\(way)")
        for app in [web, viewService] { for label in ["OK", "Close", "Cancel"] where app.alerts.buttons[label].firstMatch.exists { app.alerts.buttons[label].firstMatch.tap() } }
        if way == 6 { web.swipeDown(velocity: .fast) }
        front()
        sleep(2)
        // A message that stands over the page would swallow every later press.
        for app in [web, viewService] { let ok = app.buttons["OK"].firstMatch; if ok.exists { note("message: \(app.alerts.firstMatch.label)"); ok.tap() } }
    }

    func testSafari() {
        name_ = "safari"
        XCUIDevice.shared.system.open(URL(string: url("safari"))!)
        XCTAssert(safari.wait(for: .runningForeground, timeout: 30))
        // A fresh Safari shows a welcome page now and then.
        for label in ["Continue", "Close"] where safari.buttons[label].firstMatch.waitForExistence(timeout: 6) { shot("welcome"); safari.buttons[label].firstMatch.tap() }
        if !safari.webViews.buttons["Start microphone"].firstMatch.waitForExistence(timeout: 10) { note("opens it again"); XCUIDevice.shared.system.open(URL(string: url("safari"))!) }
        walk("safari", web: safari, front: { self.safari.activate() }, ways: [4, 5, 6, 7])
    }

    /// The Talk itself, as a member with the phone uses it (talk/call.ts gives the address).
    func testTalk() {
        name_ = "talk"
        guard let address = try? String(contentsOfFile: "\(out)/enter.txt", encoding: .utf8), let url = URL(string: address) else { return note("no address") }
        XCUIDevice.shared.system.open(url)
        _ = safari.wait(for: .runningForeground, timeout: 30)
        let menu = safari.webViews.buttons["Open channel list"].firstMatch
        note("the app \(menu.waitForExistence(timeout: 60) ? "is there" : "is NOT there")")
        sleep(3)
        shot("app")
        let row = safari.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Safari call'")).firstMatch
        for _ in 0..<4 where !row.isHittable { if menu.exists { menu.tap() }; sleep(2) }
        shot("drawer")
        guard row.exists else { return note("no row for the Talk") }
        row.tap()
        note("pressed the Talk")
        answer([safari], seconds: 9, tag: "join")
        sleep(12)
        shot("in-talk")
        note("home")
        XCUIDevice.shared.press(.home)
        sleep(20)
        note("back")
        safari.activate()
        sleep(10)
        shot("back")
        note("lock")
        XCUIDevice.shared.perform(NSSelectorFromString("pressLockButton"))
        sleep(40)
        note("unlock")
        XCUIDevice.shared.press(.home)
        sleep(1)
        XCUIDevice.shared.press(.home)
        sleep(1)
        safari.activate()
        sleep(15)
        shot("unlocked")
        note("load again")
        safari.buttons["ReloadButton"].firstMatch.exists ? safari.buttons["ReloadButton"].firstMatch.tap() : safari.swipeDown(velocity: .fast)
        answer([safari], seconds: 12, tag: "reload")
        sleep(10)
        shot("reloaded")
        note("end")
    }

    func inApp(_ mode: String, as name: String, app: XCUIApplication = XCUIApplication(), ways: [Int] = Array(1...7), short: Bool = false, real: Bool = false) {
        name_ = name
        app.launchArguments = ["-mode", mode, "-url", url(name), "-real", real ? "1" : "0"]
        app.launch()
        // The window of the system kind lives in a process of its own; its content is reachable through either.
        var web = app
        if mode == "safariview", !app.webViews.buttons["Start microphone"].firstMatch.waitForExistence(timeout: 15), viewService.webViews.firstMatch.exists { web = viewService; note("content through SafariViewService") }
        walk(name, web: web, front: { app.activate() }, ways: ways, short: short)
        app.terminate()
    }

    // The address for Safari last: its message stands over the page and is no alert the test can press.
    func testSafariView() { inApp("safariview", as: "safariview", ways: [4, 5, 7, 2]) }
    func testWeb() { inApp("web", as: "web") }
    func testWebGrant() { inApp("web-grant", as: "web-grant", ways: [1, 2, 3, 4, 5]) }
    func testWebDeny() { inApp("web-deny", as: "web-deny", ways: [1, 2, 3, 4, 5]) }
    /// A person who says no: what the page learns, and whether it may ask again.
    func sayNo(_ name: String, web: XCUIApplication, open: () -> Void) {
        name_ = name
        open()
        guard web.webViews.buttons["Start microphone"].firstMatch.waitForExistence(timeout: 40) else { return note("page is NOT there") }
        for round in ["first", "at once again", "after loading again"] {
            if round == "after loading again" { _ = press("Load again", in: web); sleep(4) }
            _ = press("Start microphone", in: web)
            var asked = false
            for _ in 0..<40 where !asked {
                for app in [web, springboard] {
                    guard let no = ["Cancel", "Don’t Allow"].map({ app.alerts.buttons[$0].firstMatch }).first(where: { $0.exists }) else { continue }
                    note("question (\(round)): \(app.alerts.firstMatch.label)")
                    no.tap()
                    asked = true
                    break
                }
                usleep(200_000)
            }
            if !asked { note("no question (\(round))") }
            sleep(3)
        }
    }
    func testNoSafari() { sayNo("no-safari", web: safari) { XCUIDevice.shared.system.open(URL(string: url("no-safari"))!); _ = safari.wait(for: .runningForeground, timeout: 30); for label in ["Continue", "Close"] where safari.buttons[label].firstMatch.waitForExistence(timeout: 6) { safari.buttons[label].firstMatch.tap() }; if !safari.webViews.buttons["Start microphone"].firstMatch.waitForExistence(timeout: 10) { XCUIDevice.shared.system.open(URL(string: url("no-safari"))!) } } }
    func testNoSafariView() { let app = XCUIApplication(); sayNo("no-safariview", web: app) { app.launchArguments = ["-mode", "safariview", "-url", url("no-safariview")]; app.launch() } }
    func testNoWeb() { let app = XCUIApplication(); sayNo("no-web", web: app) { app.launchArguments = ["-mode", "web", "-url", url("no-web")]; app.launch() } }

    /// An app that hands unknown addresses to the phone, as Telegram does.
    func testWebOpen() { inApp("web-open", as: "web-open", ways: [1, 2, 3, 4], short: true) }
    /// The phone's own microphone: here the system asks, too.
    func testWebReal() { inApp("web", as: "web-real", ways: [1], short: false, real: true) }
    func testWebRealRefused() { inApp("web", as: "web-real-refused", ways: [1], short: true, real: true) }
    /// After the person has taken the microphone away from the app in the settings.
    func testWebRefused() { inApp("web", as: "web-refused", ways: [1]) }
    /// An app that never said what it would want a microphone for.
    func testWebNoKey() { inApp("web", as: "web-nokey", app: XCUIApplication(bundleIdentifier: "test.phone.nokey"), ways: [1]) }
}
