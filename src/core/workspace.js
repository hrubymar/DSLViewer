'use strict';
const { messagesFor } = require('./messages');
/** View resolution, inspection and Structurizr JSON export. */

const indexCache = new WeakMap();
function indexElements(workspace) {
  let index = indexCache.get(workspace);
  if (!index || index.size !== workspace.model.elements.length) {
    index = new Map(workspace.model.elements.map(e => [e.id, e]));
    indexCache.set(workspace, index);
  }
  return index;
}
const childrenCache = new WeakMap();
function childrenOf(workspace, id) {
  let byParent = childrenCache.get(workspace);
  if (!byParent) {
    byParent = new Map();
    for (const e of workspace.model.elements) {
      if (!byParent.has(e.parentId)) byParent.set(e.parentId, []);
      byParent.get(e.parentId).push(e);
    }
    childrenCache.set(workspace, byParent);
  }
  return byParent.get(id) || [];
}
function ancestorsOf(byId, element) {
  const out = [];
  let cur = element;
  while (cur && cur.parentId) { cur = byId.get(cur.parentId); if (cur) out.push(cur); }
  return out;
}

/**
 * Resolve which elements/relationships a view shows.
 * Returns { elements, relationships, boundary } where relationships are
 * mapped onto visible ancestors (e.g. a container relationship shown in a
 * system context view becomes a system relationship).
 */
