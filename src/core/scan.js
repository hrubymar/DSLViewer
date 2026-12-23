'use strict';
/**
 * Best-effort textual scan of a DSL file, used when the real parser
 * yields zero elements (include fragments, files the parser cannot
 * handle, work in progress). Finds element definitions, relationships
 * and views by pattern so the panel subfolders are never empty just
 * because validation found nothing.
 *
 * Comments (//, block comments and #) are blanked out before scanning
 * so commented-out definitions never appear. Element ids are qualified
 * with their brace-nesting parents (sys.app vs other.app) so duplicate
 * short ids under different parents stay distinct, matching the real
 * parser's hierarchical ids.
 */
const ELEMENT_TYPES = [
  'person', 'softwareSystem', 'container', 'component', 'customElement',
  'element', 'deploymentNode', 'infrastructureNode', 'containerInstance',
  'softwareSystemInstance', 'deploymentEnvironment', 'group',
];
const VIEW_TYPES = [
  'systemLandscape', 'systemContext', 'container', 'component',
  'deployment', 'dynamic', 'filtered', 'custom', 'image',
];
// Blocks whose contents are not model element definitions.
const SKIP_BLOCKS = ['archetypes', 'styles', 'configuration', 'branding', 'terminology', 'properties', 'perspectives'];

/** Blank out comments, preserving offsets/newlines and string contents. */
function stripComments(text) {
  const out = text.split('');
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"' && text[i] !== '\n') {
        if (text[i] === '\\') i++;
        i++;
      }
      i++;
    } else if ((ch === 'h' || ch === 'H') &&
               /^https?:\/\//i.test(text.slice(i, i + 8))) {
      // a URL is one token: a #fragment inside it is not a comment
      while (i < text.length && !/[\s"{}]/.test(text[i])) i++;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') out[i++] = ' ';
    } else if (ch === '/' && text[i + 1] === '*') {
      out[i] = ' '; out[i + 1] = ' '; i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i < text.length) { out[i] = ' '; out[i + 1] = ' '; i += 2; }
    } else if (ch === '#') {
      // # starts a comment only at a token boundary; inside a bare
      // token (url#fragment, a#b) or as a style colour it does not
      const prev = i > 0 ? text[i - 1] : '\n';
      const colour = /^#[0-9a-fA-F]{3,8}\b/.test(text.slice(i, i + 10)) &&
        /(background|color|colour|stroke)\s*$/i.test(text.slice(Math.max(0, i - 24), i));
      if (!colour && /[\s;{}]/.test(prev)) {
        while (i < text.length && text[i] !== '\n') out[i++] = ' ';
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  return out.join('');
}

/** Spans [start, end) of string literals, so definitions/relationships
 *  mentioned inside descriptions never become ghost elements. */
function stringSpans(text) {
  const spans = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('"""', i)) {
      const end = text.indexOf('"""', i + 3);
      const stop = end === -1 ? text.length : end + 3;
      spans.push([i, stop]);
      i = stop;
    } else if (text[i] === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"' && text[j] !== '\n') {
        if (text[j] === '\\') j++;
        j++;
      }
      spans.push([i, Math.min(j + 1, text.length)]);
      i = j + 1;
    } else {
      i++;
    }
  }
  return spans;
}

