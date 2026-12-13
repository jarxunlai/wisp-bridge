#!/usr/bin/env bash
set -euo pipefail

LAUNCHER_APP="$HOME/Applications/WispBridgeLauncher.app"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ "${1:-}" == "--uninstall" || "${1:-}" == "-u" ]]; then
  if [[ -d "$LAUNCHER_APP" ]]; then
    if [[ -x "$LSREGISTER" ]]; then
      "$LSREGISTER" -u "$LAUNCHER_APP" 2>/dev/null || true
    fi
    rm -rf "$LAUNCHER_APP"
  fi
  echo "已卸载 wisp-bridge:// 按需唤起器。"
  exit 0
fi

BIN_PATH=""
if [[ -x "$SCRIPT_DIR/wisp_bridge" ]]; then
  BIN_PATH="$SCRIPT_DIR/wisp_bridge"
elif [[ -x "$SCRIPT_DIR/target/release/wisp_bridge" ]]; then
  BIN_PATH="$SCRIPT_DIR/target/release/wisp_bridge"
else
  echo "未找到可执行文件 wisp_bridge，请先在仓库目录执行：cargo build --release --locked" >&2
  exit 1
fi

mkdir -p "$HOME/Applications"
rm -rf "$LAUNCHER_APP"
mkdir -p "$LAUNCHER_APP/Contents/MacOS"

cat > "$LAUNCHER_APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>launcher</string>
  <key>CFBundleIdentifier</key>
  <string>com.wisp-bridge.launcher</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>WispBridgeLauncher</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key>
      <string>Wisp Bridge Launcher</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>wisp-bridge</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
EOF

cat > "$LAUNCHER_APP/Contents/MacOS/launcher" <<EOF
#!/bin/sh
if [ -x "$BIN_PATH" ]; then
  if ! pgrep -x wisp_bridge >/dev/null 2>&1; then
    cd "$SCRIPT_DIR" 2>/dev/null || true
    nohup "$BIN_PATH" --quiet </dev/null >/dev/null 2>&1 &
  fi
fi
exit 0
EOF
chmod +x "$LAUNCHER_APP/Contents/MacOS/launcher"

if [[ -x "$LSREGISTER" ]]; then
  "$LSREGISTER" -f "$LAUNCHER_APP"
fi

echo "已注册 macOS 按需唤起协议 wisp-bridge://（未配置开机自启或后台守护）："
echo "  URL 唤起器: $LAUNCHER_APP"
echo "  可执行文件: $BIN_PATH"
