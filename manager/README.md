# Viking Factory Manager

A Rust management CLI and native macOS menu bar companion for installing and operating compatible factory bundles. The companion calls the same CLI used in automation. It is intended for Apple silicon Macs running macOS 13.5 or newer.

The v0.2.0 preview has passed lifecycle tests, a disposable real Codex mission and a live GitHub download and update acceptance. See [acceptance evidence](docs/acceptance.md) for the exact scope. The companion is Developer ID signed and notarized with a pinned update public key. Download the current setup archive from the [v0.3.0 release](https://github.com/ChaosDeSelva/Viking-Software-Factory/releases/tag/v0.3.0). The bundled Node runtime requires macOS 13.5 or newer. Existing v0.1.0 source releases do not contain installable runtime assets.

## Local development

```sh
cargo test --locked
bash scripts/build-app.sh
open 'dist/Viking Factory.app'
```

The app uses a V menu bar item. Its companion window (titled Viking Factory Companion) provides bundle installation, health checks, service controls, private access codes, update checks, rollback, local logs and metadata diagnostics. Open Heimdall (or Open Factory Window, Command-O) shows the factory's web pages in one app window with a tab each for Heimdall, Sindri, Mimir, Skidbladnir and the docs; Command-1 to Command-5 switch tabs. Sign-ins there persist across launches, downloads are saved to Downloads, and the app appears in the Dock and Command-Tab while that window (or a page's popup) is open, and leaves them again when they close. The window's toolbar has Back, Forward and Reload. Links outside the factory open in your default browser, and Open in browser under More options or in the window's toolbar opens a page there instead. Build with `VIKING_DEBUG=1` to enable Safari's Web Inspector for these pages; such builds cannot be signed for distribution. Quitting the companion leaves managed services running. Use Stop services to stop them. Launch at login is optional.

The first launch opens the companion controls. Double-click **Viking Factory** in Finder while it is running to bring the factory window back on its last selected tab, even if you closed or minimized it.

The CLI is at `target/release/viking`, and is also embedded in the app at `Contents/Resources/viking`.

## Installation and first session

A managed bundle contains Node and npm, the built factory services and their production dependencies. Optional packages contain Skidbladnir, Hulder and Bifrost. Users of a prepared bundle do not need Rust, Xcode, npm or pnpm to build the factory. Git and authenticated agent tools are separate prerequisites; use Health check and Agent sign in for guidance. Cloud accounts are optional and installation does not create cloud resources.

1. Open the companion and choose optional components.
2. Select Install bundle. For the public setup archive, select `factory-manifest.json` inside the extracted `bundle` directory. Keep its package archives alongside it.
3. Run Health check. Install Git and the official Codex and Claude Code tools if needed, then complete their official sign in flows.
4. Start factory and open Heimdall. Access codes displays the private credentials for the current local session.
5. Start workers separately if you selected Skidbladnir. This starts its simulator, not an AWS fleet.

```sh
viking install /path/to/factory-manifest.json skidbladnir hulder bifrost
viking doctor
viking start
viking open heimdall
viking access
viking stop
```

Local manifests are a deliberate trust boundary: installing one executes its packaged software during preflight. Only select a bundle you built or trust. Remote updates require a verified Ed25519 manifest signature in addition to package checksums.

## Get help on the current screen

Choose **Page Guide** in the Factory window or press **Control-Command-G**. The guide follows the selected screen, explains what its status means, and links to the matching section of the operator docs. You can search it with the services stopped. Try “How do I start my first project?”, “Why is my run waiting?” or “Which commit did QA test?” Use Down to focus a result, Return to open it, and Escape to return to the previous page control. Use **Open related guide** for the walkthrough. **Back to previous answer** restores your place. In a browser dashboard, open **Ask** for the current screen’s introduction and documentation link.

## Connect Claude Code or Codex to Jarl

`viking mcp` serves [Jarl](../work/ecosystem/sindri/docs/jarl.md) to an MCP client over stdin and stdout. It runs the Node and MCP server of the active release, so the client's entry survives updates and rollbacks to a release that includes it. Start the factory first.

