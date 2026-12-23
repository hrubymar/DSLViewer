'use strict';
/** Static site export (phase 8): index + one page per view with inline SVG,
 *  plus documentation/ADR pages. No external assets: image views only
 *  embed raster data: URLs; remote/absolute/SVG references are shown as
 *  text, never loaded. All pages are rendered before anything is
 *  written, so a rendering failure leaves no half-written site. */
const fs = require('node:fs');
const path = require('node:path');
const { resolveView } = require('./workspace');
const { renderSvg } = require('./layout');

const { esc, stripControls } = require('./text');
const MANIFEST = '.dslviewer-staticsite.json';
const page = (title, body) => stripControls(`<!DOCTYPE html>
<html lang="cs"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem;color:#1c2735;background:#fff}
a{color:#1168bd}nav{margin-bottom:1rem}svg{max-width:100%;height:auto;border:1px solid #d3dbe6}</style>
</head><body>${body}</body></html>`);

/**
 * File name for a view page. Sanitized, never "index.html" (that is the
 * site index), and unique within the export even when distinct view keys
 * sanitize to the same name or differ only by case.
 */
function viewFileNames(views) {
  const used = new Set(['index.html']);
  return views.map(view => {
    let base = String(view.key ?? '').replace(/[^A-Za-z0-9._-]/g, '_')
      .replace(/^\.+/, '').replace(/\.+$/, '');
    if (!base) base = 'view';
    // keep well below filesystem filename limits (255 bytes); the
    // uniqueness handling below disambiguates truncated collisions
    if (base.length > 100) base = base.slice(0, 100).replace(/\.+$/, '');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = `${base}-view`;
    let fileName = `${base}.html`;
    if (used.has(fileName.toLowerCase())) {
      // e.g. view key "index" must not overwrite the site index.html
      fileName = `${base}-view.html`;
      let n = 2;
      while (used.has(fileName.toLowerCase())) fileName = `${base}-view-${n++}.html`;
    }
    used.add(fileName.toLowerCase());
    return fileName;
  });
}

function readManifest(outputDir) {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(outputDir, MANIFEST), 'utf8'));
    if (parsed && Array.isArray(parsed.files)) {
      return parsed.files.filter(f => typeof f === 'string' &&
        path.basename(f) === f && f.endsWith('.html'));
    }
  } catch { /* no previous export */ }
  return [];
}

async function exportStaticSite(workspace, outputDir, options = {}) {
  const views = Array.isArray(workspace.views) ? workspace.views : [];
  const fileNames = viewFileNames(views);
  const viewLinks = views.map((v, i) =>
    `<li><a href="${esc(fileNames[i])}">${esc(v.title || v.key)}</a> (${esc(v.type)})</li>`).join('\n');
  const asArray = (v) => (Array.isArray(v) ? v : []);
  const documentationHtml = (docs) => {
    if (!docs || !(asArray(docs.sections).length || asArray(docs.decisions).length)) {
      return '';
    }
    return asArray(docs.sections).map(s =>
      `<h3>${esc(s && s.title)}</h3><pre>${esc(s && s.content)}</pre>`).join('\n')
      + asArray(docs.decisions).map(d =>
        `<h3>${esc(d && d.title)} (${esc((d && d.status) || '')})</h3>` +
        `<pre>${esc(d && d.content)}</pre>`).join('\n');
  };
  const docsHtml = documentationHtml(workspace.documentation)
    ? '<h2>Dokumentace</h2>' + documentationHtml(workspace.documentation) : '';
  const elementDocs = asArray(workspace.model && workspace.model.elements)
    .filter(e => documentationHtml(e.documentation));
  const elementDocsHtml = elementDocs.length
    ? '<h2>Dokumentace prvků</h2>' + elementDocs.map(e =>
      `<section><h3>${esc(e.name)} (${esc(e.type)})</h3>` +
      `${documentationHtml(e.documentation)}</section>`).join('\n')
    : '';
  const pages = [{
    name: 'index.html',
    html: page(workspace.name,
      `<h1>${esc(workspace.name)}</h1><p>${esc(workspace.description || '')}</p>
     <h2>Pohledy</h2><ul>${viewLinks}</ul>${docsHtml}${elementDocsHtml}`),
  }];
  // render every view page BEFORE writing anything (S15/V6): a failure
  // here must not leave a half-written site behind
  for (let i = 0; i < views.length; i++) {
    const view = views[i];
    let body;
    if (view.type === 'image') {
      const content = String(view.contentLight || view.content ||
        view.imageSource || '').trim();
      // only self-contained raster data URLs are embedded; https://,
      // //host, /absolute/path and data:image/svg+xml (scriptable)
      // references are shown as text, never loaded as assets
      const isEmbeddedRaster =
        /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i
          .test(content);
      body = isEmbeddedRaster
        ? `<img src="${esc(content)}" alt="${esc(view.title || view.key)}" style="max-width:100%">`
        : content
          ? `<p>(image view odkazuje na externí/nepodporovaný obsah, ` +
            `který se do statického webu nevkládá)</p><pre>${esc(content)}</pre>`
          : '<p>(image view bez obsahu)</p>';
      if (view.description) body = `<p>${esc(view.description)}</p>${body}`;
    } else {
      body = await renderSvg(workspace, view, resolveView(workspace, view));
    }
    pages.push({
      name: fileNames[i],
      html: page(view.title || view.key,
        `<nav><a href="index.html">← ${esc(workspace.name)}</a></nav>
       <h1>${esc(view.title || view.key)}</h1>${body}`),
    });
  }

  const previousFiles = readManifest(outputDir);
  const newNames = new Set(pages.map(p => p.name));
  if (!options.force) {
    // never silently overwrite files that are not ours (not listed in
    // the manifest of a previous export into this directory)
    const conflicts = pages.map(p => p.name).filter(name =>
      !previousFiles.includes(name) &&
      fs.existsSync(path.join(outputDir, name)));
    if (conflicts.length) {
      throw new Error('Statický web by přepsal existující soubory, které ' +
        `nepocházejí z předchozího exportu: ${conflicts.join(', ')} ` +
        `(v ${outputDir}). Zvolte prázdný adresář, nebo export ` +
        'zopakujte s volbou force / -force.');
    }
  }
  fs.mkdirSync(outputDir, { recursive: true });
  const written = [];
  const tempFiles = [];
  try {
    for (const { name, html } of pages) {
      const temp = path.join(outputDir, `.${name}.tmp-${process.pid}`);
      tempFiles.push(temp);
      fs.writeFileSync(temp, html);
      fs.renameSync(temp, path.join(outputDir, name));
      written.push(name);
    }
    fs.writeFileSync(path.join(outputDir, MANIFEST),
      JSON.stringify({ files: written }, null, 2) + '\n');
  } catch (e) {
    for (const temp of tempFiles) {
      try { fs.unlinkSync(temp); } catch { /* already renamed/gone */ }
    }
    throw e;
  }
  // clean up pages of views that no longer exist (only files a
  // previous export of ours created, per the manifest)
  for (const stale of previousFiles) {
    if (!newNames.has(stale)) {
      try { fs.unlinkSync(path.join(outputDir, stale)); } catch { /* gone */ }
    }
  }
  return written;
}
module.exports = { exportStaticSite, viewFileNames };
