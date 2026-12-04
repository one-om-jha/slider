// Persistent server-side save slot storage for Slider (Animal Crossing GC).
// Each slot stores card_a/DobutsunomoriP_MURA.gci, optional card_b/*.gci,
// and keeps rolling timestamped backups on every overwrite or delete.

import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

export const CARD_A_GCI = 'DobutsunomoriP_MURA.gci';
const MAX_GCI_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap (AC GCI is ~458 KB)
const MAX_BACKUPS_PER_CARD = 10;
const TOWN_NAME_OFFSET = 0x40 + 0x26000 + 0x9120; // 0x2F160 (GAFE01 Rev 0)
const TOWN_NAME_LENGTH = 8;

function decodeAcCharUS(b) {
  if (b === 0x00) return null;
  if (b === 0x20) return ' ';
  if (b >= 0x30 && b <= 0x39) return String.fromCharCode(b);
  if (b >= 0x41 && b <= 0x5a) return String.fromCharCode(b);
  if (b >= 0x61 && b <= 0x7a) return String.fromCharCode(b);
  if (
    b === 0x21 ||
    b === 0x26 ||
    b === 0x27 ||
    b === 0x2c ||
    b === 0x2d ||
    b === 0x2e ||
    b === 0x3f ||
    b === 0x40
  ) {
    return String.fromCharCode(b);
  }
  return '?';
}

export function parseGciTownName(buf) {
  if (!buf || buf.length < TOWN_NAME_OFFSET + TOWN_NAME_LENGTH) return null;
  let name = '';
  for (let i = 0; i < TOWN_NAME_LENGTH; i++) {
    const ch = decodeAcCharUS(buf[TOWN_NAME_OFFSET + i]);
    if (ch === null) break;
    name += ch;
  }
  name = name.replace(/\s+$/, '');
  return name || null;
}

export function readGciFileName(buf) {
  if (!buf || buf.length < 0x28) return '';
  let name = '';
  for (let i = 0x08; i < 0x28; i++) {
    const c = buf[i];
    if (c === 0) break;
    name += String.fromCharCode(c);
  }
  return name;
}

export function validateGciBuffer(buf, card) {
  if (!Buffer.isBuffer(buf) || buf.length < 0x40) {
    return { ok: false, error: 'File is too small to be a valid .gci save.' };
  }
  if (buf.length > MAX_GCI_BYTES) {
    return { ok: false, error: 'Save file exceeds maximum allowed size (2 MiB).' };
  }
  if (buf[0] !== 0x47 || buf[1] !== 0x41 || buf[2] !== 0x46 || buf[3] !== 0x45) {
    return { ok: false, error: 'Not a USA Animal Crossing GCI (gameName must be GAFE).' };
  }
  const embedded = readGciFileName(buf);
  if (card === 'a') {
    if (embedded !== 'DobutsunomoriP_MURA') {
      return {
        ok: false,
        error: `Slot A requires DobutsunomoriP_MURA, got "${embedded || '(empty)'}".`,
      };
    }
    return { ok: true, filename: CARD_A_GCI };
  }
  if (card === 'b') {
    if (!embedded) {
      return { ok: false, error: 'GCI has an empty embedded filename.' };
    }
    const safe = embedded.replace(/[^A-Za-z0-9_.-]/g, '_');
    return { ok: true, filename: `${safe}.gci` };
  }
  return { ok: false, error: 'Invalid card (expected "a" or "b").' };
}

function sanitizeSlotName(raw) {
  const name = typeof raw === 'string' ? raw.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (!name) return { error: 'Slot name is required.' };
  if (/[\p{C}]/u.test(name)) return { error: 'Slot name cannot contain control characters.' };
  if ([...name].length > 48) return { error: 'Slot name must be 48 characters or fewer.' };
  return { name };
}

function isSafeSlotId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id);
}

function listGcis(dir) {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((n) => /\.gci$/i.test(n) && !n.startsWith('.'))
      .sort();
  } catch {
    return [];
  }
}

