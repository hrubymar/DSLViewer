'use strict';
/** Structurizr Workspace API client, matching upstream structurizr-client
 *  (WorkspaceApiClient.java / AbstractApiClient.java):
 *  - authentication is the API key alone in X-Authorization (no secret,
 *    no HMAC signature, no nonce),
 *  - a non-main branch goes in the path: /workspace/{id}/branch/{branch},
 *  - lock/unlock: PUT|DELETE /workspace/{id}/lock?user=…&agent=…,
 *  - push merges layout information from the remote workspace first and
 *    stamps the real workspace id (upstream mergeFromRemote, default on). */
const os = require('node:os');
const { normalizeStructurizrJsonExport } = require('./json');

const DEFAULT_AGENT = 'dslviewer';

function defaultUser() {
  let username = process.env.USER || process.env.USERNAME;
  if (!username) { try { username = os.userInfo().username; } catch { /* ignore */ } }
  username = username || 'dslviewer';
  if (username.includes('@')) return username;
  let hostname = '';
  try { hostname = os.hostname(); } catch { /* ignore */ }
  return hostname ? `${username}@${hostname}` : username;
}

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** Index model elements/relationships of a Structurizr JSON workspace so
 *  layout can be matched across workspaces whose numeric ids differ.
 *  Canonical names follow upstream CanonicalNameGenerator: they include
 *  the element type, the deployment environment for deployment elements
 *  and the instanceId for instances, so two instances of the same
 *  container (or same-named deployment nodes in different environments)
 *  do not collide. Matching then falls back to unique type+name, unique
 *  type+description and identical id+type (upstream
 *  DefaultLayoutMergeStrategy). */
