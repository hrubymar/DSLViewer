'use strict';
/**
 * Structurizr DSL parser (Node.js reimplementation).
 *
 * Clean-room reimplementation of the main Structurizr DSL constructs,
 * based on the public DSL documentation / example workspaces and an
 * analysis of the Apache-2.0 licensed Java reference implementation
 * (https://github.com/structurizr/structurizr).
 *
 * Supported: workspace/model/views, person, softwareSystem, container,
 * component, custom element, group, deploymentEnvironment, deploymentNode,
 * infrastructureNode, containerInstance, softwareSystemInstance,
 * relationships (incl. inside element blocks), archetypes, !const/!var,
 * !include (via resolver callback), !identifiers, impliedRelationships,
 * systemLandscape/systemContext/container/component/deployment/dynamic/
 * filtered/custom/image views, include/exclude, autoLayout, animation,
 * styles (element/relationship), themes, tags/url/properties/perspectives.
 *
 * Not supported (reported as warnings): !script / inline scripts
 * (Groovy/JRuby/Kotlin in the original), !docs/!decisions importers,
 * workspace extends from a URL, component finder strategies.
 */

const ELEMENT_KEYWORDS = {
  person: 'Person',
  softwaresystem: 'Software System',
  container: 'Container',
  component: 'Component',
  element: 'Custom Element',
  customelement: 'Custom Element',
  deploymentnode: 'Deployment Node',
  infrastructurenode: 'Infrastructure Node',
  containerinstance: 'Container Instance',
  softwaresysteminstance: 'Software System Instance',
};

