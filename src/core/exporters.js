'use strict';
/** Diagram exporters: Mermaid, PlantUML (C4 + legend), DOT, WebSequenceDiagrams, Ilograph, JSON, theme, DSL. */
const { resolveView, toStructurizrJson } = require('./workspace');
const { renderSvg } = require('./layout');

function safeId(id) { return String(id).replace(/[^A-Za-z0-9_]/g, '_'); }
function q(s) {
  return `"${String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')}"`;
}
function oneLine(s) { return String(s ?? '').replace(/[\r\n]+/g, ' '); }

function exportMermaid(workspace, view) {
  const { elements, relationships, boundary } = resolveView(workspace, view);
  const direction = view.autoLayout && /lr|rl/.test(view.autoLayout.direction) ? 'LR' : 'TB';
  const lines = [`flowchart ${direction}`, `  %% ${oneLine(view.title || view.key)}`];
  const nodeLine = (e) => {
    const label = `${e.name}<br/><small>[${e.type}${e.technology ? ': ' + e.technology : ''}]</small>` +
      (e.description ? `<br/><small>${e.description}</small>` : '');
    const shape = e.tags.includes('Database') ? `[(${q(label)})]` : `[${q(label)}]`;
    return `  ${safeId(e.id)}${shape}`;
  };
  const inside = boundary ? elements.filter(e => e.parentId === boundary.id) : [];
  const outside = elements.filter(e => !inside.includes(e));
  outside.forEach(e => lines.push(nodeLine(e)));
  if (boundary && inside.length) {
    lines.push(`  subgraph ${safeId(boundary.id)}_boundary [${q(boundary.name)}]`);
    inside.forEach(e => lines.push('  ' + nodeLine(e)));
    lines.push('  end');
  }
  for (const r of relationships) {
    const label = [r.order ? `${r.order}.` : '', r.description, r.technology ? `[${r.technology}]` : '']
      .filter(Boolean).join(' ');
    lines.push(`  ${safeId(r.sourceId)} -->${label ? `|${q(label)}|` : ''} ${safeId(r.destinationId)}`);
  }
  return lines.join('\n') + '\n';
}

const PLANTUML_MACRO = {
  'Person': 'Person', 'Software System': 'System', 'Container': 'Container',
  'Component': 'Component', 'Deployment Node': 'Deployment_Node',
  'Infrastructure Node': 'Deployment_Node',
  'Container Instance': 'Container', 'Software System Instance': 'System',
  'Custom Element': 'System',
};

function exportPlantUml(workspace, view) {
  const { elements, relationships, boundary } = resolveView(workspace, view);
  const include = view.type === 'component' ? 'C4_Component'
    : view.type === 'container' ? 'C4_Container'
    : view.type === 'deployment' ? 'C4_Deployment' : 'C4_Context';
  const lines = [
    '@startuml',
    `!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/${include}.puml`,
    `title ${view.title || view.key}`,
    '',
  ];
  const nodeLine = (e, indent = '') => {
    const macro = e.tags.includes('Database') && e.type === 'Container' ? 'ContainerDb' : PLANTUML_MACRO[e.type] || 'System';
    const args = [safeId(e.id), q(e.name)];
    if (e.technology && (e.type === 'Container' || e.type === 'Component')) args.push(q(e.technology));
    if (e.description) args.push(q(e.description));
    return `${indent}${macro}(${args.join(', ')})`;
  };
  const inside = boundary ? elements.filter(e => e.parentId === boundary.id) : [];
  const outside = elements.filter(e => !inside.includes(e));
  outside.forEach(e => lines.push(nodeLine(e)));
  if (boundary && inside.length) {
    const boundaryMacro = view.type === 'component' ? 'Container_Boundary' : 'System_Boundary';
    lines.push(`${boundaryMacro}(${safeId(boundary.id)}_boundary, ${q(boundary.name)}) {`);
    inside.forEach(e => lines.push(nodeLine(e, '  ')));
    lines.push('}');
  }
  lines.push('');
  for (const r of relationships) {
    const label = r.order ? `${r.order}. ${r.description}` : r.description;
    const args = [safeId(r.sourceId), safeId(r.destinationId), q(label)];
    if (r.technology) args.push(q(r.technology));
    lines.push(`Rel(${args.join(', ')})`);
  }
  lines.push('', 'SHOW_LEGEND()', '@enduml');
  return lines.join('\n') + '\n';
}

