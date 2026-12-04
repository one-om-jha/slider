import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSliderServer } from './server.mjs';
import { parseGciTownName } from './saves.mjs';

function makeSyntheticIso(path) {
  // Minimal valid 4 MiB GameCube ISO (GAFE01 Rev 0) with DOL + 1 FST file in block 0,
  // and 2 MiB of trailing filler in block 1 that should be dropped by CISO conversion.
  const size = 4 * 1024 * 1024;
  const buf = Buffer.alloc(size);
  buf.write('GAFE01', 0, 'ascii');
  buf[7] = 0; // Rev 0
  buf.writeUInt32BE(0xc2339f3d, 0x1c); // GC magic
  const dolOffset = 0x3000;
  const fstOffset = 0x5000;
  const fstSize = 0x30;
  buf.writeUInt32BE(dolOffset, 0x420);
  buf.writeUInt32BE(fstOffset, 0x424);
  buf.writeUInt32BE(fstSize, 0x428);
  // DOL text0 at offset 0x100, size 0x400
  buf.writeUInt32BE(0x100, dolOffset + 0x00);
  buf.writeUInt32BE(0x400, dolOffset + 0x90);
  // FST root entry: 2 entries (root + 1 file)
  buf[fstOffset] = 1;
  buf.writeUInt32BE(2, fstOffset + 8);
  // FST file 1 at 0x6000, size 0x200
  buf[fstOffset + 12] = 0;
  buf.writeUInt32BE(0x6000, fstOffset + 16);
  buf.writeUInt32BE(0x200, fstOffset + 20);
  buf.write('ACGC-TEST-DATA', 0x6000, 'ascii');
  // Non-zero filler in block 1 (2 MiB .. 4 MiB) that FST does not reference
  buf.fill(0xab, 0x200000);
  writeFileSync(path, buf);
}

function makeSyntheticGci(townName, embeddedName = 'DobutsunomoriP_MURA') {
  const buf = Buffer.alloc(0x30000);
  buf.write('GAFE', 0, 'ascii');
  buf.write(embeddedName, 0x08, 'ascii');
  const townOffset = 0x40 + 0x26000 + 0x9120;
  buf.write(townName.slice(0, 8), townOffset, 'ascii');
  return buf;
}

