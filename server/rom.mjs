// Server-side GameCube Animal Crossing (GAFE01 Rev 0) disc image scanner and
// ISO/GCM -> CISO converter with on-disk caching.
// CISO format matches pc/src/pc_disc.c and pc/web/shell-rom.js.

import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  closeSync,
} from 'node:fs';
import { extname, join, relative } from 'node:path';

const CISO_HEADER_SIZE = 0x8000;
const CISO_BLOCK_SIZE = 0x200000; // 2 MiB
const CISO_MAP_OFFSET = 8;
const CISO_MAX_BLOCKS = CISO_HEADER_SIZE - CISO_MAP_OFFSET; // 32760
const GC_MAGIC = 0xc2339f3d;

function isCisoMagic(buf) {
  return (
    buf.length >= 4 &&
    buf[0] === 0x43 &&
    buf[1] === 0x49 &&
    buf[2] === 0x53 &&
    buf[3] === 0x4f
  );
}

function readAt(fd, offset, length) {
  const buf = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function validateGcHeader(hdr) {
  if (hdr.length < 0x20) return { ok: false, reason: 'file too small' };
  const magic = hdr.readUInt32BE(0x1c);
  if (magic !== GC_MAGIC) return { ok: false, reason: 'not a GameCube disc image' };
  const gameId = hdr.subarray(0, 6).toString('ascii');
  const rev = hdr[7];
  if (gameId !== 'GAFE01') {
    return { ok: false, reason: `wrong game (${gameId}), expected GAFE01` };
  }
  if (rev !== 0) {
    return { ok: false, reason: `unsupported revision (${rev}), expected Rev 0` };
  }
  return { ok: true, gameId, rev };
}

function inspectCandidate(filePath) {
  let fd;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 0x440) return null;
    fd = openSync(filePath, 'r');
    const head = readAt(fd, 0, 0x20);
    if (isCisoMagic(head)) {
      if (st.size < CISO_HEADER_SIZE + 0x20) return null;
      const blockSize = head.readUInt32LE(4);
      const map0 = readAt(fd, CISO_MAP_OFFSET, 1)[0];
      if (!blockSize || !map0) return null;
      const gcHdr = readAt(fd, CISO_HEADER_SIZE, 0x20);
      const v = validateGcHeader(gcHdr);
      if (!v.ok) return null;
      return {
        path: filePath,
        format: 'ciso',
        size: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
      };
    }
    const v = validateGcHeader(head);
    if (!v.ok) return null;
    return {
      path: filePath,
      format: 'iso',
      size: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function scanDirectory(rootDir, maxDepth = 3) {
  const candidates = [];
  const rvzHints = [];

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = extname(ent.name).toLowerCase();
      if (ext === '.ciso' || ext === '.iso' || ext === '.gcm') {
        candidates.push({ full, ext });
      } else if (
        ext === '.rvz' &&
        /animal.*crossing|gafe/i.test(ent.name)
      ) {
        rvzHints.push(relative(rootDir, full));
      }
    }
  }

  walk(rootDir, 0);
  // Prefer already-compressed .ciso if multiple copies exist.
  candidates.sort((a, b) => {
    const rank = (e) => (e === '.ciso' ? 0 : e === '.gcm' ? 1 : 2);
    return rank(a.ext) - rank(b.ext) || a.full.localeCompare(b.full);
  });
  return { candidates, rvzHints };
}

function buildFstBlockMap(fd, isoSize, numBlocks) {
  const used = new Uint8Array(numBlocks);
  const markRange = (start, end) => {
    const clampedEnd = Math.min(end, isoSize);
    if (clampedEnd <= start) return;
    const first = Math.floor(start / CISO_BLOCK_SIZE);
    const last = Math.floor((clampedEnd - 1) / CISO_BLOCK_SIZE);
    for (let b = first; b <= last && b < numBlocks; b++) {
      used[b] = 1;
    }
  };

  const hdr = readAt(fd, 0, 0x440);
  const dolOffset = hdr.readUInt32BE(0x420);
  const fstOffset = hdr.readUInt32BE(0x424);
  const fstSize = hdr.readUInt32BE(0x428);
  markRange(0, Math.max(0x2440, dolOffset));

  const dolHdr = readAt(fd, dolOffset, 0x100);
  let dolEnd = dolOffset + 0x100;
  for (let i = 0; i < 7; i++) {
    const off = dolHdr.readUInt32BE(0x00 + i * 4);
    const size = dolHdr.readUInt32BE(0x90 + i * 4);
    if (size > 0) dolEnd = Math.max(dolEnd, dolOffset + off + size);
  }
  for (let i = 0; i < 11; i++) {
    const off = dolHdr.readUInt32BE(0x1c + i * 4);
    const size = dolHdr.readUInt32BE(0xac + i * 4);
    if (size > 0) dolEnd = Math.max(dolEnd, dolOffset + off + size);
  }
  markRange(dolOffset, dolEnd);

  markRange(fstOffset, fstOffset + fstSize);

  const fstBytes = readAt(fd, fstOffset, fstSize);
  const numEntries = fstBytes.readUInt32BE(0x08);
  for (let i = 1; i < numEntries; i++) {
    const entryOff = i * 12;
    if (entryOff + 12 > fstBytes.length) break;
    if (fstBytes[entryOff] === 0) {
      const fileOff = fstBytes.readUInt32BE(entryOff + 4);
      const fileSize = fstBytes.readUInt32BE(entryOff + 8);
      markRange(fileOff, fileOff + fileSize);
    }
  }
  return used;
}