function tokenize(source, constants) {
  const tokens = [];
  let i = 0, line = 1;
  const push = (type, value) => tokens.push({ type, value, line });
  while (i < source.length) {
    const c = source[i];
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    // comments: # ..., // ..., /* ... */
    if (c === '#' && source[i + 1] !== '[') {
      // a leading # is a comment unless it is a colour like #08427b in styles;
      // colours only appear after a style property name, handled below by
      // checking the previous token.
      const prev = tokens[tokens.length - 1];
      const colourContext = prev && prev.type === 'ident' &&
        /^(background|color|stroke|colour)$/i.test(prev.value);
      if (!colourContext) { while (i < source.length && source[i] !== '\n') i++; continue; }
    }
    if (/^https?:\/\//i.test(source.slice(i, i + 8))) {
      let j = i;
      while (j < source.length && !/[\s{}"]/.test(source[j])) j++;
      push('ident', source.slice(i, j));
      i = j; continue;
    }
    if (c === '/' && source[i + 1] === '/') { while (i < source.length && source[i] !== '\n') i++; continue; }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      const chunk = source.slice(i, end === -1 ? source.length : end + 2);
      line += (chunk.match(/\n/g) || []).length;
      i += chunk.length; continue;
    }
    if (c === '"') {
      let j = i + 1, val = '';
      while (j < source.length && source[j] !== '"') {
        if (source[j] === '\\' && j + 1 < source.length) {
          const n = source[j + 1];
          val += n === 'n' ? '\n' : n === 't' ? '\t' : n;
          j += 2;
        } else { if (source[j] === '\n') line++; val += source[j++]; }
      }
      push('string', substitute(val, constants));
      i = j + 1; continue;
    }
    if (source.startsWith('-/>', i)) { push('noarrow', '-/>'); i += 3; continue; }
    if (source.startsWith('->', i)) { push('arrow', '->'); i += 2; continue; }
    if ('{}()=*:,'.includes(c)) { push(c, c); i++; continue; }
    if (c === '!' ) {
      let j = i + 1;
      while (j < source.length && /[A-Za-z]/.test(source[j])) j++;
      push('directive', source.slice(i, j).toLowerCase());
      i = j; continue;
    }
    // bare word / number / colour / url-ish token
    let j = i;
    while (j < source.length && !/[\s{}()=*:,"]/.test(source[j]) && !source.startsWith('->', j) && !source.startsWith('-/>', j)) j++;
    if (j === i) { i++; continue; }
    const raw = source.slice(i, j);
    push(/^-?\d+(\.\d+)?$/.test(raw) ? 'number' : 'ident', substitute(raw, constants));
    i = j;
  }
  tokens.push({ type: 'eof', value: '', line });
  return tokens;
}

function substitute(text, constants) {
  if (!constants || !text.includes('${')) return text;
  return text.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (m, name) =>
    Object.prototype.hasOwnProperty.call(constants, name) ? constants[name] : m);
}

/** Extract !const/!var before tokenizing so substitution works everywhere. */
function extractConstants(source) {
  const constants = {};
  const cleaned = source.replace(/^[ \t]*!(const|var)[ \t]+([A-Za-z0-9_.-]+)[ \t]+(?:"([^"]*)"|(\S+))[ \t]*$/gim,
    (m, kind, name, quoted, bare) => { constants[name] = quoted !== undefined ? quoted : bare; return ''; });
  return { constants, cleaned };
}

class Parser {
  constructor(source, options = {}) {
    this.constants = { ...(options.constants || {}) };
    this.tokens = tokenize(source);
    this.pos = 0;
    this.options = options;
    this.warnings = [];
    this.workspace = {
      name: 'Untitled workspace', description: '',
      model: { elements: [], relationships: [], deploymentEnvironments: [], impliedRelationships: 'unless' },
      views: [], styles: { elements: [], relationships: [] },
      themes: [], branding: {}, configuration: {}, warnings: this.warnings,
    };
    this.byId = new Map();
    this.archetypes = new Map();
    this.relationshipArchetypes = new Map();
    this.defaultArchetypes = new Map(); // element type -> archetype
    this.defaultRelationshipArchetype = null;
    this.parentStack = [];
    this.environmentAliases = new Map();
    this.nextNumericId = 1;
    this.nextRelationshipId = 1;
    this.identifierScope = 'flat';
  }

  peek(offset = 0) { return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]; }
  next() {
    const t = this.tokens[Math.min(this.pos++, this.tokens.length - 1)];
    if ((t.type === 'string' || t.type === 'ident') && t.value.includes('${')) {
      return { ...t, value: substitute(t.value, this.constants) };
    }
    return t;
  }
  atEof() { return this.peek().type === 'eof'; }
  isIdent(value, offset = 0) {
    const t = this.peek(offset);
    return t.type === 'ident' && t.value.toLowerCase() === value.toLowerCase();
  }
  expect(type) {
    const t = this.next();
    if (t.type !== type) throw new Error(`Řádek ${t.line}: očekáváno '${type}', nalezeno '${t.value || t.type}'`);
    return t;
  }
  warn(line, message) { this.warnings.push({ line, message }); }

  /** Read consecutive string arguments on the logical statement. */
  readStrings(max = 8) {
    const out = [];
    while (this.peek().type === 'string' && out.length < max) out.push(this.next().value);
    return out;
  }
  skipBlock() {
    if (this.peek().type !== '{') return;
    let depth = 0;
    do {
      const t = this.next();
      if (t.type === '{') depth++;
      else if (t.type === '}') depth--;
      else if (t.type === 'eof') break;
    } while (depth > 0);
  }
  skipLine(line) { while (!this.atEof() && this.peek().line === line && this.peek().type !== '}') this.next(); }
  skipStatement(line) {
    while (!this.atEof() && this.peek().line === line && this.peek().type !== '{' && this.peek().type !== '}') this.next();
    if (this.peek().type === '{') this.skipBlock();
  }

  parse() {
    while (!this.atEof()) {
      const t = this.peek();
      if (t.type === 'directive') { this.parseDirective(null); continue; }
      if (this.isIdent('workspace')) { this.parseWorkspace(); continue; }
      if (this.isIdent('model')) { this.next(); this.parseModelBlock(null); continue; }
      if (this.isIdent('views')) { this.next(); this.parseViewsBlock(); continue; }
      this.warn(t.line, `Přeskočen neznámý token '${t.value}'`);
      this.next();
    }
    this.resolveReferences();
    this.applyImpliedRelationships();
    return this.workspace;
  }

  parseDirective(context) {
    const d = this.next();
    if (d.value === '!const' || d.value === '!var') {
      const name = this.next().value;
      const valueTok = this.peek().line === d.line ? this.next() : null;
      const value = valueTok ? valueTok.value : '';
      if (d.value === '!const' && name in this.constants && this.constants[name] !== value) {
        this.warn(d.line, `!const ${name} už je definována, nová hodnota ignorována`);
      } else {
        this.constants[name] = value;
      }
      return;
    }
    if (d.value === '!include') {
      const arg = this.next();
      const path = arg.value;
      if (typeof this.options.includeResolver === 'function') {
        try {
          const included = this.options.includeResolver(path, d.baseDir);
          if (included) {
            this.includeDepth = (this.includeDepth || 0) + 1;
            if (this.includeDepth > 32) {
              this.includeDepth--;
              this.warn(d.line, `!include ${path}: cyklický nebo příliš hluboký include, přeskočeno`);
              return;
            }
            try { this.mergeIncluded(included, context); } finally { this.includeDepth--; }
            return;
          }
        } catch (e) { this.warn(d.line, `!include ${path}: ${e.message}`); return; }
      }
      this.warn(d.line, `!include ${path} nelze načíst (chybí resolver / soubor)`);
      return;
    }
    if (d.value === '!identifiers') {
      const v = this.next();
      this.identifierScope = (v.value || 'flat').toLowerCase();
      return;
    }
    if (d.value === '!impliedrelationships') {
      const v = this.peek().line === d.line ? this.next().value : '';
      this.workspace.model.impliedRelationships =
        /strategy/i.test(String(v)) ? 'true' : String(v).toLowerCase();
      return;
    }
    if (d.value === '!docs' || d.value === '!decisions' || d.value === '!adrs') {
      const kind = d.value === '!docs' ? 'docs' : 'decisions';
      const arg = this.peek().line === d.line ? this.next() : null;
      const type = this.peek().line === d.line && this.peek().type !== '{'
        ? this.next().value : undefined;
      const excludes = [];
      if (this.peek().type === '{') {
        this.next();
        while (!this.atEof() && this.peek().type !== '}') {
          const t = this.peek();
          if (this.isIdent('exclude')) {
            this.next();
            excludes.push(...this.readStrings(4));
          } else { this.next(); this.skipStatement(t.line); }
        }
        this.expect('}');
      }
      if (!arg) { this.warn(d.line, `${d.value} očekává cestu`); return; }
      if (typeof this.options.docsResolver !== 'function') {
        this.warn(d.line, `${d.value} ${arg.value} nelze načíst (chybí resolver)`);
        return;
      }
      try {
        const imported = this.options.docsResolver(kind, arg.value, type, d.baseDir, excludes);
        const parent = this.parentStack[this.parentStack.length - 1] || null;
        const target = parent || this.workspace;
        target.documentation = target.documentation || { sections: [], decisions: [], images: [] };
        if (kind === 'docs') target.documentation.sections.push(...imported.sections);
        else target.documentation.decisions = (target.documentation.decisions || []).concat(imported);
      } catch (e) {
        this.warn(d.line, `${d.value} ${arg.value}: ${e.message}`);
      }
      return;
    }
    if (d.value === '!components') {
      const arg = this.peek().line === d.line ? this.next() : null;
      if (this.peek().type === '{') this.skipBlock();
      const parent = this.parentStack[this.parentStack.length - 1] || null;
      if (!arg || !parent) { this.warn(d.line, '!components očekává adresář uvnitř kontejneru'); return; }
      if (typeof this.options.componentsResolver !== 'function') {
        this.warn(d.line, `!components ${arg.value} nelze načíst (chybí resolver)`); return;
      }
      try {
        const found = this.options.componentsResolver(arg.value, d.baseDir);
        const idMap = new Map();
        for (const c of found.components) {
          const el = {
            id: this.scopedId(c.id, parent), numericId: this.nextNumericId++,
            type: 'Component', name: c.name, description: c.file || '',
            technology: c.technology || '', tags: ['Element', 'Component'],
            parentId: parent.id, group: parent.group || null,
            environment: parent.environment || null, instanceOf: null,
            url: '', properties: {}, perspectives: [], line: d.line,
          };
          this.registerElement(el);
          idMap.set(c.id, el.id);
        }
        for (const r of found.relationships) {
          if (!idMap.has(r.source) || !idMap.has(r.destination)) continue;
          this.workspace.model.relationships.push({
            id: String(this.nextRelationshipId++),
            sourceId: idMap.get(r.source), destinationId: idMap.get(r.destination),
            description: r.description || 'Uses', technology: '', tags: ['Relationship'], line: d.line,
          });
        }
      } catch (e) { this.warn(d.line, `!components ${arg.value}: ${e.message}`); }
      return;
    }
    if (d.value === '!elements') { this.parseBulkElements(d); return; }
    if (d.value === '!element') {
      const ref = this.next().value;
      const parent = this.parentStack[this.parentStack.length - 1] || null;
      const element = this.resolveReference(ref, parent);
      if (!element && this.environmentAliases.has(String(ref).toLowerCase())) {
        if (this.peek().type === '{') {
          this.next();
          this.parseModelBody(null, this.environmentAliases.get(String(ref).toLowerCase()), null);
          this.expect('}');
        }
        return;
      }
      if (!element) {
        this.warn(d.line, `!element ${ref} neodpovídá žádnému prvku`);
        if (this.peek().type === '{') this.skipBlock();
        return;
      }
      if (this.peek().type === '{') {
        this.next();
        this.parseModelBody(element, element.environment, element.group);
        this.expect('}');
      }
      return;
    }
    if (d.value === '!constant') { this.skipLine(d.line); return; }
    // !script, !docs, !decisions, !plugin, ... : not portable to Node
    this.warn(d.line, `${d.value} není v Node.js verzi podporováno a bylo přeskočeno`);
    while (!this.atEof() && this.peek().line === d.line && this.peek().type !== '{' && this.peek().type !== '}') this.next();
    if (this.peek().type === '{') this.skipBlock();
  }

  /** !elements <expression> { tags ...; a -> this ...; this -> b ... } */
  parseBulkElements(directive) {
    const exprTok = this.next();
    const expr = String(exprTok.value || '');
    const actions = { tags: [], relationships: [] };
    if (this.peek().type === '{') {
      this.next();
      while (!this.atEof() && this.peek().type !== '}') {
        const t = this.peek();
        if (this.isIdent('tags') || this.isIdent('tag')) {
          this.next(); actions.tags.push(...this.readStrings(8).flatMap(splitTags)); continue;
        }
        if (t.type === 'arrow') {
          this.next(); const dest = this.next().value;
          const [description, technology] = this.readStrings(2);
          actions.relationships.push({ sourceId: 'this', destinationId: dest, description, technology });
          if (this.peek().type === '{') this.skipBlock();
          continue;
        }
        if (t.type === 'ident' && this.peek(1).type === 'arrow') {
          const source = this.next().value; this.next();
          const dest = this.next().value;
          const [description, technology] = this.readStrings(2);
          actions.relationships.push({ sourceId: source, destinationId: dest, description, technology });
          if (this.peek().type === '{') this.skipBlock();
          continue;
        }
        this.next(); this.skipStatement(t.line);
      }
      this.expect('}');
    }
    const matched = this.workspace.model.elements.filter(e => matchesExpression(e, expr, this.byId));
    if (!matched.length) this.warn(directive.line, `!elements ${expr} neodpovídá žádnému prvku`);
    for (const e of matched) {
      e.tags = [...new Set([...e.tags, ...actions.tags])];
      for (const r of actions.relationships) {
        this.workspace.model.relationships.push({
          id: String(this.nextRelationshipId++),
          sourceId: r.sourceId === 'this' ? e.id : r.sourceId,
          destinationId: r.destinationId === 'this' ? e.id : r.destinationId,
          description: r.description || '', technology: r.technology || '',
          tags: ['Relationship'], line: directive.line,
        });
      }
    }
  }

  mergeIncluded(source, context) {
    // Parse included fragments in this parser by splicing their tokens in.
    // Each fragment keeps its base directory for nested !include paths, and
    // ${variables} substitute when consumed, so a model file included
    // repeatedly with different !var values produces distinct elements.
    const fragments = Array.isArray(source) ? source
      : typeof source === 'string' ? [{ content: source }]
      : [source];
    const tokens = [];
    for (const fragment of fragments) {
      const fragmentTokens = tokenize(fragment.content).filter(t => t.type !== 'eof');
      for (const t of fragmentTokens) t.baseDir = fragment.baseDir;
      tokens.push(...fragmentTokens);
    }
    this.tokens.splice(this.pos, 0, ...tokens);
  }

  parseWorkspace() {
    this.next(); // workspace
    if (this.isIdent('extends')) {
      this.next();
      const src = this.next();
      if (typeof this.options.extendsResolver === 'function') {
        try {
          const parentWorkspace = this.options.extendsResolver(src.value, src.baseDir);
          if (parentWorkspace) mergeWorkspaces(this.workspace, parentWorkspace, this);
          else this.warn(src.line, `workspace extends ${src.value} se nepodařilo načíst`);
        } catch (e) {
          this.warn(src.line, `workspace extends ${src.value}: ${e.message}`);
        }
      } else {
        this.warn(src.line, `workspace extends ${src.value} nelze načíst (chybí resolver)`);
      }
    }
    const [name, description] = this.readStrings(2);
    if (name) this.workspace.name = name;
    if (description) this.workspace.description = description;
    if (this.peek().type !== '{') return;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (t.type === 'directive') { this.parseDirective('workspace'); continue; }
      if (this.isIdent('model')) { this.next(); this.parseModelBlock(null); continue; }
      if (this.isIdent('views')) { this.next(); this.parseViewsBlock(); continue; }
      if (this.isIdent('configuration')) { this.next(); this.parseConfiguration(); continue; }
      if (this.isIdent('name') || this.isIdent('description')) {
        const kw = this.next().value.toLowerCase();
        const [v] = this.readStrings(1);
        if (v !== undefined) this.workspace[kw] = v;
        continue;
      }
      if (this.isIdent('properties')) { this.next(); this.workspace.properties = this.parseProperties(); continue; }
      if (this.isIdent('docs') || this.isIdent('decisions')) {
        const kw = this.next();
        this.warn(kw.line, `${kw.value} (dokumentace/ADR) zatím není podporováno`);
        this.readStrings(2); this.skipBlock(); continue;
      }
      this.warn(t.line, `Ve workspace přeskočeno '${t.value}'`);
      this.next(); this.skipBlock();
    }
    this.expect('}');
  }

  parseConfiguration() {
    if (this.peek().type !== '{') return;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.next();
      if (t.type === 'ident') {
        const values = [];
        while (['string', 'ident', 'number'].includes(this.peek().type) && this.peek().line === t.line) {
          values.push(this.next().value);
        }
        this.workspace.configuration[t.value] = values.join(' ');
        this.skipBlock();
      }
    }
    this.expect('}');
  }

  parseProperties() {
    const props = {};
    if (this.peek().type !== '{') return props;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      const key = this.next();
      if (key.type === 'eof') break;
      const val = this.peek().line === key.line && ['string', 'ident', 'number'].includes(this.peek().type)
        ? this.next().value : '';
      if (key.type === 'string' || key.type === 'ident') props[key.value] = val;
    }
    this.expect('}');
    return props;
  }

  registerElement(element) {
    if (this.byId.has(element.id)) {
      // e.g. anonymous softwareSystem "A" { a = container "A" }:
      // keep both addressable instead of creating a parent cycle
      const base = element.id;
      let n = 2;
      while (this.byId.has(element.id)) element.id = `${base}_${n++}`;
      this.warn(element.line, `Duplicitní identifikátor '${base}', použito '${element.id}'`);
    }
    this.byId.set(element.id, element);
    this.workspace.model.elements.push(element);
    return element;
  }

  scopedId(identifier, parent) {
    if (identifier && parent && this.identifierScope === 'hierarchical' &&
        !identifier.includes('.')) {
      return `${parent.id}.${identifier}`;
    }
    return identifier;
  }

  autoId(name) {
    let base = (name || 'element').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'element';
    let id = base, n = 2;
    while (this.byId.has(id)) id = `${base}_${n++}`;
    return id;
  }

  /**
   * Parse a model block. `parent` is the enclosing element (or null),
   * `env` the deployment environment name (or null), `group` group name.
   */
  parseModelBlock(parent, env = null, group = null) {
    if (this.peek().type !== '{') return;
    this.next();
    this.parseModelBody(parent, env, group);
    this.expect('}');
  }

  parseModelBody(parent, env, group) {
    this.parentStack.push(parent);
    try {
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (t.type === 'directive') { this.parseDirective('model'); continue; }
      if (this.isIdent('archetypes')) { this.next(); this.parseArchetypes(); continue; }
      if (this.isIdent('group')) { this.parseGroup(parent, env); continue; }
      if (this.isIdent('deploymentenvironment')) { this.parseDeploymentEnvironment(); continue; }
      if (this.isIdent('impliedrelationships')) {
        const kw = this.next();
        const v = this.peek().line === kw.line ? this.next().value : '';
        this.workspace.model.impliedRelationships = String(v).toLowerCase();
        continue;
      }
      if (this.isIdent('enterprise')) { // legacy
        this.next(); const [name] = this.readStrings(1);
        this.workspace.model.enterprise = name || '';
        this.parseModelBlock(parent, env, group);
        continue;
      }
      // relationship starting with arrow (inside an element block)
      if (t.type === 'arrow' && parent) { this.parseRelationship(parent.id, parent); continue; }
      // relationship archetype: --https-> target
      if (t.type === 'ident' && /^--/.test(t.value) && this.peek(1).type === 'arrow' && parent) {
        const archName = this.next().value.replace(/^--/, '').toLowerCase();
        this.parseRelationship(parent.id, parent, archName); continue;
      }
      if (this.isIdent('properties') && !parent) {
        this.next(); this.workspace.properties = this.parseProperties(); continue;
      }
      if (this.isIdent('deploymentgroup')) {
        // deploymentGroup <id> inside a deployment node: assign group to parent
        this.next();
        const gid = this.peek().type === 'ident' ? this.next().value : null;
        if (parent && gid) parent.deploymentGroup = gid;
        if (this.peek().type === '{') { this.next(); this.parseModelBody(parent, env, group); this.expect('}'); }
        continue;
      }
      if (this.isIdent('instanceof')) { this.parseElement(null, parent, env, group); continue; }
      // assignment or bare element / relationship
      if (t.type === 'ident') {
        // id --archetype-> id ...
        if (this.peek(1).type === 'ident' && /^--/.test(this.peek(1).value) && this.peek(2).type === 'arrow') {
          const source = this.next().value;
          const archName = this.next().value.replace(/^--/, '').toLowerCase();
          this.parseRelationship(source, parent, archName); continue;
        }
        // id -/> id { ... }  (no-relationship: parse the inner relationships)
        if (this.peek(1).type === 'noarrow') {
          this.next(); this.next(); this.next();
          if (this.peek().type === '{') {
            this.next(); this.parseModelBody(parent, env, group); this.expect('}');
          }
          continue;
        }
        // id -> id ...
        if (this.peek(1).type === 'arrow') { this.parseRelationship(null, parent); continue; }
        // id = keyword/archetype ...
        if (this.peek(1).type === '=') { this.parseAssignment(parent, env, group); continue; }
        // bare keyword element without identifier
        const kw = t.value.toLowerCase();
        if (ELEMENT_KEYWORDS[kw] || this.archetypes.has(kw)) {
          this.parseElement(null, parent, env, group); continue;
        }
        // element property inside a block: tags/url/description/...
        if (parent && this.parseElementProperty(parent)) continue;
        this.warn(t.line, `V modelu přeskočeno '${t.value}'`);
        this.next(); this.skipStatement(t.line);
        continue;
      }
      this.next();
    }
    } finally {
      this.parentStack.pop();
    }
  }

  parseGroup(parent, env) {
    this.next(); // group
    let name = '';
    if (this.peek().type === 'string' || this.peek().type === 'ident') name = this.next().value;
    // optional second string = description (newer DSL)
    if (this.peek().type === 'string') this.next();
    this.parseModelBlock(parent, env, name);
  }

  parseDeploymentEnvironment(identifier) {
    this.next();
    const [name] = this.readStrings(1);
    const envName = name || identifier || 'Default';
    if (identifier) this.environmentAliases.set(identifier.toLowerCase(), envName);
    if (!this.workspace.model.deploymentEnvironments.includes(envName)) {
      this.workspace.model.deploymentEnvironments.push(envName);
    }
    this.parseModelBlock(null, envName, null);
  }

  parseArchetypes() {
    if (this.peek().type !== '{') return;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      // default relationship archetype: -> { ... }
      if (this.peek().type === 'arrow') {
        this.next();
        this.defaultRelationshipArchetype = this.parseArchetypeBody(
          { name: '->', tags: [], technology: '', description: '', properties: {}, perspectives: [] });
        continue;
      }
      const nameTok = this.next();
      if (nameTok.type !== 'ident') continue;
      // default element archetype: softwareSystem { ... }
      if (ELEMENT_KEYWORDS[nameTok.value.toLowerCase()] && this.peek().type === '{') {
        const arch = this.parseArchetypeBody({
          name: nameTok.value.toLowerCase(), base: nameTok.value.toLowerCase(),
          tags: [], technology: '', description: '', properties: {}, perspectives: [],
        });
        this.defaultArchetypes.set(ELEMENT_KEYWORDS[nameTok.value.toLowerCase()], arch);
        continue;
      }
      if (this.peek().type === '=') this.next();
      if (this.peek().type === 'arrow') {
        this.next();
        const relArch = { name: nameTok.value.toLowerCase(), technology: '', tags: [], description: '' };
        if (this.peek().type === '{') {
          this.next();
          while (!this.atEof() && this.peek().type !== '}') {
            const t = this.peek();
            if (this.isIdent('technology')) { this.next(); relArch.technology = this.readStrings(1)[0] || ''; continue; }
            if (this.isIdent('description')) { this.next(); relArch.description = this.readStrings(1)[0] || ''; continue; }
            if (this.isIdent('tags') || this.isIdent('tag')) { this.next(); relArch.tags.push(...this.readStrings(8).flatMap(splitTags)); continue; }
            this.next(); this.skipStatement(t.line);
          }
          this.expect('}');
        }
        this.relationshipArchetypes.set(relArch.name, relArch);
        continue;
      }
      const baseTok = this.next();
      const archetype = {
        name: nameTok.value.toLowerCase(),
        base: (baseTok.value || '').toLowerCase(),
        tags: [], technology: '', description: '', properties: {},
      };
      archetype.perspectives = [];
      this.parseArchetypeBody(archetype);
      this.archetypes.set(archetype.name, archetype);
    }
    this.expect('}');
  }

  parseArchetypeBody(archetype) {
    if (this.peek().type !== '{') return archetype;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (this.isIdent('tags') || this.isIdent('tag')) { this.next(); archetype.tags.push(...this.readStrings(8).flatMap(splitTags)); continue; }
      if (this.isIdent('technology')) { this.next(); archetype.technology = this.readStrings(1)[0] || ''; continue; }
      if (this.isIdent('description')) { this.next(); archetype.description = this.readStrings(1)[0] || ''; continue; }
      if (this.isIdent('properties')) { this.next(); Object.assign(archetype.properties, this.parseProperties()); continue; }
      if (this.isIdent('perspectives')) {
        this.next();
        if (this.peek().type === '{') {
          this.next();
          while (!this.atEof() && this.peek().type !== '}') {
            const name = this.next().value;
            const [desc, value] = this.readStrings(2);
            archetype.perspectives.push({ name, description: desc || '', value: value || '' });
          }
          this.expect('}');
        }
        continue;
      }
      if (t.type === 'arrow') { this.warn(t.line, 'Implicitní vztah v archetypu zatím není podporován'); this.skipLine(t.line); continue; }
      this.next(); this.skipStatement(t.line);
    }
    this.expect('}');
    return archetype;
  }

  parseAssignment(parent, env, group) {
    const idTok = this.next();
    this.expect('=');
    const rhs = this.peek();
    // relationship assignment: rel = a -> b "..."
    if (rhs.type === 'ident' && this.peek(1).type === 'arrow') {
      const rel = this.parseRelationship(null, parent);
      if (rel) rel.id = idTok.value;
      return;
    }
    if (this.isIdent('deploymentenvironment')) {
      this.parseDeploymentEnvironment(idTok.value); return;
    }
    if (this.isIdent('deploymentgroup')) {
      this.next();
      const [name] = this.readStrings(1);
      const el = {
        id: env ? `${env}.${idTok.value}` : idTok.value, numericId: this.nextNumericId++,
        type: 'Deployment Group', name: name || idTok.value, description: '',
        technology: '', tags: ['Element', 'Deployment Group'],
        parentId: null, group: null, environment: env, instanceOf: null,
        url: '', properties: {}, perspectives: [], line: idTok.line,
      };
      this.registerElement(el);
      if (this.peek().type === '{') { this.next(); this.parseModelBody(parent, env, group); this.expect('}'); }
      return;
    }
    if (this.isIdent('group')) { this.parseGroup(parent, env); return; }
    this.parseElement(idTok.value, parent, env, group);
  }

  parseElement(identifier, parent, env, group) {
    const kwTok = this.next();
    const kw = kwTok.value.toLowerCase();
    const archetype = this.archetypes.get(kw);
    if (archetype && archetype.base === 'group') {
      const [groupName] = this.readStrings(1);
      const el = {
        id: this.scopedId(identifier, parent) || this.autoId(groupName),
        numericId: this.nextNumericId++, type: 'Group', name: groupName || identifier || 'Group',
        description: '', technology: '', tags: ['Element', 'Group'],
        parentId: parent ? parent.id : null, group: groupName || null,
        environment: env, instanceOf: null, url: '', properties: {}, perspectives: [], line: kwTok.line,
      };
      this.registerElement(el);
      if (this.peek().type === '{') {
        this.next();
        this.parseModelBody(parent, env, groupName || group);
        this.expect('}');
      }
      return el;
    }
    if (kw === 'instanceof') {
      const targetId = this.peek().type === 'ident' ? this.next().value : null;
      const target = targetId ? this.byId.get(targetId) : null;
      const instanceType = target && target.type === 'Software System'
        ? 'Software System Instance' : 'Container Instance';
      const el = {
        id: this.scopedId(identifier, parent) || this.autoId(target ? target.name : 'instance'),
        numericId: this.nextNumericId++, type: instanceType,
        name: target ? target.name : (targetId || 'Instance'),
        description: '', technology: '', tags: ['Element', instanceType],
        parentId: parent ? parent.id : null, group: group || null,
        environment: env || (parent ? parent.environment : null),
        instanceOf: targetId, url: '', properties: {}, perspectives: [], line: kwTok.line,
      };
      this.registerElement(el);
      if (this.peek().type === '{') {
        this.next(); this.parseModelBody(el, el.environment, el.group); this.expect('}');
      }
      return el;
    }
    const type = ELEMENT_KEYWORDS[kw] || (archetype ? ELEMENT_KEYWORDS[archetype.base] : null);
    if (!type) {
      this.warn(kwTok.line, `Neznámý typ prvku '${kwTok.value}'`);
      this.skipLine(kwTok.line); this.skipBlock();
      return null;
    }
    const isInstance = type.endsWith('Instance');
    let instanceOf = null;
    if (isInstance && this.peek().type === 'ident') instanceOf = this.next().value;
    let deploymentGroup = null;
    if (isInstance && this.peek().type === 'ident' && this.peek().line === kwTok.line) {
      deploymentGroup = this.next().value;
    }
    const args = this.readStrings(6);
    const trailingTags = [];
    while (this.peek().type === 'ident' && this.peek().line === kwTok.line &&
           this.peek(1).type !== 'arrow' && this.peek(1).type !== '=') {
      trailingTags.push(this.next().value);
    }
    let instances = null;
    if (this.peek().type === 'number') instances = Number(this.next().value);

    const element = {
      id: this.scopedId(identifier, parent) || this.autoId(args[0] || instanceOf || type),
      numericId: this.nextNumericId++,
      type,
      name: args[0] || (instanceOf ? (this.byId.get(instanceOf)?.name || instanceOf) : type),
      description: '', technology: '', tags: ['Element'],
      parentId: parent ? parent.id : null,
      group: group || (parent ? parent.group : null),
      environment: env || (parent ? parent.environment : null),
      instanceOf, url: '', properties: {}, perspectives: [],
      line: kwTok.line,
    };
    if (type === 'Person') { element.description = args[1] || ''; element.tags.push('Person', ...splitTags(args[2])); }
    else if (type === 'Software System') { element.description = args[1] || ''; element.tags.push('Software System', ...splitTags(args[2])); }
    else if (type === 'Container' || type === 'Component' || type === 'Custom Element') {
      element.description = args[1] || ''; element.technology = args[2] || '';
      element.tags.push(type, ...splitTags(args[3]));
    } else if (type === 'Deployment Node' || type === 'Infrastructure Node') {
      element.description = args[1] || ''; element.technology = args[2] || '';
      element.tags.push(type, ...splitTags(args[3]));
      if (instances !== null) element.instances = instances;
      else if (args[4] !== undefined && /^\d+$/.test(args[4])) element.instances = Number(args[4]);
    } else if (isInstance) {
      element.tags.push(type, ...splitTags(args[0]));
      if (args[0]) element.name = this.byId.get(instanceOf)?.name || element.name;
    }
    const defaultArch = this.defaultArchetypes.get(type);
    if (defaultArch) {
      element.tags.push(...defaultArch.tags);
      if (!element.technology && defaultArch.technology) element.technology = defaultArch.technology;
      if (!element.description && defaultArch.description) element.description = defaultArch.description;
      Object.assign(element.properties, defaultArch.properties);
      element.perspectives.push(...(defaultArch.perspectives || []));
    }
    if (archetype) {
      element.tags.push(...archetype.tags);
      element.perspectives.push(...(archetype.perspectives || []));
      if (!element.technology && archetype.technology) element.technology = archetype.technology;
      if (!element.description && archetype.description) element.description = archetype.description;
      Object.assign(element.properties, archetype.properties);
      element.archetype = archetype.name;
    }
    element.tags.push(...trailingTags);
    element.tags = [...new Set(element.tags.filter(Boolean))];
    if (deploymentGroup) element.deploymentGroup = deploymentGroup;
    this.registerElement(element);

    if (this.peek().type === '{') {
      this.next();
      this.parseModelBody(element, element.environment, element.group);
      this.expect('}');
    }
    return element;
  }

  /** tags/url/description/technology/properties/perspectives/healthCheck/... */
  parseElementProperty(element) {
    const t = this.peek();
    const kw = t.value.toLowerCase();
    if (kw === 'tags' || kw === 'tag') { this.next(); element.tags.push(...this.readStrings(8).flatMap(splitTags)); element.tags = [...new Set(element.tags)]; return true; }
    if (kw === 'url') { this.next(); element.url = this.readStrings(1)[0] || (this.peek().line === t.line ? this.next().value : ''); return true; }
    if (kw === 'description') { this.next(); element.description = this.readStrings(1)[0] || ''; return true; }
    if (kw === 'technology') { this.next(); element.technology = this.readStrings(1)[0] || ''; return true; }
    if (kw === 'properties') { this.next(); Object.assign(element.properties, this.parseProperties()); return true; }
    if (kw === 'perspectives') {
      this.next();
      if (this.peek().type === '{') {
        this.next();
        while (!this.atEof() && this.peek().type !== '}') {
          const name = this.next().value;
          const [desc, value] = this.readStrings(2);
          element.perspectives.push({ name, description: desc || '', value: value || '' });
        }
        this.expect('}');
      }
      return true;
    }
    if (kw === 'healthcheck') {
      this.next();
      const [name, url] = this.readStrings(2);
      let interval = null;
      if (this.peek().type === 'number') interval = Number(this.next().value);
      (element.healthChecks = element.healthChecks || []).push({ name, url, interval });
      return true;
    }
    if (kw === 'docs' || kw === 'decisions') {
      this.next(); this.warn(t.line, `${kw} u prvku zatím není podporováno`);
      this.readStrings(2); this.skipBlock(); return true;
    }
    return false;
  }

  parseRelationship(sourceId, parent, archetypeName) {
    let source = sourceId;
    let line;
    if (!source) { const s = this.next(); source = s.value; line = s.line; }
    if (source === 'this' && parent) source = parent.id;
    const arrow = this.expect('arrow'); line = line || arrow.line;
    const destTok = this.next();
    let destination = destTok.value;
    if (destination === 'this' && parent) destination = parent.id;
    let [description, technology, tags] = this.readStrings(3);
    if (!tags && this.peek().type === 'ident' && this.peek().line === line &&
        this.peek(1).type !== 'arrow' && this.peek(1).type !== '=') {
      tags = this.next().value;
    }
    const relArch = archetypeName ? this.relationshipArchetypes.get(archetypeName) : null;
    if (relArch) {
      if (!description) description = relArch.description;
      if (!technology) technology = relArch.technology;
      tags = [tags, ...relArch.tags].filter(Boolean).join(',');
    }
    const rel = {
      id: String(this.nextRelationshipId++),
      sourceId: source, destinationId: destination,
      description: description || '', technology: technology || '',
      tags: ['Relationship', ...splitTags(tags)], line,
    };
    if (this.peek().type === '{') {
      this.next();
      while (!this.atEof() && this.peek().type !== '}') {
        const t = this.peek();
        if (this.isIdent('tags')) { this.next(); rel.tags.push(...this.readStrings(8).flatMap(splitTags)); continue; }
        if (this.isIdent('description')) { this.next(); rel.description = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('technology')) { this.next(); rel.technology = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('url')) { this.next(); rel.url = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('properties')) { this.next(); rel.properties = this.parseProperties(); continue; }
        if (this.isIdent('perspectives')) { this.next(); this.skipBlock(); continue; }
        this.next(); this.skipStatement(t.line);
      }
      this.expect('}');
    }
    rel.tags = [...new Set(rel.tags)];
    this.workspace.model.relationships.push(rel);
    return rel;
  }

  /** Resolve an element reference relative to the enclosing element. */
  resolveReference(ref, parent) {
    if (!ref) return null;
    const canonical = String(ref).match(/^([A-Za-z ]+):\/\/(.+)$/);
    if (canonical) {
      const type = canonical[1].trim().toLowerCase();
      const segments = canonical[2].split('/').map(x => x.trim()).filter(Boolean);
      let candidates = this.workspace.model.elements;
      let current = null;
      for (const segment of segments) {
        current = candidates.find(e =>
          e.name.toLowerCase() === segment.toLowerCase() ||
          (e.environment && e.environment.toLowerCase() === segment.toLowerCase() && !e.parentId));
        if (!current) return null;
        candidates = this.workspace.model.elements.filter(e => e.parentId === current.id);
      }
      if (current && current.type.toLowerCase() !== type &&
          !(type === 'deploymentnode' && current.type === 'Deployment Node')) {
        // environment segment matched a top node; still return the deepest match
      }
      return current;
    }
    if (this.byId.has(ref)) return this.byId.get(ref);
    let scope = parent;
    while (scope) {
      const candidate = `${scope.id}.${ref}`;
      if (this.byId.has(candidate)) return this.byId.get(candidate);
      scope = scope.parentId ? this.byId.get(scope.parentId) : null;
    }
    const matches = this.workspace.model.elements.filter(e => e.id.endsWith('.' + ref));
    return matches.length === 1 ? matches[0] : null;
  }

  /** Hierarchical DSL allows local references (d -> a inside b.c). */
  resolveReferences() {
    const resolve = (ref) => {
      if (!ref || this.byId.has(ref)) return ref;
      const suffix = '.' + ref;
      const matches = this.workspace.model.elements.filter(e => e.id.endsWith(suffix));
      return matches.length === 1 ? matches[0].id : ref;
    };
    for (const r of this.workspace.model.relationships) {
      r.sourceId = resolve(r.sourceId);
      r.destinationId = resolve(r.destinationId);
    }
    for (const e of this.workspace.model.elements) {
      if (e.instanceOf) e.instanceOf = resolve(e.instanceOf);
    }
    for (const v of this.workspace.views) {
      if (v.scopeId) v.scopeId = resolve(v.scopeId);
      v.include = v.include.map(i => i.includes('->')
        ? i.split('->').map(x => resolve(x.trim())).join('->') : resolve(i));
      v.exclude = v.exclude.map(i => resolve(i));
      for (const r of v.dynamicRelationships) {
        r.sourceId = resolve(r.sourceId);
        r.destinationId = resolve(r.destinationId);
      }
    }
  }

  applyImpliedRelationships() {
    const mode = this.workspace.model.impliedRelationships;
    if (!mode || mode === 'false' || mode === 'none') return;
    const existing = new Set(this.workspace.model.relationships.map(r => `${r.sourceId}->${r.destinationId}`));
    const ancestors = (el) => {
      const out = []; const seen = new Set([el.id]); let cur = el;
      while (cur && cur.parentId && !seen.has(cur.parentId)) {
        cur = this.byId.get(cur.parentId);
        if (cur) { out.push(cur); seen.add(cur.id); }
      }
      return out;
    };
    // implied endpoints: element + ancestors; instances imply their
    // container/system and its ancestors, not deployment-node parents
    const endpoints = (el) => {
      if (el.instanceOf && this.byId.has(el.instanceOf)) {
        const target = this.byId.get(el.instanceOf);
        return [el, target, ...ancestors(target)];
      }
      return [el, ...ancestors(el)].filter(e =>
        !['Deployment Node', 'Infrastructure Node'].includes(e.type) || e === el);
    };
    const implied = [];
    for (const rel of [...this.workspace.model.relationships]) {
      const s = this.byId.get(rel.sourceId), d = this.byId.get(rel.destinationId);
      if (!s || !d) continue;
      for (const sa of endpoints(s)) {
        for (const da of endpoints(d)) {
          if (sa.id === da.id) continue;
          const key = `${sa.id}->${da.id}`;
          if (existing.has(key)) continue;
          existing.add(key);
          implied.push({ ...rel, id: String(this.nextRelationshipId++), sourceId: sa.id, destinationId: da.id, implied: true });
        }
      }
    }
    this.workspace.model.relationships.push(...implied);
  }

  // ---------------------------------------------------------------- views
  parseViewsBlock() {
    if (this.peek().type !== '{') return;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (t.type === 'directive') { this.parseDirective('views'); continue; }
      if (t.type !== 'ident') { this.next(); continue; }
      const kw = t.value.toLowerCase();
      if (kw === 'styles') { this.next(); this.parseStyles(); continue; }
      if (kw === 'theme' || kw === 'themes') {
        this.next();
        const values = this.readStrings(8);
        if (!values.length && this.peek().line === t.line) values.push(this.next().value);
        this.workspace.themes.push(...values);
        continue;
      }
      if (kw === 'branding') {
        this.next();
        if (this.peek().type === '{') {
          this.next();
          while (!this.atEof() && this.peek().type !== '}') {
            const key = this.next();
            const [v] = this.readStrings(1);
            if (key.type === 'ident') this.workspace.branding[key.value] = v || '';
            if (this.peek().type === '{') this.skipBlock();
          }
          this.expect('}');
        }
        continue;
      }
      if (kw === 'terminology') { this.next(); this.skipBlock(); continue; }
      if (kw === 'properties') {
        this.next();
        this.workspace.viewProperties = this.parseProperties();
        continue;
      }
      if (kw === 'defaultview') {
        this.next();
        const v = this.next();
        this.workspace.defaultViewKey = v.value;
        continue;
      }
      if (['systemlandscape', 'systemcontext', 'container', 'component', 'deployment',
           'dynamic', 'filtered', 'custom', 'image', 'model'].includes(kw)) {
        this.parseView(kw); continue;
      }
      this.warn(t.line, `Ve views přeskočeno '${t.value}'`);
      this.next(); this.skipStatement(t.line);
    }
    this.expect('}');
  }

  parseView(kind) {
    const kwTok = this.next();
    const view = {
      type: kind, key: '', title: '', description: '',
      scopeId: null, environment: null, baseViewKey: null,
      filterMode: null, filterTags: [],
      include: [], exclude: [], animation: [], dynamicRelationships: [],
      autoLayout: null, line: kwTok.line,
    };
    const positional = [];
    while (['ident', 'string', 'number', '*'].includes(this.peek().type) && this.peek().line === kwTok.line) {
      positional.push(this.next().value);
    }
    if (kind === 'systemlandscape' || kind === 'custom' || kind === 'model') {
      view.key = positional[0] || kind;
      view.title = positional[1] || '';
    } else if (kind === 'filtered') {
      view.baseViewKey = positional[0] || null;
      view.filterMode = (positional[1] || 'include').toLowerCase();
      view.filterTags = splitTags(positional[2]);
      view.key = positional[3] || `filtered-${view.baseViewKey}`;
      view.title = positional[4] || '';
    } else if (kind === 'deployment') {
      view.scopeId = positional[0] && positional[0] !== '*' ? positional[0] : null;
      view.environment = positional[1]
        ? (this.environmentAliases.get(String(positional[1]).toLowerCase()) || positional[1])
        : null;
      view.key = positional[2] || `deployment-${view.environment || ''}`;
      view.title = positional[3] || '';
    } else if (kind === 'dynamic') {
      // dynamic [scope] [key] [title]
      if (positional.length >= 2 && this.byId.has(positional[0])) {
        view.scopeId = positional[0]; view.key = positional[1]; view.title = positional[2] || '';
      } else { view.key = positional[0] || 'dynamic'; view.title = positional[1] || ''; }
    } else if (kind === 'image') {
      view.scopeId = positional[0] && positional[0] !== '*' ? positional[0] : null;
      view.key = positional[1] || 'image';
      view.title = positional[2] || '';
    } else { // systemcontext / container / component
      view.scopeId = positional[0] || null;
      view.key = positional[1] || `${kind}-${view.scopeId || ''}`;
      view.title = positional[2] || '';
    }
    if (this.peek().type === '{') {
      this.next();
      this.parseViewBody(view);
      this.expect('}');
    }
    if (!view.title) view.title = defaultViewTitle(view, this.byId);
    this.workspace.views.push(view);
    return view;
  }

  parseViewBody(view) {
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (t.type === 'directive') { this.parseDirective('view'); continue; }
      // dynamic relationship: [n:] a -> b "..."
      if (view.type === 'dynamic' && (t.type === 'number' || (t.type === 'ident' && this.peek(1).type === 'arrow'))) {
        this.parseDynamicRelationship(view); continue;
      }
      if (view.type === 'dynamic' && t.type === '{') { // parallel block
        this.next();
        while (!this.atEof() && this.peek().type !== '}') this.parseDynamicRelationship(view);
        this.expect('}'); continue;
      }
      if (t.type !== 'ident') { this.next(); continue; }
      const kw = t.value.toLowerCase();
      if (kw === 'include' || kw === 'exclude') {
        this.next();
        const items = [];
        while (this.peek().line === t.line && this.peek().type !== '}' && !this.atEof() &&
               !(this.peek().type === 'ident' &&
                 ['autolayout', 'title', 'description', 'animation', 'properties'].includes(this.peek().value.toLowerCase()))) {
          const item = this.next();
          if (item.type === 'arrow') {
            const prev = items.pop();
            const dest = this.next();
            items.push(`${prev}->${dest.value}`);
          } else if (item.type !== ',') items.push(item.value);
        }
        view[kw].push(...items);
        continue;
      }
      if (kw === 'autolayout') {
        this.next();
        const direction = (this.peek().line === t.line && this.peek().type === 'ident')
          ? this.next().value.toLowerCase() : 'tb';
        const numbers = [];
        while (this.peek().type === 'number' && this.peek().line === t.line) numbers.push(Number(this.next().value));
        view.autoLayout = { direction, rankSeparation: numbers[0] || 300, nodeSeparation: numbers[1] || 300 };
        continue;
      }
      if (kw === 'title') { this.next(); view.title = this.readStrings(1)[0] || ''; continue; }
      if (kw === 'description') { this.next(); view.description = this.readStrings(1)[0] || ''; continue; }
      if (kw === 'animation') {
        this.next();
        if (this.peek().type === '{') {
          this.next();
          let currentLine = null, step = [];
          while (!this.atEof() && this.peek().type !== '}') {
            const item = this.next();
            if (item.type !== 'ident' && item.type !== 'string') continue;
            if (currentLine === null) currentLine = item.line;
            if (item.line !== currentLine) { view.animation.push(step); step = []; currentLine = item.line; }
            step.push(item.value);
          }
          if (step.length) view.animation.push(step);
          this.expect('}');
        }
        continue;
      }
      if (kw === 'properties') { this.next(); view.properties = this.parseProperties(); continue; }
      if (kw === 'plantuml' || kw === 'mermaid' || kw === 'kroki' || kw === 'image') {
        this.next();
        view.imageType = kw;
        const parts = [];
        while (this.peek().line === t.line && this.peek().type !== '}' && !this.atEof()) {
          parts.push(this.next().value);
        }
        view.imageSource = parts.join(' ');
        this.skipBlock();
        continue;
      }
      this.warn(t.line, `V pohledu ${view.key} přeskočeno '${t.value}'`);
      this.next(); this.skipStatement(t.line);
    }
  }

  parseDynamicRelationship(view) {
    let order = null;
    if (this.peek().type === 'number') {
      order = this.next().value;
      if (this.peek().type === ':') this.next();
    }
    const source = this.next().value;
    if (this.peek().type !== 'arrow') return;
    this.next();
    const destination = this.next().value;
    const [description, technology] = this.readStrings(2);
    view.dynamicRelationships.push({
      order: order || String(view.dynamicRelationships.length + 1),
      sourceId: source, destinationId: destination,
      description: description || '', technology: technology || '',
    });
    if (this.peek().type === '{') this.skipBlock();
  }

  parseStyles() {
    if (this.peek().type !== '{') return;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (this.isIdent('element') || this.isIdent('relationship')) {
        const kind = this.next().value.toLowerCase();
        const [tag] = this.readStrings(1);
        const style = { tag: tag || '' };
        if (this.peek().type === '{') {
          this.next();
          while (!this.atEof() && this.peek().type !== '}') {
            const prop = this.next();
            if (prop.type !== 'ident') continue;
            const valTok = this.peek().line === prop.line ? this.next() : null;
            if (valTok) style[prop.value] = valTok.value;
          }
          this.expect('}');
        }
        this.workspace.styles[kind === 'element' ? 'elements' : 'relationships'].push(style);
        continue;
      }
      this.next(); this.skipStatement(t.line);
    }
    this.expect('}');
  }
}

