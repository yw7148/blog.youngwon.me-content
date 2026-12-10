import { readFile, writeFile, readdir, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { origin, publish, releasePrefix, verifyUploadPermissions } from './static-assets.mjs';

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const prefix = releasePrefix('blog-content', commit);
const raw = 'https://raw.githubusercontent.com/yw7148/blog.youngwon.me-content/main/images/';
const old = origin + '/blog/';
const released = origin + '/releases/blog-content/';
const ext = '(?:png|svg|jpe?g|webp|avif|gif|pdf|mp4|webm|mp3|ogg|wav)';
const filename = '[A-Za-z0-9_-]+\\.' + ext;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const assets = new Map();
const updates = new Map();
let hasLegacy = false;
const checkOnly = process.argv.includes('--check');

async function load(name) {
  if (!new RegExp('^' + filename + '$').test(name)) throw Error('Invalid public media name: ' + name);
  const path = 'images/' + name;
  if (!(await lstat(path)).isFile()) throw Error('Expected a regular file: ' + path);
  // Only tracked assets from this published commit are eligible.
  const bytes = execFileSync('git', ['show', commit + ':' + path], { maxBuffer: 100 * 1024 * 1024 });
  if (name.endsWith('.svg') && /<\s*script\b|\bon\w+\s*=|<\s*foreignObject\b|(?:href|src)\s*=\s*["'](?:https?:|\/\/|javascript:)/i.test(bytes.toString())) {
    throw Error('Active or external SVG content: ' + path);
  }
  return { path, bytes };
}

async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = directory + '/' + entry.name;
    if (entry.isDirectory()) { await visit(path); continue; }
    if (!entry.isFile() || !path.endsWith('.md')) continue;
    const text = await readFile(path, 'utf8');
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
    if (!frontmatter) throw Error('Missing frontmatter: ' + path);
    const draft = /^draft:\s*(.+)$/m.exec(frontmatter)?.[1].trim();
    if (draft && draft !== 'false') continue;
    // Explicit Markdown link/image destinations and the ogImage field.
    // Do not rewrite code examples or arbitrary remote resources.
    const visible = text.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[^\n]*(?=\n|$)/g, '$1')
      .replace(/`+[^`\n]*`+/g, '');
    const references = [
      ...Array.from(visible.matchAll(/!?\[[^\]\n]*\]\(\s*<?(https:\/\/[^\s)>]+)>?/g), m => m[1]),
      ...Array.from(frontmatter.matchAll(/^ogImage:\s*["']?(https:\/\/[^\s"']+)["']?\s*$/gm), m => m[1]),
    ];
    const replacements = new Map();
    for (const url of new Set(references)) {
      let name;
      let expected;
      if (url.startsWith(raw)) name = url.slice(raw.length);
      else if (url.startsWith(old)) {
        hasLegacy = true;
        const match = /^([A-Za-z0-9_-]+)\.([a-f0-9]{64})\.([a-z]+)$/.exec(url.slice(old.length));
        if (!match) throw Error('Unrecognized legacy owned asset: ' + url);
        name = match[1] + '.' + match[3];
        expected = match[2];
      } else if (url.startsWith(released)) {
        // Previously published immutable assets remain in their old release.
        const match = /^([a-f0-9]{40})\/images\/([A-Za-z0-9_-]+\.[a-z]+)$/.exec(url.slice(released.length));
        if (!match) throw Error('Invalid previously published asset: ' + url);
        const { bytes } = await load(match[2]);
        const response = await fetch(url, { redirect: 'error' });
        if (!response.ok || hash(Buffer.from(await response.arrayBuffer())) !== hash(bytes)) throw Error('Published bytes differ; use a raw URL for the changed image: ' + url);
        continue;
      } else continue;
      const asset = await load(name);
      if (expected && hash(asset.bytes) !== expected) throw Error('Legacy image SHA mismatch: ' + url);
      assets.set(asset.path, asset);
      replacements.set(url, origin + '/' + prefix + '/' + asset.path);
    }
    const revised = text.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[^\n]*(?=\n|$)|`+[^`\n]*`+|!?\[[^\]\n]*\]\(\s*<?(https:\/\/[^\s)>]+)>?|^ogImage:\s*["']?(https:\/\/[^\s"']+)["']?\s*$/gm,
      (match, _line, _fence, link, og) => {
        const url = link ?? og;
        return replacements.has(url) ? match.replace(url, replacements.get(url)) : match;
      });
    if (text !== revised) updates.set(path, revised);
  }
}

await visit('posts');
console.log('Public publication candidates: ' + assets.size + ' assets, ' + updates.size + ' posts');
if (!checkOnly && assets.size) {
  if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_EVENT_NAME !== 'push') throw Error('Publishing is limited to main push builds');
  if (hasLegacy) await verifyUploadPermissions('blog-content', commit);
  await publish(prefix, [...assets.values()].sort((a,b) => a.path.localeCompare(b.path)));
  // Change references only once every destination has been verified.
  for (const [path, markdown] of updates) await writeFile(path, markdown);
}
