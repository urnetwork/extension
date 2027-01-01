# URnetwork Browser Extension

A cross-browser extension for [URnetwork](https://ur.io), built with:

- [Vite](https://vitejs.dev)
- [React](https://react.dev)
- [TypeScript](https://www.typescriptlang.org)
- [CRXJS Vite Plugin](https://crxjs.dev/vite-plugin)
- Manifest V3

---

## Install

Install the extension from your browser's store, which also keeps it up to date:

- [Chrome Web Store](https://chromewebstore.google.com/detail/urnetwork/kpnklgbgjkihebbieiggfeokkddjbkfb) (Chrome and Chromium)
- [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/urnetwork/jegjndonglfogpmldpmokincfecdombi)
- [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/urnetwork/)

The next two sections are for a package you [built from source](#build-from-source).
A build puts it in the `release/` folder:

| File | Browser |
|------|---------|
| `crx-@urnetwork-extension-<version>.zip` | Chrome / Chromium / Edge |
| `crx-@urnetwork-extension-<version>-firefox.zip` | Firefox |

---

## Install your own build on Chrome / Chromium / Edge

1. Open `chrome://extensions/` in your browser.
2. Enable **Developer mode** (toggle in the top-right).
3. Drag and drop the Chrome ZIP file (`crx-@urnetwork-extension-<version>.zip`) onto the extensions page.
4. The extension should install automatically.
5. Click the puzzle-icon in the toolbar and pin URnetwork for easy access.

### Alternative: load unpacked

1. Extract the ZIP to a folder.
2. Open `chrome://extensions/` and enable **Developer mode**.
3. Click **Load unpacked** and select the extracted folder.

---

## Install your own build on Firefox

Firefox requires a temporary install through `about:debugging`. This is because your build is packaged as an unsigned extension ZIP.

1. Open Firefox.
2. Navigate to `about:debugging`.
3. Click **This Firefox** on the left.
4. Click **Load Temporary Add-on…**.
5. Select the Firefox ZIP file (`crx-@urnetwork-extension-<version>-firefox.zip`) and open it.
6. The extension icon will appear in the toolbar.

> ⚠️ Temporary add-ons remain installed only for the current Firefox session. You will need to repeat these steps after restarting Firefox.

---

## Build from source

### Requirements

- [Node.js](https://nodejs.org/) 22+
- [npm](https://www.npmjs.com/)
- Git
- [Go](https://go.dev/) (builds the sdk wasm)

### Clone the repositories

The extension builds against the [URnetwork sdk](https://github.com/urnetwork/sdk)
checked out beside it, not a published npm package: its TypeScript source
(`../sdk/js/src`, aliased in `sdk-source.ts`, `tsconfig.app.json` and
`tsconfig.sdk.json`) and its wasm (`../sdk/js/wasm`, which
`scripts/sync-sdk.js` builds before every build when it is missing or when a
source it is compiled from has changed: the sdk's, or that of a module the sdk
takes from a checkout beside it, such as `../connect`).

```bash
git clone git@github.com:urnetwork/sdk.git
git clone git@github.com:urnetwork/extension.git
npm ci --prefix sdk/js
cd extension
```

### Install dependencies

```bash
npm ci
```

### Build for Chrome

```bash
npm run build
```

Output is generated in `dist/` and packaged as:

```
release/crx-@urnetwork-extension-<version>.zip
```

### Build for Firefox

```bash
npm run build:firefox
```

Output is generated in `dist-firefox/` and packaged as:

```
release/crx-@urnetwork-extension-<version>-firefox.zip
```

Vite runs `scripts/patch-firefox-build.js` before checking the Firefox manifest and creating the ZIP. It checks the background scripts, converts a service worker if needed and removes `use_dynamic_url`. The resource matches, permissions and Gecko settings come from the generated manifest. The ZIP contains the same manifest as `dist-firefox/`.

---

## Load a local build in the browser

### Chrome

1. Open `chrome://extensions/`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select the `dist/` directory

### Firefox

1. Open `about:debugging`
2. Click **This Firefox**
3. Click **Load Temporary Add-on…**
4. Select `dist-firefox/manifest.json`

---

## Develop locally

```bash
npm run dev
```

Starts the Vite development server with HMR for the popup UI.

Only this dev server build lets the app bridge talk to local ur.io development
(`http://localhost`, any port). A release build (`npm run build`, `make`)
serves exactly `https://ur.io`, and fails if a dev origin reaches its manifest
(`src/utils/origins.ts`).

---

## Linting

```bash
npm run lint
```

---

## Versioning

The project uses npm for version bumps. Available scripts:

```bash
npm run version:patch   # 0.1.4 -> 0.1.5
npm run version:minor   # 0.1.4 -> 0.2.0
npm run version:major   # 0.1.4 -> 1.0.0
```

The version is read from `package.json` and injected into:

- `manifest.json`
- `__EXTENSION_VERSION__` available in the source code

---

## License

See [LICENSE](./LICENSE).