function matchesExpression(element, expr, byId) {
  const m = String(expr).match(/^element\.(\w+)==(.+)$/);
  if (m) {
    const [, field, value] = m;
    if (field === 'parent') return element.parentId === value || (element.parentId || '').endsWith('.' + value);
    if (field === 'tag') return element.tags.includes(value);
    if (field === 'type') return element.type.replace(/ /g, '') === value;
    if (field === 'technology') return element.technology === value;
    return false;
  }
  // bare identifier = a group name or an element id
  return element.group === expr || element.id === expr;
}

function splitTags(value) {
  if (!value) return [];
  return String(value).split(',').map(s => s.trim()).filter(Boolean);
}

function defaultViewTitle(view, byId) {
  const scope = view.scopeId ? byId.get(view.scopeId) : null;
  const scopeName = scope ? scope.name : '';
  switch (view.type) {
    case 'systemlandscape': return 'System Landscape';
    case 'systemcontext': return `${scopeName} - System Context`;
    case 'container': return `${scopeName} - Containers`;
    case 'component': return `${scopeName} - Components`;
    case 'deployment': return `${scopeName} - Deployment (${view.environment || ''})`;
    case 'dynamic': return scopeName ? `${scopeName} - Dynamic` : 'Dynamic';
    default: return view.key;
  }
}

