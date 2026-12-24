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
const { messagesFor } = require('./messages');

/** Assign without triggering the __proto__ setter: user-controlled keys
 *  (properties, constants, style names) become plain own properties. */
function safeAssign(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value, writable: true, enumerable: true, configurable: true,
    });
  } else {
    obj[key] = value;
  }
  return obj;
}
function safeAssignAll(target, source) {
  for (const [k, v] of Object.entries(source || {})) safeAssign(target, k, v);
  return target;
}
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function slugify(name) {
  return String(name || '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');
}
const MAX_VAR_VALUE = 65536;
const MAX_EXPANSION = 262144;
const MAX_TOTAL_EXPANSION = 10000000;
const MAX_INCLUDE_FRAGMENTS = 1000;
const MAX_INCLUDE_CHARS = 20000000;
const MAX_NESTING_DEPTH = 256;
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
  const push = (type, value, tokenLine, endLine) => tokens.push({
    type, value, line: tokenLine === undefined ? line : tokenLine,
    ...(endLine !== undefined && endLine !== tokenLine ? { endLine } : {}),
  });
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
      const startLine = line;
      const end = source.indexOf('"""', i + 3);
      const raw = end === -1 ? source.slice(i + 3) : source.slice(i + 3, end);
      line += (raw.match(/\n/g) || []).length;
      push('string', substitute(dedentTextBlock(raw), constants), startLine, line);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    if (c === '"') {
      const startLine = line;
      let j = i + 1, val = '';
      while (j < source.length && source[j] !== '"') {
        if (source[j] === '\\' && j + 1 < source.length) {
          const n = source[j + 1];
          // Only \n, \t, \" and \\ are escapes; a backslash before
          // anything else is literal, so quoted Windows paths such as
          // "C:\\Users\\workspace.dsl" keep their separators.
          val += n === 'n' ? '\n' : n === 't' ? '\t'
            : (n === '"' || n === '\\') ? n : '\\' + n;
          j += 2;
        } else { if (source[j] === '\n') line++; val += source[j++]; }
      }
      push('string', substitute(val, constants), startLine, line);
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
    while (j < source.length && !/[\s{}()=*,;"]/.test(source[j]) &&
           !source.startsWith('->', j) && !source.startsWith('-/>', j) &&
           !source.startsWith('==', j) && !source.startsWith('!=', j) &&
           !source.startsWith('&&', j) && !source.startsWith('||', j)) {
      if (source.startsWith('${', j)) {
        const close = source.indexOf('}', j + 2);
        if (close !== -1) { j = close + 1; continue; }
      }
      // Windows drive path (C:\\dir\\file.dsl, C:/dir/file.dsl) is one
      // token, not ident + ':' + rest; the colon of a dynamic-view
      // order (1: a -> b) is unaffected (digit before it, space after).
      if (source[j] === ':') {
        if (j === i + 1 && /[A-Za-z]/.test(source[i]) &&
            (source[j + 1] === '\\' || source[j + 1] === '/')) {
          j += 2; continue;
        }
        break;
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
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start++;
  while (end > start && !lines[end - 1].trim()) end--;
  // iterative minimum: Math.min(...indents) overflows the stack on a
  // text block with ~200k lines
  let indent = Infinity;
  for (let i = start; i < end; i++) {
    if (!lines[i].trim()) continue;
    const n = lines[i].match(/^[ \t]*/)[0].length;
    if (n < indent) indent = n;
  }
  if (!Number.isFinite(indent)) indent = 0;
  const out = [];
  for (let i = start; i < end; i++) out.push(lines[i].slice(indent));
  return out.join('\n');
}

/**
 * ${variable} substitution with an expansion budget: the output is built
 * incrementally and truncated at maxLength, so a doubling chain
 * (!var X "${X}${X}" repeated) cannot allocate unbounded strings.
 * stats.truncated is set when the budget cut the result.
 */
function substitute(text, constants, maxLength, stats) {
  if (!constants || !String(text).includes('${')) return text;
  const limit = Math.max(maxLength || MAX_EXPANSION, String(text).length);
  let out = String(text);
  for (let pass = 0; pass < 10 && out.includes('${'); pass++) {
    const re = /\$\{([A-Za-z0-9_.-]+)\}/g;
    let built = '';
    let last = 0;
    let changed = false;
    let match;
    while ((match = re.exec(out)) !== null) {
      if (!hasOwn(constants, match[1])) continue;
      changed = true;
      built += out.slice(last, match.index);
      built += String(constants[match[1]]);
      last = match.index + match[0].length;
      if (built.length > limit) {
        if (stats) stats.truncated = true;
        return built.slice(0, limit);
      }
    }
    if (!changed) break;
    built += out.slice(last);
    if (built.length > limit) {
      if (stats) stats.truncated = true;
      return built.slice(0, limit);
    }
    out = built;
  }
  return out;
}

/** Extract !const/!var before tokenizing so substitution works everywhere. */
function extractConstants(source) {
  const constants = Object.create(null);
  const cleaned = source.replace(/^[ \t]*!(const|var)[ \t]+([A-Za-z0-9_.-]+)[ \t]+(?:"([^"]*)"|(\S+))[ \t]*$/gim,
    (m, kind, name, quoted, bare) => {
      const value = quoted !== undefined ? quoted : bare;
      constants[name] = value.length > MAX_VAR_VALUE
        ? value.slice(0, MAX_VAR_VALUE) : value;
      return '';
    });
  return { constants, cleaned };
}

class Parser {
  constructor(source, options = {}) {
    this.lang = options.lang || options.language || 'cs';
    this.msg = messagesFor(this.lang);
    this.constants = Object.create(null);
    safeAssignAll(this.constants, options.constants || {});
    this.constantsVersion = 0;
    this.expansionUsed = 0;
    this.expansionWarned = false;
    this.includeFragments = 0;
    this.includeChars = 0;
    this.includeBudgetWarned = false;
    this.modelDepth = 0;
    this.depthWarned = false;
    this.unknownTypeUses = [];
    this.archetypeWarned = new Set();
    this.lastTokenLine = 1;
    this.tokens = tokenize(source);
    if (options.filePath) {
      const chain = [require('node:path').resolve(options.filePath)];
      for (const t of this.tokens) { t.includeDepth = 0; t.includeChain = chain; }
    }
    this.pos = 0;
    this.options = options;
    this.warnings = [];
    this.workspace = {
      name: 'Untitled workspace', description: '', lang: this.lang,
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
    if ((t.type === 'string' || t.type === 'ident') &&
        typeof t.value === 'string' && t.value.includes('${')) {
      if (t._subVersion === this.constantsVersion) {
        return t._subValue === t.value ? t : { ...t, value: t._subValue };
      }
      const stats = {};
      const value = this.expansionUsed > MAX_TOTAL_EXPANSION
        ? t.value
        : substitute(t.value, this.constants, MAX_EXPANSION, stats);
      this.expansionUsed += Math.max(0, value.length - t.value.length);
      if ((stats.truncated || this.expansionUsed > MAX_TOTAL_EXPANSION) &&
          !this.expansionWarned) {
        this.expansionWarned = true;
        this.warn(t.line, this.msg.expansionBudget(MAX_EXPANSION));
      }
      t._subVersion = this.constantsVersion;
      t._subValue = value;
      return value === t.value ? t : { ...t, value };
    }
    return t;
  }
  next() {
    const t = this.peek();
    this.lastTokenLine = t.endLine || t.line;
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
  warnMsg(line, key, ...args) { this.warn(line, this.msg[key](...args)); }
  validatedImpliedMode(value, line, directive) {
    const v = String(value || '').toLowerCase();
    const known = v === 'true' || v === 'false' || v === 'unless' ||
      v.includes('unlessany') || v.includes('unlesssame') ||
      v.includes('defaultimplied');
    if (!known) {
      this.warnMsg(line, 'invalidDirectiveValue', directive, value || '',
        'true | false | unlessAnyRelationshipExists | ' +
        'unlessSameRelationshipExists');
      return 'unless';
    }
    return normalizeImpliedMode(v);
  }

  /**
   * Read consecutive string arguments of one statement. Strings must be
   * on the same (logical) line as the preceding token, like upstream's
   * line-based parser: `a = person` followed by "Alice" on the next line
   * does not take the name from there. Backslash continuations keep the
   * logical line, so they still work.
   */
  readStrings(max = 8) {
    const out = [];
    let line = this.lastTokenLine;
    while (this.peek().type === 'string' && this.peek().line === line &&
           out.length < max) {
      const tok = this.next();
      out.push(tok.value);
      line = tok.endLine || tok.line;
    }
    return out;
  }
  /** Warn about and consume extra string arguments on the same line. */
  excessStrings(line, context) {
    let extra = 0;
    while (this.peek().type === 'string' && this.peek().line === line) {
      this.next();
      extra++;
    }
    if (extra) this.warnMsg(line, 'excessArguments', context);
    return extra;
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
      while (this.peek().line === line &&
             (this.peek().type === ',' || this.peek().type === ':')) {
        const separator = this.next().type;
        const part = this.peek();
        rhs += separator + (part.line === line &&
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
    for (const use of this.unknownTypeUses) {
      if (this.archetypes.has(use.name) && use.warning) {
        use.warning.message = this.msg.archetypeDefinedLater(use.name);
      }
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
    this.workspace.constants = safeAssignAll({}, this.constants);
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
      let value = valueTok ? String(valueTok.value) : '';
      if (value.length > MAX_VAR_VALUE) {
        value = value.slice(0, MAX_VAR_VALUE);
        if (!this.expansionWarned) {
          this.expansionWarned = true;
          this.warnMsg(d.line, 'expansionBudget', MAX_VAR_VALUE);
        }
      }
      if (d.value === '!const' && hasOwn(this.constants, name) &&
          this.constants[name] !== value) {
        this.warn(d.line, `!const ${name} už je definována, nová hodnota ignorována`);
      } else {
        this.constants[name] = value;
        this.constantsVersion++;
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
      // total budget across all branches: a diamond include graph must
      // not multiply elements exponentially
      if (this.includeFragments >= MAX_INCLUDE_FRAGMENTS ||
          this.includeChars >= MAX_INCLUDE_CHARS) {
        if (!this.includeBudgetWarned) {
          this.includeBudgetWarned = true;
          this.warnMsg(d.line, 'includeBudget',
            `${MAX_INCLUDE_FRAGMENTS} fragments / ${MAX_INCLUDE_CHARS} chars`);
        }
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
      const v = this.peek().line === d.line ? this.next() : null;
      const value = String((v && v.value) || '').toLowerCase();
      if (value === 'flat' || value === 'hierarchical') {
        this.identifierScope = value;
      } else {
        this.warnMsg(d.line, 'invalidDirectiveValue', '!identifiers',
          (v && v.value) || '', 'flat | hierarchical');
      }
      return;
    }
    if (d.value === '!impliedrelationships') {
      const v = this.peek().line === d.line ? this.next().value : '';
      this.workspace.model.impliedRelationships =
        this.validatedImpliedMode(v, d.line, '!impliedRelationships');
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
        for (const warning of found.warnings || []) {
          this.warn(d.line, `!components ${arg.value}: ${warning}`);
        }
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
        if (this.isIdent('properties')) { this.next(); safeAssignAll(actions.properties, this.parseProperties()); continue; }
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
      r.properties = safeAssignAll({ ...(r.properties || {}) }, actions.properties);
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
        if (this.isIdent('properties')) { this.next(); safeAssignAll(actions.properties, this.parseProperties()); continue; }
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
              if (this.isIdent('properties')) { this.next(); rel.properties = safeAssignAll(rel.properties || {}, this.parseProperties()); continue; }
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
      safeAssignAll(e.properties, actions.properties);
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
      const content = String(fragment.content || '');
      if (this.includeFragments >= MAX_INCLUDE_FRAGMENTS ||
          this.includeChars + content.length > MAX_INCLUDE_CHARS) {
        if (!this.includeBudgetWarned) {
          this.includeBudgetWarned = true;
          this.warnMsg(line, 'includeBudget',
            `${MAX_INCLUDE_FRAGMENTS} fragments / ${MAX_INCLUDE_CHARS} chars`);
        }
        continue;
      }
      this.includeFragments++;
      this.includeChars += content.length;
      const fragmentChain = fileKey ? [...chain, fileKey] : chain;
      const fragmentTokens = tokenize(content).filter(t => t.type !== 'eof');
      for (const t of fragmentTokens) {
        t.baseDir = fragment.baseDir;
        t.includeDepth = depth;
        t.includeChain = fragmentChain;
      }
      for (const t of fragmentTokens) tokens.push(t);
    }
    // concat instead of splice(...tokens): spreading a huge token array
    // as call arguments overflows the stack
    this.tokens = this.tokens.slice(0, this.pos)
      .concat(tokens, this.tokens.slice(this.pos));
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
      if (this.isIdent('properties')) { this.next(); safeAssignAll(this.workspace.properties, this.parseProperties()); continue; }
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
        safeAssign(this.workspace.configuration, t.value, values.join(' '));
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
      if (key.type === 'string' || key.type === 'ident') safeAssign(props, key.value, val);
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
              safeAssign(perspective, t.value.toLowerCase(), v);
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
    this._suffixIndex = null;
    this._childrenIndex = null;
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
    let base = slugify(name || 'element') || 'element';
    if (this.identifierScope === 'hierarchical') {
      const prefix = parent ? parent.id : envId;
      if (prefix) base = `${prefix}.${base}`;
    }
    let id = base, n = 2;
    while (this.byLowerId.has(id.toLowerCase())) id = `${base}_${n++}`;
    return id;
  }

  archetypeWarnOnce(key, line, message) {
    if (this.archetypeWarned.has(key)) return;
    this.archetypeWarned.add(key);
    this.warn(line || 0, message);
  }

  /** Resolve an element archetype chain (springBoot = application =
   *  container). Iterative: a chain of 20000 archetypes must not recurse,
   *  and a cycle is reported instead of silently truncating. */
  resolveArchetype(name, line) {
    if (!name) return null;
    const chain = [];
    const seen = new Set();
    let current = name;
    let base = '';
    for (;;) {
      if (seen.has(current)) {
        const cycle = [...chain.map(a => a.name), current].join(' -> ');
        this.archetypeWarnOnce(`cycle:${name}`, line,
          this.msg.archetypeCycle(name, cycle));
        base = '';
        break;
      }
      seen.add(current);
      const arch = this.archetypes.get(current);
      if (!arch) {
        if (chain.length) {
          const child = chain[chain.length - 1];
          this.archetypeWarnOnce(`base:${child.name}:${current}`, line,
            this.msg.unknownBaseArchetype(child.name, current));
        }
        base = '';
        break;
      }
      chain.push(arch);
      if (!arch.base || hasOwn(ELEMENT_KEYWORDS, arch.base) ||
          arch.base === 'group') {
        base = arch.base || '';
        break;
      }
      current = arch.base;
    }
    if (!chain.length) return null;
    const merged = {
      name: chain[0].name, base, tags: [], technology: '', description: '',
      metadata: '', url: '', properties: {}, perspectives: [],
      relationships: [],
    };
    // apply from the root archetype down so nearer definitions win
    for (let i = chain.length - 1; i >= 0; i--) {
      const arch = chain[i];
      merged.tags = [...new Set([...merged.tags, ...(arch.tags || [])])];
      if (arch.technology) merged.technology = arch.technology;
      if (arch.description) merged.description = arch.description;
      if (arch.metadata) merged.metadata = arch.metadata;
      if (arch.url) merged.url = arch.url;
      safeAssignAll(merged.properties, arch.properties || {});
      merged.perspectives.push(...(arch.perspectives || []));
      merged.relationships.push(...(arch.relationships || []));
    }
    return merged;
  }

  resolveRelationshipArchetype(name, line) {
    if (!name) return null;
    const chain = [];
    const seen = new Set();
    let current = name;
    for (;;) {
      if (seen.has(current)) {
        const cycle = [...chain.map(a => a.name), current].join(' -> ');
        this.archetypeWarnOnce(`relcycle:${name}`, line,
          this.msg.archetypeCycle(name, cycle));
        break;
      }
      seen.add(current);
      const arch = this.relationshipArchetypes.get(current);
      if (!arch) {
        if (chain.length) {
          const child = chain[chain.length - 1];
          this.archetypeWarnOnce(`relbase:${child.name}:${current}`, line,
            this.msg.unknownBaseArchetype(child.name, current));
        }
        break;
      }
      chain.push(arch);
      if (!arch.base) break;
      current = arch.base;
    }
    if (!chain.length) return null;
    const merged = {
      name: chain[0].name, base: chain[0].base || null,
      interactionStyle: null, tags: [], technology: '', description: '',
      url: '', properties: {}, perspectives: [],
    };
    for (let i = chain.length - 1; i >= 0; i--) {
      const arch = chain[i];
      if (arch.interactionStyle) merged.interactionStyle = arch.interactionStyle;
      merged.tags = [...new Set([...merged.tags, ...(arch.tags || [])])];
      if (arch.technology) merged.technology = arch.technology;
      if (arch.description) merged.description = arch.description;
      if (arch.url) merged.url = arch.url;
      safeAssignAll(merged.properties, arch.properties || {});
      merged.perspectives.push(...(arch.perspectives || []));
    }
    return merged;
  }

  addRelationship(rel) {
    const arch = rel.archetypeName
      ? this.resolveRelationshipArchetype(rel.archetypeName, rel.line) : null;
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
      rel.properties = safeAssignAll({ ...(a.properties || {}) }, rel.properties || {});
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
    if (this.modelDepth >= MAX_NESTING_DEPTH) {
      // skip this body's contents iteratively, leaving its closing
      // brace for the caller; 5000 nested groups/nodes must not
      // overflow the stack
      if (!this.depthWarned) {
        this.depthWarned = true;
        this.warnMsg(this.peek().line, 'depthLimit', MAX_NESTING_DEPTH);
      }
      let depth = 0;
      while (!this.atEof()) {
        const t = this.peek();
        if (t.type === '{') depth++;
        else if (t.type === '}') {
          if (depth === 0) break;
          depth--;
        }
        this.next();
      }
      return;
    }
    this.modelDepth++;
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
        this.workspace.model.impliedRelationships =
          this.validatedImpliedMode(v, kw.line, 'impliedRelationships');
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
        safeAssignAll(this.workspace.model.properties, props);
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
      if (t.type === 'number' && this.peek(1).type === '=') {
        this.warnMsg(t.line, 'invalidIdentifier', t.value);
        this.next(); this.next();
        this.parseElement(null, parent, env, group);
        continue;
      }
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
        if (hasOwn(ELEMENT_KEYWORDS, kw) || this.archetypes.has(kw)) {
          this.parseElement(null, parent, env, group); continue;
        }
        // element property inside a block: tags/url/description/...
        if (parent && this.parseElementProperty(parent)) continue;
        this.warn(t.line, `V modelu přeskočeno '${t.value}'`);
        this.next();
        // consume only this statement's string arguments / block, not
        // the rest of the line
        while (this.peek().type === 'string' && this.peek().line === t.line) {
          this.next();
        }
        if (this.peek().type === '{') this.skipBlock();
        continue;
      }
      this.next();
    }
    } finally {
      this.parentStack.pop();
      this.modelDepth--;
    }
  }

  currentEnvId() {
    const top = this.envStack[this.envStack.length - 1];
    return top ? top.id : null;
  }
  groupSeparator() {
    return this.workspace.model.properties['structurizr.groupSeparator'] ||
      this.workspace.properties['structurizr.groupSeparator'] ||
      (this.workspace.viewProperties || {})['structurizr.groupSeparator'] ||
      '/';
  }

  parseGroup(parent, env, group, identifier) {
    const kwTok = this.next(); // group
    let name = '';
    if ((this.peek().type === 'string' || this.peek().type === 'ident') &&
        this.peek().line === kwTok.line) name = this.next().value;
    let description = '';
    if (this.peek().type === 'string' && this.peek().line === kwTok.line) {
      description = this.next().value;
    }
    this.excessStrings(kwTok.line, 'group');
    if (parent && parent.type !== 'Deployment Node') {
      this.warnMsg(kwTok.line, 'groupInsideElement', name, parent.id);
    }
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
    const envId = identifier || slugify(envName);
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
      if (hasOwn(ELEMENT_KEYWORDS, nameTok.value.toLowerCase()) &&
          this.peek().type === '{') {
        const arch = this.parseArchetypeBody(
          blank(nameTok.value.toLowerCase(), nameTok.value.toLowerCase()));
        const type = ELEMENT_KEYWORDS[nameTok.value.toLowerCase()];
        if (this.defaultArchetypes.has(type)) {
          this.warnMsg(nameTok.line, 'archetypeRedefined', nameTok.value);
        }
        this.defaultArchetypes.set(type, arch);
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
        if (this.relationshipArchetypes.has(relArch.name)) {
          this.warnMsg(nameTok.line, 'archetypeRedefined', relArch.name);
        }
        this.relationshipArchetypes.set(relArch.name, relArch);
        continue;
      }
      const baseTok = this.next();
      const archetype = blank(nameTok.value.toLowerCase(),
        (baseTok.value || '').toLowerCase());
      this.parseArchetypeBody(archetype);
      if (this.archetypes.has(archetype.name)) {
        this.warnMsg(nameTok.line, 'archetypeRedefined', archetype.name);
      }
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
      if (this.isIdent('properties')) { this.next(); safeAssignAll(archetype.properties, this.parseProperties()); continue; }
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
    if (!/^[A-Za-z_][\w.-]*$/.test(String(idTok.value))) {
      this.warnMsg(idTok.line, 'invalidIdentifier', idTok.value);
    }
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
      if (rel) {
        if (this.workspace.model.relationships.some(
          r => r !== rel && r.identifier === idTok.value)) {
          this.warnMsg(idTok.line, 'duplicateRelationshipIdentifier', idTok.value);
        }
        rel.identifier = idTok.value;
      }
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

  validatedInstances(value, line) {
    const text = String(value);
    if (/^\d+$/.test(text) && Number(text) > 0) return Number(text);
    this.warnMsg(line, 'invalidNumber', 'instances', text);
    return undefined;
  }

  parseElement(identifier, parent, env, group) {
    const kwTok = this.next();
    if (kwTok.type !== 'ident') {
      this.warnMsg(kwTok.line, 'unknownElementType', kwTok.value || kwTok.type);
      while (this.peek().type === 'string' && this.peek().line === kwTok.line) {
        this.next();
      }
      if (this.peek().type === '{') this.skipBlock();
      return null;
    }
    const kw = kwTok.value.toLowerCase();
    const archetype = this.resolveArchetype(kw, kwTok.line);
    const envId = this.currentEnvId();
    if (archetype && archetype.base === 'group') {
      const [groupName, description] = this.readStrings(2);
      this.excessStrings(kwTok.line, kwTok.value);
      const path = group ? group + this.groupSeparator() + (groupName || '') : (groupName || '');
      const el = {
        id: this.scopedId(identifier, parent, envId) || this.autoId(groupName, parent, envId),
        numericId: this.allocId(), type: 'Group', name: path || identifier || 'Group',
        groupName: groupName || '', description: description || archetype.description || '',
        technology: '', tags: ['Element', 'Group', ...archetype.tags],
        parentId: parent ? parent.id : null, group: path || null,
        environment: env, instanceOf: null, url: archetype.url || '',
        properties: safeAssignAll({}, archetype.properties),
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
      const targetId = this.peek().type === 'ident' &&
        this.peek().line === kwTok.line ? this.next().value : null;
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
    const type = hasOwn(ELEMENT_KEYWORDS, kw) ? ELEMENT_KEYWORDS[kw]
      : archetype && hasOwn(ELEMENT_KEYWORDS, archetype.base)
        ? ELEMENT_KEYWORDS[archetype.base] : null;
    if (!type) {
      // consume only this statement's arguments/block: a valid statement
      // later on the same line must not be eaten with it
      if (!archetype) {
        const warning = { line: kwTok.line, message: '' };
        warning.message = this.msg.unknownElementType(kwTok.value);
        this.warnings.push(warning);
        this.unknownTypeUses.push({ name: kw, warning });
      }
      while (this.peek().line === kwTok.line &&
             (this.peek().type === 'string' || this.peek().type === 'number')) {
        this.next();
      }
      if (this.peek().type === '{') this.skipBlock();
      return null;
    }
    const isInstance = type.endsWith('Instance');
    let instanceOf = null;
    if (isInstance && this.peek().type === 'ident' &&
        this.peek().line === kwTok.line) instanceOf = this.next().value;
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
    const args = this.readStrings(16);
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
      instances = this.validatedInstances(this.next().value, kwTok.line);
      if (instances === undefined) instances = null;
    }
    const maxArgs = type === 'Person' || type === 'Software System' ? 3
      : type === 'Deployment Node' ? 5
      : isInstance ? 2 : 4;
    if (args.length > maxArgs) {
      this.warnMsg(kwTok.line, 'excessArguments', kwTok.value);
      args.length = maxArgs;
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
          const parsed = this.validatedInstances(args[4], kwTok.line);
          if (parsed !== undefined) element.instances = parsed;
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
      safeAssignAll(element.properties, arch.properties || {});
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
    if (kw === 'properties') { this.next(); safeAssignAll(element.properties, this.parseProperties()); return true; }
    if (kw === 'perspectives') {
      this.next();
      element.perspectives.push(...this.parsePerspectives());
      return true;
    }
    if (kw === 'instances') {
      this.next();
      const tok = this.peek().line === t.line ? this.next() : null;
      if (tok) {
        const parsed = this.validatedInstances(tok.value, t.line);
        if (parsed !== undefined) element.instances = parsed;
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
        const value = Number(this.next().value);
        if (value > 0) interval = value;
        else this.warnMsg(t.line, 'invalidNumber', 'healthCheck interval', value);
      }
      if (this.peek().type === 'number' && this.peek().line === t.line) {
        const value = Number(this.next().value);
        if (value >= 0) timeout = value;
        else this.warnMsg(t.line, 'invalidNumber', 'healthCheck timeout', value);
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
    this.excessStrings(line, 'relationship');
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
      if (!this._childrenIndex) {
        this._childrenIndex = new Map();
        for (const e of this.workspace.model.elements) {
          if (!this._childrenIndex.has(e.parentId)) {
            this._childrenIndex.set(e.parentId, []);
          }
          this._childrenIndex.get(e.parentId).push(e);
        }
      }
      let candidates = this.workspace.model.elements;
      let current = null;
      for (const segment of segments) {
        current = candidates.find(e =>
          String(e.name || '').toLowerCase() === segment.toLowerCase() ||
          (e.environment && e.environment.toLowerCase() === segment.toLowerCase() && !e.parentId));
        if (!current) return null;
        candidates = this._childrenIndex.get(current.id) || [];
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
    if (!this._suffixIndex) {
      this._suffixIndex = new Map();
      for (const e of this.workspace.model.elements) {
        const idLower = e.id.toLowerCase();
        const dot = idLower.lastIndexOf('.');
        if (dot === -1) continue;
        const suffix = idLower.slice(dot + 1);
        if (!this._suffixIndex.has(suffix)) this._suffixIndex.set(suffix, []);
        this._suffixIndex.get(suffix).push(e);
      }
    }
    if (lower.includes('.')) {
      const matches = this.workspace.model.elements.filter(
        e => e.id.toLowerCase().endsWith('.' + lower));
      return matches.length === 1 ? matches[0] : null;
    }
    const matches = this._suffixIndex.get(lower) || [];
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
        if (!this._deploymentGroupByName) {
          this._deploymentGroupByName = new Map();
          for (const x of this.workspace.model.elements) {
            if (x.type === 'Deployment Group') {
              this._deploymentGroupByName.set(x.name.toLowerCase(), x);
            }
          }
        }
        e.deploymentGroups = [...new Set(e.deploymentGroups.map(ref => {
          const groupEl = this.resolveReference(ref, null, e.environment) ||
            this._deploymentGroupByName.get(String(ref).toLowerCase());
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
      if (Array.isArray(v.operations)) {
        for (const op of v.operations) {
          if (op && Array.isArray(op.items)) op.items = op.items.map(normalize);
        }
      }
      v.animation = (v.animation || []).map(step => {
        if (Array.isArray(step)) {
          return step.map(id => this.resolveIdString(id, null, v.environment));
        }
        if (step && typeof step === 'object') {
          const elements = (step.elements || [])
            .map(id => this.resolveIdString(id, null, v.environment));
          const relationships = (step.relationships || []).map(entry => {
            const text = String(entry);
            if (text.includes('->')) {
              const [src, dst] = text.split('->').map(x => x.trim());
              const sourceId = this.resolveIdString(src, null, v.environment);
              const destinationId = this.resolveIdString(dst, null, v.environment);
              const rel = this.workspace.model.relationships.find(r =>
                r.sourceId === sourceId && r.destinationId === destinationId);
              return rel ? rel.id : text;
            }
            const rel = this.workspace.model.relationships.find(r =>
              r.id === text || r.identifier === text);
            return rel ? rel.id : text;
          });
          return { ...step, elements, relationships };
        }
        return step;
      });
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
    const instancesByTarget = new Map();
    for (const e of elements) {
      if (!e.instanceOf) continue;
      if (!instancesByTarget.has(e.instanceOf)) instancesByTarget.set(e.instanceOf, []);
      instancesByTarget.get(e.instanceOf).push(e);
    }
    const instancesOf = (id, env) => (instancesByTarget.get(id) || []).filter(e =>
      !env || (e.environment &&
        e.environment.toLowerCase() === String(env).toLowerCase()));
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
    const ancestorCache = new Map();
    const ancestors = (el) => {
      if (ancestorCache.has(el.id)) return ancestorCache.get(el.id);
      const out = []; const seen = new Set([el.id]); let cur = el;
      while (cur && cur.parentId && !seen.has(cur.parentId)) {
        cur = this.byId.get(cur.parentId);
        if (cur) { out.push(cur); seen.add(cur.id); }
      }
      ancestorCache.set(el.id, out);
      return out;
    };
    const ancestorIdCache = new Map();
    const ancestorIds = (el) => {
      if (!ancestorIdCache.has(el.id)) {
        ancestorIdCache.set(el.id, new Set(ancestors(el).map(a => a.id)));
      }
      return ancestorIdCache.get(el.id);
    };
    const implied = [];
    const ordered = [...this.workspace.model.relationships]
      .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
    // Existence sets instead of scanning every relationship for every
    // ancestor pair (quadratic/cubic on long component chains). Only
    // relationships that existed when this one was created block the
    // implied relationship (upstream creates it eagerly), so original
    // relationships enter the sets as the sweep passes their id;
    // implied relationships block immediately.
    const priorAny = new Set();
    const priorSame = new Set();
    const impliedAny = new Set();
    const impliedSame = new Set();
    const keyAny = (r) => `${r.sourceId}\u0000${r.destinationId}`;
    const keySame = (r) => `${r.sourceId}\u0000${r.destinationId}\u0000${r.description || ''}`;
    let priorIndex = 0;
    const staticTypes = new Set(['Custom Element', 'Person',
      'Software System', 'Container', 'Component']);
    for (const rel of ordered) {
      while (priorIndex < ordered.length &&
             (Number(ordered[priorIndex].id) || 0) < (Number(rel.id) || 0)) {
        priorAny.add(keyAny(ordered[priorIndex]));
        priorSame.add(keySame(ordered[priorIndex]));
        priorIndex++;
      }
      // mode in force when the relationship was created (not retroactive)
      const mode = rel.impliedMode || this.workspace.model.impliedRelationships;
      if (!mode || mode === 'false' || mode === 'none') continue;
      const s = this.byId.get(rel.sourceId), d = this.byId.get(rel.destinationId);
      if (!s || !d) continue;
      if (!staticTypes.has(s.type) || !staticTypes.has(d.type)) continue;
      const sources = [s, ...ancestors(s)];
      const dests = [d, ...ancestors(d)];
      for (const sa of sources) {
        for (const da of dests) {
          if (sa.id === da.id) continue;
          if (sa.id === s.id && da.id === d.id) continue;
          // sa ancestor of da, or da ancestor of sa (both are ancestors
          // of s/d respectively, so membership in the other's chain
          // decides it)
          if (ancestorIds(da).has(sa.id)) continue;
          if (ancestorIds(sa).has(da.id)) continue;
          const candidate = {
            sourceId: sa.id, destinationId: da.id,
            description: rel.description || '',
          };
          const exists = mode === 'unlesssame'
            ? priorSame.has(keySame(candidate)) ||
              impliedSame.has(keySame(candidate))
            : priorAny.has(keyAny(candidate)) ||
              impliedAny.has(keyAny(candidate));
          if (exists) continue;
          const created = {
            id: String(this.allocId()),
            sourceId: sa.id, destinationId: da.id,
            description: rel.description || '', technology: rel.technology || '',
            tags: ['Relationship'], linkedRelationshipId: rel.id,
            properties: {}, perspectives: [], line: rel.line, implied: true,
          };
          implied.push(created);
          impliedAny.add(keyAny(created));
          impliedSame.add(keySame(created));
        }
      }
    }
    for (const rel of implied) this.workspace.model.relationships.push(rel);
  }

  resolveDynamicViews() {
    const rels = this.workspace.model.relationships;
    const relByRef = new Map();
    const relsByPair = new Map();
    for (const x of rels) {
      if (!relByRef.has(x.id)) relByRef.set(x.id, x);
      if (x.identifier && !relByRef.has(x.identifier)) relByRef.set(x.identifier, x);
      const pair = `${x.sourceId}\u0000${x.destinationId}`;
      if (!relsByPair.has(pair)) relsByPair.set(pair, []);
      relsByPair.get(pair).push(x);
    }
    for (const view of this.workspace.views) {
      if (view.type !== 'dynamic') continue;
      const scope = view.scopeId ? this.byId.get(view.scopeId) : null;
      const seenRelIds = new Set();
      for (const r of view.dynamicRelationships || []) {
        let modelRel = null;
        if (r.relationshipId) {
          modelRel = relByRef.get(r.relationshipId) || null;
          if (modelRel) {
            r.sourceId = modelRel.sourceId;
            r.destinationId = modelRel.destinationId;
          }
        } else {
          const direct = relsByPair.get(`${r.sourceId}\u0000${r.destinationId}`) || [];
          modelRel = direct.find(x => r.description && x.description === r.description) ||
            direct.find(x => r.technology && x.technology === r.technology) ||
            direct[0] || null;
          if (!modelRel) {
            const reverse = (relsByPair.get(`${r.destinationId}\u0000${r.sourceId}`) || [])
              .find(x => seenRelIds.has(x.id));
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
      if (String(e.type || '').endsWith('Instance') &&
          (!parent || parent.type !== 'Deployment Node')) {
        this.warn(e.line, `Instance '${e.id}' je mimo deploymentNode`);
      }
      if ((e.type === 'Deployment Node' || e.type === 'Infrastructure Node') && !e.environment) {
        this.warn(e.line, `${e.type} '${e.id}' je mimo deploymentEnvironment`);
      }
      if (e.instanceOf && !byId.has(e.instanceOf)) {
        this.warn(e.line, `Instance '${e.id}' odkazuje na neznámý prvek '${e.instanceOf}'`);
      }
      // instanceOf must reference the matching element type
      if (e.instanceOf && byId.has(e.instanceOf)) {
        const target = byId.get(e.instanceOf);
        const expected = e.type === 'Container Instance' ? 'Container'
          : e.type === 'Software System Instance' ? 'Software System'
          : null;
        if (expected && target.type !== expected) {
          this.warnMsg(e.line, 'instanceTypeMismatch', e.id, e.type,
            e.instanceOf, target.type, expected);
        }
      }
    }
    const relIdentifiers = new Set();
    for (const r of this.workspace.model.relationships) {
      if (r.identifier) {
        if (relIdentifiers.has(r.identifier) && !r.implied && !r.replicated) {
          // duplicate already warned at assignment time when parsed here;
          // this covers identifiers arriving via workspace extends
          const already = this.warnings.some(w =>
            w.message.includes(`'${r.identifier}'`) &&
            /identifikátor vztahu|relationship identifier|identifikator veze/i
              .test(w.message));
          if (!already) {
            this.warnMsg(r.line, 'duplicateRelationshipIdentifier', r.identifier);
          }
        }
        relIdentifiers.add(r.identifier);
      }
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

    const viewByKey = new Map();
    for (const v of this.workspace.views) {
      if (!viewByKey.has(v.key)) viewByKey.set(v.key, v);
    }
    if (this.workspace.defaultViewKey &&
        !viewByKey.has(this.workspace.defaultViewKey)) {
      this.warnMsg(0, 'unknownDefaultView', this.workspace.defaultViewKey);
    }
    const relRefs = new Set();
    for (const r of this.workspace.model.relationships) {
      relRefs.add(r.id);
      if (r.identifier) relRefs.add(r.identifier);
    }
    const groupNames = new Set();
    for (const e of this.workspace.model.elements) {
      if (e.type === 'Group') { groupNames.add(e.name); groupNames.add(e.id); }
      if (e.group) groupNames.add(e.group);
    }
    // element types that can appear in each view type (explicit include
    // of anything else used to produce a silently empty view)
    const PERMITTED = {
      systemlandscape: ['Person', 'Software System', 'Custom Element'],
      systemcontext: ['Person', 'Software System', 'Custom Element'],
      container: ['Person', 'Software System', 'Custom Element', 'Container'],
      component: ['Person', 'Software System', 'Custom Element', 'Container', 'Component'],
      custom: ['Custom Element'],
      deployment: ['Deployment Node', 'Infrastructure Node',
        'Container Instance', 'Software System Instance', 'Custom Element',
        // including a system/container expands to its instances
        'Software System', 'Container'],
    };
    const SCOPE_TYPES = {
      systemcontext: ['Software System'],
      container: ['Software System'],
      component: ['Container'],
      deployment: ['Software System'],
    };
    for (const v of this.workspace.views) {
      const scope = v.scopeId ? byId.get(v.scopeId) : null;
      if (v.scopeId && !scope) {
        this.warn(v.line, `Pohled '${v.key}' odkazuje na neznámé scope '${v.scopeId}'`);
      }
      if (scope && SCOPE_TYPES[v.type] &&
          !SCOPE_TYPES[v.type].includes(scope.type)) {
        this.warnMsg(v.line, 'invalidViewScope', v.key, v.type, v.scopeId,
          scope.type, SCOPE_TYPES[v.type].join(' | '));
      }
      if (v.type === 'filtered') {
        if (!viewByKey.has(v.baseViewKey)) {
          this.warn(v.line, `Filtrovaný pohled '${v.key}' odkazuje na neznámý základní pohled '${v.baseViewKey}'`);
        }
        if (v.filterMode &&
            !['include', 'exclude'].includes(String(v.filterMode).toLowerCase())) {
          this.warnMsg(v.line, 'invalidFilterMode', v.key, v.filterMode);
        }
        const chain = [v.key];
        const seen = new Set([v]);
        let cur = viewByKey.get(v.baseViewKey);
        while (cur && cur.type === 'filtered') {
          chain.push(cur.key);
          if (seen.has(cur)) {
            this.warnMsg(v.line, 'filteredCycle', v.key, chain.join(' -> '));
            break;
          }
          seen.add(cur);
          cur = viewByKey.get(cur.baseViewKey);
        }
      }
      // unknown / not-permitted include & exclude items
      const operations = Array.isArray(v.operations) && v.operations.length
        ? v.operations
        : [{ kind: 'include', items: v.include || [] },
           { kind: 'exclude', items: v.exclude || [] }];
      for (const op of operations) {
        for (const item of op.items || []) {
          if (item === '*' || item === '*?') continue;
          const text = String(item);
          // expression operands are validated by the evaluator result:
          // only plain identifiers and element==/relationship== refs
          // get a precise unknown-reference warning here
          let ref = text;
          const eq = text.match(/^(?:element|relationship)==(.+)$/i);
          if (eq) ref = eq[1].trim();
          else if (/^(element|relationship)[.=!]/i.test(text) ||
                   text.includes('&&') || text.includes('||') ||
                   text.includes('->') || text.endsWith('.*')) continue;
          const el = byId.get(ref) || this.resolveReference(ref, null, v.environment);
          if (!el) {
            if (!relRefs.has(ref) && !groupNames.has(ref)) {
              this.warnMsg(v.line, 'unknownViewItem', op.kind, text, v.key);
            }
            continue;
          }
          if (op.kind === 'include' && PERMITTED[v.type] &&
              el.type !== 'Group' && !PERMITTED[v.type].includes(el.type)) {
            this.warnMsg(v.line, 'viewItemNotPermitted', v.key, text,
              el.type, v.type);
          }
        }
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
            if (key.type === 'ident') safeAssign(this.workspace.branding, key.value, value);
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
            const TERMINOLOGY = {
              enterprise: 'enterprise', person: 'person',
              softwaresystem: 'softwareSystem', container: 'container',
              component: 'component', code: 'code',
              deploymentnode: 'deploymentNode',
              infrastructurenode: 'infrastructureNode',
              relationship: 'relationship',
            };
            const termKey = key.value.toLowerCase();
            const canonical = hasOwn(TERMINOLOGY, termKey)
              ? TERMINOLOGY[termKey] : key.value;
            safeAssign(this.workspace.terminology, canonical, value);
          }
          this.expect('}');
        }
        continue;
      }
      if (kw === 'properties') {
        this.next();
        this.workspace.viewProperties = safeAssignAll(
          this.workspace.viewProperties || {}, this.parseProperties());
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

  viewKeySet() {
    if (!this._viewKeys || this._viewKeys.size !== this.workspace.views.length) {
      this._viewKeys = new Set(this.workspace.views.map(v => v.key));
    }
    return this._viewKeys;
  }
  generatedViewKey(kind) {
    const PREFIXES = {
      systemlandscape: 'SystemLandscape', systemcontext: 'SystemContext',
      container: 'Container', component: 'Component', deployment: 'Deployment',
      dynamic: 'Dynamic', filtered: 'Filtered', custom: 'Custom', image: 'Image',
      model: 'Model',
    };
    const prefix = hasOwn(PREFIXES, kind) ? PREFIXES[kind] : 'View';
    const keys = this.viewKeySet();
    let n = 1;
    let key = `${prefix}-${String(n).padStart(3, '0')}`;
    while (keys.has(key)) {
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
      include: [], exclude: [], operations: [],
      animation: [], dynamicRelationships: [],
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
    const maxPositional = kind === 'filtered' || kind === 'deployment' ? 5
      : kind === 'systemlandscape' || kind === 'model' ? 2 : 3;
    const expectedPositional = kind === 'deployment' ? 4 : maxPositional;
    if (positional.length > expectedPositional) {
      this.warnMsg(kwTok.line, 'excessArguments', `${kind} view`);
    }
    if (kind === 'filtered' &&
        !['include', 'exclude'].includes(view.filterMode)) {
      this.warnMsg(kwTok.line, 'invalidFilterMode',
        view.key || kind, view.filterMode);
      view.filterMode = 'exclude';
    }
    if (!view.key) {
      view.key = this.generatedViewKey(kind);
      view.generatedKey = true;
    } else if (this.viewKeySet().has(view.key)) {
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
    if (this._viewKeys) this._viewKeys.add(view.key);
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
        view.operations.push({ kind: kw, items: [...items] });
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
          const flush = () => { if (step.length) view.animation.push(step); step = []; };
          while (!this.atEof() && this.peek().type !== '}') {
            const item = this.peek();
            if (item.type !== 'ident' && item.type !== 'string') {
              this.next();
              continue;
            }
            if (currentLine === null) currentLine = item.line;
            if (item.line !== currentLine) {
              flush(); currentLine = item.line;
            }
            this.next();
            // a -> b is a relationship animation step, not two elements
            if (this.peek().type === 'arrow' && this.peek().line === item.line &&
                (this.peek(1).type === 'ident' || this.peek(1).type === 'string')) {
              this.next();
              const dest = this.next();
              flush();
              view.animation.push({
                elements: [],
                relationships: [`${item.value}->${dest.value}`],
              });
              currentLine = null;
              continue;
            }
            step.push(item.value);
          }
          flush();
          this.expect('}');
        }
        continue;
      }
      if (kw === 'properties') { this.next(); view.properties = safeAssignAll(view.properties || {}, this.parseProperties()); continue; }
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

  parseParallelBlock(view, depth = 0) {
    if (depth >= MAX_NESTING_DEPTH) {
      if (!this.depthWarned) {
        this.depthWarned = true;
        this.warnMsg(this.peek().line, 'depthLimit', MAX_NESTING_DEPTH);
      }
      this.skipBlock();
      return;
    }
    // faithful port of upstream SequenceNumber parallel counters
    if (!view._seq) view._seq = { parent: null, sequence: 0, incremented: false };
    const parent = view._seq;
    const counter = { parent, sequence: parent.sequence, incremented: false };
    view._seq = counter;
    let hasRelationships = false;
    this.expect('{');
    while (!this.atEof() && this.peek().type !== '}') {
      const t = this.peek();
      if (t.type === '{') { this.parseParallelBlock(view, depth + 1); continue; }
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
            if (valTok) safeAssign(style, normalizeStyleProperty(prop.value),
              normalizeStyleValue(prop.value, valTok.value));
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
    else if (field === 'tag') result = (element.tags || []).includes(value);
    else if (field === 'type') result = String(element.type || '').replace(/ /g, '').toLowerCase() === value.toLowerCase();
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
  const key = String(name).toLowerCase();
  return hasOwn(STYLE_PROPERTIES, key) ? STYLE_PROPERTIES[key] : name;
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
  for (const warning of parent.warnings || []) {
    if (!(target.warnings || []).some(w =>
        w.line === warning.line && w.message === warning.message)) {
      target.warnings.push(warning);
    }
  }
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
      const type = hasOwn(ELEMENT_KEYWORDS, arch.base)
        ? ELEMENT_KEYWORDS[arch.base] : null;
      if (type && !parser.defaultArchetypes.has(type)) parser.defaultArchetypes.set(type, arch);
    }
    if (!parser.defaultRelationshipArchetype && parent.defaultRelationshipArchetype) {
      parser.defaultRelationshipArchetype = parent.defaultRelationshipArchetype;
    }
    for (const [k, v] of Object.entries(parent.constants || {})) {
      if (!hasOwn(parser.constants, k)) parser.constants[k] = v;
    }
    parser.constantsVersion++;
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
      const slug = slugify(env);
      if (slug && !parser.environmentAliases.has(slug)) {
        parser.environmentAliases.set(slug, env);
      }
      if (!parser.environmentIds.has(env.toLowerCase())) {
        parser.environmentIds.set(env.toLowerCase(), slug);
      }
    }
  }
  target.environmentAliases = safeAssignAll(
    safeAssignAll({}, parent.environmentAliases || {}),
    target.environmentAliases || {});
  target.environmentIds = safeAssignAll(
    safeAssignAll({}, parent.environmentIds || {}),
    target.environmentIds || {});
  const existingIds = new Set(target.model.elements.map(e => e.id.toLowerCase()));
  for (const element of parent.model.elements) {
    if (existingIds.has(element.id.toLowerCase())) continue;
    const copy = { ...element, numericId: parser ? parser.allocId() : element.numericId };
    target.model.elements.push(copy);
    if (parser) {
      parser.byId.set(copy.id, copy);
      parser.byLowerId.set(copy.id.toLowerCase(), copy);
      parser._suffixIndex = null;
      parser._childrenIndex = null;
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
  const mergedRelIds = new Set(target.model.relationships.map(r => r.id));
  for (const rel of target.model.relationships) {
    if (rel.linkedRelationshipId && relIdMap.has(String(rel.linkedRelationshipId)) &&
        !mergedRelIds.has(String(rel.linkedRelationshipId))) {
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
      operations: (view.operations || []).map(op => ({
        kind: op.kind, items: [...(op.items || [])],
      })),
      animation: (view.animation || []).map(step => Array.isArray(step)
        ? [...step]
        : { ...step, elements: [...(step.elements || [])],
            relationships: (step.relationships || []).map(id =>
              relIdMap.get(String(id)) || id) }),
      dynamicRelationships: (view.dynamicRelationships || []).map(r => ({
        ...r,
        relationshipId: r.relationshipId && relIdMap.has(String(r.relationshipId))
          ? relIdMap.get(String(r.relationshipId)) : r.relationshipId,
      })),
    };
    if (view.relationshipViews) {
      copy.relationshipViews = {};
      for (const [id, data] of Object.entries(view.relationshipViews)) {
        safeAssign(copy.relationshipViews, relIdMap.get(String(id)) || id, data);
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
  // parent properties go under the child's: child values win, parent
  // values the child does not redefine survive (incl. __proto__ keys,
  // which must not rewrite the target's prototype)
  const mergeUnder = (child, parentProps) => safeAssignAll(
    safeAssignAll({}, parentProps || {}), child || {});
  target.properties = mergeUnder(target.properties, parent.properties);
  target.model.properties = mergeUnder(target.model.properties,
    (parent.model || {}).properties);
  target.viewProperties = mergeUnder(target.viewProperties,
    parent.viewProperties);
  target.terminology = mergeUnder(target.terminology, parent.terminology);
  target.branding = mergeUnder(target.branding, parent.branding);
  target.configuration = mergeUnder(target.configuration, parent.configuration);
  if (!target.defaultViewKey && parent.defaultViewKey) {
    target.defaultViewKey = parent.defaultViewKey;
  }
  if (!target.documentation && parent.documentation) target.documentation = parent.documentation;
}

module.exports = {
  parseDsl, Parser, ELEMENT_KEYWORDS, mergeWorkspaces,
  normalizeStyleProperty, normalizeStyleValue, matchesExpression,
};
