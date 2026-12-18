import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writePsd } from 'ag-psd';
import { coverLimit, embeddedCover, hasArtwork } from '../src/library-cover';

test('an embedded PSD image is read from the resource section, without reading the layer planes', async () => {
  // A marker payload exercises section bounds and padding. Decoding is
  // performed separately by the browser, as for embedded VRM portraits.
  const data = new Uint8Array(70001);
  data.set([0xff, 0xd8, 0xff, 0xe0]);
  data.set([0xff, 0xd9], data.length - 2);
  const psd = new Uint8Array(
    writePsd({
      width: 4,
      height: 4,
      children: [],
      imageResources: { thumbnailRaw: { width: 4, height: 4, data } },
    }),
  );
  const end = 34 + new DataView(psd.buffer).getUint32(30);
  let count = 0;
  const extracted = await embeddedCover(coverLimit + 1, async (start, length) => {
    assert.equal(start, count);
    count += length;
    assert.ok(count <= end);
    return psd.slice(start, count);
  });
  assert.equal(extracted.kind, 'jpeg');
  assert.deepEqual(extracted.image, data);
  assert.equal(count, end);
  await assert.rejects(extracted.full(), /上限/);
  assert.equal(count, end);
});

test('oversized artwork cannot trigger a full read and a failed second range cannot reuse stale pixels', async () => {
  const raw = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg">' + ' '.repeat(72000) + '</svg>',
  );
  let bytes = 0;
  const full = await embeddedCover(raw.length, async (offset, n) => {
    assert.equal(offset, bytes);
    bytes += n;
    return raw.slice(offset, offset + n);
  });
  assert.equal(full.kind, 'svg');
  assert.deepEqual(await full.full(), raw);
  assert.equal(bytes, raw.length);
  const stale = await embeddedCover(raw.length, async (offset, n) => {
    if (offset) throw new Error('原稿已改变');
    return raw.slice(0, n);
  });
  await assert.rejects(stale.full(), /已改变/);

  const nrigSource = new Uint8Array(writePsd({ width: 4, height: 4, children: [] }));
  const invalid = nrigSource.slice();
  new DataView(invalid.buffer).setUint32(30, 0xffff_ffff);
  await assert.rejects(
    embeddedCover(invalid.length, async () => invalid),
    /资源不完整/,
  );
  const noThumb = await embeddedCover(nrigSource.length, async () => nrigSource);
  assert.equal(noThumb.kind, 'psd');
  assert.deepEqual(await noThumb.full(), nrigSource);
});

test('uncomposited black or transparent PSD data stays a placeholder while a silhouette is visible', () => {
  assert.equal(hasArtwork(Uint8ClampedArray.of(0, 0, 0, 255, 0, 0, 0, 255)), false);
  assert.equal(hasArtwork(Uint8ClampedArray.of(0, 0, 0, 0, 255, 128, 32, 0)), false);
  assert.equal(hasArtwork(Uint8ClampedArray.of(0, 0, 0, 0, 0, 0, 0, 255)), true);
  assert.equal(hasArtwork(Uint8ClampedArray.of(18, 32, 48, 255, 245, 238, 208, 255)), true);
});