function indexModel(workspace) {
  const elementsById = new Map(); // id -> {canonical, name, type, description}
  const relationshipsById = new Map(); // id -> relationship
  const warnings = [];
  const rawById = new Map();
  const parentById = new Map();
  const typeById = new Map();
  const formatName = name => String(name ?? '').replace(/[./]/g, '');
  const register = (element, type, parentId) => {
    if (!element || typeof element !== 'object' || element.id === undefined) return;
    const id = String(element.id);
    if (rawById.has(id)) {
      warnings.push(`Duplicitní ID prvku '${id}' při slučování layoutu; ` +
        'použit první výskyt');
      return;
    }
    rawById.set(id, element);
    typeById.set(id, type);
    parentById.set(id, parentId || null);
    for (const rel of element.relationships || []) {
      if (rel && rel.id !== undefined) {
        if (relationshipsById.has(String(rel.id))) {
          warnings.push(`Duplicitní ID vztahu '${rel.id}' při slučování ` +
            'layoutu; použit první výskyt');
        } else {
          relationshipsById.set(String(rel.id), rel);
        }
      }
    }
  };
  const model = (workspace && workspace.model) || {};
  for (const person of model.people || []) register(person, 'Person');
  for (const system of model.softwareSystems || []) {
    register(system, 'Software System');
    for (const container of system.containers || []) {
      register(container, 'Container', String(system.id));
      for (const component of container.components || []) {
        register(component, 'Component', String(container.id));
      }
    }
  }
  for (const custom of model.customElements || []) register(custom, 'Custom Element');
  const registerDeploymentNode = (node, parentId, parentEnvironment) => {
    if (!node || typeof node !== 'object') return;
    const environment = node.environment || parentEnvironment || 'Default';
    register({ ...node, environment }, 'Deployment Node', parentId);
    // keep the environment on the raw copy used for canonical names
    rawById.get(String(node.id)).environment = environment;
    for (const child of node.children || []) {
      registerDeploymentNode(child, String(node.id), environment);
    }
    for (const infra of node.infrastructureNodes || []) {
      register(infra, 'Infrastructure Node', String(node.id));
    }
    for (const instance of node.containerInstances || []) {
      register(instance, 'Container Instance', String(node.id));
    }
    for (const instance of node.softwareSystemInstances || []) {
      register(instance, 'Software System Instance', String(node.id));
    }
  };
  for (const node of model.deploymentNodes || []) registerDeploymentNode(node, null, null);

  const canonicalCache = new Map();
  const canonicalOf = (id, seen = new Set()) => {
    if (canonicalCache.has(id)) return canonicalCache.get(id);
    const element = rawById.get(id);
    if (!element || seen.has(id)) return String(id);
    seen.add(id);
    const type = typeById.get(id);
    const parentId = parentById.get(id);
    const parent = parentId ? rawById.get(parentId) : null;
    let canonical;
    switch (type) {
      case 'Person': canonical = `Person://${formatName(element.name)}`; break;
      case 'Custom Element': canonical = `Custom://${formatName(element.name)}`; break;
      case 'Software System':
        canonical = `SoftwareSystem://${formatName(element.name)}`; break;
      case 'Container':
        canonical = `Container://${parent ? formatName(parent.name) : ''}` +
          `.${formatName(element.name)}`;
        break;
      case 'Component': {
        const system = parent && parentById.get(parentId)
          ? rawById.get(parentById.get(parentId)) : null;
        canonical = `Component://${system ? formatName(system.name) : ''}` +
          `.${parent ? formatName(parent.name) : ''}.${formatName(element.name)}`;
        break;
      }
      case 'Deployment Node': {
        const parents = [];
        let cur = parentId;
        const guard = new Set();
        while (cur && rawById.get(cur) && !guard.has(cur)) {
          guard.add(cur);
          parents.unshift(formatName(rawById.get(cur).name));
          cur = parentById.get(cur);
        }
        canonical = `DeploymentNode://${formatName(element.environment || 'Default')}/` +
          [...parents, formatName(element.name)].join('/');
        break;
      }
      case 'Infrastructure Node':
        canonical = `InfrastructureNode://` +
          `${canonicalOf(parentId, seen).replace(/^DeploymentNode:\/\//, '')}` +
          `/${formatName(element.name)}`;
        break;
      case 'Container Instance': {
        const container = element.containerId !== undefined
          ? rawById.get(String(element.containerId)) : null;
        const containerCanonical = container
          ? canonicalOf(String(element.containerId), seen)
            .replace(/^Container:\/\//, '')
          : formatName(element.name);
        canonical = `ContainerInstance://` +
          `${canonicalOf(parentId, seen).replace(/^DeploymentNode:\/\//, '')}` +
          `/${containerCanonical}[${element.instanceId ?? 1}]`;
        break;
      }
      case 'Software System Instance': {
        const system = element.softwareSystemId !== undefined
          ? rawById.get(String(element.softwareSystemId)) : null;
        canonical = `SoftwareSystemInstance://` +
          `${canonicalOf(parentId, seen).replace(/^DeploymentNode:\/\//, '')}` +
          `/${formatName(system ? system.name : element.name)}` +
          `[${element.instanceId ?? 1}]`;
        break;
      }
      default: canonical = `${type}://${formatName(element.name)}`;
    }
    canonicalCache.set(id, canonical);
    return canonical;
  };
  for (const [id, element] of rawById) {
    elementsById.set(id, {
      canonical: canonicalOf(id),
      name: element.name,
      type: typeById.get(id),
      description: element.description || '',
    });
  }
  const relSignature = rel => {
    const src = elementsById.get(String(rel.sourceId));
    const dst = elementsById.get(String(rel.destinationId));
    if (!src || !dst) return null;
    return `${src.canonical} -> ${dst.canonical} (${rel.description || ''})`;
  };
  return { elementsById, relationshipsById, relSignature, warnings };
}

const MODEL_VIEW_SECTIONS = [
  'customViews', 'systemLandscapeViews', 'systemContextViews',
  'containerViews', 'componentViews', 'dynamicViews', 'deploymentViews',
];

/**
 * Copy layout information from `source` (e.g. the remote workspace) into
 * `target` (the workspace about to be pushed / exported), in place,
 * following upstream ViewSet.copyLayoutInformationFrom +
 * DefaultLayoutMergeStrategy:
 * - views are matched by key within the same view type/section only;
 * - views with automaticLayout (or mergeFromRemote === false) are
 *   skipped entirely;
 * - only element x/y, relationship vertices/position/routing/jump and
 *   paperSize/dimensions (when unset) are copied -- animations and
 *   automaticLayout are never resurrected from the remote when the
 *   target view does not have them (they may have been deleted).
 * views.configuration.lastSavedView is carried over as before.
 * Returns merge statistics.
 */
function mergeLayoutInformation(target, source) {
  const stats = { elements: 0, relationships: 0, views: 0, animations: 0,
    warnings: [] };
  if (!target || !source || typeof target !== 'object' || typeof source !== 'object' ||
      Array.isArray(target) || Array.isArray(source)) return stats;

  const sourceIndex = indexModel(source);
  const targetIndex = indexModel(target);
  stats.warnings.push(...sourceIndex.warnings, ...targetIndex.warnings);
  const uniqueMap = (keyOf) => {
    const map = new Map();
    for (const [id, info] of targetIndex.elementsById) {
      const key = keyOf(info);
      if (key === null || key === undefined) continue;
      map.set(key, map.has(key) ? null : id);
    }
    return map;
  };
  // a canonical name shared by two elements is ambiguous: it must not
  // silently match the first one
  const ambiguousCanonical = new Set();
  const countCanonical = (index) => {
    const counts = new Map();
    for (const info of index.elementsById.values()) {
      counts.set(info.canonical, (counts.get(info.canonical) || 0) + 1);
    }
    for (const [canonical, n] of counts) {
      if (n > 1) ambiguousCanonical.add(canonical);
    }
  };
  countCanonical(sourceIndex);
  countCanonical(targetIndex);
  for (const canonical of ambiguousCanonical) {
    stats.warnings.push(`Kanonické jméno '${canonical}' není při ` +
      'slučování layoutu jednoznačné; shoda podle něj se nepoužije');
  }
  const targetByCanonical = new Map();
  for (const [id, info] of targetIndex.elementsById) {
    if (ambiguousCanonical.has(info.canonical)) continue;
    if (!targetByCanonical.has(info.canonical)) targetByCanonical.set(info.canonical, id);
  }
  const targetByTypeName = uniqueMap(info => `${info.type}|${info.name}`);
  const targetByTypeDescription = uniqueMap(info =>
    info.description ? `${info.type}|${info.description}` : null);
  const elementIdMap = new Map();
  for (const [id, info] of sourceIndex.elementsById) {
    const sameId = targetIndex.elementsById.get(id);
    const mapped = targetByCanonical.get(info.canonical)
      || targetByTypeName.get(`${info.type}|${info.name}`)
      || targetByTypeDescription.get(`${info.type}|${info.description}`)
      || (sameId && sameId.type === info.type ? id : null);
    if (mapped) elementIdMap.set(id, mapped);
  }
  const targetRelBySignature = new Map();
  for (const [id, rel] of targetIndex.relationshipsById) {
    const sig = targetIndex.relSignature(rel);
    if (!sig) continue;
    // duplicate signature = ambiguous, do not match the first silently
    targetRelBySignature.set(sig, targetRelBySignature.has(sig) ? null : id);
  }
  const relationshipIdMap = new Map();
  for (const [id, rel] of sourceIndex.relationshipsById) {
    const sig = sourceIndex.relSignature(rel);
    const mapped = (sig && targetRelBySignature.get(sig))
      || (targetIndex.relationshipsById.has(id) ? id : null);
    if (mapped) relationshipIdMap.set(id, mapped);
  }
  const mapElementId = id => elementIdMap.get(String(id)) || null;
  const mapRelationshipId = id => relationshipIdMap.get(String(id)) || null;

  for (const section of MODEL_VIEW_SECTIONS) {
    const sourceViews = new Map();
    for (const view of (source.views && source.views[section]) || []) {
      if (view && view.key !== undefined) {
        if (sourceViews.has(view.key)) {
          stats.warnings.push(`Duplicitní klíč pohledu '${view.key}' ` +
            `(${section}) ve zdrojovém workspace; použit první výskyt`);
        } else {
          sourceViews.set(view.key, view);
        }
      }
    }
    for (const view of (target.views && target.views[section]) || []) {
      if (!view || view.automaticLayout || view.mergeFromRemote === false) continue;
      const sourceView = sourceViews.get(view.key);
      if (!sourceView) continue;
      stats.views++;
      for (const field of ['paperSize', 'dimensions']) {
        if (view[field] === undefined && sourceView[field] !== undefined) {
          view[field] = clone(sourceView[field]);
        }
      }
      const sourceElements = new Map();
      for (const el of sourceView.elements || []) {
        const mapped = mapElementId(el.id);
        if (mapped && !sourceElements.has(mapped)) sourceElements.set(mapped, el);
      }
      for (const el of view.elements || []) {
        const sourceEl = sourceElements.get(String(el.id));
        if (!sourceEl) continue;
        let copied = false;
        if (sourceEl.x !== undefined) { el.x = sourceEl.x; copied = true; }
        if (sourceEl.y !== undefined) { el.y = sourceEl.y; copied = true; }
        if (copied) stats.elements++;
      }
      const sourceRelationships = new Map();
      for (const rel of sourceView.relationships || []) {
        const mapped = mapRelationshipId(rel.id);
        if (mapped) {
          const key = `${mapped}:${rel.order ?? ''}`;
          if (!sourceRelationships.has(key)) sourceRelationships.set(key, rel);
        }
      }
      for (const rel of view.relationships || []) {
        const sourceRel = sourceRelationships.get(`${rel.id}:${rel.order ?? ''}`)
          || sourceRelationships.get(`${rel.id}:`);
        if (!sourceRel) continue;
        let copied = false;
        for (const field of ['vertices', 'position', 'routing', 'jump']) {
          if (sourceRel[field] !== undefined) { rel[field] = clone(sourceRel[field]); copied = true; }
        }
        if (copied) stats.relationships++;
      }
      // animations: only refresh steps the target view already has
      // (never resurrect deleted ones), remapping ids to the target
      if (Array.isArray(view.animations) && view.animations.length &&
          Array.isArray(sourceView.animations) && sourceView.animations.length) {
        const merged = [];
        for (const step of sourceView.animations) {
          if (!step || typeof step !== 'object') continue;
          const elements = (step.elements || [])
            .map(id => mapElementId(id)).filter(Boolean);
          const relationships = (step.relationships || [])
            .map(id => mapRelationshipId(id)).filter(Boolean);
          if (elements.length || relationships.length) {
            merged.push({ ...clone(step), elements, relationships });
          }
        }
        if (merged.length) {
          view.animations = merged;
          stats.animations += merged.length;
        }
      }
    }
  }

  const sourceConfig = source.views && source.views.configuration;
  if (sourceConfig && sourceConfig.lastSavedView !== undefined) {
    target.views = target.views || {};
    target.views.configuration = target.views.configuration || {};
    target.views.configuration.lastSavedView = sourceConfig.lastSavedView;
  }
  return stats;
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function parseWorkspaceId(value) {
  // strict: '1e3', '0x10', '1.0', ' 1' and unsafe integers must not
  // silently become a different workspace
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value > 0) return value;
  } else if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    const id = Number(value);
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  throw new Error('Chybí platné workspaceId (kladné celé číslo)');
}

function parseApiUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error(`Neplatná URL API: ${value}`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`URL API musí být http/https: ${value}`);
  }
  if (url.username || url.password) {
    throw new Error('URL API nesmí obsahovat přihlašovací údaje');
  }
  if (url.search || url.hash) {
    throw new Error('URL API nesmí obsahovat query ani fragment ' +
      `(${url.search}${url.hash}); zadejte jen základní URL`);
  }
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

function parseBranch(value) {
  if (value === undefined || value === null || value === '') return null;
  const branch = String(value);
  const segments = branch.split('/');
  if (branch.includes('\\') || /[\u0000-\u001F\u007F]/.test(branch) ||
      segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`Neplatná branch '${branch}': segmenty nesmí být ` +
      'prázdné, "." ani ".."');
  }
  return branch;
}

class WorkspaceApi {
  constructor({ url = 'https://api.structurizr.com', workspaceId, apiKey,
    apiSecret, // accepted for backward compatibility, ignored (upstream has no secret)
    branch = null, user = null, agent = DEFAULT_AGENT,
    mergeFromRemote = true, fetchImpl = fetch, timeoutMs = 30000 } = {}) {
    void apiSecret;
    if (!url) throw new Error('Chybí URL API');
    this.url = parseApiUrl(url);
    this.workspaceId = parseWorkspaceId(workspaceId);
    this.apiKey = apiKey || null;
    this.branch = parseBranch(branch);
    this.user = user || defaultUser();
    this.agent = agent || DEFAULT_AGENT;
    this.mergeFromRemote = mergeFromRemote !== false;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs : 30000;
  }

