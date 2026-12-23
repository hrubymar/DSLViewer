'use strict';
/**
 * Automatic update check + in-app installation via GitHub Releases.
 * Same approach as PolyMind: poll the latest release, compare versions,
 * download the platform installer, verify its SHA-256 digest when GitHub
 * provides one, then install per platform:
 *   Windows: run the NSIS installer and quit
 *   Linux (AppImage): replace the running AppImage and relaunch
 *   Linux (other) / macOS: open the downloaded package for the user
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO = 'hrubymar/DSLViewer';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`;

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function pickAsset(assets, platform, arch) {
  const list = (assets || []).filter(a => a && a.browser_download_url);
  const byExt = (ext) => list.filter(a => a.name.toLowerCase().endsWith(ext));
  let candidates = [];
  if (platform === 'win32') candidates = byExt('.exe');
  else if (platform === 'darwin') candidates = byExt('.dmg');
  else if (platform === 'linux') candidates = byExt('.appimage').length ? byExt('.appimage') : byExt('.deb');
  if (!candidates.length) return null;
  if (arch) {
    const archMatch = candidates.find(a => a.name.toLowerCase().includes(arch.toLowerCase()));
    if (archMatch) return archMatch;
  }
  return candidates[0];
}

function isTrustedDownloadUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' &&
      u.hostname === 'github.com' &&
      u.pathname.startsWith(`/${REPO}/releases/download/`);
  } catch { return false; }
}

/**
 * Returns { status: 'up-to-date'|'update-available'|'no-release'|'error', ... }
 */
async function checkForUpdate(currentVersion, platform, arch, fetchFn) {
  const doFetch = fetchFn || globalThis.fetch;
  let response;
  try {
    response = await doFetch(RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'DSLViewer' },
    });
  } catch (e) {
    return { status: 'error', message: `Kontrola verze selhala: ${e.message}` };
  }
  if (response.status === 404) {
    return { status: 'no-release', message: 'Zatím neexistuje žádná vydaná verze (GitHub Release).' };
  }
  if (!response.ok) {
    return { status: 'error', message: `Kontrola verze selhala (HTTP ${response.status}).` };
  }
  const release = await response.json();
  const latestVersion = String(release.tag_name || '').replace(/^v/, '');
  if (!latestVersion || compareVersions(latestVersion, currentVersion) <= 0) {
    return { status: 'up-to-date', currentVersion, latestVersion: latestVersion || currentVersion };
  }
  const asset = pickAsset(release.assets, platform, arch);
  if (!asset) {
    return {
      status: 'update-available', currentVersion, latestVersion,
      releaseUrl: release.html_url, asset: null,
      message: `Je dostupná verze ${latestVersion}, ale pro tuto platformu v releasu chybí instalátor.`,
    };
  }
  if (!isTrustedDownloadUrl(asset.browser_download_url)) {
    return { status: 'error', message: 'Instalátor nemá důvěryhodnou adresu ke stažení, aktualizace byla zastavena.' };
  }
  return {
    status: 'update-available', currentVersion, latestVersion,
    releaseUrl: release.html_url,
    asset: {
      name: asset.name,
      url: asset.browser_download_url,
      size: asset.size || null,
      digest: asset.digest || null, // "sha256:..." when GitHub provides it
    },
  };
}

async function downloadAsset(asset, destinationDir, onProgress, fetchFn) {
  if (!isTrustedDownloadUrl(asset.url)) throw new Error('Nedůvěryhodná adresa instalátoru.');
  const doFetch = fetchFn || globalThis.fetch;
  const response = await doFetch(asset.url, { headers: { 'User-Agent': 'DSLViewer' } });
  if (!response.ok) throw new Error(`Stažení instalátoru selhalo (HTTP ${response.status}).`);
  fs.mkdirSync(destinationDir, { recursive: true });
  const destination = path.join(destinationDir, path.basename(asset.name));
  const hash = crypto.createHash('sha256');
  const total = Number(response.headers.get('content-length')) || asset.size || 0;
  const MAX_BYTES = 500 * 1024 * 1024;
  let received = 0;
  let head = Buffer.alloc(0);
  const out = fs.createWriteStream(destination);
  let streamError = null;
  out.on('error', (e) => { streamError = e; });
  try {
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > MAX_BYTES) throw new Error('Instalátor je nečekaně velký, stahování zastaveno.');
      if (head.length < 15) head = Buffer.concat([head, chunk]).subarray(0, 15);
      hash.update(chunk);
      if (streamError) throw streamError;
      if (!out.write(chunk)) {
        await new Promise((resolve, reject) => {
          out.once('drain', resolve);
          out.once('error', reject);
        });
      }
      if (onProgress && total) onProgress(Math.min(100, Math.round(received / total * 100)));
    }
  } catch (e) {
    out.destroy();
    try { fs.unlinkSync(destination); } catch {}
    throw e;
  }
  await new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve()));
  // A release URL can return an HTML error page instead of the package.
  if (received < 1024 * 1024 || head.toString('utf8').toLowerCase().includes('<!doctype')) {
    try { fs.unlinkSync(destination); } catch {}
    throw new Error('Stažený soubor nevypadá jako instalátor (možná chybová stránka).');
  }
  if (asset.digest && asset.digest.startsWith('sha256:')) {
    const expected = asset.digest.slice('sha256:'.length).toLowerCase();
    const actual = hash.digest('hex');
    if (actual !== expected) {
      try { fs.unlinkSync(destination); } catch {}
      throw new Error('Kontrolní součet SHA-256 staženého instalátoru nesouhlasí, instalace byla zastavena.');
    }
  }
  return destination;
}

module.exports = { REPO, RELEASES_API, compareVersions, pickAsset, isTrustedDownloadUrl, checkForUpdate, downloadAsset };
