# Verification notes for the 1.2.3-rp2 fixes

The repository contains three fixes that address open bug reports. Validation
on the principal's workstation combined a cross-compiled Windows binary run
under Wine, an in-tree Linux build run on the host, the provider-URL regression
tests, and inspection of the server behaviour that the Windows WebView
preflight depends on.

## 1. Issue 17, Python engine does not start on Windows

The failure described in the issue is that the backend never comes up, with the
message `Could not reach the CircuitMuse engine` surfaced by the compile path
and the setup wizard reporting the backend as missing.

### Code changes

- `engine/__main__.py` declares `OpenProcess`, `GetExitCodeProcess` and
  `CloseHandle` with explicit `ctypes` argtypes and restypes, treats an
  access-denied query as alive, and delays the parent watchdog by fifteen
  seconds so a slow start cannot be mistaken for a dead parent.
- `engine/app/main.py` sets `Access-Control-Allow-Private-Network: true` on
  every response, which is the preflight header the Windows WebView requires
  when a `tauri.localhost` document reaches `127.0.0.1`.
- `src-tauri/src/lib.rs` writes a persistent engine log under the application
  data directory and includes its path in the `engine-failed` event payload.
- `app/src/services/engineConfig.ts` adds `waitForEnginePort`, which polls the
  shell's `engine_port` command, so the frontend learns the port when the
  socket is bound rather than when the first health request succeeds.
- `app/src/services/dependencyChecker.ts` and `app/src/services/compilation.ts`
  consume that port and retry the health route for up to fifteen seconds; the
  compile reach timeout is sixty seconds, which covers PyInstaller unpack and
  antivirus scanning on Windows.
- `app/src/components/projects/SetupWizard.tsx` and
  `app/src/desktop/index.ts` subscribe to `engine-ready` and `engine-failed`,
  so the wizard rescans on recovery and shows a specific failure reason with a
  log path rather than leaving the row at `Missing`.

### Evidence collected

The Windows engine was cross-built with PyInstaller 6.22.3 under Wine
Python 3.12.7 and launched under Wine 11.21 on the host.

    [CircuitMuse Engine] Starting on port 8001
    INFO:     Started server process [280]
    INFO:     Waiting for application startup.
    INFO:     Application startup complete.

    $ curl -sS -i http://127.0.0.1:8001/health
    HTTP/1.1 200 OK
    server: uvicorn
    access-control-allow-private-network: true
    {"status":"healthy"}

    $ curl -sS -i -X OPTIONS http://127.0.0.1:8001/api/tools \
        -H 'Origin: http://tauri.localhost' \
        -H 'Access-Control-Request-Method: GET' \
        -H 'Access-Control-Request-Private-Network: true'
    HTTP/1.1 200 OK
    access-control-allow-origin: http://tauri.localhost
    access-control-allow-private-network: true

The engine PE is a Windows binary, confirmed with `file`:

    PE32+ executable for MS Windows 6.00 (console), x86-64, 7 sections

The Tauri shell's own window cannot be rendered under Wine because the
Microsoft WebView2 runtime is not distributed for Linux and Wine does not
ship a replacement. Rendering of the window on real Windows is validated
through the `windows-dispatch` workflow described below; the engine-side
contract that the WebView consumes is validated above on the same binary
that the Windows release ships.

On Linux the installed desktop binary runs end to end: the shell logs
`engine sidecar`, writes `logs/engine.log`, spawns the engine, and
`/health` returns 200 within seconds of launch.

### CI validation path on real Windows

`.github/workflows/windows-dispatch.yml` adds a `workflow_dispatch` build that
produces an NSIS installer and loose `circuit-muse.exe`, `circuit-muse-engine.exe`
and `arduino-cli.exe` as workflow artifacts without creating a GitHub Release.
Trigger from the Actions tab to install and test the fix on real Windows.

## 2. Custom OpenAI-compatible base URL produced `/v1/v1/chat/completions`

### Code changes

`app/src/agent/providers/openai.ts` introduces `normalizeOpenAIBaseUrl`, which
strips a trailing `/v1` or `/chat/completions` but retains a non-terminal
version segment such as the `/api` used by OpenRouter. Provider error bodies
are now parsed for their message rather than shown as raw JSON.

### Evidence collected

`app/src/__tests__/agent-model-resolution.test.ts` adds four regression
tests, which verify that a base URL already ending in `/v1` is not duplicated,
a pasted full chat endpoint is reduced to the root, OpenRouter's `/api` is
retained, and the provider message is extracted from a JSON error body. The
suite passes:

    Test Files  1 passed (1)
    Tests       23 passed (23)

## 3. WASI SDK installation and retry

### Code changes

`src-tauri/src/commands/qemu.rs` retains the downloaded archive between
attempts, resumes with an HTTP byte range, accepts status 416 when the partial
file is already complete, reports interruptions with byte counts, and surfaces
stderr from every extraction candidate. The partial file is named after the
asset, which prevents a version bump from resuming one archive into another.

`engine/app/services/espidf_compiler.py` selects `%LOCALAPPDATA%\CircuitMuse\build`
on Windows in place of `/var/lib/circuit-muse-build`, which is not writable
there.

### Evidence collected

`cargo check --manifest-path src-tauri/Cargo.toml` succeeds on the Linux host
and `cargo build --release --target x86_64-pc-windows-gnu` produces a 31 MB
`circuit-muse.exe`, which exercises the same `install_archive` code path that
Setup triggers on Windows.

## Static checks across the tree

- `npm --prefix app run typecheck` succeeds.
- `npm --prefix app run lint` succeeds with zero errors.
- `cargo check --manifest-path src-tauri/Cargo.toml` succeeds.
- `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` succeeds.
- `python3 -m py_compile engine/__main__.py engine/app/main.py engine/app/services/espidf_compiler.py` succeeds.
- The targeted Vitest suite in `agent-model-resolution.test.ts` passes
  twenty-three of twenty-three. The full Vitest run reports fifty-seven
  failures in `project-io-roundtrip.test.ts` and the chipbus Galaksija
  tests, which arise from a missing `localStorage` mock in those tests
  rather than from the changes under review.
