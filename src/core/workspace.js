'use strict';
const { messagesFor } = require('./messages');
/** View resolution, expression evaluation, inspection and Structurizr JSON export. */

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
  if (!byParent || byParent.__count !== workspace.model.elements.length) {
    byParent = new Map();
    for (const e of workspace.model.elements) {
      if (!byParent.has(e.parentId)) byParent.set(e.parentId, []);
      byParent.get(e.parentId).push(e);
    }
    byParent.__count = workspace.model.elements.length;
    childrenCache.set(workspace, byParent);
  }
  return byParent.get(id) || [];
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
function resolveElementId(workspace, ref) {
  if (!ref) return null;
  const byId = indexElements(workspace);
  if (byId.has(ref)) return byId.get(ref);
  const lower = String(ref).toLowerCase();
  for (const e of workspace.model.elements) if (e.id.toLowerCase() === lower) return e;
  if (workspace.identifierScope === 'hierarchical' && !String(ref).includes('.')) return null;
  const matches = workspace.model.elements.filter(e => e.id.toLowerCase().endsWith('.' + lower));
  return matches.length === 1 ? matches[0] : null;
}

function groupMembers(workspace, ref) {
  const elements = workspace.model.elements;
  const groupEl = elements.find(e => e.type === 'Group' &&
    (e.id.toLowerCase() === String(ref).toLowerCase() ||
     e.name.toLowerCase() === String(ref).toLowerCase()));
  const name = groupEl ? groupEl.name : ref;
  const sep = (workspace.model.properties || {})['structurizr.groupSeparator'] || '/';
  const members = elements.filter(e => e.type !== 'Group' && e.group &&
    (e.group === name || e.group.startsWith(name + sep) || e.group.startsWith(name + '/')));
  return members.length || groupEl ? members : null;
}