```sh
claude mcp add --scope user jarl -- "/Applications/Viking Factory.app/Contents/Resources/viking" mcp
codex mcp add jarl -- "/Applications/Viking Factory.app/Contents/Resources/viking" mcp
```

Nothing installs `viking` on your `PATH`. These lines use the copy inside the app at `/Applications`; if the app is elsewhere, use its `Contents/Resources/viking`. From a source build, use `target/release/viking`. For unattended `codex exec` runs, approve Jarl's tools with `-c 'mcp_servers.jarl.tools.tell_jarl.approval_mode="approve"'` and the same for `jarl_updates`.

## Private state and service ownership

Default root: `~/Library/Application Support/Viking Factory`. Override it with `VIKING_HOME` or `--home /absolute/path` for isolated testing. The manager creates private state directories and uses an exclusive operation lock.

Each installation gets distinct launchd labels derived from its root. Ports are checked before startup, and unmanaged services are never stopped. Default ports are 7700, 4310, 4320 and 4380. To coexist with another local factory, configure four unused ports before starting:

```sh
viking config ports 47700 44310 44320 44380
viking config path "$PATH"
```

The manager uses the configured ports for links from Heimdall to the installed worker dashboard and from Skidbladnir back to the core apps. Start the workers separately to make that dashboard available.

Launchd owns the background processes, so closing a terminal does not terminate them. Startup requires service health responses. Shutdown waits for managed ports to close before update data backups are taken. Failed startup is reported with local logs; the manager does not repeatedly relaunch a broken service.

During startup the launcher checks the configured local agent sign-ins before Mimir opens its port. Each check can take up to 30 seconds. The companion reports a failed sign-in with its next step. Choose **View logs** for core service errors. If Skidbladnir is loaded and its dashboard does not answer, **View worker logs** opens its separate startup log.

The companion shows **Running** when both service health endpoints and the Heimdall homepage respond. **Starting or unhealthy** means the core job is loaded and a readiness check failed. **Status unavailable** means the companion could not obtain a status report. Choose **Check health** to see details.

Project state lives in `data`, installed code in `releases`, recovery copies in `backups` and logs in `logs`. Developer checkouts are never modified by installation. `uninstall --confirm` removes managed release files but preserves data, backups and configuration. External repositories and accounts are never removed.

## Updates and recovery

