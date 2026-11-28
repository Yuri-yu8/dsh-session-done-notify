#!/bin/bash
# Build the click helper as "helper/DSH Notify.app".
#
# The app is NOT shipped with the plugin: the Host half runs this script the
# first time it needs a banner on a machine that has no copy. A signed binary
# inside a zip arrives with a broken signature and a quarantine flag, and the
# re-sign that fixes it invalidates whatever notification permission the
# system granted — so the signature has to be made on the machine that will
# use it. Shipping the two `.swift` files instead keeps the package to text
# and costs one compile per machine.
#
# It needs the Swift toolchain; Xcode Command Line Tools are enough:
#   xcode-select --install
#
# Run by hand after changing main.swift or post.swift.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
app="$here/DSH Notify.app"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"

# Banner identity: macOS shows the banner's icon from the owning app's
# CFBundleIconFile, so the helper carries a copy of the DSH app icon. It is a
# copy, not a reference: /Applications may be replaced on upgrade, and a banner
# with a missing icon falls back to a generic one. `iconutil` needs a squares
# set; sips resizes the one PNG the repo carries.
if [ -f "$here/assets/AppIcon.png" ]; then
  iconset="$app/Contents/Resources/AppIcon.iconset"
  mkdir -p "$iconset"
  for size in 16 32 128 256 512; do
    sips -Z "$size" "$here/assets/AppIcon.png" --out "$iconset/icon_${size}x${size}.png" >/dev/null 2>&1
    double=$((size * 2))
    sips -Z "$double" "$here/assets/AppIcon.png" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null 2>&1
  done
  iconutil -c icns "$iconset" -o "$app/Contents/Resources/AppIcon.icns" >/dev/null 2>&1 \
    && rm -rf "$iconset" \
    || echo "note: could not build AppIcon.icns; the banner will use a generic icon"
fi

# One binary per architecture, so the copy that ships runs on Intel and Apple
# silicon alike: a thin arm64 build dies with "bad CPU type" on an Intel Mac.
build() {
  local source="$1" output="$2"
  local arched=0
  for arch in arm64 x86_64; do
    if swiftc -O -target "${arch}-apple-macos13.0" "$source" -o "${output}.${arch}" 2>/dev/null; then
      arched=1
    else
      echo "note: cannot build ${arch}; shipping without it"
    fi
  done
  if [ "$arched" = 1 ]; then
    lipo -create "${output}".* -output "$output"
    rm -f "${output}".*
  else
    # No cross-build from this toolchain: fall back to the host's own arch.
    swiftc -O "$source" -o "$output"
  fi
}

build "$here/main.swift" "$app/Contents/MacOS/dsh-notify-helper"

# The Host is Node, with no binding for NSDistributedNotificationCenter, so the
# banner it posts after the first travels to the helper through this binary.
build "$here/post.swift" "$app/Contents/MacOS/dsh-notify-post"

cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>local.dsh.notify.helper</string>
  <key>CFBundleName</key><string>DSH Notify</string>
  <key>CFBundleDisplayName</key><string>DSH Notify</string>
  <key>CFBundleExecutable</key><string>dsh-notify-helper</string>
  <!-- The banner's icon comes from the owning app's bundle icon. -->
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <!-- No Dock icon: the app is a banner owner, not a window. -->
  <key>LSUIElement</key><true/>
  <!-- Banners, not alerts: the click must not require a decision. -->
  <key>NSUserNotificationAlertStyle</key><string>banner</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

# Ad-hoc signature: enough for macOS to treat the bundle as a real app. It is
# not a Developer ID, so the notification identity is this install's, and
# re-signing invalidates whatever the system already granted.
codesign --force --deep --sign - "$app" >/dev/null 2>&1 || echo "warning: codesign failed; the helper may not be able to post banners"

# A bundle that travelled through a zip arrives with its signature broken and
# its quarantine flag set, macOS then refuses to launch it at all, and the
# re-sign that fixes it invalidates whatever notification permission the system
# already granted. So the app is built here instead of shipped, and no marker
# is left: the signature this script just made IS the local one. Set
# SDN_SHIP_MARKER=1 to park the marker anyway, for a bundle about to be copied.
if [ "${SDN_SHIP_MARKER:-0}" = "1" ]; then
  xattr -w local.dsh.notify.needs-resign 1 "$app"
fi

echo "built: $app"