function scanDslSource(source) {
  const text = stripComments(String(source || ''));
  const spans = stringSpans(text);
  // binary search: a linear spans.some() per event is quadratic on
  // files with tens of thousands of string literals
  const inString = (index) => {
    let lo = 0;
    let hi = spans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [a, b] = spans[mid];
      if (index <= a) hi = mid - 1;
      else if (index >= b) lo = mid + 1;
      else return true;
    }
    return false;
  };
  const elements = [];
  const byQualified = new Map();
  const views = [];
  const includes = [];
  const typeAlt = ELEMENT_TYPES.join('|');
  const defRe = new RegExp(
    `([A-Za-z_][\\w-]*)\\s*=\\s*(${typeAlt})\\b\\s*(?:"([^"]*)"|([A-Za-z_][\\w.-]*))?`, 'gi');
  const anonRe = new RegExp(`(^|[\\s{;])(${typeAlt})\\s+"([^"]+)"`, 'gi');
  const viewRe = new RegExp(`\\b(${VIEW_TYPES.join('|')})\\b([^{}\\n]*)\\{`, 'gi');
  const blockRe = new RegExp(`\\b(views|${SKIP_BLOCKS.join('|')})\\s*\\{`, 'gi');

  // Brace-nesting stack: qualified element id, 'views', 'skip' or null.
  const stack = [];
  let pendingId = null; // definition waiting for its opening brace
  let vi = 0;
  const blockCounts = { views: 0, skip: 0 };
  const inBlock = (kind) => blockCounts[kind] > 0;
  const parentQualified = () => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i] && stack[i] !== 'views' && stack[i] !== 'skip') return stack[i];
    }
    return null;
  };
  const addElement = (shortId, name, type) => {
    const parentId = parentQualified();
    const id = parentId ? `${parentId}.${shortId}` : shortId;
    if (!byQualified.has(id)) {
      const el = { id, name: name || shortId, type, parentId, scanned: true };
      byQualified.set(id, el);
      elements.push(el);
    }
    return id;
  };

  let lineOffset = 0;
  for (const line of text.split('\n')) {
    const include = line.match(/^\s*!include\s+(?:"([^"]+)"|(\S+))/i);
    if (include && !inString(lineOffset + line.indexOf('!'))) {
      includes.push(include[1] || include[2]);
    }

    // Collect events on this line in source order: definitions, view
    // starts, special blocks and braces (braces inside strings ignored).
    const events = [];
    const noStrings = line.replace(/"[^"]*"/g, (s) => ' '.repeat(s.length));
    for (let i = 0; i < noStrings.length; i++) {
      if ((noStrings[i] === '{' || noStrings[i] === '}') &&
          !inString(lineOffset + i)) {
        events.push({ index: i, kind: noStrings[i] });
      }
    }
    for (const m of line.matchAll(blockRe)) {
      if (inString(lineOffset + m.index)) continue;
      events.push({ index: m.index, kind: 'block', name: m[1].toLowerCase() });
    }
    for (const m of line.matchAll(defRe)) {
      if (inString(lineOffset + m.index)) continue;
      let name = m[3] || m[4] || m[1];
      // a = person """Alice ...""" : the name is the text block's
      // first non-empty line, not the empty string defRe captured
      const rest = line.slice(m.index);
      if (/=\s*[A-Za-z]+\s*"""/.test(rest)) {
        const blockStart = text.indexOf('"""', lineOffset + m.index);
        if (blockStart !== -1) {
          const blockEnd = text.indexOf('"""', blockStart + 3);
          const raw = text.slice(blockStart + 3,
            blockEnd === -1 ? text.length : blockEnd);
          const firstLine = raw.split('\n').map(x => x.trim()).find(Boolean);
          if (firstLine) name = firstLine;
        }
      }
      events.push({ index: m.index, kind: 'def', id: m[1], type: m[2], name });
    }
    for (const m of line.matchAll(anonRe)) {
      // `id = type "Name"` is a named definition, not an anonymous one
      if (/=\s*$/.test(line.slice(0, m.index + m[1].length))) continue;
      if (inString(lineOffset + m.index + m[1].length)) continue;
      let name = m[3];
      if (line.slice(m.index + m[1].length).includes('"""')) {
        const blockStart = text.indexOf('"""', lineOffset + m.index);
        if (blockStart !== -1) {
          const blockEnd = text.indexOf('"""', blockStart + 3);
          const raw = text.slice(blockStart + 3,
            blockEnd === -1 ? text.length : blockEnd);
          const firstLine = raw.split('\n').map(x => x.trim()).find(Boolean);
          if (firstLine) name = firstLine;
        }
      }
      events.push({ index: m.index + m[1].length, kind: 'anon', type: m[2], name });
    }
    for (const m of line.matchAll(viewRe)) {
      if (inString(lineOffset + m.index)) continue;
      events.push({ index: m.index, kind: 'view', type: m[1], args: m[2] });
    }
    events.sort((a, b) => a.index - b.index);

    let pendingBlock = null;
    for (const ev of events) {
      if (ev.kind === 'block') {
        pendingBlock = ev.name === 'views' ? 'views' : 'skip';
        pendingId = null;
      } else if (ev.kind === 'def') {
        if (!inBlock('views') && !inBlock('skip') && !pendingBlock) {
          pendingId = addElement(ev.id, ev.name, ev.type);
        }
      } else if (ev.kind === 'anon') {
        if (!inBlock('views') && !inBlock('skip') && !pendingBlock) {
          // qualify by parent so same-named elements under different
          // parents stay distinct
          pendingId = addElement(`~${ev.name}`, ev.name, ev.type);
        }
      } else if (ev.kind === 'view') {
        if (inBlock('views')) {
          const quoted = [...ev.args.matchAll(/"([^"]*)"/g)].map(x => x[1]);
          const bare = ev.args.replace(/"[^"]*"/g, ' ').trim().split(/\s+/).filter(Boolean);
          const lastBare = bare[bare.length - 1];
          // DSL: <type> [scope] [key] [description] - first quoted
          // string is the key, a second one the title/description
          views.push({
            key: quoted[0] || (lastBare && lastBare !== '*' && bare.length > 1 ? lastBare : `${ev.type.toLowerCase()}-${vi}`),
            type: ev.type.toLowerCase(),
            title: quoted[1] || quoted[0] || lastBare || ev.type,
            scanned: true,
          });
          vi++;
          pendingId = null;
        }
      } else if (ev.kind === '{') {
        const entry = pendingBlock || pendingId || null;
        stack.push(entry);
        if (entry === 'views' || entry === 'skip') blockCounts[entry]++;
        pendingBlock = null;
        pendingId = null;
      } else if (ev.kind === '}') {
        const entry = stack.pop();
        if (entry === 'views' || entry === 'skip') blockCounts[entry]--;
        pendingId = null;
      }
    }
    lineOffset += line.length + 1;
  }

  // Relationships: resolve short endpoints to qualified ids when the
  // short id is defined exactly once; otherwise keep as written.
  const shortCounts = new Map();
  const byShort = new Map();
  for (const e of elements) {
    const short = e.id.split('.').pop();
    shortCounts.set(short, (shortCounts.get(short) || 0) + 1);
    if (!byShort.has(short)) byShort.set(short, e);
  }
  const resolveEndpoint = (endpoint) => {
    if (byQualified.has(endpoint)) return endpoint;
    if (shortCounts.get(endpoint) === 1) return byShort.get(endpoint).id;
    return endpoint;
  };
  const relationships = [];
  const relRe = /\b([A-Za-z_][\w.-]*)\s*->\s*([A-Za-z_][\w.-]*)\s*(?:"([^"]*)")?/g;
  let i = 0;
  for (const m of text.matchAll(relRe)) {
    if (inString(m.index)) continue;
    // `include a -> b` / `exclude a -> b` in a view is not a relationship
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    if (/\b(include|exclude)\b[^}]*$/.test(text.slice(lineStart, m.index))) continue;
    const sourceId = resolveEndpoint(m[1]);
    const destinationId = resolveEndpoint(m[2]);
    relationships.push({
      id: `scan-rel-${i++}`, sourceId, destinationId,
      description: m[3] || '', scanned: true,
    });
    // referenced endpoints that were never defined still belong in Objects
    for (const endpoint of [sourceId, destinationId]) {
      if (!byQualified.has(endpoint)) {
        const el = { id: endpoint, name: endpoint, type: 'reference', parentId: null, scanned: true };
        byQualified.set(endpoint, el);
        elements.push(el);
      }
    }
  }
  return { elements, relationships, views, includes };
}

module.exports = { scanDslSource, stripComments };