  workspacePath() {
    const base = `/workspace/${this.workspaceId}`;
    if (!this.branch || this.branch.toLowerCase() === 'main') return base;
    const branch = this.branch.split('/').map(encodeURIComponent).join('/');
    return `${base}/branch/${branch}`;
  }

  async request(method, path, body = null, contentType = 'application/json; charset=UTF-8') {
    const headers = { 'User-Agent': this.agent };
    if (this.apiKey) headers['X-Authorization'] = this.apiKey;
    if (body !== null && body !== undefined) headers['Content-Type'] = contentType;
    const origin = new URL(this.url).origin;
    let url = this.url + path;
    let currentMethod = method;
    let currentBody = body === null || body === undefined ? undefined : body;
    // Redirects are followed manually, same-origin only: the API key
    // in X-Authorization must never leak to another origin (fetch's
    // automatic redirect handling would forward custom headers).
    for (let hop = 0; hop <= 5; hop++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let res;
      try {
        res = await this.fetchImpl(url, {
          method: currentMethod, headers, body: currentBody,
          redirect: 'manual', signal: controller.signal,
        });
      } catch (e) {
        if (e && (e.name === 'AbortError' || controller.signal.aborted)) {
          throw new Error(`API ${method} ${path}: vypršel časový limit ` +
            `${this.timeoutMs} ms`);
        }
        throw e;
      } finally {
        clearTimeout(timer);
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('location') : null;
        if (!location) {
          throw new Error(`API ${method} ${path}: HTTP ${res.status} ` +
            'redirect bez Location hlavičky');
        }
        const target = new URL(location, url);
        if (target.origin !== origin) {
          throw new Error(`API ${method} ${path}: redirect na jiný origin ` +
            `(${target.origin}) odmítnut, API klíč se neposílá mimo ${origin}`);
        }
        if (hop === 5) {
          throw new Error(`API ${method} ${path}: příliš mnoho redirectů`);
        }
        url = target.toString();
        if (res.status === 303 ||
            ((res.status === 301 || res.status === 302) &&
             currentMethod !== 'GET' && currentMethod !== 'HEAD')) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        let message = text.slice(0, 200);
        try { message = JSON.parse(text).message || message; } catch { /* keep raw text */ }
        if (this.apiKey) message = String(message).split(this.apiKey).join('***');
        throw new Error(`API ${method} ${path}: HTTP ${res.status} ${message}`);
      }
      if (!text) return null;
      let parsed;
      try { parsed = JSON.parse(text); } catch { return text; }
      if (parsed && typeof parsed === 'object' && parsed.success === false) {
        throw new Error(`API ${method} ${path}: ${parsed.message || 'success=false'}`);
      }
      return parsed;
    }
    throw new Error(`API ${method} ${path}: příliš mnoho redirectů`);
  }

