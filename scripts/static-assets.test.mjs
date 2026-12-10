import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPublicPath, filesUnder, publish, releasePrefix } from './static-assets.mjs';

test('release path stays inside one service prefix', () => {
  assert.equal(releasePrefix('portfolio', 'release-00000000001'), 'releases/portfolio/release-00000000001');
  assert.throws(() => releasePrefix('unknown', 'release-00000000001'));
  assert.throws(() => releasePrefix('portfolio', '../secret'));
  for (const path of ['.next/server/app.js', 'admin/.private/admin.js', 'x.js.map', '.env', '../x.css', 'x.pem', 'x/server/key.js', 'x.d.ts']) {
    assert.throws(() => assertPublicPath(path), path);
  }
  for (const path of ['_next/static/chunks/app.js', 'assets/fonts/license.txt', 'images/a.svg']) assertPublicPath(path);
});

test('public inventory refuses symlink traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'static-assets-'));
  try {
    await writeFile(join(root, 'public.txt'), 'ok');
    assert.equal((await filesUnder(root))[0].path, 'public.txt');
    await symlink('/etc/passwd', join(root, 'public.js'));
    await assert.rejects(filesUnder(root), /symlink/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const auth = { keyId: 'test', sign: async () => 'test-signature' };
const prefix = 'releases/portfolio/release-00000000001';
const file = { path: 'asset.js', bytes: Buffer.from('console.log(1);') };

function fakeCDN({ corrupt = false } = {}) {
  const objects = new Map();
  return {
    objects,
    fetcher: async (url, init) => {
      if (init.method === 'PUT') {
        assert.equal(init.headers['if-none-match'], '*');
        const key = url.split('/o/')[1];
        if (objects.has(key)) return new Response(null, { status: 412 });
        objects.set(key, { bytes: init.body, type: init.headers['content-type'] });
        return new Response(null, { status: 200 });
      }
      const key = new URL(url).pathname.slice(1);
      const object = objects.get(key);
      if (!object) return new Response(null, { status: 404 });
      return new Response(corrupt ? 'wrong' : object.bytes, {
        headers: {
          'content-type': object.type,
          'cache-control': 'public, max-age=31536000, immutable',
          'access-control-allow-origin': '*',
        },
      });
    },
  };
}

test('publishes manifest last and accepts a retry only after matching bytes', async () => {
  const { objects, fetcher } = fakeCDN();
  const report = await publish(prefix, [file], { auth, fetcher });
  assert.equal(report.files.length, 1);
  assert.equal([...objects.keys()].at(-1), prefix + '/_manifest.json');
  await publish(prefix, [file], { auth, fetcher });
  await assert.rejects(publish(prefix, [{ ...file, bytes: Buffer.from('changed') }], { auth, fetcher }), /mismatch/);
});

test('corrupt CDN response leaves release manifest absent', async () => {
  const { objects, fetcher } = fakeCDN({ corrupt: true });
  await assert.rejects(publish(prefix, [file], { auth, fetcher }), /mismatch/);
  assert.equal(objects.has(prefix + '/_manifest.json'), false);
});

test('invalid artifact is rejected before any upload', async () => {
  const { objects, fetcher } = fakeCDN();
  await assert.rejects(publish(prefix, [file, { path: '.private/admin.js', bytes: Buffer.from('private') }], { auth, fetcher }), /non-public/);
  assert.equal(objects.size, 0);
});
