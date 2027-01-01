#!/bin/bash
# The Mac's half of ios.py: mac.sh MODEL PORT. Boots that model, serves the pages and runs the
# agent until ios.py says quit. Prints READY once the agent can take commands.
cd "$(dirname "$0")" || exit 1
model="$1"; port="$2"; device="vibetop $model"; mkdir -p out
if ! xcodebuild -checkFirstLaunchStatus >/dev/null 2>&1; then
  echo "Xcode was updated and needs its components. On the Mac: sudo xcodebuild -runFirstLaunch"; exit 2
fi
if ! xcrun simctl list devices | grep -qF "    $device ("; then
  runtime=$(xcrun simctl list runtimes | grep -o 'com.apple.CoreSimulator.SimRuntime.iOS[^ ]*' | tail -1)
  [ -n "$runtime" ] || { echo "no iOS simulator. On the Mac: xcodebuild -downloadPlatform iOS"; exit 2; }
  xcrun simctl create "$device" "$model" "$runtime" >/dev/null || exit 2
fi
# Or no soft keyboard shows: the simulator window plugs the Mac's own keyboard in.
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
defaults write com.apple.dt.DeviceKit alwaysSimulateHardwareKeyboard -bool false
# By id: a name alone means the newest iOS, and a device may be kept on an older one.
id=$(xcrun simctl list devices | grep -F "    $device (" | grep -oE '[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}' | head -1)
# Xcode films every run, up to gigabytes, and keeps the films in the simulated phone.
films() {
  [ -n "$id" ] || return 0
  find "$HOME/Library/Developer/CoreSimulator/Devices/$id/data/Containers/Data/InternalDaemon" \
    -path '*/tmp/Attachments/*' -type f -delete 2>/dev/null
}
films
xcrun simctl bootstatus "$device" -b >/dev/null 2>&1
# So it can be watched on the Mac (Xcode 27.3 replaced Simulator.app with DeviceHub).
open -g -a Simulator 2>/dev/null || open -g "$(xcode-select -p)/../Applications/DeviceHub.app"
pkill -f "ios-sim/srv.py $port\$"; sleep 0.5
/usr/bin/python3 "$PWD/srv.py" "$port" >"out/srv-$port.log" 2>&1 &
server=$!; trap 'kill $server 2>/dev/null' EXIT
# One build at a time: two devices share the derived data.
until mkdir out/building 2>/dev/null; do sleep 1; done
xcodebuild build-for-testing -project UI.xcodeproj -scheme UI -destination "generic/platform=iOS Simulator" \
  -derivedDataPath dd >"out/build-$port.log" 2>&1; built=$?
rmdir out/building
[ $built = 0 ] || { grep -E "error:" "out/build-$port.log" | head; exit 1; }
TEST_RUNNER_PORT=$port xcodebuild test-without-building -project UI.xcodeproj -scheme UI \
  -destination "platform=iOS Simulator,id=$id" -derivedDataPath dd >"out/agent-$port.log" 2>&1
grep -aE "error:|\*\* TEST" "out/agent-$port.log" | cut -c1-300 | tail -5
films
