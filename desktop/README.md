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
