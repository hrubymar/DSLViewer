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

  const addDeploymentNode = (raw, parentId) => {
    const environment = raw.environment || 'Default';
    if (!workspace.model.deploymentEnvironments.includes(environment)) {
      workspace.model.deploymentEnvironments.push(environment);
    }
    const nodeEl = addElement(raw, 'Deployment Node', parentId, environment);
    for (const child of raw.children || []) addDeploymentNode(child, nodeEl.id);
    for (const infra of raw.infrastructureNodes || []) {
      addElement(infra, 'Infrastructure Node', nodeEl.id, environment);
    }
    for (const instance of raw.containerInstances || []) {
      addElement(instance, 'Container Instance', nodeEl.id, environment,
        { instanceOf: instance.containerId ? internalId(instance.containerId) : null });
    }
    for (const instance of raw.softwareSystemInstances || []) {
      addElement(instance, 'Software System Instance', nodeEl.id, environment,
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
  workspace.views.sort((a, b) => (a.order || 0) - (b.order || 0));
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

module.exports = { fromStructurizrJson, isStructurizrJson };