const work = mkdtempSync(join(tmpdir(), 'slider-test-'));
try {
  const dataDir = join(work, 'data');
  const romsDir = join(work, 'roms');
  const webDir = join(work, 'web');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(romsDir, { recursive: true });
  mkdirSync(webDir, { recursive: true });
  writeFileSync(join(webDir, 'index.html'), '<html>ok</html>');

  // 1. Test auth enforcement when disableAuth=false
  {
    const { server } = createSliderServer({
      dataDir,
      romsDir,
      webDir,
      publicUrl: 'https://slider.example.ts.net',
      oidcIssuer: 'https://id.example.com',
      oidcClientId: 'test-client',
      disableAuth: false,
      log: () => {},
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const unauthApi = await fetch(`${base}/api/slots`);
    assert.equal(unauthApi.status, 401);

    const unauthPage = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(unauthPage.status, 302);
    assert.match(unauthPage.headers.get('location') || '', /^\/auth\/login/);

    await new Promise((r) => server.close(r));
  }

  // 2. Test ROM discovery, ISO -> CISO conversion, ETag 304, and Save Slots API
  {
    makeSyntheticIso(join(romsDir, 'Animal Crossing (USA).iso'));
    const { server } = createSliderServer({
      dataDir,
      romsDir,
      webDir,
      disableAuth: true,
      log: () => {},
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    // Wait for ROM preparation
    const romInfoRes = await fetch(`${base}/api/rom/info?wait=1`);
    assert.equal(romInfoRes.status, 200);
    const romInfo = await romInfoRes.json();
    assert.equal(romInfo.available, true);
    assert.equal(romInfo.format, 'iso');
    // 4 MiB ISO with only block 0 used -> 0x8000 header + 2 MiB block = 2129920 bytes
    assert.equal(romInfo.cisoSize, 0x8000 + 0x200000);

    // Fetch ROM binary + verify CISO magic and ETag 304
    const romRes = await fetch(`${base}/api/rom`);
    assert.equal(romRes.status, 200);
    const etag = romRes.headers.get('etag');
    assert.ok(etag);
    const romBuf = Buffer.from(await romRes.arrayBuffer());
    assert.equal(romBuf.subarray(0, 4).toString('ascii'), 'CISO');
    assert.equal(romBuf.subarray(0x8000, 0x8006).toString('ascii'), 'GAFE01');
    const rom304 = await fetch(`${base}/api/rom`, { headers: { 'if-none-match': etag } });
    assert.equal(rom304.status, 304);

    // Default 3 slots created
    const slots0 = await (await fetch(`${base}/api/slots`)).json();
    assert.equal(slots0.slots.length, 3);
    assert.equal(slots0.activeSlotId, 'slot-1');

    // Reject invalid GCI
    const badRes = await fetch(`${base}/api/slots/slot-1/card/a`, {
      method: 'PUT',
      body: Buffer.from('not-a-gci'),
    });
    assert.equal(badRes.status, 400);

    // Write valid GCI to slot-1 Card A (town "Hyrule")
    const gci1 = makeSyntheticGci('Hyrule');
    assert.equal(parseGciTownName(gci1), 'Hyrule');
    const put1 = await fetch(`${base}/api/slots/slot-1/card/a`, {
      method: 'PUT',
      body: gci1,
    });
    assert.equal(put1.status, 200);
    const put1Json = await put1.json();
    assert.equal(put1Json.slot.cardA.townName, 'Hyrule');

    // Overwrite slot-1 Card A (town "Kanto") -> creates backup of "Hyrule"
    const gci2 = makeSyntheticGci('Kanto');
    const put2 = await fetch(`${base}/api/slots/slot-1/card/a`, {
      method: 'PUT',
      body: gci2,
    });
    assert.equal(put2.status, 200);
    assert.equal((await put2.json()).slot.cardA.townName, 'Kanto');
    const backups = readdirSync(join(dataDir, 'saves', 'slot-1', 'backups'));
    assert.equal(backups.length, 1);

    // Read Card A back
    const readA = await fetch(`${base}/api/slots/slot-1/card/a`);
    assert.equal(readA.status, 200);
    assert.equal(decodeURIComponent(readA.headers.get('x-town-name') || ''), 'Kanto');
    assert.equal(Buffer.compare(Buffer.from(await readA.arrayBuffer()), gci2), 0);

    // Duplicate slot-1 -> new slot has Kanto too
    const dupRes = await fetch(`${base}/api/slots/slot-1/duplicate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Kanto Backup' }),
    });
    assert.equal(dupRes.status, 201);
    const dupJson = await dupRes.json();
    assert.equal(dupJson.slot.cardA.townName, 'Kanto');
    const newSlotId = dupJson.slot.id;

    // Copy slot-1 into slot-2's Card B (for visiting!)
    const copyB = await fetch(`${base}/api/slots/slot-2/copy-to-card-b`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceSlotId: 'slot-1' }),
    });
    assert.equal(copyB.status, 200);
    assert.equal((await copyB.json()).slot.cardB.townName, 'Kanto');

    // Activate slot-2 & rename
    const actRes = await fetch(`${base}/api/slots/slot-2/activate`, { method: 'POST' });
    assert.equal(actRes.status, 200);
    assert.equal((await actRes.json()).activeSlotId, 'slot-2');

    const renRes = await fetch(`${base}/api/slots/${newSlotId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed Slot' }),
    });
    assert.equal(renRes.status, 200);
    assert.equal((await renRes.json()).slot.name, 'Renamed Slot');

    // Delete duplicated slot
    const delRes = await fetch(`${base}/api/slots/${newSlotId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).slots.length, 3);

    await new Promise((r) => server.close(r));
  }

  console.log('ALL SERVER TESTS PASSED');
} finally {
  rmSync(work, { recursive: true, force: true });
}
