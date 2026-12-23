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
function themeStyles(name) {
  const key = String(name || '').toLowerCase().replace(/\s+/g, '-');
  const theme = Object.hasOwn(THEMES, key) ? THEMES[key] : null;
  return theme ? theme.elements : [];
}
module.exports = { THEMES, themeStyles };
