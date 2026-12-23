'use strict';
/**
 * Import of the Structurizr JSON workspace format.
 * Converts the canonical JSON (people/softwareSystems/containers/components/
 * deploymentNodes, views by type, configuration) into the internal model
 * used by the parser, renderer and exporters, so .json workspaces open
 * exactly like .dsl ones and JSON export round-trips.
 */

function splitTags(tags) {
  return String(tags || '').split(',').map(t => t.trim()).filter(Boolean);
}

function slugId(name, fallback) {
  const slug = String(name || fallback || 'element').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return slug || 'element';
}

function fromStructurizrJson(json) {
  const workspace = {
    id: json.id,
    name: json.name || 'Untitled workspace',
    description: json.description || '',
    properties: json.properties || {},
    workspaceConfiguration: json.configuration || {},
    documentation: json.documentation || null,
    model: {
      elements: [],
      relationships: [],
      deploymentEnvironments: [],
      impliedRelationships: 'false',
      enterprise: '',
      properties: (json.model && json.model.properties) || {},
    },
    views: [],
    styles: { elements: [], relationships: [] },
    themes: [],
    branding: {},
    terminology: {},
    warnings: [],
  };
  const byNumericId = new Map(); // json id -> element
  const usedIds = new Set();
  const usedRelIds = new Set();
  let nextFreeId = 1;
  const allocNumeric = (preferred) => {
    let id = preferred !== undefined && preferred !== null && String(preferred) !== ''
      ? String(preferred) : null;
    if (!id || usedIds.has(id) || usedRelIds.has(id)) {
      while (usedIds.has(String(nextFreeId)) || usedRelIds.has(String(nextFreeId))) nextFreeId++;
      id = String(nextFreeId);
    }
    nextFreeId = Math.max(nextFreeId, (Number(id) || 0) + 1);
    return id;
  };

  const addElement = (raw, type, parentId, environment, extra = {}) => {
    const numericId = allocNumeric(raw.id);
    usedIds.add(numericId);
    const dslId = raw.properties && raw.properties['structurizr.dsl.identifier'];
    let id = dslId && !/^\d+$/.test(dslId) ? dslId : slugId(raw.name, type);
    if (usedIds.has(id.toLowerCase()) ||
        workspace.model.elements.some(e => e.id.toLowerCase() === id.toLowerCase())) {
      let n = 2;
      const base = id;
      while (workspace.model.elements.some(
        e => e.id.toLowerCase() === id.toLowerCase())) id = `${base}_${n++}`;
    }
    const element = {
      id,
      numericId: Number(numericId) || numericId,
      type,
      name: raw.name || type,
      description: raw.description || '',
      technology: raw.technology || raw.metadata || '',
      metadata: raw.metadata || '',
      location: raw.location,
      tags: [...new Set(['Element', type, ...splitTags(raw.tags)])],
      parentId: parentId || null,
      group: raw.group || null,
      environment: environment || null,
      instanceOf: extra.instanceOf || null,
      url: raw.url || '',
      properties: raw.properties || {},
      perspectives: raw.perspectives || [],
      documentation: raw.documentation || null,
      line: 0,
    };
    if (raw.instances !== undefined) element.instances = raw.instances;
    const groups = raw.deploymentGroups ||
      (raw.deploymentGroup ? [raw.deploymentGroup] : null);
    if (groups && groups.length) {
      element.deploymentGroups = [...groups];
      element.deploymentGroup = groups[0];
    }
    if (raw.instanceId !== undefined) element.instanceId = raw.instanceId;
    if (raw.healthChecks) element.healthChecks = raw.healthChecks;
    workspace.model.elements.push(element);
    byNumericId.set(String(raw.id), element);
    if (numericId !== String(raw.id)) byNumericId.set(numericId, element);
    return element;
  };
  const internalId = (jsonId) => {
    const el = byNumericId.get(String(jsonId));
    return el ? el.id : String(jsonId);
  };

  const model = json.model || {};
  for (const person of model.people || []) addElement(person, 'Person');
  for (const system of model.softwareSystems || []) {
    const sysEl = addElement(system, 'Software System');
    for (const container of system.containers || []) {
      const contEl = addElement(container, 'Container', sysEl.id);
      for (const component of container.components || []) {
        addElement(component, 'Component', contEl.id);
      }
    }
  }
  for (const custom of model.customElements || []) addElement(custom, 'Custom Element');

  const addDeploymentNode = (raw, parentId, parentEnvironment) => {
    const environment = raw.environment || parentEnvironment || 'Default';
    if (!workspace.model.deploymentEnvironments.includes(environment)) {
      workspace.model.deploymentEnvironments.push(environment);
    }
    const nodeEl = addElement(raw, 'Deployment Node', parentId, environment);
    for (const child of raw.children || []) addDeploymentNode(child, nodeEl.id, environment);
    for (const infra of raw.infrastructureNodes || []) {
      addElement(infra, 'Infrastructure Node', nodeEl.id, infra.environment || environment);
    }
    for (const instance of raw.containerInstances || []) {
      addElement(instance, 'Container Instance', nodeEl.id,
        instance.environment || environment,
        { instanceOf: instance.containerId ? internalId(instance.containerId) : null });
    }
    for (const instance of raw.softwareSystemInstances || []) {
      addElement(instance, 'Software System Instance', nodeEl.id,
        instance.environment || environment,
        { instanceOf: instance.softwareSystemId ? internalId(instance.softwareSystemId) : null });
    }
  };
  for (const node of model.deploymentNodes || []) addDeploymentNode(node, null);

  // relationships are stored on their source element in the JSON format;
  // ids share the global id space with elements
  const relIdMap = new Map();
  const collectRelationships = (raw) => {
    for (const rel of raw.relationships || []) {
      const id = allocNumeric(rel.id);
      usedRelIds.add(id);
      if (rel.id !== undefined) relIdMap.set(String(rel.id), id);
      const identifier = rel.properties &&
        rel.properties['structurizr.dsl.identifier'];
      workspace.model.relationships.push({
        id,
        identifier: identifier || undefined,
        sourceId: internalId(rel.sourceId || raw.id),
        destinationId: internalId(rel.destinationId),
        description: rel.description || '',
        technology: rel.technology || '',
        interactionStyle: rel.interactionStyle,
        linkedRelationshipId: rel.linkedRelationshipId
          ? String(rel.linkedRelationshipId) : undefined,
        tags: [...new Set(['Relationship', ...splitTags(rel.tags)])],
        url: rel.url || '',
        properties: rel.properties || {},
        perspectives: rel.perspectives || [],
        line: 0,
      });
    }
    for (const key of ['containers', 'components', 'children', 'infrastructureNodes',
      'containerInstances', 'softwareSystemInstances']) {
      for (const child of raw[key] || []) collectRelationships(child);
    }
  };
  for (const raw of [...(model.people || []), ...(model.softwareSystems || []),
    ...(model.customElements || []), ...(model.deploymentNodes || [])]) {
    collectRelationships(raw);
  }
  for (const rel of workspace.model.relationships) {
    if (rel.linkedRelationshipId && relIdMap.has(rel.linkedRelationshipId)) {
      rel.linkedRelationshipId = relIdMap.get(rel.linkedRelationshipId);
    }
  }
  // A relationship with a linkedRelationshipId is generated by upstream,
  // not written explicitly: between deployment instances it is a
  // replicated relationship, between ancestors of the linked endpoints
  // it is an implied one. Flag both so DSL export does not emit them as
  // explicit relationships next to the original (web_2 -> db_2).
  {
    const byId = new Map(workspace.model.elements.map(e => [e.id, e]));
    const relById = new Map(workspace.model.relationships.map(r => [r.id, r]));
    const isAncestor = (ancestorId, id) => {
      let cur = byId.get(id);
      const seen = new Set();
      while (cur && cur.parentId && !seen.has(cur.parentId)) {
        if (cur.parentId === ancestorId) return true;
        seen.add(cur.parentId);
        cur = byId.get(cur.parentId);
      }
      return false;
    };
    for (const rel of workspace.model.relationships) {
      if (!rel.linkedRelationshipId) continue;
      const linked = relById.get(rel.linkedRelationshipId);
      if (!linked) continue;
      const src = byId.get(rel.sourceId);
      const dst = byId.get(rel.destinationId);
      const replicated =
        (src && src.instanceOf === linked.sourceId) ||
        (dst && dst.instanceOf === linked.destinationId) ||
        ((src && src.type.endsWith('Instance')) ||
         (dst && dst.type.endsWith('Instance')));
      if (replicated &&
          (!src || !src.instanceOf || src.instanceOf === linked.sourceId ||
           rel.sourceId === linked.sourceId) &&
          (!dst || !dst.instanceOf || dst.instanceOf === linked.destinationId ||
           rel.destinationId === linked.destinationId)) {
        rel.replicated = true;
      } else if ((rel.sourceId === linked.sourceId ||
                  isAncestor(rel.sourceId, linked.sourceId)) &&
                 (rel.destinationId === linked.destinationId ||
                  isAncestor(rel.destinationId, linked.destinationId))) {
        rel.implied = true;
      }
    }
  }

  const RANK_DIRECTIONS = {
    topbottom: 'tb', bottombottom: 'bt', bottomtop: 'bt',
    leftright: 'lr', rightleft: 'rl', tb: 'tb', bt: 'bt', lr: 'lr', rl: 'rl',
  };
  const views = json.views || {};
  const viewTypes = [
    ['systemLandscapeViews', 'systemlandscape'],
    ['systemContextViews', 'systemcontext'],
    ['containerViews', 'container'],
    ['componentViews', 'component'],
    ['deploymentViews', 'deployment'],
    ['dynamicViews', 'dynamic'],
    ['filteredViews', 'filtered'],
    ['customViews', 'custom'],
    ['imageViews', 'image'],
  ];
  for (const [jsonKey, type] of viewTypes) {
    for (const raw of views[jsonKey] || []) {
      const scopeJsonId = raw.softwareSystemId || raw.containerId || raw.elementId || null;
      const view = {
        key: raw.key,
        type,
        title: raw.title || '',
        description: raw.description || '',
        scopeId: scopeJsonId ? internalId(scopeJsonId) : null,
        environment: raw.environment || raw.deploymentEnvironment || null,
        deploymentEnvironment: raw.deploymentEnvironment,
        externalBoundariesVisible: raw.externalBoundariesVisible,
        paperSize: raw.paperSize,
        dimensions: raw.dimensions,
        include: (raw.elements || []).map(e => internalId(e.id)),
        elementPositions: {},
        relationshipViews: {},
        exclude: [],
        dynamicRelationships: [],
        animation: (raw.animations || []).map(a => ({
          order: a.order,
          elements: (a.elements || []).map(id => internalId(id)),
          relationships: (a.relationships || []).map(id => relIdMap.get(String(id)) || String(id)),
        })),
        autoLayout: raw.automaticLayout ? {
          direction: RANK_DIRECTIONS[
            String(raw.automaticLayout.rankDirection || 'LeftRight').toLowerCase()] || 'lr',
          rankSeparation: raw.automaticLayout.rankSeparation !== undefined
            ? raw.automaticLayout.rankSeparation : 300,
          nodeSeparation: raw.automaticLayout.nodeSeparation !== undefined
            ? raw.automaticLayout.nodeSeparation : 300,
          edgeSeparation: raw.automaticLayout.edgeSeparation,
          vertices: raw.automaticLayout.vertices,
          implementation: raw.automaticLayout.implementation,
        } : null,
        baseViewKey: raw.baseViewKey || null,
        filterMode: raw.mode ? String(raw.mode).toLowerCase() : null,
        filterTags: raw.tags || [],
        imageSource: raw.content || '',
        content: raw.content || '',
        contentLight: raw.contentLight,
        contentDark: raw.contentDark,
        contentType: raw.contentType,
        properties: raw.properties || {},
        order: raw.order,
        // exact JSON content of the view: re-export must reproduce it
        // verbatim instead of re-resolving (which adds relationships
        // between visible elements, drops elements not permitted in
        // the view type and dedupes parallel relationships)
        fromJson: true,
        relationshipViewOrder: (raw.relationships || [])
          .map(r => relIdMap.get(String(r.id)) || String(r.id)),
        line: 0,
      };
      for (const e of raw.elements || []) {
        view.elementPositions[internalId(e.id)] = { x: e.x || 0, y: e.y || 0 };
      }
      for (const relView of raw.relationships || []) {
        const relId = relIdMap.get(String(relView.id)) || String(relView.id);
        view.relationshipViews[relId] = { ...relView, id: relId };
      }
      if (type === 'dynamic') {
        view.dynamicRelationships = (raw.relationships || []).map(rel => {
          const relId = relIdMap.get(String(rel.id)) || String(rel.id);
          const modelRel = workspace.model.relationships.find(r => r.id === relId);
          return {
            order: rel.order !== undefined ? String(rel.order) : '',
            sourceId: modelRel
              ? (rel.response ? modelRel.destinationId : modelRel.sourceId) : '',
            destinationId: modelRel
              ? (rel.response ? modelRel.sourceId : modelRel.destinationId) : '',
            description: rel.description || (modelRel ? modelRel.description : ''),
            technology: modelRel ? modelRel.technology : '',
            relationshipId: relId,
            response: !!rel.response,
            url: rel.url,
            vertices: rel.vertices,
            routing: rel.routing,
            jump: rel.jump,
            position: rel.position,
            properties: rel.properties,
            fromJson: true,
          };
        });
      }
      workspace.views.push(view);
    }
  }
  workspace.views.forEach((v, i) => { v._jsonSeq = i; });
  workspace.views.sort((a, b) =>
    ((a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER)) ||
    (a._jsonSeq - b._jsonSeq));
  workspace.views.forEach(v => delete v._jsonSeq);
  // warn (instead of silently dropping on render/export) about elements
  // whose type is not permitted in the view; they are kept for round-trip
  {
    const permittedTypes = {
      systemlandscape: ['Person', 'Software System', 'Custom Element'],
      systemcontext: ['Person', 'Software System', 'Custom Element'],
      container: ['Person', 'Software System', 'Custom Element', 'Container'],
      component: ['Person', 'Software System', 'Custom Element', 'Container', 'Component'],
      deployment: ['Deployment Node', 'Infrastructure Node', 'Container Instance',
        'Software System Instance', 'Custom Element'],
      custom: ['Custom Element'],
    };
    const byId = new Map(workspace.model.elements.map(e => [e.id, e]));
    for (const view of workspace.views) {
      const allowed = permittedTypes[view.type];
      if (!allowed) continue;
      for (const id of view.include || []) {
        const el = byId.get(id);
        if (el && !allowed.includes(el.type)) {
          workspace.warnings.push({ line: 0, message:
            `Pohled '${view.key}' obsahuje prvek '${el.name}' (${el.type}), ` +
            `který v pohledu typu ${view.type} není povolen; ` +
            'prvek je zachován pro JSON round-trip, ale nemusí se vykreslit' });
        } else if (!el) {
          workspace.warnings.push({ line: 0, message:
            `Pohled '${view.key}' odkazuje na neznámý prvek '${id}'` });
        }
      }
    }
  }
  // animation steps as plain element arrays are the DSL form; keep objects
  // only when they carry relationships/order information worth preserving

  const configuration = views.configuration || {};
  if (configuration.styles) {
    workspace.styles.elements = configuration.styles.elements || [];
    workspace.styles.relationships = configuration.styles.relationships || [];
  }
  workspace.themes = configuration.themes || [];
  workspace.branding = configuration.branding || {};
  workspace.terminology = configuration.terminology || {};
  workspace.defaultViewKey = configuration.defaultView || undefined;
  workspace.viewProperties = configuration.properties || {};
  const { styles, themes, branding, terminology, defaultView, properties, ...rest } =
    configuration;
  workspace.configuration = rest;
  // scope/visibility/users belong to the top-level workspace
  // configuration (upstream WorkspaceConfiguration), not to
  // views.configuration. Promote them if an older export put them
  // there, and mirror scope into workspace.configuration so inspection
  // (which reads it there) does not report a false finding.
  workspace.workspaceConfiguration = workspace.workspaceConfiguration || {};
  for (const field of ['scope', 'visibility', 'users']) {
    if (workspace.workspaceConfiguration[field] === undefined &&
        workspace.configuration[field] !== undefined) {
      workspace.workspaceConfiguration[field] = workspace.configuration[field];
    }
    delete workspace.configuration[field];
  }
  if (workspace.workspaceConfiguration.scope !== undefined) {
    workspace.configuration.scope = workspace.workspaceConfiguration.scope;
  }

  return workspace;
}

