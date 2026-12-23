'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findDslFiles, scanFolder, isInsideFolder } = require('../src/main/folder');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-folder-'));
  fs.mkdirSync(path.join(root, 'system-a'), { recursive: true });
  fs.mkdirSync(path.join(root, 'system-b', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'junk'), { recursive: true });
  const dsl = (name) => `workspace "${name}" { model { u = person "U" "d" s = softwareSystem "S" "d" u -> s "uses" }
    views { systemContext s "Context" { include * } systemLandscape "Landscape" { include * } } }`;
  fs.writeFileSync(path.join(root, 'workspace.dsl'), dsl('Root'));
  fs.writeFileSync(path.join(root, 'system-a', 'workspace.dsl'), dsl('A'));
  fs.writeFileSync(path.join(root, 'system-a', 'extra.dsl'), dsl('A extra'));
  fs.writeFileSync(path.join(root, 'system-b', 'nested', 'deep.dsl'), dsl('Deep'));
  fs.writeFileSync(path.join(root, 'node_modules', 'junk', 'ignored.dsl'), dsl('Ignored'));
  fs.writeFileSync(path.join(root, 'broken.dsl'), 'workspace "Broken" { model {');
  fs.writeFileSync(path.join(root, 'readme.md'), '# not dsl');
  return root;
}

test('findDslFiles recurses, skips node_modules, workspace.dsl first', () => {
  const root = fixture();
  const files = findDslFiles(root).map(f => path.relative(root, f));
  assert.ok(!files.some(f => f.includes('node_modules')));
  assert.ok(files.includes('workspace.dsl'));
  assert.ok(files.includes(path.join('system-b', 'nested', 'deep.dsl')));
  const aFiles = files.filter(f => f.startsWith('system-a'));
  assert.strictEqual(path.basename(aFiles[0]), 'workspace.dsl');
});

test('scanFolder returns workspace names and views per file', async () => {
  const root = fixture();
  const { files } = await scanFolder(root);
  const a = files.find(f => f.relativePath === path.join('system-a', 'workspace.dsl'));
  assert.strictEqual(a.workspaceName, 'A');
  assert.deepStrictEqual(a.views.map(v => v.key), ['Context', 'Landscape']);
  const broken = files.find(f => f.name === 'broken.dsl');
  assert.ok(broken.error || broken.views.length === 0);
});

test('isInsideFolder guards path traversal', () => {
  const root = fixture();
  assert.ok(isInsideFolder(root, path.join(root, 'system-a', 'workspace.dsl')));
  assert.ok(!isInsideFolder(root, path.join(root, '..', 'etc', 'passwd')));
  assert.ok(!isInsideFolder(root, root));
});

test('scanFolder marks included model fragments and counts included elements', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dslviewer-include-'));
  fs.mkdirSync(path.join(root, 'model'), { recursive: true });
  fs.writeFileSync(path.join(root, 'model', 'system.dsl'),
    'system = softwareSystem "${NAME}" "Desc" { app = container "App" "Desc" "Node" }');
  fs.writeFileSync(path.join(root, 'workspace.dsl'), `workspace "W" {
    model {
      user = person "User" "Desc"
      !var NAME "System One"
      !include model
      user -> system "Uses"
    }
    views { systemContext system "Context" { include * } }
  }`);
  const { files } = await scanFolder(root);
  const fragment = files.find(f => f.name === 'system.dsl');
  assert.deepStrictEqual(fragment.includedBy, ['workspace.dsl']);
  assert.strictEqual(fragment.isFragment, true);
  const main = files.find(f => f.name === 'workspace.dsl');
  assert.strictEqual(main.elements, 3); // user + included system + its container
  assert.deepStrictEqual(main.views.map(v => v.key), ['Context']);
});