function resolveView(workspace, view, _depth = 0) {
  if (_depth > 16) throw new Error('Cyklický filtered view');
  const byId = indexElements(workspace);
  const elements = workspace.model.elements;
  const rels = workspace.model.relationships;
  const visible = new Set();
  let boundary = null;

  const add = (id) => { if (byId.has(id)) visible.add(id); };
  const connectedTo = (ids) => {
    const out = new Set();
    for (const r of rels) {
      if (ids.has(r.sourceId)) out.add(r.destinationId);
      if (ids.has(r.destinationId)) out.add(r.sourceId);
    }
    return out;
  };
  // ids of an element plus all descendants
  const subtree = (id) => {
    const out = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const e of elements) if (e.parentId && out.has(e.parentId) && !out.has(e.id)) { out.add(e.id); grew = true; }
    }
    return out;
  };

  const includeAll = view.include.includes('*');
  const explicit = view.include.filter(i => i !== '*');

  switch (view.type) {
    case 'systemlandscape':
    case 'model':
    case 'custom': {
      if (includeAll || !explicit.length) {
        elements.filter(e => !e.parentId && !e.environment && e.type !== 'Group' && e.type !== 'Deployment Group').forEach(e => add(e.id));
      }
      break;
    }
    case 'systemcontext': {
      add(view.scopeId);
      if (includeAll || !explicit.length) {
        const scopeTree = subtree(view.scopeId);
        for (const id of connectedTo(scopeTree)) {
          const el = byId.get(id);
          if (!el || scopeTree.has(id)) continue;
          // show the top-level ancestor of the connected element
          const top = ancestorsOf(byId, el).pop() || el;
          if (!top.environment) add(top.id);
        }
      }
      break;
    }
    case 'container':
    case 'component': {
      boundary = byId.get(view.scopeId) || null;
      const kids = childrenOf(workspace, view.scopeId).filter(e => e.type !== 'Group');
      if (includeAll || !explicit.length) {
        kids.forEach(e => add(e.id));
        const kidTree = new Set();
        kids.forEach(k => subtree(k.id).forEach(id => kidTree.add(id)));
        for (const id of connectedTo(kidTree)) {
          if (kidTree.has(id) || id === view.scopeId) continue;
          const el = byId.get(id);
          if (!el || el.environment) continue;
          // external element: show it at the level it is referenced,
          // unless it lives inside another system -> show that system
          const parent = el.parentId ? byId.get(el.parentId) : null;
          if (parent && parent.id !== view.scopeId && el.type === 'Component') add(parent.id);
          else add(el.id);
        }
      }
      break;
    }
    case 'components-auto': {
      // file without views: show every element; parent links are added
      // below as dashed containment relationships
      elements.filter(e => e.type !== 'Group' && e.type !== 'Deployment Group')
        .forEach(e => add(e.id));
      break;
    }
    case 'deployment': {
      const inEnv = elements.filter(e => e.environment && view.environment &&
        e.environment.toLowerCase() === String(view.environment).toLowerCase() && e.type !== 'Deployment Group');
      if (includeAll || !explicit.length) inEnv.forEach(e => add(e.id));
      boundary = null;
      break;
    }
    case 'dynamic': {
      for (const r of view.dynamicRelationships) { add(r.sourceId); add(r.destinationId); }
      break;
    }
    case 'filtered': {
      const base = workspace.views.find(v => v.key === view.baseViewKey);
      if (base) {
        const resolved = resolveView(workspace, base, _depth + 1);
        boundary = resolved.boundary;
        for (const e of resolved.elements) {
          const hasTag = view.filterTags.some(t => e.tags.includes(t));
          if (view.filterMode === 'exclude' ? !hasTag : hasTag) add(e.id);
        }
        // keep the boundary's children visible in filtered container views
        if (boundary) childrenOf(workspace, boundary.id).forEach(e => { if (visible.has(e.id)) add(e.id); });
      }
      break;
    }
    default: break;
  }

  for (const item of explicit) {
    if (item.includes('->')) {
      const [s, d] = item.split('->').map(s => s.trim());
      add(s); add(d);
    } else if (item.endsWith('.*')) {
      childrenOf(workspace, item.slice(0, -2)).forEach(e => add(e.id));
    } else if (/^element\.tag==/.test(item)) {
      const tag = item.split('==')[1];
      elements.filter(e => e.tags.includes(tag)).forEach(e => add(e.id));
    } else add(item);
  }
  for (const item of view.exclude) {
    if (!item.includes('->')) visible.delete(item);
  }

  // relationships between visible elements (mapped to visible ancestors)
  const visibleAncestor = (id) => {
    let cur = byId.get(id);
    while (cur) {
      if (visible.has(cur.id)) return cur.id;
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return null;
  };
  const sourceRels = view.type === 'dynamic'
    ? view.dynamicRelationships.map((r, i) => ({
        id: `dyn-${i}`, sourceId: r.sourceId, destinationId: r.destinationId,
        description: r.description, technology: r.technology, tags: ['Relationship'], order: r.order,
      }))
    : rels;
  const seen = new Set();
  const relationships = [];
  for (const r of sourceRels) {
    const s = visibleAncestor(r.sourceId);
    const d = visibleAncestor(r.destinationId);
    if (!s || !d || s === d) continue;
    if (view.exclude.includes(`${r.sourceId}->${r.destinationId}`)) continue;
    const key = `${s}->${d}|${r.description}|${r.technology || ''}|${r.order || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    relationships.push({ ...r, sourceId: s, destinationId: d });
  }

  return {
    elements: elements.filter(e => visible.has(e.id)),
    relationships,
    boundary,
  };
}

/** Basic inspection rules (subset of structurizr-inspection). */
function inspectWorkspace(workspace, lang) {
  const msg = messagesFor(lang);
  const props = workspace.properties || {};
  if (String(props['structurizr.inspection']).toLowerCase() === 'false') return [];
  const violations = [];
  const byId = indexElements(workspace);
  // Severity configurable like upstream: structurizr.inspection.<type>=error|warning|info|ignore
  // with wildcard fallbacks structurizr.inspection.model.* etc.
  const severityFor = (type, fallback) => {
    const parts = type.split('.');
    for (let n = parts.length; n >= 1; n--) {
      const key = 'structurizr.inspection.' + parts.slice(0, n).join('.') + (n < parts.length ? '.*' : '');
      const value = String(props[key] || '').toLowerCase();
      if (['error', 'warning', 'info', 'ignore'].includes(value)) return value;
    }
    return fallback;
  };
  const push = (severity, message, elementId, type) => {
    const finalSeverity = type ? severityFor(type, severity) : severity;
    if (finalSeverity === 'ignore') return;
    violations.push({ severity: finalSeverity, message, elementId: elementId || null, type: type || null });
  };

  for (const e of workspace.model.elements) {
    if (!e.description && !e.type.endsWith('Instance') &&
        !['Group', 'Deployment Group', 'Deployment Node', 'Infrastructure Node'].includes(e.type)) {
      push('warning', msg.noDescription(e), e.id, 'model.element.description');
    }
    if ((e.type === 'Container' || e.type === 'Component') && !e.technology) {
      push('warning', msg.noTechnology(e), e.id, 'model.element.technology');
    }
    if (e.instanceOf && !byId.has(e.instanceOf)) {
      push('error', msg.unknownInstanceOf(e), e.id, 'model.element.instance');
    }
  }
  const connected = new Set();
  for (const r of workspace.model.relationships) {
    connected.add(r.sourceId); connected.add(r.destinationId);
    if (!byId.has(r.sourceId)) push('error', msg.unknownSource(r), null, 'model.relationship.source');
    if (!byId.has(r.destinationId)) push('error', msg.unknownDestination(r), null, 'model.relationship.destination');
    if (!r.description) push('info', msg.relNoDescription(r), null, 'model.relationship.description');
  }
  for (const e of workspace.model.elements) {
    if (!connected.has(e.id) && !e.parentId && !e.environment && workspace.model.elements.length > 1) {
      push('info', msg.noRelationships(e), e.id, 'model.element.disconnected');
    }
  }
  // --- phase 4: inspections mirroring structurizr-inspection ---
  if (!workspace.model.elements.length) push('error', msg.emptyModel(), null, 'model.empty');
  if (!workspace.views.length) push('warning', msg.emptyViews(), null, 'views.empty');
  const systems = workspace.model.elements.filter(e => e.type === 'Software System');
  const contextViews = workspace.views.filter(v => v.type === 'systemcontext');
  const containerViews = workspace.views.filter(v => v.type === 'container');
  const detailedSystems = new Set(containerViews.map(v => v.scopeId).filter(Boolean));
  if (systems.length > 1 && detailedSystems.size > 1) {
    push('info', msg.multipleDetailed(), null, 'model.multipleSoftwaresystemsDetailed');
  }
  if (systems.length > 1 && new Set(contextViews.map(v => v.scopeId)).size > 1) {
    push('info', msg.multipleContext(), null, 'views.systemcontext.multiple');
  }
  for (const e of workspace.model.elements) {
    if ((e.type === 'Deployment Node' || e.type === 'Infrastructure Node') && !e.technology) {
      push('warning', msg.noTechnology(e), e.id, 'model.element.technology');
    }
    if (e.type === 'Deployment Node' &&
        !workspace.model.elements.some(k => k.parentId === e.id)) {
      push('warning', msg.emptyDeploymentNode(e), e.id, 'model.deploymentnode.empty');
    }
    if (/^(person|softwaresystem|container|component|deploymentnode|infrastructurenode)-?\d+$/i.test(e.id)) {
      push('info', msg.generatedKey(e), e.id, 'model.element.key');
    }
  }
  for (const r of workspace.model.relationships) {
    const dest = byId.get(r.destinationId);
    if (dest && ['Container', 'Component'].includes(dest.type) && !r.technology && !r.implied) {
      push('info', msg.relNoTechnology(r), null, 'model.relationship.technology');
    }
  }
  const inViews = new Set();
  for (const v of workspace.views) {
    const resolved = resolveView(workspace, v);
    resolved.elements.forEach(e => inViews.add(e.id));
    if (!resolved.elements.length && v.type !== 'image') {
      push('warning', msg.emptyView(v), null, 'views.view.empty');
    }
    if (/^(systemlandscape|systemcontext|container|component|deployment|dynamic)-/.test(v.key)) {
      push('info', msg.generatedViewKey(v), null, 'views.view.key');
    }
  }
  for (const e of workspace.model.elements) {
    if (!inViews.has(e.id) && !e.type.endsWith('Instance') &&
        ['Person', 'Software System', 'Container', 'Component'].includes(e.type)) {
      push('info', msg.notInAnyView(e), e.id, 'model.element.notInAnyViews');
    }
  }
  for (const style of workspace.styles.elements) {
    if (style.metadata && !String(style.metadata).includes('{')) {
      push('info', msg.styleMetadata(style), null, 'views.style.metadata');
    }
  }
  const scope = workspace.properties && workspace.properties['structurizr.scope'];
  if (scope && !['softwaresystem', 'landscape', 'none'].includes(String(scope).toLowerCase())) {
    push('warning', msg.unknownScope(scope), null, 'workspace.scope');
  }
  for (const v of workspace.views) {
    if (v.scopeId && !byId.has(v.scopeId) && v.type !== 'dynamic') {
      push('error', msg.viewUnknownScope(v), null, 'views.view.scope');
    }
    if (v.type === 'filtered' && !workspace.views.some(b => b.key === v.baseViewKey)) {
      push('error', msg.filteredUnknownBase(v), null, 'views.view.filtered');
    }
  }

  // --- rules added for upstream parity ---
  const containerViewSystems = new Set(containerViews.map(v => v.scopeId).filter(Boolean));
  if (containerViewSystems.size > 1) {
    push('info', msg.containerViewsMultiple(containerViewSystems.size), null, 'views.container.multiple');
  }
  for (const e of workspace.model.elements) {
    if (e.type !== 'Software System') continue;
    const hasContainers = workspace.model.elements.some(k => k.parentId === e.id && k.type === 'Container');
    if (!hasContainers) continue;
    const doc = e.documentation || {};
    if (!(doc.sections || []).length) push('info', msg.systemNoDocumentation(e), e.id, 'model.softwaresystem.documentation');
    if (!(doc.decisions || []).length) push('info', msg.systemNoDecisions(e), e.id, 'model.softwaresystem.decisions');
  }
  for (const v of workspace.views) {
    if (/^(systemlandscape|systemcontext|container|component|deployment|dynamic)-/.test(v.key) && !v.autoLayout) {
      push('info', msg.manualLayout(v), null, 'views.view.layout');
    }
  }
  const viewKeys = new Set(workspace.views.map(v => v.key));
  const embeddedIn = (doc) => {
    const keys = new Set();
    for (const section of (doc && doc.sections) || []) {
      for (const m of String(section.content || '').matchAll(/embed:([A-Za-z0-9_-]+)/g)) keys.add(m[1]);
    }
    return keys;
  };
  const checkEmbedded = (owner, doc, elementId) => {
    const keys = embeddedIn(doc);
    const missing = [...keys].filter(k => !viewKeys.has(k));
    if (missing.length) push('warning', msg.embeddedViewMissing(owner, missing.join(', ')), elementId, 'documentation.embeddedView.missing');
    const generated = [...keys].filter(k => viewKeys.has(k) &&
      /^(systemlandscape|systemcontext|container|component|deployment|dynamic)-/.test(k));
    if (generated.length) push('info', msg.embeddedViewGeneratedKey(owner, generated.join(', ')), elementId, 'documentation.embeddedView.key');
  };
  checkEmbedded('workspace', workspace.documentation, null);
  for (const e of workspace.model.elements) {
    if (e.documentation) checkEmbedded(e.name, e.documentation, e.id);
  }
  // summary properties like upstream DefaultInspector
  workspace.properties = workspace.properties || {};
  for (const sev of ['error', 'warning', 'info']) {
    workspace.properties[`structurizr.inspection.${sev}`] =
      String(violations.filter(v => v.severity === sev).length);
  }
  return violations;
}

function elementToJson(workspace, element) {
  const rels = workspace.model.relationships
    .filter(r => r.sourceId === element.id)
    .map(r => ({
      id: r.id, sourceId: numericId(workspace, r.sourceId),
      destinationId: numericId(workspace, r.destinationId),
      description: r.description, technology: r.technology,
      tags: r.tags.join(','),
    }));
  const json = {
    id: String(element.numericId),
    name: element.name,
    description: element.description,
    tags: element.tags.join(','),
    relationships: rels,
  };
  if (element.technology) json.technology = element.technology;
  if (element.url) json.url = element.url;
  if (Object.keys(element.properties).length) json.properties = element.properties;
  if (element.group) json.group = element.group;
  if (element.perspectives && element.perspectives.length) json.perspectives = element.perspectives;
  if (element.documentation) json.documentation = element.documentation;
  if (element.instances !== undefined) json.instances = element.instances;
  if (element.deploymentGroup) json.deploymentGroup = element.deploymentGroup;
  if (element.healthChecks) json.healthChecks = element.healthChecks;
  return json;
}
function numericId(workspace, id) {
  const el = workspace.model.elements.find(e => e.id === id);
  return el ? String(el.numericId) : id;
}

/** Export in (a subset of) the Structurizr JSON workspace format. */
function toStructurizrJson(workspace) {
  const elements = workspace.model.elements;
  const byType = (type, parentId) => elements.filter(e =>
    e.type === type && (parentId === undefined ? !e.parentId : e.parentId === parentId) && !e.environment);

  const containerJson = (c) => ({
    ...elementToJson(workspace, c),
    components: byType('Component', c.id).map(comp => elementToJson(workspace, comp)),
  });
  const deploymentNodeJson = (node) => {
    const kids = elements.filter(e => e.parentId === node.id);
    return {
      ...elementToJson(workspace, node),
      environment: node.environment,
      children: kids.filter(k => k.type === 'Deployment Node').map(deploymentNodeJson),
      infrastructureNodes: kids.filter(k => k.type === 'Infrastructure Node').map(k => elementToJson(workspace, k)),
      containerInstances: kids.filter(k => k.type === 'Container Instance')
        .map(k => ({ ...elementToJson(workspace, k), containerId: numericId(workspace, k.instanceOf) })),
      softwareSystemInstances: kids.filter(k => k.type === 'Software System Instance')
        .map(k => ({ ...elementToJson(workspace, k), softwareSystemId: numericId(workspace, k.instanceOf) })),
    };
  };

  const viewJson = (view, index) => {
    const resolved = resolveView(workspace, view);
    const json = {
      key: view.key, order: view.order !== undefined ? view.order : index + 1,
      title: view.title, description: view.description,
      elements: resolved.elements.map(e => ({ id: String(e.numericId) })),
      relationships: resolved.relationships.map(r => ({ id: r.id, order: r.order })),
      automaticLayout: view.autoLayout
        ? { implementation: 'Graphviz', rankDirection: view.autoLayout.direction.toUpperCase(),
            rankSeparation: view.autoLayout.rankSeparation, nodeSeparation: view.autoLayout.nodeSeparation }
        : undefined,
    };
    if (view.scopeId) {
      const scopeField = view.type === 'component' ? 'containerId'
        : (view.type === 'dynamic' || view.type === 'image' || view.type === 'custom') ? 'elementId'
        : 'softwareSystemId';
      json[scopeField] = numericId(workspace, view.scopeId);
    }
    if (view.environment) json.environment = view.environment;
    if (view.animation && view.animation.length) {
      json.animations = view.animation.map(step => ({
        elements: step.map(id => numericId(workspace, id)),
      }));
    }
    if (view.type === 'filtered') {
      json.baseViewKey = view.baseViewKey;
      json.mode = view.mode;
      json.tags = view.tags;
    }
    if (view.type === 'image' && view.imageSource) json.content = view.imageSource;
    if (view.properties && Object.keys(view.properties).length) json.properties = view.properties;
    return json;
  };
  const viewsOf = (type) => workspace.views.filter(v => v.type === type).map(viewJson);

  return {
    id: 0,
    name: workspace.name,
    description: workspace.description,
    model: {
      people: byType('Person').map(e => elementToJson(workspace, e)),
      softwareSystems: byType('Software System').map(s => ({
        ...elementToJson(workspace, s),
        containers: byType('Container', s.id).map(containerJson),
      })),
      customElements: byType('Custom Element').map(e => elementToJson(workspace, e)),
      deploymentNodes: elements
        .filter(e => e.type === 'Deployment Node' && !e.parentId)
        .map(deploymentNodeJson),
    },
    properties: workspace.properties || {},
    documentation: workspace.documentation || undefined,
    views: {
      systemLandscapeViews: viewsOf('systemlandscape'),
      systemContextViews: viewsOf('systemcontext'),
      containerViews: viewsOf('container'),
      componentViews: viewsOf('component'),
      deploymentViews: viewsOf('deployment'),
      dynamicViews: viewsOf('dynamic'),
      filteredViews: viewsOf('filtered'),
      customViews: viewsOf('custom'),
      imageViews: viewsOf('image'),
      configuration: {
        styles: {
          elements: workspace.styles.elements,
          relationships: workspace.styles.relationships,
        },
        themes: workspace.themes,
        branding: workspace.branding,
      },
    },
  };
}

module.exports = { resolveView, inspectWorkspace, toStructurizrJson, indexElements, childrenOf };