function isStructurizrJson(text) {
  try {
    const json = JSON.parse(text);
    return !!(json && typeof json === 'object' && json.model && json.views);
  } catch {
    return false;
  }
}


const VIEW_SECTIONS = {
  systemlandscape: 'systemLandscapeViews',
  systemcontext: 'systemContextViews',
  container: 'containerViews',
  component: 'componentViews',
  deployment: 'deploymentViews',
  dynamic: 'dynamicViews',
  filtered: 'filteredViews',
  custom: 'customViews',
  image: 'imageViews',
};

function normalizeScopeValue(value) {
  const v = String(value || '').toLowerCase().replace(/[\s_-]/g, '');
  if (v === 'landscape') return 'Landscape';
  if (v === 'softwaresystem') return 'SoftwareSystem';
  if (v === 'none' || v === '') return undefined;
  return value;
}

/**
 * Fix up a Structurizr JSON workspace produced by toStructurizrJson
 * (workspace.js) or received raw (API push), in place:
 * - `environment` on every deployment element (deployment nodes,
 *   infrastructure nodes, container/software-system instances);
 *   upstream otherwise treats them as the "Default" environment and
 *   deployment views miss them.
 * - configuration.scope/visibility/users in the top-level
 *   `configuration` (upstream WorkspaceConfiguration), never in
 *   views.configuration where upstream silently drops them.
 * - global view order following workspace.views (not regrouped by
 *   view type with per-type numbering).
 * - views imported from JSON keep their exact elements/relationships
 *   (no added relationships, no dropped disallowed elements, parallel
 *   relationships preserved).
 */
