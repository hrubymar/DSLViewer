'use strict';
/**
 * Import of the Structurizr JSON workspace format.
 * Converts the canonical JSON (people/softwareSystems/containers/components/
 * deploymentNodes, views by type, configuration) into the internal model
 * used by the parser, renderer and exporters, so .json workspaces open
 * exactly like .dsl ones and JSON export round-trips.
 */

function splitTags(tags) {
  if (Array.isArray(tags)) {
    return tags.flatMap(t => String(t).split(',')).map(t => t.trim()).filter(Boolean);
  }
  return String(tags || '').split(',').map(t => t.trim()).filter(Boolean);
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Structural type error at the JSON boundary: clear message with the
 *  JSON path instead of a TypeError deep in the importer or a silently
 *  empty workspace. */
function typeError(path, expected, value) {
  const got = Array.isArray(value) ? 'pole' : value === null ? 'null' : typeof value;
  throw new Error(`Neplatný Structurizr JSON: ${path} musí být ${expected}, je ${got}`);
}

/** Array field: missing/null -> [], wrong type -> clear error, items
 *  must be objects (when objectItems). */
function arrayField(obj, key, path, objectItems = true) {
  const value = obj ? obj[key] : undefined;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) typeError(`${path}.${key}`, 'pole', value);
  if (objectItems) {
    value.forEach((item, i) => {
      if (!isPlainObject(item)) typeError(`${path}.${key}[${i}]`, 'objekt', item);
    });
  }
  return value;
}

function objectField(obj, key, path) {
  const value = obj ? obj[key] : undefined;
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) typeError(`${path}.${key}`, 'objekt', value);
  return value;
}

/** Property values are strings in Structurizr JSON; coerce scalars and
 *  JSON-encode objects (with a warning) instead of "[object Object]". */
function normalizeProperties(props, path, warnings) {
  if (props === undefined || props === null) return {};
  if (!isPlainObject(props)) typeError(path, 'objekt', props);
  const out = {};
  for (const [key, value] of Object.entries(props)) {
    if (typeof value === 'string') out[key] = value;
    else if (value === null || value === undefined) out[key] = '';
    else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = String(value);
    } else {
      out[key] = JSON.stringify(value);
      warnings.push({ line: 0, message:
        `Vlastnost '${key}' (${path}) není řetězec; uložena jako JSON ${out[key]}` });
    }
  }
  return out;
}

/** String field: coerce scalars with a warning, reject objects. */
function stringField(value, path, warnings) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    warnings.push({ line: 0, message: `${path} není řetězec; převedeno na '${value}'` });
    return String(value);
  }
  typeError(path, 'řetězec', value);
  return '';
}

/** Documentation bag: guarantee sections/decisions/images are arrays of
 *  objects with string fields, so renderers cannot crash on it. */
function normalizeDocumentation(doc, path, warnings) {
  if (doc === undefined || doc === null) return null;
  if (!isPlainObject(doc)) typeError(path, 'objekt', doc);
  const out = { sections: [], decisions: [], images: [] };
  for (const key of ['sections', 'decisions', 'images']) {
    out[key] = arrayField(doc, key, path).map((item, i) => ({
      ...item,
      title: item.title !== undefined
        ? stringField(item.title, `${path}.${key}[${i}].title`, warnings) : item.title,
      content: item.content !== undefined
        ? stringField(item.content, `${path}.${key}[${i}].content`, warnings) : item.content,
      name: item.name !== undefined
        ? stringField(item.name, `${path}.${key}[${i}].name`, warnings) : item.name,
    }));
  }
  return out;
}

function slugId(name, fallback) {
  const slug = String(name || fallback || 'element').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return slug || 'element';
}

