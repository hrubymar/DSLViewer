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
 *  layout can be matched across workspaces whose numeric ids differ
 *  (upstream DefaultLayoutMergeStrategy matches by canonical name, then
 *  name, then id). */
function indexModel(workspace) {
  const elementsById = new Map(); // id -> {canonical, name}
  const relationshipsById = new Map(); // id -> relationship
  const childKeys = ['containers', 'components', 'children', 'infrastructureNodes',
    'containerInstances', 'softwareSystemInstances'];
  const walk = (element, parentCanonical) => {
    if (!element || typeof element !== 'object' || element.id === undefined) return;
    const canonical = parentCanonical ? `${parentCanonical}/${element.name}` : String(element.name);
    elementsById.set(String(element.id), { canonical, name: element.name });
    for (const rel of element.relationships || []) {
      if (rel && rel.id !== undefined) relationshipsById.set(String(rel.id), rel);
    }
    for (const key of childKeys) for (const child of element[key] || []) walk(child, canonical);
  };
  const model = (workspace && workspace.model) || {};
  for (const key of ['people', 'softwareSystems', 'customElements', 'deploymentNodes']) {
    for (const element of model[key] || []) walk(element, '');
  }
  const relSignature = rel => {
    const src = elementsById.get(String(rel.sourceId));
    const dst = elementsById.get(String(rel.destinationId));
    if (!src || !dst) return null;
    return `${src.canonical} -> ${dst.canonical} (${rel.description || ''})`;
  };
  return { elementsById, relationshipsById, relSignature };
}

function viewSections(workspace) {
  const views = (workspace && workspace.views) || {};
  return Object.entries(views).filter(([, section]) => Array.isArray(section));
}

/**
 * Copy layout information from `source` (e.g. the remote workspace) into
 * `target` (the workspace about to be pushed / exported), in place.
 * Copies element x/y, relationship vertices/position/routing/jump,
 * paperSize/dimensions/automaticLayout when the target view has none,
 * animations (element/relationship ids remapped) when the target view
 * has none, and views.configuration.lastSavedView.
 * Returns merge statistics.
 */
function mergeLayoutInformation(target, source) {
  const stats = { elements: 0, relationships: 0, views: 0, animations: 0 };
  if (!target || !source || typeof target !== 'object' || typeof source !== 'object') return stats;

  const sourceIndex = indexModel(source);
  const targetIndex = indexModel(target);
  // source element id -> target element id (canonical name, then unique
  // name, then identical id)
  const targetByCanonical = new Map();
  const targetByName = new Map();
  for (const [id, info] of targetIndex.elementsById) {
    if (!targetByCanonical.has(info.canonical)) targetByCanonical.set(info.canonical, id);
    targetByName.set(info.name, targetByName.has(info.name) ? null : id);
  }
  const elementIdMap = new Map();
  for (const [id, info] of sourceIndex.elementsById) {
    const mapped = targetByCanonical.get(info.canonical)
      || targetByName.get(info.name)
      || (targetIndex.elementsById.has(id) ? id : null);
    if (mapped) elementIdMap.set(id, mapped);
  }
  // source relationship id -> target relationship id (signature, then id)
  const targetRelBySignature = new Map();
  for (const [id, rel] of targetIndex.relationshipsById) {
    const sig = targetIndex.relSignature(rel);
    if (sig && !targetRelBySignature.has(sig)) targetRelBySignature.set(sig, id);
  }
  const relationshipIdMap = new Map();
  for (const [id, rel] of sourceIndex.relationshipsById) {
    const sig = sourceIndex.relSignature(rel);
    const mapped = (sig && targetRelBySignature.get(sig))
      || (targetIndex.relationshipsById.has(id) ? id : null);
    if (mapped) relationshipIdMap.set(id, mapped);
  }
  const mapElementId = id => elementIdMap.get(String(id))
    || (targetIndex.elementsById.has(String(id)) ? String(id) : null);
  const mapRelationshipId = id => relationshipIdMap.get(String(id))
    || (targetIndex.relationshipsById.has(String(id)) ? String(id) : null);

  const sourceViews = new Map();
  for (const [, section] of viewSections(source)) {
    for (const view of section) if (view && view.key !== undefined) sourceViews.set(view.key, view);
  }

  for (const [, section] of viewSections(target)) {
    for (const view of section) {
      const sourceView = view && sourceViews.get(view.key);
      if (!sourceView) continue;
      stats.views++;
      for (const field of ['paperSize', 'dimensions', 'automaticLayout']) {
        if (view[field] === undefined && sourceView[field] !== undefined) {
          view[field] = clone(sourceView[field]);
        }
      }
      const sourceElements = new Map();
      for (const el of sourceView.elements || []) {
        const mapped = mapElementId(el.id);
        if (mapped) sourceElements.set(mapped, el);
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
        if (mapped) sourceRelationships.set(`${mapped}:${rel.order ?? ''}`, rel);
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
      if ((!view.animations || !view.animations.length)
          && Array.isArray(sourceView.animations) && sourceView.animations.length) {
        const animations = sourceView.animations.map(step => {
          const mapped = {};
          const elements = (step.elements || []).map(mapElementId).filter(Boolean);
          if (elements.length) mapped.elements = elements;
          const relationships = (step.relationships || []).map(mapRelationshipId).filter(Boolean);
          if (relationships.length) mapped.relationships = relationships;
          return mapped;
        }).filter(step => step.elements || step.relationships);
        if (animations.length) { view.animations = animations; stats.animations += animations.length; }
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

class WorkspaceApi {
  constructor({ url = 'https://api.structurizr.com', workspaceId, apiKey,
    apiSecret, // accepted for backward compatibility, ignored (upstream has no secret)
    branch = null, user = null, agent = DEFAULT_AGENT,
    mergeFromRemote = true, fetchImpl = fetch } = {}) {
    void apiSecret;
    const id = Number(workspaceId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error('Chybí platné workspaceId (kladné celé číslo)');
    }
    if (!url) throw new Error('Chybí URL API');
    this.url = String(url).replace(/\/+$/, '');
    this.workspaceId = id;
    this.apiKey = apiKey || null;
    this.branch = branch ? String(branch) : null;
    this.user = user || defaultUser();
    this.agent = agent || DEFAULT_AGENT;
    this.mergeFromRemote = mergeFromRemote !== false;
    this.fetchImpl = fetchImpl;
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
    const res = await this.fetchImpl(this.url + path, {
      method, headers, body: body === null || body === undefined ? undefined : body,
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 200);
      try { message = JSON.parse(text).message || message; } catch { /* keep raw text */ }
      throw new Error(`API ${method} ${path}: HTTP ${res.status} ${message}`);
    }
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  getWorkspace() { return this.request('GET', this.workspacePath()); }

  async putWorkspace(json, { mergeFromRemote } = {}) {
    const workspace = typeof json === 'string' ? JSON.parse(json) : clone(json);
    if (!workspace || typeof workspace !== 'object') {
      throw new Error('putWorkspace: workspace musí být objekt nebo JSON řetězec');
    }
    if (mergeFromRemote !== undefined ? mergeFromRemote : this.mergeFromRemote) {
      const remote = await this.getWorkspace();
      if (remote && typeof remote === 'object') mergeLayoutInformation(workspace, remote);
    }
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
