'use strict';
/**
 * Import of the Structurizr JSON workspace format (phase 1: Core + JSON).
 * Converts the canonical JSON (people/softwareSystems/containers/components/
 * deploymentNodes, views by type, configuration) into the internal model
 * used by the parser, renderer and exporters, so .json workspaces open
 * exactly like .dsl ones and JSON export round-trips.
 */

function splitTags(tags) {
  return String(tags || '').split(',').map(t => t.trim()).filter(Boolean);
}

function fromStructurizrJson(json) {
  const workspace = {
    name: json.name || 'Untitled workspace',
    description: json.description || '',
    properties: json.properties || {},
    documentation: json.documentation || null,
    model: {
      elements: [],
      relationships: [],
      deploymentEnvironments: [],
      impliedRelationships: 'false',
      enterprise: '',
    },
    views: [],
    styles: { elements: [], relationships: [] },
    themes: [],
    branding: {},
    warnings: [],
  };
  const byNumericId = new Map();
  let nextRelationshipId = 1;

  const addElement = (raw, type, parentId, environment, extra = {}) => {
    const element = {
      id: String(raw.id),
      numericId: Number(raw.id) || workspace.model.elements.length + 1,
      type,
      name: raw.name || type,
      description: raw.description || '',
      technology: raw.technology || '',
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
    if (raw.deploymentGroup) element.deploymentGroup = raw.deploymentGroup;
    if (raw.healthChecks) element.healthChecks = raw.healthChecks;
    workspace.model.elements.push(element);
    byNumericId.set(String(raw.id), element);
    return element;
  };

  const model = json.model || {};
  for (const person of model.people || []) addElement(person, 'Person');
  for (const system of model.softwareSystems || []) {
    addElement(system, 'Software System');
    for (const container of system.containers || []) {
      addElement(container, 'Container', String(system.id));
      for (const component of container.components || []) {
        addElement(component, 'Component', String(container.id));
      }
    }
  }
  for (const custom of model.customElements || []) addElement(custom, 'Custom Element');

  const addDeploymentNode = (raw, parentId) => {
    const environment = raw.environment || 'Default';
    if (!workspace.model.deploymentEnvironments.includes(environment)) {
      workspace.model.deploymentEnvironments.push(environment);
    }
    addElement(raw, 'Deployment Node', parentId, environment);
    for (const child of raw.children || []) addDeploymentNode(child, String(raw.id));
    for (const infra of raw.infrastructureNodes || []) {
      addElement(infra, 'Infrastructure Node', String(raw.id), environment);
    }
    for (const instance of raw.containerInstances || []) {
      addElement(instance, 'Container Instance', String(raw.id), environment,
        { instanceOf: instance.containerId ? String(instance.containerId) : null });
    }
    for (const instance of raw.softwareSystemInstances || []) {
      addElement(instance, 'Software System Instance', String(raw.id), environment,
        { instanceOf: instance.softwareSystemId ? String(instance.softwareSystemId) : null });
    }
  };
  for (const node of model.deploymentNodes || []) addDeploymentNode(node, null);

  // relationships are stored on their source element in the JSON format
  const collectRelationships = (raw) => {
    for (const rel of raw.relationships || []) {
      workspace.model.relationships.push({
        id: String(rel.id || nextRelationshipId),
        sourceId: String(rel.sourceId || raw.id),
        destinationId: String(rel.destinationId),
        description: rel.description || '',
        technology: rel.technology || '',
        tags: [...new Set(['Relationship', ...splitTags(rel.tags)])],
        url: rel.url || '',
        properties: rel.properties || {},
        perspectives: rel.perspectives || [],
        line: 0,
      });
      nextRelationshipId = Math.max(nextRelationshipId, Number(rel.id) + 1 || nextRelationshipId + 1);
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
      const view = {
        key: raw.key,
        type,
        title: raw.title || '',
        description: raw.description || '',
        scopeId: raw.softwareSystemId || raw.containerId || raw.elementId || null,
        environment: raw.environment || null,
        include: (raw.elements || []).map(e => String(e.id)),
        exclude: [],
        dynamicRelationships: [],
        animation: (raw.animations || []).map(a => (a.elements || []).map(String)),
        autoLayout: raw.automaticLayout ? {
          direction: String(raw.automaticLayout.rankDirection || 'TB').toLowerCase(),
          rankSeparation: raw.automaticLayout.rankSeparation || 300,
          nodeSeparation: raw.automaticLayout.nodeSeparation || 300,
        } : null,
        baseViewKey: raw.baseViewKey || null,
        filterMode: raw.mode || null,
        filterTags: raw.tags || [],
        imageSource: raw.content || '',
        properties: raw.properties || {},
        order: raw.order,
        line: 0,
      };
      if (type === 'dynamic') {
        view.dynamicRelationships = (raw.relationships || []).map(rel => {
          const modelRel = workspace.model.relationships.find(r => r.id === String(rel.id));
          return {
            order: rel.order || '',
            sourceId: modelRel ? modelRel.sourceId : '',
            destinationId: modelRel ? modelRel.destinationId : '',
            description: rel.description || (modelRel ? modelRel.description : ''),
            technology: modelRel ? modelRel.technology : '',
            relationshipId: String(rel.id),
          };
        });
      }
      workspace.views.push(view);
    }
  }
  workspace.views.sort((a, b) => (a.order || 0) - (b.order || 0));

  const configuration = views.configuration || {};
  if (configuration.styles) {
    workspace.styles.elements = configuration.styles.elements || [];
    workspace.styles.relationships = configuration.styles.relationships || [];
  }
  workspace.themes = configuration.themes || [];
  workspace.branding = configuration.branding || {};
  workspace.terminology = configuration.terminology || {};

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
