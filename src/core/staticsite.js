'use strict';
/** Static site export (phase 8): index + one page per view with inline SVG,
 *  plus documentation/ADR pages. No external assets. */
const fs = require('node:fs');
const path = require('node:path');
const { resolveView } = require('./workspace');
const { renderSvg } = require('./layout');

const { esc } = require('./text');
const page = (title, body) => `<!DOCTYPE html>
<html lang="cs"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem;color:#1c2735;background:#fff}
a{color:#1168bd}nav{margin-bottom:1rem}svg{max-width:100%;height:auto;border:1px solid #d3dbe6}</style>
</head><body>${body}</body></html>`;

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

async function exportStaticSite(workspace, outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  const written = [];
  const fileNames = viewFileNames(workspace.views);
  const viewLinks = workspace.views.map((v, i) =>
    `<li><a href="${esc(fileNames[i])}">${esc(v.title || v.key)}</a> (${esc(v.type)})</li>`).join('\n');
  const documentationHtml = (docs) => {
    if (!docs || !((docs.sections || []).length || (docs.decisions || []).length)) {
      return '';
    }
    return (docs.sections || []).map(s =>
      `<h3>${esc(s.title)}</h3><pre>${esc(s.content)}</pre>`).join('\n')
      + (docs.decisions || []).map(d =>
        `<h3>${esc(d.title)} (${esc(d.status || '')})</h3><pre>${esc(d.content)}</pre>`).join('\n');
  };
  const docsHtml = documentationHtml(workspace.documentation)
    ? '<h2>Dokumentace</h2>' + documentationHtml(workspace.documentation) : '';
  const elementDocs = (workspace.model.elements || [])
    .filter(e => documentationHtml(e.documentation));
  const elementDocsHtml = elementDocs.length
    ? '<h2>Dokumentace prvků</h2>' + elementDocs.map(e =>
      `<section><h3>${esc(e.name)} (${esc(e.type)})</h3>` +
      `${documentationHtml(e.documentation)}</section>`).join('\n')
    : '';
  const index = page(workspace.name,
    `<h1>${esc(workspace.name)}</h1><p>${esc(workspace.description || '')}</p>
     <h2>Pohledy</h2><ul>${viewLinks}</ul>${docsHtml}${elementDocsHtml}`);
  fs.writeFileSync(path.join(outputDir, 'index.html'), index);
  written.push('index.html');
  for (let i = 0; i < workspace.views.length; i++) {
    const view = workspace.views[i];
    let body;
    if (view.type === 'image') {
      const content = String(view.contentLight || view.content ||
        view.imageSource || '');
      const isImageRef = content && !content.includes('\n') &&
        /^(data:image\/|https?:\/\/|\/|\.|[\w-]+\.(png|jpe?g|gif|svg|webp)([?#].*)?$)/i
          .test(content.trim());
      body = isImageRef
        ? `<img src="${esc(content.trim())}" alt="${esc(view.title || view.key)}" style="max-width:100%">`
        : content.trim()
          ? `<pre>${esc(content)}</pre>`
          : '<p>(image view bez obsahu)</p>';
      if (view.description) body = `<p>${esc(view.description)}</p>${body}`;
    } else {
      body = await renderSvg(workspace, view, resolveView(workspace, view));
    }
    const html = page(view.title || view.key,
      `<nav><a href="index.html">← ${esc(workspace.name)}</a></nav>
       <h1>${esc(view.title || view.key)}</h1>${body}`);
    fs.writeFileSync(path.join(outputDir, fileNames[i]), html);
    written.push(fileNames[i]);
  }
  return written;
}
module.exports = { exportStaticSite, viewFileNames };
