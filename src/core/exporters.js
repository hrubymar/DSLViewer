'use strict';
/** Diagram exporters: Mermaid, PlantUML (C4 + legend), DOT, WebSequenceDiagrams, Ilograph, JSON, theme, DSL. */
const { resolveView, toStructurizrJson } = require('./workspace');
const { normalizeStructurizrJsonExport } = require('./json');
const { renderSvg } = require('./layout');
const { stripControls } = require('./text');

/** Full Structurizr JSON export (environment/scope/view fidelity fixed). */
function exportStructurizrJson(workspace) {
  return normalizeStructurizrJsonExport(workspace, toStructurizrJson(workspace));
}

/** Group path separator (model property structurizr.groupSeparator). */
function groupSeparator(workspace) {
  return (workspace.model.properties || {})['structurizr.groupSeparator'] || '/';
}
function splitGroupPath(workspace, group) {
  const sep = groupSeparator(workspace);
  return String(group).split(sep).map(x => x.trim()).filter(Boolean);
}

/** Collision-safe id mapper for one export. */
function idMapper() {
  const map = new Map();
  const used = new Set();
  return (id) => {
    const key = String(id);
    if (map.has(key)) return map.get(key);
    let base = key.replace(/[^A-Za-z0-9_]/g, '_');
    if (!base || /^\d/.test(base)) base = 'e_' + base;
    let candidate = base;
    let n = 2;
    while (used.has(candidate)) candidate = `${base}_${n++}`;
    used.add(candidate);
    map.set(key, candidate);
    return candidate;
  };
}
function safeId(id) { return String(id).replace(/[^A-Za-z0-9_]/g, '_'); }
/** DSL quoted string: escapes backslash/quote and encodes newline/tab
 *  as \n/\t (the DSL parser decodes them), strips control/bidi chars.
 *  A newline in a name therefore survives instead of becoming a space. */
function q(s) {
  return `"${stripControls(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    .replace(/\r\n/g, '\\n').replace(/\n/g, '\\n').replace(/\r/g, '\\n')
    .replace(/\t/g, '\\t')}"`;
}
function oneLine(s) {
  return stripControls(s).replace(/[\r\n]+/g, ' ');
}
/** PlantUML text: no Creole/HTML markup (<b>, [[url|label]],
 *  <img:...>) from model text; newline becomes the PlantUML \n break. */