function hasAllTags(workspace, item, tags) {
  const byId = indexElements(workspace);
  return tags.every(tag => {
    if ((item.tags || []).includes(tag)) return true;
    if (item.instanceOf && byId.get(item.instanceOf)?.tags.includes(tag)) return true;
    if (item.linkedRelationshipId) {
      const linked = workspace.model.relationships.find(r => r.id === item.linkedRelationshipId);
      if (linked && linked.tags.includes(tag)) return true;
    }
    return false;
  });
}
function hasProperty(workspace, item, name, value) {
  if (item.properties && String(item.properties[name]) === value) return true;
  const byId = indexElements(workspace);
  if (item.instanceOf && byId.get(item.instanceOf)?.properties?.[name] !== undefined) {
    return String(byId.get(item.instanceOf).properties[name]) === value;
  }
  if (item.linkedRelationshipId) {
    const linked = workspace.model.relationships.find(r => r.id === item.linkedRelationshipId);
    if (linked) return String((linked.properties || {})[name]) === value;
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
  const resolveId = options.resolveId || ((ref) => resolveElementId(workspace, ref));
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
    if (el && el.type === 'Group') return groupMembers(workspace, el.name) || [];
    if (el) return [el];
    return groupMembers(workspace, ref) || [];
  }
  function relationshipsForIdentifier(ref) {
    const out = rels.filter(r => r.id === ref || r.identifier === ref);
    const ids = new Set(out.map(r => r.id));
    for (const r of rels) if (r.linkedRelationshipId && ids.has(r.linkedRelationshipId)) out.push(r);
    return out;
  }

  function leaf(raw) {
    const out = result();
    let e = String(raw).trim();
    if (!e) return out;
    if (e.startsWith('"') && e.endsWith('"')) e = e.slice(1, -1);
    const lower = e.toLowerCase();
    const addElements = (list) => list.forEach(el => { if (el) out.elements.add(el.id); });
    const addRels = (list) => list.forEach(r => { if (r) out.relationships.add(r.id); });

    if (e === '*') { addElements(elements.filter(el => el.type !== 'Group')); return out; }
    if (lower.startsWith('element==')) return leaf(e.slice('element=='.length));
    if (lower.startsWith('element!=')) {
      const inner = leaf(e.slice('element!='.length));
      addElements(elements.filter(el => el.type !== 'Group' && !inner.elements.has(el.id)));
      return out;
    }
    if (lower.startsWith('relationship==')) {
      const ref = e.slice('relationship=='.length);
      if (ref === '*') addRels(rels);
      else if (ref.includes('->')) return leaf(ref);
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
      const targets = /^(element|relationship)\./i.test(ref) || ref.includes('==')
        ? [...leaf(ref).elements].map(id => indexElements(workspace).get(id)).filter(Boolean)
        : elementsForIdentifier(ref);
      addElements(targets);
      const targetIds = new Set(targets.map(t => t.id));
      for (const r of rels) {
        if (afferent && targetIds.has(r.destinationId)) {
          const s = indexElements(workspace).get(r.sourceId); if (s) out.elements.add(s.id);
        }
        if (efferent && targetIds.has(r.sourceId)) {
          const d = indexElements(workspace).get(r.destinationId); if (d) out.elements.add(d.id);
        }
      }
      return out;
    }
    if ((m = e.match(/^element\.tag(!=|==)(.+)$/i))) {
      const tags = m[2].split(',').map(s => s.trim()).filter(Boolean);
      addElements(elements.filter(el => el.type !== 'Group' &&
        (m[1] === '==' ? hasAllTags(workspace, el, tags) : !hasAllTags(workspace, el, tags))));
      return out;
    }
    if ((m = e.match(/^relationship\.tag(!=|==)(.+)$/i))) {
      const tags = m[2].split(',').map(s => s.trim()).filter(Boolean);
      addRels(rels.filter(r => m[1] === '==' ? hasAllTags(workspace, r, tags)
        : !hasAllTags(workspace, r, tags)));
      return out;
    }
    if ((m = e.match(/^element\.type==(.+)$/i))) {
      const type = TYPE_EXPRESSIONS[m[1].trim().toLowerCase().replace(/[\s_-]/g, '')] || m[1].trim();
      addElements(elements.filter(el => el.type.toLowerCase() === type.toLowerCase()));
      return out;
    }
    if ((m = e.match(/^element\.technology(!=|==)(.+)$/i))) {
      const tech = m[2].trim();
      const byId = indexElements(workspace);
      const techOf = (el) => el.technology ||
        (el.instanceOf ? (byId.get(el.instanceOf) || {}).technology : '') || '';
      addElements(elements.filter(el =>
        ['Container', 'Component', 'Deployment Node', 'Infrastructure Node', 'Container Instance'].includes(el.type) &&
        (m[1] === '==' ? techOf(el) === tech : techOf(el) !== tech)));
      return out;
    }
    if ((m = e.match(/^element\.parent==(.+)$/i))) {
      const parents = elementsForIdentifier(m[1].trim());
      const parentIds = new Set(parents.map(p => p.id));
      // also allow a bare parent name segment (element.parent==b for a.b)
      addElements(elements.filter(el => el.parentId &&
        (parentIds.has(el.parentId) || el.parentId.endsWith('.' + m[1].trim()))));
      return out;
    }
    if ((m = e.match(/^element\.group==(.+)$/i))) {
      // upstream: exact group name only, subgroups do not leak in
      // (including a group by identifier still expands to subgroups)
      const groupName = m[1].trim();
      addElements(elements.filter(el => el.type !== 'Group' && el.group === groupName));
      return out;
    }
    if ((m = e.match(/^element\.properties\[(.+)\]==(.*)$/i))) {
      addElements(elements.filter(el => hasProperty(workspace, el, m[1], m[2])));
      return out;
    }
    if ((m = e.match(/^relationship\.properties\[(.+)\]==(.*)$/i))) {
      addRels(rels.filter(r => hasProperty(workspace, r, m[1], m[2])));
      return out;
    }
    if ((m = e.match(/^relationship\.(source|destination)==(.+)$/i))) {
      const inner = leaf(m[2].trim());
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
      if (parent) addElements(childrenOf(workspace, parent.id));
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
    const parts = text.split(/\s*&&\s*/);
    return parts.map(leaf).reduce((a, b) => intersect(a, b));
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
 * system context view becomes a system relationship).
 */
function resolveView(workspace, view, _depth = 0) {
  if (_depth > 16) throw new Error('Cyklický filtered view');
  const byId = indexElements(workspace);
  const elements = workspace.model.elements;
  const rels = workspace.model.relationships;
  const visible = new Set();
  const includedRelIds = new Set();
  const excludedRelIds = new Set();
  let boundary = null;
  let reluctant = false;

  const scope = view.scopeId ? (byId.get(view.scopeId) || resolveElementId(workspace, view.scopeId)) : null;
  if (view.type === 'container' || view.type === 'component') boundary = scope;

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
            el.environment.toLowerCase() !== String(view.environment).toLowerCase()) return false;
        if (scope && el.type === 'Software System Instance' && el.instanceOf === scope.id) return false;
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
  const descendantsOf = (el) => elements.filter(e =>
    ancestorsOf(byId, e).some(a => a.id === el.id));
  const add = (idOrEl, force = false) => {
    const el = typeof idOrEl === 'string' ? byId.get(idOrEl) : idOrEl;
    if (!el) return false;
    if (el.type === 'Group') {
      (groupMembers(workspace, el.name) || []).forEach(m => add(m, force));
      return true;
    }
    if (view.type === 'deployment' && !force) {
      // include <software system|container> expands to its instances,
      // include <deployment node> expands to everything inside it
      if (el.type === 'Software System' || el.type === 'Container') {
        const instances = elements.filter(e => e.instanceOf === el.id &&
          e.type.endsWith('Instance'));
        return instances.map(inst => add(inst)).some(Boolean);
      }
      if (el.type === 'Deployment Node') {
        if (!permitted(el)) return false;
        visible.add(el.id);
        ancestorsOf(byId, el).forEach(a => {
          if (a.type === 'Deployment Node') visible.add(a.id);
        });
        descendantsOf(el).forEach(child => add(child));
        return true;
      }
    }
    if (!force && !permitted(el)) return false;
    if (visible.has(el.id)) return true;
    if (!force) {
      if (view.type === 'deployment') {
        // a software system instance and container instances of the same
        // system are parent/child: never both (upstream check)
        const conflict = [...visible].map(id => byId.get(id)).filter(Boolean)
          .some(other => {
            if (el.type === 'Software System Instance' &&
                other.type === 'Container Instance') {
              const container = byId.get(other.instanceOf);
              return container && container.parentId === el.instanceOf;
            }
            if (el.type === 'Container Instance' &&
                other.type === 'Software System Instance') {
              const container = byId.get(el.instanceOf);
              return container && container.parentId === other.instanceOf;
            }
            return false;
          });
        if (conflict) return false;
      } else if (['systemlandscape', 'systemcontext', 'container',
                  'component', 'custom'].includes(view.type)) {
        // parent and child must not both be in a static view
        if (ancestorsOf(byId, el).some(a => visible.has(a.id))) return false;
        if (elements.some(e => visible.has(e.id) &&
            ancestorsOf(byId, e).some(a => a.id === el.id))) return false;
      }
    }
    visible.add(el.id);
    if (view.type === 'deployment') {
      ancestorsOf(byId, el).forEach(a => { if (a.type === 'Deployment Node') visible.add(a.id); });
    }
    return true;
  };
  const remove = (el) => {
    if (!el) return;
    if (view.type === 'deployment') {
      if (el.type === 'Software System' || el.type === 'Container') {
        elements.filter(e => e.instanceOf === el.id && e.type.endsWith('Instance'))
          .forEach(inst => visible.delete(inst.id));
        return;
      }
      if (el.type === 'Deployment Node') {
        visible.delete(el.id);
        descendantsOf(el).forEach(child => visible.delete(child.id));
        return;
      }
    }
    visible.delete(el.id);
  };
  const neighbours = (ids, types) => {
    const out = new Set();
    for (const r of rels) {
      if (ids.has(r.sourceId)) out.add(r.destinationId);
      if (ids.has(r.destinationId)) out.add(r.sourceId);
    }
    return [...out].map(id => byId.get(id)).filter(el => el && (!types || types.includes(el.type)));
  };

  const includeItems = view.include || [];
  const includeAll = includeItems.includes('*') || includeItems.includes('*?');
  reluctant = includeItems.includes('*?');
  const explicit = includeItems.filter(i => i !== '*' && i !== '*?');

  if (view.type === 'filtered') {
    const base = workspace.views.find(v => v.key === view.baseViewKey);
    if (base) {
      const resolved = resolveView(workspace, base, _depth + 1);
      boundary = resolved.boundary;
      const tags = view.filterTags || [];
      const mode = String(view.filterMode || 'exclude').toLowerCase();
      for (const e of resolved.elements) {
        const hasTag = tags.some(t => hasAllTags(workspace, e, [t]));
        if (mode === 'exclude' ? !hasTag : hasTag) visible.add(e.id);
      }
      const relationships = resolved.relationships.filter(r => {
        if (!visible.has(r.sourceId) || !visible.has(r.destinationId)) return false;
        const hasTag = tags.some(t => hasAllTags(workspace, r, [t]));
        return mode === 'exclude' ? !hasTag : hasTag;
      });
      return { elements: elements.filter(e => visible.has(e.id)), relationships, boundary };
    }
    return { elements: [], relationships: [], boundary: null };
  }

  if (view.type === 'dynamic') {
    const relationships = [];
    const seenOrders = new Set();
    for (const r of view.dynamicRelationships || []) {
      if (r.invalid) continue;
      const modelRel = r.relationshipId
        ? rels.find(x => x.id === r.relationshipId || x.identifier === r.relationshipId)
        : rels.find(x => x.sourceId === r.sourceId && x.destinationId === r.destinationId) ||
          rels.find(x => x.sourceId === r.destinationId && x.destinationId === r.sourceId);
      if (!modelRel && !r.relationshipId && r.sourceId) {
        // non-existent relationship: not rendered
        if (!r.fromJson) continue;
      }
      const sourceId = r.sourceId || (modelRel && modelRel.sourceId);
      const destinationId = r.destinationId || (modelRel && modelRel.destinationId);
      if (!byId.has(sourceId) || !byId.has(destinationId)) continue;
      add(sourceId, true); add(destinationId, true);
      ancestorsOf(byId, byId.get(sourceId)).forEach(a => {
        if (a.type === 'Deployment Node') visible.add(a.id);
      });
      ancestorsOf(byId, byId.get(destinationId)).forEach(a => {
        if (a.type === 'Deployment Node') visible.add(a.id);
      });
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
      seenOrders.add(r.order);
    }
    relationships.sort((a, b) => String(a.order || '').localeCompare(
      String(b.order || ''), undefined, { numeric: true }));
    return { elements: elements.filter(e => visible.has(e.id)), relationships, boundary: null };
  }

  // scope element itself: only system context shows it without include
  if (view.type === 'systemcontext' && scope) add(scope, true);

  if (includeAll) {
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
          const kids = childrenOf(workspace, scope.id);
          for (const el of neighbours(new Set(kids.map(k => k.id)))) {
            if (el.type === 'Container' && el.parentId && el.parentId !== scope.id) add(el.parentId);
            else if (['Person', 'Custom Element'].includes(el.type)) add(el);
          }
        }
        break;
      }
      case 'container':
      case 'component': {
        const kids = scope ? childrenOf(workspace, scope.id).filter(e => e.type !== 'Group') : [];
        kids.forEach(e => add(e));
        const kidIds = new Set(kids.map(k => k.id));
        for (const el of neighbours(kidIds)) {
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
          for (const c of childrenOf(workspace, scope.parentId)) {
            if (c.id !== scope.id && neighbours(kidIds).some(el => el.id === c.id)) add(c);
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
            e.environment.toLowerCase() === String(view.environment).toLowerCase()) ||
            e.type === 'Custom Element'));
        inEnv.forEach(e => add(e));
        neighbours(new Set(visible), ['Custom Element']).forEach(e => add(e));
        break;
      }
      default: break;
    }
  }
  if (view.type === 'components-auto' && !includeAll && !explicit.length) {
    elements.filter(e => e.type !== 'Group' && e.type !== 'Deployment Group')
      .forEach(e => add(e, true));
  }

  for (const item of explicit) {
    if (isExpression(item) || !resolveElementId(workspace, item)) {
      const evaluated = evaluateExpression(workspace, item);
      evaluated.elements.forEach(id => add(id));
      evaluated.relationships.forEach(id => includedRelIds.add(id));
    } else {
      add(resolveElementId(workspace, item));
    }
  }
  for (const item of view.exclude || []) {
    if (item === '*') { visible.clear(); if (view.type === 'systemcontext' && scope) add(scope, true); continue; }
    const evaluated = evaluateExpression(workspace, item);
    evaluated.relationships.forEach(id => excludedRelIds.add(id));
    evaluated.elements.forEach(id => {
      if (view.type === 'systemcontext' && scope && id === scope.id) return;
      // exclude <deployment node> removes its instances too, exclude
      // <system|container> removes their instances (upstream remove)
      remove(byId.get(id) || resolveElementId(workspace, id));
      visible.delete(id);
    });
    // plain identifier that is also a relationship identifier
    if (!evaluated.elements.size && !evaluated.relationships.size) visible.delete(item);
  }

  const visibleAncestor = (id) => {
    let cur = byId.get(id);
    while (cur) {
      if (visible.has(cur.id)) return cur.id;
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    return null;
  };
  const scopeChildIds = boundary
    ? new Set(childrenOf(workspace, boundary.id).map(e => e.id)) : null;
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
  const props = {};
  const collectProps = (obj) => {
    for (const [k, v] of Object.entries(obj || {})) props[k.toLowerCase()] = v;
  };
  collectProps(workspace.properties);
  collectProps(workspace.viewProperties);
  collectProps((workspace.configuration || {}).properties);
  if (String(props['structurizr.inspection']).toLowerCase() === 'false') return [];
  const violations = [];
  const byId = indexElements(workspace);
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
  const lowerProps = (obj) => {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) out[k.toLowerCase()] = v;
    return out;
  };
  const candidateKeys = (type) => {
    const parts = type.toLowerCase().split('.');
    const candidates = ['structurizr.inspection.' + parts.join('.')];
    for (let n = parts.length - 1; n >= 1; n--) {
      candidates.push('structurizr.inspection.' + parts.slice(0, n).join('.') + '.*');
    }
    candidates.push('structurizr.inspection.*');
    // relationship[source->destination] types only match the specific
    // type and its own wildcard (upstream truncates the rest)
    if (type.includes('.relationship[')) return candidates.slice(0, 2);
    return candidates;
  };
  const severityFromHolders = (type, holders) => {
    const candidates = candidateKeys(type);
    for (const holder of [...(holders || [])].reverse()) {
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
          REL_TYPE_NAMES[source.type] && REL_TYPE_NAMES[destination.type]) {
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
      ? workspace.model.relationships.find(x => x.id === r.linkedRelationshipId) : null;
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
    if (descriptionTypes[e.type] && !e.description) {
      push('warning', msg.noDescription(e), e.id, descriptionTypes[e.type], elementHolders(e));
    }
    if (technologyTypes[e.type] && !e.technology) {
      push('warning', msg.noTechnology(e), e.id, technologyTypes[e.type], elementHolders(e));
    }
    if (e.instanceOf && !byId.has(e.instanceOf)) {
      push('error', msg.unknownInstanceOf(e), e.id, 'model.element.instance', elementHolders(e));
    }
    if (e.type === 'Deployment Node' &&
        !workspace.model.elements.some(k => k.parentId === e.id)) {
      push('warning', msg.emptyDeploymentNode(e), e.id, 'model.deploymentnode.empty', elementHolders(e));
    }
    if (e.type === 'Software System') {
      const hasContainers = workspace.model.elements.some(k => k.parentId === e.id && k.type === 'Container');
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
    workspace.model.elements.some(k => k.parentId === s.id && k.type === 'Container') ||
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
  for (const v of workspace.views) {
    if (isGeneratedViewKey(v)) {
      push('info', msg.generatedViewKey(v), null, 'views.view.key', [workspaceProps, viewSetProps, v.properties]);
      if (!v.autoLayout && v.type !== 'filtered' && v.type !== 'image') {
        push('info', msg.manualLayout(v), null, 'views.view.layout', [workspaceProps, viewSetProps, v.properties]);
      }
    }
    if (v.type === 'filtered' || v.type === 'image') {
      if (v.type === 'filtered' && !workspace.views.some(b => b.key === v.baseViewKey)) {
        push('error', msg.filteredUnknownBase(v), null, 'views.view.filtered', [workspaceProps, viewSetProps, v.properties]);
      }
      continue;
    }
    const resolved = resolveView(workspace, v);
    resolved.elements.forEach(e => inViews.add(e.id));
    if (!resolved.elements.length) {
      push('warning', msg.emptyView(v), null, 'views.view.empty', [workspaceProps, viewSetProps, v.properties]);
    }
    if (v.scopeId && !byId.has(v.scopeId) && !resolveElementId(workspace, v.scopeId)) {
      push('error', msg.viewUnknownScope(v), null, 'views.view.scope', [workspaceProps, viewSetProps, v.properties]);
    }
  }
  for (const e of workspace.model.elements) {
    if (e.type === 'Group' || e.type === 'Deployment Group') continue;
    if (!inViews.has(e.id)) {
      push('info', msg.notInAnyView(e), e.id, 'model.element.noview', elementHolders(e));
    }
  }
  for (const style of workspace.styles.elements) {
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
  for (const sev of ['error', 'warning', 'info']) {
    workspace.properties[`structurizr.inspection.${sev}`] =
      String(violations.filter(v => v.severity === sev).length);
  }
  workspace.properties['structurizr.inspection.ignore'] =
    String(violations.filter(v => v.severity === 'ignore').length);
  return violations;
}

const RANK_DIRECTIONS = {
  tb: 'TopBottom', topbottom: 'TopBottom',
  bt: 'BottomTop', bottomtop: 'BottomTop',
  lr: 'LeftRight', leftright: 'LeftRight',
  rl: 'RightLeft', rightleft: 'RightLeft',
};

/** Export in the Structurizr JSON workspace format. Element and
 *  relationship ids are globally unique in the output. */
function toStructurizrJson(workspace) {
  const elements = workspace.model.elements;
  const byId = indexElements(workspace);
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
    if (r.linkedRelationshipId) {
      json.linkedRelationshipId = relJsonId.get(r.linkedRelationshipId) || r.linkedRelationshipId;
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
      tags: element.tags.join(','),
      relationships: workspace.model.relationships
        .filter(r => r.sourceId === element.id).map(relationshipJson),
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
  const byType = (type, parentId) => elements.filter(e =>
    e.type === type && (parentId === undefined ? !e.parentId : e.parentId === parentId) && !e.environment);
  const containerJson = (c) => ({
    ...elementToJson(c),
    components: byType('Component', c.id).map(comp => elementToJson(comp)),
  });
  const deploymentNodeJson = (node) => {
    const kids = elements.filter(e => e.parentId === node.id);
    return {
      ...elementToJson(node),
      environment: node.environment,
      children: kids.filter(k => k.type === 'Deployment Node').map(deploymentNodeJson),
      infrastructureNodes: kids.filter(k => k.type === 'Infrastructure Node').map(k => elementToJson(k)),
      containerInstances: kids.filter(k => k.type === 'Container Instance')
        .map(k => ({ ...elementToJson(k), containerId: numericId(k.instanceOf) })),
      softwareSystemInstances: kids.filter(k => k.type === 'Software System Instance')
        .map(k => ({ ...elementToJson(k), softwareSystemId: numericId(k.instanceOf) })),
    };
  };

  const viewJson = (view, index) => {
    const resolved = view.type === 'image' ? { elements: [], relationships: [] }
      : resolveView(workspace, view);
    const positions = view.elementPositions || {};
    const json = {
      key: view.key,
      order: view.order !== undefined ? view.order : index + 1,
      title: view.title || '',
      description: view.description || '',
      elements: resolved.elements.map(e => {
        const pos = positions[e.id] || {};
        return {
          id: elementJsonId.get(e.id),
          x: pos.x !== undefined ? pos.x : (e.x !== undefined ? e.x : 0),
          y: pos.y !== undefined ? pos.y : (e.y !== undefined ? e.y : 0),
        };
      }),
      relationships: view.type === 'dynamic'
        ? resolved.relationships.map(r => {
            const relView = { id: relJsonId.get(r.id) || r.id };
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
        : resolved.relationships.map(r => {
            const relView = { id: relJsonId.get(r.id) || r.id };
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
      json.automaticLayout = {
        implementation: view.autoLayout.implementation || 'Graphviz',
        rankDirection: RANK_DIRECTIONS[String(view.autoLayout.direction || 'lr').toLowerCase()] || 'LeftRight',
        rankSeparation: view.autoLayout.rankSeparation !== undefined ? view.autoLayout.rankSeparation : 300,
        nodeSeparation: view.autoLayout.nodeSeparation !== undefined ? view.autoLayout.nodeSeparation : 300,
        edgeSeparation: view.autoLayout.edgeSeparation !== undefined ? view.autoLayout.edgeSeparation : 300,
        vertices: view.autoLayout.vertices !== undefined ? view.autoLayout.vertices : true,
      };
    }
    if (view.scopeId) {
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
          elements: ids.map(id => numericId(id)),
          relationships: relIds.map(id => relJsonId.get(id) || id),
        };
      });
    }
    if (view.type === 'filtered') {
      json.baseViewKey = view.baseViewKey;
      json.mode = view.filterMode === 'include' ? 'Include' : 'Exclude';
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
      elements: workspace.styles.elements,
      relationships: workspace.styles.relationships,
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
      people: byType('Person').map(e => elementToJson(e)),
      softwareSystems: byType('Software System').map(s => ({
        ...elementToJson(s),
        containers: byType('Container', s.id).map(containerJson),
      })),
      customElements: elements.filter(e => e.type === 'Custom Element' && !e.parentId)
        .map(e => elementToJson(e)),
      deploymentNodes: elements
        .filter(e => e.type === 'Deployment Node' && !e.parentId)
        .map(deploymentNodeJson),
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
