'use strict';
/** Structurizr Workspace API client (HMAC-signed, as upstream structurizr-client). */
const crypto = require('node:crypto');

function sign(secret, method, path, contentType, body, nonce) {
  const contentMd5 = body ? crypto.createHash('md5').update(body).digest('hex') : '';
  const message = [method, path, contentMd5, contentType || '', nonce].join('\n');
  return crypto.createHmac('sha256', secret).update(message).digest('hex');
}

class WorkspaceApi {
  constructor({ url = 'https://api.structurizr.com', workspaceId, apiKey, apiSecret, branch = null, fetchImpl = fetch }) {
    if (!workspaceId || !apiKey || !apiSecret) throw new Error('Chybí workspaceId/apiKey/apiSecret');
    this.url = url.replace(/\/$/, '');
    this.workspaceId = workspaceId; this.apiKey = apiKey; this.apiSecret = apiSecret;
    this.branch = branch; this.fetchImpl = fetchImpl;
  }
  async request(method, suffix, body = null) {
    const path = `/workspace/${this.workspaceId}${suffix}` +
      (this.branch ? `?branch=${encodeURIComponent(this.branch)}` : '');
    const nonce = Date.now().toString();
    const contentType = body ? 'application/json; charset=UTF-8' : '';
    const signature = sign(this.apiSecret, method, path, contentType, body, nonce);
    const res = await this.fetchImpl(this.url + path, {
      method,
      headers: {
        'Content-Type': contentType || undefined,
        'X-Authorization': `${this.apiKey}:${signature}`,
        'Nonce': nonce,
      },
      body: body || undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`API ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
  getWorkspace() { return this.request('GET', ''); }
  putWorkspace(json) { return this.request('PUT', '', typeof json === 'string' ? json : JSON.stringify(json)); }
  lock() { return this.request('PUT', '/lock'); }
  unlock() { return this.request('DELETE', '/lock'); }
}
module.exports = { WorkspaceApi, sign };
