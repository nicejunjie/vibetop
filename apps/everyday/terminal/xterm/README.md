# xterm.js, kept in the repository

The terminal emulator the terminal page draws with. Upstream files, unchanged except that the
`sourceMappingURL` line is dropped. MIT, see `LICENSE`. They deploy flat: `/xterm.js`, ...

| File | npm package | Version |
|---|---|---|
| `xterm.js` (and the CSS inlined in `../terminal-page.src.html`) | `@xterm/xterm` | 5.5.0 |
| `xterm-canvas.js` | `@xterm/addon-canvas` | 0.7.0 |
| `xterm-fit.js` | `@xterm/addon-fit` | 0.10.0 |
| `xterm-web-links.js` | `@xterm/addon-web-links` | 0.11.0 |
| `xterm-unicode11.js` | `@xterm/addon-unicode11` | 0.8.0 |

`terminal-kbd.js` reaches into xterm's private `_core`, and 6.0 has no canvas renderer: an upgrade
needs the whole terminal test pass, on a phone too. Change `?v=` in `../terminal-page.src.html` with
any of these files (a test holds the two together).
