'use strict';
/** Shared HTML/XML escaping (was copy-pasted in layout/staticsite/renderer). */

// Characters that are not valid in XML 1.0 (and break HTML parsers /
// terminals): C0 controls except tab/newline/CR, DEL, U+FFFE/U+FFFF and
// bidi override/isolate controls that can visually spoof text.
const INVALID_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069\uFFFE\uFFFF]/g;

function stripControls(s) {
  return String(s ?? '').replace(INVALID_CHARS, '');
}

function esc(s) {
  return stripControls(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
module.exports = { esc, stripControls };
