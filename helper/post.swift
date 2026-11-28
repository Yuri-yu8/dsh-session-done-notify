// dsh-notify-post — hand one banner to the resident helper.
//
// The Host half runs this after making sure the helper exists. A launch
// argument cannot carry later banners: `open -a` hands a new launch to the
// instance already running and the new `--request` is dropped. A distributed
// notification reaches that instance instead, and only a native binary can
// post one, because Node has no binding for the framework.
//
// Usage: dsh-notify-post post <json>

import Foundation

/// Must match `channel` in main.swift.
let channel = "local.dsh.notify.banner"

let arguments = CommandLine.arguments
guard arguments.count > 2, arguments[1] == "post" else {
    FileHandle.standardError.write("usage: dsh-notify-post post <json>\n".data(using: .utf8)!)
    exit(64)
}

DistributedNotificationCenter.default().postNotificationName(
    NSNotification.Name(channel), object: arguments[2], userInfo: nil,
    deliverImmediately: true)
