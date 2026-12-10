// Build-only OCI publisher. This file intentionally has no runtime dependencies.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, posix, extname } from 'node:path';
import { spawnSync } from 'node:child_process';

const host = 'objectstorage.ap-chuncheon-1.oraclecloud.com';
const bucketPath = '/n/axvrt4xcuvem/b/youngwon-public-assets/o/';
export const origin = 'https://assets.youngwon.me';
const cache = 'public, max-age=31536000, immutable';
const mime = {
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.ico': 'image/x-icon', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif',
  '.txt': 'text/plain', '.xml': 'application/xml', '.json': 'application/json',
  '.html': 'text/html', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.wasm': 'application/wasm',
};
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
const supportedApps = new Set(['portfolio', 'devhub', 'blog', 'blog-content']);

export function releasePrefix(app, id) {
  if (!supportedApps.has(app) || !/^[a-zA-Z0-9_-]{16,100}$/.test(id)) throw Error('Invalid release identity');
  return 'releases/' + app + '/' + id;
}

export function assertPublicPath(path) {
  if (!path || !/^[a-zA-Z0-9_./-]+$/.test(path) ||
      path.split('/').some(part => !part || part.startsWith('.') || /^(private|server|node_modules|secrets?)$/i.test(part)) ||
      !Object.hasOwn(mime, extname(path).toLowerCase()) ||
      /(?:^|\.)env(?:\.|$)|(?:^|\.)map$|\.d\.ts$/i.test(path)) {
    throw Error('Unexpected non-public artifact: ' + path);
  }
}

export async function filesUnder(root, prefix = '') {
  const result = [];
  async function walk(directory, relative) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
      const next = posix.join(relative, entry.name);
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('.')) await walk(path, next);
      else if (entry.isFile()) {
        assertPublicPath(next);
        result.push({ path: posix.join(prefix, next), file: path });
      } else throw Error('Unexpected artifact (symlink/hidden directory): ' + next);
    }
  }
  await walk(root, '');
  return result;
}

// Validate the actual generated CSS URLs and the release-specific references
// in HTML/JS against our inventory. Dynamic Vite and Next imports are also
// validated using their build manifests in the app wrapper.
export async function checkClientReferences(files, base) {
  const paths = new Set(files.map(({path}) => path));
  const requireFile = path => {
    if (!paths.has(path)) throw Error('Missing referenced release asset: ' + path);
  };
  for (const entry of files) {
    if (!/\.(?:css|js|mjs|html)$/.test(entry.path)) continue;
    const text = (entry.bytes ?? await readFile(entry.file)).toString();
    for (const match of text.matchAll(/https:\/\/assets\.youngwon\.me\/releases\/[A-Za-z0-9_/.-]+/g)) {
      if (match[0].startsWith(base + '/') && Object.hasOwn(mime, extname(match[0]))) requireFile(match[0].slice(base.length + 1));
    }
    if (entry.path.endsWith('.css')) {
      for (const match of text.matchAll(/url\(\s*["']?([^"'\s)]+)["']?\s*\)/g)) {
        const ref = match[1];
        if (ref.startsWith('data:') || ref.startsWith('#') || /^(?:https?:|\/\/)/.test(ref)) continue;
        const url = new URL(ref, base + '/' + entry.path);
        if (url.href.startsWith(base + '/')) requireFile(url.pathname.slice(new URL(base).pathname.length + 1));
      }
    }
  }
}

const wifEndpoint = 'https://idcs-54f2d4b630144ee5857270c14bf743a6.identity.oraclecloud.com/oauth2/v1/token';
async function subjectToken() {
  if (process.env.VERCEL === '1' && process.env.VERCEL_ENV === 'production') {
    if (!process.env.VERCEL_OIDC_TOKEN) throw Error('Production Vercel OIDC is unavailable');
    return process.env.VERCEL_OIDC_TOKEN;
  }
  if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REF === 'refs/heads/main' && process.env.GITHUB_EVENT_NAME === 'push') {
    const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.actions.githubusercontent.com') || url.username || url.password) {
      throw Error('Unexpected GitHub OIDC endpoint');
    }
    url.searchParams.set('audience', 'urn:youngwon:assets-upload:blog-content');
    const response = await fetch(url, {
      redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: 'Bearer ' + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    });
    if (!response.ok) throw Error('GitHub OIDC request failed: ' + response.status);
    return (await response.json()).value;
  }
  throw Error('OCI upload is limited to approved production builds');
}

