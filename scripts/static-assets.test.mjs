import assert from 'node:assert/strict';
import test from 'node:test';
import { imageKey, publishImages, sha } from './static-assets.mjs';

const auth = { keyId: 'test', sign: async () => 'test-signature' };
const file = { name: 'image.svg', bytes: Buffer.from('<svg/>') };
const key = imageKey(file.name, sha(file.bytes));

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

test('publishes only the image under its digest and verifies an idempotent retry', async () => {
  const { objects, fetcher } = fakeCDN();
  await publishImages([file], { auth, fetcher });
  await publishImages([file], { auth, fetcher });
  assert.deepEqual([...objects.keys()], [key]);
});

test('corrupt CDN response fails publication', async () => {
  const { fetcher } = fakeCDN({ corrupt: true });
  await assert.rejects(publishImages([file], { auth, fetcher }), /mismatch/);
});

test('invalid names and non-image files fail before any upload', async () => {
  const { objects, fetcher } = fakeCDN();
  for (const name of ['../image.svg', '.private.svg', 'app.js', 'font.woff2', 'index.html', 'manifest.json', 'doc.pdf', 'video.mp4']) {
    await assert.rejects(publishImages([file, { ...file, name }], { auth, fetcher }), /Invalid blog image key/);
  }
  assert.equal(objects.size, 0);
});
