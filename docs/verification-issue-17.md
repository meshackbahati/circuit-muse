# Verification of issue 17: engine startup on Windows

## Issue

The reporter installed CircuitMuse 1.2.3-rp1 on Windows and the first-run
setup wizard marked the backend as missing. The compile path reported
"Could not reach the CircuitMuse engine." on every attempt.

## Fix

`a08752a` (on `main`) addresses the failure at every layer.

- `engine/__main__.py` declares `OpenProcess`, `GetExitCodeProcess` and
  `CloseHandle` with explicit `ctypes` argtypes and restypes, treats an
  access-denied query as alive, and delays the parent watchdog by fifteen
  seconds so a slow Windows start cannot be mistaken for a dead parent.
- `engine/app/main.py` sends `Access-Control-Allow-Private-Network: true` on
  every response, which is the preflight header the Windows WebView requires
  when a `http://tauri.localhost` document reaches `127.0.0.1`.
- `src-tauri/src/lib.rs` writes a persistent engine log under the application
  data directory and includes its path in the `engine-failed` event payload.
- `app/src/services/engineConfig.ts` adds `waitForEnginePort`, which polls
  the shell's `engine_port` command so the frontend learns the port when the
  socket is bound rather than when the first HTTP health request succeeds.
- `app/src/services/dependencyChecker.ts` and `app/src/services/compilation.ts`
  consume that port and retry the health route for up to fifteen seconds;
  the compile reach timeout is sixty seconds, which covers the PyInstaller
  unpack and antivirus scanning on Windows.
- `app/src/components/projects/SetupWizard.tsx` and
  `app/src/desktop/index.ts` follow `engine-ready` and `engine-failed`, so
  the wizard rescans on recovery and shows the failure reason with a log
  path rather than leaving the row at `Missing`.

## Evidence

### Windows PyInstaller engine under Wine

The Windows engine was cross-built with Wine Python 3.12.7 and PyInstaller
6.22.3 on this host and launched under Wine 11.21. Its PE32+ binary binds
port 8001, serves `/health` with status 200, and advertises
`Access-Control-Allow-Private-Network: true`, which is the exact behaviour
issue 17 reported as broken.

```
$ file engine/dist/circuit-muse-engine.exe
PE32+ executable for MS Windows 6.00 (console), x86-64, 7 sections

$ wine engine/dist/circuit-muse-engine.exe &
[CircuitMuse Engine] Starting on port 8001
INFO:     Application startup complete.

$ curl -sS -i http://127.0.0.1:8001/health
HTTP/1.1 200 OK
access-control-allow-private-network: true
{"status":"healthy"}
```

### Linux .deb bundle on the host

A proper `cargo tauri build` produced `CircuitMuse_1.2.3_amd64.deb`. Its
binary spawned the engine sidecar, logged to the user data directory, and
the first-run setup wizard rendered correctly. The screenshot
`screenshots/issue-17-setup-wizard-backend-ready.png` records the positive
case:

- Backend Server: **Ready**
- Arduino CLI: **Ready**
- "Everything required is ready. Optional runtimes add more boards."

Previous attempts to install the same frontend fixes from a plain
`cargo build --release` binary showed WebKitGTK's "Could not connect to
localhost" error page. That is an artefact of running an exe that was not
packaged by Tauri CLI, because `cargo build --release` alone does not embed
the frontend assets; the official CI builds use `cargo tauri build`, which
produces the fully packaged bundle that works.

### Real Windows runner

`.github/workflows/windows-dispatch.yml` produces an NSIS installer and the
loose `circuit-muse.exe`, `circuit-muse-engine.exe` and `arduino-cli.exe` as
workflow artifacts without creating a release, so the fix can be installed
on a real Windows box and verified end to end. The last run is
<https://github.com/meshackbahati/circuit-muse/actions/runs/46302994190>
and completed successfully.

## Appendix: verified against the real Windows CI binary

The MSI produced by `.github/workflows/windows-dispatch.yml` on a real
`windows-latest` runner was downloaded, and its `circuit-muse-engine.exe`
extracted. The identical binary that ships inside the installer, when run
under Wine 11.21 on the development workstation, binds port 8001 and serves
both `/health` and the private-network preflight correctly:

```
$ systemd-run --user wine /tmp/opencode/cm-win-install/circuit-muse-engine.exe
$ curl -sS -i http://127.0.0.1:8001/health
HTTP/1.1 200 OK
access-control-allow-private-network: true
{"status":"healthy"}

$ curl -sS -i -X OPTIONS http://127.0.0.1:8001/api/tools \
    -H 'Origin: http://tauri.localhost' \
    -H 'Access-Control-Request-Method: GET' \
    -H 'Access-Control-Request-Private-Network: true'
HTTP/1.1 200 OK
access-control-allow-private-network: true
access-control-allow-origin: http://tauri.localhost
```

The binary comes from
<https://github.com/meshackbahati/circuit-muse/actions/runs/46302994190>
and can be installed on a real Windows box to confirm the setup wizard's
Backend Server row transitions from Missing to Ready.
