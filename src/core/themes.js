'use strict';
/** Built-in themes (phase 8): style palettes applied by element tag/type,
 *  mirroring upstream theme JSON structure (elements/relationships styles).
 *  The full upstream icon packs (5,509 icons) are not bundled. */
const THEMES = {
  default: { name: 'Default', elements: [
    { tag: 'Person', background: '#08427b', color: '#ffffff' },
    { tag: 'Software System', background: '#1168bd', color: '#ffffff' },
    { tag: 'Container', background: '#438dd5', color: '#ffffff' },
    { tag: 'Component', background: '#85bbf0', color: '#000000' },
  ]},
  'amazon-web-services': { name: 'Amazon Web Services', elements: [
    { tag: 'Amazon Web Services - Lambda', background: '#ed7100', color: '#ffffff' },
    { tag: 'Amazon Web Services - RDS', background: '#c925d1', color: '#ffffff' },
    { tag: 'Amazon Web Services - S3', background: '#7aa116', color: '#ffffff' },
    { tag: 'Amazon Web Services - API Gateway', background: '#e7157b', color: '#ffffff' },
    { tag: 'Amazon Web Services - DynamoDB', background: '#4053d6', color: '#ffffff' },
  ]},
  'microsoft-azure': { name: 'Microsoft Azure', elements: [
    { tag: 'Microsoft Azure - App Service', background: '#0078d4', color: '#ffffff' },
    { tag: 'Microsoft Azure - SQL Database', background: '#0078d4', color: '#ffffff' },
    { tag: 'Microsoft Azure - Storage', background: '#0078d4', color: '#ffffff' },
    { tag: 'Microsoft Azure - Functions', background: '#f2c811', color: '#000000' },
  ]},
  'google-cloud-platform': { name: 'Google Cloud Platform', elements: [
    { tag: 'Google Cloud Platform - Compute Engine', background: '#4285f4', color: '#ffffff' },
    { tag: 'Google Cloud Platform - Cloud SQL', background: '#4285f4', color: '#ffffff' },
    { tag: 'Google Cloud Platform - Cloud Storage', background: '#34a853', color: '#ffffff' },
  ]},
  kubernetes: { name: 'Kubernetes', elements: [
    { tag: 'Kubernetes - Pod', background: '#326ce5', color: '#ffffff' },
    { tag: 'Kubernetes - Service', background: '#326ce5', color: '#ffffff' },
    { tag: 'Kubernetes - Deployment', background: '#326ce5', color: '#ffffff' },
  ]},
};
const THEME_ALIASES = {
  aws: 'amazon-web-services',
  azure: 'microsoft-azure',
  gcp: 'google-cloud-platform',
  'google-cloud': 'google-cloud-platform',
  k8s: 'kubernetes',
};

/**
 * Normalize a theme reference as written in real Structurizr DSL / JSON to a
 * built-in theme key, or null. Accepts plain names ("Amazon Web Services",
 * "amazon-web-services") and the canonical theme URLs, with or without a
 * version suffix, e.g.
 *   https://static.structurizr.com/themes/amazon-web-services-2023.01.31/theme.json
 *   https://static.structurizr.com/themes/microsoft-azure-2024.07.15/theme.json
 *   https://static.structurizr.com/themes/default/theme.json
 *   https://raw.githubusercontent.com/structurizr/themes/master/kubernetes-2023.01.31/theme.json
 */
function normalizeThemeName(name) {
  let value = String(name || '').trim().toLowerCase();
  if (!value) return null;
  value = value.split(/[?#]/)[0];
  const keyOf = (candidate) => {
    let key = candidate.replace(/\.json$/, '')
      .replace(/[\s_]+/g, '-')
      // strip a trailing version: -2023.01.31, -2020.04, -2024.07.15, -1.2
      .replace(/-\d+(?:\.\d+)*$/, '');
    key = THEME_ALIASES[key] || key;
    return Object.hasOwn(THEMES, key) ? key : null;
  };
  if (!value.includes('/')) return keyOf(value);
  // URL/path references only map to a built-in theme when they are the
  // canonical Structurizr theme locations. An arbitrary URL that merely
  // contains a "kubernetes" (etc.) segment is a custom theme we do not
  // have, not the built-in one.
  let segments;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) {
    let url;
    try { url = new URL(value); } catch { return null; }
    const canonical =
      (url.hostname === 'static.structurizr.com' &&
        url.pathname.startsWith('/themes/')) ||
      (url.hostname === 'raw.githubusercontent.com' &&
        url.pathname.startsWith('/structurizr/themes/'));
    if (!canonical) return null;
    segments = url.pathname.split('/').filter(Boolean);
  } else {
    // relative path: only a themes/<name>[/theme.json] layout counts
    segments = value.split('/').filter(Boolean);
    const themesAt = segments.lastIndexOf('themes');
    if (themesAt === -1) return null;
    segments = segments.slice(themesAt + 1);
  }
  segments = segments.filter(s => s !== 'theme.json' && s !== 'icons.json');
  // theme directory is the segment before theme.json (or the last
  // segment); for raw.githubusercontent.com/.../master/<name> the
  // branch segment precedes it, so scan from the end.
  for (const candidate of [...segments].reverse()) {
    const key = keyOf(candidate);
    if (key) return key;
  }
  return null;
}

function themeStyles(name) {
  const key = normalizeThemeName(name);
  // copy: callers must not be able to mutate the built-in palette
  return key ? THEMES[key].elements.map(s => ({ ...s })) : [];
}
module.exports = { THEMES, themeStyles, normalizeThemeName };
