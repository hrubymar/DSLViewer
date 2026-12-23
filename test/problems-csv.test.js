'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildProblemsCsv, csvField, formatProblemText,
  normalizeProblem, problemsCsvDefaultName,
} = require('../src/core/problems');

test('formatProblemText: whole error with line and type', () => {
  assert.equal(
    formatProblemText(
      { severity: 'error', line: 12, type: 'element-description', message: 'No description' },
      { errorWord: 'Chyba', lineLabel: 'Řádek {line}: ', typeLabel: 'typ: {type}' }),
    '[Chyba] Řádek 12: No description [typ: element-description]');
});

test('formatProblemText: warning/info without line or type, defaults', () => {
  assert.equal(
    formatProblemText({ severity: 'warning', message: 'Careful' }),
    '[Warning] Careful');
  assert.equal(
    formatProblemText({ severity: 'info', line: 3, message: 'Note' }),
    '[Info] Line 3: Note');
  // unknown severity is normalized, never rendered raw
  assert.equal(
    formatProblemText({ severity: 'fatal', message: 'x' }),
    '[Warning] x');
});

test('normalizeProblem: invalid line/type coerced', () => {
  assert.deepEqual(
    normalizeProblem({ severity: 'error', line: '7', type: ' t ', message: 42 }),
    { severity: 'error', line: 7, type: 't', message: '42' });
  assert.deepEqual(
    normalizeProblem({ severity: 'error', line: -1, type: '', message: null }),
    { severity: 'error', line: null, type: null, message: '' });
  assert.deepEqual(normalizeProblem(null),
    { severity: 'warning', line: null, type: null, message: '' });
});

test('buildProblemsCsv: BOM, header, CRLF, all columns', () => {
  const csv = buildProblemsCsv([
    { severity: 'error', line: 12, type: 'element-description', message: 'Chybí popis' },
    { severity: 'warning', message: 'Bez řádku' },
    { severity: 'info', line: 1, type: null, message: 'Info zpráva' },
  ], '/home/martin/workspace.dsl');
  assert.ok(csv.startsWith('\uFEFFseverity,line,type,message,file\r\n'));
  assert.ok(csv.endsWith('\r\n'));
  assert.ok(!/(?<!\r)\n/.test(csv), 'only CRLF line endings');
  const rows = csv.slice(1).trimEnd().split('\r\n');
  assert.deepEqual(rows, [
    'severity,line,type,message,file',
    'error,12,element-description,Chybí popis,/home/martin/workspace.dsl',
    'warning,,,Bez řádku,/home/martin/workspace.dsl',
    'info,1,,Info zpráva,/home/martin/workspace.dsl',
  ]);
});

test('buildProblemsCsv: RFC 4180 quoting of commas, quotes, newlines', () => {
  const csv = buildProblemsCsv([
    { severity: 'error', line: 2, message: 'a, b "quoted"\nsecond line\r\nthird' },
  ], 'f,dsl');
  assert.ok(csv.includes(
    'error,2,,"a, b ""quoted""\nsecond line\r\nthird","f,dsl"\r\n'));
});

test('csvField: formula injection neutralized', () => {
  for (const dangerous of [
    '=2+5', '+2+5', '-2+5', '@SUM(A1:A9)', '\t=2+5', '\r=2+5', '  =2+5',
  ]) {
    const field = csvField(dangerous);
    const unquoted = field.startsWith('"')
      ? field.slice(1, -1).replace(/""/g, '"') : field;
    assert.ok(unquoted.startsWith("'"), `${JSON.stringify(dangerous)} -> ${field}`);
  }
  // ordinary text is untouched
  assert.equal(csvField('Element x has no description'),
    'Element x has no description');
  assert.equal(csvField('a=b'), 'a=b');
  assert.equal(csvField(''), '');
  assert.equal(csvField(null), '');
});

test('buildProblemsCsv: formula message and file are neutralized', () => {
  const csv = buildProblemsCsv(
    [{ severity: 'warning', message: '=HYPERLINK("http://evil")' }], '@file.dsl');
  assert.ok(csv.includes(`warning,,,"'=HYPERLINK(""http://evil"")",'@file.dsl\r\n`));
});

test('buildProblemsCsv: empty list is header only', () => {
  assert.equal(buildProblemsCsv([], 'x.dsl'),
    '\uFEFFseverity,line,type,message,file\r\n');
  assert.equal(buildProblemsCsv(null),
    '\uFEFFseverity,line,type,message,file\r\n');
});

test('problemsCsvDefaultName: derived, sanitized, fallback', () => {
  assert.equal(problemsCsvDefaultName('/a/b/big-bank.dsl'),
    'big-bank-problems.csv');
  assert.equal(problemsCsvDefaultName('C:\\Users\\m\\my workspace.json'),
    'my_workspace-problems.csv');
  assert.equal(problemsCsvDefaultName('../../etc/passwd'),
    'passwd-problems.csv');
  assert.equal(problemsCsvDefaultName(''), 'workspace-problems.csv');
  assert.equal(problemsCsvDefaultName(null), 'workspace-problems.csv');
  assert.equal(problemsCsvDefaultName('.dsl'), 'workspace-problems.csv');
});