async function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const rs = createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex').slice(0, 24)));
  });
}

async function convertIsoToCiso(sourcePath, isoSize, outPath) {
  const numBlocks = Math.ceil(isoSize / CISO_BLOCK_SIZE);
  if (numBlocks > CISO_MAX_BLOCKS) {
    throw new Error('ISO exceeds CISO maximum block count');
  }
  const tmpPath = `${outPath}.tmp-${process.pid}-${Date.now()}`;
  const fd = openSync(sourcePath, 'r');
  try {
    const used = buildFstBlockMap(fd, isoSize, numBlocks);
    const header = Buffer.alloc(CISO_HEADER_SIZE);
    header[0] = 0x43;
    header[1] = 0x49;
    header[2] = 0x53;
    header[3] = 0x4f;
    header.writeUInt32LE(CISO_BLOCK_SIZE, 4);
    for (let i = 0; i < numBlocks; i++) {
      if (used[i]) header[CISO_MAP_OFFSET + i] = 1;
    }

    const hash = createHash('sha256');
    const ws = createWriteStream(tmpPath);
    const writeChunk = (buf) =>
      new Promise((resolve, reject) => {
        hash.update(buf);
        if (ws.write(buf)) {
          resolve();
        } else {
          const onDrain = () => {
            ws.off('error', onError);
            resolve();
          };
          const onError = (err) => {
            ws.off('drain', onDrain);
            reject(err);
          };
          ws.once('drain', onDrain);
          ws.once('error', onError);
        }
      });

    try {
      await writeChunk(header);
      const blockBuf = Buffer.alloc(CISO_BLOCK_SIZE);
      for (let i = 0; i < numBlocks; i++) {
        if (!used[i]) continue;
        const start = i * CISO_BLOCK_SIZE;
        const want = Math.min(CISO_BLOCK_SIZE, isoSize - start);
        blockBuf.fill(0);
        let got = 0;
        while (got < want) {
          const n = readSync(fd, blockBuf, got, want - got, start + got);
          if (n <= 0) break;
          got += n;
        }
        await writeChunk(Buffer.from(blockBuf));
      }
      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        ws.end();
      });
    } catch (err) {
      ws.destroy();
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }

    renameSync(tmpPath, outPath);
    const cisoSize = statSync(outPath).size;
    return { cisoSize, etag: hash.digest('hex').slice(0, 24) };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}

