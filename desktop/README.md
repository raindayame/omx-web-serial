# OMX Desktop (Tauri 2)

Offline Windows desktop app for the OMX Web Serial measurement interface.
Web Serial works through WebView2; no browser or network required.

## Build

Requirements: Rust (stable), Node.js.

```sh
cd desktop
npx -y @tauri-apps/cli@^2 build --no-sign
```

The NSIS installer is produced under
`src-tauri/target/release/bundle/nsis/`.

`dist/` contains the web interface (same files as the repository root,
plus settings/about pages and the watermark). When the web interface
changes, copy the updated files into `dist/` before releasing.

## Code signing policy

Free code signing provided by SignPath.io, certificate by SignPath Foundation.

- Author: Z.H.S
- Reviewer: Z.H.S
- Approver: Z.H.S

Only release builds produced by the GitHub Actions workflow in this
repository are submitted for signing. Privacy: the app collects no
personal data and works fully offline.

## Multi-device (v1.1.0, unreleased working copy)

`dist/` now carries the multi-device tab layer (same architecture as the
web preview): per-board tabs, shared timer / measure mode / recording,
per-board raw CSV plus merged CSV, per-board Rair / ADC calibration / RL.
Desktop differences kept: no report button, ESP32 only (no instrument
mode), logo watermark, settings/about pages. Measure mode (`measure.js`)
is included.

Tab labels show the real COM name (e.g. `COM3 · 16ch`). Web Serial
`getInfo()` only exposes VID/PID, so the Rust side adds one enumeration
command, `list_serial_ports` (serialport crate, SetupAPI on Windows),
returning port name + VID/PID; transport stays on Web Serial. The
frontend matches VID/PID against the enumeration (logic in
`dist/multi-core.js` `matchComPort`): candidates sorted by COM number,
names already claimed by other tabs excluded, a board's previous COM
name kept across reconnects. Boards sharing VID/PID cannot be told
apart by VID/PID alone, so they are paired in connect order vs
enumeration order and the log notes the ambiguity; double-click a tab
to rename (a custom name wins over the COM label; renaming back to the
COM name clears the custom name). If enumeration/matching fails, tabs
fall back to board numbers (板1, 板2, …).

Tests (Node, no hardware): `node test/multi.test.js`,
`node test/single.test.js`, `node test/dom-smoke.test.js`
(`test/sim.js` is test-only and not shipped in `dist/`).
