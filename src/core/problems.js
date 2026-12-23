'use strict';
/**
 * Pure helpers for the Problems panel: whole-item text formatting
 * (right-click "copy") and CSV export of all problems.
 * Loaded by the renderer as a plain script (window.ProblemsCore) and
 * required by the main process / tests as a CommonJS module.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ProblemsCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const MAX_PROBLEMS = 10000;
  const MAX_MESSAGE_CHARS = 10000;
  const MAX_CSV_BYTES = 8 * 1024 * 1024;

  /** Coerce an untrusted problem item into {severity, line, type, message}. */
  function normalizeProblem(item) {
    const source = item && typeof item === 'object' ? item : {};
    const severity = ['error', 'warning', 'info'].includes(source.severity)
      ? source.severity : 'warning';
    const lineNumber = Number(source.line);
    const line = Number.isInteger(lineNumber) && lineNumber > 0 ? lineNumber : null;
    const type = typeof source.type === 'string' && source.type.trim()
      ? source.type.trim().slice(0, 200) : null;
    const message = String(source.message == null ? '' : source.message)
      .slice(0, MAX_MESSAGE_CHARS);
    return { severity, line, type, message };
  }

  /**
   * The whole problem as one copyable line, e.g.
   * "[Error] Line 12: Element x has no description [type: element-description]"
   * Labels are localized by the caller; English defaults otherwise.
   */
  function formatProblemText(item, labels) {
    const problem = normalizeProblem(item);
    const words = labels || {};
    const severityWord = problem.severity === 'error'
      ? (words.errorWord || 'Error')
      : problem.severity === 'info'
        ? (words.infoWord || 'Info')
        : (words.warningWord || 'Warning');
    let text = `[${severityWord}] `;
    if (problem.line) {
      const template = words.lineLabel || 'Line {line}: ';
      text += template.includes('{line}')
        ? template.split('{line}').join(String(problem.line))
        : `${template}${problem.line}: `;
    }
    text += problem.message;
    if (problem.type) {
      const template = words.typeLabel || 'type: {type}';
      const rendered = template.includes('{type}')
        ? template.split('{type}').join(problem.type)
        : `${template} ${problem.type}`;
      text += ` [${rendered}]`;
    }
    return text;
  }

  /**
   * One RFC 4180 field. Values a spreadsheet could read as a formula
   * (leading =, +, -, @, tab or CR — also after leading blanks) get an
   * apostrophe prefix so Excel/Sheets show them as plain text.
   */
  function csvField(value) {
    let text = value == null ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(text) || /^ +[=+\-@]/.test(text)) {
      text = `'${text}`;
    }
    return /[",\r\n]/.test(text)
      ? `"${text.replace(/"/g, '""')}"`
      : text;
  }

  /**
   * All problems as CSV: severity,line,type,message,file — CRLF line
   * endings and a UTF-8 BOM so Excel opens Czech diacritics correctly.
   */
  function buildProblemsCsv(items, file) {
    const list = Array.isArray(items) ? items : [];
    const rows = [['severity', 'line', 'type', 'message', 'file']];
    for (const item of list) {
      const problem = normalizeProblem(item);
      rows.push([
        problem.severity,
        problem.line == null ? '' : String(problem.line),
        problem.type || '',
        problem.message,
        file == null ? '' : String(file),
      ]);
    }
    return '\uFEFF' + rows
      .map(row => row.map(csvField).join(','))
      .join('\r\n') + '\r\n';
  }

  /**
   * Sanitized default file name for the save dialog, derived from the
   * current workspace file: "…/big-bank.dsl" -> "big-bank-problems.csv".
   * Anything unusable falls back to "workspace-problems.csv".
   */
  function problemsCsvDefaultName(file) {
    const base = String(file == null ? '' : file)
      .split(/[\\/]/).pop()
      .replace(/\.(dsl|json|txt|csv)$/i, '')
      .replace(/[^\p{L}\p{N}._-]+/gu, '_')
      .replace(/^[._-]+|[._-]+$/g, '')
      .slice(0, 100);
    return `${base || 'workspace'}-problems.csv`;
  }

  return {
    MAX_PROBLEMS,
    MAX_MESSAGE_CHARS,
    MAX_CSV_BYTES,
    normalizeProblem,
    formatProblemText,
    csvField,
    buildProblemsCsv,
    problemsCsvDefaultName,
  };
});