function parseDsl(source, options = {}) {
  return new Parser(String(source ?? ''), options).parse();
}

/** Merge a parent workspace (workspace extends) under the child being parsed. */
function mergeWorkspaces(target, parent, parser) {
  if (!target.name || target.name === 'Untitled workspace') target.name = parent.name;
  if (!target.description) target.description = parent.description;
  const existingIds = new Set(target.model.elements.map(e => e.id));
  for (const element of parent.model.elements) {
    if (existingIds.has(element.id)) continue;
    const copy = { ...element, numericId: parser ? parser.nextNumericId++ : element.numericId };
    target.model.elements.push(copy);
    if (parser) parser.byId.set(copy.id, copy);
  }
  const relKey = r => [r.sourceId, r.destinationId, r.description, r.technology].join('|');
  const existingRels = new Set(target.model.relationships.map(relKey));
  for (const rel of parent.model.relationships) {
    if (existingRels.has(relKey(rel))) continue;
    target.model.relationships.push({ ...rel, id: parser ? String(parser.nextRelationshipId++) : rel.id });
  }
  for (const env of parent.model.deploymentEnvironments || []) {
    if (!target.model.deploymentEnvironments.includes(env)) target.model.deploymentEnvironments.push(env);
  }
  const viewKeys = new Set(target.views.map(v => v.key));
  for (const view of parent.views) if (!viewKeys.has(view.key)) target.views.push(view);
  target.styles.elements.push(...((parent.styles || {}).elements || []));
  target.styles.relationships.push(...((parent.styles || {}).relationships || []));
  target.themes.push(...(parent.themes || []));
  target.properties = target.properties || {};
  Object.assign(target.properties, parent.properties || {});
  if (!target.documentation && parent.documentation) target.documentation = parent.documentation;
}

module.exports = { parseDsl, Parser, ELEMENT_KEYWORDS, mergeWorkspaces };
