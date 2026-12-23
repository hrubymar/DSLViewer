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

const { evaluateExpression } = require('./workspace');
const VIEW_KEYWORDS = new Set(['systemlandscape', 'systemcontext', 'container',
  'component', 'deployment', 'dynamic', 'filtered', 'custom', 'image', 'model',
  'styles', 'theme', 'themes', 'branding', 'terminology', 'properties',
  'defaultview', 'configuration']);

// Words that start a new statement; a trailing-tags / deployment-group list
// on the same line must not swallow them (e.g. `inst = containerInstance
// api deploymentGroup blue` or two element definitions on one line).
const STATEMENT_KEYWORDS = new Set([
  'group', 'deploymentgroup', 'deploymentenvironment', 'archetypes',
  'healthcheck', 'tags', 'tag', 'url', 'description', 'technology',
  'metadata', 'location', 'properties', 'perspectives', 'instances',
  'instanceof', 'enterprise', 'impliedrelationships', 'include', 'exclude',
  'default', 'defaultview', 'autolayout', 'title', 'animation', 'light',
  'dark', 'plantuml', 'mermaid', 'kroki', 'image',
  ...Object.keys(ELEMENT_KEYWORDS),
]);

function tokenize(source, constants) {
  const tokens = [];
  let i = 0, line = 1;
  const push = (type, value) => tokens.push({ type, value, line });
  while (i < source.length) {
    const c = source[i];
    // backslash at end of line: line continuation (same logical line)
    if (c === '\\' && /^[ \t]*\r?\n/.test(source.slice(i + 1))) {
      i += 1 + source.slice(i + 1).match(/^[ \t]*\r?\n/)[0].length;
      continue;
    }
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c) || c === ';') { i++; continue; }
    // comments: # ..., // ..., /* ... */
    if (c === '#' && source[i + 1] !== '[') {
      // a leading # is a comment unless it is a colour like #08427b in styles;
      // colours only appear after a style property name, handled below by
      // checking the previous token.
      const prev = tokens[tokens.length - 1];
      const colourContext = prev && prev.type === 'ident' &&
        /^(background|color|stroke|colour|strokewidth)$/i.test(prev.value);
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
    if (source.startsWith('"""', i)) {
      const end = source.indexOf('"""', i + 3);
      const raw = end === -1 ? source.slice(i + 3) : source.slice(i + 3, end);
      line += (raw.match(/\n/g) || []).length;
      push('string', substitute(dedentTextBlock(raw), constants));
      i = end === -1 ? source.length : end + 3;
      continue;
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
    if (source.startsWith('==', i) || source.startsWith('!=', i) ||
        source.startsWith('&&', i) || source.startsWith('||', i)) {
      push('op', source.slice(i, i + 2)); i += 2; continue;
    }
    if (source.startsWith('*?', i)) { push('ident', '*?'); i += 2; continue; }
    if ('{}()=*:,'.includes(c)) { push(c, c); i++; continue; }
    if (c === '!' && /[A-Za-z]/.test(source[i + 1] || '')) {
      let j = i + 1;
      while (j < source.length && /[A-Za-z]/.test(source[j])) j++;
      push('directive', source.slice(i, j).toLowerCase());
      i = j; continue;
    }
    // bare word / number / colour / url-ish token; ${...} stays inside it
    let j = i;
    while (j < source.length && !/[\s{}()=*:,;"]/.test(source[j]) &&
           !source.startsWith('->', j) && !source.startsWith('-/>', j) &&
           !source.startsWith('==', j) && !source.startsWith('!=', j) &&
           !source.startsWith('&&', j) && !source.startsWith('||', j)) {
      if (source.startsWith('${', j)) {
        const close = source.indexOf('}', j + 2);
        if (close !== -1) { j = close + 1; continue; }
      }
      j++;
    }
    if (j === i) { i++; continue; }
    const raw = source.slice(i, j);
    push(/^-?\d+(\.\d+)?$/.test(raw) ? 'number' : 'ident', substitute(raw, constants));
    i = j;
  }
  tokens.push({ type: 'eof', value: '', line });
  return tokens;
}

function dedentTextBlock(raw) {
  const lines = String(raw).replace(/\r\n/g, '\n').split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const indents = lines.filter(l => l.trim()).map(l => l.match(/^[ \t]*/)[0].length);
  const indent = indents.length ? Math.min(...indents) : 0;
  return lines.map(l => l.slice(indent)).join('\n');
}

function substitute(text, constants) {
  if (!constants || !String(text).includes('${')) return text;
  let out = String(text);
  for (let pass = 0; pass < 10 && out.includes('${'); pass++) {
    const next = out.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (m, name) =>
      Object.prototype.hasOwnProperty.call(constants, name) ? constants[name] : m);
    if (next === out) break;
    out = next;
  }
  return out;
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
    if (options.filePath) {
      const chain = [require('node:path').resolve(options.filePath)];
      for (const t of this.tokens) { t.includeDepth = 0; t.includeChain = chain; }
    }
    this.pos = 0;
    this.options = options;
    this.warnings = [];
    this.workspace = {
      name: 'Untitled workspace', description: '',
      model: { elements: [], relationships: [], deploymentEnvironments: [],
        impliedRelationships: 'unless', properties: {} },
      views: [], styles: { elements: [], relationships: [] },
      themes: [], branding: {}, configuration: {}, terminology: {},
      properties: {}, warnings: this.warnings,
    };
    this.byId = new Map();
    this.byLowerId = new Map();
    this.archetypes = new Map();
    this.relationshipArchetypes = new Map();
    this.defaultArchetypes = new Map(); // element type -> archetype
    this.defaultRelationshipArchetype = null;
    this.parentStack = [];
    this.environmentAliases = new Map(); // identifier (lower) -> env name
    this.environmentIds = new Map(); // env name (lower) -> identifier
    this.groupStack = [];
    this.envStack = [];
    this.nextId = 1; // globally unique across elements and relationships
    this.identifierScope = 'flat';
  }
  get nextNumericId() { return this.nextId; }
  set nextNumericId(v) { this.nextId = v; }
  get nextRelationshipId() { return this.nextId; }
  set nextRelationshipId(v) { this.nextId = v; }
  allocId() { return this.nextId++; }

  peek(offset = 0) {
    const t = this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
    if ((t.type === 'string' || t.type === 'ident') && t.value.includes('${')) {
      return { ...t, value: substitute(t.value, this.constants) };
    }
    return t;
  }
  next() {
    const t = this.peek();
    this.pos = Math.min(this.pos + 1, this.tokens.length - 1);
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

  /** One operand of an expression: identifier, *, or element.tag==X etc. */
  readExpressionOperand(line) {
    const t = this.peek();
    if (t.line !== line ||
        !['ident', 'string', '*', 'number'].includes(t.type)) return null;
    const value = String(this.next().value);
    if (t.type === 'ident' && this.peek().type === 'op' &&
        this.peek().line === line &&
        (this.peek().value === '==' || this.peek().value === '!=')) {
      const op = this.next().value;
      const rhsTok = this.peek();
      let rhs = rhsTok.line === line &&
        ['ident', 'string', '*', 'number'].includes(rhsTok.type)
        ? String(this.next().value) : '';
      while (this.peek().type === ',' && this.peek().line === line) {
        this.next();
        const part = this.peek();
        rhs += ',' + (part.line === line &&
          ['ident', 'string', '*', 'number'].includes(part.type)
          ? String(this.next().value) : '');
      }
      return `${value}${op}${rhs}`;
    }
    return value;
  }

  /** One include/exclude/!elements expression item from the token stream. */
  readExpressionItem(line) {
    const t = this.peek();
    if (t.line !== line || t.type === '}' || t.type === '{' || t.type === 'eof') return null;
    if (t.type === 'arrow') {
      // ->element.tag==T1, ->b, ->b-> (never swallow a closing brace)
      this.next();
      const target = this.readExpressionOperand(line);
      let item = `->${target || ''}`;
      if (this.peek().type === 'arrow' && this.peek().line === line) {
        this.next(); item += '->';
      }
      return item;
    }
    const operand = this.readExpressionOperand(line);
    if (operand !== null) {
      if (this.peek().type === 'arrow' && this.peek().line === line) {
        // a->b, element.tag==T1->, a-> (brace/eof ends the item)
        this.next();
        const dest = this.readExpressionOperand(line);
        return dest !== null ? `${operand}->${dest}` : `${operand}->`;
      }
      return operand;
    }
    this.next();
    return null;
  }
  readIncludeItems(line, stopWords = []) {
    const items = [];
    while (!this.atEof() && this.peek().line === line && this.peek().type !== '}' &&
           this.peek().type !== '{') {
      if (this.peek().type === 'ident' &&
          stopWords.includes(this.peek().value.toLowerCase())) break;
      let item = this.readExpressionItem(line);
      if (item === null) continue;
      while (this.peek().type === 'op' && this.peek().line === line &&
             (this.peek().value === '&&' || this.peek().value === '||')) {
        const op = this.next().value;
        const rhs = this.readExpressionItem(line);
        if (rhs !== null) item += ` ${op} ${rhs}`;
      }
      items.push(item);
    }
    return items;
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
    this.replicateDeploymentRelationships();
    this.applyImpliedRelationships();
    this.resolveDynamicViews();
    this.validateModel();
    // carried for workspace extends / DSL round-trip
    this.workspace.archetypes = [...this.archetypes.values()];
    this.workspace.relationshipArchetypes = [...this.relationshipArchetypes.values()];
    this.workspace.defaultArchetypes = [...this.defaultArchetypes.values()];
    this.workspace.defaultRelationshipArchetype = this.defaultRelationshipArchetype;
    this.workspace.constants = { ...this.constants };
    this.workspace.identifierScope = this.identifierScope;
    this.workspace.environmentAliases = Object.fromEntries(this.environmentAliases);
    this.workspace.environmentIds = Object.fromEntries(this.environmentIds);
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
      // The depth/chain travel with the spliced tokens: mergeIncluded only
      // inserts tokens, the nested !include is parsed later, so a counter
      // incremented around the merge would always be back at 1 (infinite
      // loop on cyclic includes).
      const depth = d.includeDepth || 0;
      if (depth >= 32) {
        this.warn(d.line, `!include ${path}: cyklický nebo příliš hluboký include, přeskočeno`);
        return;
      }
      if (typeof this.options.includeResolver === 'function') {
        try {
          const included = this.options.includeResolver(path, d.baseDir);
          if (included) {
            this.mergeIncluded(included, context, depth + 1, d.includeChain || [], d.line);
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
      this.workspace.model.impliedRelationships = normalizeImpliedMode(v);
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
    if (d.value === '!relationships') { this.parseBulkRelationships(d); return; }
    if (d.value === '!elements') { this.parseBulkElements(d); return; }
    if (d.value === '!element') {
      const ref = this.next().value;
      const parent = this.parentStack[this.parentStack.length - 1] || null;
      const element = this.resolveReference(ref, parent);
      if (!element && this.environmentAliases.has(String(ref).toLowerCase())) {
        if (this.peek().type === '{') {
          this.next();
          this.envStack.push({
            name: this.environmentAliases.get(String(ref).toLowerCase()), id: ref,
          });
          try {
            this.parseModelBody(null, this.environmentAliases.get(String(ref).toLowerCase()), null);
          } finally { this.envStack.pop(); }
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

  /** !relationships <expression> { tag/tags/url/technology/properties/perspectives } */
  parseBulkRelationships(directive) {
    const items = this.readIncludeItems(directive.line);
    const expr = items.join(' && ');
    const actions = { tags: [], properties: {}, perspectives: [] };
    if (this.peek().type === '{') {
      this.next();
      while (!this.atEof() && this.peek().type !== '}') {
        const t = this.peek();
        if (this.isIdent('tags') || this.isIdent('tag')) {
          this.next(); actions.tags.push(...this.readStrings(8).flatMap(splitTags)); continue;
        }
        if (this.isIdent('technology')) { this.next(); actions.technology = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('description')) { this.next(); actions.description = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('url')) {
          this.next();
          actions.url = this.readStrings(1)[0] ||
            (this.peek().line === t.line ? this.next().value : '');
          continue;
        }
        if (this.isIdent('properties')) { this.next(); Object.assign(actions.properties, this.parseProperties()); continue; }
        if (this.isIdent('perspectives')) {
          this.next(); actions.perspectives.push(...this.parsePerspectives()); continue;
        }
        this.next(); this.skipStatement(t.line);
      }
      this.expect('}');
    }
    const parent = this.parentStack[this.parentStack.length - 1] || null;
    const evaluated = evaluateExpression(this.workspace, expr, {
      resolveId: (ref) => this.resolveReference(ref, parent),
    });
    const matched = this.workspace.model.relationships
      .filter(r => evaluated.relationships.has(r.id));
    if (!matched.length) {
      this.warn(directive.line, `!relationships ${expr} neodpovídá žádnému vztahu`);
    }
    for (const r of matched) {
      r.tags = [...new Set([...r.tags, ...actions.tags])];
      if (actions.technology !== undefined) r.technology = actions.technology;
      if (actions.description !== undefined) r.description = actions.description;
      if (actions.url !== undefined) r.url = actions.url;
      r.properties = { ...(r.properties || {}), ...actions.properties };
      r.perspectives = [...(r.perspectives || []), ...actions.perspectives];
    }
  }

  /** !elements <expression> { tags/description/...; a -> this ... } */
  parseBulkElements(directive) {
    const items = this.readIncludeItems(directive.line);
    const expr = items.join(' && ');
    const parent = this.parentStack[this.parentStack.length - 1] || null;
    const actions = { tags: [], relationships: [], properties: {}, perspectives: [] };
    if (this.peek().type === '{') {
      this.next();
      while (!this.atEof() && this.peek().type !== '}') {
        const t = this.peek();
        if (this.isIdent('tags') || this.isIdent('tag')) {
          this.next(); actions.tags.push(...this.readStrings(8).flatMap(splitTags)); continue;
        }
        if (this.isIdent('description')) { this.next(); actions.description = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('technology')) { this.next(); actions.technology = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('url')) {
          this.next();
          actions.url = this.readStrings(1)[0] ||
            (this.peek().line === t.line ? this.next().value : '');
          continue;
        }
        if (this.isIdent('metadata')) { this.next(); actions.metadata = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('properties')) { this.next(); Object.assign(actions.properties, this.parseProperties()); continue; }
        if (this.isIdent('perspectives')) {
          this.next();
          actions.perspectives.push(...this.parsePerspectives());
          continue;
        }
        // relationships: -> this, this -> b, a -> this, with optional archetype
        let source = null, archetypeName = null;
        if (t.type === 'arrow') { source = 'this'; }
        else if (t.type === 'ident' && /^--/.test(t.value) && this.peek(1).type === 'arrow') {
          archetypeName = this.next().value.replace(/^--/, '').toLowerCase(); source = 'this';
        } else if (t.type === 'ident' && this.peek(1).type === 'arrow') {
          source = this.next().value;
        } else if (t.type === 'ident' && this.peek(1).type === 'ident' &&
                   /^--/.test(this.peek(1).value) && this.peek(2).type === 'arrow') {
          source = this.next().value;
          archetypeName = this.next().value.replace(/^--/, '').toLowerCase();
        }
        if (source !== null) {
          this.expect('arrow');
          const dest = this.next().value;
          const [description, technology, tags] = this.readStrings(3);
          const rel = { sourceId: source, destinationId: dest, description, technology,
            tags: splitTags(tags), archetypeName };
          if (this.peek().type === '{') {
            this.next();
            while (!this.atEof() && this.peek().type !== '}') {
              const bt = this.peek();
              if (this.isIdent('tags')) { this.next(); rel.tags.push(...this.readStrings(8).flatMap(splitTags)); continue; }
              if (this.isIdent('description')) { this.next(); rel.description = this.readStrings(1)[0] || ''; continue; }
              if (this.isIdent('technology')) { this.next(); rel.technology = this.readStrings(1)[0] || ''; continue; }
              if (this.isIdent('url')) { this.next(); rel.url = this.readStrings(1)[0] || ''; continue; }
              if (this.isIdent('properties')) { this.next(); rel.properties = this.parseProperties(); continue; }
              this.next(); this.skipStatement(bt.line);
            }
            this.expect('}');
          }
          actions.relationships.push(rel);
          continue;
        }
        this.next(); this.skipStatement(t.line);
      }
      this.expect('}');
    }
    const evaluated = evaluateExpression(this.workspace, expr, {
      resolveId: (ref) => this.resolveReference(ref, parent),
    });
    const matched = this.workspace.model.elements.filter(e => evaluated.elements.has(e.id));
    if (!matched.length) this.warn(directive.line, `!elements ${expr} neodpovídá žádnému prvku`);
    for (const e of matched) {
      e.tags = [...new Set([...e.tags, ...actions.tags])];
      if (actions.description !== undefined) e.description = actions.description;
      if (actions.technology !== undefined) e.technology = actions.technology;
      if (actions.url !== undefined) e.url = actions.url;
      if (actions.metadata !== undefined) e.metadata = actions.metadata;
      Object.assign(e.properties, actions.properties);
      e.perspectives.push(...actions.perspectives);
      for (const r of actions.relationships) {
        this.addRelationship({
          sourceId: r.sourceId === 'this' ? e.id : r.sourceId,
          destinationId: r.destinationId === 'this' ? e.id : r.destinationId,
          description: r.description || '', technology: r.technology || '',
          tags: ['Relationship', ...r.tags], url: r.url, properties: r.properties,
          archetypeName: r.archetypeName, line: directive.line,
          contextId: parent ? parent.id : null,
        });
      }
    }
  }

  mergeIncluded(source, context, depth = 1, chain = [], line = 0) {
    // Parse included fragments in this parser by splicing their tokens in.
    // Each fragment keeps its base directory for nested !include paths, and
    // ${variables} substitute when consumed, so a model file included
    // repeatedly with different !var values produces distinct elements.
    // Tokens carry the include depth and the ancestor file chain so cyclic
    // includes terminate with a warning instead of looping forever; the
    // same file included again as a sibling (different !var) is fine
    // because the chain only contains ancestors.
    const fragments = Array.isArray(source) ? source
      : typeof source === 'string' ? [{ content: source }]
      : [source];
    const tokens = [];
    for (const fragment of fragments) {
      const fileKey = fragment.filePath
        ? require('node:path').resolve(fragment.filePath) : null;
      if (fileKey && chain.includes(fileKey)) {
        this.warn(line, `!include: cyklický include ${fragment.filePath}, přeskočeno`);
        continue;
      }
      const fragmentChain = fileKey ? [...chain, fileKey] : chain;
      const fragmentTokens = tokenize(fragment.content).filter(t => t.type !== 'eof');
      for (const t of fragmentTokens) {
        t.baseDir = fragment.baseDir;
        t.includeDepth = depth;
        t.includeChain = fragmentChain;
      }
      tokens.push(...fragmentTokens);
    }
    this.tokens.splice(this.pos, 0, ...tokens);
  }

  parseWorkspace() {
    this.next(); // workspace
    const [preName, preDescription] = this.readStrings(2);
    if (preName) this.workspace.name = preName;
    if (preDescription) this.workspace.description = preDescription;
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

  /**
   * perspectives {
   *   "Name" "Description" ["Value"]        (also unquoted: name value)
   *   perspective "Name" { value "..." description "..." url "..." }
   * }
   * Assumes the `perspectives` keyword was already consumed.
   */
  parsePerspectives() {
    const out = [];
    if (this.peek().type !== '{') return out;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      if (this.isIdent('perspective')) {
        this.next();
        const nameTok = this.next();
        const perspective = { name: nameTok.value, description: '', value: '' };
        if (this.peek().type === '{') {
          this.next();
          while (!this.atEof() && this.peek().type !== '}') {
            const t = this.peek();
            if (t.type === 'ident' &&
                ['value', 'description', 'url'].includes(t.value.toLowerCase())) {
              this.next();
              const v = this.peek().line === t.line &&
                ['string', 'ident', 'number'].includes(this.peek().type)
                ? String(this.next().value) : '';
              perspective[t.value.toLowerCase()] = v;
            } else {
              this.next(); this.skipStatement(t.line);
            }
          }
          this.expect('}');
        } else {
          const [desc, value] = this.readStrings(2);
          perspective.description = desc || '';
          perspective.value = value || '';
        }
        out.push(perspective);
        continue;
      }
      const nameTok = this.next();
      if (!['string', 'ident', 'number'].includes(nameTok.type)) continue;
      const args = [];
      while (args.length < 2 && this.peek().line === nameTok.line &&
             ['string', 'ident', 'number'].includes(this.peek().type)) {
        args.push(String(this.next().value));
      }
      out.push({ name: nameTok.value, description: args[0] || '', value: args[1] || '' });
    }
    this.expect('}');
    return out;
  }

  registerElement(element) {
    // Internal layout ids (__boundary__, __dummy_N) must not collide with
    // user identifiers: rename the element but keep the original id as a
    // resolvable alias so references in the DSL still bind to it.
    let alias = null;
    if (/^__boundary__$/i.test(element.id) || /^__dummy_\d+$/i.test(element.id)) {
      alias = element.id;
      element.id = `${alias}_element`;
      this.warn(element.line,
        `Identifikátor '${alias}' je rezervovaný pro layout, použito '${element.id}'`);
    }
    if (this.byLowerId.has(element.id.toLowerCase())) {
      const base = element.id;
      let n = 2;
      while (this.byLowerId.has(element.id.toLowerCase())) element.id = `${base}_${n++}`;
      this.warn(element.line, `Duplicitní identifikátor '${base}', použito '${element.id}'`);
    }
    this.byId.set(element.id, element);
    this.byLowerId.set(element.id.toLowerCase(), element);
    if (alias && !this.byLowerId.has(alias.toLowerCase())) {
      this.byLowerId.set(alias.toLowerCase(), element);
    }
    this.workspace.model.elements.push(element);
    return element;
  }

  scopedId(identifier, parent, envId) {
    if (identifier && this.identifierScope === 'hierarchical' &&
        !identifier.includes('.')) {
      const prefix = parent ? parent.id : envId;
      if (prefix) return `${prefix}.${identifier}`;
    }
    return identifier;
  }

  autoId(name, parent, envId) {
    let base = (name || 'element').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'element';
    if (this.identifierScope === 'hierarchical') {
      const prefix = parent ? parent.id : envId;
      if (prefix) base = `${prefix}.${base}`;
    }
    let id = base, n = 2;
    while (this.byLowerId.has(id.toLowerCase())) id = `${base}_${n++}`;
    return id;
  }

  /** Resolve an element archetype chain (springBoot = application = container). */
  resolveArchetype(name, seen = new Set()) {
    if (!name || seen.has(name)) return null;
    seen.add(name);
    const arch = this.archetypes.get(name);
    if (!arch) return null;
    const baseArch = arch.base && !ELEMENT_KEYWORDS[arch.base] && arch.base !== 'group'
      ? this.resolveArchetype(arch.base, seen) : null;
    const merged = {
      name: arch.name,
      base: baseArch ? baseArch.base : arch.base,
      tags: [...new Set([...(baseArch ? baseArch.tags : []), ...arch.tags])],
      technology: arch.technology || (baseArch ? baseArch.technology : ''),
      description: arch.description || (baseArch ? baseArch.description : ''),
      metadata: arch.metadata || (baseArch ? baseArch.metadata : ''),
      properties: { ...(baseArch ? baseArch.properties : {}), ...arch.properties },
      perspectives: [...(baseArch ? baseArch.perspectives : []), ...(arch.perspectives || [])],
      relationships: [...(baseArch ? baseArch.relationships || [] : []),
        ...(arch.relationships || [])],
    };
    return merged;
  }

  resolveRelationshipArchetype(name, seen = new Set()) {
    if (!name || seen.has(name)) return null;
    seen.add(name);
    const arch = this.relationshipArchetypes.get(name);
    if (!arch) return null;
    const baseArch = arch.base ? this.resolveRelationshipArchetype(arch.base, seen) : null;
    return {
      name: arch.name,
      base: arch.base || null,
      interactionStyle: arch.interactionStyle || (baseArch ? baseArch.interactionStyle : null),
      tags: [...new Set([...(baseArch ? baseArch.tags : []), ...arch.tags])],
      technology: arch.technology || (baseArch ? baseArch.technology : ''),
      description: arch.description || (baseArch ? baseArch.description : ''),
      url: arch.url || (baseArch ? baseArch.url : ''),
      properties: { ...(baseArch ? baseArch.properties : {}), ...(arch.properties || {}) },
      perspectives: [...(baseArch ? baseArch.perspectives : []), ...(arch.perspectives || [])],
    };
  }

  addRelationship(rel) {
    const arch = rel.archetypeName
      ? this.resolveRelationshipArchetype(rel.archetypeName) : null;
    const def = this.defaultRelationshipArchetype;
    const explicit = {
      description: rel.description, technology: rel.technology, url: rel.url,
    };
    const applyArch = (a) => {
      if (!a) return;
      // specific archetype overrides the default; explicit values win
      if (!explicit.description && a.description) rel.description = a.description;
      if (!explicit.technology && a.technology) rel.technology = a.technology;
      if (!explicit.url && a.url) rel.url = a.url;
      if (a.interactionStyle) rel.interactionStyle = a.interactionStyle;
      rel.tags = [...new Set([...(rel.tags || ['Relationship']), ...(a.tags || [])])];
      rel.properties = { ...(a.properties || {}), ...(rel.properties || {}) };
      rel.perspectives = [...(a.perspectives || []), ...(rel.perspectives || [])];
    };
    applyArch(def);
    applyArch(arch);
    if (rel.archetypeName && !arch &&
        /^(sync|async|synchronous|asynchronous)$/i.test(rel.archetypeName)) {
      rel.interactionStyle = /^async/i.test(rel.archetypeName) ? 'Asynchronous' : 'Synchronous';
    }
    delete rel.archetypeName;
    rel.id = String(this.allocId());
    rel.description = rel.description || '';
    rel.technology = rel.technology || '';
    rel.tags = [...new Set(rel.tags && rel.tags.length ? rel.tags : ['Relationship'])];
    if (!rel.tags.includes('Relationship')) rel.tags.unshift('Relationship');
    rel.properties = rel.properties || {};
    rel.perspectives = rel.perspectives || [];
    rel.impliedMode = this.workspace.model.impliedRelationships;
    this.workspace.model.relationships.push(rel);
    return rel;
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
      if (this.isIdent('group')) { this.parseGroup(parent, env, group); continue; }
      if (this.isIdent('deploymentenvironment')) { this.parseDeploymentEnvironment(); continue; }
      if (this.isIdent('impliedrelationships')) {
        const kw = this.next();
        const v = this.peek().line === kw.line ? this.next().value : '';
        this.workspace.model.impliedRelationships = normalizeImpliedMode(v);
        continue;
      }
      if (this.isIdent('enterprise')) { // legacy
        this.next(); const [name] = this.readStrings(1);
        this.workspace.model.enterprise = name || '';
        this.parseModelBlock(parent, env, group);
        continue;
      }
      // relationship starting with arrow (inside an element block)
      if (t.type === 'arrow' && parent) { this.parseRelationship(parent.id, parent, null, env); continue; }
      // relationship archetype: --https-> target
      if (t.type === 'ident' && /^--/.test(t.value) && this.peek(1).type === 'arrow' && parent) {
        const archName = this.next().value.replace(/^--/, '').toLowerCase();
        this.parseRelationship(parent.id, parent, archName, env); continue;
      }
      if (this.isIdent('properties') && !parent) {
        this.next();
        const props = this.parseProperties();
        Object.assign(this.workspace.model.properties, props);
        continue;
      }
      if (this.isIdent('deploymentgroup')) {
        // deploymentGroup <id>[,<id>] inside a deployment node: inherited
        // by instances created inside it
        const kw = this.next();
        const gids = [];
        while (this.peek().line === kw.line &&
               (this.peek().type === 'ident' || this.peek().type === 'string' ||
                this.peek().type === ',')) {
          // stop before the next statement on the same line
          if (this.peek().type === 'ident' &&
              (this.peek(1).type === '=' || this.peek(1).type === 'arrow' ||
               (gids.length && STATEMENT_KEYWORDS.has(this.peek().value.toLowerCase())))) break;
          const tok = this.next();
          if (tok.type === 'ident' || tok.type === 'string') {
            gids.push(...splitTags(tok.value));
          }
        }
        if (parent && gids.length) {
          parent.deploymentGroups = [...new Set([...(parent.deploymentGroups || []), ...gids])];
          parent.deploymentGroup = parent.deploymentGroups[0];
        }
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
          this.parseRelationship(source, parent, archName, env); continue;
        }
        // id -/> id { ... }  (no-relationship: parse the inner relationships)
        if (this.peek(1).type === 'noarrow') {
          this.next(); this.next(); this.next();
          if (this.peek().type === '{') {
            this.next(); this.parseModelBody(parent, env, group); this.expect('}');
          }
          continue;
        }
        // id -> id ... (also id--archetype-> id without spaces)
        if (this.peek(1).type === 'arrow') {
          const m = t.value.match(/^(.+?)--([A-Za-z][\w-]*)$/);
          if (m && !t.value.startsWith('--')) {
            this.next();
            this.parseRelationship(m[1], parent, m[2].toLowerCase(), env);
          } else {
            this.parseRelationship(null, parent, null, env);
          }
          continue;
        }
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

  currentEnvId() {
    const top = this.envStack[this.envStack.length - 1];
    return top ? top.id : null;
  }
  groupSeparator() {
    return this.workspace.model.properties['structurizr.groupSeparator'] || '/';
  }

  parseGroup(parent, env, group, identifier) {
    this.next(); // group
    let name = '';
    if (this.peek().type === 'string' || this.peek().type === 'ident') name = this.next().value;
    let description = '';
    if (this.peek().type === 'string') description = this.next().value;
    const path = group ? group + this.groupSeparator() + name : name;
    if (identifier) {
      const el = {
        id: this.scopedId(identifier, parent, this.currentEnvId()),
        numericId: this.allocId(), type: 'Group', name: path, groupName: name,
        description, technology: '', tags: ['Element', 'Group'],
        parentId: parent ? parent.id : null, group: path,
        environment: env, instanceOf: null, url: '', properties: {},
        perspectives: [], line: this.peek().line,
      };
      this.registerElement(el);
    }
    this.parseModelBlock(parent, env, path);
  }

  parseDeploymentEnvironment(identifier) {
    this.next();
    const [name] = this.readStrings(1);
    const envName = name || identifier || 'Default';
    const envId = identifier ||
      envName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (identifier) this.environmentAliases.set(identifier.toLowerCase(), envName);
    this.environmentAliases.set(envId.toLowerCase(), envName);
    this.environmentIds.set(envName.toLowerCase(), envId);
    if (!this.workspace.model.deploymentEnvironments.includes(envName)) {
      this.workspace.model.deploymentEnvironments.push(envName);
    }
    this.envStack.push({ name: envName, id: envId });
    try {
      this.parseModelBlock(null, envName, null);
    } finally {
      this.envStack.pop();
    }
  }

  parseArchetypes() {
    if (this.peek().type !== '{') return;
    this.next();
    const blank = (name, base) => ({
      name, base: base || '', tags: [], technology: '', description: '',
      metadata: '', url: '', properties: {}, perspectives: [], relationships: [],
    });
    while (!this.atEof() && this.peek().type !== '}') {
      // default relationship archetype: -> { ... }
      if (this.peek().type === 'arrow') {
        this.next();
        this.defaultRelationshipArchetype = this.parseArchetypeBody(blank('->'));
        continue;
      }
      const nameTok = this.next();
      if (nameTok.type !== 'ident') continue;
      // default element archetype: softwareSystem { ... }
      if (ELEMENT_KEYWORDS[nameTok.value.toLowerCase()] && this.peek().type === '{') {
        const arch = this.parseArchetypeBody(
          blank(nameTok.value.toLowerCase(), nameTok.value.toLowerCase()));
        this.defaultArchetypes.set(ELEMENT_KEYWORDS[nameTok.value.toLowerCase()], arch);
        continue;
      }
      if (this.peek().type === '=') this.next();
      // relationship archetype: name = -> {} | name = --base-> {} | name = --sync-> {}
      if (this.peek().type === 'arrow' ||
          (this.peek().type === 'ident' && /^--/.test(this.peek().value) &&
           this.peek(1).type === 'arrow')) {
        let base = null, interactionStyle = null;
        if (this.peek().type === 'ident') {
          const baseName = this.next().value.replace(/^--/, '').toLowerCase();
          if (/^(sync|synchronous)$/.test(baseName)) interactionStyle = 'Synchronous';
          else if (/^(async|asynchronous)$/.test(baseName)) interactionStyle = 'Asynchronous';
          else base = baseName;
        }
        this.expect('arrow');
        const relArch = blank(nameTok.value.toLowerCase(), base || '');
        relArch.base = base;
        relArch.interactionStyle = interactionStyle;
        this.parseArchetypeBody(relArch);
        this.relationshipArchetypes.set(relArch.name, relArch);
        continue;
      }
      const baseTok = this.next();
      const archetype = blank(nameTok.value.toLowerCase(),
        (baseTok.value || '').toLowerCase());
      this.parseArchetypeBody(archetype);
      this.archetypes.set(archetype.name, archetype);
    }
    this.expect('}');
  }

  parseArchetypeBody(archetype) {
    archetype.tags = archetype.tags || [];
    archetype.properties = archetype.properties || {};
    archetype.perspectives = archetype.perspectives || [];
    archetype.relationships = archetype.relationships || [];
    if (this.peek().type !== '{') return archetype;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (this.isIdent('tags') || this.isIdent('tag')) { this.next(); archetype.tags.push(...this.readStrings(8).flatMap(splitTags)); continue; }
      if (this.isIdent('technology')) { this.next(); archetype.technology = this.readStrings(1)[0] || ''; continue; }
      if (this.isIdent('description')) { this.next(); archetype.description = this.readStrings(1)[0] || ''; continue; }
      if (this.isIdent('metadata')) { this.next(); archetype.metadata = this.readStrings(1)[0] || ''; continue; }
      if (this.isIdent('url')) {
        this.next();
        archetype.url = this.readStrings(1)[0] ||
          (this.peek().line === t.line ? this.next().value : '');
        continue;
      }
      if (this.isIdent('properties')) { this.next(); Object.assign(archetype.properties, this.parseProperties()); continue; }
      if (this.isIdent('perspectives')) {
        this.next();
        archetype.perspectives.push(...this.parsePerspectives());
        continue;
      }
      // implicit relationship: -> dest "..." | --arch-> dest "..."
      if (t.type === 'arrow' ||
          (t.type === 'ident' && /^--/.test(t.value) && this.peek(1).type === 'arrow')) {
        let archetypeName = null;
        if (t.type === 'ident') archetypeName = this.next().value.replace(/^--/, '').toLowerCase();
        this.expect('arrow');
        const destinationId = this.next().value;
        const [description, technology, tags] = this.readStrings(3);
        archetype.relationships.push({
          destinationId, description: description || '', technology: technology || '',
          tags: splitTags(tags), archetypeName, line: t.line,
        });
        if (this.peek().type === '{') this.skipBlock();
        continue;
      }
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
    if (rhs.type === 'ident' && (this.peek(1).type === 'arrow' ||
        (this.peek(1).type === 'ident' && /^--/.test(this.peek(1).value) &&
         this.peek(2).type === 'arrow'))) {
      let rel;
      if (this.peek(1).type === 'arrow') {
        rel = this.parseRelationship(null, parent, null, env);
      } else {
        const source = this.next().value;
        const archName = this.next().value.replace(/^--/, '').toLowerCase();
        rel = this.parseRelationship(source, parent, archName, env);
      }
      if (rel) rel.identifier = idTok.value;
      return;
    }
    if (this.isIdent('deploymentenvironment')) {
      this.parseDeploymentEnvironment(idTok.value); return;
    }
    if (this.isIdent('deploymentgroup')) {
      this.next();
      const [name] = this.readStrings(1);
      const el = {
        id: this.scopedId(idTok.value, null, this.currentEnvId()), numericId: this.allocId(),
        type: 'Deployment Group', name: name || idTok.value, description: '',
        technology: '', tags: ['Element', 'Deployment Group'],
        parentId: null, group: null, environment: env, instanceOf: null,
        url: '', properties: {}, perspectives: [], line: idTok.line,
      };
      this.registerElement(el);
      if (this.peek().type === '{') { this.next(); this.parseModelBody(parent, env, group); this.expect('}'); }
      return;
    }
    if (this.isIdent('group')) { this.parseGroup(parent, env, group, idTok.value); return; }
    this.parseElement(idTok.value, parent, env, group);
  }

  parseElement(identifier, parent, env, group) {
    const kwTok = this.next();
    const kw = kwTok.value.toLowerCase();
    const archetype = this.resolveArchetype(kw);
    const envId = this.currentEnvId();
    if (archetype && archetype.base === 'group') {
      const [groupName, description] = this.readStrings(2);
      const path = group ? group + this.groupSeparator() + (groupName || '') : (groupName || '');
      const el = {
        id: this.scopedId(identifier, parent, envId) || this.autoId(groupName, parent, envId),
        numericId: this.allocId(), type: 'Group', name: path || identifier || 'Group',
        groupName: groupName || '', description: description || archetype.description || '',
        technology: '', tags: ['Element', 'Group', ...archetype.tags],
        parentId: parent ? parent.id : null, group: path || null,
        environment: env, instanceOf: null, url: archetype.url || '',
        properties: { ...archetype.properties },
        perspectives: [...archetype.perspectives], line: kwTok.line,
      };
      this.registerElement(el);
      if (this.peek().type === '{') {
        this.next();
        this.parseModelBody(parent, env, path || group);
        this.expect('}');
      }
      return el;
    }
    if (kw === 'instanceof') {
      const targetId = this.peek().type === 'ident' ? this.next().value : null;
      const target = targetId ? this.resolveReference(targetId, parent) : null;
      const instanceType = target && target.type === 'Software System'
        ? 'Software System Instance' : 'Container Instance';
      const el = {
        id: this.scopedId(identifier, parent, envId) ||
          this.autoId(target ? target.name : 'instance', parent, envId),
        numericId: this.allocId(), type: instanceType,
        name: target ? target.name : (targetId || 'Instance'),
        description: '', technology: '', tags: ['Element', instanceType],
        parentId: parent ? parent.id : null, group: group || null,
        environment: env || (parent ? parent.environment : null),
        instanceOf: targetId, instanceOfForm: true,
        url: '', properties: {}, perspectives: [], line: kwTok.line,
      };
      // instanceOf <id> [deploymentGroups] [tags]
      const groups = [];
      while (this.peek().line === kwTok.line &&
             (this.peek().type === 'ident' || this.peek().type === ',')) {
        if (this.peek().type === 'ident' &&
            (this.peek(1).type === '=' || this.peek(1).type === 'arrow' ||
             STATEMENT_KEYWORDS.has(this.peek().value.toLowerCase()))) break;
        const tok = this.next();
        if (tok.type === 'ident') groups.push(tok.value);
      }
      if (groups.length) { el.deploymentGroups = groups; el.deploymentGroup = groups[0]; }
      const [tagArg] = this.readStrings(1);
      if (tagArg) el.tags.push(...splitTags(tagArg));
      el.tags = [...new Set(el.tags)];
      this.inheritDeploymentGroups(el, parent);
      this.registerElement(el);
      if (this.peek().type === '{') {
        this.next(); this.parseModelBody(el, el.environment, null); this.expect('}');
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
    const deploymentGroups = [];
    if (isInstance) {
      while (this.peek().line === kwTok.line &&
             (this.peek().type === 'ident' || this.peek().type === ',')) {
        // `inst = containerInstance api next = ...` / `... deploymentGroup
        // blue` on one line: the next statement is not a deployment group
        if (this.peek().type === 'ident' &&
            (this.peek(1).type === '=' || this.peek(1).type === 'arrow' ||
             STATEMENT_KEYWORDS.has(this.peek().value.toLowerCase()))) break;
        const tok = this.next();
        if (tok.type === 'ident') deploymentGroups.push(tok.value);
      }
    }
    const args = this.readStrings(6);
    const trailingTags = [];
    if (!isInstance) {
      while (this.peek().type === 'ident' && this.peek().line === kwTok.line &&
             this.peek(1).type !== 'arrow' && this.peek(1).type !== '=' &&
             !STATEMENT_KEYWORDS.has(this.peek().value.toLowerCase())) {
        trailingTags.push(this.next().value);
      }
    }
    let instances = null;
    if (this.peek().type === 'number' && this.peek().line === kwTok.line) {
      instances = Number(this.next().value);
    }
    const target = instanceOf ? this.resolveReference(instanceOf, parent) : null;
    const element = {
      id: this.scopedId(identifier, parent, envId) ||
        this.autoId(args[0] || (target ? target.name : instanceOf) || type, parent, envId),
      numericId: this.allocId(),
      type,
      name: isInstance ? (target ? target.name : (instanceOf || type))
        : (args[0] || type),
      description: '', technology: '', tags: ['Element'],
      parentId: parent ? parent.id : null,
      group: group || null,
      environment: env || (parent ? parent.environment : null),
      instanceOf, url: '', properties: {}, perspectives: [],
      line: kwTok.line,
    };
    if (type === 'Person' || type === 'Software System') {
      element.description = args[1] || '';
      element.tags.push(type, ...splitTags(args[2]));
    } else if (type === 'Custom Element') {
      // element <name> [metadata] [description] [tags]
      element.metadata = args[1] || '';
      element.technology = element.metadata;
      element.description = args[2] || '';
      element.tags.push(type, ...splitTags(args[3]));
    } else if (type === 'Container' || type === 'Component' ||
               type === 'Deployment Node' || type === 'Infrastructure Node') {
      element.description = args[1] || ''; element.technology = args[2] || '';
      element.tags.push(type, ...splitTags(args[3]));
      if (type === 'Deployment Node') {
        if (instances !== null) element.instances = instances;
        else if (args[4] !== undefined && args[4] !== '') {
          element.instances = /^\d+$/.test(args[4]) ? Number(args[4]) : args[4];
        }
      }
    } else if (isInstance) {
      if (args.length >= 2 && !deploymentGroups.length) {
        deploymentGroups.push(...splitTags(args[0]));
        element.tags.push(type, ...splitTags(args[1]));
      } else {
        element.tags.push(type, ...splitTags(args[0]));
      }
    }
    const applyArch = (arch) => {
      if (!arch) return;
      element.tags.push(...(arch.tags || []));
      if (!element.technology && arch.technology) element.technology = arch.technology;
      if (!element.description && arch.description) element.description = arch.description;
      if (!element.metadata && arch.metadata) {
        element.metadata = arch.metadata;
        if (type === 'Custom Element') element.technology = arch.metadata;
      }
      if (!element.url && arch.url) element.url = arch.url;
      Object.assign(element.properties, arch.properties || {});
      element.perspectives.push(...(arch.perspectives || []));
    };
    applyArch(this.defaultArchetypes.get(type));
    if (archetype) {
      applyArch(archetype);
      element.archetype = archetype.name;
    }
    element.tags.push(...trailingTags);
    element.tags = [...new Set(element.tags.filter(Boolean))];
    if (deploymentGroups.length) {
      element.deploymentGroups = deploymentGroups;
      element.deploymentGroup = deploymentGroups[0];
    }
    this.inheritDeploymentGroups(element, parent);
    this.registerElement(element);
    if (archetype && archetype.relationships) {
      for (const r of archetype.relationships) {
        this.addRelationship({
          sourceId: element.id, destinationId: r.destinationId,
          description: r.description, technology: r.technology,
          tags: ['Relationship', ...r.tags], archetypeName: r.archetypeName,
          line: r.line || kwTok.line, contextId: parent ? parent.id : null,
          environment: element.environment,
        });
      }
    }
    if (this.peek().type === '{') {
      this.next();
      this.parseModelBody(element, element.environment, null);
      this.expect('}');
    }
    return element;
  }

  inheritDeploymentGroups(element, parent) {
    if (!element.type.endsWith('Instance')) return;
    const inherited = [];
    let cur = parent;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      for (const g of cur.deploymentGroups || []) {
        if (!inherited.includes(g)) inherited.push(g);
      }
      cur = cur.parentId ? this.byId.get(cur.parentId) : null;
    }
    const groups = [...new Set([...(element.deploymentGroups || []), ...inherited])];
    if (groups.length) {
      element.deploymentGroups = groups;
      element.deploymentGroup = groups[0];
    }
  }

  /** tags/url/description/technology/properties/perspectives/healthCheck/... */
  parseElementProperty(element) {
    const t = this.peek();
    const kw = t.value.toLowerCase();
    if (kw === 'tags' || kw === 'tag') { this.next(); element.tags.push(...this.readStrings(8).flatMap(splitTags)); element.tags = [...new Set(element.tags)]; return true; }
    if (kw === 'url') { this.next(); element.url = this.readStrings(1)[0] || (this.peek().line === t.line ? this.next().value : ''); return true; }
    if (kw === 'description') { this.next(); element.description = this.readStrings(1)[0] || ''; return true; }
    if (kw === 'technology') { this.next(); element.technology = this.readStrings(1)[0] || ''; return true; }
    if (kw === 'metadata') {
      this.next(); element.metadata = this.readStrings(1)[0] || '';
      if (element.type === 'Custom Element') element.technology = element.metadata;
      return true;
    }
    if (kw === 'location') {
      this.next();
      element.location = this.readStrings(1)[0] ||
        (this.peek().line === t.line ? this.next().value : '');
      return true;
    }
    if (kw === 'group') {
      this.next();
      const name = this.readStrings(1)[0] ||
        (this.peek().line === t.line ? this.next().value : '');
      element.group = element.group
        ? element.group + this.groupSeparator() + name : name;
      return true;
    }
    if (kw === 'properties') { this.next(); Object.assign(element.properties, this.parseProperties()); return true; }
    if (kw === 'perspectives') {
      this.next();
      element.perspectives.push(...this.parsePerspectives());
      return true;
    }
    if (kw === 'instances') {
      this.next();
      const tok = this.peek().line === t.line ? this.next() : null;
      if (tok) {
        element.instances = /^\d+$/.test(String(tok.value))
          ? Number(tok.value) : String(tok.value);
      }
      return true;
    }
    if (kw === 'healthcheck') {
      this.next();
      const [name, url] = this.readStrings(2);
      // healthCheck <name> <url> [interval] [timeout] (upstream defaults)
      let interval = 60;
      let timeout = 0;
      if (this.peek().type === 'number' && this.peek().line === t.line) {
        interval = Number(this.next().value);
      }
      if (this.peek().type === 'number' && this.peek().line === t.line) {
        timeout = Number(this.next().value);
      }
      (element.healthChecks = element.healthChecks || [])
        .push({ name, url, interval, timeout });
      return true;
    }
    if (kw === 'docs' || kw === 'decisions') {
      this.next(); this.warn(t.line, `${kw} u prvku zatím není podporováno`);
      this.readStrings(2); this.skipBlock(); return true;
    }
    return false;
  }

  parseRelationship(sourceId, parent, archetypeName, env) {
    let source = sourceId;
    let line;
    if (!source) { const s = this.next(); source = s.value; line = s.line; }
    if (source === 'this' && parent) source = parent.id;
    const arrow = this.expect('arrow'); line = line || arrow.line;
    const destTok = this.next();
    let destination = destTok.value;
    if (destination === 'this' && parent) destination = parent.id;
    const [description, technology, tags] = this.readStrings(3);
    const rel = {
      sourceId: source, destinationId: destination,
      description: description || '', technology: technology || '',
      tags: ['Relationship', ...splitTags(tags)], line,
      archetypeName: archetypeName || null,
      contextId: parent ? parent.id : null,
      environment: env || (parent ? parent.environment : null) || null,
    };
    if (this.peek().type === '{') {
      this.next();
      while (!this.atEof() && this.peek().type !== '}') {
        const t = this.peek();
        if (this.isIdent('tags') || this.isIdent('tag')) { this.next(); rel.tags.push(...this.readStrings(8).flatMap(splitTags)); continue; }
        if (this.isIdent('description')) { this.next(); rel.description = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('technology')) { this.next(); rel.technology = this.readStrings(1)[0] || ''; continue; }
        if (this.isIdent('url')) {
          this.next();
          rel.url = this.readStrings(1)[0] ||
            (this.peek().line === t.line ? this.next().value : '');
          continue;
        }
        if (this.isIdent('properties')) { this.next(); rel.properties = this.parseProperties(); continue; }
        if (this.isIdent('perspectives')) {
          this.next();
          rel.perspectives = rel.perspectives || [];
          rel.perspectives.push(...this.parsePerspectives());
          continue;
        }
        this.next(); this.skipStatement(t.line);
      }
      this.expect('}');
    }
    return this.addRelationship(rel);
  }

  /** Resolve an element reference relative to the enclosing element. */
  resolveReference(ref, parent, envName) {
    if (!ref) return null;
    const canonical = String(ref).match(/^([A-Za-z ]+):\/\/(.+)$/);
    if (canonical) {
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
      return current;
    }
    const lower = String(ref).toLowerCase();
    if (this.byLowerId.has(lower)) return this.byLowerId.get(lower);
    let scope = parent;
    while (scope) {
      const candidate = `${scope.id}.${ref}`.toLowerCase();
      if (this.byLowerId.has(candidate)) return this.byLowerId.get(candidate);
      scope = scope.parentId ? this.byId.get(scope.parentId) : null;
    }
    const envId = envName ? this.environmentIds.get(String(envName).toLowerCase())
      : this.currentEnvId();
    if (envId) {
      const candidate = `${envId}.${ref}`.toLowerCase();
      if (this.byLowerId.has(candidate)) return this.byLowerId.get(candidate);
    }
    if (this.identifierScope === 'hierarchical') return null;
    const matches = this.workspace.model.elements.filter(
      e => e.id.toLowerCase().endsWith('.' + lower));
    return matches.length === 1 ? matches[0] : null;
  }

  resolveIdString(ref, contextId, envName) {
    if (!ref) return ref;
    const context = contextId ? this.byId.get(contextId) : null;
    const el = this.resolveReference(ref, context, envName);
    return el ? el.id : ref;
  }

  resolveReferences() {
    for (const r of this.workspace.model.relationships) {
      r.sourceId = this.resolveIdString(r.sourceId, r.contextId, r.environment);
      r.destinationId = this.resolveIdString(r.destinationId, r.contextId, r.environment);
    }
    for (const e of this.workspace.model.elements) {
      if (e.instanceOf) {
        e.instanceOf = this.resolveIdString(e.instanceOf, e.parentId, e.environment);
        const target = this.byId.get(e.instanceOf);
        if (target) {
          // forward reference: the instance may precede its definition, so
          // name (and, for the instanceOf form, type) are only known now
          e.name = target.name;
          if (e.instanceOfForm) {
            const type = target.type === 'Software System'
              ? 'Software System Instance' : 'Container Instance';
            if (e.type !== type) {
              e.tags = e.tags.map(t => t === e.type ? type : t);
              e.type = type;
            }
          }
        }
      }
      // deploymentGroup declared on an ancestor node after the instance
      // still applies to it (upstream inherits dynamically)
      if (e.type.endsWith('Instance')) {
        const parent = e.parentId ? this.byId.get(e.parentId) : null;
        if (parent) this.inheritDeploymentGroups(e, parent);
      }
      if (e.deploymentGroups) {
        e.deploymentGroups = [...new Set(e.deploymentGroups.map(ref => {
          const groupEl = this.resolveReference(ref, null, e.environment) ||
            this.workspace.model.elements.find(x => x.type === 'Deployment Group' &&
              x.name.toLowerCase() === String(ref).toLowerCase());
          return groupEl ? groupEl.name : ref;
        }))];
        e.deploymentGroup = e.deploymentGroups[0];
      }
    }
    // instance ids: per deployment node + instantiated element
    const instanceCounts = new Map();
    for (const e of this.workspace.model.elements) {
      if (!e.type.endsWith('Instance')) continue;
      const key = `${e.parentId}|${e.instanceOf}`;
      const n = (instanceCounts.get(key) || 0) + 1;
      instanceCounts.set(key, n);
      if (e.instanceId === undefined) e.instanceId = n;
    }
    for (const v of this.workspace.views) {
      if (v.scopeId) v.scopeId = this.resolveIdString(v.scopeId, null, v.environment);
      const normalize = (item) => {
        if (/^(element|relationship)[.=!]/i.test(item) || item.includes('&&') ||
            item.includes('||') || item === '*' || item === '*?') return item;
        if (item.includes('->')) return item; // evaluator resolves operands
        return this.resolveIdString(item, null, v.environment);
      };
      v.include = (v.include || []).map(normalize);
      v.exclude = (v.exclude || []).map(normalize);
      v.animation = (v.animation || []).map(step =>
        Array.isArray(step) ? step.map(id => this.resolveIdString(id, null, v.environment)) : step);
      for (const r of v.dynamicRelationships || []) {
        if (r.sourceId) r.sourceId = this.resolveIdString(r.sourceId, v.scopeId, v.environment);
        if (r.destinationId) {
          r.destinationId = this.resolveIdString(r.destinationId, v.scopeId, v.environment);
        }
      }
    }
    // duplicate + parent/child relationships: warn and drop (upstream errors)
    const seen = new Set();
    const isAncestor = (a, b) => {
      let cur = this.byId.get(b);
      const guard = new Set();
      while (cur && cur.parentId && !guard.has(cur.parentId)) {
        guard.add(cur.parentId);
        if (cur.parentId === a) return true;
        cur = this.byId.get(cur.parentId);
      }
      return false;
    };
    this.workspace.model.relationships = this.workspace.model.relationships.filter(r => {
      const key = `${r.sourceId}->${r.destinationId}|${r.description || ''}`;
      if (seen.has(key)) {
        this.warn(r.line, `Duplicitní vztah ${r.sourceId} -> ${r.destinationId} "${r.description || ''}" ignorován`);
        return false;
      }
      seen.add(key);
      if (this.byId.has(r.sourceId) && this.byId.has(r.destinationId) &&
          (isAncestor(r.sourceId, r.destinationId) || isAncestor(r.destinationId, r.sourceId))) {
        this.warn(r.line, `Vztah mezi rodičem a potomkem ${r.sourceId} -> ${r.destinationId} není povolen`);
        return false;
      }
      return true;
    });
  }

  sameDeploymentGroup(a, b) {
    const ga = a.deploymentGroups || [];
    const gb = b.deploymentGroups || [];
    if (!ga.length && !gb.length) return true;
    return ga.some(g => gb.includes(g));
  }

  replicateDeploymentRelationships() {
    const elements = this.workspace.model.elements;
    const instancesOf = (id, env) => elements.filter(e =>
      e.instanceOf === id && (!env || (e.environment &&
        e.environment.toLowerCase() === String(env).toLowerCase())));
    // relationships written inside a deploymentEnvironment refer to instances
    const rewritten = [];
    for (const r of this.workspace.model.relationships) {
      if (!r.environment) { rewritten.push(r); continue; }
      const sourceEl = this.byId.get(r.sourceId);
      const destEl = this.byId.get(r.destinationId);
      const sourceInstances = sourceEl && !sourceEl.environment
        ? instancesOf(r.sourceId, r.environment) : [];
      const destInstances = destEl && !destEl.environment
        ? instancesOf(r.destinationId, r.environment) : [];
      if (!sourceInstances.length && !destInstances.length) { rewritten.push(r); continue; }
      const sources = sourceInstances.length ? sourceInstances.map(e => e.id) : [r.sourceId];
      const dests = destInstances.length ? destInstances.map(e => e.id) : [r.destinationId];
      let first = true;
      for (const s of sources) {
        for (const d of dests) {
          const sEl = this.byId.get(s), dEl = this.byId.get(d);
          if (sEl && dEl && sEl.type.endsWith('Instance') && dEl.type.endsWith('Instance') &&
              !this.sameDeploymentGroup(sEl, dEl)) continue;
          if (first) {
            rewritten.push({ ...r, sourceId: s, destinationId: d });
            first = false;
          } else {
            rewritten.push({
              ...r, id: String(this.allocId()), sourceId: s, destinationId: d,
              linkedRelationshipId: r.id,
            });
          }
        }
      }
      if (first) rewritten.push(r);
    }
    this.workspace.model.relationships = rewritten;
    // replicate static relationships to instances in the same environment/group
    const existing = new Set(this.workspace.model.relationships.map(
      r => `${r.sourceId}->${r.destinationId}|${r.description || ''}`));
    const replicated = [];
    for (const r of [...this.workspace.model.relationships]) {
      const sourceEl = this.byId.get(r.sourceId);
      const destEl = this.byId.get(r.destinationId);
      if (!sourceEl || !destEl || sourceEl.environment || destEl.environment) continue;
      if (!['Person', 'Software System', 'Container', 'Component', 'Custom Element']
          .includes(sourceEl.type) ||
          !['Person', 'Software System', 'Container', 'Component', 'Custom Element']
          .includes(destEl.type)) continue;
      for (const sInst of instancesOf(r.sourceId)) {
        for (const dInst of instancesOf(r.destinationId, sInst.environment)) {
          if (!this.sameDeploymentGroup(sInst, dInst)) continue;
          const key = `${sInst.id}->${dInst.id}|${r.description || ''}`;
          if (existing.has(key)) continue;
          existing.add(key);
          replicated.push({
            id: String(this.allocId()),
            sourceId: sInst.id, destinationId: dInst.id,
            description: r.description || '', technology: r.technology || '',
            interactionStyle: r.interactionStyle,
            tags: ['Relationship'], linkedRelationshipId: r.id,
            properties: {}, perspectives: [], line: r.line, replicated: true,
          });
        }
      }
    }
    this.workspace.model.relationships.push(...replicated);
  }

  applyImpliedRelationships() {
    const ancestors = (el) => {
      const out = []; const seen = new Set([el.id]); let cur = el;
      while (cur && cur.parentId && !seen.has(cur.parentId)) {
        cur = this.byId.get(cur.parentId);
        if (cur) { out.push(cur); seen.add(cur.id); }
      }
      return out;
    };
    const isAncestorOf = (a, b) => ancestors(b).some(x => x.id === a.id);
    const implied = [];
    const ordered = [...this.workspace.model.relationships]
      .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
    for (const rel of ordered) {
      // mode in force when the relationship was created (not retroactive)
      const mode = rel.impliedMode || this.workspace.model.impliedRelationships;
      if (!mode || mode === 'false' || mode === 'none') continue;
      const s = this.byId.get(rel.sourceId), d = this.byId.get(rel.destinationId);
      if (!s || !d) continue;
      const staticTypes = ['Custom Element', 'Person', 'Software System', 'Container', 'Component'];
      if (!staticTypes.includes(s.type) || !staticTypes.includes(d.type)) continue;
      const sources = [s, ...ancestors(s)];
      const dests = [d, ...ancestors(d)];
      for (const sa of sources) {
        for (const da of dests) {
          if (sa.id === da.id) continue;
          if (sa.id === s.id && da.id === d.id) continue;
          if (isAncestorOf(sa, da) || isAncestorOf(da, sa)) continue;
          // only relationships that existed when this one was created
          // block the implied relationship (upstream creates it eagerly)
          const exists = [...this.workspace.model.relationships, ...implied].some(r =>
            r.sourceId === sa.id && r.destinationId === da.id &&
            (r.implied || (Number(r.id) || 0) < (Number(rel.id) || 0)) &&
            (mode !== 'unlesssame' || (r.description || '') === (rel.description || '')));
          if (exists) continue;
          implied.push({
            id: String(this.allocId()),
            sourceId: sa.id, destinationId: da.id,
            description: rel.description || '', technology: rel.technology || '',
            tags: ['Relationship'], linkedRelationshipId: rel.id,
            properties: {}, perspectives: [], line: rel.line, implied: true,
          });
        }
      }
    }
    this.workspace.model.relationships.push(...implied);
  }

  resolveDynamicViews() {
    const rels = this.workspace.model.relationships;
    for (const view of this.workspace.views) {
      if (view.type !== 'dynamic') continue;
      const scope = view.scopeId ? this.byId.get(view.scopeId) : null;
      const seenRelIds = new Set();
      for (const r of view.dynamicRelationships || []) {
        let modelRel = null;
        if (r.relationshipId) {
          modelRel = rels.find(x => x.identifier === r.relationshipId || x.id === r.relationshipId);
          if (modelRel) {
            r.sourceId = modelRel.sourceId;
            r.destinationId = modelRel.destinationId;
          }
        } else {
          const direct = rels.filter(x => x.sourceId === r.sourceId &&
            x.destinationId === r.destinationId);
          modelRel = direct.find(x => r.description && x.description === r.description) ||
            direct.find(x => r.technology && x.technology === r.technology) ||
            direct[0] || null;
          if (!modelRel) {
            const reverse = rels.find(x => x.sourceId === r.destinationId &&
              x.destinationId === r.sourceId && seenRelIds.has(x.id));
            if (reverse) {
              modelRel = reverse;
              r.response = true;
            }
          }
        }
        if (!modelRel) {
          r.invalid = true;
          this.warn(r.line || view.line,
            `Dynamický vztah ${r.sourceId || r.relationshipId} -> ${r.destinationId || ''} v modelu neexistuje`);
          continue;
        }
        r.relationshipId = modelRel.id;
        if (!r.description) r.description = modelRel.description || '';
        if (!r.technology) r.technology = modelRel.technology || '';
        seenRelIds.add(modelRel.id);
        // scope checks
        if (scope) {
          for (const id of [r.sourceId, r.destinationId]) {
            const el = this.byId.get(id);
            if (!el) continue;
            const bad = id === scope.id ||
              (scope.type === 'Software System' && el.type === 'Component') ||
              (scope.type === 'Container' && el.type === 'Component' &&
                el.parentId !== scope.id);
            if (bad) {
              this.warn(r.line || view.line,
                `Prvek ${id} není povolen v dynamickém pohledu se scope ${scope.id}`);
            }
          }
        }
      }
    }
  }

  validateModel() {
    const byId = this.byId;
    for (const e of this.workspace.model.elements) {
      const parent = e.parentId ? byId.get(e.parentId) : null;
      if (e.type === 'Container' && !parent) {
        this.warn(e.line, `Container '${e.id}' je na úrovni modelu, patří do softwareSystem`);
      }
      if (e.type === 'Component' && (!parent || parent.type !== 'Container')) {
        this.warn(e.line, `Component '${e.id}' nepatří do containeru`);
      }
      if (e.type === 'Person' && parent) {
        this.warn(e.line, `Person '${e.id}' nesmí být uvnitř '${parent.id}'`);
      }
      if (e.type === 'Software System' && parent) {
        this.warn(e.line, `SoftwareSystem '${e.id}' nesmí být uvnitř '${parent.id}'`);
      }
      if (e.type.endsWith('Instance') && (!parent || parent.type !== 'Deployment Node')) {
        this.warn(e.line, `Instance '${e.id}' je mimo deploymentNode`);
      }
      if ((e.type === 'Deployment Node' || e.type === 'Infrastructure Node') && !e.environment) {
        this.warn(e.line, `${e.type} '${e.id}' je mimo deploymentEnvironment`);
      }
      if (e.instanceOf && !byId.has(e.instanceOf)) {
        this.warn(e.line, `Instance '${e.id}' odkazuje na neznámý prvek '${e.instanceOf}'`);
      }
    }
    for (const r of this.workspace.model.relationships) {
      if (r.implied || r.replicated) continue;
      if (!byId.has(r.sourceId)) {
        this.warn(r.line, `Vztah odkazuje na neznámý zdroj '${r.sourceId}' (ghost)`);
      }
      if (!byId.has(r.destinationId)) {
        this.warn(r.line, `Vztah odkazuje na neznámý cíl '${r.destinationId}' (ghost)`);
      }
      if (r.sourceId === r.destinationId) {
        this.warn(r.line, `Vztah prvku '${r.sourceId}' na sebe sama (a -> a)`);
      }
    }
    for (const v of this.workspace.views) {
      if (v.scopeId && !byId.has(v.scopeId)) {
        this.warn(v.line, `Pohled '${v.key}' odkazuje na neznámé scope '${v.scopeId}'`);
      }
      if (v.type === 'filtered' &&
          !this.workspace.views.some(b => b.key === v.baseViewKey)) {
        this.warn(v.line, `Filtrovaný pohled '${v.key}' odkazuje na neznámý základní pohled '${v.baseViewKey}'`);
      }
    }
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
        while (this.peek().line === t.line &&
               ['string', 'ident'].includes(this.peek().type) &&
               !(this.peek().type === 'ident' && VIEW_KEYWORDS.has(this.peek().value.toLowerCase()))) {
          this.workspace.themes.push(this.next().value);
        }
        continue;
      }
      if (kw === 'branding') {
        this.next();
        if (this.peek().type === '{') {
          this.next();
          while (!this.atEof() && this.peek().type !== '}') {
            const key = this.next();
            const [v] = this.readStrings(1);
            const value = v !== undefined ? v
              : (this.peek().line === key.line ? this.next().value : '');
            if (key.type === 'ident') this.workspace.branding[key.value] = value;
            if (this.peek().type === '{') this.skipBlock();
          }
          this.expect('}');
        }
        continue;
      }
      if (kw === 'terminology') {
        this.next();
        if (this.peek().type === '{') {
          this.next();
          while (!this.atEof() && this.peek().type !== '}') {
            const key = this.next();
            if (key.type !== 'ident') continue;
            const [v] = this.readStrings(1);
            const value = v !== undefined ? v
              : (this.peek().line === key.line ? this.next().value : '');
            const canonical = {
              enterprise: 'enterprise', person: 'person',
              softwaresystem: 'softwareSystem', container: 'container',
              component: 'component', code: 'code',
              deploymentnode: 'deploymentNode',
              infrastructurenode: 'infrastructureNode',
              relationship: 'relationship',
            }[key.value.toLowerCase()] || key.value;
            this.workspace.terminology[canonical] = value;
          }
          this.expect('}');
        }
        continue;
      }
      if (kw === 'properties') {
        this.next();
        this.workspace.viewProperties = this.parseProperties();
        continue;
      }
      if (kw === 'defaultview') {
        this.next();
        if (this.peek().line === t.line) {
          this.workspace.defaultViewKey = this.next().value;
        }
        continue;
      }
      if (kw === 'configuration') { this.next(); this.parseConfiguration(); continue; }
      if (['systemlandscape', 'systemcontext', 'container', 'component', 'deployment',
           'dynamic', 'filtered', 'custom', 'image', 'model'].includes(kw)) {
        this.parseView(kw); continue;
      }
      this.warn(t.line, `Ve views přeskočeno '${t.value}'`);
      this.next(); this.skipStatement(t.line);
    }
    this.expect('}');
  }

  generatedViewKey(kind) {
    const prefix = {
      systemlandscape: 'SystemLandscape', systemcontext: 'SystemContext',
      container: 'Container', component: 'Component', deployment: 'Deployment',
      dynamic: 'Dynamic', filtered: 'Filtered', custom: 'Custom', image: 'Image',
      model: 'Model',
    }[kind] || 'View';
    let n = 1;
    let key = `${prefix}-${String(n).padStart(3, '0')}`;
    while (this.workspace.views.some(v => v.key === key)) {
      n++;
      key = `${prefix}-${String(n).padStart(3, '0')}`;
    }
    return key;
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
    while (['ident', 'string', 'number', '*'].includes(this.peek().type) &&
           this.peek().line === kwTok.line) {
      positional.push(this.next().value);
    }
    // header grammar per upstream view parsers
    if (kind === 'custom') {
      // custom [key] [title] [description]
      view.key = positional[0] || '';
      view.title = positional[1] || '';
      view.description = positional[2] || '';
    } else if (kind === 'systemlandscape' || kind === 'model') {
      view.key = positional[0] || '';
      view.description = positional[1] || '';
    } else if (kind === 'filtered') {
      view.baseViewKey = positional[0] || null;
      view.filterMode = (positional[1] || 'exclude').toLowerCase();
      view.filterTags = splitTags(positional[2]);
      view.key = positional[3] || '';
      view.description = positional[4] || '';
    } else if (kind === 'deployment') {
      view.scopeId = positional[0] && positional[0] !== '*' ? positional[0] : null;
      view.environment = positional[1]
        ? (this.environmentAliases.get(String(positional[1]).toLowerCase()) || positional[1])
        : null;
      view.key = positional[2] || '';
      view.description = positional[3] || '';
    } else if (kind === 'dynamic' || kind === 'image') {
      view.scopeId = positional[0] && positional[0] !== '*' ? positional[0] : null;
      view.key = positional[1] || '';
      view.description = positional[2] || '';
    } else { // systemcontext / container / component
      view.scopeId = positional[0] && positional[0] !== '*' ? positional[0] : null;
      view.key = positional[1] || '';
      view.description = positional[2] || '';
    }
    if (!view.key) {
      view.key = this.generatedViewKey(kind);
      view.generatedKey = true;
    } else if (this.workspace.views.some(v => v.key === view.key)) {
      this.warn(kwTok.line, `Duplicitní klíč pohledu '${view.key}'`);
    }
    if (this.peek().type === '{') {
      this.next();
      this.parseViewBody(view);
      this.expect('}');
    }
    if (!view.title) view.title = defaultViewTitle(view, this.byId);
    delete view._seq;
    this.workspace.views.push(view);
    return view;
  }

  parseViewBody(view) {
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (t.type === 'directive') { this.parseDirective('view'); continue; }
      if (view.type === 'dynamic' && t.type === '{') {
        this.parseParallelBlock(view);
        continue;
      }
      if (view.type === 'dynamic' &&
          (t.type === 'number' || t.type === 'ident') &&
          !['autolayout', 'title', 'description', 'properties', 'defaultview', 'default']
            .includes(String(t.value).toLowerCase())) {
        this.parseDynamicRelationship(view);
        continue;
      }
      if (t.type !== 'ident') { this.next(); continue; }
      const kw = t.value.toLowerCase();
      if (kw === 'include' || kw === 'exclude') {
        this.next();
        const items = this.readIncludeItems(t.line,
          ['autolayout', 'title', 'description', 'animation', 'properties',
           'include', 'exclude', 'defaultview', 'default']);
        view[kw].push(...items);
        continue;
      }
      if (kw === 'autolayout') {
        this.next();
        let direction = 'lr';
        if (this.peek().line === t.line && this.peek().type === 'ident' &&
            /^(tb|bt|lr|rl|topbottom|bottomtop|leftright|rightleft)$/i.test(this.peek().value)) {
          direction = this.next().value.toLowerCase()
            .replace('topbottom', 'tb').replace('bottomtop', 'bt')
            .replace('leftright', 'lr').replace('rightleft', 'rl');
        }
        const numbers = [];
        let vertices = true;
        while (this.peek().line === t.line &&
               (this.peek().type === 'number' || this.peek().type === 'ident')) {
          if (this.peek().type === 'ident' &&
              STATEMENT_KEYWORDS.has(this.peek().value.toLowerCase())) break;
          const tok = this.next();
          if (tok.type === 'number') numbers.push(Number(tok.value));
          else if (/^(true|false)$/i.test(tok.value)) vertices = tok.value.toLowerCase() === 'true';
        }
        view.autoLayout = {
          direction,
          rankSeparation: numbers[0] !== undefined ? numbers[0] : 300,
          nodeSeparation: numbers[1] !== undefined ? numbers[1] : 300,
          edgeSeparation: numbers[2] !== undefined ? numbers[2] : 300,
          vertices,
        };
        continue;
      }
      if (kw === 'title') { this.next(); view.title = this.readStrings(1)[0] || ''; continue; }
      if (kw === 'description') { this.next(); view.description = this.readStrings(1)[0] || ''; continue; }
      if (kw === 'defaultview' || kw === 'default') {
        this.next();
        this.workspace.defaultViewKey = view.key;
        continue;
      }
      if (kw === 'animation') {
        this.next();
        if (this.peek().type === '{') {
          this.next();
          let currentLine = null, step = [];
          while (!this.atEof() && this.peek().type !== '}') {
            const item = this.next();
            if (item.type !== 'ident' && item.type !== 'string') continue;
            if (currentLine === null) currentLine = item.line;
            if (item.line !== currentLine) {
              view.animation.push(step); step = []; currentLine = item.line;
            }
            step.push(item.value);
          }
          if (step.length) view.animation.push(step);
          this.expect('}');
        }
        continue;
      }
      if (kw === 'properties') { this.next(); view.properties = this.parseProperties(); continue; }
      if (kw === 'plantuml' || kw === 'mermaid' || kw === 'kroki' || kw === 'image' ||
          kw === 'light' || kw === 'dark') {
        this.next();
        const readSource = (line) => {
          const parts = [];
          while (this.peek().line === line && !this.atEof() &&
                 !['{', '}'].includes(this.peek().type)) {
            if (this.peek().type === 'ident' && parts.length &&
                STATEMENT_KEYWORDS.has(this.peek().value.toLowerCase())) break;
            parts.push(this.next().value);
          }
          return parts.join(' ');
        };
        if ((kw === 'light' || kw === 'dark') && this.peek().type === '{') {
          // light { image logo.png } / dark { plantuml ... }
          this.next();
          while (!this.atEof() && this.peek().type !== '}') {
            const inner = this.peek();
            if (inner.type === 'ident' &&
                ['plantuml', 'mermaid', 'kroki', 'image']
                  .includes(inner.value.toLowerCase())) {
              this.next();
              const content = readSource(inner.line);
              if (kw === 'light') {
                view.contentLight = content;
                view.contentTypeLight = inner.value.toLowerCase();
              } else {
                view.contentDark = content;
                view.contentTypeDark = inner.value.toLowerCase();
              }
            } else {
              this.next(); this.skipStatement(inner.line);
            }
          }
          this.expect('}');
          continue;
        }
        const content = readSource(t.line);
        if (kw === 'light') view.contentLight = content;
        else if (kw === 'dark') view.contentDark = content;
        else {
          view.imageType = kw;
          view.contentType = kw;
          view.imageSource = content;
          view.content = content;
        }
        if (this.peek().type === '{') this.skipBlock();
        continue;
      }
      this.warn(t.line, `V pohledu ${view.key} přeskočeno '${t.value}'`);
      this.next(); this.skipStatement(t.line);
    }
  }

  parseParallelBlock(view) {
    // faithful port of upstream SequenceNumber parallel counters
    if (!view._seq) view._seq = { parent: null, sequence: 0, incremented: false };
    const parent = view._seq;
    const counter = { parent, sequence: parent.sequence, incremented: false };
    view._seq = counter;
    let hasRelationships = false;
    this.expect('{');
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (t.type === '{') { this.parseParallelBlock(view); continue; }
      if (t.type === 'ident' &&
          ['autolayout', 'title', 'description', 'properties'].includes(t.value.toLowerCase())) {
        break;
      }
      const before = view.dynamicRelationships.length;
      this.parseDynamicRelationship(view);
      if (view.dynamicRelationships.length > before) hasRelationships = true;
      else if (this.peek() === t) this.next();
    }
    if (this.peek().type === '}') this.expect('}');
    if (!hasRelationships) {
      // group of parallel sequences: continue numbering after it
      const sequence = counter.sequence;
      view._seq = counter.parent;
      view._seq.sequence = sequence;
      if (!counter.incremented) {
        view._seq.sequence++;
        view._seq.incremented = true;
      }
    } else {
      view._seq = counter.parent;
    }
  }

  parseDynamicRelationship(view) {
    if (!view._seq) view._seq = { parent: null, sequence: 0, incremented: false };
    let explicitOrder = null;
    const first = this.peek();
    // explicit order: 1: / 1.1: / 1.1.1: (dotted forms tokenize as ident)
    if ((first.type === 'number' ||
         (first.type === 'ident' && /^\d+(\.\d+)+$/.test(first.value))) &&
        this.peek(1).type === ':') {
      explicitOrder = this.next().value;
      this.next(); // :
    }
    const sourceTok = this.next();
    if (sourceTok.type === 'eof' || sourceTok.type === '}') return;
    const line = sourceTok.line;
    let rel;
    if (this.peek().type === 'arrow') {
      this.next();
      const destination = this.next().value;
      const [description, technology] = this.readStrings(2);
      rel = {
        sourceId: sourceTok.value, destinationId: destination,
        description: description || '', technology: technology || '', line,
      };
    } else {
      // relationship-by-identifier form: [order:] <relationshipId> [description]
      const [description] = this.readStrings(1);
      rel = {
        relationshipId: sourceTok.value, sourceId: '', destinationId: '',
        description: description || '', technology: '', line,
      };
    }
    view._seq.sequence++;
    view._seq.incremented = true;
    rel.order = explicitOrder !== null ? String(explicitOrder) : String(view._seq.sequence);
    if (this.peek().type === '{' && this.peek(1).type === 'ident' &&
        ['url', 'properties'].includes(this.peek(1).value.toLowerCase())) {
      this.next();
      while (!this.atEof() && this.peek().type !== '}') {
        const t = this.peek();
        if (this.isIdent('url')) {
          this.next();
          rel.url = this.readStrings(1)[0] ||
            (this.peek().line === t.line ? this.next().value : '');
          continue;
        }
        if (this.isIdent('properties')) { this.next(); rel.properties = this.parseProperties(); continue; }
        this.next(); this.skipStatement(t.line);
      }
      this.expect('}');
    }
    view.dynamicRelationships.push(rel);
    return rel;
  }

  parseStyles(colorScheme = null) {
    if (this.peek().type !== '{') return;
    this.next();
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (this.isIdent('theme') || this.isIdent('themes')) {
        this.next();
        while (this.peek().line === t.line &&
               ['string', 'ident'].includes(this.peek().type) &&
               !(this.peek().type === 'ident' && VIEW_KEYWORDS.has(this.peek().value.toLowerCase()))) {
          this.workspace.themes.push(this.next().value);
        }
        continue;
      }
      if (this.isIdent('light') || this.isIdent('dark')) {
        const scheme = this.next().value.toLowerCase() === 'light' ? 'Light' : 'Dark';
        this.parseStyles(scheme);
        continue;
      }
      if (this.isIdent('element') || this.isIdent('relationship')) {
        const kind = this.next().value.toLowerCase();
        const [tag] = this.readStrings(1);
        const style = { tag: tag || '' };
        if (colorScheme) style.colorScheme = colorScheme;
        if (this.peek().type === '{') {
          this.next();
          while (!this.atEof() && this.peek().type !== '}') {
            const prop = this.next();
            if (prop.type !== 'ident') continue;
            if (prop.value.toLowerCase() === 'properties' &&
                this.peek().type === '{') {
              style.properties = { ...(style.properties || {}), ...this.parseProperties() };
              continue;
            }
            const valTok = this.peek().line === prop.line &&
              ['string', 'ident', 'number'].includes(this.peek().type)
              ? this.next() : null;
            if (valTok) style[normalizeStyleProperty(prop.value)] =
              normalizeStyleValue(prop.value, valTok.value);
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
  const m = String(expr).match(/^element\.(\w+)(==|!=)(.+)$/);
  if (m) {
    const [, field, op, value] = m;
    let result = false;
    if (field === 'parent') result = element.parentId === value || (element.parentId || '').endsWith('.' + value);
    else if (field === 'tag') result = element.tags.includes(value);
    else if (field === 'type') result = element.type.replace(/ /g, '').toLowerCase() === value.toLowerCase();
    else if (field === 'technology') result = element.technology === value;
    else if (field === 'group') result = element.group === value;
    return op === '!=' ? !result : result;
  }
  return element.group === expr || element.id === expr;
}

function splitTags(value) {
  if (!value) return [];
  return String(value).split(',').map(s => s.trim()).filter(Boolean);
}

function normalizeImpliedMode(value) {
  const v = String(value || '').toLowerCase();
  if (v === 'false' || v.includes('defaultimplied')) return 'none';
  if (v.includes('unlesssame')) return 'unlesssame';
  if (v === 'true' || v.includes('unlessany') || v === 'unless') return 'unless';
  return v || 'unless';
}

const STYLE_PROPERTIES = {
  background: 'background', color: 'color', colour: 'color', stroke: 'stroke',
  strokewidth: 'strokeWidth', fontsize: 'fontSize', width: 'width', height: 'height',
  shape: 'shape', icon: 'icon', iconposition: 'iconPosition',
  border: 'border', opacity: 'opacity',
  metadata: 'metadata', description: 'description', thickness: 'thickness',
  style: 'style', dashed: 'dashed', routing: 'routing', position: 'position',
  jump: 'jump',
};
function normalizeStyleProperty(name) {
  return STYLE_PROPERTIES[String(name).toLowerCase()] || name;
}
function normalizeStyleValue(name, value) {
  const prop = normalizeStyleProperty(name);
  if (prop === 'metadata' || prop === 'description' || prop === 'dashed' || prop === 'jump') {
    if (/^(true|false)$/i.test(String(value))) return String(value).toLowerCase() === 'true';
  }
  if (['strokeWidth', 'fontSize', 'width', 'height', 'thickness', 'opacity', 'position']
      .includes(prop) && /^-?\d+(\.\d+)?$/.test(String(value))) {
    return Number(value);
  }
  return value;
}

function defaultViewTitle(view, byId) {
  const scope = view.scopeId ? byId.get(view.scopeId) : null;
  const scopeName = scope ? scope.name : '';
  switch (view.type) {
    case 'systemlandscape': return 'System Landscape';
    case 'systemcontext': return `${scopeName} - System Context`;
    case 'container': return `${scopeName} - Containers`;
    case 'component': return `${scopeName} - Components`;
    case 'deployment': return scopeName
      ? `${scopeName} - Deployment (${view.environment || ''})`
      : `Deployment (${view.environment || ''})`;
    case 'dynamic': return scopeName ? `${scopeName} - Dynamic` : 'Dynamic';
    case 'custom': return 'Custom';
    case 'filtered': return `Filtered: ${view.baseViewKey || ''}`;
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
  if (parser) {
    // archetypes, constants and identifier scope are inherited
    for (const arch of parent.archetypes || []) {
      if (!parser.archetypes.has(arch.name)) parser.archetypes.set(arch.name, arch);
    }
    for (const arch of parent.relationshipArchetypes || []) {
      if (!parser.relationshipArchetypes.has(arch.name)) {
        parser.relationshipArchetypes.set(arch.name, arch);
      }
    }
    for (const arch of parent.defaultArchetypes || []) {
      const type = ELEMENT_KEYWORDS[arch.base];
      if (type && !parser.defaultArchetypes.has(type)) parser.defaultArchetypes.set(type, arch);
    }
    if (!parser.defaultRelationshipArchetype && parent.defaultRelationshipArchetype) {
      parser.defaultRelationshipArchetype = parent.defaultRelationshipArchetype;
    }
    for (const [k, v] of Object.entries(parent.constants || {})) {
      if (!(k in parser.constants)) parser.constants[k] = v;
    }
    if (parent.identifierScope) parser.identifierScope = parent.identifierScope;
    if (parent.model && parent.model.impliedRelationships) {
      target.model.impliedRelationships = parent.model.impliedRelationships;
    }
    // deployment environment aliases from the parent (prod = "Production")
    // so child deployment views can reference the environment by alias
    for (const [alias, envName] of Object.entries(parent.environmentAliases || {})) {
      if (!parser.environmentAliases.has(alias.toLowerCase())) {
        parser.environmentAliases.set(alias.toLowerCase(), envName);
      }
    }
    for (const [envName, envId] of Object.entries(parent.environmentIds || {})) {
      if (!parser.environmentIds.has(envName.toLowerCase())) {
        parser.environmentIds.set(envName.toLowerCase(), envId);
      }
    }
    for (const env of (parent.model || {}).deploymentEnvironments || []) {
      const slug = env.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      if (slug && !parser.environmentAliases.has(slug)) {
        parser.environmentAliases.set(slug, env);
      }
      if (!parser.environmentIds.has(env.toLowerCase())) {
        parser.environmentIds.set(env.toLowerCase(), slug);
      }
    }
  }
  target.environmentAliases = {
    ...(parent.environmentAliases || {}), ...(target.environmentAliases || {}),
  };
  target.environmentIds = {
    ...(parent.environmentIds || {}), ...(target.environmentIds || {}),
  };
  const existingIds = new Set(target.model.elements.map(e => e.id.toLowerCase()));
  for (const element of parent.model.elements) {
    if (existingIds.has(element.id.toLowerCase())) continue;
    const copy = { ...element, numericId: parser ? parser.allocId() : element.numericId };
    target.model.elements.push(copy);
    if (parser) {
      parser.byId.set(copy.id, copy);
      parser.byLowerId.set(copy.id.toLowerCase(), copy);
    }
  }
  const relKey = r => [r.sourceId, r.destinationId, r.description, r.technology].join('|');
  const existingRels = new Map(target.model.relationships.map(r => [relKey(r), r]));
  const relIdMap = new Map(); // parent relationship id/identifier -> merged id
  for (const rel of parent.model.relationships) {
    const existing = existingRels.get(relKey(rel));
    if (existing) {
      relIdMap.set(String(rel.id), existing.id);
      if (rel.identifier) relIdMap.set(rel.identifier, existing.id);
      continue;
    }
    const copy = { ...rel, id: parser ? String(parser.allocId()) : rel.id };
    if (copy.linkedRelationshipId && relIdMap.has(String(copy.linkedRelationshipId))) {
      copy.linkedRelationshipId = relIdMap.get(String(copy.linkedRelationshipId));
    }
    target.model.relationships.push(copy);
    existingRels.set(relKey(rel), copy);
    relIdMap.set(String(rel.id), copy.id);
    if (rel.identifier) relIdMap.set(rel.identifier, copy.id);
  }
  // second pass: linked ids may reference relationships merged later
  for (const rel of target.model.relationships) {
    if (rel.linkedRelationshipId && relIdMap.has(String(rel.linkedRelationshipId)) &&
        !target.model.relationships.some(r => r.id === String(rel.linkedRelationshipId))) {
      rel.linkedRelationshipId = relIdMap.get(String(rel.linkedRelationshipId));
    }
  }
  for (const env of parent.model.deploymentEnvironments || []) {
    if (!target.model.deploymentEnvironments.includes(env)) {
      target.model.deploymentEnvironments.push(env);
    }
  }
  const viewKeys = new Set(target.views.map(v => v.key));
  for (const view of parent.views) {
    if (viewKeys.has(view.key)) continue;
    // copy the view and remap relationship references (dynamic view
    // relationshipId, per-relationship view data) to the merged ids
    const copy = {
      ...view,
      include: [...(view.include || [])],
      exclude: [...(view.exclude || [])],
      animation: [...(view.animation || [])],
      dynamicRelationships: (view.dynamicRelationships || []).map(r => ({
        ...r,
        relationshipId: r.relationshipId && relIdMap.has(String(r.relationshipId))
          ? relIdMap.get(String(r.relationshipId)) : r.relationshipId,
      })),
    };
    if (view.relationshipViews) {
      copy.relationshipViews = {};
      for (const [id, data] of Object.entries(view.relationshipViews)) {
        copy.relationshipViews[relIdMap.get(String(id)) || id] = data;
      }
    }
    target.views.push(copy);
    viewKeys.add(view.key);
  }
  const styleKey = s => JSON.stringify(s);
  for (const kind of ['elements', 'relationships']) {
    const seen = new Set(target.styles[kind].map(styleKey));
    for (const style of (parent.styles || {})[kind] || []) {
      if (!seen.has(styleKey(style))) { target.styles[kind].push(style); seen.add(styleKey(style)); }
    }
  }
  for (const theme of parent.themes || []) {
    if (!target.themes.includes(theme)) target.themes.push(theme);
  }
  target.properties = target.properties || {};
  Object.assign(target.properties, parent.properties || {});
  target.model.properties = target.model.properties || {};
  Object.assign(target.model.properties, (parent.model || {}).properties || {});
  target.terminology = { ...(parent.terminology || {}), ...(target.terminology || {}) };
  target.branding = { ...(parent.branding || {}), ...(target.branding || {}) };
  target.configuration = { ...(parent.configuration || {}), ...(target.configuration || {}) };
  if (!target.defaultViewKey && parent.defaultViewKey) {
    target.defaultViewKey = parent.defaultViewKey;
  }
  if (!target.documentation && parent.documentation) target.documentation = parent.documentation;
}

module.exports = {
  parseDsl, Parser, ELEMENT_KEYWORDS, mergeWorkspaces,
  normalizeStyleProperty, normalizeStyleValue, matchesExpression,
};
