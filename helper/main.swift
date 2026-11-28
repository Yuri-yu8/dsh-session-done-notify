// DSH Notify helper — the process that hears the click.
//
// macOS hands a banner's click to the process that posted it, and only while
// that process is alive. Two earlier shapes failed on that rule:
//
//   * `osascript` posts the banner, macOS records `osascript` as the sender, and
//     a click opens Script Editor — there is no app to activate.
//   * A helper that exits once its banner is posted leaves an orphan banner:
//     the notification stays in Notification Center, but a click on it reaches
//     nobody. A helper that stays resident solves the click and breaks the next
//     banner, because `open -a` hands a new launch to the instance already
//     running and the new `--request` is dropped.
//
// So this helper is resident and receives later banners while it runs: the
// Host half posts them on a distributed notification, and a launch argument is
// only used for the first one. One process owns every banner it posted, so
// every banner stays clickable, and there is never a second instance to
// compete with it.
//
// macOS 27 refuses UserNotifications authorization to a bundle without a
// signature, so this uses the deprecated NSUserNotificationCenter, which still
// delivers and still reports activation on a bare ad-hoc-signed bundle.

import AppKit
import Foundation

/// What the Host half asks this helper to announce.
struct Request: Decodable {
    /// Session the notice is about; empty when the Host did not know it.
    var sessionId: String
    /// Turn that just finished, so a click can land on its reply; 0 when unknown.
    var turn: Int?
    /// Banner title, already assembled by the Host half.
    var title: String
    /// Banner body.
    var body: String
    /// Whether to chime.
    var sound: Bool
}

/// Channel the Host half posts later banners on.
let channel = "local.dsh.notify.banner"

/// DeepSeek Harness's bundle identifier, for activation.
let dshBundleId = "com.deepseek.dsh"

/// DeepSeek Harness's own URL handler; it focuses the main window.
let focusUrl = URL(string: "dsh://open")!

/// Read one request: inline JSON, or a file path, as `--request <value>`.
func decodeRequest(_ argument: String) -> Request? {
    let data: Data?
    if argument.hasPrefix("{") {
        data = argument.data(using: .utf8)
    } else {
        data = FileManager.default.contents(atPath: argument)
    }
    guard let data else { return nil }
    return try? JSONDecoder().decode(Request.self, from: data)
}

/// The request this launch was started with, when it was started with one.
let launchRequest: Request? = {
    let args = CommandLine.arguments
    guard let flag = args.firstIndex(of: "--request"), args.count > flag + 1 else { return nil }
    return decodeRequest(args[flag + 1])
}()

/// The request behind the most recently posted banner — the one a click means.
///
/// A resident helper posts many banners, and `didActivate` does not say which
/// one was clicked beyond the notification it hands back, so the notice is
/// looked up by its identifier in `delivered`.
var delivered: [String: Request] = [:]

/// Stay out of the Dock; this app exists only to own the banner.
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

/// Bring DeepSeek Harness to the front, restoring it from the Dock if needed.
///
/// `activate` alone is not enough when the window is minimized: the app is
/// foregrounded but its window stays in the Dock. Asking DSH to open its own
/// `dsh://open` URL runs its `focusPrimaryWindow`, which restores and shows it.
/// Both run: the first also covers a DSH that has no URL handler installed.
func activateDsh() {
    let running = NSRunningApplication.runningApplications(withBundleIdentifier: dshBundleId)
    for instance in running {
        instance.activate(options: [.activateAllWindows])
    }
    NSWorkspace.shared.open(focusUrl)
}

/// Leave the click behind for the page to pick up.
///
/// The helper cannot talk to DSH directly, and a click must survive the app
/// exiting, so the click is recorded as a small file the page polls. The path
/// is given by the Host half as `--click <path>`; without it a click only
/// brings DSH forward.
/// Where a click is left for the page to pick up.
///
/// The location is fixed in the app rather than passed at launch: `open -a`
/// hands a second launch to the instance already running and drops its
/// arguments, so an argument-borne path would be missing on exactly the helper
/// that is posting the banners. The Host half reads the same path.
let clickPath = ("~/Library/Caches/dsh-notify/click.json" as NSString).expandingTildeInPath

func recordClick(sessionId: String, turn: Int) {
    let payload: [String: Any] = ["sessionId": sessionId, "turn": turn, "at": Date().timeIntervalSince1970]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    let target = clickPath
    let directory = (target as NSString).deletingLastPathComponent
    try? FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
    // Written to a temp name then moved, so the page never reads half a file.
    let staging = "\(target).tmp-\(ProcessInfo.processInfo.processIdentifier)"
    do {
        try data.write(to: URL(fileURLWithPath: staging))
        _ = try? FileManager.default.removeItem(atPath: target)
        try FileManager.default.moveItem(atPath: staging, toPath: target)
    } catch {
        // A lost click costs a jump, never the banner.
    }
    log("click \(sessionId)#\(turn)")
}

