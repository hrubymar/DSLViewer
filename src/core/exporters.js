'use strict';
/** Diagram exporters: Mermaid, PlantUML (C4 + legend), DOT, WebSequenceDiagrams, Ilograph, JSON, theme, DSL. */
const { resolveView, toStructurizrJson } = require('./workspace');
const { normalizeStructurizrJsonExport } = require('./json');
const { renderSvg } = require('./layout');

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
function q(s) {
  return `"${String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')}"`;
}
function oneLine(s) { return String(s ?? '').replace(/[\r\n]+/g, ' '); }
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
  return oneLine(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '#quot;').replace(/\|/g, '#124;')
    .replace(/\[/g, '#91;').replace(/\]/g, '#93;');
}

function exportMermaid(workspace, view) {
  const resolved = resolveView(workspace, view);
  const { relationships } = resolved;
  const mapId = idMapper();
  const lines = [`flowchart ${directionOf(view)}`, `  %% ${oneLine(view.title || view.key)}`];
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
    `title ${oneLine(view.title || view.key)}`,
    (direction === 'LR' || direction === 'RL')
      ? 'left to right direction' : 'top to bottom direction',
    '',
  ];
  const nodeArgs = (e) => {
    const target = e.instanceOf ? byId.get(e.instanceOf) : null;
    const technology = e.technology || (target && target.technology) || '';
    const description = e.description || (target && target.description) || '';
    const args = [mapId(e.id), q(e.name)];
    if (['Container', 'Component', 'Deployment Node', 'Infrastructure Node',
      'Container Instance'].includes(e.type)) {
      args.push(q(technology), q(description));
    } else if (e.type === 'Custom Element') {
      args.push(q([e.metadata || technology, description].filter(Boolean).join(' - ')));
    } else {
      args.push(q(description));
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
    lines.push(`${indent}${macro}(${id}, ${q(node.name)}) {`);
    node.children.forEach(child => emit(child, indent + '  '));
    lines.push(`${indent}}`);
  };
  viewTree(workspace, view, resolved).forEach(node => emit(node, ''));
  lines.push('');
  for (const r of relationships) {
    const label = r.order ? `${r.order}. ${r.description}` : r.description;
    const args = [mapId(r.sourceId), mapId(r.destinationId), q(label)];
    if (r.technology) args.push(q(r.technology));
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
  const lines = [`title ${oneLine(view.title || view.key)}`, ''];
  for (const e of elements) {
    const kind = e.type === 'Person' ? 'actor' : 'participant';
    lines.push(`${kind} ${q(e.name)} as ${mapId(e.id)}`);
  }
  lines.push('');
  const ordered = [...relationships].sort((a, b) =>
    String(a.order || '').localeCompare(String(b.order || ''), undefined, { numeric: true }));
  for (const r of ordered) {
    const label = [r.order ? `${r.order}.` : '', oneLine(r.description),
      r.technology ? `[${oneLine(r.technology)}]` : ''].filter(Boolean).join(' ');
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
  const yaml = (v) => JSON.stringify(String(v ?? ''));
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
    name: workspace.name,
    description: workspace.description,
    elements: workspace.styles.elements,
    relationships: workspace.styles.relationships,
  }, null, 2) + '\n';
}

function exportDot(workspace, view) {
  const resolved = resolveView(workspace, view);
  const { relationships } = resolved;
  const mapId = idMapper();
  const dotQ = (parts) => '"' + parts.map(p => String(p ?? '')
    .replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' '))
    .join('\\n') + '"';
  const lines = ['digraph {', `  rankdir=${directionOf(view)};`,
    '  node [shape=box, style="rounded,filled", fillcolor="#1168bd", fontcolor="#ffffff", fontname="Arial"];',
    `  label=${q(view.title || view.key)};`, '  labelloc=t;'];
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
      `${indent}  label=${q(title)};`, `${indent}  style=dashed;`);
    if (node.kind === 'element') lines.push(nodeLine(node.element, indent + '  '));
    node.children.forEach(child => emit(child, indent + '  '));
    lines.push(`${indent}}`);
  };
  viewTree(workspace, view, resolved).forEach(node => emit(node, '  '));
  for (const r of relationships) {
    const label = [r.order ? `${r.order}.` : '', r.description,
      r.technology ? `[${r.technology}]` : ''].filter(Boolean).join(' ');
    lines.push(`  ${mapId(r.sourceId)} -> ${mapId(r.destinationId)} [label=${q(label)}];`);
  }
  lines.push('}');
  return lines.join('\n') + '\n';
}

