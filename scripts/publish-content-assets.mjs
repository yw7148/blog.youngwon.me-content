import { readFile, writeFile, readdir, lstat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { filename, imageKey, origin, publishImages, sha, verifyImage } from './static-assets.mjs';

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const raw = 'https://raw.githubusercontent.com/yw7148/blog.youngwon.me-content/main/images/';
const old = origin + '/blog/';
const released = origin + '/releases/blog-content/';
const imageName = new RegExp('^' + filename + '$');
const ownedRelease = new RegExp('^([a-f0-9]{40}|[a-f0-9]{64})/images/(' + filename + ')$');
const oldImage = /^([A-Za-z0-9_-]+)\.([a-f0-9]{64})\.([a-z]+)$/;
const references = /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[^\n]*(?=\n|$)|`+[^`\n]*`+|!?\[[^\]\n]*\]\(\s*<?(https:\/\/[^\s)>]+)>?|^ogImage:\s*["']?(https:\/\/[^\s"']+)["']?\s*$/gm;
const posts = new Map();
const originals = new Map();
const published = new Map();
const replacements = new Map();
const uploads = new Map();
const checkOnly = process.argv.includes('--check');

async function load(name) {
  if (!imageName.test(name)) throw Error('Invalid public image name: ' + name);
  if (!originals.has(name)) {
    const path = 'images/' + name;
    if (!(await lstat(path)).isFile()) throw Error('Expected a regular file: ' + path);
    // Only tracked originals in the published commit are eligible.
    const bytes = execFileSync('git', ['show', commit + ':' + path], { maxBuffer: 100 * 1024 * 1024 });
    if (name.endsWith('.svg') && /<\s*script\b|\bon\w+\s*=|<\s*foreignObject\b|(?:href|src)\s*=\s*["'](?:https?:|\/\/|javascript:)/i.test(bytes.toString())) {
      throw Error('Active or external SVG content: ' + path);
    }
    originals.set(name, { name, bytes, digest: sha(bytes) });
  }
  return originals.get(name);
}

async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = directory + '/' + entry.name;
    if (entry.isDirectory()) { await visit(path); continue; }
    if (!entry.isFile() || !path.endsWith('.md')) continue;
    const text = await readFile(path, 'utf8');
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
    if (!frontmatter) throw Error('Missing frontmatter: ' + path);
    const draft = /^draft:[ \t]*(.+)$/m.exec(frontmatter)?.[1].trim();
    if (draft && draft !== 'false') continue;
    posts.set(path, text);
  }
}

await visit('posts');
const urls = new Set();
for (const text of posts.values()) {
  for (const [_match, _line, _fence, link, og] of text.matchAll(references)) {
    if (link ?? og) urls.add(link ?? og);
  }
}

for (const url of urls) {
  let name;
  let expected;
  if (url.startsWith(released)) {
    const match = ownedRelease.exec(url.slice(released.length));
    if (!match) continue;
    name = match[2];
    if (match[1].length === 64) expected = match[1];
  } else if (url.startsWith(old)) {
    const match = oldImage.exec(url.slice(old.length));
    if (!match || !imageName.test(match[1] + '.' + match[3])) continue;
    name = match[1] + '.' + match[3];
    expected = match[2];
  } else continue;

  const { bytes, digest } = await load(name);
  if (expected && digest !== expected) throw Error('Published bytes differ; use a raw URL for the changed image: ' + url);
  await verifyImage(url, name, bytes);
  published.set(imageKey(name, digest), url);
}

for (const url of urls) {
  if (!url.startsWith(raw)) continue;
  const name = url.slice(raw.length);
  if (!imageName.test(name)) continue;
  const asset = await load(name);
  const key = imageKey(name, asset.digest);
  let target = published.get(key);
  if (!target) {
    const historical = old + name.replace(/\.[^.]+$/, extension => '.' + asset.digest + extension);
    if (await verifyImage(historical, name, asset.bytes, { optional: true })) {
      target = historical;
    } else {
      target = origin + '/' + key;
      uploads.set(key, asset);
    }
  }
  replacements.set(url, target);
}

const updates = new Map();
for (const [path, text] of posts) {
  const revised = text.replace(references, (match, _line, _fence, link, og) => {
    const url = link ?? og;
    return replacements.has(url) ? match.replace(url, replacements.get(url)) : match;
  });
  if (text !== revised) updates.set(path, revised);
}

console.log('Published images verified: ' + published.size + '; upload candidates: ' + uploads.size + '; post updates: ' + updates.size);
if (!checkOnly && updates.size) {
  if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_EVENT_NAME !== 'push') throw Error('Publishing is limited to main push builds');
  await publishImages([...uploads.values()]);
  // Change references only once every destination has been verified.
  for (const [path, markdown] of updates) await writeFile(path, markdown);
}