function plantText(s) {
  return stripControls(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\[\[/g, '&#91;&#91;').replace(/\]\]/g, '&#93;&#93;')
    .replace(/\{\{/g, '&#123;&#123;')
    .replace(/\r\n/g, '\\n').replace(/[\r\n]/g, '\\n');
}
function plantQ(s) {
  return `"${plantText(s).replace(/"/g, '&quot;')}"`;
}
/** WebSequenceDiagrams text: no **bold**, //italic//, [[link]] or
 *  <color> markup from model text; newline becomes \n. */
function wsdText(s) {
  return stripControls(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\[\[/g, '[ [').replace(/\]\]/g, '] ]')
    .replace(/\*\*/g, '* *').replace(/\/\//g, '/ /')
    .replace(/\r\n/g, '\\n').replace(/[\r\n]/g, '\\n');
}
function wsdQ(s) {
  return `"${wsdText(s).replace(/"/g, '&quot;')}"`;
}
function splitTags(value) {
  if (Array.isArray(value)) return value.map(t => String(t));
  return String(value || '').split(',').map(t => t.trim()).filter(Boolean);
}
function directionOf(view, fallback = 'TB') {
  const d = view && view.autoLayout && view.autoLayout.direction;
  return { tb: 'TB', bt: 'BT', lr: 'LR', rl: 'RL' }[String(d || '').toLowerCase()] || fallback;
}

/**
 * Build a nesting tree for a resolved view: visible parents (deployment
 * nodes), the view boundary and group paths become containers.
 */
function viewTree(workspace, view, resolved) {
  const { elements, boundary } = resolved;
  const visible = new Map(elements.map(e => [e.id, e]));
  const nodes = new Map();
  const nodeFor = (e) => {
    if (!nodes.has(e.id)) nodes.set(e.id, { kind: 'element', element: e, children: [] });
    return nodes.get(e.id);
  };
  elements.forEach(nodeFor);
  let boundaryNode = null;
  if (boundary && elements.some(e => e.parentId === boundary.id)) {
    boundaryNode = { kind: 'boundary', element: boundary, name: boundary.name, uid: 0, children: [] };
  }
  const groupNodes = new Map();
  let nextUid = 1;
  const groupNode = (path, parentNode) => {
    const key = `${parentNode ? parentNode.kind + ':' +
      (parentNode.element ? parentNode.element.id : parentNode.name) : 'root'}|${path}`;
    if (groupNodes.has(key)) return groupNodes.get(key);
    const sep = groupSeparator(workspace);
    const segments = splitGroupPath(workspace, path);
    let current = parentNode;
    let acc = '';
    for (const segment of segments) {
      acc = acc ? `${acc}${sep}${segment}` : segment;
      const segKey = `${parentNode ? parentNode.kind + ':' +
        (parentNode.element ? parentNode.element.id : parentNode.name) : 'root'}|${acc}`;
      if (!groupNodes.has(segKey)) {
        const node = { kind: 'group', name: segment, path: acc, uid: nextUid++, children: [] };
        groupNodes.set(segKey, node);
        if (current) current.children.push(node);
      }
      current = groupNodes.get(segKey);
    }
    return current;
  };
  const roots = [];
  if (boundaryNode) roots.push(boundaryNode);
  for (const e of elements) {
    const node = nodeFor(e);
    let parentNode = null;
    if (e.parentId && visible.has(e.parentId) && e.parentId !== e.id) {
      parentNode = nodeFor(visible.get(e.parentId));
    } else if (boundaryNode && e.parentId === boundary.id) {
      parentNode = boundaryNode;
    }
    if (e.group && e.type !== 'Deployment Node' && !e.type.endsWith('Instance')) {
      const baseParent = parentNode;
      parentNode = groupNode(e.group, parentNode);
      if (!parentNode) { roots.push(node); continue; }
      if (!baseParent) {
        const segments = splitGroupPath(workspace, e.group);
        const first = segments.length ? groupNode(segments[0], null) : null;
        if (first && !roots.includes(first)) roots.push(first);
      }
    }
    if (parentNode) {
      if (!parentNode.children.includes(node)) parentNode.children.push(node);
    } else if (!roots.includes(node)) {
      roots.push(node);
    }
  }
  return roots;
}

function mermaidText(s) {
  // Single-pass entity escaping: '#' in the model becomes #35; so a
  // literal "#quot;" stays literal text instead of becoming a quote
  // when Mermaid decodes entities, and the ';' of inserted entities
  // is not itself escaped. Newlines become <br/>.
  const entities = {
    '#': '#35;', ';': '#59;', '&': '&amp;', '<': '&lt;', '>': '&gt;',
    '"': '#quot;', '|': '#124;', '[': '#91;', ']': '#93;', '`': '#96;',
  };
  return stripControls(s)
    .replace(/[#;&<>"|[\]`]/g, ch => entities[ch])
    .replace(/\r\n/g, '<br/>').replace(/[\r\n]/g, '<br/>');
}

function exportMermaid(workspace, view) {
  const resolved = resolveView(workspace, view);
  const { relationships } = resolved;
  const mapId = idMapper();
  const lines = [`flowchart ${directionOf(view)}`,
    `  %% ${oneLine(view.title || view.key).replace(/</g, '&lt;').replace(/>/g, '&gt;')}`];
  const nodeLine = (e, indent) => {
    const label = `${mermaidText(e.name)}<br/><small>[${mermaidText(e.type)}` +
      `${e.technology ? ': ' + mermaidText(e.technology) : ''}]</small>` +
      (e.description ? `<br/><small>${mermaidText(e.description)}</small>` : '');
    const shape = e.tags.includes('Database') ? `[("${label}")]` : `["${label}"]`;
    return `${indent}${mapId(e.id)}${shape}`;
  };
  const emit = (node, indent) => {
    if (node.kind === 'element' && !node.children.length) {
      lines.push(nodeLine(node.element, indent));
      return;
    }
    const title = node.kind === 'element' ? node.element.name : node.name;
    const id = node.kind === 'element' ? mapId(`subgraph_${node.element.id}`)
      : mapId(`${node.kind}_${node.uid}_${node.path || node.name}`);
    lines.push(`${indent}subgraph ${id} ["${mermaidText(title)}"]`);
    if (node.kind === 'element') lines.push(nodeLine(node.element, indent + '  '));
    node.children.forEach(child => emit(child, indent + '  '));
    lines.push(`${indent}end`);
  };
  viewTree(workspace, view, resolved).forEach(node => emit(node, '  '));
  for (const r of relationships) {
    const label = [r.order ? `${r.order}.` : '', r.description,
      r.technology ? `[${r.technology}]` : ''].filter(Boolean).join(' ');
    lines.push(`  ${mapId(r.sourceId)} -->${label ? `|"${mermaidText(label)}"|` : ''} ${mapId(r.destinationId)}`);
  }
  return lines.join('\n') + '\n';
}

function plantUmlMacro(e) {
  const db = e.tags.includes('Database');
  const queue = e.tags.includes('Queue');
  switch (e.type) {
    case 'Person': return 'Person';
    case 'Software System':
    case 'Software System Instance':
      return db ? 'SystemDb' : queue ? 'SystemQueue' : 'System';
    case 'Container':
    case 'Container Instance':
      return db ? 'ContainerDb' : queue ? 'ContainerQueue' : 'Container';
    case 'Component':
      return db ? 'ComponentDb' : queue ? 'ComponentQueue' : 'Component';
    case 'Deployment Node':
    case 'Infrastructure Node': return 'Deployment_Node';
    default: return 'System';
  }
}

function exportPlantUml(workspace, view) {
  const resolved = resolveView(workspace, view);
  const { relationships } = resolved;
  const byId = new Map(workspace.model.elements.map(e => [e.id, e]));
  const mapId = idMapper();
  const include = view.type === 'component' ? 'C4_Component'
    : view.type === 'container' ? 'C4_Container'
    : view.type === 'deployment' ? 'C4_Deployment' : 'C4_Context';
  const direction = directionOf(view, 'TB');
  const lines = [
    '@startuml',
    `!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/${include}.puml`,
    `title ${plantText(view.title || view.key)}`,
    (direction === 'LR' || direction === 'RL')
      ? 'left to right direction' : 'top to bottom direction',
    '',
  ];
  const nodeArgs = (e) => {
    const target = e.instanceOf ? byId.get(e.instanceOf) : null;
    const technology = e.technology || (target && target.technology) || '';
    const description = e.description || (target && target.description) || '';
    const args = [mapId(e.id), plantQ(e.name)];
    if (['Container', 'Component', 'Deployment Node', 'Infrastructure Node',
      'Container Instance'].includes(e.type)) {
      args.push(plantQ(technology), plantQ(description));
    } else if (e.type === 'Custom Element') {
      args.push(plantQ([e.metadata || technology, description].filter(Boolean).join(' - ')));
    } else {
      args.push(plantQ(description));
    }
    return args;
  };
  const emit = (node, indent) => {
    if (node.kind === 'element') {
      const e = node.element;
      const macro = plantUmlMacro(e);
      if (node.children.length) {
        lines.push(`${indent}${macro}(${nodeArgs(e).join(', ')}) {`);
        node.children.forEach(child => emit(child, indent + '  '));
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}${macro}(${nodeArgs(e).join(', ')})`);
      }
      return;
    }
    const macro = node.kind === 'group'
      ? (view.type === 'container' || view.type === 'component' || view.type === 'deployment'
        ? 'System_Boundary' : 'Enterprise_Boundary')
      : view.type === 'component' ? 'Container_Boundary' : 'System_Boundary';
    const id = mapId(`${node.kind}_${node.uid}_${node.path || node.name}`);
    lines.push(`${indent}${macro}(${id}, ${plantQ(node.name)}) {`);
    node.children.forEach(child => emit(child, indent + '  '));
    lines.push(`${indent}}`);
  };
  viewTree(workspace, view, resolved).forEach(node => emit(node, ''));
  lines.push('');
  for (const r of relationships) {
    const label = r.order ? `${r.order}. ${r.description}` : r.description;
    const args = [mapId(r.sourceId), mapId(r.destinationId), plantQ(label)];
    if (r.technology) args.push(plantQ(r.technology));
    lines.push(`Rel(${args.join(', ')})`);
  }
  const legendProp = (view.properties || {})['c4plantuml.legend'] ??
    (workspace.viewProperties || {})['c4plantuml.legend'] ??
    ((workspace.configuration || {}).properties || {})['c4plantuml.legend'];
  const showLegend = legendProp === undefined
    ? true : String(legendProp).toLowerCase() === 'true';
  lines.push('', `SHOW_LEGEND(${showLegend})`, '@enduml');
  return lines.join('\n') + '\n';
}

/** WebSequenceDiagrams export for dynamic views (sequence diagram). */
function exportWebSequenceDiagrams(workspace, view) {
  const { elements, relationships } = resolveView(workspace, view);
  const mapId = idMapper();
  const lines = [`title ${plantText(view.title || view.key)}`, ''];
  for (const e of elements) {
    const kind = e.type === 'Person' ? 'actor' : 'participant';
    lines.push(`${kind} ${wsdQ(e.name)} as ${mapId(e.id)}`);
  }
  lines.push('');
  const ordered = [...relationships].sort((a, b) =>
    String(a.order || '').localeCompare(String(b.order || ''), undefined, { numeric: true }));
  for (const r of ordered) {
    const label = [r.order ? `${r.order}.` : '', wsdText(r.description),
      r.technology ? `[${wsdText(r.technology)}]` : ''].filter(Boolean).join(' ');
    const async = r.interactionStyle === 'Asynchronous';
    const arrow = r.response ? (async ? '-->>' : '-->')
      : (async ? '->>' : '->');
    lines.push(`${mapId(r.sourceId)}${arrow}${mapId(r.destinationId)}: ${label}`);
  }
  return lines.join('\n') + '\n';
}

/** Ilograph export: whole workspace as YAML. Perspectives follow
 *  upstream IlographExporter: "Static Structure", one "Dynamic: …"
 *  sequence per dynamic view and one "Deployment - <environment>"
 *  per deployment environment (not one perspective per view). */
function exportIlograph(workspace) {
  const yaml = (v) => JSON.stringify(stripControls(v ?? ''));
  const lines = [];
  const imports = (workspace.properties || {})['ilograph.imports'];
  if (imports) {
    const entries = String(imports).split(',').map(x => x.trim()).filter(Boolean)
      .map(x => x.split(':')).filter(parts => parts.length === 2);
    if (entries.length) {
      lines.push('imports:');
      for (const [namespace, from] of entries) {
        lines.push(`  - from: ${yaml(from.trim())}`);
        lines.push(`    namespace: ${yaml(namespace.trim())}`);
      }
    }
  }
  lines.push('resources:');
  const byId = new Map(workspace.model.elements.map(e => [e.id, e]));
  const emit = (e, indent) => {
    lines.push(`${indent}- id: ${yaml(e.id)}`);
    lines.push(`${indent}  name: ${yaml(e.name)}`);
    const target = e.instanceOf ? byId.get(e.instanceOf) : null;
    const subtitle = e.technology || (target && target.technology) ||
      e.metadata || e.type;
    if (subtitle) lines.push(`${indent}  subtitle: ${yaml(subtitle)}`);
    const description = e.description || (target && target.description) || '';
    if (description) lines.push(`${indent}  description: ${yaml(description)}`);
    if (e.instanceOf) lines.push(`${indent}  instanceOf: ${yaml(e.instanceOf)}`);
    if (e.environment) lines.push(`${indent}  environment: ${yaml(e.environment)}`);
    if (e.group) lines.push(`${indent}  group: ${yaml(e.group)}`);
    if ((e.perspectives || []).length) {
      lines.push(`${indent}  notes: ${yaml(e.perspectives
        .map(p => `${p.name}: ${p.description || ''}`).join('; '))}`);
    }
    const kids = workspace.model.elements.filter(k => k.parentId === e.id);
    if (kids.length) {
      lines.push(`${indent}  children:`);
      kids.forEach(k => emit(k, indent + '    '));
    }
  };
  workspace.model.elements
    .filter(e => !e.parentId && e.type !== 'Group' && e.type !== 'Deployment Group')
    .forEach(e => emit(e, '  '));

  const relLabel = (r) => [r.order ? `${r.order}.` : '', r.description,
    r.technology ? `[${r.technology}]` : ''].filter(Boolean).join(' ');
  const emitRelations = (relationships) => {
    lines.push('    relations:');
    for (const r of relationships) {
      lines.push(`      - from: ${yaml(r.sourceId)}`);
      lines.push(`        to: ${yaml(r.destinationId)}`);
      const label = relLabel(r);
      if (label) lines.push(`        label: ${yaml(label)}`);
      if (r.technology) lines.push(`        description: ${yaml(r.technology)}`);
      const perspectives = (r.perspectives || [])
        .map(p => `${p.name}: ${p.description || ''}`).join('; ');
      if (perspectives) lines.push(`        notes: ${yaml(perspectives)}`);
    }
  };
  lines.push('perspectives:');
  const staticTypes = ['Person', 'Software System', 'Container', 'Component',
    'Custom Element'];
  lines.push(`  - name: ${yaml('Static Structure')}`);
  if (workspace.description) lines.push(`    notes: ${yaml(workspace.description)}`);
  emitRelations(workspace.model.relationships.filter(r => {
    const src = byId.get(r.sourceId);
    const dst = byId.get(r.destinationId);
    return src && dst && staticTypes.includes(src.type) &&
      staticTypes.includes(dst.type) && !r.replicated;
  }));
  for (const view of workspace.views || []) {
    if (view.type !== 'dynamic') continue;
    const resolved = resolveView(workspace, view);
    const scopeName = view.scopeId && byId.get(view.scopeId)
      ? byId.get(view.scopeId).name : '';
    lines.push(`  - name: ${yaml(`Dynamic: ${scopeName || view.title || view.key}`)}`);
    lines.push('    sequence:');
    const ordered = [...resolved.relationships].sort((a, b) =>
      String(a.order || '').localeCompare(String(b.order || ''), undefined,
        { numeric: true }));
    if (ordered.length) {
      lines.push(`      start: ${yaml(ordered[0].sourceId)}`);
      lines.push('      steps:');
      for (const r of ordered) {
        lines.push(`        - to: ${yaml(r.destinationId)}`);
        const label = relLabel(r);
        if (label) lines.push(`          label: ${yaml(label)}`);
        if (r.technology) lines.push(`          description: ${yaml(r.technology)}`);
      }
    }
  }
  const environments = [...new Set(workspace.model.elements
    .filter(e => e.type === 'Deployment Node' && e.environment)
    .map(e => e.environment))].sort();
  for (const environment of environments) {
    const inEnv = new Set(workspace.model.elements
      .filter(e => e.environment &&
        e.environment.toLowerCase() === environment.toLowerCase())
      .map(e => e.id));
    lines.push(`  - name: ${yaml(`Deployment - ${environment}`)}`);
    emitRelations(workspace.model.relationships.filter(r =>
      inEnv.has(r.sourceId) && inEnv.has(r.destinationId)));
  }
  return lines.join('\n') + '\n';
}

/** Theme JSON export: styles as a reusable Structurizr theme. */
function exportTheme(workspace) {
  return JSON.stringify({
    name: stripControls(workspace.name ?? ''),
    description: stripControls(workspace.description ?? ''),
    elements: workspace.styles.elements,
    relationships: workspace.styles.relationships,
  }, null, 2) + '\n';
}

function exportDot(workspace, view) {
  const resolved = resolveView(workspace, view);
  const { relationships } = resolved;
  const mapId = idMapper();
  const dotQ = (parts) => '"' + parts.map(p => stripControls(p ?? '')
    .replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    .replace(/\r\n/g, '\\n').replace(/[\r\n]/g, '\\n'))
    .join('\\n') + '"';
  const lines = ['digraph {', `  rankdir=${directionOf(view)};`,
    '  node [shape=box, style="rounded,filled", fillcolor="#1168bd", fontcolor="#ffffff", fontname="Arial"];',
    `  label=${dotQ([view.title || view.key])};`, '  labelloc=t;'];
  const nodeLine = (e, indent) => {
    const parts = [e.name, `[${e.type}${e.technology ? ': ' + e.technology : ''}]`];
    if (e.description) parts.push(e.description);
    return `${indent}${mapId(e.id)} [label=${dotQ(parts)}];`;
  };
  const emit = (node, indent) => {
    if (node.kind === 'element' && !node.children.length) {
      lines.push(nodeLine(node.element, indent));
      return;
    }
    const title = node.kind === 'element' ? node.element.name : node.name;
    const id = node.kind === 'element' ? mapId(`cluster_${node.element.id}`)
      : mapId(`cluster_${node.kind}_${node.uid}_${node.path || node.name}`);
    lines.push(`${indent}subgraph ${id} {`,
      `${indent}  label=${dotQ([title])};`, `${indent}  style=dashed;`);
    if (node.kind === 'element') lines.push(nodeLine(node.element, indent + '  '));
    node.children.forEach(child => emit(child, indent + '  '));
    lines.push(`${indent}}`);
  };
  viewTree(workspace, view, resolved).forEach(node => emit(node, '  '));
  for (const r of relationships) {
    const label = [r.order ? `${r.order}.` : '', r.description,
      r.technology ? `[${r.technology}]` : ''].filter(Boolean).join(' ');
    lines.push(`  ${mapId(r.sourceId)} -> ${mapId(r.destinationId)} [label=${dotQ([label])}];`);
  }
  lines.push('}');
  return lines.join('\n') + '\n';
}

/** Regenerate DSL from the model (round-trip for the supported subset).
 *  Anything the DSL cannot express, and any value that had to be
 *  sanitized/skipped to keep the output valid and injection-free, is
 *  reported as a `// VAROVÁNÍ (DSL export): …` comment in the output
 *  and appended (deduplicated) to workspace.warnings -- never silently
 *  dropped or corrupted. */
function exportDsl(workspace) {
  const lines = [];
  const elements = workspace.model.elements;
  const byId = new Map(elements.map(e => [e.id, e]));
  const exportWarnings = [];
  const warn = (message) => {
    if (!exportWarnings.includes(message)) exportWarnings.push(message);
  };
  const mapId = idMapper();
  const idOf = (id) => (id ? mapId(id) : id);
  // pre-map every element so references are stable
  elements.forEach(e => mapId(e.id));
  const seenElementIds = new Set();
  for (const e of elements) {
    if (seenElementIds.has(e.id)) {
      warn(`Duplicitní identifikátor prvku '${e.id}' v modelu; ` +
        'odkazy na něj jsou nejednoznačné');
    }
    seenElementIds.add(e.id);
  }
  const VALID_IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;
  // relationship identifiers: sanitized consistently (also for
  // animation references), never emitted raw
  const relIdentifiers = new Map(); // relationship id -> safe identifier
  {
    const used = new Set(elements.map(e => mapId(e.id).toLowerCase()));
    for (const r of workspace.model.relationships) {
      if (!r.identifier) continue;
      let ident = String(r.identifier);
      if (!VALID_IDENT.test(ident)) {
        const sanitized = ident.replace(/[^A-Za-z0-9_-]/g, '_')
          .replace(/^([^A-Za-z_])/, 'r_$1') || 'relationship';
        warn(`Identifikátor vztahu '${ident}' není platný DSL identifikátor; ` +
          `použito '${sanitized}'`);
        ident = sanitized;
      }
      if (used.has(ident.toLowerCase())) {
        let n = 2;
        const base = ident;
        while (used.has(ident.toLowerCase())) ident = `${base}_${n++}`;
        warn(`Identifikátor vztahu '${base}' koliduje s jiným identifikátorem; ` +
          `použito '${ident}'`);
      }
      used.add(ident.toLowerCase());
      relIdentifiers.set(r.id, ident);
    }
  }
  const mapExpression = (item) => {
    // Single pass over whole identifier tokens only: replacing ids one
    // by one with split/join cascades (a.b -> a_b, then the existing
    // a_b -> a_b_2 rewrites the just-inserted text) and also rewrites
    // substrings of longer identifiers.
    const byToken = new Map(elements.map(e => [e.id, mapId(e.id)]));
    return String(item).replace(/[A-Za-z0-9_][A-Za-z0-9_.-]*/g, (token) =>
      byToken.has(token) ? byToken.get(token) : token);
  };
  // Documentation has no inline DSL form upstream (only !docs/!decisions
  // file imports), so preserve it as structured comments instead of
  // silently dropping it.
  const commentText = (value) => oneLine(value);
  const documentationLines = (documentation, indent) => {
    if (!documentation) return;
    for (const section of documentation.sections || []) {
      lines.push(`${indent}// documentation section ${q(section.title || '')}` +
        (section.format ? ` (${commentText(section.format)})` : ''));
      for (const line of String(section.content || '').split('\n')) {
        lines.push(`${indent}// ${stripControls(line)}`);
      }
    }
    for (const decision of documentation.decisions || []) {
      lines.push(`${indent}// decision ${q(decision.title || '')}` +
        (decision.status ? ` (${commentText(decision.status)})` : '') +
        (decision.date ? ` ${commentText(decision.date)}` : ''));
      for (const line of String(decision.content || '').split('\n')) {
        lines.push(`${indent}// ${stripControls(line)}`);
      }
    }
    for (const image of documentation.images || []) {
      if (image && (image.name || image.content)) {
        lines.push(`${indent}// documentation image ${q(image.name || '')}` +
          (image.content ? ` ${q(image.content)}` : ''));
      }
    }
  };
  const hasDocumentation = (documentation) => !!(documentation &&
    ((documentation.sections || []).length ||
     (documentation.decisions || []).length ||
     (documentation.images || []).length));
  const propValue = (key, value) => {
    if (typeof value === 'string') return q(value);
    if (value === null || value === undefined) return q('');
    if (typeof value === 'number' || typeof value === 'boolean') {
      return q(String(value));
    }
    warn(`Hodnota vlastnosti '${key}' není řetězec; uložena jako JSON`);
    return q(JSON.stringify(value));
  };
  const propertiesLines = (props, indent) => {
    const entries = Object.entries(props || {})
      .filter(([k]) => k !== 'structurizr.dsl.identifier');
    if (!entries.length) return;
    lines.push(`${indent}properties {`);
    for (const [k, v] of entries) lines.push(`${indent}    ${q(k)} ${propValue(k, v)}`);
    lines.push(`${indent}}`);
  };
  const perspectiveLines = (perspectives, indent) => {
    for (const p of perspectives || []) {
      if (p.url) {
        lines.push(`${indent}perspectives {`);
        lines.push(`${indent}    perspective ${q(p.name)} {`);
        if (p.value) lines.push(`${indent}        value ${q(p.value)}`);
        if (p.description) lines.push(`${indent}        description ${q(p.description)}`);
        lines.push(`${indent}        url ${q(p.url)}`);
        lines.push(`${indent}    }`);
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}perspectives {`);
        lines.push(`${indent}    ${q(p.name)} ${q(p.description || '')}` +
          (p.value ? ` ${q(p.value)}` : ''));
        lines.push(`${indent}}`);
      }
    }
  };
  const checkSubstitution = (value, what) => {
    if (typeof value === 'string' && /\$\{[A-Za-z0-9_.-]+\}/.test(value)) {
      warn(`${what} obsahuje '\${…}', což DSL parser při zpětném načtení ` +
        'může nahradit hodnotou konstanty');
    }
  };
  checkSubstitution(workspace.name, 'Jméno workspace');
  for (const e of elements) checkSubstitution(e.name, `Jméno prvku '${e.id}'`);

  lines.push(`workspace ${q(workspace.name)} ${q(workspace.description)} {`);
  const wsProps = Object.entries(workspace.properties || {});
  if (wsProps.length) {
    lines.push('    properties {');
    for (const [k, v] of wsProps) lines.push(`        ${q(k)} ${propValue(k, v)}`);
    lines.push('    }');
  }
  const wsConfig = workspace.workspaceConfiguration || {};
  const scopeValue = wsConfig.scope || (workspace.configuration || {}).scope;
  const visibilityValue = wsConfig.visibility ||
    (workspace.configuration || {}).visibility;
  const users = wsConfig.users || (workspace.configuration || {}).users;
  const configLines = [];
  if (scopeValue) {
    const scope = String(scopeValue).toLowerCase().replace(/[\s_-]/g, '');
    if (scope === 'landscape' || scope === 'softwaresystem') {
      configLines.push(`        scope ${scope}`);
    } else if (scope !== 'none') {
      warn(`configuration.scope '${scopeValue}' není platná hodnota ` +
        '(landscape|softwaresystem|none); vynecháno');
    }
  }
  if (visibilityValue) {
    const visibility = String(visibilityValue).toLowerCase();
    if (visibility === 'private' || visibility === 'public') {
      configLines.push(`        visibility ${visibility}`);
    } else {
      warn(`configuration.visibility '${visibilityValue}' není platná ` +
        'hodnota (private|public); vynecháno');
    }
  }
  if (users && (Array.isArray(users) ? users.length : true)) {
    warn('configuration.users nelze v DSL vyjádřit; uživatelé a role ' +
      `nejsou v exportu (${Array.isArray(users)
        ? users.map(u => `${u.username || u}:${u.role || ''}`).join(', ')
        : String(users)})`);
  }
  // other generic configuration entries the DSL parser round-trips
  for (const [k, v] of Object.entries(workspace.configuration || {})) {
    if (['scope', 'visibility', 'users'].includes(k)) continue;
    if (VALID_IDENT.test(k) && (typeof v === 'string' ||
        typeof v === 'number' || typeof v === 'boolean')) {
      configLines.push(`        ${k} ${q(String(v))}`);
    } else {
      warn(`configuration.${k} nelze v DSL bezpečně vyjádřit; vynecháno`);
    }
  }
  for (const k of Object.keys(wsConfig)) {
    if (!['scope', 'visibility', 'users'].includes(k)) {
      warn(`configuration.${k} nelze v DSL vyjádřit; vynecháno`);
    }
  }
  if (configLines.length) {
    lines.push('', '    configuration {', ...configLines, '    }');
  }
  if (hasDocumentation(workspace.documentation)) {
    lines.push('');
    documentationLines(workspace.documentation, '    ');
  }
  lines.push('', '    model {');
  const impliedMode = String(workspace.model.impliedRelationships || '').toLowerCase();
  const hasImplied = workspace.model.relationships.some(r => r.implied);
  if (impliedMode === 'unlesssame' || impliedMode.includes('unlesssame')) {
    lines.push('        !impliedRelationships ' +
      '"com.structurizr.model.CreateImpliedRelationshipsUnlessSameRelationshipExistsStrategy"');
  } else if (impliedMode === 'none' || impliedMode === 'false') {
    // implied relationships present in the model (e.g. from JSON) must
    // regenerate on reparse, since they are not emitted explicitly
    lines.push(`        !impliedRelationships ${hasImplied ? 'true' : 'false'}`);
  } else if (impliedMode) {
    lines.push('        !impliedRelationships true');
  }
  if (workspace.model.enterprise) {
    lines.push(`        enterprise ${q(workspace.model.enterprise)}`);
  }
  propertiesLines(workspace.model.properties, '        ');
  const keyword = {
    'Person': 'person', 'Software System': 'softwareSystem', 'Container': 'container',
    'Component': 'component', 'Deployment Node': 'deploymentNode',
    'Infrastructure Node': 'infrastructureNode', 'Custom Element': 'element',
  };
  const emitted = new Set();
  const emitElement = (e, indent) => {
    if (e.type === 'Group' || e.type === 'Deployment Group') return;
    if (emitted.has(e.id)) return;
    emitted.add(e.id);
    const kids = elements.filter(k => k.parentId === e.id &&
      k.type !== 'Group' && k.type !== 'Deployment Group');
    const extraTags = (e.tags || []).filter(t => !['Element', e.type].includes(t)).join(',');
    const target = e.instanceOf ? byId.get(e.instanceOf) : null;
    let head;
    let instanceNameLoss = false;
    if (e.type.endsWith('Instance') && target) {
      const kw = e.type === 'Container Instance' ? 'containerInstance' : 'softwareSystemInstance';
      const groups = (e.deploymentGroups || []).join(',');
      // grammar: <kw> <identifier> [deploymentGroups] [tags]; with tags
      // but no deployment groups an empty placeholder is required,
      // otherwise upstream reads the tags as deployment groups
      head = `${idOf(e.id)} = ${kw} ${idOf(e.instanceOf)}` +
        (groups ? ` ${q(groups)}` : extraTags ? ' ""' : '') +
        (extraTags ? ` ${q(extraTags)}` : '');
      instanceNameLoss = !!(e.name && target.name && e.name !== target.name);
      if (instanceNameLoss) {
        warn(`Instance '${e.id}' má vlastní jméno '${e.name}' odlišné od ` +
          `'${target.name}'; DSL jméno instance odvozuje od cíle, jméno ` +
          'je zachováno jen v tomto varování');
      }
    } else if (e.type.endsWith('Instance')) {
      warn(`Instance '${e.id}' odkazuje na neznámý prvek ` +
        `'${e.instanceOf ?? ''}'; exportována jako obecný element, ` +
        'aby se neztratila');
      head = `${idOf(e.id)} = element ${q(e.name)} ${q(e.metadata || e.technology || '')} ` +
        `${q(e.description)}` + (extraTags ? ` ${q(extraTags)}` : '');
    } else if (e.type === 'Custom Element') {
      head = `${idOf(e.id)} = element ${q(e.name)} ${q(e.metadata || e.technology || '')} ` +
        `${q(e.description)}` + (extraTags ? ` ${q(extraTags)}` : '');
      if (e.technology && e.metadata && e.technology !== e.metadata) {
        warn(`Custom element '${e.id}' má technology '${e.technology}' ` +
          `odlišnou od metadata '${e.metadata}'; DSL umí jen metadata, ` +
          'technology je zachována jen v tomto varování');
      }
    } else if (['Container', 'Component', 'Deployment Node', 'Infrastructure Node']
      .includes(e.type)) {
      head = `${idOf(e.id)} = ${keyword[e.type]} ${q(e.name)} ${q(e.description)} ` +
        `${q(e.technology)}` + (extraTags ? ` ${q(extraTags)}` : '');
    } else {
      if (!keyword[e.type]) {
        warn(`Prvek '${e.id}' má neznámý typ '${e.type}'; exportován jako element`);
      }
      head = `${idOf(e.id)} = ${keyword[e.type] || 'element'} ${q(e.name)} ${q(e.description)}` +
        (extraTags ? ` ${q(extraTags)}` : '');
    }
    if (e.type === 'Deployment Node' && e.instances !== undefined &&
        e.instances !== null && e.instances !== '') {
      // grammar: deploymentNode <name> [description] [technology]
      // [tags] [instances] -- instances come after tags, and the tags
      // position must be present (possibly empty) when instances is
      if (!extraTags) head += ' ""';
      head += ` ${q(String(e.instances))}`;
    }
    // instance description/technology have no positional slot, but the
    // block form (description/technology statements) round-trips
    const instanceDesc = e.type.endsWith('Instance') && target && e.description;
    const instanceTech = e.type.endsWith('Instance') && target && e.technology;
    const hasBlock = kids.length || e.url || e.location || instanceDesc ||
      instanceTech ||
      hasDocumentation(e.documentation) ||
      Object.keys(e.properties || {}).filter(k => k !== 'structurizr.dsl.identifier').length ||
      (e.perspectives || []).length || (e.healthChecks || []).length;
    lines.push(`${indent}${head}${hasBlock ? ' {' : ''}`);
    if (hasBlock) {
      if (instanceDesc) lines.push(`${indent}    description ${q(e.description)}`);
      if (instanceTech) lines.push(`${indent}    technology ${q(e.technology)}`);
      if (e.url) lines.push(`${indent}    url ${q(e.url)}`);
      if (e.location) lines.push(`${indent}    location ${q(e.location)}`);
      propertiesLines(e.properties, indent + '    ');
      perspectiveLines(e.perspectives, indent + '    ');
      documentationLines(e.documentation, indent + '    ');
      for (const hc of e.healthChecks || []) {
        let interval = hc.interval;
        let timeout = hc.timeout;
        for (const [field, value] of [['interval', interval], ['timeout', timeout]]) {
          if (value !== undefined && value !== null && value !== '' &&
              !(Number.isFinite(Number(value)) && Number(value) >= 0)) {
            warn(`healthCheck '${hc.name || ''}' prvku '${e.id}': ${field} ` +
              `'${value}' není nezáporné číslo; vynecháno`);
            if (field === 'interval') interval = undefined;
            else timeout = undefined;
          }
        }
        let line = `${indent}    healthCheck ${q(hc.name || '')} ${q(hc.url || '')}`;
        if (interval !== undefined && interval !== null && interval !== '') {
          line += ` ${Number(interval)}`;
          if (timeout !== undefined && timeout !== null && timeout !== '') {
            line += ` ${Number(timeout)}`;
          }
        } else if (timeout !== undefined && timeout !== null && timeout !== '') {
          // positional grammar: interval must precede timeout
          line += ` 60 ${Number(timeout)}`;
        }
        lines.push(line);
      }
      emitChildren(kids, indent + '    ');
      lines.push(`${indent}}`);
    }
  };
  const emitChildren = (kids, indent) => {
    const grouped = new Map();
    for (const kid of kids) {
      if (kid.group) {
        if (!grouped.has(kid.group)) grouped.set(kid.group, []);
        grouped.get(kid.group).push(kid);
      } else {
        emitElement(kid, indent);
      }
    }
    for (const [group, members] of grouped) {
      const segments = splitGroupPath(workspace, group);
      segments.forEach((segment, i) => {
        lines.push(`${indent}${'    '.repeat(i)}group ${q(segment)} {`);
      });
      members.forEach(m => emitElement(m, indent + '    '.repeat(segments.length)));
      for (let i = segments.length - 1; i >= 0; i--) {
        lines.push(`${indent}${'    '.repeat(i)}}`);
      }
    }
  };
  emitChildren(elements.filter(e => !e.parentId && !e.environment), '        ');
  const environments = workspace.model.deploymentEnvironments ||
    [...new Set(elements.map(e => e.environment).filter(Boolean))];
  for (const env of environments) {
    lines.push('', `        deploymentEnvironment ${q(env)} {`);
    const groupNames = [...new Set(elements
      .filter(e => e.environment === env)
      .flatMap(e => e.deploymentGroups || []))];
    for (const name of groupNames) {
      lines.push(`            deploymentGroup ${q(name)}`);
    }
    emitChildren(elements.filter(e => e.environment === env && !e.parentId),
      '            ');
    lines.push('        }');
  }
  // orphans (unknown parent, environment not listed, parent is a group
  // element, …) must not vanish silently
  const orphans = elements.filter(e => !emitted.has(e.id) &&
    e.type !== 'Group' && e.type !== 'Deployment Group');
  if (orphans.length) {
    warn(`Prvky ${orphans.map(e => `'${e.id}'`).join(', ')} nemají v modelu ` +
      'platného rodiče/prostředí; exportovány na úrovni modelu');
    emitChildren(orphans, '        ');
  }
  lines.push('');
  for (const r of workspace.model.relationships) {
    if (r.implied || r.replicated) continue;
    if (!byId.has(r.sourceId) || !byId.has(r.destinationId)) {
      warn(`Vztah '${r.sourceId} -> ${r.destinationId}' ` +
        `(${r.description || 'bez popisu'}) odkazuje na neznámý prvek; ` +
        'v DSL exportu vynechán, aby nevznikl fantom');
      continue;
    }
    const extraTags = (r.tags || []).filter(t => t !== 'Relationship').join(',');
    const args = [q(r.description), q(r.technology)];
    if (extraTags) args.push(q(extraTags));
    const assignment = relIdentifiers.has(r.id)
      ? `${relIdentifiers.get(r.id)} = ` : '';
    const arrow = r.interactionStyle === 'Asynchronous' ? '--async->'
      : r.interactionStyle === 'Synchronous' ? '--sync->' : '->';
    if (r.interactionStyle &&
        !['Asynchronous', 'Synchronous'].includes(r.interactionStyle)) {
      warn(`Vztah '${r.sourceId} -> ${r.destinationId}' má neznámý ` +
        `interactionStyle '${r.interactionStyle}'; exportován jako synchronní`);
    }
    const hasBlock = r.url ||
      Object.keys(r.properties || {}).filter(k => k !== 'structurizr.dsl.identifier').length ||
      (r.perspectives || []).length;
    lines.push(`        ${assignment}${idOf(r.sourceId)} ${arrow} ${idOf(r.destinationId)} ` +
      `${args.join(' ')}${hasBlock ? ' {' : ''}`);
    if (hasBlock) {
      if (r.url) lines.push(`            url ${q(r.url)}`);
      propertiesLines(r.properties, '            ');
      perspectiveLines(r.perspectives, '            ');
      lines.push('        }');
    }
  }
  lines.push('    }', '', '    views {');
  const viewKeyword = {
    systemlandscape: 'systemLandscape', systemcontext: 'systemContext',
    container: 'container', component: 'component', deployment: 'deployment',
    dynamic: 'dynamic', filtered: 'filtered', custom: 'custom', image: 'image',
  };
  if (workspace.defaultViewKey &&
      !workspace.views.some(v => v.key === workspace.defaultViewKey)) {
    warn(`defaultView '${workspace.defaultViewKey}' neodkazuje na žádný pohled`);
  }
  if (workspace.lastSavedView) {
    warn(`views.configuration.lastSavedView '${workspace.lastSavedView}' ` +
      'nelze v DSL vyjádřit; vynecháno');
  }
  for (const v of workspace.views) {
    if (!viewKeyword[v.type]) {
      warn(`Pohled '${v.key}' má neznámý typ '${v.type}'; v DSL exportu vynechán`);
      continue;
    }
    if (v.paperSize) {
      warn(`Pohled '${v.key}': paperSize '${v.paperSize}' nelze v DSL ` +
        'vyjádřit; vynecháno');
    }
    if (v.dimensions) {
      warn(`Pohled '${v.key}': dimensions ${JSON.stringify(v.dimensions)} ` +
        'nelze v DSL vyjádřit; vynecháno');
    }
    if (v.externalBoundariesVisible === false) {
      warn(`Pohled '${v.key}': externalBoundariesVisible=false nelze ` +
        'v DSL vyjádřit; vynecháno');
    }
    const scopeKnown = !v.scopeId || byId.has(v.scopeId);
    if (!scopeKnown) {
      warn(`Pohled '${v.key}' odkazuje na neznámé scope '${v.scopeId}'; ` +
        'exportováno se scope *');
    }
    const head = [viewKeyword[v.type]];
    if (v.type === 'filtered') {
      if (!workspace.views.some(b => b.key === v.baseViewKey)) {
        warn(`Filtrovaný pohled '${v.key}' odkazuje na neznámý základní ` +
          `pohled '${v.baseViewKey}'`);
      }
      let mode = String(v.filterMode || 'exclude').toLowerCase();
      if (!['include', 'exclude'].includes(mode)) {
        warn(`Filtrovaný pohled '${v.key}' má neplatný filterMode ` +
          `'${v.filterMode}'; použito 'exclude'`);
        mode = 'exclude';
      }
      const tags = Array.isArray(v.filterTags) ? v.filterTags
        : splitTags(v.filterTags);
      head.push(q(v.baseViewKey), mode, q(tags.join(',')), q(v.key));
    } else if (v.type === 'deployment') {
      if (!v.environment) {
        warn(`Deployment pohled '${v.key}' nemá prostředí (environment)`);
      }
      head.push(v.scopeId && scopeKnown ? idOf(v.scopeId) : '*',
        q(v.environment || ''), q(v.key));
    } else if (v.type === 'dynamic' || v.type === 'image') {
      head.push(v.scopeId && scopeKnown ? idOf(v.scopeId) : '*', q(v.key));
    } else if (v.scopeId) {
      head.push(scopeKnown ? idOf(v.scopeId) : '*', q(v.key));
    } else {
      head.push(q(v.key));
    }
    // custom [key] [title] [description] and image <scope> [key] have
    // no description slot in the position used by other views; put
    // title/description in the body for those two
    if (v.description && v.type !== 'custom' && v.type !== 'image') {
      head.push(q(v.description));
    }
    lines.push(`        ${head.filter(Boolean).join(' ')} {`);
    if (v.title) lines.push(`            title ${q(v.title)}`);
    if (v.description && (v.type === 'custom' || v.type === 'image')) {
      lines.push(`            description ${q(v.description)}`);
    }
    if (workspace.defaultViewKey && workspace.defaultViewKey === v.key) {
      lines.push('            defaultView');
    }
    // per-view relationship overrides have no DSL form (except dynamic
    // description/url/properties, handled below)
    if (v.type !== 'dynamic' && v.relationshipViews) {
      const overridden = [];
      for (const [relId, rv] of Object.entries(v.relationshipViews)) {
        const fields = ['description', 'vertices', 'routing', 'jump',
          'position', 'url', 'properties']
          .filter(f => rv && rv[f] !== undefined && rv[f] !== null && rv[f] !== '');
        if (fields.length) overridden.push(`${relId} (${fields.join(', ')})`);
      }
      if (overridden.length) {
        warn(`Pohled '${v.key}': přepisy vztahů ${overridden.join('; ')} ` +
          'nelze v DSL vyjádřit; vynechány');
      }
    }
    if (v.type === 'image') {
      // contentType from JSON is a MIME type (image/png), not a DSL
      // keyword; the keyword is plantuml|mermaid|kroki|image
      const keyword = ['plantuml', 'mermaid', 'kroki', 'image']
        .includes(String(v.imageType || '').toLowerCase())
        ? String(v.imageType).toLowerCase()
        : ['plantuml', 'mermaid', 'kroki', 'image']
          .includes(String(v.contentType || '').toLowerCase())
          ? String(v.contentType).toLowerCase() : 'image';
      const content = v.content || v.imageSource || '';
      const emitContent = (kw, value) => {
        if (!value) return;
        lines.push(`            ${kw} ${q(String(value))}`);
      };
      if (keyword === 'kroki' && content && !String(content).includes('\n')) {
        const m = String(content).match(/^(\S+)\s+([\s\S]+)$/);
        if (m && /^[A-Za-z0-9_-]+$/.test(m[1])) {
          lines.push(`            kroki ${m[1]} ${q(m[2])}`);
        } else if (m) {
          warn(`Image pohled '${v.key}': kroki typ '${m[1]}' není platný ` +
            'identifikátor; celý obsah exportován jako řetězec');
          emitContent('kroki', content);
        } else emitContent('kroki', content);
      } else {
        emitContent(keyword, content);
      }
      if (v.contentLight) emitContent('light', v.contentLight);
      if (v.contentDark) emitContent('dark', v.contentDark);
    } else if (v.type === 'dynamic') {
      const seenRelIds = new Set();
      for (const r of v.dynamicRelationships || []) {
        if (r.invalid) {
          warn(`Dynamický pohled '${v.key}': neplatný krok ` +
            `'${r.sourceId || ''} -> ${r.destinationId || ''}' vynechán`);
          continue;
        }
        const modelRel = workspace.model.relationships
          .find(x => x.id === r.relationshipId);
        let sourceId = r.sourceId;
        let destinationId = r.destinationId;
        if (!sourceId || !destinationId ||
            !byId.has(sourceId) || !byId.has(destinationId)) {
          warn(`Dynamický pohled '${v.key}': krok ` +
            `'${sourceId || '?'} -> ${destinationId || '?'}' odkazuje na ` +
            'neznámý prvek/vztah; vynechán');
          continue;
        }
        if (r.response && modelRel && !seenRelIds.has(modelRel.id)) {
          // a response with no preceding request does not reparse (the
          // reverse relationship does not exist in the model): emit it
          // in the model direction so the step survives, and say so
          warn(`Dynamický pohled '${v.key}': krok ${r.order || ''} je ` +
            'response bez předchozího requestu; exportován ve směru ' +
            'vztahu v modelu, response příznak se ztrácí');
          sourceId = modelRel.sourceId;
          destinationId = modelRel.destinationId;
        }
        if (modelRel) seenRelIds.add(modelRel.id);
        let order = '';
        if (r.order !== undefined && r.order !== null && r.order !== '') {
          if (/^\d+(\.\d+)*$/.test(String(r.order))) order = `${r.order}: `;
          else {
            warn(`Dynamický pohled '${v.key}': pořadí kroku '${r.order}' ` +
              'není platné číslo; vynecháno');
          }
        }
        const desc = r.description ? ` ${q(r.description)}` : '';
        const tech = r.technology ? ` ${q(r.technology)}` : '';
        const lostFields = ['vertices', 'routing', 'jump', 'position']
          .filter(f => r[f] !== undefined && r[f] !== null);
        if (lostFields.length) {
          warn(`Dynamický pohled '${v.key}' krok ${r.order || ''}: ` +
            `${lostFields.join(', ')} nelze v DSL vyjádřit; vynecháno`);
        }
        const hasBlock = r.url ||
          (r.properties && Object.keys(r.properties).length);
        lines.push(`            ${order}` +
          `${idOf(sourceId)} -> ${idOf(destinationId)}${desc}${tech}` +
          (hasBlock ? ' {' : ''));
        if (hasBlock) {
          if (r.url) lines.push(`                url ${q(r.url)}`);
          propertiesLines(r.properties, '                ');
          lines.push('            }');
        }
      }
    } else if (v.type !== 'filtered') {
      const fmt = (items) => (items || []).filter(item => {
        const text = String(item);
        // a bare identifier that is not a known element and not an
        // expression/keyword would become a phantom on reparse
        if (/^[A-Za-z0-9_.-]+$/.test(text) && !byId.has(text) &&
            !['*', '*?'].includes(text)) {
          warn(`Pohled '${v.key}' odkazuje na neznámý prvek '${text}'; ` +
            'z include/exclude vynechán');
          return false;
        }
        return true;
      }).map(item => {
        const mapped = mapExpression(item);
        return /^[A-Za-z0-9_*?!][A-Za-z0-9_.*?!<>=&|-]*$/.test(mapped)
          ? mapped : q(mapped);
      }).join(' ');
      if (Array.isArray(v.operations) && v.operations.length) {
        // V9: preserve the source order of include/exclude
        for (const op of v.operations) {
          if (!op || !['include', 'exclude'].includes(op.kind)) continue;
          const items = fmt(op.items);
          if (items) lines.push(`            ${op.kind} ${items}`);
        }
      } else {
        const include = fmt(v.include);
        const exclude = fmt(v.exclude);
        if (include) lines.push(`            include ${include}`);
        if (exclude) lines.push(`            exclude ${exclude}`);
      }
    }
    if ((v.animation || []).length) {
      const stepLines = [];
      for (const step of v.animation) {
        const ids = Array.isArray(step) ? step : (step.elements || []);
        const relIds = Array.isArray(step) ? [] : (step.relationships || []);
        const parts = [];
        for (const id of ids) {
          if (byId.has(id)) parts.push(idOf(id));
          else {
            warn(`Animace pohledu '${v.key}' odkazuje na neznámý prvek ` +
              `'${id}'; vynechán`);
          }
        }
        for (const rid of relIds) {
          const rel = workspace.model.relationships
            .find(r => r.id === String(rid));
          if (!rel) {
            warn(`Animace pohledu '${v.key}' odkazuje na neznámý vztah ` +
              `'${rid}'; vynechán`);
          } else if (relIdentifiers.has(rel.id)) {
            parts.push(relIdentifiers.get(rel.id));
          } else {
            // parser accepts the a -> b form as a relationship step
            parts.push(`${idOf(rel.sourceId)} -> ${idOf(rel.destinationId)}`);
          }
        }
        if (parts.length) stepLines.push(`                ${parts.join(' ')}`);
      }
      if (stepLines.length) {
        lines.push('            animation {', ...stepLines, '            }');
      }
    }
    propertiesLines(v.properties, '            ');
    if (v.autoLayout) {
      const al = v.autoLayout;
      let direction = String(al.direction || 'lr').toLowerCase();
      if (!['tb', 'bt', 'lr', 'rl'].includes(direction)) {
        warn(`Pohled '${v.key}': autoLayout směr '${al.direction}' není ` +
          'platný; použito lr');
        direction = 'lr';
      }
      let line = `            autoLayout ${direction}`;
      if (al.rankSeparation !== undefined || al.nodeSeparation !== undefined ||
          al.edgeSeparation !== undefined || al.vertices !== undefined) {
        const num = (value, field) => {
          if (value === undefined || value === null) return 300;
          if (Number.isFinite(Number(value))) return Number(value);
          warn(`Pohled '${v.key}': autoLayout ${field} '${value}' není ` +
            'číslo; použito 300');
          return 300;
        };
        line += ` ${num(al.rankSeparation, 'rankSeparation')} ` +
          `${num(al.nodeSeparation, 'nodeSeparation')} ` +
          `${num(al.edgeSeparation, 'edgeSeparation')}`;
        if (al.vertices !== undefined) line += ` ${al.vertices ? 'true' : 'false'}`;
      }
      lines.push(line);
    }
    lines.push('        }');
  }
  if ((workspace.themes || []).length) {
    lines.push(`        themes ${workspace.themes.map(t => q(String(t))).join(' ')}`);
  }
  const terminology = Object.entries(workspace.terminology || {});
  const validTerminology = terminology.filter(([k]) => VALID_IDENT.test(k));
  for (const [k, v] of terminology) {
    if (!VALID_IDENT.test(k)) {
      warn(`Terminology klíč '${k}' (hodnota '${v}') není platný DSL ` +
        'identifikátor; vynechán, aby nevznikla injekce/neplatná syntaxe');
    }
  }
  if (validTerminology.length) {
    lines.push('        terminology {');
    for (const [k, v] of validTerminology) lines.push(`            ${k} ${q(v)}`);
    lines.push('        }');
  }
  const branding = Object.entries(workspace.branding || {});
  const validBranding = branding.filter(([k]) => VALID_IDENT.test(k));
  for (const [k, v] of branding) {
    if (!VALID_IDENT.test(k)) {
      warn(`Branding klíč '${k}' (hodnota '${v}') není platný DSL ` +
        'identifikátor; vynechán, aby se data tiše nezkorumpovala');
    }
  }
  if (validBranding.length) {
    lines.push('        branding {');
    for (const [k, v] of validBranding) lines.push(`            ${k} ${q(v)}`);
    lines.push('        }');
  }
  const viewProps = Object.entries(workspace.viewProperties || {});
  if (viewProps.length) {
    lines.push('        properties {');
    for (const [k, v] of viewProps) {
      lines.push(`            ${q(k)} ${propValue(k, v)}`);
    }
    lines.push('        }');
  }
  const elementStyles = Array.isArray(workspace.styles.elements)
    ? workspace.styles.elements : [];
  const relationshipStyles = Array.isArray(workspace.styles.relationships)
    ? workspace.styles.relationships : [];
  if (elementStyles.length || relationshipStyles.length) {
    lines.push('        styles {');
    const styleValue = (key, val) => {
      if (typeof val === 'number' || typeof val === 'boolean') {
        return Number.isFinite(Number(val)) || typeof val === 'boolean'
          ? String(val) : q(String(val));
      }
      if (typeof val === 'string') return q(val);
      warn(`Hodnota stylu '${key}' není řetězec/číslo; uložena jako JSON`);
      return q(JSON.stringify(val));
    };
    const emitStyle = (kind, s) => {
      if (!s || typeof s !== 'object') {
        warn(`Styl (${kind}) není objekt; vynechán`);
        return;
      }
      lines.push(`            ${kind} ${q(s.tag ?? '')} {`);
      for (const [k, val] of Object.entries(s)) {
        if (k === 'tag') continue;
        if (k === 'colorScheme') {
          warn(`Styl '${s.tag}': colorScheme '${val}' (light/dark) se ` +
            'v DSL exportu zatím nevyjadřuje; vynecháno');
          continue;
        }
        if (!VALID_IDENT.test(k)) {
          warn(`Klíč stylu '${k}' (tag '${s.tag}') není platný DSL ` +
            'identifikátor; vynechán');
          continue;
        }
        if (k === 'properties' && val && typeof val === 'object') {
          propertiesLines(val, '                ');
          continue;
        }
        lines.push(`                ${k} ${styleValue(k, val)}`);
      }
      lines.push('            }');
    };
    for (const s of elementStyles) emitStyle('element', s);
    for (const s of relationshipStyles) emitStyle('relationship', s);
    lines.push('        }');
  }
  lines.push('    }', '}');
  if (exportWarnings.length) {
    workspace.warnings = workspace.warnings || [];
    for (const message of exportWarnings) {
      if (!workspace.warnings.some(w => w.message === message)) {
        workspace.warnings.push({ line: 0, message: `DSL export: ${message}` });
      }
    }
    const commentLines = exportWarnings.map(m =>
      `    // VAROVÁNÍ (DSL export): ${commentText(m)}`);
    // inside the workspace block, right after the opening line
    lines.splice(1, 0, ...commentLines);
  }
  return lines.join('\n') + '\n';
}

const FORMATS = {
  mermaid: { ext: 'mmd', mime: 'text/plain', perView: true, fn: exportMermaid },
  plantuml: { ext: 'puml', mime: 'text/plain', perView: true, fn: exportPlantUml },
  dot: { ext: 'dot', mime: 'text/plain', perView: true, fn: exportDot },
  svg: { ext: 'svg', mime: 'image/svg+xml', perView: true,
         fn: (ws, view) => renderSvg(ws, view, resolveView(ws, view)) },
  websequencediagrams: { ext: 'wsd', mime: 'text/plain', perView: true, fn: exportWebSequenceDiagrams },
  wsd: { ext: 'wsd', mime: 'text/plain', perView: true, fn: exportWebSequenceDiagrams },
  ilograph: { ext: 'yaml', mime: 'text/yaml', perView: false, fn: exportIlograph },
  theme: { ext: 'json', mime: 'application/json', perView: false, fn: exportTheme },
  json: { ext: 'json', mime: 'application/json', perView: false,
          fn: (ws) => JSON.stringify(exportStructurizrJson(ws), null, 2) + '\n' },
  dsl: { ext: 'dsl', mime: 'text/plain', perView: false, fn: exportDsl },
};

module.exports = {
  exportMermaid, exportPlantUml, exportDot, exportDsl,
  exportWebSequenceDiagrams, exportIlograph, exportTheme, FORMATS,
  exportStructurizrJson,
};