/** Regenerate DSL from the model (round-trip for the supported subset). */
function exportDsl(workspace) {
  const lines = [];
  const elements = workspace.model.elements;
  const mapId = idMapper();
  const idOf = (id) => (id ? mapId(id) : id);
  // pre-map every element so references are stable
  elements.forEach(e => mapId(e.id));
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
  const documentationLines = (documentation, indent) => {
    if (!documentation) return;
    for (const section of documentation.sections || []) {
      lines.push(`${indent}// documentation section ${q(section.title || '')}` +
        (section.format ? ` (${section.format})` : ''));
      for (const line of String(section.content || '').split('\n')) {
        lines.push(`${indent}// ${line}`);
      }
    }
    for (const decision of documentation.decisions || []) {
      lines.push(`${indent}// decision ${q(decision.title || '')}` +
        (decision.status ? ` (${decision.status})` : '') +
        (decision.date ? ` ${decision.date}` : ''));
      for (const line of String(decision.content || '').split('\n')) {
        lines.push(`${indent}// ${line}`);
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
  const propertiesLines = (props, indent) => {
    const entries = Object.entries(props || {})
      .filter(([k]) => k !== 'structurizr.dsl.identifier');
    if (!entries.length) return;
    lines.push(`${indent}properties {`);
    for (const [k, v] of entries) lines.push(`${indent}    ${q(k)} ${q(v)}`);
    lines.push(`${indent}}`);
  };
  const perspectiveLines = (perspectives, indent) => {
    for (const p of perspectives || []) {
      lines.push(`${indent}perspectives {`);
      lines.push(`${indent}    ${q(p.name)} ${q(p.description || '')}` +
        (p.value ? ` ${q(p.value)}` : ''));
      lines.push(`${indent}}`);
    }
  };

  lines.push(`workspace ${q(workspace.name)} ${q(workspace.description)} {`);
  const wsProps = Object.entries(workspace.properties || {});
  if (wsProps.length) {
    lines.push('    properties {');
    for (const [k, v] of wsProps) lines.push(`        ${q(k)} ${q(v)}`);
    lines.push('    }');
  }
  const scopeValue = (workspace.workspaceConfiguration || {}).scope ||
    (workspace.configuration || {}).scope;
  const visibilityValue = (workspace.workspaceConfiguration || {}).visibility ||
    (workspace.configuration || {}).visibility;
  if (scopeValue || visibilityValue) {
    lines.push('', '    configuration {');
    if (scopeValue) {
      const scope = String(scopeValue).toLowerCase().replace(/[\s_-]/g, '');
      lines.push(`        scope ${scope === 'softwaresystem' ? 'softwaresystem' : scope}`);
    }
    if (visibilityValue) {
      lines.push(`        visibility ${String(visibilityValue).toLowerCase()}`);
    }
    lines.push('    }');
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
  const emitElement = (e, indent) => {
    if (e.type === 'Group' || e.type === 'Deployment Group') return;
    const kids = elements.filter(k => k.parentId === e.id &&
      k.type !== 'Group' && k.type !== 'Deployment Group');
    const extraTags = e.tags.filter(t => !['Element', e.type].includes(t)).join(',');
    let head;
    if (e.type.endsWith('Instance')) {
      const kw = e.type === 'Container Instance' ? 'containerInstance' : 'softwareSystemInstance';
      const groups = (e.deploymentGroups || []).join(',');
      // grammar: <kw> <identifier> [deploymentGroups] [tags]; with tags
      // but no deployment groups an empty placeholder is required,
      // otherwise upstream reads the tags as deployment groups
      head = `${idOf(e.id)} = ${kw} ${idOf(e.instanceOf)}` +
        (groups ? ` ${q(groups)}` : extraTags ? ' ""' : '') +
        (extraTags ? ` ${q(extraTags)}` : '');
    } else if (e.type === 'Custom Element') {
      head = `${idOf(e.id)} = element ${q(e.name)} ${q(e.metadata || e.technology || '')} ` +
        `${q(e.description)}` + (extraTags ? ` ${q(extraTags)}` : '');
    } else if (['Container', 'Component', 'Deployment Node', 'Infrastructure Node']
      .includes(e.type)) {
      head = `${idOf(e.id)} = ${keyword[e.type]} ${q(e.name)} ${q(e.description)} ` +
        `${q(e.technology)}` + (extraTags ? ` ${q(extraTags)}` : '');
    } else {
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
    const hasBlock = kids.length || e.url || e.location ||
      hasDocumentation(e.documentation) ||
      Object.keys(e.properties || {}).filter(k => k !== 'structurizr.dsl.identifier').length ||
      (e.perspectives || []).length || (e.healthChecks || []).length;
    lines.push(`${indent}${head}${hasBlock ? ' {' : ''}`);
    if (hasBlock) {
      if (e.url) lines.push(`${indent}    url ${q(e.url)}`);
      if (e.location) lines.push(`${indent}    location ${q(e.location)}`);
      propertiesLines(e.properties, indent + '    ');
      perspectiveLines(e.perspectives, indent + '    ');
      documentationLines(e.documentation, indent + '    ');
      for (const hc of e.healthChecks || []) {
        lines.push(`${indent}    healthCheck ${q(hc.name || '')} ${q(hc.url || '')}` +
          (hc.interval ? ` ${hc.interval}` : '') + (hc.timeout ? ` ${hc.timeout}` : ''));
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
  lines.push('');
  for (const r of workspace.model.relationships) {
    if (r.implied || r.replicated) continue;
    const extraTags = (r.tags || []).filter(t => t !== 'Relationship').join(',');
    const args = [q(r.description), q(r.technology)];
    if (extraTags) args.push(q(extraTags));
    const assignment = r.identifier && /^[A-Za-z_][\w-]*$/.test(r.identifier)
      ? `${r.identifier} = ` : '';
    const arrow = r.interactionStyle === 'Asynchronous' ? '--async->'
      : r.interactionStyle === 'Synchronous' ? '--sync->' : '->';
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
  for (const v of workspace.views) {
    const head = [viewKeyword[v.type] || v.type];
    if (v.type === 'filtered') {
      head.push(q(v.baseViewKey), v.filterMode || 'exclude',
        q((v.filterTags || []).join(',')), q(v.key));
    } else if (v.type === 'deployment') {
      head.push(v.scopeId ? idOf(v.scopeId) : '*', q(v.environment || ''), q(v.key));
    } else if (v.type === 'dynamic' || v.type === 'image') {
      head.push(v.scopeId ? idOf(v.scopeId) : '*', q(v.key));
    } else if (v.scopeId) {
      head.push(idOf(v.scopeId), q(v.key));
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
        const text = String(value);
        if (text.includes('\n') && !text.includes('\"\"\"')) {
          lines.push(`            ${kw} \"\"\"`);
          text.split('\n').forEach(line => lines.push(`                ${line}`));
          lines.push('                \"\"\"');
        } else {
          lines.push(`            ${kw} ${q(text)}`);
        }
      };
      if (keyword === 'kroki' && content && !content.includes('\n')) {
        const m = String(content).match(/^(\S+)\s+([\s\S]+)$/);
        if (m) lines.push(`            kroki ${m[1]} ${q(m[2])}`);
        else emitContent('kroki', content);
      } else {
        emitContent(keyword, content);
      }
      if (v.contentLight) emitContent('light', v.contentLight);
      if (v.contentDark) emitContent('dark', v.contentDark);
    } else if (v.type === 'dynamic') {
      for (const r of v.dynamicRelationships || []) {
        if (r.invalid) continue;
        const desc = r.description ? ` ${q(r.description)}` : '';
        const tech = r.technology ? ` ${q(r.technology)}` : '';
        lines.push(`            ${r.order ? r.order + ': ' : ''}` +
          `${idOf(r.sourceId)} -> ${idOf(r.destinationId)}${desc}${tech}`);
      }
    } else if (v.type !== 'filtered') {
      const fmt = (items) => items.map(item => {
        const mapped = mapExpression(item);
        return /[\s]/.test(mapped) ? q(mapped) : mapped;
      }).join(' ');
      if ((v.include || []).length) lines.push(`            include ${fmt(v.include)}`);
      if ((v.exclude || []).length) lines.push(`            exclude ${fmt(v.exclude)}`);
    }
    for (const step of v.animation || []) {
      const ids = Array.isArray(step) ? step : (step.elements || []);
      if (!ids.length) continue;
      if (!lines.some(l => l.trim() === 'animation {')) {
        // animation block is emitted below as a whole
      }
    }
    if ((v.animation || []).length) {
      lines.push('            animation {');
      for (const step of v.animation) {
        const ids = Array.isArray(step) ? step : (step.elements || []);
        const relIds = Array.isArray(step) ? [] : (step.relationships || []);
        const relIdentifiers = relIds.map(rid => {
          const rel = workspace.model.relationships.find(r => r.id === String(rid));
          return rel && rel.identifier;
        }).filter(Boolean);
        const all = [...ids.map(idOf), ...relIdentifiers];
        if (all.length) lines.push(`                ${all.join(' ')}`);
      }
      lines.push('            }');
    }
    propertiesLines(v.properties, '            ');
    if (v.autoLayout) {
      const al = v.autoLayout;
      let line = `            autoLayout ${al.direction || 'lr'}`;
      if (al.rankSeparation !== undefined || al.nodeSeparation !== undefined ||
          al.edgeSeparation !== undefined || al.vertices !== undefined) {
        line += ` ${al.rankSeparation ?? 300} ${al.nodeSeparation ?? 300}` +
          ` ${al.edgeSeparation ?? 300}`;
        if (al.vertices !== undefined) line += ` ${al.vertices ? 'true' : 'false'}`;
      }
      lines.push(line);
    }
    lines.push('        }');
  }
  if ((workspace.themes || []).length) {
    lines.push(`        themes ${workspace.themes.map(q).join(' ')}`);
  }
  const terminology = Object.entries(workspace.terminology || {});
  if (terminology.length) {
    lines.push('        terminology {');
    for (const [k, v] of terminology) lines.push(`            ${k} ${q(v)}`);
    lines.push('        }');
  }
  const branding = Object.entries(workspace.branding || {});
  if (branding.length) {
    lines.push('        branding {');
    for (const [k, v] of branding) lines.push(`            ${k} ${q(v)}`);
    lines.push('        }');
  }
  if (workspace.styles.elements.length || workspace.styles.relationships.length) {
    lines.push('        styles {');
    const styleValue = (val) => typeof val === 'number' || typeof val === 'boolean'
      ? String(val) : q(val);
    for (const s of workspace.styles.elements) {
      lines.push(`            element ${q(s.tag)} {`);
      for (const [k, val] of Object.entries(s)) {
        if (k !== 'tag') lines.push(`                ${k} ${styleValue(val)}`);
      }
      lines.push('            }');
    }
    for (const s of workspace.styles.relationships) {
      lines.push(`            relationship ${q(s.tag)} {`);
      for (const [k, val] of Object.entries(s)) {
        if (k !== 'tag') lines.push(`                ${k} ${styleValue(val)}`);
      }
      lines.push('            }');
    }
    lines.push('        }');
  }
  lines.push('    }', '}');
  return lines.join('\n') + '\n';
}

const FORMATS = {
  mermaid: { ext: 'mmd', mime: 'text/plain', perView: true, fn: exportMermaid },
  plantuml: { ext: 'puml', mime: 'text/plain', perView: true, fn: exportPlantUml },
  dot: { ext: 'dot', mime: 'text/plain', perView: true, fn: exportDot },
  svg: { ext: 'svg', mime: 'image/svg+xml', perView: true,
         fn: (ws, view) => renderSvg(ws, view, resolveView(ws, view)) },
  websequencediagrams: { ext: 'wsd', mime: 'text/plain', perView: true, fn: exportWebSequenceDiagrams },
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