// Auth provider boundary: only a short-lived OCI session keyId and an RSA
// signing callback enter the publisher. Never log identity tokens or replies.
async function credentials() {
  let config;
  try {
    config = JSON.parse(process.env.OCI_ASSETS_WIF);
    if (new URL(config.endpoint).href !== wifEndpoint ||
        typeof config.clientId !== 'string' || !config.clientId ||
        typeof config.clientSecret !== 'string' || !config.clientSecret ||
        !/^[a-zA-Z0-9_-]+$/.test(config.resourceType)) throw Error();
  } catch { throw Error('Invalid or absent production OCI WIF configuration'); }
  const assertion = await subjectToken();
  if (typeof assertion !== 'string' || !assertion) throw Error('OIDC assertion unavailable');
  // Diagnostic booleans only: never print JWTs, claim values or credentials.
  // The IAM service, not this unverified decode, enforces trust.
  try {
    const claims = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString());
    const project = process.env.VERCEL_PROJECT_NAME;
    const checks = process.env.VERCEL === '1' ? {
      issuer: claims.iss === 'https://oidc.vercel.com/yw7148s-projects',
      audience: claims.aud === 'https://vercel.com/yw7148s-projects',
      owner: claims.owner === 'yw7148s-projects',
      project: claims.project === project,
      environment: claims.environment === 'production',
      subject: claims.sub === 'owner:yw7148s-projects:project:' + project + ':environment:production',
      deployment: claims.deployment_id === process.env.VERCEL_DEPLOYMENT_ID,
    } : {
      issuer: claims.iss === 'https://token.actions.githubusercontent.com',
      audience: claims.aud === 'urn:youngwon:assets-upload:blog-content',
      repository: claims.repository === 'yw7148/blog.youngwon.me-content',
      workflow: claims.workflow_ref === 'yw7148/blog.youngwon.me-content/.github/workflows/static-assets.yml@refs/heads/main',
      environment: claims.environment === 'production',
      ref: claims.ref === 'refs/heads/main',
      event: claims.event_name === 'push',
    };
    console.log('OCI workload claim matches: ' + JSON.stringify(checks));
  } catch { throw Error('Cannot inspect OIDC assertion structure'); }
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    requested_token_type: 'urn:oci:token-type:oci-rpst',
    subject_token_type: 'jwt',
    subject_token: assertion,
    // OCI SDK's workload federation client uses DER SPKI, base64 encoded,
    // without PEM delimiters or line breaks.
    public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    res_type: config.resourceType,
    rpst_exp: '60',
  });
  const response = await fetch(wifEndpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: {
      authorization: 'Basic ' + Buffer.from(config.clientId + ':' + config.clientSecret).toString('base64'),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  if (!response.ok) {
    let category = 'unknown';
    let detail = 'unclassified';
    try {
      const {error, error_description} = await response.json();
      if (typeof error === 'string' && /^[a-z_]{1,48}$/.test(error)) category = error;
      if (typeof error_description === 'string') {
        // Log only known diagnostic categories, never arbitrary response text.
        const kinds = ['public key', 'signature', 'assertion', 'audience', 'issuer', 'claim', 'subject', 'resource type', 'trust', 'client', 'expiration', 'grant', 'token'];
        detail = kinds.filter(kind => error_description.toLowerCase().includes(kind)).join(',') || 'unclassified';
      }
    } catch { /* never log the token exchange response */ }
    throw Error('OCI WIF token exchange failed: ' + response.status + ' ' + category + ' [' + detail + ']');
  }
  const { token } = await response.json();
  if (typeof token !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(token)) throw Error('Invalid OCI WIF response token');
  return {
    keyId: 'ST$' + token,
    sign: async (message) => sign('RSA-SHA256', Buffer.from(message), privateKey).toString('base64'),
  };
}

async function signedRequest(method, path, auth, fetcher, bytes, type, condition = true) {
  const headers = {
    host,
    date: new Date().toUTCString(),
  };
  const signed = ['(request-target)', 'host', 'date'];
  if (bytes) {
    Object.assign(headers, {
      'content-type': type,
      'content-length': String(bytes.length),
      'x-content-sha256': createHash('sha256').update(bytes).digest('base64'),
      'cache-control': cache,
      ...(condition ? { 'if-none-match': '*' } : {}),
    });
    signed.push('x-content-sha256', 'content-type', 'content-length');
  }
  const message = signed.map(h => h === '(request-target)' ? h + ': ' + method.toLowerCase() + ' ' + path : h + ': ' + headers[h]).join('\n');
  const signature = await auth.sign(message);
  headers.authorization = 'Signature version="1",keyId="' + auth.keyId + '",algorithm="rsa-sha256",headers="' + signed.join(' ') + '",signature="' + signature + '"';
  return fetcher('https://' + host + path, { method, headers, body: bytes, redirect: 'error', signal: AbortSignal.timeout(90000) });
}

async function put(key, bytes, type, auth, fetcher) {
  const response = await signedRequest('PUT', bucketPath + encodePath(key), auth, fetcher, bytes, type);
  // A retry can encounter an already-created object; never overwrite it.
  if (!response.ok && response.status !== 412) throw Error('OCI PUT ' + response.status + ': ' + key);
  await response.body?.cancel();
}

// First-release permission test: only synthetic, deployment-unique probe
// objects are touched, never existing assets. The IAM policy must reject every
// unauthorized operation, otherwise the production deployment fails closed.
export async function verifyUploadPermissions(app, id) {
  const auth = await credentials();
  const own = releasePrefix(app, 'policy-proof-' + id) + '/probe.txt';
  const other = app === 'portfolio' ? 'blog' : 'portfolio';
  const cross = releasePrefix(other, 'policy-proof-deny-' + app + '-' + id) + '/probe.txt';
  const bytes = Buffer.from('OCI static publisher permission probe\n');
  await put(own, bytes, 'text/plain', auth, fetch);
  await verify(own, bytes, 'text/plain', fetch);
  const checks = [
    ['cross-prefix create', 'PUT', bucketPath + encodePath(cross), bytes, 'text/plain', true],
    ['overwrite', 'PUT', bucketPath + encodePath(own), bytes, 'text/plain', false],
    ['list', 'GET', bucketPath.slice(0, -1) + '?prefix=' + encodeURIComponent('releases/' + app + '/')],
    ['delete probe', 'DELETE', bucketPath + encodePath(own)],
  ];
  for (const [label, method, path, body, type, condition] of checks) {
    const response = await signedRequest(method, path, auth, fetch, body, type, condition);
    await response.body?.cancel();
    if (![403, 404].includes(response.status)) throw Error('OCI permission probe ' + label + ' unexpected HTTP ' + response.status);
    console.log('OCI permission probe ' + app + ' ' + label + ': denied ' + response.status);
  }
  await verify(own, bytes, 'text/plain', fetch);
}

async function verify(key, bytes, type, fetcher) {
  const res = await fetcher(origin + '/' + encodePath(key), {
    redirect: 'error', headers: { origin: 'https://youngwon.me', 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw Error('CDN GET ' + res.status + ': ' + key);
  const actual = Buffer.from(await res.arrayBuffer());
  if (actual.length !== bytes.length || sha(actual) !== sha(bytes) ||
      res.headers.get('content-type')?.split(';')[0].trim() !== type ||
      !/\bmax-age=31536000\b/i.test(res.headers.get('cache-control') || '') ||
      !/\bimmutable\b/i.test(res.headers.get('cache-control') || '') ||
      res.headers.get('access-control-allow-origin') !== '*') {
    throw Error('CDN bytes or headers mismatch: ' + key);
  }
}

// The first CDN release also retains the exact, already-public pre-cutover
// chunks. A reviewed SHA inventory constrains fetches to owned service URLs;
// subsequent builds verify the immutable copies, not the current old origin.
export async function ensureLegacy(app, inventory) {
  const origins = { portfolio: 'https://youngwon.me', blog: 'https://blog.youngwon.me', devhub: 'https://devhub.youngwon.me' };
  const directories = { portfolio: '_next/static/', blog: '_astro/', devhub: 'assets/' };
  if (inventory.source !== origins[app] || !/^dpl_[A-Za-z0-9]+$/.test(inventory.deployment) || !inventory.files.length) throw Error('Invalid legacy inventory');
  const prefix = releasePrefix(app, 'legacy-' + inventory.deployment);
  const manifest = await fetch(origin + '/' + prefix + '/_manifest.json', { redirect: 'error', signal: AbortSignal.timeout(30000) });
  const alreadyPublished = manifest.ok;
  if (!alreadyPublished && manifest.status !== 404) throw Error('Legacy marker lookup failed: ' + manifest.status);
  await manifest.body?.cancel();
  const files = [];
  for (const expected of inventory.files) {
    assertPublicPath(expected.path);
    if (!expected.path.startsWith(directories[app]) || !/^[a-f0-9]{64}$/.test(expected.sha256)) throw Error('Invalid legacy path');
    const url = (alreadyPublished ? origin + '/' + prefix : inventory.source) + '/' + expected.path;
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60000), headers: { 'accept-encoding': 'identity' } });
    if (!response.ok) throw Error('Legacy asset unavailable: ' + expected.path);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha(bytes) !== expected.sha256 || bytes.length !== expected.size) throw Error('Legacy asset changed: ' + expected.path);
    if (alreadyPublished) await verify(prefix + '/' + expected.path, bytes, mime[extname(expected.path)], fetch);
    files.push({ path: expected.path, bytes });
  }
  if (!alreadyPublished) {
    await verifyUploadPermissions(app, process.env.VERCEL_DEPLOYMENT_ID);
    await publish(prefix, files);
  }
  console.log('Verified pre-cutover static assets: ' + prefix + ' files=' + files.length + ' missing=0');
}