export function createRomStore({ romsDir, cacheDir, log }) {
  mkdirSync(cacheDir, { recursive: true });
  const cacheCisoPath = join(cacheDir, 'ac-gafe01.ciso');
  const cacheMetaPath = join(cacheDir, 'ac-gafe01.meta.json');

  let cachedMeta = null;
  let preparePromise = null;

  function loadMetaFromDisk() {
    try {
      return JSON.parse(readFileSync(cacheMetaPath, 'utf8'));
    } catch {
      return null;
    }
  }

  function saveMetaToDisk(meta) {
    const tmp = `${cacheMetaPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(meta, null, 2));
    renameSync(tmp, cacheMetaPath);
  }

  function findSource() {
    if (!existsSync(romsDir)) {
      return { found: null, rvzHints: [], error: `ROM directory not mounted: ${romsDir}` };
    }
    const { candidates, rvzHints } = scanDirectory(romsDir);
    for (const c of candidates) {
      const info = inspectCandidate(c.full);
      if (info) {
        return { found: info, rvzHints, error: null };
      }
    }
    return { found: null, rvzHints, error: null };
  }

  async function ensureReady() {
    const { found, rvzHints, error } = findSource();
    if (!found) {
      let hint = `Place your Animal Crossing (USA Rev 0, GAFE01) .iso, .gcm, or .ciso in ${romsDir}.`;
      if (rvzHints.length > 0) {
        hint = `Found ${rvzHints[0]} (.rvz). Slider requires .iso, .gcm, or .ciso (convert RVZ to ISO with dolphin-tool).`;
      }
      return {
        available: false,
        preparing: false,
        error: error || 'No Animal Crossing (GAFE01 Rev 0) disc image found on server.',
        hint,
      };
    }

    if (!cachedMeta) cachedMeta = loadMetaFromDisk();

    const relName = relative(romsDir, found.path);
    const metaMatches =
      cachedMeta &&
      cachedMeta.sourcePath === found.path &&
      cachedMeta.sourceSize === found.size &&
      cachedMeta.sourceMtimeMs === found.mtimeMs &&
      existsSync(cachedMeta.servePath);

    if (metaMatches) {
      return {
        available: true,
        preparing: false,
        filename: relName,
        format: found.format,
        sourceSize: found.size,
        cisoSize: cachedMeta.cisoSize,
        etag: cachedMeta.etag,
        servePath: cachedMeta.servePath,
      };
    }

    if (!preparePromise) {
      preparePromise = (async () => {
        try {
          if (found.format === 'ciso') {
            log?.({ type: 'rom_index_ciso', file: relName, size: found.size });
            const etag = await hashFileSha256(found.path);
            const meta = {
              sourcePath: found.path,
              sourceSize: found.size,
              sourceMtimeMs: found.mtimeMs,
              servePath: found.path,
              cisoSize: found.size,
              etag,
              preparedAt: new Date().toISOString(),
            };
            cachedMeta = meta;
            saveMetaToDisk(meta);
          } else {
            log?.({ type: 'rom_convert_start', file: relName, size: found.size });
            const { cisoSize, etag } = await convertIsoToCiso(
              found.path,
              found.size,
              cacheCisoPath
            );
            const meta = {
              sourcePath: found.path,
              sourceSize: found.size,
              sourceMtimeMs: found.mtimeMs,
              servePath: cacheCisoPath,
              cisoSize,
              etag,
              preparedAt: new Date().toISOString(),
            };
            cachedMeta = meta;
            saveMetaToDisk(meta);
            log?.({ type: 'rom_convert_done', file: relName, cisoSize, etag });
          }
        } finally {
          preparePromise = null;
        }
      })();
    }

    await preparePromise;
    return {
      available: true,
      preparing: false,
      filename: relName,
      format: found.format,
      sourceSize: found.size,
      cisoSize: cachedMeta.cisoSize,
      etag: cachedMeta.etag,
      servePath: cachedMeta.servePath,
    };
  }

  // Non-blocking status check that starts conversion in background if needed.
  async function getInfo({ wait = false } = {}) {
    if (wait) {
      try {
        return await ensureReady();
      } catch (err) {
        return {
          available: false,
          preparing: false,
          error: `ROM preparation failed: ${err?.message || err}`,
        };
      }
    }
    const { found, rvzHints, error } = findSource();
    if (!found) {
      let hint = `Place your Animal Crossing (USA Rev 0, GAFE01) .iso, .gcm, or .ciso in /mnt/user/games/roms/ngc/.`;
      if (rvzHints.length > 0) {
        hint = `Found ${rvzHints[0]} (.rvz). Slider requires .iso, .gcm, or .ciso.`;
      }
      return {
        available: false,
        preparing: false,
        error: error || 'No Animal Crossing (GAFE01 Rev 0) disc image found on server.',
        hint,
      };
    }

    if (!cachedMeta) cachedMeta = loadMetaFromDisk();
    const relName = relative(romsDir, found.path);
    const metaMatches =
      cachedMeta &&
      cachedMeta.sourcePath === found.path &&
      cachedMeta.sourceSize === found.size &&
      cachedMeta.sourceMtimeMs === found.mtimeMs &&
      existsSync(cachedMeta.servePath);

    if (metaMatches) {
      return {
        available: true,
        preparing: false,
        filename: relName,
        format: found.format,
        sourceSize: found.size,
        cisoSize: cachedMeta.cisoSize,
        etag: cachedMeta.etag,
        servePath: cachedMeta.servePath,
      };
    }

    // Kick off background conversion so UI can poll or wait cleanly.
    if (!preparePromise) {
      ensureReady().catch((err) => {
        log?.({ type: 'rom_prepare_error', error: String(err) });
      });
    }
    return {
      available: false,
      preparing: true,
      filename: relName,
      format: found.format,
      sourceSize: found.size,
    };
  }

  return { getInfo, ensureReady };
}