For the 0.3.0 release, replace the companion with the [new app ZIP](https://github.com/ChaosDeSelva/Viking-Software-Factory/releases/download/v0.3.0/Viking-Factory-0.3.0-macos-arm64.zip) before applying the runtime update. The new companion gives current agent login checks enough startup time and uses the existing installation and data.

This installs prebuilt archives. It does not clone repositories, run git pull or compile every project on the operator’s Mac. Source development remains a separate workflow. Projects do not each need a DMG; one companion app manages the collection, while Hulder can also be distributed independently.

Under **Updates**, **Check for updates automatically** controls periodic release checks. Turn it off for a local-only installation. You can still choose **Check for updates** manually. Successful cached results suppress checks for 24 hours; Check updates forces a fresh request. Checks happen only while the companion is running and resume after wake. All eight project release feeds are displayed; only a compatible factory bundle is installable. Individual component releases do not silently update the collection. A bundle can include an updated companion. After installing it, choose Open updated companion from the V menu. This opens the new app and exits the old companion.

Use `channel stable` or `channel preview`. Update selection compares semantic versions and excludes drafts. Stable excludes prereleases. Network failure is reported instead of being interpreted as an available update.

```sh
viking update check --force
viking update apply
viking rollback
viking recover
```

Application checksums and the manifest signature are verified before activation. Archives are bounded, traversal is rejected, and internal links are resolved inside the installation. A staging failure leaves the current version intact. Active or paused missions prevent stopping or updating. Unknown execution state fails closed.

Data is backed up while the managed services are stopped. **Undo last update** restores the prior release and its data backup, saves the replaced data separately, and leaves services stopped. You can install the discarded version again. If an update or rollback is interrupted, choose **Finish interrupted update** or run `viking recover` before installing or starting workers.

Data schema 1 is the only supported schema. Releases that change it are refused until an explicit migration and recovery strategy is implemented. A new schema is never treated as safe just because the application version increased.

## Run a locally built companion

On a Mac with the factory already installed, run these commands from the factory checkout. The first builds the menu bar app. The second packages the checkout, keeps the installed components, and activates the release with the manager’s backup and rollback support.

```sh
manager/scripts/build-app.sh /tmp/viking-local-app
manager/scripts/install-local.sh --offline --companion "/tmp/viking-local-app/Viking Factory.app"
```

A supplied companion runs the update with its embedded manager. Set `VIKING_CLI` to select a different manager explicitly. Offline packaging requires the development dependencies and package caches on the Mac. To reuse a checkout you have already built, add `--skip-build`. After activation, choose **Open updated companion** in the Viking menu. **Check health** shows whether the services and the Heimdall dashboard respond. The previous release and its data backup are available under **Updates**.

During an update, **Saving a rollback backup** means the manager is copying the previous factory data. Running services pause during this step. The companion refreshes every 30 seconds, so you can leave it open and wait for the next status.

## Package a release

Run on the target Apple silicon Mac from a built factory checkout:

```sh
python3 manager/scripts/package-runtime.py \
  --source . --output /tmp/viking-bundle --version 0.3.0 \
  --bifrost /path/to/built/bifrost --hulder /path/to/Hulder.app
```

The bundle carries the `node` that is first on `PATH`, so put an official build from nodejs.org first: the packager refuses a Homebrew `node`, which links Homebrew libraries and would not start once copied. Use `--skip-build` only for an already verified local build. The packager uses production dependency deployments, preserves internal links, carries the Node license and retains project notices. Optional IDE binaries must be built and checked separately. Use `--companion` to include a separately built companion app in coordinated updates. Do not bundle an arbitrary personal IDE build for public release.

For Bifrost, place its `LICENSE` and `NOTICE` beside the supplied binary, as they are in an installed release. When packaging a development build, the packager can also read both files from a `bifrost` source checkout beside the factory checkout.

To make an app with a local bundle included:

```sh
VIKING_BUNDLE_DIR=/tmp/viking-bundle bash manager/scripts/build-app.sh
```

Without `VIKING_SIGN_IDENTITY` this creates an ad hoc local build, not a public distribution. The manager and companion require their own acceptance checks in addition to factory tests.

## Release signing

Create and retain a signing key outside every source repository and release directory:

```sh
cargo run --bin viking-release -- keygen /private/key/location/viking-update.pk8
cargo run --bin viking-release -- sign /private/key/location/viking-update.pk8 /tmp/viking-bundle/factory-manifest.json
```

The first command prints only the public key. Build the trusted public key into the manager with `VIKING_UPDATE_PUBLIC_KEY`. The build script reads the committed `update-public-key.txt` unless an explicit build variable overrides it. This file contains only the public key. Existing installations can explicitly configure their trusted key in private `config.json`; it is never learned automatically from the downloaded manifest.

Use a Developer ID identity for public Mac builds and an existing notarytool Keychain profile:

```sh
VIKING_SIGN_IDENTITY='Developer ID Application: Your Name (TEAMID)' \
  VIKING_UPDATE_PUBLIC_KEY='your public key' \
  bash manager/scripts/build-app.sh
bash manager/scripts/notarize.sh 'manager/dist/Viking Factory.app' your-notary-profile
```

Publish the exact signed `factory-manifest.json`, `factory-manifest.sig` and referenced archives as assets of the matching GitHub release. Do not change the manifest after signing. Source only releases are listed but cannot be installed automatically. No signing private key belongs in Git, app resources, diagnostics or release assets.

## Privacy and diagnostics

Access codes and raw local logs are private. Diagnostic export uses an allowlist of versions and health fields; it excludes paths, logs, environment variables, tokens and project content. The menu bar companion adds no website analytics. Daily update checks contact GitHub and are separate from agent model requests.