export async function publish(prefix, files, { auth, fetcher = fetch } = {}) {
  if (!/^releases\/(portfolio|devhub|blog|blog-content)\/[a-zA-Z0-9_-]{16,100}$/.test(prefix)) throw Error('Invalid upload prefix');
  if (!files.length) throw Error('Empty public artifact set');
  const seen = new Set();
  const manifest = [];
  // Validate the entire set before writing anything. No traversal, hidden files,
  // arbitrary directories, source maps, or unknown file types.
  for (const entry of files) {
    assertPublicPath(entry.path);
    if (entry.path === '_manifest.json' || seen.has(entry.path)) throw Error('Duplicate/reserved artifact: ' + entry.path);
    seen.add(entry.path);
    const bytes = entry.bytes ?? await readFile(entry.file);
    if (bytes.includes(Buffer.from('-----BEGIN PRIVATE KEY-----')) || bytes.includes(Buffer.from('-----BEGIN RSA PRIVATE KEY-----'))) throw Error('Private key marker in public artifact: ' + entry.path);
    if (/\.(?:js|css|html|json)$/.test(entry.path) && bytes.includes(Buffer.from('sourceMappingURL=data:'))) throw Error('Inline source map is not public: ' + entry.path);
    for (const secret of [process.env.OCI_ASSETS_WIF, process.env.VERCEL_OIDC_TOKEN, process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN]) {
      if (secret && bytes.includes(Buffer.from(secret))) throw Error('Credential detected in public artifact: ' + entry.path);
    }
    const type = mime[extname(entry.path).toLowerCase()];
    manifest.push({ path: entry.path, size: bytes.length, sha256: sha(bytes), type, bytes });
  }
  auth ??= await credentials();
  // Upload and verify concurrently with bounded memory/network pressure.
  for (let i = 0; i < manifest.length; i += 8) {
    await Promise.all(manifest.slice(i, i + 8).map(async ({ path, bytes, type }) => {
      const key = prefix + '/' + path;
      await put(key, bytes, type, auth, fetcher);
      await verify(key, bytes, type, fetcher);
    }));
  }
  const report = { prefix, files: manifest.map(({ bytes, ...entry }) => entry) };
  const bytes = Buffer.from(JSON.stringify(report) + '\n');
  await put(prefix + '/_manifest.json', bytes, 'application/json', auth, fetcher);
  await verify(prefix + '/_manifest.json', bytes, 'application/json', fetcher);
  console.log('OCI static release verified: ' + origin + '/' + prefix + '/_manifest.json' +
    ' files=' + manifest.length + ' bytes=' + manifest.reduce((n, e) => n + e.size, 0) + ' missing=0 manifestSHA256=' + sha(bytes));
  return report;
}

export function build(app, command, args = []) {
  const production = process.env.VERCEL === '1' && process.env.VERCEL_ENV === 'production';
  if (process.env.OCI_ASSETS_WIF && !production) throw Error('Unexpected WIF configuration outside production');
  const env = { ...process.env };
  delete env.OCI_ASSETS_UPLOAD_CREDENTIALS;
  delete env.OCI_ASSETS_WIF;
  delete env.VERCEL_OIDC_TOKEN;
  delete env.ASSET_RELEASE_BASE;
  // A Vercel deployment ID is unique even for two builds of the same commit.
  const prefix = production ? releasePrefix(app, process.env.VERCEL_DEPLOYMENT_ID) : undefined;
  if (production) {
    // The build subprocess never receives the upload credential.
    env.ASSET_RELEASE_BASE = origin + '/' + prefix;
  }
  const child = spawnSync(command, args, { stdio: 'inherit', env });
  if (child.error || child.status !== 0) throw Error('Framework build failed');
  return prefix;
}

export async function existing(path) {
  try { return (await stat(path)).isFile(); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
