import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve(process.argv[2] ?? 'dist-firefox');
const manifestPath = path.join(distDir, 'manifest.json');

if (!fs.existsSync(manifestPath)) {
  throw new Error('dist-firefox/manifest.json not found. Run npm run build:firefox first.');
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

// Modern crxjs respects the firefox-style `background.scripts` input and emits
// the built entry there (e.g. assets/index.ts-*.js) — preserve it. Older crxjs
// emitted `background.service_worker` + a service-worker-loader.js shim, which
// firefox needs translated to `scripts`. Either way the referenced file must
// exist in the dist: a bad name here ships an extension whose background never
// loads (every bridge/proxy feature silently dead).
const existingScripts = Array.isArray(manifest.background?.scripts)
  ? manifest.background.scripts.filter((s) => typeof s === 'string' && s)
  : [];
const scripts = existingScripts.length
  ? existingScripts
  : [manifest.background?.service_worker || 'service-worker-loader.js'];
for (const script of scripts) {
  if (!fs.existsSync(path.join(distDir, script))) {
    throw new Error(`dist-firefox background script missing: ${script}`);
  }
}
manifest.background = {
  scripts,
  type: 'module'
};

// The manifest already has Firefox's permissions, site matches and Gecko settings.
// Leave them in place when dropping the Chrome-only flag.
if (Array.isArray(manifest.web_accessible_resources)) {
  for (const entry of manifest.web_accessible_resources) delete entry.use_dynamic_url;
}

fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(`Patched ${manifestPath} for Firefox.`);
