// Production publisher for original blog images.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { extname } from 'node:path';

const host = 'objectstorage.ap-chuncheon-1.oraclecloud.com';
const bucketPath = '/n/axvrt4xcuvem/b/youngwon-public-assets/o/';
export const origin = 'https://assets.youngwon.me';
const cache = 'public, max-age=31536000, immutable';
const mime = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif',
};
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const filename = '[A-Za-z0-9_-]+\\.(?:png|svg|jpe?g|webp|avif|gif)';
const imageName = new RegExp('^' + filename + '$');

export function imageKey(name, digest) {
  if (!imageName.test(name) || !/^[a-f0-9]{64}$/.test(digest)) throw Error('Invalid blog image key: ' + name);
  return 'releases/blog-content/' + digest + '/images/' + name;
}

const wifEndpoint = 'https://idcs-54f2d4b630144ee5857270c14bf743a6.identity.oraclecloud.com/oauth2/v1/token';
async function subjectToken() {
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
    const checks = {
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

async function put(key, bytes, type, auth, fetcher) {
  const path = bucketPath + key;
  const headers = {
    host,
    date: new Date().toUTCString(),
  };
  Object.assign(headers, {
    'content-type': type,
    'content-length': String(bytes.length),
    'x-content-sha256': createHash('sha256').update(bytes).digest('base64'),
    'cache-control': cache,
    'if-none-match': '*',
  });
  const signed = ['(request-target)', 'host', 'date', 'x-content-sha256', 'content-type', 'content-length'];
  const message = signed.map(h => h === '(request-target)' ? h + ': put ' + path : h + ': ' + headers[h]).join('\n');
  const signature = await auth.sign(message);
  headers.authorization = 'Signature version="1",keyId="' + auth.keyId + '",algorithm="rsa-sha256",headers="' + signed.join(' ') + '",signature="' + signature + '"';
  const response = await fetcher('https://' + host + path, {
    method: 'PUT', headers, body: bytes, redirect: 'error', signal: AbortSignal.timeout(90000),
  });
  // A retry can encounter an already-created object; never overwrite it.
  if (!response.ok && response.status !== 412) throw Error('OCI PUT ' + response.status + ': ' + key);
  await response.body?.cancel();
}

export async function verifyImage(url, name, bytes, { optional = false, fetcher = fetch } = {}) {
  const res = await fetcher(url, {
    redirect: 'error', headers: { origin: 'https://youngwon.me', 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (optional && res.status === 404) return false;
    throw Error('CDN GET ' + res.status + ': ' + url);
  }
  const actual = Buffer.from(await res.arrayBuffer());
  if (!actual.equals(bytes) ||
      res.headers.get('content-type')?.split(';')[0].trim() !== mime[extname(name)] ||
      !/\bmax-age=31536000\b/i.test(res.headers.get('cache-control') || '') ||
      !/\bimmutable\b/i.test(res.headers.get('cache-control') || '') ||
      res.headers.get('access-control-allow-origin') !== '*') {
    throw Error('CDN bytes or headers mismatch: ' + url);
  }
  return true;
}

export async function publishImages(files, { auth, fetcher = fetch } = {}) {
  const candidates = files.map(({ name, bytes }) => {
    const key = imageKey(name, sha(bytes));
    const type = mime[extname(name)];
    if (bytes.includes(Buffer.from('-----BEGIN PRIVATE KEY-----')) ||
        bytes.includes(Buffer.from('-----BEGIN RSA PRIVATE KEY-----')) ||
        [process.env.OCI_ASSETS_WIF, process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN]
          .some(secret => secret && bytes.includes(Buffer.from(secret)))) {
      throw Error('Credential detected in image: ' + name);
    }
    return { key, name, bytes, type };
  });
  if (!candidates.length) return;
  auth ??= await credentials();
  for (const { key, name, bytes, type } of candidates) {
    await put(key, bytes, type, auth, fetcher);
    await verifyImage(origin + '/' + key, name, bytes, { fetcher });
    console.log('Verified published blog image: ' + key);
  }
}