export function createSaveStore({ savesDir, log }) {
  mkdirSync(savesDir, { recursive: true });
  const indexPath = join(savesDir, 'slots.json');

  function slotDir(id) {
    return join(savesDir, id);
  }
  function cardDir(id, card) {
    return join(savesDir, id, card === 'a' ? 'card_a' : 'card_b');
  }
  function backupDir(id) {
    return join(savesDir, id, 'backups');
  }

  function writeJsonAtomic(filePath, value) {
    const tmp = `${filePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(value, null, 2));
    renameSync(tmp, filePath);
  }

  function writeBinaryAtomic(filePath, buf) {
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, buf);
    renameSync(tmp, filePath);
  }

  function ensureSlotDirs(id) {
    mkdirSync(cardDir(id, 'a'), { recursive: true });
    mkdirSync(cardDir(id, 'b'), { recursive: true });
    mkdirSync(backupDir(id), { recursive: true });
  }

  function loadIndex() {
    let data = null;
    if (existsSync(indexPath)) {
      try {
        data = JSON.parse(readFileSync(indexPath, 'utf8'));
      } catch (err) {
        log?.({ type: 'saves_index_corrupt', error: String(err) });
      }
    }
    if (!data || !Array.isArray(data.slots) || data.slots.length === 0) {
      const now = new Date().toISOString();
      data = {
        activeSlotId: 'slot-1',
        slots: [
          { id: 'slot-1', name: 'Slot 1', createdAt: now, updatedAt: now },
          { id: 'slot-2', name: 'Slot 2', createdAt: now, updatedAt: now },
          { id: 'slot-3', name: 'Slot 3', createdAt: now, updatedAt: now },
        ],
      };
      for (const s of data.slots) ensureSlotDirs(s.id);
      writeJsonAtomic(indexPath, data);
    } else {
      for (const s of data.slots) ensureSlotDirs(s.id);
      if (!data.slots.some((s) => s.id === data.activeSlotId)) {
        data.activeSlotId = data.slots[0].id;
        writeJsonAtomic(indexPath, data);
      }
    }
    return data;
  }

  let state = loadIndex();

  function saveIndex() {
    writeJsonAtomic(indexPath, state);
  }

  function describeCard(id, card) {
    const dir = cardDir(id, card);
    const files = listGcis(dir);
    if (files.length === 0) {
      return { present: false, townName: null, filename: null, size: 0, updatedAt: null };
    }
    const fname = card === 'a' && files.includes(CARD_A_GCI) ? CARD_A_GCI : files[0];
    const full = join(dir, fname);
    try {
      const st = statSync(full);
      const buf = readFileSync(full);
      return {
        present: true,
        townName: parseGciTownName(buf),
        filename: fname,
        size: st.size,
        updatedAt: st.mtime.toISOString(),
      };
    } catch {
      return { present: false, townName: null, filename: null, size: 0, updatedAt: null };
    }
  }

  function describeSlot(slot) {
    return {
      id: slot.id,
      name: slot.name,
      createdAt: slot.createdAt,
      updatedAt: slot.updatedAt,
      active: slot.id === state.activeSlotId,
      cardA: describeCard(slot.id, 'a'),
      cardB: describeCard(slot.id, 'b'),
    };
  }

  function listSlots() {
    return {
      activeSlotId: state.activeSlotId,
      slots: state.slots.map(describeSlot),
    };
  }

  function getSlotRecord(id) {
    if (!isSafeSlotId(id)) return null;
    return state.slots.find((s) => s.id === id) || null;
  }

  function backupExistingCard(id, card) {
    const dir = cardDir(id, card);
    const bdir = backupDir(id);
    mkdirSync(bdir, { recursive: true });
    const files = listGcis(dir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const f of files) {
      const src = join(dir, f);
      const dst = join(bdir, `card_${card}-${stamp}-${basename(f)}`);
      try {
        copyFileSync(src, dst);
      } catch {
        // best effort
      }
    }
    // Prune older backups for this card.
    try {
      const prefix = `card_${card}-`;
      const existing = readdirSync(bdir)
        .filter((n) => n.startsWith(prefix))
        .sort();
      while (existing.length > MAX_BACKUPS_PER_CARD) {
        const old = existing.shift();
        try {
          unlinkSync(join(bdir, old));
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  function createSlot(rawName) {
    const parsed = sanitizeSlotName(rawName || `Slot ${state.slots.length + 1}`);
    if (parsed.error) return { status: 400, error: parsed.error };
    const id = `slot-${randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = { id, name: parsed.name, createdAt: now, updatedAt: now };
    ensureSlotDirs(id);
    state.slots.push(record);
    saveIndex();
    log?.({ type: 'slot_created', id, name: parsed.name });
    return { status: 201, slot: describeSlot(record), list: listSlots() };
  }

  function renameSlot(id, rawName) {
    const record = getSlotRecord(id);
    if (!record) return { status: 404, error: 'Slot not found.' };
    const parsed = sanitizeSlotName(rawName);
    if (parsed.error) return { status: 400, error: parsed.error };
    record.name = parsed.name;
    record.updatedAt = new Date().toISOString();
    saveIndex();
    log?.({ type: 'slot_renamed', id, name: parsed.name });
    return { status: 200, slot: describeSlot(record), list: listSlots() };
  }

  function activateSlot(id) {
    const record = getSlotRecord(id);
    if (!record) return { status: 404, error: 'Slot not found.' };
    state.activeSlotId = record.id;
    saveIndex();
    log?.({ type: 'slot_activated', id });
    return { status: 200, activeSlotId: state.activeSlotId, list: listSlots() };
  }

  function duplicateSlot(id, rawName) {
    const src = getSlotRecord(id);
    if (!src) return { status: 404, error: 'Source slot not found.' };
    const defaultName = `${src.name} (Copy)`.slice(0, 48);
    const parsed = sanitizeSlotName(rawName || defaultName);
    if (parsed.error) return { status: 400, error: parsed.error };
    const newId = `slot-${randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = { id: newId, name: parsed.name, createdAt: now, updatedAt: now };
    ensureSlotDirs(newId);
    for (const card of ['a', 'b']) {
      const sdir = cardDir(src.id, card);
      const ddir = cardDir(newId, card);
      for (const f of listGcis(sdir)) {
        copyFileSync(join(sdir, f), join(ddir, f));
      }
    }
    state.slots.push(record);
    saveIndex();
    log?.({ type: 'slot_duplicated', from: src.id, to: newId, name: parsed.name });
    return { status: 201, slot: describeSlot(record), list: listSlots() };
  }

  function deleteSlot(id) {
    const record = getSlotRecord(id);
    if (!record) return { status: 404, error: 'Slot not found.' };
    if (state.slots.length <= 1) {
      return { status: 400, error: 'Cannot delete the last remaining save slot.' };
    }
    const trashRoot = join(savesDir, '.trash');
    mkdirSync(trashRoot, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const srcDir = slotDir(id);
    if (existsSync(srcDir)) {
      try {
        renameSync(srcDir, join(trashRoot, `${id}-${stamp}`));
      } catch {
        rmSync(srcDir, { recursive: true, force: true });
      }
    }
    state.slots = state.slots.filter((s) => s.id !== id);
    if (state.activeSlotId === id) {
      state.activeSlotId = state.slots[0].id;
    }
    saveIndex();
    log?.({ type: 'slot_deleted', id });
    return { status: 200, list: listSlots() };
  }

  function readCard(id, card) {
    const record = getSlotRecord(id);
    if (!record) return { status: 404, error: 'Slot not found.' };
    if (card !== 'a' && card !== 'b') return { status: 400, error: 'Invalid card.' };
    const dir = cardDir(id, card);
    const files = listGcis(dir);
    if (files.length === 0) return { status: 404, error: 'Empty card.' };
    const fname = card === 'a' && files.includes(CARD_A_GCI) ? CARD_A_GCI : files[0];
    const full = join(dir, fname);
    const buf = readFileSync(full);
    const st = statSync(full);
    return {
      status: 200,
      buffer: buf,
      filename: fname,
      townName: parseGciTownName(buf),
      updatedAt: st.mtime.toISOString(),
    };
  }

  function writeCard(id, card, buf) {
    const record = getSlotRecord(id);
    if (!record) return { status: 404, error: 'Slot not found.' };
    const check = validateGciBuffer(buf, card);
    if (!check.ok) return { status: 400, error: check.error };

    ensureSlotDirs(id);
    const dir = cardDir(id, card);
    const existing = listGcis(dir);
    if (existing.length > 0) {
      backupExistingCard(id, card);
      // Keep Card B single-file so switching/replacing is deterministic.
      if (card === 'b') {
        for (const f of existing) {
          if (f !== check.filename) {
            try {
              unlinkSync(join(dir, f));
            } catch {
              // ignore
            }
          }
        }
      }
    }
    writeBinaryAtomic(join(dir, check.filename), buf);
    record.updatedAt = new Date().toISOString();
    saveIndex();
    log?.({
      type: 'card_saved',
      slotId: id,
      card,
      filename: check.filename,
      bytes: buf.length,
      town: parseGciTownName(buf),
    });
    return { status: 200, slot: describeSlot(record), list: listSlots() };
  }

  function clearCard(id, card) {
    const record = getSlotRecord(id);
    if (!record) return { status: 404, error: 'Slot not found.' };
    if (card !== 'a' && card !== 'b') return { status: 400, error: 'Invalid card.' };
    const dir = cardDir(id, card);
    const existing = listGcis(dir);
    if (existing.length > 0) {
      backupExistingCard(id, card);
      for (const f of existing) {
        try {
          unlinkSync(join(dir, f));
        } catch {
          // ignore
        }
      }
      record.updatedAt = new Date().toISOString();
      saveIndex();
      log?.({ type: 'card_cleared', slotId: id, card });
    }
    return { status: 200, slot: describeSlot(record), list: listSlots() };
  }

  function copySlotToCardB(targetId, sourceId) {
    const target = getSlotRecord(targetId);
    const source = getSlotRecord(sourceId);
    if (!target) return { status: 404, error: 'Target slot not found.' };
    if (!source) return { status: 404, error: 'Source slot not found.' };
    const cardA = readCard(source.id, 'a');
    if (cardA.status !== 200) {
      return { status: 400, error: `Slot "${source.name}" has no Card A save to visit.` };
    }
    return writeCard(target.id, 'b', cardA.buffer);
  }

  return {
    listSlots,
    createSlot,
    renameSlot,
    activateSlot,
    duplicateSlot,
    deleteSlot,
    readCard,
    writeCard,
    clearCard,
    copySlotToCardB,
  };
}
