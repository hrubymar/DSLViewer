'use strict';
/**
 * Best-effort textual scan of a DSL file, used when the real parser
 * yields zero elements (include fragments, files the parser cannot
 * handle, work in progress). Finds element definitions, relationships
 * and views by pattern so the panel subfolders are never empty just
 * because validation found nothing.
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

function scanDslSource(source) {
  const text = String(source || '');
  const elements = [];
  const seen = new Set();
  const typeAlt = ELEMENT_TYPES.join('|');
  // id = type "Name"  |  id = type Name
  const defRe = new RegExp(
    `\\b([A-Za-z_][\\w.-]*)\\s*=\\s*(${typeAlt})\\b\\s*(?:"([^"]*)"|([A-Za-z_][\\w.-]*))?`, 'gim');
  for (const m of text.matchAll(defRe)) {
    const [, id, type, quoted, bare] = m;
    if (seen.has(id)) continue;
    seen.add(id);
    elements.push({ id, name: quoted || bare || id, type, parentId: null, scanned: true });
  }
  // anonymous: type "Name" {  (no id assignment)
  const anonRe = new RegExp(
    `^\\s*(${typeAlt})\\s+"([^"]+)"`, 'gim');
  for (const m of text.matchAll(anonRe)) {
    const [, type, name] = m;
    const id = `~${name}`;
    if (seen.has(id) || elements.some(e => e.name === name)) continue;
    seen.add(id);
    elements.push({ id, name, type, parentId: null, scanned: true });
  }
  const relationships = [];
  const relRe = /^\s*([A-Za-z_][\w.-]*)\s*->\s*([A-Za-z_][\w.-]*)\s*(?:"([^"]*)")?/gim;
  let i = 0;
  for (const m of text.matchAll(relRe)) {
    relationships.push({
      id: `scan-rel-${i++}`, sourceId: m[1], destinationId: m[2],
      description: m[3] || '', scanned: true,
    });
    // referenced endpoints that were never defined still belong in Objekty
    for (const endpoint of [m[1], m[2]]) {
      if (!seen.has(endpoint)) {
        seen.add(endpoint);
        elements.push({ id: endpoint, name: endpoint, type: 'odkaz', parentId: null, scanned: true });
      }
    }
  }
  const views = [];
  const viewsAt = text.search(/^\s*views\s*\{/im);
  let vi = 0;
  for (const line of text.split('\n')) {
    const m = line.match(new RegExp(`^\\s*(${VIEW_TYPES.join('|')})\\b(.*)\\{.*$`, 'i'));
    if (!m) continue;
    if ((m[1] === 'container' || m[1] === 'component') &&
        (viewsAt === -1 || text.indexOf(line) < viewsAt)) continue;
    const quoted = [...m[2].matchAll(/"([^"]*)"/g)].map(x => x[1]);
    const bare = m[2].replace(/"[^"]*"/g, ' ').trim().split(/\s+/).filter(Boolean);
    views.push({
      key: bare[bare.length - 1] && bare[bare.length - 1] !== '*' ? bare[bare.length - 1] : `${m[1]}-${vi}`,
      type: m[1].toLowerCase(),
      title: quoted[quoted.length - 1] || bare[bare.length - 1] || m[1],
      scanned: true,
    });
    vi++;
  }
  const includes = [...text.matchAll(/^\s*!include\s+(?:"([^"]+)"|(\S+))/gim)]
    .map(m => m[1] || m[2]);
  return { elements, relationships, views, includes };
}

module.exports = { scanDslSource };
