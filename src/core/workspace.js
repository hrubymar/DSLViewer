'use strict';
const { messagesFor } = require('./messages');
/** View resolution, expression evaluation, inspection and Structurizr JSON export. */

const indexCache = new WeakMap();
const childrenCache = new WeakMap();

function snapshotElements(workspace) {
  return workspace.model.elements.map(e => [e, e.id, e.parentId || null]);
}
function snapshotValid(snapshot, workspace) {
  const elements = workspace.model.elements;
  if (!snapshot || snapshot.length !== elements.length) return false;
  for (let i = 0; i < elements.length; i++) {
    const snap = snapshot[i];
    if (snap[0] !== elements[i] || snap[1] !== elements[i].id ||
        snap[2] !== (elements[i].parentId || null)) return false;
  }
  return true;
}
/** Cached element index; validated against id/parentId of every element so
 *  in-place replacement/mutation with an unchanged element count (which a
 *  count-only check missed) invalidates it. Hot paths fetch this once and
 *  reuse the maps instead of calling indexElements() per element. */
function getIndex(workspace) {
  let index = indexCache.get(workspace);
  if (!index || !snapshotValid(index.snapshot, workspace)) {
    const byId = new Map();
    const byLower = new Map();
    const bySuffix = new Map();
    for (const e of workspace.model.elements) {
      byId.set(e.id, e);
      const lower = String(e.id).toLowerCase();
      if (!byLower.has(lower)) byLower.set(lower, e);
      const dot = lower.lastIndexOf('.');
      if (dot !== -1) {
        const suffix = lower.slice(dot + 1);
        if (!bySuffix.has(suffix)) bySuffix.set(suffix, []);
        bySuffix.get(suffix).push(e);
      }
    }
    index = { byId, byLower, bySuffix, snapshot: snapshotElements(workspace) };
    indexCache.set(workspace, index);
  }
  return index;
}
function indexElements(workspace) {
  return getIndex(workspace).byId;
}
function getChildren(workspace) {
  let cached = childrenCache.get(workspace);
  if (!cached || !snapshotValid(cached.snapshot, workspace)) {
    const byParent = new Map();
    for (const e of workspace.model.elements) {
      if (!byParent.has(e.parentId)) byParent.set(e.parentId, []);
      byParent.get(e.parentId).push(e);
    }
    cached = { byParent, snapshot: snapshotElements(workspace) };
    childrenCache.set(workspace, cached);
  }
  return cached.byParent;
}
function childrenOf(workspace, id) {
  return getChildren(workspace).get(id) || [];
}
function ancestorsOf(byId, element) {
  const out = [];
  let cur = element;
  const seen = new Set();
  while (cur && cur.parentId && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    cur = byId.get(cur.parentId);
    if (cur) out.push(cur);
  }
  return out;
}

/** Resolve an identifier to an element (case-insensitive; in hierarchical
 *  mode a bare identifier does not bind to a nested element). */
function resolveWithIndex(workspace, index, ref) {
  if (!ref) return null;
  if (index.byId.has(ref)) return index.byId.get(ref);
  const lower = String(ref).toLowerCase();
  if (index.byLower.has(lower)) return index.byLower.get(lower);
  if (workspace.identifierScope === 'hierarchical' && !String(ref).includes('.')) return null;
  if (lower.includes('.')) {
    const matches = workspace.model.elements.filter(e =>
      String(e.id).toLowerCase().endsWith('.' + lower));
    return matches.length === 1 ? matches[0] : null;
  }
  const matches = index.bySuffix.get(lower) || [];
  return matches.length === 1 ? matches[0] : null;
}
function resolveElementId(workspace, ref) {
  if (!ref) return null;
  return resolveWithIndex(workspace, getIndex(workspace), ref);
}

function groupSeparatorOf(workspace) {
  const props = (workspace.model && workspace.model.properties) || {};
  const wsProps = workspace.properties || {};
  const viewProps = workspace.viewProperties || {};
  return props['structurizr.groupSeparator'] ||
    wsProps['structurizr.groupSeparator'] ||
    viewProps['structurizr.groupSeparator'] || '/';
}
function buildGroupIndex(workspace) {
  const elements = workspace.model.elements;
  const sep = groupSeparatorOf(workspace);
  const groupByRef = new Map();
  for (const e of elements) {
    if (e.type !== 'Group') continue;
    groupByRef.set(String(e.id).toLowerCase(), e);
    groupByRef.set(String(e.name).toLowerCase(), e);
  }
  const membersByName = new Map();
  const nonGroups = elements.filter(e => e.type !== 'Group' && e.group);
  return {
    lookup(ref) {
      const groupEl = groupByRef.get(String(ref).toLowerCase());
      const name = groupEl ? groupEl.name : ref;
      if (!membersByName.has(name)) {
        // subgroup prefix uses the configured separator only: with '::' a
        // group literally named 'A/B' is not a subgroup of 'A'
        membersByName.set(name, nonGroups.filter(e =>
          e.group === name || e.group.startsWith(name + sep)));
      }
      const members = membersByName.get(name);
      return members.length || groupEl ? members : null;
    },
  };
}
function groupMembers(workspace, ref) {
  return buildGroupIndex(workspace).lookup(ref);
}

function relIndexOf(workspace) {
  const byId = new Map();
  for (const r of workspace.model.relationships) if (!byId.has(r.id)) byId.set(r.id, r);
  return byId;
}
function hasAllTags(workspace, item, tags, ctx) {
  const byId = (ctx && ctx.byId) || indexElements(workspace);
  const relById = (ctx && ctx.relById) || null;
  return tags.every(tag => {
    if ((item.tags || []).includes(tag)) return true;
    const target = item.instanceOf ? byId.get(item.instanceOf) : null;
    if (target && (target.tags || []).includes(tag)) return true;
    if (item.linkedRelationshipId) {
      const linked = relById
        ? relById.get(item.linkedRelationshipId)
        : workspace.model.relationships.find(r => r.id === item.linkedRelationshipId);
      if (linked && (linked.tags || []).includes(tag)) return true;
    }
    return false;
  });
}
function hasProperty(workspace, item, name, value, ctx) {
  const own = item.properties;
  if (own && Object.prototype.hasOwnProperty.call(own, name) &&
      String(own[name]) === value) return true;
  const byId = (ctx && ctx.byId) || indexElements(workspace);
  const target = item.instanceOf ? byId.get(item.instanceOf) : null;
  if (target && target.properties &&
      Object.prototype.hasOwnProperty.call(target.properties, name) &&
      String(target.properties[name]) === value) return true;
  if (item.linkedRelationshipId) {
    const relById = (ctx && ctx.relById) || null;
    const linked = relById
      ? relById.get(item.linkedRelationshipId)
      : workspace.model.relationships.find(r => r.id === item.linkedRelationshipId);
    if (linked && linked.properties &&
        Object.prototype.hasOwnProperty.call(linked.properties, name) &&
        String(linked.properties[name]) === value) return true;
  }
  return false;
}

const TYPE_EXPRESSIONS = {
  custom: 'Custom Element', customelement: 'Custom Element', person: 'Person',
  softwaresystem: 'Software System', container: 'Container', component: 'Component',
  deploymentnode: 'Deployment Node', infrastructurenode: 'Infrastructure Node',
  softwaresysteminstance: 'Software System Instance', containerinstance: 'Container Instance',
};

/**
 * Evaluate a Structurizr include/exclude/!elements expression.
 * Returns { elements:Set<id>, relationships:Set<id> }.
 * options.resolveId(ref) may override identifier resolution (parser context).
 */
