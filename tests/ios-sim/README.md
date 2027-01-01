# iPhone tests in the iOS Simulator

Real iOS Safari with real touches, the real soft keyboard, iOS's own menus and the app
installed on the Home Screen. Playwright's WebKit has none of these; two releases (v1.38.260,
.261) guessed at them and were wrong.

    tests/ios-sim/ios.py start --model "iPhone 17 Pro Max"    # boots it, half a minute
    tests/ios-sim/ios.py check                                # keyboard, long-press, paste
    tests/ios-sim/ios.py table                                # a .csv in Files: scroll, sort, search
    tests/ios-sim/ios.py limit                                # ⏱: "when the limit resets", once and repeated
    tests/ios-sim/ios.py sweep --out DIR                      # every app: screenshots, audit.json
    tests/ios-sim/ios.py stop

`start --root CHECKOUT` serves another checkout's pages, e.g. to see a bug on old code. A
second model runs beside the first with another `--port`; more than two overload a small Mac.
For anything else write a few lines against `ios.Phone`: `open`, `open_installed`, `tap`,
`hold`, `swipe`, `pinch`, `type`, `shot`, `js`, `log`, `tree`, `rotate`.

It needs a Mac with Xcode, reachable over ssh with a key. Its ssh name goes in
`~/.config/vibetop/ios-sim-host` or `$VIBETOP_IOS_HOST`; it is not in the repo. On the Mac
everything lives in `~/ios-sim`. Once there, and the first again after every Xcode update:

    sudo xcodebuild -runFirstLaunch
    xcodebuild -downloadPlatform iOS          # about 8 GB

**How it works.** `ios.py` copies the flat web root to the Mac and tunnels one port. `srv.py`
serves it on the Mac's localhost with made-up data (`data.py`) and a fake terminal socket
(`fake.js`), so no live terminal is touched. `Tests/Agent.swift` runs in the simulator and
does what it is told: fingers, screenshots, rotation. JavaScript runs in the page itself.

**iPad.** `--model "iPad mini (A17 Pro)"` works too, upright and on its side. A new one starts in "Windowed Apps" (the
app's name in the status bar, a handle in the corner); most real ones are in Full Screen Apps, where the bottom inset
differs (25, not 20). It is in Settings, Multitasking & Gestures. The page starts 32 below the top.

**An older iOS.** Some faults are in one version only. On the Mac: `xcodebuild -downloadPlatform iOS -buildVersion 27.0`
(8 GB), then `xcrun simctl create "vibetop iPad mini 27.0" "iPad mini (A17 Pro)" com.apple.CoreSimulator.SimRuntime.iOS-27-0`,
and `--model "iPad mini 27.0"`.

**Traps.**
- Coordinates are screen points; the page starts below the clock (62 on recent models).
- While iOS shows its "Paste" question Safari is frozen: only touch and screenshot. `tree`
  and `tapLabel` would hang for a minute.
- The simulator window plugs the Mac's own keyboard in and the soft one never shows;
  `mac.sh` turns that off. Quit the window once if it was open before.
- With its window open the simulator shares the Mac's clipboard, both ways. `check` closes the
  window for its minute; do the same (`ios.window(False)`) before `do("clipboard")`.
- iOS's own text menu comes only for a field that got the focus in an *earlier* touch, and
  only if a real touch gave it. `document.activeElement` does not tell the difference.
- ssh that hangs at `SSH2_MSG_KEX_ECDH_REPLY` while ping is fine: this host has two network
  cards on the Mac's subnet, and packets leave by one and come back by the other
  (`docs/dual-homed-network.md`). Further lines in `ios-sim-host` are ssh options, so a
  `ProxyCommand` bound to one card (`SO_BINDTODEVICE`; `ssh -B` does not do it) gets through.