  async getWorkspace() {
    const result = await this.request('GET', this.workspacePath());
    // HTTP 200 with an HTML error/login page (or any non-object JSON)
    // is not a workspace
    if (!isPlainObject(result)) {
      throw new Error('API GET workspace: odpověď není Structurizr ' +
        'workspace JSON (server vrátil ' +
        `${typeof result === 'string' ? 'text/HTML' : typeof result}); ` +
        'zkontrolujte URL a API klíč');
    }
    for (const field of ['model', 'views']) {
      if (result[field] !== undefined && !isPlainObject(result[field])) {
        throw new Error(`API GET workspace: pole ${field} není objekt; ` +
          'odpověď není platný Structurizr workspace');
      }
    }
    return result;
  }

  async putWorkspace(json, { mergeFromRemote } = {}) {
    let workspace;
    if (typeof json === 'string') {
      try {
        workspace = JSON.parse(json);
      } catch (e) {
        throw new Error(`putWorkspace: neplatný JSON: ${e.message}`);
      }
    } else {
      workspace = clone(json);
    }
    if (!isPlainObject(workspace) || !isPlainObject(workspace.model) ||
        !isPlainObject(workspace.views)) {
      throw new Error('putWorkspace: workspace musí být objekt ' +
        's objekty model a views (Structurizr JSON)');
    }
    if (mergeFromRemote !== undefined ? mergeFromRemote : this.mergeFromRemote) {
      const remote = await this.getWorkspace();
      if (!isPlainObject(remote.model) || !isPlainObject(remote.views)) {
        // merging against a non-workspace response would silently skip
        // the merge and overwrite the remote workspace
        throw new Error('putWorkspace: vzdálený workspace nemá model/views; ' +
          'push zrušen, aby se vzdálená data nepřepsala');
      }
      mergeLayoutInformation(workspace, remote);
    }
    normalizeStructurizrJsonExport(null, workspace);
    workspace.id = this.workspaceId;
    delete workspace.thumbnail;
    workspace.lastModifiedDate = new Date().toISOString();
    workspace.lastModifiedAgent = this.agent;
    workspace.lastModifiedUser = this.user;
    return this.request('PUT', this.workspacePath(), JSON.stringify(workspace));
  }

  lock() { return this.manageLock('PUT'); }
  unlock() { return this.manageLock('DELETE'); }
  manageLock(method) {
    const query = `?user=${encodeURIComponent(this.user)}&agent=${encodeURIComponent(this.agent)}`;
    return this.request(method, `/workspace/${this.workspaceId}/lock${query}`);
  }
}

module.exports = { WorkspaceApi, mergeLayoutInformation };