function evaluateExpression(workspace, expr, options = {}) {
  const elements = workspace.model.elements;
  const rels = workspace.model.relationships;
  const index = getIndex(workspace);
  const ctx = { byId: index.byId, relById: relIndexOf(workspace) };
  const groups = buildGroupIndex(workspace);
  const resolveId = options.resolveId ||
    ((ref) => resolveWithIndex(workspace, index, ref));
  const result = () => ({ elements: new Set(), relationships: new Set() });
  const union = (a, b) => {
    b.elements.forEach(x => a.elements.add(x));
    b.relationships.forEach(x => a.relationships.add(x));
    return a;
  };
  const intersect = (a, b) => ({
    elements: new Set([...a.elements].filter(x => b.elements.has(x))),
    relationships: new Set([...a.relationships].filter(x => b.relationships.has(x))),
  });

  function elementsForIdentifier(ref) {
    const el = resolveId(ref);
    if (el && el.type === 'Group') return groups.lookup(el.name) || [];
    if (el) return [el];
    return groups.lookup(ref) || [];
  }
  const relsByRef = new Map();
  const relsByLinked = new Map();
  for (const r of rels) {
    for (const key of [r.id, r.identifier]) {
      if (key === undefined || key === null) continue;
      if (!relsByRef.has(key)) relsByRef.set(key, []);
      relsByRef.get(key).push(r);
    }
    if (r.linkedRelationshipId) {
      if (!relsByLinked.has(r.linkedRelationshipId)) {
        relsByLinked.set(r.linkedRelationshipId, []);
      }
      relsByLinked.get(r.linkedRelationshipId).push(r);
    }
  }
  function relationshipsForIdentifier(ref) {
    const out = [...(relsByRef.get(ref) || [])];
    const seen = new Set(out);
    for (const r of [...out]) {
      for (const linked of relsByLinked.get(r.id) || []) {
        if (!seen.has(linked)) { seen.add(linked); out.push(linked); }
      }
    }
    return out;
  }

  function leaf(raw, depth = 0) {
    const out = result();
    if (depth > 32) return out; // pathological nesting: no stack overflow
    let e = String(raw).trim();
    if (!e) return out;
    if (e.startsWith('"') && e.endsWith('"') && e.length > 1) e = e.slice(1, -1);
    // strip repeated element==/element!= prefixes iteratively
    // ('element=='.repeat(5000) must not recurse)
    let negate = false;
    for (;;) {
      const l = e.toLowerCase();
      if (l.startsWith('element==')) { e = e.slice('element=='.length).trim(); continue; }
      if (l.startsWith('element!=')) {
        negate = !negate; e = e.slice('element!='.length).trim(); continue;
      }
      break;
    }
    if (negate) {
      const inner = leaf(e, depth + 1);
      const addNegated = (list) => list.forEach(el => {
        if (el && el.type !== 'Group' && !inner.elements.has(el.id)) {
          out.elements.add(el.id);
        }
      });
      addNegated(elements);
      return out;
    }
    const lower = e.toLowerCase();
    const addElements = (list) => list.forEach(el => { if (el) out.elements.add(el.id); });
    const addRels = (list) => list.forEach(r => { if (r) out.relationships.add(r.id); });

    if (e === '*') { addElements(elements.filter(el => el.type !== 'Group')); return out; }
    if (lower.startsWith('relationship==')) {
      const ref = e.slice('relationship=='.length);
      if (ref === '*') addRels(rels);
      else if (ref.includes('->')) return leaf(ref, depth + 1);
      else addRels(relationshipsForIdentifier(ref));
      return out;
    }
    let m;
    if (e.startsWith('->') || e.endsWith('->')) {
      const afferent = e.startsWith('->');
      const efferent = e.endsWith('->') && e.length > 2;
      let ref = e;
      if (afferent) ref = ref.slice(2);
      if (efferent) ref = ref.slice(0, -2);
      ref = ref.trim();
      const targets = /^(element|relationship)\./i.test(ref) ||
          ref.includes('==') || ref.includes('!=')
        ? [...leaf(ref, depth + 1).elements].map(id => index.byId.get(id)).filter(Boolean)
        : elementsForIdentifier(ref);
      addElements(targets);
      const targetIds = new Set(targets.map(t => t.id));
      for (const r of rels) {
        if (afferent && targetIds.has(r.destinationId)) {
          const s = index.byId.get(r.sourceId); if (s) out.elements.add(s.id);
        }
        if (efferent && targetIds.has(r.sourceId)) {
          const d = index.byId.get(r.destinationId); if (d) out.elements.add(d.id);
        }
      }
      return out;
    }
    if ((m = e.match(/^element\.tag(!=|==)(.+)$/i))) {
      const tags = m[2].split(',').map(s => s.trim()).filter(Boolean);
      addElements(elements.filter(el => el.type !== 'Group' &&
        (m[1] === '==' ? hasAllTags(workspace, el, tags, ctx) : !hasAllTags(workspace, el, tags, ctx))));
      return out;
    }
    if ((m = e.match(/^relationship\.tag(!=|==)(.+)$/i))) {
      const tags = m[2].split(',').map(s => s.trim()).filter(Boolean);
      addRels(rels.filter(r => m[1] === '==' ? hasAllTags(workspace, r, tags, ctx)
        : !hasAllTags(workspace, r, tags, ctx)));
      return out;
    }
    if ((m = e.match(/^element\.type(!=|==)(.+)$/i))) {
      const key = m[2].trim().toLowerCase().replace(/[\s_-]/g, '');
      const type = Object.prototype.hasOwnProperty.call(TYPE_EXPRESSIONS, key)
        ? TYPE_EXPRESSIONS[key] : m[2].trim();
      addElements(elements.filter(el => el.type !== 'Group' &&
        (m[1] === '=='
          ? String(el.type || '').toLowerCase() === type.toLowerCase()
          : String(el.type || '').toLowerCase() !== type.toLowerCase())));
      return out;
    }
    if ((m = e.match(/^element\.technology(!=|==)(.+)$/i))) {
      const tech = m[2].trim();
      const byId = index.byId;
      const techOf = (el) => el.technology ||
        (el.instanceOf ? (byId.get(el.instanceOf) || {}).technology : '') || '';
      addElements(elements.filter(el =>
        ['Container', 'Component', 'Deployment Node', 'Infrastructure Node', 'Container Instance'].includes(el.type) &&
        (m[1] === '==' ? techOf(el) === tech : techOf(el) !== tech)));
      return out;
    }
    if ((m = e.match(/^element\.parent(!=|==)(.+)$/i))) {
      const parents = elementsForIdentifier(m[2].trim());
      const parentIds = new Set(parents.map(p => p.id));
      // also allow a bare parent name segment (element.parent==b for a.b)
      addElements(elements.filter(el => el.type !== 'Group' &&
        (m[1] === '=='
          ? !!el.parentId &&
            (parentIds.has(el.parentId) || el.parentId.endsWith('.' + m[2].trim()))
          : !(el.parentId &&
            (parentIds.has(el.parentId) || el.parentId.endsWith('.' + m[2].trim()))))));
      return out;
    }
    if ((m = e.match(/^element\.group(!=|==)(.+)$/i))) {
      // upstream: exact group name only, subgroups do not leak in
      // (including a group by identifier still expands to subgroups)
      const groupName = m[2].trim();
      addElements(elements.filter(el => el.type !== 'Group' &&
        (m[1] === '==' ? el.group === groupName : el.group !== groupName)));
      return out;
    }
    if ((m = e.match(/^element\.properties\[(.+)\]==(.*)$/i))) {
      addElements(elements.filter(el => hasProperty(workspace, el, m[1], m[2], ctx)));
      return out;
    }
    if ((m = e.match(/^relationship\.properties\[(.+)\]==(.*)$/i))) {
      addRels(rels.filter(r => hasProperty(workspace, r, m[1], m[2], ctx)));
      return out;
    }
    if ((m = e.match(/^relationship\.(source|destination)==(.+)$/i))) {
      const inner = leaf(m[2].trim(), depth + 1);
      const ids = inner.elements.size ? inner.elements
        : new Set(elementsForIdentifier(m[2].trim()).map(el => el.id));
      addRels(rels.filter(r => ids.has(m[1].toLowerCase() === 'source' ? r.sourceId : r.destinationId)));
      return out;
    }
    if (e.includes('->')) {
      const [sRef, dRef] = e.split('->').map(s => s.trim());
      const sources = sRef === '*' ? null : new Set(elementsForIdentifier(sRef).map(el => el.id));
      const dests = dRef === '*' ? null : new Set(elementsForIdentifier(dRef).map(el => el.id));
      // a relationship expression only selects relationships; endpoints
      // are added by other include items (upstream addRelationship)
      addRels(rels.filter(r =>
        (!sources || sources.has(r.sourceId)) && (!dests || dests.has(r.destinationId))));
      return out;
    }
    if (e.endsWith('.*')) {
      const parent = resolveId(e.slice(0, -2));
      if (parent) addElements(getChildren(workspace).get(parent.id) || []);
      return out;
    }
    addElements(elementsForIdentifier(e));
    addRels(relationshipsForIdentifier(e));
    return out;
  }

  function evalOr(text) {
    return text.split(/\s*\|\|\s*/).map(evalAnd).reduce(union, result());
  }
  function evalAnd(text) {
    const parts = text.split(/\s*&&\s*/).filter(part => part.trim());
    if (!parts.length) return result();
    return parts.map(part => leaf(part)).reduce((a, b) => intersect(a, b));
  }
  return evalOr(String(expr));
}

function isExpression(item) {
  return /^(element|relationship)[.=!]/i.test(item) || item.includes('->') ||
    item.includes('&&') || item.includes('||') || item.endsWith('.*');
}

function isGeneratedViewKey(view) {
  // upstream View.isGeneratedKey() is a flag set when the key was
  // auto-generated; a manually written key like "Container-001" is not
  // a generated key
  return !!(view && view.generatedKey);
}