function fromStructurizrJson(json) {
  if (!isPlainObject(json)) typeError('workspace', 'objekt', json);
  if (!isPlainObject(json.model)) typeError('model', 'objekt', json.model);
  if (!isPlainObject(json.views)) typeError('views', 'objekt', json.views);
  const warnings = [];
  if (json.name !== undefined && json.name !== null &&
      (typeof json.name !== 'string' || !json.name.trim())) {
    warnings.push({ line: 0, message:
      'Workspace v JSON nemá platné jméno; použito "Untitled workspace"' });
  }
  const workspace = {
    id: json.id,
    name: (typeof json.name === 'string' && json.name.trim())
      ? json.name : 'Untitled workspace',
    description: stringField(json.description, 'description', warnings),
    properties: normalizeProperties(json.properties, 'properties', warnings),
    workspaceConfiguration: objectField(json, 'configuration', 'workspace'),
    documentation: normalizeDocumentation(json.documentation, 'documentation', warnings),
    // round-trip metadata (S13): preserved verbatim on JSON export
    thumbnail: json.thumbnail,
    lastModifiedDate: json.lastModifiedDate,
    lastModifiedUser: json.lastModifiedUser,
    lastModifiedAgent: json.lastModifiedAgent,
    // which sections the source JSON actually had, so export does not
    // invent empty [] sections that were missing (S13)
    _jsonModelSections: Object.keys(json.model),
    _jsonViewSections: Object.keys(json.views),
    model: {
      elements: [],
      relationships: [],
      deploymentEnvironments: [],
      impliedRelationships: 'false',
      enterprise: '',
      properties: normalizeProperties(json.model.properties, 'model.properties', warnings),
    },
    views: [],
    styles: { elements: [], relationships: [] },
    themes: [],
    branding: {},
    terminology: {},
    warnings,
  };
  const warn = (message) => warnings.push({ line: 0, message });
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

  const seenRawIds = new Map(); // raw json id -> description of first user
  const noteRawId = (rawId, what) => {
    if (rawId === undefined || rawId === null || String(rawId) === '') return;
    const key = String(rawId);
    if (seenRawIds.has(key)) {
      warn(`Duplicitní ID '${key}' v JSON (${what}; první výskyt: ` +
        `${seenRawIds.get(key)}); odkazy na toto ID míří na první výskyt, ` +
        'další prvek/vztah dostal nové ID');
    } else {
      seenRawIds.set(key, what);
    }
  };

  const addElement = (raw, type, parentId, environment, extra = {}) => {
    if (!isPlainObject(raw)) typeError(`model prvek (${type})`, 'objekt', raw);
    const name = stringField(raw.name, `jméno prvku (${type})`, warnings);
    if (!name.trim()) {
      warn(`Prvek typu ${type} (id ${raw.id ?? '?'}) nemá jméno; použit typ jako jméno`);
    }
    noteRawId(raw.id, `${type} '${name || type}'`);
    const numericId = allocNumeric(raw.id);
    usedIds.add(numericId);
    const rawProps = normalizeProperties(raw.properties,
      `vlastnosti prvku '${name || type}'`, warnings);
    const dslId = rawProps['structurizr.dsl.identifier'];
    let id = dslId && !/^\d+$/.test(dslId) ? dslId : slugId(name, type);
    if (usedIds.has(id.toLowerCase()) ||
        workspace.model.elements.some(e => e.id.toLowerCase() === id.toLowerCase())) {
      let n = 2;
      const base = id;
      while (workspace.model.elements.some(
        e => e.id.toLowerCase() === id.toLowerCase())) id = `${base}_${n++}`;
      warn(`Identifikátor prvku '${base}' je duplicitní; použito '${id}'`);
    }
    if (raw.tags !== undefined && typeof raw.tags !== 'string' &&
        !Array.isArray(raw.tags)) {
      typeError(`tags prvku '${name || type}'`, 'řetězec nebo pole', raw.tags);
    }
    const element = {
      id,
      // whether the source JSON carried an explicit DSL identifier;
      // export must not invent one for every element (S13)
      dslIdentifier: dslId || null,
      numericId: Number(numericId) || numericId,
      type,
      name: name || type,
      description: stringField(raw.description, `popis prvku '${name || type}'`, warnings),
      // metadata is not technology: a custom element with only metadata
      // must not gain a technology on round-trip (S13)
      technology: stringField(raw.technology, `technology prvku '${name || type}'`, warnings),
      metadata: stringField(raw.metadata, `metadata prvku '${name || type}'`, warnings),
      location: raw.location !== undefined
        ? stringField(raw.location, `location prvku '${name || type}'`, warnings)
        : undefined,
      tags: [...new Set(['Element', type, ...splitTags(raw.tags)])],
      parentId: parentId || null,
      group: raw.group ? stringField(raw.group, `group prvku '${name || type}'`, warnings) : null,
      environment: environment || null,
      instanceOf: extra.instanceOf || null,
      url: stringField(raw.url, `url prvku '${name || type}'`, warnings),
      properties: rawProps,
      perspectives: arrayField(raw, 'perspectives', `prvek '${name || type}'`),
      documentation: normalizeDocumentation(raw.documentation,
        `dokumentace prvku '${name || type}'`, warnings),
      line: 0,
    };
    if (raw.instances !== undefined) element.instances = raw.instances;
    let groups = null;
    if (raw.deploymentGroups !== undefined) {
      groups = Array.isArray(raw.deploymentGroups)
        ? raw.deploymentGroups.map(g => String(g))
        : splitTags(raw.deploymentGroups);
      if (!Array.isArray(raw.deploymentGroups)) {
        warn(`deploymentGroups prvku '${element.name}' není pole; převedeno z řetězce`);
      }
    } else if (raw.deploymentGroup) {
      groups = [String(raw.deploymentGroup)];
    }
    if (groups && groups.length) {
      element.deploymentGroups = [...groups];
      element.deploymentGroup = groups[0];
    }
    if (raw.instanceId !== undefined) element.instanceId = raw.instanceId;
    if (raw.healthChecks !== undefined) {
      element.healthChecks = arrayField(raw, 'healthChecks', `prvek '${element.name}'`)
        .map(hc => ({
          ...hc,
          name: stringField(hc.name, 'healthCheck.name', warnings),
          url: stringField(hc.url, 'healthCheck.url', warnings),
          interval: hc.interval === undefined ? undefined : Number(hc.interval),
          timeout: hc.timeout === undefined ? undefined : Number(hc.timeout),
        }));
      for (const hc of element.healthChecks) {
        for (const field of ['interval', 'timeout']) {
          if (hc[field] !== undefined && !Number.isFinite(hc[field])) {
            warn(`healthCheck '${hc.name}': ${field} není číslo; hodnota vynechána`);
            delete hc[field];
          }
        }
      }
    }
    workspace.model.elements.push(element);
    // first element with a given raw id wins reference resolution;
    // a duplicate must not silently remap relationships (S10)
    if (raw.id !== undefined && raw.id !== null &&
        !byNumericId.has(String(raw.id))) {
      byNumericId.set(String(raw.id), element);
    }
    if (!byNumericId.has(numericId)) byNumericId.set(numericId, element);
    return element;
  };
  const internalId = (jsonId) => {
    const el = byNumericId.get(String(jsonId));
    return el ? el.id : String(jsonId);
  };
  /** Resolve a reference, warning (S11) when it points nowhere. The raw
   *  id is kept so JSON round-trip preserves it; exporters skip/warn
   *  instead of emitting phantom DSL. */
  const refId = (jsonId, what) => {
    if (jsonId === undefined || jsonId === null || jsonId === '') return null;
    const el = byNumericId.get(String(jsonId));
    if (!el) {
      warn(`${what} odkazuje na neznámý prvek s ID '${jsonId}'`);
      return String(jsonId);
    }
    return el.id;
  };

  const model = json.model;
  for (const person of arrayField(model, 'people', 'model')) addElement(person, 'Person');
  for (const system of arrayField(model, 'softwareSystems', 'model')) {
    const sysEl = addElement(system, 'Software System');
    for (const container of arrayField(system, 'containers', `softwareSystem '${system.name}'`)) {
      const contEl = addElement(container, 'Container', sysEl.id);
      for (const component of arrayField(container, 'components', `container '${container.name}'`)) {
        addElement(component, 'Component', contEl.id);
      }
    }
  }
  for (const custom of arrayField(model, 'customElements', 'model')) {
    addElement(custom, 'Custom Element');
  }

  const addDeploymentNode = (raw, parentId, parentEnvironment) => {
    const environment = raw.environment || parentEnvironment || 'Default';
    if (!workspace.model.deploymentEnvironments.includes(environment)) {
      workspace.model.deploymentEnvironments.push(environment);
    }
    const nodeEl = addElement(raw, 'Deployment Node', parentId, environment);
    for (const child of arrayField(raw, 'children', `deploymentNode '${raw.name}'`)) {
      addDeploymentNode(child, nodeEl.id, environment);
    }
    for (const infra of arrayField(raw, 'infrastructureNodes', `deploymentNode '${raw.name}'`)) {
      addElement(infra, 'Infrastructure Node', nodeEl.id, infra.environment || environment);
    }
    for (const instance of arrayField(raw, 'containerInstances', `deploymentNode '${raw.name}'`)) {
      addElement(instance, 'Container Instance', nodeEl.id,
        instance.environment || environment,
        { instanceOf: refId(instance.containerId,
            `Container instance '${instance.name || instance.id}'`) });
    }
    for (const instance of arrayField(raw, 'softwareSystemInstances', `deploymentNode '${raw.name}'`)) {
      addElement(instance, 'Software System Instance', nodeEl.id,
        instance.environment || environment,
        { instanceOf: refId(instance.softwareSystemId,
            `Software system instance '${instance.name || instance.id}'`) });
    }
  };
  for (const node of arrayField(model, 'deploymentNodes', 'model')) addDeploymentNode(node, null);

  // relationships are stored on their source element in the JSON format;
  // ids share the global id space with elements
  const relIdMap = new Map();
  const collectRelationships = (raw) => {
    for (const rel of arrayField(raw, 'relationships', `prvek '${raw.name || raw.id}'`)) {
      noteRawId(rel.id, `vztah '${rel.description || ''}'`);
      const id = allocNumeric(rel.id);
      usedRelIds.add(id);
      // first relationship with a raw id wins reference resolution (S10)
      if (rel.id !== undefined && rel.id !== null &&
          !relIdMap.has(String(rel.id))) {
        relIdMap.set(String(rel.id), id);
      }
      const relProps = normalizeProperties(rel.properties,
        `vlastnosti vztahu '${rel.description || rel.id}'`, warnings);
      const identifier = relProps['structurizr.dsl.identifier'];
      if (rel.tags !== undefined && typeof rel.tags !== 'string' &&
          !Array.isArray(rel.tags)) {
        typeError(`tags vztahu '${rel.description || rel.id}'`,
          'řetězec nebo pole', rel.tags);
      }
      const sourceId = refId(rel.sourceId || raw.id,
        `Zdroj vztahu '${rel.description || rel.id}'`);
      const destinationId = refId(rel.destinationId,
        `Cíl vztahu '${rel.description || rel.id}'`);
      workspace.model.relationships.push({
        id,
        identifier: identifier || undefined,
        sourceId: sourceId ?? String(rel.sourceId || raw.id),
        destinationId: destinationId ?? String(rel.destinationId),
        description: stringField(rel.description, 'popis vztahu', warnings),
        technology: stringField(rel.technology, 'technology vztahu', warnings),
        interactionStyle: rel.interactionStyle,
        linkedRelationshipId: rel.linkedRelationshipId
          ? String(rel.linkedRelationshipId) : undefined,
        tags: [...new Set(['Relationship', ...splitTags(rel.tags)])],
        url: stringField(rel.url, 'url vztahu', warnings),
        properties: relProps,
        perspectives: arrayField(rel, 'perspectives', `vztah '${rel.description || rel.id}'`),
        line: 0,
      });
    }
    for (const key of ['containers', 'components', 'children', 'infrastructureNodes',
      'containerInstances', 'softwareSystemInstances']) {
      for (const child of arrayField(raw, key, `prvek '${raw.name || raw.id}'`)) {
        collectRelationships(child);
      }
    }
  };
  for (const raw of [...arrayField(model, 'people', 'model'),
    ...arrayField(model, 'softwareSystems', 'model'),
    ...arrayField(model, 'customElements', 'model'),
    ...arrayField(model, 'deploymentNodes', 'model')]) {
    collectRelationships(raw);
  }
  for (const rel of workspace.model.relationships) {
    if (rel.linkedRelationshipId) {
      if (relIdMap.has(rel.linkedRelationshipId)) {
        rel.linkedRelationshipId = relIdMap.get(rel.linkedRelationshipId);
      } else {
        warn(`Vztah '${rel.description || rel.id}' odkazuje přes ` +
          `linkedRelationshipId na neznámý vztah '${rel.linkedRelationshipId}'`);
      }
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
  const views = json.views;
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
  const seenViewKeys = new Set();
  for (const [jsonKey, type] of viewTypes) {
    for (const raw of arrayField(views, jsonKey, 'views')) {
      const key = stringField(raw.key, `klíč pohledu (${jsonKey})`, warnings);
      if (!key.trim()) {
        warn(`Pohled typu ${type} v JSON nemá klíč; pohled je zachován, ` +
          'ale exporty ho nemusí umět pojmenovat');
      } else if (seenViewKeys.has(key)) {
        warn(`Duplicitní klíč pohledu '${key}' v JSON`);
      }
      seenViewKeys.add(key);
      const rawElements = arrayField(raw, 'elements', `pohled '${key}'`);
      const rawRelationships = arrayField(raw, 'relationships', `pohled '${key}'`);
      const rawAnimations = arrayField(raw, 'animations', `pohled '${key}'`);
      if (raw.automaticLayout !== undefined && raw.automaticLayout !== null &&
          !isPlainObject(raw.automaticLayout)) {
        typeError(`pohled '${key}'.automaticLayout`, 'objekt', raw.automaticLayout);
      }
      if (raw.dimensions !== undefined && raw.dimensions !== null &&
          !isPlainObject(raw.dimensions)) {
        typeError(`pohled '${key}'.dimensions`, 'objekt', raw.dimensions);
      }
      // filtered view tags: upstream is an array, but a comma string
      // appears in the wild; normalize instead of crashing DSL export
      let filterTags = [];
      if (raw.tags !== undefined && raw.tags !== null) {
        if (Array.isArray(raw.tags)) filterTags = raw.tags.map(t => String(t));
        else if (typeof raw.tags === 'string') {
          filterTags = splitTags(raw.tags);
          warn(`Pohled '${key}': tags je řetězec, převedeno na pole [${filterTags.join(', ')}]`);
        } else {
          typeError(`pohled '${key}'.tags`, 'pole nebo řetězec', raw.tags);
        }
      }
      let filterMode = raw.mode ? String(raw.mode).toLowerCase() : null;
      if (type === 'filtered' && filterMode &&
          !['include', 'exclude'].includes(filterMode)) {
        warn(`Filtrovaný pohled '${key}' má neznámý mode '${raw.mode}'; použito 'exclude'`);
        filterMode = 'exclude';
      }
      const scopeJsonId = raw.softwareSystemId || raw.containerId || raw.elementId || null;
      const view = {
        key,
        type,
        title: stringField(raw.title, `titulek pohledu '${key}'`, warnings),
        description: stringField(raw.description, `popis pohledu '${key}'`, warnings),
        scopeId: scopeJsonId
          ? refId(scopeJsonId, `Scope pohledu '${key}'`) : null,
        // which scope fields the source had (S13: no invented extras)
        _jsonScopeFields: ['elementId', 'softwareSystemId', 'containerId']
          .filter(f => raw[f] !== undefined && raw[f] !== null),
        environment: raw.environment || raw.deploymentEnvironment || null,
        deploymentEnvironment: raw.deploymentEnvironment,
        externalBoundariesVisible: raw.externalBoundariesVisible,
        paperSize: raw.paperSize !== undefined
          ? stringField(raw.paperSize, `paperSize pohledu '${key}'`, warnings)
          : undefined,
        dimensions: raw.dimensions,
        include: rawElements.map(e => {
          if (e.id === undefined || e.id === null) {
            warn(`Pohled '${key}' obsahuje prvek bez ID`);
            return String(e.id);
          }
          return refId(e.id, `Pohled '${key}'`) ?? String(e.id);
        }),
        elementPositions: {},
        relationshipViews: {},
        exclude: [],
        dynamicRelationships: [],
        animation: rawAnimations.map(a => {
          const els = a.elements === undefined ? [] :
            (Array.isArray(a.elements) ? a.elements
              : typeError(`pohled '${key}'.animations[].elements`, 'pole', a.elements));
          const rels = a.relationships === undefined ? [] :
            (Array.isArray(a.relationships) ? a.relationships
              : typeError(`pohled '${key}'.animations[].relationships`, 'pole', a.relationships));
          return {
            order: a.order,
            elements: els.map(id => refId(id, `Animace pohledu '${key}'`) ?? String(id)),
            relationships: rels.map(id => {
              const mapped = relIdMap.get(String(id));
              if (!mapped) {
                warn(`Animace pohledu '${key}' odkazuje na neznámý vztah '${id}'`);
              }
              return mapped || String(id);
            }),
          };
        }),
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
        filterMode,
        filterTags,
        imageSource: stringField(raw.content, `obsah pohledu '${key}'`, warnings),
        content: stringField(raw.content, `obsah pohledu '${key}'`, warnings),
        contentLight: raw.contentLight !== undefined
          ? stringField(raw.contentLight, `contentLight pohledu '${key}'`, warnings)
          : undefined,
        contentDark: raw.contentDark !== undefined
          ? stringField(raw.contentDark, `contentDark pohledu '${key}'`, warnings)
          : undefined,
        contentType: raw.contentType,
        properties: normalizeProperties(raw.properties,
          `vlastnosti pohledu '${key}'`, warnings),
        order: raw.order,
        // exact JSON content of the view: re-export must reproduce it
        // verbatim instead of re-resolving (which adds relationships
        // between visible elements, drops elements not permitted in
        // the view type and dedupes parallel relationships)
        fromJson: true,
        relationshipViewOrder: rawRelationships.map(r => {
          const mapped = relIdMap.get(String(r.id));
          if (!mapped && type !== 'dynamic') {
            warn(`Pohled '${key}' odkazuje na neznámý vztah '${r.id}'`);
          }
          return mapped || String(r.id);
        }),
        line: 0,
      };
      for (const e of rawElements) {
        view.elementPositions[internalId(e.id)] = {
          x: Number.isFinite(Number(e.x)) ? Number(e.x) : 0,
          y: Number.isFinite(Number(e.y)) ? Number(e.y) : 0,
        };
      }
      for (const relView of rawRelationships) {
        const relId = relIdMap.get(String(relView.id)) || String(relView.id);
        view.relationshipViews[relId] = { ...relView, id: relId };
      }
      if (type === 'dynamic') {
        view.dynamicRelationships = rawRelationships.map(rel => {
          const relId = relIdMap.get(String(rel.id)) || String(rel.id);
          const modelRel = workspace.model.relationships.find(r => r.id === relId);
          if (!modelRel) {
            warn(`Dynamický pohled '${key}' odkazuje na neznámý vztah '${rel.id}'`);
          }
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
            properties: rel.properties !== undefined
              ? normalizeProperties(rel.properties,
                  `vlastnosti kroku dynamického pohledu '${key}'`, warnings)
              : undefined,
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
  // filtered views must reference an existing base view (S11)
  for (const view of workspace.views) {
    if (view.type === 'filtered' &&
        !workspace.views.some(v => v.key === view.baseViewKey)) {
      warn(`Filtrovaný pohled '${view.key}' odkazuje na neznámý ` +
        `základní pohled '${view.baseViewKey}'`);
    }
  }
  // warn (instead of silently dropping on render/export) about elements
  // whose type is not permitted in the view; they are kept for round-trip.
  // Unknown elements were already warned about during view import.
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
          warn(`Pohled '${view.key}' obsahuje prvek '${el.name}' (${el.type}), ` +
            `který v pohledu typu ${view.type} není povolen; ` +
            'prvek je zachován pro JSON round-trip, ale nemusí se vykreslit');
        }
      }
    }
  }

  const configuration = objectField(views, 'configuration', 'views');
  workspace._jsonViewConfigSections = Object.keys(configuration);
  if (configuration.styles !== undefined && configuration.styles !== null) {
    const styles = objectField(configuration, 'styles', 'views.configuration');
    workspace.styles.elements =
      arrayField(styles, 'elements', 'views.configuration.styles');
    workspace.styles.relationships =
      arrayField(styles, 'relationships', 'views.configuration.styles');
    for (const style of [...workspace.styles.elements,
      ...workspace.styles.relationships]) {
      if (style.tag !== undefined && typeof style.tag !== 'string') {
        style.tag = String(style.tag);
      }
    }
  }
  workspace.themes = arrayField(configuration, 'themes',
    'views.configuration', false).map(t => String(t));
  const stringMap = (value, path) => {
    const obj = value === undefined || value === null ? {} : value;
    if (!isPlainObject(obj)) typeError(path, 'objekt', obj);
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = typeof v === 'string' ? v
        : (v === null || v === undefined ? '' : String(
            isPlainObject(v) || Array.isArray(v) ? JSON.stringify(v) : v));
    }
    return out;
  };
  workspace.branding = stringMap(configuration.branding,
    'views.configuration.branding');
  workspace.terminology = stringMap(configuration.terminology,
    'views.configuration.terminology');
  workspace.defaultViewKey = configuration.defaultView || undefined;
  if (workspace.defaultViewKey &&
      !workspace.views.some(v => v.key === workspace.defaultViewKey)) {
    warn(`defaultView odkazuje na neznámý pohled '${workspace.defaultViewKey}'`);
  }
  workspace.lastSavedView = configuration.lastSavedView;
  workspace.viewProperties = normalizeProperties(configuration.properties,
    'views.configuration.properties', warnings);
  const { styles, themes, branding, terminology, defaultView, properties,
    lastSavedView, ...rest } = configuration;
  workspace.configuration = rest;
  // scope/visibility/users belong to the top-level workspace
  // configuration (upstream WorkspaceConfiguration), not to
  // views.configuration. Promote them if an older export put them
  // there, and mirror scope into workspace.configuration so inspection
  // (which reads it there) does not report a false finding.
  workspace.workspaceConfiguration = workspace.workspaceConfiguration || {};
  if (workspace.workspaceConfiguration.users !== undefined &&
      !Array.isArray(workspace.workspaceConfiguration.users)) {
    typeError('configuration.users', 'pole',
      workspace.workspaceConfiguration.users);
  }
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
    return !!(isPlainObject(json) && isPlainObject(json.model) &&
      isPlainObject(json.views));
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

  // round-trip metadata preserved from JSON import (S13); an explicit
  // value already in the export wins
  if (workspace) {
    for (const field of ['thumbnail', 'lastModifiedDate',
      'lastModifiedUser', 'lastModifiedAgent']) {
      if (json[field] === undefined && workspace[field] !== undefined) {
        json[field] = workspace[field];
      }
    }
    if (workspace.lastSavedView !== undefined &&
        json.views.configuration.lastSavedView === undefined) {
      json.views.configuration.lastSavedView = workspace.lastSavedView;
    }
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

  // --- round-trip noise reduction (S13), only for JSON-origin data ---
  if (workspace.model && Array.isArray(workspace.model.elements)) {
    // drop structurizr.dsl.identifier properties that the exporter
    // invented for elements whose source JSON had none
    const noIdentifier = new Set(workspace.model.elements
      .filter(e => e.dslIdentifier === null)
      .map(e => elementJsonId.get(e.id)).filter(Boolean));
    const stripIdentifier = (el) => {
      if (!el || typeof el !== 'object') return;
      if (el.properties && noIdentifier.has(String(el.id))) {
        delete el.properties['structurizr.dsl.identifier'];
        if (!Object.keys(el.properties).length) delete el.properties;
      }
      for (const key of ['containers', 'components', 'children',
        'infrastructureNodes', 'containerInstances',
        'softwareSystemInstances']) {
        for (const child of el[key] || []) stripIdentifier(child);
      }
    };
    for (const key of ['people', 'softwareSystems', 'customElements',
      'deploymentNodes']) {
      for (const el of model[key] || []) stripIdentifier(el);
    }
  }
  // scope fields: keep only the ones the source view had (a dynamic
  // view must not gain softwareSystemId next to elementId)
  {
    const queues = new Map();
    for (const section of Object.values(VIEW_SECTIONS)) {
      const queue = new Map();
      for (const view of json.views[section] || []) {
        if (!queue.has(view.key)) queue.set(view.key, []);
        queue.get(view.key).push(view);
      }
      queues.set(section, queue);
    }
    for (const view of workspace.views) {
      const section = VIEW_SECTIONS[view.type];
      const queue = section && queues.get(section).get(view.key);
      const jsonView = queue && queue.shift();
      if (!jsonView || !Array.isArray(view._jsonScopeFields)) continue;
      for (const field of ['elementId', 'softwareSystemId', 'containerId']) {
        if (!view._jsonScopeFields.includes(field)) delete jsonView[field];
      }
    }
  }
  // empty sections that were missing in the source stay missing
  if (Array.isArray(workspace._jsonModelSections)) {
    for (const key of ['people', 'softwareSystems', 'customElements',
      'deploymentNodes']) {
      if (!workspace._jsonModelSections.includes(key) &&
          Array.isArray(model[key]) && !model[key].length) {
        delete model[key];
      }
    }
  }
  if (Array.isArray(workspace._jsonViewSections)) {
    for (const section of Object.values(VIEW_SECTIONS)) {
      if (!workspace._jsonViewSections.includes(section) &&
          Array.isArray(json.views[section]) && !json.views[section].length) {
        delete json.views[section];
      }
    }
  }
  if (Array.isArray(workspace._jsonViewConfigSections)) {
    const cfg = json.views.configuration;
    const empty = (v) => (Array.isArray(v) && !v.length) ||
      (isPlainObject(v) && !Object.keys(v).length);
    for (const key of ['themes', 'branding', 'terminology']) {
      if (!workspace._jsonViewConfigSections.includes(key) && empty(cfg[key])) {
        delete cfg[key];
      }
    }
    if (!workspace._jsonViewConfigSections.includes('styles') &&
        isPlainObject(cfg.styles) &&
        !(cfg.styles.elements || []).length &&
        !(cfg.styles.relationships || []).length) {
      delete cfg.styles;
    }
    if (Array.isArray(workspace._jsonViewSections) &&
        !workspace._jsonViewSections.includes('configuration') &&
        !Object.keys(cfg).length) {
      delete json.views.configuration;
    }
  }
  return json;
}

module.exports = { fromStructurizrJson, isStructurizrJson, normalizeStructurizrJsonExport };
