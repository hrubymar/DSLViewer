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

/** Semver-ish compare including prerelease: 0.29.0-beta < 0.29.0,
 *  and a prerelease of a newer core still beats an older release
 *  (0.29.0-beta > 0.28.0). Build metadata (+...) is ignored. */
function parseVersion(value) {
  const text = String(value || '').trim().replace(/^v/i, '');
  const [coreAndPre] = text.split('+');
  const dash = coreAndPre.indexOf('-');
  const core = (dash >= 0 ? coreAndPre.slice(0, dash) : coreAndPre)
    .split('.').map(n => parseInt(n, 10) || 0);
  const prerelease = dash >= 0
    ? coreAndPre.slice(dash + 1).split('.').filter(x => x !== '')
    : null;
  return { core, prerelease };
}
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const diff = (pa.core[i] || 0) - (pb.core[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease) return 1; // release > prerelease
  if (!pb.prerelease) return -1;
  for (let i = 0; i < Math.max(pa.prerelease.length, pb.prerelease.length); i++) {
    const xa = pa.prerelease[i];
    const xb = pb.prerelease[i];
    if (xa === undefined) return -1; // shorter prerelease < longer
    if (xb === undefined) return 1;
    const na = /^\d+$/.test(xa) ? Number(xa) : null;
    const nb = /^\d+$/.test(xb) ? Number(xb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) return -1; // numeric < alphanumeric
    else if (nb !== null) return 1;
    else if (xa !== xb) return xa > xb ? 1 : -1;
  }
  return 0;
}