/**
 * Resolve which elements/relationships a view shows.
 * Returns { elements, relationships, boundary } where relationships are
 * mapped onto visible ancestors (e.g. a container relationship shown in a
 * system context view becomes a system relationship). A cyclic filtered
 * view resolves to an empty view with a `warnings` array instead of
 * throwing; a long acyclic filtered chain is resolved iteratively.
 * Include/exclude statements are applied in source order when the view
 * carries `operations` (parser output); views without it (JSON import,
 * hand-built) fall back to include-then-exclude.
 */
function resolveView(workspace, view) {
  const index = getIndex(workspace);
  const byId = index.byId;
  const childrenByParent = getChildren(workspace);
  const elements = workspace.model.elements;
  const rels = workspace.model.relationships;
  const ctx = { byId, relById: relIndexOf(workspace) };
  const groups = buildGroupIndex(workspace);
  const visible = new Set();
  const visibleDescendants = new Map(); // id -> count of visible descendants
  const ssiBySystem = new Map(); // system id -> visible software system instances
  const ciBySystem = new Map(); // system id -> visible container instances
  const includedRelIds = new Set();
  const excludedRelIds = new Set();
  const expandedDeploymentNodes = new Set();
  let boundary = null;
  let reluctant = false;

  const scope = view.scopeId
    ? (byId.get(view.scopeId) || resolveWithIndex(workspace, index, view.scopeId))
    : null;
  if (view.type === 'container' || view.type === 'component') boundary = scope;

  const bump = (map, key, delta) => {
    if (!key) return;
    const next = (map.get(key) || 0) + delta;
    if (next <= 0) map.delete(key); else map.set(key, next);
  };
  const setVisible = (el) => {
    if (!el || visible.has(el.id)) return false;
    visible.add(el.id);
    for (const a of ancestorsOf(byId, el)) bump(visibleDescendants, a.id, 1);
    if (el.type === 'Software System Instance') bump(ssiBySystem, el.instanceOf, 1);
    if (el.type === 'Container Instance') {
      const container = byId.get(el.instanceOf);
      if (container) bump(ciBySystem, container.parentId, 1);
    }
    return true;
  };
  const unsetVisible = (el) => {
    if (!el || !visible.has(el.id)) return false;
    visible.delete(el.id);
    for (const a of ancestorsOf(byId, el)) bump(visibleDescendants, a.id, -1);
    if (el.type === 'Software System Instance') bump(ssiBySystem, el.instanceOf, -1);
    if (el.type === 'Container Instance') {
      const container = byId.get(el.instanceOf);
      if (container) bump(ciBySystem, container.parentId, -1);
    }
    return true;
  };
  const clearVisible = () => {
    visible.clear();
    visibleDescendants.clear();
    ssiBySystem.clear();
    ciBySystem.clear();
    expandedDeploymentNodes.clear();
  };

  const permitted = (el) => {
    if (!el || el.type === 'Group' || el.type === 'Deployment Group') return false;
    switch (view.type) {
      case 'systemlandscape':
      case 'systemcontext':
        return ['Person', 'Software System', 'Custom Element'].includes(el.type);
      case 'container':
        if (scope && el.id === scope.id) return false;
        return ['Person', 'Software System', 'Custom Element', 'Container'].includes(el.type);
      case 'component':
        if (scope && (el.id === scope.id || el.id === scope.parentId)) return false;
        return ['Person', 'Software System', 'Custom Element', 'Container', 'Component'].includes(el.type);
      case 'custom':
        return el.type === 'Custom Element';
      case 'deployment': {
        if (el.type === 'Custom Element') return true;
        if (!['Deployment Node', 'Infrastructure Node', 'Container Instance',
              'Software System Instance'].includes(el.type)) return false;
        if (view.environment && el.environment &&
            String(el.environment).toLowerCase() !==
              String(view.environment).toLowerCase()) return false;
        if (scope && el.type === 'Software System Instance' &&
            el.instanceOf === scope.id) return false;
        if (scope && el.type === 'Container Instance') {
          const container = byId.get(el.instanceOf);
          if (!container || container.parentId !== scope.id) return false;
        }
        return true;
      }
      default:
        return true;
    }
  };

  let instancesByTarget = null;
  const instancesOf = (id) => {
    if (!instancesByTarget) {
      instancesByTarget = new Map();
      for (const e of elements) {
        if (!e.instanceOf || !String(e.type || '').endsWith('Instance')) continue;
        if (!instancesByTarget.has(e.instanceOf)) instancesByTarget.set(e.instanceOf, []);
        instancesByTarget.get(e.instanceOf).push(e);
      }
    }
    return instancesByTarget.get(id) || [];
  };

  const add = (idOrEl, force = false) => {
    const el = typeof idOrEl === 'string' ? byId.get(idOrEl) : idOrEl;
    if (!el) return false;
    if (el.type === 'Group') {
      let any = false;
      for (const m of groups.lookup(el.name) || []) if (add(m, force)) any = true;
      return any;
    }
    if (view.type === 'deployment' && !force) {
      // include <software system|container> expands to its instances,
      // include <deployment node> expands to everything inside it
      if (el.type === 'Software System' || el.type === 'Container') {
        let any = false;
        for (const inst of instancesOf(el.id)) if (add(inst)) any = true;
        return any;
      }
      if (el.type === 'Deployment Node') {
        if (!permitted(el)) return false;
        if (expandedDeploymentNodes.has(el.id)) return true;
        // iterative subtree expansion: the recursive form re-expanded
        // every descendant node and was exponential in nesting depth
        const stack = [el];
        let any = false;
        while (stack.length) {
          const node = stack.pop();
          if (node.type === 'Deployment Node') {
            if (expandedDeploymentNodes.has(node.id)) continue;
            expandedDeploymentNodes.add(node.id);
            if (setVisible(node)) any = true;
            for (const a of ancestorsOf(byId, node)) {
              if (a.type === 'Deployment Node') setVisible(a);
            }
            const kids = childrenByParent.get(node.id) || [];
            for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
          } else if (add(node)) {
            any = true;
          }
        }
        return any;
      }
    }
    if (!force && !permitted(el)) return false;
    if (visible.has(el.id)) return true;
    if (!force) {
      if (view.type === 'deployment') {
        // a software system instance and container instances of the same
        // system are parent/child: never both (upstream check)
        if (el.type === 'Software System Instance' && ciBySystem.has(el.instanceOf)) {
          return false;
        }
        if (el.type === 'Container Instance') {
          const container = byId.get(el.instanceOf);
          if (container && ssiBySystem.has(container.parentId)) return false;
        }
      } else if (['systemlandscape', 'systemcontext', 'container',
                  'component', 'custom'].includes(view.type)) {
        // parent and child must not both be in a static view
        if (ancestorsOf(byId, el).some(a => visible.has(a.id))) return false;
        if (visibleDescendants.has(el.id)) return false;
      }
    }
    setVisible(el);
    if (view.type === 'deployment') {
      for (const a of ancestorsOf(byId, el)) {
        if (a.type === 'Deployment Node') setVisible(a);
      }
    }
    return true;
  };

  const removeSubtree = (el) => {
    const stack = [el];
    while (stack.length) {
      const node = stack.pop();
      unsetVisible(node);
      for (const kid of childrenByParent.get(node.id) || []) stack.push(kid);
    }
  };
  const remove = (el) => {
    if (!el) return;
    expandedDeploymentNodes.clear();
    if (el.type === 'Group') {
      for (const m of groups.lookup(el.name) || []) remove(m);
      return;
    }
    if (view.type === 'deployment') {
      if (el.type === 'Software System' || el.type === 'Container') {
        for (const inst of instancesOf(el.id)) unsetVisible(inst);
        return;
      }
      if (el.type === 'Deployment Node') { removeSubtree(el); return; }
    }
    unsetVisible(el);
  };

  let adjacency = null;
  const neighbours = (ids, types) => {
    if (!adjacency) {
      adjacency = new Map();
      const link = (a, b) => {
        if (!adjacency.has(a)) adjacency.set(a, new Set());
        adjacency.get(a).add(b);
      };
      for (const r of rels) { link(r.sourceId, r.destinationId); link(r.destinationId, r.sourceId); }
    }
    const out = new Set();
    for (const id of ids) {
      for (const other of adjacency.get(id) || []) out.add(other);
    }
    return [...out].map(id => byId.get(id))
      .filter(el => el && (!types || types.includes(el.type)));
  };

  if (view.type === 'filtered') {
    // walk the base chain iteratively: long acyclic chains are fine, a
    // real cycle is reported (not thrown) with the chain that closes it
    const chain = [];
    const seenViews = new Set();
    let current = view;
    while (current && current.type === 'filtered') {
      if (seenViews.has(current)) {
        const keys = [...chain.map(v => v.key), current.key].join(' -> ');
        const message = messagesFor(workspace.lang || 'cs')
          .filteredCycle(view.key, keys);
        if (Array.isArray(workspace.warnings) &&
            !workspace.warnings.some(w => w.message === message)) {
          workspace.warnings.push({ line: view.line || 0, message });
        }
        return { elements: [], relationships: [], boundary: null, warnings: [message] };
      }
      seenViews.add(current);
      chain.push(current);
      current = workspace.views.find(v => v.key === current.baseViewKey) || null;
    }
    if (!current) return { elements: [], relationships: [], boundary: null };
    let resolved = resolveView(workspace, current);
    boundary = resolved.boundary;
    for (let i = chain.length - 1; i >= 0; i--) {
      const filter = chain[i];
      const tags = filter.filterTags || [];
      const mode = String(filter.filterMode || 'exclude').toLowerCase() === 'include'
        ? 'include' : 'exclude';
      const keep = (item) => {
        const hasTag = tags.some(t => hasAllTags(workspace, item, [t], ctx));
        return mode === 'exclude' ? !hasTag : hasTag;
      };
      const keptElements = resolved.elements.filter(keep);
      const keptIds = new Set(keptElements.map(e => e.id));
      resolved = {
        elements: keptElements,
        relationships: resolved.relationships.filter(r =>
          keptIds.has(r.sourceId) && keptIds.has(r.destinationId) && keep(r)),
        boundary,
      };
    }
    return resolved;
  }

  if (view.type === 'dynamic') {
    const relByRef = new Map();
    const relByPair = new Map();
    for (const r of rels) {
      if (!relByRef.has(r.id)) relByRef.set(r.id, r);
      if (r.identifier && !relByRef.has(r.identifier)) relByRef.set(r.identifier, r);
      const pair = `${r.sourceId}\u0000${r.destinationId}`;
      if (!relByPair.has(pair)) relByPair.set(pair, r);
    }
    const relationships = [];
    for (const r of view.dynamicRelationships || []) {
      if (r.invalid) continue;
      const modelRel = r.relationshipId
        ? relByRef.get(r.relationshipId)
        : relByPair.get(`${r.sourceId}\u0000${r.destinationId}`) ||
          relByPair.get(`${r.destinationId}\u0000${r.sourceId}`);
      if (!modelRel && !r.relationshipId && r.sourceId && !r.fromJson) continue;
      const sourceId = r.sourceId || (modelRel && modelRel.sourceId);
      const destinationId = r.destinationId || (modelRel && modelRel.destinationId);
      if (!byId.has(sourceId) || !byId.has(destinationId)) continue;
      add(sourceId, true); add(destinationId, true);
      for (const id of [sourceId, destinationId]) {
        for (const a of ancestorsOf(byId, byId.get(id))) {
          if (a.type === 'Deployment Node') setVisible(a);
        }
      }
      relationships.push({
        ...(modelRel || {}),
        id: modelRel ? modelRel.id : (r.relationshipId || `dyn-${relationships.length}`),
        sourceId, destinationId,
        description: r.description || (modelRel ? modelRel.description : ''),
        technology: r.technology || (modelRel ? modelRel.technology : ''),
        tags: modelRel ? modelRel.tags : ['Relationship'],
        order: r.order, response: !!r.response,
        url: r.url || (modelRel ? modelRel.url : undefined),
      });
    }
    relationships.sort((a, b) => String(a.order || '').localeCompare(
      String(b.order || ''), undefined, { numeric: true }));
    return { elements: elements.filter(e => visible.has(e.id)), relationships, boundary: null };
  }

  const applyIncludeAll = () => {
    switch (view.type) {
      case 'systemlandscape':
      case 'model': {
        const base = elements.filter(e => ['Person', 'Software System'].includes(e.type));
        base.forEach(e => add(e));
        neighbours(new Set(base.map(e => e.id)), ['Custom Element']).forEach(e => add(e));
        break;
      }
      case 'custom':
        elements.filter(e => e.type === 'Custom Element').forEach(e => add(e));
        break;
      case 'systemcontext': {
        if (scope) {
          neighbours(new Set([scope.id]), ['Person', 'Software System', 'Custom Element'])
            .forEach(e => add(e));
          // neighbours of the scope's containers, mapped to their system
          const kids = childrenByParent.get(scope.id) || [];
          for (const el of neighbours(new Set(kids.map(k => k.id)))) {
            if (el.type === 'Container' && el.parentId && el.parentId !== scope.id) add(el.parentId);
            else if (['Person', 'Custom Element'].includes(el.type)) add(el);
          }
        }
        break;
      }
      case 'container':
      case 'component': {
        const kids = (scope ? childrenByParent.get(scope.id) || [] : [])
          .filter(e => e.type !== 'Group');
        kids.forEach(e => add(e));
        const kidIds = new Set(kids.map(k => k.id));
        const kidNeighbours = neighbours(kidIds);
        for (const el of kidNeighbours) {
          if (kidIds.has(el.id)) continue;
          if (['Person', 'Software System', 'Custom Element'].includes(el.type)) add(el);
          else if (view.type === 'container' && el.type === 'Container' && el.parentId) add(el.parentId);
          // component view: only sibling containers (same software system
          // as the scope), never a foreign system's container
          else if (view.type === 'component' && el.type === 'Container' &&
                   scope && el.parentId === scope.parentId) add(el);
          else if (view.type === 'component' && el.type === 'Component' && el.parentId &&
                   scope && byId.get(el.parentId) &&
                   byId.get(el.parentId).parentId === scope.parentId) add(el.parentId);
        }
        // containers of the same system connected to scoped components
        if (view.type === 'component' && scope && scope.parentId) {
          const neighbourIds = new Set(kidNeighbours.map(el => el.id));
          for (const c of childrenByParent.get(scope.parentId) || []) {
            if (c.id !== scope.id && neighbourIds.has(c.id)) add(c);
          }
        }
        break;
      }
      case 'components-auto':
        elements.filter(e => e.type !== 'Group' && e.type !== 'Deployment Group')
          .forEach(e => add(e, true));
        break;
      case 'deployment': {
        const inEnv = elements.filter(e => permitted(e) &&
          ['Deployment Node', 'Infrastructure Node', 'Container Instance',
           'Software System Instance', 'Custom Element']
            .includes(e.type) &&
          (!view.environment || (e.environment &&
            String(e.environment).toLowerCase() ===
              String(view.environment).toLowerCase()) ||
            e.type === 'Custom Element'));
        inEnv.forEach(e => add(e));
        neighbours(new Set(visible), ['Custom Element']).forEach(e => add(e));
        break;
      }
      default: break;
    }
  };

  const applyInclude = (items) => {
    if (items.includes('*') || items.includes('*?')) {
      reluctant = items.includes('*?') && !items.includes('*') ? true
        : items.includes('*') && !items.includes('*?') ? false : reluctant;
      applyIncludeAll();
    }
    for (const item of items) {
      if (item === '*' || item === '*?') continue;
      const resolved = isExpression(item)
        ? null : resolveWithIndex(workspace, index, item);
      if (resolved) {
        add(resolved);
      } else {
        const evaluated = evaluateExpression(workspace, item);
        evaluated.elements.forEach(id => add(id));
        evaluated.relationships.forEach(id => {
          includedRelIds.add(id);
          excludedRelIds.delete(id);
        });
      }
    }
  };
  const applyExclude = (items) => {
    for (const item of items) {
      if (item === '*') {
        clearVisible();
        if (view.type === 'systemcontext' && scope) add(scope, true);
        continue;
      }
      const evaluated = evaluateExpression(workspace, item);
      evaluated.relationships.forEach(id => {
        excludedRelIds.add(id);
        includedRelIds.delete(id);
      });
      evaluated.elements.forEach(id => {
        if (view.type === 'systemcontext' && scope && id === scope.id) return;
        // exclude <deployment node> removes its instances too, exclude
        // <system|container> removes their instances (upstream remove)
        remove(byId.get(id) || resolveWithIndex(workspace, index, id));
        const el = byId.get(id);
        if (el) unsetVisible(el);
      });
      if (!evaluated.elements.size && !evaluated.relationships.size) {
        const el = byId.get(item);
        if (el) unsetVisible(el);
      }
    }
  };

  // scope element itself: only system context shows it without include
  if (view.type === 'systemcontext' && scope) add(scope, true);

  const operations = Array.isArray(view.operations) && view.operations.length
    ? view.operations
    : null;
  if (view.type === 'components-auto' &&
      !(view.include || []).length && !operations) {
    applyIncludeAll();
  }
  if (operations) {
    for (const op of operations) {
      if (!op) continue;
      if (op.kind === 'exclude') applyExclude(op.items || []);
      else applyInclude(op.items || []);
    }
  } else {
    // legacy / JSON-imported views: include first, then exclude
    reluctant = (view.include || []).includes('*?');
    applyInclude(view.include || []);
    reluctant = (view.include || []).includes('*?');
    applyExclude(view.exclude || []);
  }

  const ancestorMemo = new Map();
  const visibleAncestor = (id) => {
    if (ancestorMemo.has(id)) return ancestorMemo.get(id);
    const path = [];
    let cur = byId.get(id);
    let result = null;
    const guard = new Set();
    while (cur && !guard.has(cur.id)) {
      guard.add(cur.id);
      path.push(cur.id);
      if (visible.has(cur.id)) { result = cur.id; break; }
      if (ancestorMemo.has(cur.id)) { result = ancestorMemo.get(cur.id); break; }
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    for (const pathId of path) ancestorMemo.set(pathId, result);
    return result;
  };
  const scopeChildIds = boundary
    ? new Set((childrenByParent.get(boundary.id) || []).map(e => e.id)) : null;
  const sortedRels = [...rels].sort((a, b) => {
    const score = (r) => (visible.has(r.sourceId) && visible.has(r.destinationId) ? 0 : 2) +
      (r.implied ? 1 : 0);
    return score(a) - score(b);
  });
  const seen = new Set();
  const relationships = [];
  for (const r of sortedRels) {
    if (excludedRelIds.has(r.id)) continue;
    const s = visibleAncestor(r.sourceId);
    const d = visibleAncestor(r.destinationId);
    if (!s || !d || s === d) continue;
    if (reluctant && !includedRelIds.has(r.id)) {
      const connected = scopeChildIds
        ? (scopeChildIds.has(s) || scopeChildIds.has(d))
        : scope ? (s === scope.id || d === scope.id) : true;
      if (!connected) continue;
    }
    const key = `${s}->${d}|${r.description}|${r.technology || ''}`;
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

/** Inspection rules mirroring structurizr-inspection (types + property
 *  names match upstream; severities stay UI-sensible unless configured). */
function inspectWorkspace(workspace, lang) {
  const msg = messagesFor(lang);
  const props = Object.create(null);
  const collectProps = (obj) => {
    for (const [k, v] of Object.entries(obj || {})) props[k.toLowerCase()] = v;
  };
  collectProps(workspace.properties);
  collectProps(workspace.viewProperties);
  collectProps((workspace.configuration || {}).properties);
  if (String(props['structurizr.inspection']).toLowerCase() === 'false') return [];
  const violations = [];
  const index = getIndex(workspace);
  const byId = index.byId;
  const relById = relIndexOf(workspace);
  const childrenByParent = getChildren(workspace);
  const hasContainer = new Set();
  for (const e of workspace.model.elements) {
    if (e.type === 'Container' && e.parentId) hasContainer.add(e.parentId);
  }
  // Upstream PropertyBasedSeverityStrategy: property holders are searched
  // most-specific first (element, parent, grandparent, model, workspace;
  // relationship, linked relationship, source, source parent, model,
  // workspace; view/style, view configuration, workspace), and within a
  // holder the specific type beats wildcards. So an element-level
  // wildcard beats a workspace-level specific property.
  const workspaceProps = workspace.properties || {};
  const modelProps = (workspace.model || {}).properties || {};
  const viewSetProps = {
    ...(workspace.viewProperties || {}),
    ...((workspace.configuration || {}).properties || {}),
  };
  const lowerCache = new WeakMap();
  const lowerProps = (obj) => {
    if (!obj || typeof obj !== 'object') return Object.create(null);
    const entries = Object.entries(obj);
    const cached = lowerCache.get(obj);
    if (cached && cached.entries.length === entries.length &&
        cached.entries.every(([k, v], i) => entries[i][0] === k && entries[i][1] === v)) {
      return cached.lower;
    }
    const out = Object.create(null);
    for (const [k, v] of entries) out[k.toLowerCase()] = v;
    lowerCache.set(obj, { entries, lower: out });
    return out;
  };
  const candidateCache = new Map();
  const candidateKeys = (type) => {
    if (candidateCache.has(type)) return candidateCache.get(type);
    const parts = type.toLowerCase().split('.');
    const candidates = ['structurizr.inspection.' + parts.join('.')];
    for (let n = parts.length - 1; n >= 1; n--) {
      candidates.push('structurizr.inspection.' + parts.slice(0, n).join('.') + '.*');
    }
    candidates.push('structurizr.inspection.*');
    // relationship[source->destination] types only match the specific
    // type and its own wildcard (upstream truncates the rest)
    const result = type.includes('.relationship[')
      ? candidates.slice(0, 2) : candidates;
    candidateCache.set(type, result);
    return result;
  };
  const severityFromHolders = (type, holders) => {
    const candidates = candidateKeys(type);
    const holderList = holders || [];
    for (let hi = holderList.length - 1; hi >= 0; hi--) {
      const holder = holderList[hi];
      if (!holder) continue;
      const all = lowerProps(holder);
      for (const key of candidates) {
        const value = String(all[key] || '').toLowerCase();
        if (['error', 'warning', 'info', 'ignore'].includes(value)) return value;
      }
    }
    return null;
  };
  const REL_TYPE_NAMES = {
    'Person': 'person', 'Software System': 'softwaresystem',
    'Container': 'container', 'Component': 'component',
    'Custom Element': 'customelement', 'Deployment Node': 'deploymentnode',
    'Infrastructure Node': 'infrastructurenode',
    'Container Instance': 'containerinstance',
    'Software System Instance': 'softwaresysteminstance',
  };
  const severityFor = (type, fallback, holders, relationship) => {
    if (relationship && type.includes('.relationship.')) {
      const source = byId.get(relationship.sourceId);
      const destination = byId.get(relationship.destinationId);
      if (source && destination &&
          Object.prototype.hasOwnProperty.call(REL_TYPE_NAMES, source.type) &&
          Object.prototype.hasOwnProperty.call(REL_TYPE_NAMES, destination.type)) {
        const specific = type.replace('.relationship.',
          `.relationship[${REL_TYPE_NAMES[source.type]}->${REL_TYPE_NAMES[destination.type]}].`);
        const severity = severityFromHolders(specific, holders);
        if (severity) return severity;
      }
    }
    return severityFromHolders(type, holders) || fallback;
  };
  const elementHolders = (e) => {
    const parent = e && e.parentId ? byId.get(e.parentId) : null;
    const grandParent = parent && parent.parentId ? byId.get(parent.parentId) : null;
    return [workspaceProps, modelProps,
      grandParent && grandParent.properties,
      parent && parent.properties,
      e && e.properties];
  };
  const relationshipHolders = (r) => {
    const source = byId.get(r.sourceId);
    const sourceParent = source && source.parentId ? byId.get(source.parentId) : null;
    const linked = r.linkedRelationshipId
      ? relById.get(r.linkedRelationshipId) : null;
    return [workspaceProps, modelProps,
      sourceParent && sourceParent.properties,
      source && source.properties,
      linked && linked.properties,
      r.properties];
  };
  const push = (severity, message, elementId, type, holders, relationship) => {
    const finalSeverity = type
      ? severityFor(type, severity, holders || [workspaceProps], relationship)
      : severity;
    // upstream keeps IGNORE findings in the result (and counts them)
    violations.push({ severity: finalSeverity, message, elementId: elementId || null, type: type || null });
  };

  const descriptionTypes = {
    'Person': 'model.person.description',
    'Software System': 'model.softwaresystem.description',
    'Container': 'model.container.description',
    'Component': 'model.component.description',
    'Deployment Node': 'model.deploymentnode.description',
    'Infrastructure Node': 'model.infrastructurenode.description',
  };
  const technologyTypes = {
    'Container': 'model.container.technology',
    'Component': 'model.component.technology',
    'Deployment Node': 'model.deploymentnode.technology',
    'Infrastructure Node': 'model.infrastructurenode.technology',
  };
  for (const e of workspace.model.elements) {
    if (Object.prototype.hasOwnProperty.call(descriptionTypes, e.type) &&
        !e.description) {
      push('warning', msg.noDescription(e), e.id, descriptionTypes[e.type], elementHolders(e));
    }
    if (Object.prototype.hasOwnProperty.call(technologyTypes, e.type) &&
        !e.technology) {
      push('warning', msg.noTechnology(e), e.id, technologyTypes[e.type], elementHolders(e));
    }
    if (e.instanceOf && !byId.has(e.instanceOf)) {
      push('error', msg.unknownInstanceOf(e), e.id, 'model.element.instance', elementHolders(e));
    }
    if (e.type === 'Deployment Node' &&
        !(childrenByParent.get(e.id) || []).length) {
      push('warning', msg.emptyDeploymentNode(e), e.id, 'model.deploymentnode.empty', elementHolders(e));
    }
    if (e.type === 'Software System') {
      const hasContainers = hasContainer.has(e.id);
      if (hasContainers) {
        const doc = e.documentation || {};
        if (!(doc.sections || []).length) {
          push('info', msg.systemNoDocumentation(e), e.id, 'model.softwaresystem.documentation', elementHolders(e));
        }
        if (!(doc.decisions || []).length) {
          push('info', msg.systemNoDecisions(e), e.id, 'model.softwaresystem.decisions', elementHolders(e));
        }
      }
    }
  }
  const connected = new Set();
  for (const r of workspace.model.relationships) {
    connected.add(r.sourceId); connected.add(r.destinationId);
    if (!byId.has(r.sourceId)) push('error', msg.unknownSource(r), null, 'model.relationship.source', relationshipHolders(r), r);
    if (!byId.has(r.destinationId)) push('error', msg.unknownDestination(r), null, 'model.relationship.destination', relationshipHolders(r), r);
    if (!r.description) push('info', msg.relNoDescription(r), null, 'model.relationship.description', relationshipHolders(r), r);
    if (!r.technology) push('info', msg.relNoTechnology(r), null, 'model.relationship.technology', relationshipHolders(r), r);
  }
  for (const e of workspace.model.elements) {
    if (e.type === 'Group' || e.type === 'Deployment Group' || e.type === 'Deployment Node') continue;
    if (!connected.has(e.id)) {
      push('info', msg.noRelationships(e), e.id, 'model.element.disconnected', elementHolders(e));
    }
  }
  if (!workspace.model.elements.length) push('error', msg.emptyModel(), null, 'model.empty', [workspaceProps, modelProps]);
  if (!workspace.views.length) push('warning', msg.emptyViews(), null, 'views.empty', [workspaceProps, viewSetProps]);

  const systems = workspace.model.elements.filter(e => e.type === 'Software System');
  const detailed = systems.filter(s =>
    hasContainer.has(s.id) ||
    ((s.documentation || {}).sections || []).length ||
    ((s.documentation || {}).decisions || []).length);
  if (detailed.length > 1) push('info', msg.multipleDetailed(), null, 'workspace.scope');
  const contextScopes = new Set(workspace.views.filter(v => v.type === 'systemcontext')
    .map(v => v.scopeId).filter(Boolean));
  if (contextScopes.size > 1) push('info', msg.multipleContext(), null, 'workspace.scope');
  const containerScopes = new Set(workspace.views.filter(v => v.type === 'container')
    .map(v => v.scopeId).filter(Boolean));
  if (containerScopes.size > 1) {
    push('info', msg.containerViewsMultiple(containerScopes.size), null, 'workspace.scope');
  }
  const scopeValue = (workspace.configuration || {}).scope ||
    props['structurizr.scope'];
  if (!scopeValue || !['landscape', 'softwaresystem'].includes(
      String(scopeValue).toLowerCase().replace(/[\s_-]/g, ''))) {
    push('info', msg.unknownScope(scopeValue || ''), null, 'workspace.scope');
  }

  const inViews = new Set();
  const viewKeys = new Set(workspace.views.map(v => v.key));
  const viewByKeyEarly = new Map(workspace.views.map(v => [v.key, v]));
  for (const v of workspace.views) {
    if (isGeneratedViewKey(v)) {
      push('info', msg.generatedViewKey(v), null, 'views.view.key', [workspaceProps, viewSetProps, v.properties]);
      if (!v.autoLayout && v.type !== 'filtered' && v.type !== 'image') {
        push('info', msg.manualLayout(v), null, 'views.view.layout', [workspaceProps, viewSetProps, v.properties]);
      }
    }
    if (v.type === 'filtered' || v.type === 'image') {
      if (v.type === 'filtered') {
        if (!viewKeys.has(v.baseViewKey)) {
          push('error', msg.filteredUnknownBase(v), null, 'views.view.filtered', [workspaceProps, viewSetProps, v.properties]);
        }
        if (v.filterMode &&
            !['include', 'exclude'].includes(String(v.filterMode).toLowerCase())) {
          push('warning', msg.invalidFilterMode(v.key, v.filterMode), null,
            'views.view.filtered', [workspaceProps, viewSetProps, v.properties]);
        }
        // detect a real cycle in the base chain (long acyclic chains pass)
        const chain = [v.key];
        const seen = new Set([v]);
        let cur = viewByKeyEarly.get(v.baseViewKey);
        while (cur && cur.type === 'filtered') {
          chain.push(cur.key);
          if (seen.has(cur)) {
            push('error', msg.filteredCycle(v.key, chain.join(' -> ')), null,
              'views.view.filtered', [workspaceProps, viewSetProps, v.properties]);
            break;
          }
          seen.add(cur);
          cur = viewByKeyEarly.get(cur.baseViewKey);
        }
      }
      continue;
    }
    const resolved = resolveView(workspace, v);
    resolved.elements.forEach(e => inViews.add(e.id));
    if (!resolved.elements.length) {
      push('warning', msg.emptyView(v), null, 'views.view.empty', [workspaceProps, viewSetProps, v.properties]);
    }
    if (v.scopeId && !byId.has(v.scopeId) &&
        !resolveWithIndex(workspace, index, v.scopeId)) {
      push('error', msg.viewUnknownScope(v), null, 'views.view.scope', [workspaceProps, viewSetProps, v.properties]);
    }
  }
  for (const e of workspace.model.elements) {
    if (e.type === 'Group' || e.type === 'Deployment Group') continue;
    if (!inViews.has(e.id)) {
      push('info', msg.notInAnyView(e), e.id, 'model.element.noview', elementHolders(e));
    }
  }
  for (const style of (workspace.styles && workspace.styles.elements) || []) {
    if (style.metadata === false || String(style.metadata).toLowerCase() === 'false') {
      push('info', msg.styleMetadata(style), null, 'views.styles.element.metadata', [workspaceProps, viewSetProps, style.properties]);
    }
  }
  const viewByKey = new Map(workspace.views.map(v => [v.key, v]));
  const embeddedIn = (doc) => {
    const keys = new Set();
    const scan = (content, format) => {
      for (const line of String(content || '').split('\n')) {
        const trimmed = line.trim();
        let m = null;
        if (String(format || 'Markdown').toLowerCase() === 'asciidoc') {
          m = trimmed.match(/^image::embed:(.+)\[\]$/);
        } else {
          m = trimmed.match(/^!\[.*\]\(embed:(.+)\)$/);
        }
        if (m) keys.add(m[1].trim());
      }
    };
    for (const section of (doc && doc.sections) || []) scan(section.content, section.format);
    for (const decision of (doc && doc.decisions) || []) scan(decision.content, decision.format);
    return keys;
  };
  const checkEmbedded = (owner, doc, elementId, extraProps) => {
    const keys = embeddedIn(doc);
    const missing = [...keys].filter(k => !viewByKey.has(k));
    if (missing.length) {
      push('warning', msg.embeddedViewMissing(owner, missing.join(', ')), elementId,
        'documentation.embeddedview', extraProps);
    }
    const generated = [...keys].filter(k => viewByKey.has(k) && isGeneratedViewKey(viewByKey.get(k)));
    if (generated.length) {
      push('info', msg.embeddedViewGeneratedKey(owner, generated.join(', ')), elementId,
        'documentation.embeddedview', extraProps);
    }
  };
  checkEmbedded('workspace', workspace.documentation, null);
  for (const e of workspace.model.elements) {
    if (e.documentation && ['Software System', 'Container', 'Component'].includes(e.type)) {
      checkEmbedded(e.name, e.documentation, e.id, elementHolders(e));
    }
  }
  workspace.properties = workspace.properties || {};
  const counts = { error: 0, warning: 0, info: 0, ignore: 0 };
  for (const v of violations) {
    if (Object.prototype.hasOwnProperty.call(counts, v.severity)) counts[v.severity]++;
  }
  for (const sev of ['error', 'warning', 'info', 'ignore']) {
    workspace.properties[`structurizr.inspection.${sev}`] = String(counts[sev]);
  }
  return violations;
}

const RANK_DIRECTIONS = {
  tb: 'TopBottom', topbottom: 'TopBottom',
  bt: 'BottomTop', bottomtop: 'BottomTop',
  lr: 'LeftRight', leftright: 'LeftRight',
  rl: 'RightLeft', rightleft: 'RightLeft',
};

/** Export in the Structurizr JSON workspace format. Element and
 *  relationship ids are globally unique in the output. Elements outside
 *  the expected hierarchy (a person inside a system, a container at model
 *  level, an instance outside a deployment node, ...) are preserved at a
 *  fallback location with a warning instead of being silently dropped,
 *  and relationships to non-exported endpoints are omitted rather than
 *  left dangling. */
function toStructurizrJson(workspace, lang) {
  const elements = workspace.model.elements;
  const byId = indexElements(workspace);
  const msg = messagesFor(lang || workspace.lang || 'cs');
  const warnOnce = (message) => {
    if (!Array.isArray(workspace.warnings)) workspace.warnings = [];
    if (!workspace.warnings.some(w => w.message === message)) {
      workspace.warnings.push({ line: 0, message });
    }
  };
  // assign globally unique numeric ids
  const used = new Set();
  let nextFree = 1;
  const alloc = (preferred) => {
    let id = preferred !== undefined && preferred !== null && String(preferred) !== ''
      ? String(preferred) : null;
    if (!id || used.has(id)) {
      while (used.has(String(nextFree))) nextFree++;
      id = String(nextFree);
    }
    used.add(id);
    nextFree = Math.max(nextFree, (Number(id) || 0) + 1);
    return id;
  };
  const elementJsonId = new Map();
  for (const e of elements) {
    if (e.type === 'Group' || e.type === 'Deployment Group') continue;
    elementJsonId.set(e.id, alloc(e.numericId));
  }
  const relJsonId = new Map();
  for (const r of workspace.model.relationships) {
    if (!relJsonId.has(r.id)) relJsonId.set(r.id, alloc(/^\d+$/.test(r.id) ? r.id : null));
  }
  const numericId = (id) => elementJsonId.get(id) || id;

  const relationshipsBySource = new Map();
  for (const r of workspace.model.relationships) {
    // never emit a relationship whose endpoints are not exported
    // (ghost references, groups): it would dangle in the JSON
    if (!elementJsonId.has(r.sourceId) || !elementJsonId.has(r.destinationId)) continue;
    if (!relationshipsBySource.has(r.sourceId)) relationshipsBySource.set(r.sourceId, []);
    relationshipsBySource.get(r.sourceId).push(r);
  }
  const relationshipJson = (r) => {
    const json = {
      id: relJsonId.get(r.id),
      sourceId: numericId(r.sourceId),
      destinationId: numericId(r.destinationId),
      description: r.description || '',
      tags: (r.tags || ['Relationship']).join(','),
    };
    if (r.technology) json.technology = r.technology;
    if (r.interactionStyle) json.interactionStyle = r.interactionStyle;
    if (r.linkedRelationshipId && relJsonId.has(r.linkedRelationshipId)) {
      json.linkedRelationshipId = relJsonId.get(r.linkedRelationshipId);
    }
    if (r.url) json.url = r.url;
    const props = { ...(r.properties || {}) };
    if (r.identifier) props['structurizr.dsl.identifier'] = r.identifier;
    if (Object.keys(props).length) json.properties = props;
    if (r.perspectives && r.perspectives.length) json.perspectives = r.perspectives;
    return json;
  };
  const elementToJson = (element) => {
    const json = {
      id: elementJsonId.get(element.id),
      name: element.name,
      description: element.description || '',
      tags: (element.tags || ['Element']).join(','),
      relationships: (relationshipsBySource.get(element.id) || []).map(relationshipJson),
    };
    if (element.technology) json.technology = element.technology;
    if (element.metadata) json.metadata = element.metadata;
    if (element.location) json.location = element.location;
    if (element.url) json.url = element.url;
    const props = { ...(element.properties || {}) };
    if (!props['structurizr.dsl.identifier'] && !/^\d+$/.test(element.id)) {
      props['structurizr.dsl.identifier'] = element.id;
    }
    if (Object.keys(props).length) json.properties = props;
    if (element.group) json.group = element.group;
    if (element.perspectives && element.perspectives.length) json.perspectives = element.perspectives;
    if (element.documentation) json.documentation = element.documentation;
    if (element.instances !== undefined) json.instances = element.instances;
    const groups = element.deploymentGroups && element.deploymentGroups.length
      ? element.deploymentGroups
      : element.deploymentGroup ? [element.deploymentGroup] : null;
    if (groups) json.deploymentGroups = groups;
    if (element.instanceId !== undefined) json.instanceId = element.instanceId;
    if (element.healthChecks) json.healthChecks = element.healthChecks;
    return json;
  };

  // ---- placement: every non-group element lands exactly once ----
  const EXPECTED_PARENTS = {
    'Person': [null],
    'Software System': [null],
    'Custom Element': [null],
    'Container': ['Software System'],
    'Component': ['Container'],
    'Deployment Node': [null, 'Deployment Node'],
    'Infrastructure Node': ['Deployment Node'],
    'Container Instance': ['Deployment Node'],
    'Software System Instance': ['Deployment Node'],
  };
  const nearestAncestorOfType = (el, type) => {
    let cur = el.parentId ? byId.get(el.parentId) : null;
    const guard = new Set();
    while (cur && !guard.has(cur.id)) {
      guard.add(cur.id);
      if (cur.type === type) return cur;
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return null;
  };
  for (const e of elements) {
    if (e.type === 'Group' || e.type === 'Deployment Group') continue;
    const expected = Object.prototype.hasOwnProperty.call(EXPECTED_PARENTS, e.type)
      ? EXPECTED_PARENTS[e.type] : null;
    const parent = e.parentId ? byId.get(e.parentId) : null;
    const parentType = parent ? parent.type : null;
    if (!expected || !expected.includes(parentType)) {
      warnOnce(msg.orphanedElementExport(e.id, e.type));
    }
  }

  const containersBySystem = new Map(); // system id -> container elements
  const componentsByContainer = new Map(); // container id -> components
  const orphanContainers = [];
  const orphanComponents = []; // no container ancestor at all
  const pushTo = (map, key, value) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  };
  for (const e of elements) {
    if (e.type === 'Container') {
      const system = nearestAncestorOfType(e, 'Software System');
      if (system) pushTo(containersBySystem, system.id, e);
      else orphanContainers.push(e);
    } else if (e.type === 'Component') {
      const container = nearestAncestorOfType(e, 'Container');
      if (container) pushTo(componentsByContainer, container.id, e);
      else orphanComponents.push(e);
    }
  }
  const containerJson = (c) => ({
    ...elementToJson(c),
    components: (componentsByContainer.get(c.id) || [])
      .map(comp => elementToJson(comp)),
  });
  const syntheticSystem = () => ({
    id: alloc(null),
    name: 'Orphaned elements',
    description: 'Elements outside the expected hierarchy, preserved on export',
    tags: 'Element,Software System',
    relationships: [],
    properties: { 'structurizr.dsl.identifier': '__orphaned__' },
    containers: [],
  });
  const systemJson = (s) => ({
    ...elementToJson(s),
    containers: (containersBySystem.get(s.id) || []).map(containerJson),
  });
  const softwareSystems = elements
    .filter(e => e.type === 'Software System').map(systemJson);
  if (orphanContainers.length || orphanComponents.length) {
    const holder = syntheticSystem();
    holder.containers = orphanContainers.map(containerJson);
    if (orphanComponents.length) {
      holder.containers.push({
        id: alloc(null),
        name: 'Orphaned components',
        description: 'Components outside a container, preserved on export',
        tags: 'Element,Container',
        relationships: [],
        properties: { 'structurizr.dsl.identifier': '__orphaned_components__' },
        components: orphanComponents.map(comp => elementToJson(comp)),
      });
    }
    softwareSystems.push(holder);
  }

  // deployment hierarchy, built iteratively (deep nesting must not recurse)
  const deploymentNodeJsonById = new Map();
  for (const e of elements) {
    if (e.type !== 'Deployment Node') continue;
    deploymentNodeJsonById.set(e.id, {
      ...elementToJson(e),
      environment: e.environment,
      children: [],
      infrastructureNodes: [],
      containerInstances: [],
      softwareSystemInstances: [],
    });
  }
  const deploymentRoots = [];
  const orphanDeploymentChildren = [];
  for (const e of elements) {
    if (e.type === 'Deployment Node') {
      const parentNode = nearestAncestorOfType(e, 'Deployment Node');
      if (parentNode && deploymentNodeJsonById.has(parentNode.id)) {
        deploymentNodeJsonById.get(parentNode.id).children
          .push(deploymentNodeJsonById.get(e.id));
      } else {
        deploymentRoots.push(deploymentNodeJsonById.get(e.id));
      }
    } else if (e.type === 'Infrastructure Node' ||
               e.type === 'Container Instance' ||
               e.type === 'Software System Instance') {
      const parentNode = nearestAncestorOfType(e, 'Deployment Node');
      const json = elementToJson(e);
      if (e.type === 'Container Instance' && elementJsonId.has(e.instanceOf)) {
        json.containerId = numericId(e.instanceOf);
      }
      if (e.type === 'Software System Instance' && elementJsonId.has(e.instanceOf)) {
        json.softwareSystemId = numericId(e.instanceOf);
      }
      if (parentNode && deploymentNodeJsonById.has(parentNode.id)) {
        const holder = deploymentNodeJsonById.get(parentNode.id);
        if (e.type === 'Infrastructure Node') holder.infrastructureNodes.push(json);
        else if (e.type === 'Container Instance') holder.containerInstances.push(json);
        else holder.softwareSystemInstances.push(json);
      } else {
        orphanDeploymentChildren.push({ type: e.type, json, environment: e.environment });
      }
    }
  }
  if (orphanDeploymentChildren.length) {
    const holder = {
      id: alloc(null),
      name: 'Orphaned deployment elements',
      description: 'Deployment elements outside a deployment node, preserved on export',
      tags: 'Element,Deployment Node',
      relationships: [],
      properties: { 'structurizr.dsl.identifier': '__orphaned_deployment__' },
      environment: orphanDeploymentChildren[0].environment || 'Default',
      children: [],
      infrastructureNodes: [],
      containerInstances: [],
      softwareSystemInstances: [],
    };
    for (const { type, json } of orphanDeploymentChildren) {
      if (type === 'Infrastructure Node') holder.infrastructureNodes.push(json);
      else if (type === 'Container Instance') holder.containerInstances.push(json);
      else holder.softwareSystemInstances.push(json);
    }
    deploymentRoots.push(holder);
  }

  const KNOWN_TYPES = new Set(['Person', 'Software System', 'Container',
    'Component', 'Custom Element', 'Deployment Node', 'Infrastructure Node',
    'Container Instance', 'Software System Instance', 'Group',
    'Deployment Group']);
  const people = elements.filter(e => e.type === 'Person').map(e => elementToJson(e));
  const customElements = elements
    .filter(e => e.type === 'Custom Element' || !KNOWN_TYPES.has(e.type))
    .map(e => elementToJson(e));

  const viewJson = (view, index) => {
    const resolved = view.type === 'image' ? { elements: [], relationships: [] }
      : resolveView(workspace, view);
    const positions = view.elementPositions || {};
    const json = {
      key: view.key,
      order: view.order !== undefined ? view.order : index + 1,
      title: view.title || '',
      description: view.description || '',
      elements: resolved.elements
        .filter(e => elementJsonId.has(e.id))
        .map(e => {
          const pos = positions[e.id] || {};
          return {
            id: elementJsonId.get(e.id),
            x: pos.x !== undefined ? pos.x : (e.x !== undefined ? e.x : 0),
            y: pos.y !== undefined ? pos.y : (e.y !== undefined ? e.y : 0),
          };
        }),
      relationships: view.type === 'dynamic'
        ? resolved.relationships
          .filter(r => relJsonId.has(r.id))
          .map(r => {
            const relView = { id: relJsonId.get(r.id) };
            if (r.order !== undefined && r.order !== null && r.order !== '') relView.order = String(r.order);
            if (r.description) relView.description = r.description;
            if (r.response) relView.response = true;
            if (r.url) relView.url = r.url;
            if (r.vertices) relView.vertices = r.vertices;
            if (r.routing) relView.routing = r.routing;
            if (r.jump !== undefined) relView.jump = r.jump;
            if (r.position !== undefined) relView.position = r.position;
            if (r.properties && Object.keys(r.properties).length) relView.properties = r.properties;
            return relView;
          })
        : resolved.relationships
          .filter(r => relJsonId.has(r.id))
          .map(r => {
            const relView = { id: relJsonId.get(r.id) };
            const stored = (view.relationshipViews || {})[r.id] || {};
            if (stored.description) relView.description = stored.description;
            if (stored.url) relView.url = stored.url;
            if (stored.vertices) relView.vertices = stored.vertices;
            if (stored.routing) relView.routing = stored.routing;
            if (stored.jump !== undefined) relView.jump = stored.jump;
            if (stored.position !== undefined) relView.position = stored.position;
            if (stored.properties && Object.keys(stored.properties).length) {
              relView.properties = stored.properties;
            }
            return relView;
          }),
    };
    if (view.autoLayout) {
      const directionKey = String(view.autoLayout.direction || 'lr').toLowerCase();
      json.automaticLayout = {
        implementation: view.autoLayout.implementation || 'Graphviz',
        rankDirection: Object.prototype.hasOwnProperty.call(RANK_DIRECTIONS, directionKey)
          ? RANK_DIRECTIONS[directionKey] : 'LeftRight',
        rankSeparation: view.autoLayout.rankSeparation !== undefined ? view.autoLayout.rankSeparation : 300,
        nodeSeparation: view.autoLayout.nodeSeparation !== undefined ? view.autoLayout.nodeSeparation : 300,
        edgeSeparation: view.autoLayout.edgeSeparation !== undefined ? view.autoLayout.edgeSeparation : 300,
        vertices: view.autoLayout.vertices !== undefined ? view.autoLayout.vertices : true,
      };
    }
    if (view.scopeId && elementJsonId.has(view.scopeId)) {
      const scopeField = view.type === 'component' ? 'containerId'
        : (view.type === 'dynamic' || view.type === 'image' || view.type === 'custom') ? 'elementId'
        : 'softwareSystemId';
      json[scopeField] = numericId(view.scopeId);
      if (view.type === 'dynamic') {
        const scopeEl = byId.get(view.scopeId);
        if (scopeEl && scopeEl.type === 'Container') json.containerId = numericId(view.scopeId);
        if (scopeEl && scopeEl.type === 'Software System') {
          json.softwareSystemId = numericId(view.scopeId);
        }
      }
    }
    if (view.environment) json.environment = view.environment;
    if (view.deploymentEnvironment) json.deploymentEnvironment = view.deploymentEnvironment;
    if (view.externalBoundariesVisible !== undefined) {
      json.externalBoundariesVisible = view.externalBoundariesVisible;
    }
    if (view.paperSize) json.paperSize = view.paperSize;
    if (view.dimensions) json.dimensions = view.dimensions;
    if (view.animation && view.animation.length) {
      json.animations = view.animation.map((step, i) => {
        const ids = Array.isArray(step) ? step : step.elements || [];
        const relIds = Array.isArray(step) ? [] : step.relationships || [];
        return {
          order: (!Array.isArray(step) && step.order) || i + 1,
          elements: ids.filter(id => elementJsonId.has(id)).map(id => numericId(id)),
          relationships: relIds.filter(id => relJsonId.has(id))
            .map(id => relJsonId.get(id)),
        };
      });
    }
    if (view.type === 'filtered') {
      json.baseViewKey = view.baseViewKey;
      json.mode = String(view.filterMode || '').toLowerCase() === 'include'
        ? 'Include' : 'Exclude';
      json.tags = view.filterTags || [];
      // filtered views have no elements/relationships of their own upstream
      delete json.elements;
      delete json.relationships;
    }
    if (view.type === 'image') {
      if (view.imageSource || view.content) json.content = view.imageSource || view.content;
      if (view.contentLight) json.contentLight = view.contentLight;
      if (view.contentDark) json.contentDark = view.contentDark;
      if (view.contentType || view.imageType) json.contentType = view.contentType || view.imageType;
      delete json.elements;
      delete json.relationships;
    }
    if (view.properties && Object.keys(view.properties).length) json.properties = view.properties;
    return json;
  };
  const viewsOf = (type) => workspace.views.filter(v => v.type === type).map(viewJson);

  const configuration = {
    ...(workspace.configuration || {}),
    styles: {
      elements: (workspace.styles && workspace.styles.elements) || [],
      relationships: (workspace.styles && workspace.styles.relationships) || [],
    },
    themes: workspace.themes || [],
    branding: workspace.branding || {},
    terminology: workspace.terminology || {},
  };
  if (workspace.defaultViewKey) configuration.defaultView = workspace.defaultViewKey;
  if (workspace.viewProperties && Object.keys(workspace.viewProperties).length) {
    configuration.properties = { ...(configuration.properties || {}), ...workspace.viewProperties };
  }

  return {
    id: workspace.id || 0,
    name: workspace.name,
    description: workspace.description,
    properties: workspace.properties || {},
    configuration: workspace.workspaceConfiguration || {},
    model: {
      people,
      softwareSystems,
      customElements,
      deploymentNodes: deploymentRoots,
      properties: (workspace.model && workspace.model.properties) || {},
    },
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
      configuration,
    },
  };
}

module.exports = {
  resolveView, inspectWorkspace, toStructurizrJson, indexElements, childrenOf,
  evaluateExpression, resolveElementId, isGeneratedViewKey, groupMembers,
};