/// Append a line to the helper log, so a silent drop can be seen.
///
/// `NSUserNotificationCenter` has no error channel: `deliver` returns nothing
/// and macOS may discard a notice for reasons it does not report. The log is
/// the only way to tell "the helper never got it" from "the system dropped it".
let logPath = ("~/Library/Logs/dsh-notify-helper.log" as NSString).expandingTildeInPath

func log(_ message: String) {
    let line = "\(ISO8601DateFormatter().string(from: Date())) \(message)\n"
    guard let data = line.data(using: .utf8) else { return }
    let url = URL(fileURLWithPath: logPath)
    if let handle = try? FileHandle(forWritingTo: url) {
        handle.seekToEndOfFile()
        handle.write(data)
        try? handle.close()
    } else {
        try? data.write(to: url)
    }
}

final class Delegate: NSObject, NSApplicationDelegate, NSUserNotificationCenterDelegate {
    func applicationDidFinishLaunching(_ note: Notification) {
        let center = NSUserNotificationCenter.default
        center.delegate = self
        log("launch pid=\(ProcessInfo.processInfo.processIdentifier) request=\(launchRequest == nil ? "none" : "yes")")
        // Banners already in Notification Center are left alone. They outlive the
        // helper that posted them, and clearing them on every launch would erase
        // the record a user comes back to look at.
        // A launch that carries no request is the Host making sure an instance
        // exists; the banner arrives on the channel instead.
        if launchRequest == nil { return }
        announce(launchRequest!)
    }

    /// Post one banner now.
    ///
    /// A method of `Delegate`, so `center.delegate = self` names the live delegate.
    func announce(_ request: Request) {
        // The centre is asked for on every post, not once at launch: a helper that
        // is already running when the first banner arrives would otherwise hand
        // out notices with no delegate attached, and `deliver` would drop them.
        let center = NSUserNotificationCenter.default
        center.delegate = self
        let banner = NSUserNotification()
        banner.title = request.title
        banner.informativeText = request.body
        // The identifier is the Session; it also carries the turn, so a click can
        // be matched back to the request that posted it.
        let identifier = "\(request.sessionId)#\(request.turn ?? 0)"
        banner.identifier = identifier
        banner.soundName = request.sound ? "Glass" : nil
        delivered[identifier] = request
        center.deliver(banner)
        log("announce \(identifier)")
    }

    func observeChannel() {
        let name = NSNotification.Name(channel)
        DistributedNotificationCenter.default().addObserver(
            forName: name, object: nil, queue: OperationQueue.main
        ) { note in
            guard let argument = note.object as? String ?? note.userInfo?["request"] as? String else {
                log("channel: no argument")
                return
            }
            guard let request = decodeRequest(argument) else {
                log("channel: unparsable \(argument.prefix(80))")
                return
            }
            log("channel: received \(request.title)")
            self.announce(request)
        }
    }

    /// Present even while DSH itself is frontmost; the page decides when to ask.
    func userNotificationCenter(_ center: NSUserNotificationCenter, shouldPresent note: NSUserNotification) -> Bool {
        true
    }

    /// Whether a banner also reaches Notification Center.
    ///
    /// macOS keeps a notice in Notification Center unless the app's own style
    /// says otherwise; the delegate hook is where a notice that was shown but
    /// not archived can be observed.
    func userNotificationCenter(_ center: NSUserNotificationCenter, didDeliver note: NSUserNotification) {
        log("delivered \(note.identifier ?? "-")")
    }

    func userNotificationCenter(_ center: NSUserNotificationCenter, didDismiss note: NSUserNotification) {
        log("dismiss \(note.identifier ?? "-")")
    }

    func userNotificationCenter(_ center: NSUserNotificationCenter, didActivate note: NSUserNotification) {
        let request = note.identifier.flatMap { delivered[$0] } ?? launchRequest
        if let request {
            recordClick(sessionId: request.sessionId, turn: request.turn ?? 0)
        }
        activateDsh()
        // Stay resident: the next banner arrives on the channel, and a click on
        // this one has already been recorded.
    }
}

/// Receive a later banner from the Host half.
///
/// The notification is posted with a JSON body, which keeps the payload in one
/// place and the channel name out of it.
let delegate = Delegate()
app.delegate = delegate
delegate.observeChannel()
// A resident helper keeps every banner it posted clickable. The timer only
// stops an abandoned instance from living forever: the Host half asks for one
// launch per notice, and `open` reuses this instance, so it is never idle for
// the length of the timer in normal use.
Timer.scheduledTimer(withTimeInterval: 3600, repeats: true) { _ in
    if delivered.isEmpty { exit(0) }
}
app.run()