const ARCH_ALIASES = {
  x64: ['x64', 'amd64', 'x86_64', 'x86-64', 'intel'],
  arm64: ['arm64', 'aarch64', 'apple-silicon', 'silicon'],
  ia32: ['ia32', 'x86', 'i386', 'i686'],
  arm: ['armv7', 'armhf'],
};
function archTokensIn(name) {
  const lower = name.toLowerCase();
  const found = [];
  for (const [arch, aliases] of Object.entries(ARCH_ALIASES)) {
    // x86 alone must not match x86_64 (that is x64)
    if (aliases.some(a => a === 'x86'
      ? /(^|[^0-9a-z])x86(?![_\-]?64)/.test(lower)
      : lower.includes(a))) found.push(arch);
  }
  return found;
}
function pickAsset(assets, platform, arch, options = {}) {
  const list = (Array.isArray(assets) ? assets : [])
    .filter(a => a && a.browser_download_url && a.name);
  const byExt = (ext) => list.filter(a => a.name.toLowerCase().endsWith(ext));
  let candidates = [];
  if (platform === 'win32') {
    // Prefer the NSIS setup/installer over a portable build.
    const score = (a) => {
      const name = a.name.toLowerCase();
      if (/portable/.test(name)) return 2;
      if (/setup|installer|install/.test(name)) return 0;
      return 1;
    };
    candidates = byExt('.exe').sort((a, b) => score(a) - score(b));
  } else if (platform === 'darwin') candidates = byExt('.dmg');
  else if (platform === 'linux') {
    // Running as AppImage -> update the AppImage; installed via a
    // package (no APPIMAGE env) -> prefer .deb over an AppImage the
    // user would have to manage by hand.
    const preferAppImage = options.isAppImage !== false;
    const first = preferAppImage ? byExt('.appimage') : byExt('.deb');
    const second = preferAppImage ? byExt('.deb') : byExt('.appimage');
    candidates = first.length ? first : second;
  }
  if (!candidates.length) return null;
  if (arch) {
    const match = candidates.find(a => archTokensIn(a.name).includes(arch));
    if (match) return match;
    // No asset for this arch: only fall back to an asset that carries
    // no arch marker at all (universal build), never to a wrong-arch one.
    const universal = candidates.find(a => archTokensIn(a.name).length === 0);
    return universal || null;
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
const CHECK_TIMEOUT_MS = 15000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30000;

function updateError(message, messageKey, messageParams) {
  const error = new Error(message);
  error.messageKey = messageKey;
  error.messageParams = messageParams || {};
  return error;
}

async function checkForUpdate(currentVersion, platform, arch, fetchFn, options = {}) {
  const doFetch = fetchFn || globalThis.fetch;
  let response;
  try {
    response = await doFetch(RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'DSLViewer' },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (e) {
    return { status: 'error', messageKey: 'updateCheckFailedDetail', messageParams: { detail: e.message },
      message: `Kontrola verze selhala: ${e.message}` };
  }
  if (response.status === 404) {
    return { status: 'no-release', messageKey: 'noRelease',
      message: 'Zatím neexistuje žádná vydaná verze (GitHub Release).' };
  }
  if (!response.ok) {
    return { status: 'error', messageKey: 'updateCheckFailedHttp', messageParams: { status: response.status },
      message: `Kontrola verze selhala (HTTP ${response.status}).` };
  }
  let release;
  try {
    release = await response.json();
  } catch (e) {
    return { status: 'error', messageKey: 'updateCheckInvalidResponse',
      message: 'Kontrola verze selhala: server vrátil neplatnou odpověď.' };
  }
  if (!release || typeof release !== 'object') {
    return { status: 'error', messageKey: 'updateCheckInvalidResponse',
      message: 'Kontrola verze selhala: server vrátil neplatnou odpověď.' };
  }
  const latestVersion = String(release.tag_name || '').replace(/^v/, '');
  if (!latestVersion || compareVersions(latestVersion, currentVersion) <= 0) {
    return { status: 'up-to-date', currentVersion, latestVersion: latestVersion || currentVersion };
  }
  const asset = pickAsset(Array.isArray(release.assets) ? release.assets : [], platform, arch, options);
  if (!asset) {
    return {
      status: 'update-available', currentVersion, latestVersion,
      releaseUrl: release.html_url, asset: null,
      messageKey: 'updateNoInstaller', messageParams: { version: latestVersion },
      message: `Je dostupná verze ${latestVersion}, ale pro tuto platformu v releasu chybí instalátor.`,
    };
  }
  if (!isTrustedDownloadUrl(asset.browser_download_url)) {
    return { status: 'error', messageKey: 'updateUntrustedUrl',
      message: 'Instalátor nemá důvěryhodnou adresu ke stažení, aktualizace byla zastavena.' };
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
  if (!isTrustedDownloadUrl(asset.url)) {
    throw updateError('Nedůvěryhodná adresa instalátoru.', 'updateUntrustedUrl');
  }
  const baseName = path.basename(String(asset.name || ''));
  if (!/\.(exe|dmg|appimage|deb)$/i.test(baseName)) {
    throw updateError('Nečekaný typ instalátoru.', 'updateBadInstallerType');
  }
  const doFetch = fetchFn || globalThis.fetch;
  // Idle timeout: abort when no chunk arrives for a while, so a stalled
  // connection cannot wedge the update flow (and its UI flags) forever.
  const controller = new AbortController();
  let idleTimer = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(
      updateError('Stahování instalátoru vypršelo (žádná data).', 'updateDownloadTimeout')),
    DOWNLOAD_IDLE_TIMEOUT_MS);
    if (idleTimer.unref) idleTimer.unref();
  };
  armIdle();
  let response;
  try {
    response = await doFetch(asset.url, {
      headers: { 'User-Agent': 'DSLViewer' },
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(idleTimer);
    if (e && e.messageKey) throw e;
    throw updateError(`Stažení instalátoru selhalo: ${e.message}`,
      'updateDownloadFailedDetail', { detail: e.message });
  }
  if (!response.ok) {
    clearTimeout(idleTimer);
    throw updateError(`Stažení instalátoru selhalo (HTTP ${response.status}).`,
      'updateDownloadFailedHttp', { status: response.status });
  }
  fs.mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
  const destination = path.join(destinationDir, baseName);
  // Write to an unpredictable sibling with O_EXCL, then rename: a
  // pre-planted symlink at the final path is never followed.
  const partial = path.join(destinationDir,
    `.partial-${crypto.randomBytes(8).toString('hex')}`);
  if (!response.body) {
    throw updateError('Stažení instalátoru selhalo (prázdná odpověď).',
      'updateDownloadFailedDetail', { detail: 'empty response body' });
  }
  const hash = crypto.createHash('sha256');
  const declaredLength = Number(response.headers.get('content-length'));
  const contentEncoding = String(response.headers.get('content-encoding') || '')
    .toLowerCase();
  const total = declaredLength || asset.size || 0;
  const MAX_BYTES = 500 * 1024 * 1024;
  let received = 0;
  let head = Buffer.alloc(0);
  const out = fs.createWriteStream(partial, { flags: 'wx', mode: 0o600 });
  let streamError = null;
  out.on('error', (e) => { streamError = e; });
  const discard = () => { try { fs.unlinkSync(partial); } catch {} };
  try {
    for await (const chunk of response.body) {
      armIdle();
      received += chunk.length;
      if (asset.size && received > asset.size) {
        throw updateError('Stažený instalátor je větší, než deklaruje release; instalace byla zastavena.',
          'updateTruncated');
      }
      if (received > MAX_BYTES) {
        throw updateError('Instalátor je nečekaně velký, stahování zastaveno.',
          'updateTooLarge');
      }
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
    clearTimeout(idleTimer);
    out.destroy();
    discard();
    if (controller.signal.aborted && controller.signal.reason &&
        controller.signal.reason.messageKey) throw controller.signal.reason;
    throw e;
  }
  clearTimeout(idleTimer);
  await new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve()));
  // A truncated download must never be installed: the byte count has
  // to match both the release asset size and (unless the body was
  // content-encoded, where fetch already decoded it) Content-Length.
  const expectedSizes = [];
  if (asset.size) expectedSizes.push(Number(asset.size));
  if (declaredLength && (!contentEncoding || contentEncoding === 'identity')) {
    expectedSizes.push(declaredLength);
  }
  if (expectedSizes.some(expected => expected !== received)) {
    discard();
    throw updateError('Stahování instalátoru bylo useknuté (nesouhlasí velikost); instalace byla zastavena.',
      'updateTruncated');
  }
  // A release URL can return an HTML error page instead of the package.
  if (received < 1024 * 1024 || head.toString('utf8').toLowerCase().includes('<!doctype')) {
    discard();
    throw updateError('Stažený soubor nevypadá jako instalátor (možná chybová stránka).',
      'updateNotInstaller');
  }
  if (asset.digest && /^sha256:/i.test(String(asset.digest))) {
    const expected = String(asset.digest).slice('sha256:'.length).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      discard();
      throw updateError('Kontrolní součet SHA-256 staženého instalátoru nesouhlasí, instalace byla zastavena.',
        'updateChecksumMismatch');
    }
    const actual = hash.digest('hex');
    if (actual !== expected) {
      discard();
      throw updateError('Kontrolní součet SHA-256 staženého instalátoru nesouhlasí, instalace byla zastavena.',
        'updateChecksumMismatch');
    }
  }
  try { fs.unlinkSync(destination); } catch {}
  fs.renameSync(partial, destination);
  return destination;
}

module.exports = { REPO, RELEASES_API, compareVersions, pickAsset, isTrustedDownloadUrl, checkForUpdate, downloadAsset };
