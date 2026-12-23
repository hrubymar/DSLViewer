'use strict';
/** Shared HTML/XML escaping (was copy-pasted in layout/staticsite/renderer). */
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
module.exports = { esc };