function normalizeStructurizrJsonExport(workspace, json) {
  if (!json || typeof json !== 'object') return json;
  const model = json.model || {};

  const fixDeploymentNode = (node, parentEnvironment) => {
    if (!node || typeof node !== 'object') return;
    node.environment = node.environment || parentEnvironment || 'Default';
    for (const child of node.children || []) fixDeploymentNode(child, node.environment);
    for (const key of ['infrastructureNodes', 'containerInstances',
      'softwareSystemInstances']) {
      for (const el of node[key] || []) {
        if (el && typeof el === 'object' && !el.environment) {
          el.environment = node.environment;
        }
      }
    }
  };
  for (const node of model.deploymentNodes || []) fixDeploymentNode(node, null);

  json.views = json.views || {};
  json.views.configuration = json.views.configuration || {};
  json.configuration = json.configuration || {};
  const wsConfig = (workspace && workspace.configuration) || {};
  const wsWorkspaceConfig = (workspace && workspace.workspaceConfiguration) || {};
  for (const field of ['scope', 'visibility', 'users']) {
    const value = json.configuration[field] !== undefined
      ? json.configuration[field]
      : wsWorkspaceConfig[field] !== undefined
        ? wsWorkspaceConfig[field]
        : wsConfig[field] !== undefined
          ? wsConfig[field]
          : json.views.configuration[field];
    if (value !== undefined) json.configuration[field] = value;
    delete json.views.configuration[field];
  }
  if (json.configuration.scope !== undefined) {
    const scope = normalizeScopeValue(json.configuration.scope);
    if (scope === undefined) delete json.configuration.scope;
    else json.configuration.scope = scope;
  }
  if (typeof json.configuration.visibility === 'string') {
    const v = json.configuration.visibility.toLowerCase();
    if (v === 'private') json.configuration.visibility = 'Private';
    else if (v === 'public') json.configuration.visibility = 'Public';
  }

  if (!workspace || !Array.isArray(workspace.views)) return json;

  // internal element/relationship id -> exported JSON id
  const jsonElementIds = new Set();
  const byIdentifier = new Map();
  const walkElements = (el) => {
    if (!el || typeof el !== 'object') return;
    if (el.id !== undefined) {
      jsonElementIds.add(String(el.id));
      const identifier = el.properties &&
        el.properties['structurizr.dsl.identifier'];
      if (identifier && !byIdentifier.has(identifier)) {
        byIdentifier.set(identifier, String(el.id));
      }
    }
    for (const key of ['containers', 'components', 'children',
      'infrastructureNodes', 'containerInstances', 'softwareSystemInstances']) {
      for (const child of el[key] || []) walkElements(child);
    }
  };
  for (const key of ['people', 'softwareSystems', 'customElements', 'deploymentNodes']) {
    for (const el of model[key] || []) walkElements(el);
  }
  const elementJsonId = new Map();
  for (const e of workspace.model.elements) {
    const mapped = byIdentifier.get(e.id) ||
      (e.numericId !== undefined && jsonElementIds.has(String(e.numericId))
        ? String(e.numericId) : null);
    if (mapped) elementJsonId.set(e.id, mapped);
  }
  const jsonRelIds = new Set();
  const relByIdentifier = new Map();
  const walkRels = (el) => {
    if (!el || typeof el !== 'object') return;
    for (const rel of el.relationships || []) {
      if (rel.id !== undefined) jsonRelIds.add(String(rel.id));
      const identifier = rel.properties &&
        rel.properties['structurizr.dsl.identifier'];
      if (identifier && !relByIdentifier.has(identifier)) {
        relByIdentifier.set(identifier, String(rel.id));
      }
    }
    for (const key of ['containers', 'components', 'children',
      'infrastructureNodes', 'containerInstances', 'softwareSystemInstances']) {
      for (const child of el[key] || []) walkRels(child);
    }
  };
  for (const key of ['people', 'softwareSystems', 'customElements', 'deploymentNodes']) {
    for (const el of model[key] || []) walkRels(el);
  }
  const relJsonId = new Map();
  for (const r of workspace.model.relationships) {
    const mapped = jsonRelIds.has(String(r.id)) ? String(r.id)
      : (r.identifier && relByIdentifier.get(r.identifier)) || null;
    if (mapped) relJsonId.set(r.id, mapped);
  }

  // match exported views to workspace views by section + key occurrence
  const sectionQueues = new Map();
  for (const section of Object.values(VIEW_SECTIONS)) {
    const queue = new Map();
    for (const view of json.views[section] || []) {
      if (!queue.has(view.key)) queue.set(view.key, []);
      queue.get(view.key).push(view);
    }
    sectionQueues.set(section, queue);
  }
  const orders = workspace.views.map(v => v.order);
  const keepOrders = orders.every(o => Number.isFinite(o)) &&
    new Set(orders).size === orders.length;
  workspace.views.forEach((view, index) => {
    const section = VIEW_SECTIONS[view.type];
    const queue = section && sectionQueues.get(section).get(view.key);
    const jsonView = queue && queue.shift();
    if (!jsonView) return;
    jsonView.order = keepOrders ? view.order : index + 1;

    if (!view.fromJson || view.type === 'filtered' || view.type === 'image') return;
    // exact elements from the source JSON (positions included)
    const elements = [];
    for (const id of view.include || []) {
      const mapped = elementJsonId.get(id);
      if (!mapped) continue; // element was deleted from the model
      const pos = (view.elementPositions || {})[id] || {};
      elements.push({ id: mapped, x: pos.x ?? 0, y: pos.y ?? 0 });
    }
    jsonView.elements = elements;
    if (view.type === 'dynamic') {
      jsonView.relationships = (view.dynamicRelationships || [])
        .filter(r => relJsonId.has(r.relationshipId))
        .map(r => {
          const relView = { id: relJsonId.get(r.relationshipId) };
          if (r.order !== undefined && r.order !== null && r.order !== '') {
            relView.order = String(r.order);
          }
          const modelRel = workspace.model.relationships
            .find(x => x.id === r.relationshipId);
          if (r.description && (!modelRel || r.description !== modelRel.description)) {
            relView.description = r.description;
          } else if (r.description) {
            relView.description = r.description;
          }
          if (r.response) relView.response = true;
          if (r.url) relView.url = r.url;
          if (r.vertices) relView.vertices = r.vertices;
          if (r.routing) relView.routing = r.routing;
          if (r.jump !== undefined && r.jump !== null) relView.jump = r.jump;
          if (r.position !== undefined && r.position !== null) {
            relView.position = r.position;
          }
          if (r.properties && Object.keys(r.properties).length) {
            relView.properties = r.properties;
          }
          return relView;
        });
    } else if (Array.isArray(view.relationshipViewOrder)) {
      jsonView.relationships = view.relationshipViewOrder
        .filter(id => relJsonId.has(id))
        .map(id => {
          const stored = (view.relationshipViews || {})[id] || {};
          const relView = { id: relJsonId.get(id) };
          for (const field of ['description', 'url', 'vertices', 'routing',
            'jump', 'position', 'properties']) {
            if (stored[field] !== undefined && stored[field] !== null &&
                stored[field] !== '') relView[field] = stored[field];
          }
          return relView;
        });
    }
  });
  return json;
}

module.exports = { fromStructurizrJson, isStructurizrJson, normalizeStructurizrJsonExport };