/** WebSequenceDiagrams export for dynamic views (sequence diagram). */
function exportWebSequenceDiagrams(workspace, view) {
  const { elements, relationships } = resolveView(workspace, view);
  const lines = [`title ${view.title || view.key}`, ''];
  for (const e of elements) {
    lines.push(`participant ${q(e.name)} as ${safeId(e.id)}`);
  }
  lines.push('');
  const ordered = [...relationships].sort((a, b) =>
    String(a.order || '').localeCompare(String(b.order || ''), undefined, { numeric: true }));
  for (const r of ordered) {
    const label = [r.order ? `${r.order}.` : '', r.description,
      r.technology ? `[${r.technology}]` : ''].filter(Boolean).join(' ');
    lines.push(`${safeId(r.sourceId)}->${safeId(r.destinationId)}: ${label}`);
  }
  return lines.join('\n') + '\n';
}

/** Ilograph export: whole workspace as YAML. */
function exportIlograph(workspace) {
  const yaml = (v) => JSON.stringify(String(v ?? ''));
  const lines = ['resources:'];
  const emit = (e, indent) => {
    lines.push(`${indent}- id: ${yaml(e.id)}`);
    lines.push(`${indent}  name: ${yaml(e.name)}`);
    if (e.description) lines.push(`${indent}  description: ${yaml(e.description)}`);
    const kids = workspace.model.elements.filter(k => k.parentId === e.id);
    if (kids.length) {
      lines.push(`${indent}  children:`);
      kids.forEach(k => emit(k, indent + '    '));
    }
  };
  workspace.model.elements.filter(e => !e.parentId).forEach(e => emit(e, '  '));
  lines.push('perspectives:');
  lines.push(`  - name: ${yaml(workspace.name)}`);
  lines.push('    relations:');
  for (const r of workspace.model.relationships) {
    if (r.implied) continue;
    lines.push(`      - from: ${yaml(r.sourceId)}`);
    lines.push(`        to: ${yaml(r.destinationId)}`);
    if (r.description) lines.push(`        label: ${yaml(r.description)}`);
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
  const { elements, relationships, boundary } = resolveView(workspace, view);
  const lines = ['digraph {', '  rankdir=TB;', '  node [shape=box, style="rounded,filled", fillcolor="#1168bd", fontcolor="#ffffff", fontname="Arial"];',
    `  label=${q(view.title || view.key)};`, '  labelloc=t;'];
  const nodeLine = (e, indent = '  ') => {
    const label = `${e.name}\\n[${e.type}${e.technology ? ': ' + e.technology : ''}]` +
      (e.description ? `\\n${e.description}` : '');
    return `${indent}${safeId(e.id)} [label=${q(label)}];`;
  };
  const inside = boundary ? elements.filter(e => e.parentId === boundary.id) : [];
  elements.filter(e => !inside.includes(e)).forEach(e => lines.push(nodeLine(e)));
  if (boundary && inside.length) {
    lines.push(`  subgraph cluster_${safeId(boundary.id)} {`, `    label=${q(boundary.name)};`, '    style=dashed;');
    inside.forEach(e => lines.push(nodeLine(e, '    ')));
    lines.push('  }');
  }
  for (const r of relationships) {
    const label = [r.order ? `${r.order}.` : '', r.description, r.technology ? `[${r.technology}]` : '']
      .filter(Boolean).join(' ');
    lines.push(`  ${safeId(r.sourceId)} -> ${safeId(r.destinationId)} [label=${q(label)}];`);
  }
  lines.push('}');
  return lines.join('\n') + '\n';
}

/** Regenerate DSL from the model (round-trip for the supported subset). */
function exportDsl(workspace) {
  const lines = [];
  lines.push(`workspace ${q(workspace.name)} ${q(workspace.description)} {`, '', '    model {');
  const elements = workspace.model.elements;
  const keyword = {
    'Person': 'person', 'Software System': 'softwareSystem', 'Container': 'container',
    'Component': 'component', 'Deployment Node': 'deploymentNode',
    'Infrastructure Node': 'infrastructureNode', 'Custom Element': 'element',
  };
  const emit = (e, indent) => {
    if (e.type.endsWith('Instance')) {
      const kw = e.type === 'Container Instance' ? 'containerInstance' : 'softwareSystemInstance';
      lines.push(`${indent}${e.id} = ${kw} ${e.instanceOf}`);
      return;
    }
    const extraTags = e.tags.filter(t => !['Element', e.type].includes(t)).join(',');
    const args = [q(e.name), q(e.description)];
    if (['Container', 'Component', 'Deployment Node', 'Infrastructure Node', 'Custom Element'].includes(e.type)) {
      args.push(q(e.technology));
    }
    if (extraTags) args.push(q(extraTags));
    const kids = elements.filter(k => k.parentId === e.id);
    lines.push(`${indent}${e.id} = ${keyword[e.type] || 'element'} ${args.join(' ')}${kids.length ? ' {' : ''}`);
    kids.forEach(k => emit(k, indent + '    '));
    if (kids.length) lines.push(`${indent}}`);
  };
  elements.filter(e => !e.parentId && !e.environment).forEach(e => emit(e, '        '));
  for (const env of workspace.model.deploymentEnvironments) {
    lines.push('', `        deploymentEnvironment ${q(env)} {`);
    elements.filter(e => e.environment === env && !e.parentId).forEach(e => emit(e, '            '));
    lines.push('        }');
  }
  lines.push('');
  for (const r of workspace.model.relationships) {
    if (r.implied) continue;
    const args = [q(r.description)];
    if (r.technology) args.push(q(r.technology));
    lines.push(`        ${r.sourceId} -> ${r.destinationId} ${args.join(' ')}`);
  }
  lines.push('    }', '', '    views {');
  for (const v of workspace.views) {
    const head = [v.type];
    if (v.type === 'filtered') head.push(q(v.baseViewKey), v.filterMode, q(v.filterTags.join(',')), q(v.key));
    else if (v.type === 'deployment') head.push(v.scopeId || '', q(v.environment || ''), q(v.key));
    else if (v.scopeId) head.push(v.scopeId, q(v.key));
    else head.push(q(v.key));
    lines.push(`        ${head.filter(Boolean).join(' ')} {`);
    if (v.type === 'dynamic') {
      for (const r of v.dynamicRelationships) {
        lines.push(`            ${r.order}: ${r.sourceId} -> ${r.destinationId} ${q(r.description)}`);
      }
    } else {
      if (v.include.length) lines.push(`            include ${v.include.join(' ')}`);
      if (v.exclude.length) lines.push(`            exclude ${v.exclude.join(' ')}`);
    }
    if (v.autoLayout) lines.push(`            autoLayout ${v.autoLayout.direction}`);
    lines.push('        }');
  }
  if (workspace.styles.elements.length || workspace.styles.relationships.length) {
    lines.push('        styles {');
    for (const s of workspace.styles.elements) {
      lines.push(`            element ${q(s.tag)} {`);
      for (const [k, val] of Object.entries(s)) if (k !== 'tag') lines.push(`                ${k} ${val}`);
      lines.push('            }');
    }
    for (const s of workspace.styles.relationships) {
      lines.push(`            relationship ${q(s.tag)} {`);
      for (const [k, val] of Object.entries(s)) if (k !== 'tag') lines.push(`                ${k} ${val}`);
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
          fn: (ws) => JSON.stringify(toStructurizrJson(ws), null, 2) + '\n' },
  dsl: { ext: 'dsl', mime: 'text/plain', perView: false, fn: exportDsl },
};

module.exports = { exportMermaid, exportPlantUml, exportDot, exportDsl, exportWebSequenceDiagrams, exportIlograph, exportTheme, FORMATS };
