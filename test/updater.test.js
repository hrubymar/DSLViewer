'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compareVersions, pickAsset, isTrustedDownloadUrl, checkForUpdate, downloadAsset } =
  require('../src/main/updater');

const assets = [
  { name: 'DSLViewer-0.2.0.AppImage', browser_download_url: 'https://github.com/hrubymar/DSLViewer/releases/download/v0.2.0/DSLViewer-0.2.0.AppImage', size: 100 },
  { name: 'DSLViewer Setup 0.2.0.exe', browser_download_url: 'https://github.com/hrubymar/DSLViewer/releases/download/v0.2.0/DSLViewer.Setup.0.2.0.exe', size: 100 },
  { name: 'DSLViewer-0.2.0-arm64.dmg', browser_download_url: 'https://github.com/hrubymar/DSLViewer/releases/download/v0.2.0/DSLViewer-0.2.0-arm64.dmg', size: 100 },
  { name: 'DSLViewer-0.2.0.dmg', browser_download_url: 'https://github.com/hrubymar/DSLViewer/releases/download/v0.2.0/DSLViewer-0.2.0.dmg', size: 100 },
];

test('compareVersions', () => {
  assert.strictEqual(compareVersions('0.2.0', '0.1.0'), 1);
  assert.strictEqual(compareVersions('v0.2.0', '0.2.0'), 0);
  assert.strictEqual(compareVersions('0.1.9', '0.2.0'), -1);
  assert.strictEqual(compareVersions('1.0', '0.9.9'), 1);
});

test('pickAsset per platform and arch', () => {
  assert.match(pickAsset(assets, 'linux', 'x64').name, /AppImage/);
  assert.match(pickAsset(assets, 'win32', 'x64').name, /\.exe$/);
  assert.match(pickAsset(assets, 'darwin', 'arm64').name, /arm64\.dmg$/);
  assert.strictEqual(pickAsset([], 'linux', 'x64'), null);
});

test('trusted download url', () => {
  assert.ok(isTrustedDownloadUrl(assets[0].browser_download_url));
  assert.ok(!isTrustedDownloadUrl('https://github.com/someone/else/releases/download/v1/x.exe'));
  assert.ok(!isTrustedDownloadUrl('http://github.com/hrubymar/DSLViewer/releases/download/v1/x.exe'));
});

function fakeFetch(release) {
  return async () => ({
    ok: true, status: 200,
    json: async () => release,
    headers: { get: () => null },
  });
}

test('checkForUpdate: update available / up to date / no release', async () => {
  const release = { tag_name: 'v0.2.0', html_url: 'https://github.com/hrubymar/DSLViewer/releases/tag/v0.2.0', assets };
  const update = await checkForUpdate('0.1.0', 'linux', 'x64', fakeFetch(release));
  assert.strictEqual(update.status, 'update-available');
  assert.strictEqual(update.latestVersion, '0.2.0');
  assert.match(update.asset.name, /AppImage/);

  const current = await checkForUpdate('0.2.0', 'linux', 'x64', fakeFetch(release));
  assert.strictEqual(current.status, 'up-to-date');

  const none = await checkForUpdate('0.1.0', 'linux', 'x64',
    async () => ({ ok: false, status: 404, headers: { get: () => null } }));
  assert.strictEqual(none.status, 'no-release');
});

test('downloadAsset verifies sha256 and rejects HTML', async () => {
  const payload = Buffer.alloc(2 * 1024 * 1024, 7);
  const digest = 'sha256:' + crypto.createHash('sha256').update(payload).digest('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-test-'));
  const fetchOk = async () => ({
    ok: true, status: 200,
    headers: { get: () => String(payload.length) },
    body: (async function* () { yield payload; })(),
  });
  const asset = { name: 'DSLViewer-0.2.0.AppImage', url: assets[0].browser_download_url, size: payload.length, digest };
  const file = await downloadAsset(asset, dir, null, fetchOk);
  assert.strictEqual(fs.statSync(file).size, payload.length);

  await assert.rejects(
    downloadAsset({ ...asset, digest: 'sha256:' + '0'.repeat(64) }, dir, null, fetchOk),
    /SHA-256/);

  const fetchHtml = async () => ({
    ok: true, status: 200,
    headers: { get: () => '20' },
    body: (async function* () { yield Buffer.from('<!DOCTYPE html><html>'); })(),
  });
  await assert.rejects(downloadAsset({ ...asset, digest: null }, dir, null, fetchHtml), /instalátor/);
});
