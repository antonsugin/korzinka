import { randomInt } from "node:crypto";
import { redis } from "./redis.js";
import type {
  AddItemInput,
  AddItemsResult,
  CartItem,
  CartState,
  Category,
  CleanCheckedResult,
  ClearWithBackupResult,
  EditItemInput,
  EditItemsResult,
  FrequentItem,
  PickerSession,
  RemoveItemsResult,
  RestoreBackupResult,
  ToggleItemResult,
} from "./types.js";

const DEDUP_TTL_SECONDS = 300;
const BACKUP_TTL_SECONDS = 86_400;
const PICKER_TTL_SECONDS = 900;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const ID_LENGTH = 6;

const dedupKey = (updateId: number): string => `dedup:update:${updateId}`;
const stateKey = (chatId: number): string => `cart:${chatId}:state`;
const backupKey = (chatId: number): string => `cart:${chatId}:backup`;
const freqKey = (chatId: number): string => `cart:${chatId}:freq`;
const metaKey = (chatId: number): string => `cart:${chatId}:meta`;
const pickerKey = (chatId: number, userId: number): string =>
  `cart:${chatId}:picker:${userId}`;

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function toCategory(value: unknown): Category {
  const num = typeof value === "number" ? value : Number(value);
  if (num === 1 || num === 2 || num === 3 || num === 4 || num === 5 || num === 6) {
    return num;
  }
  return 5;
}

function generateItemId(existingIds: Set<string>): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    let id = "";
    for (let i = 0; i < ID_LENGTH; i++) {
      id += ID_ALPHABET[randomInt(0, ID_ALPHABET.length)];
    }
    if (!existingIds.has(id)) {
      existingIds.add(id);
      return id;
    }
  }
  throw new Error("Failed to generate a unique cart item ID");
}

function createEmptyState(): CartState {
  return {
    pinnedMessageId: null,
    items: [],
    lastEcho: null,
    updatedAt: Date.now(),
  };
}

export async function claimUpdate(updateId: number): Promise<boolean> {
  const result = await redis.set(dedupKey(updateId), "1", {
    nx: true,
    ex: DEDUP_TTL_SECONDS,
  });
  return result === "OK";
}

export async function getState(chatId: number): Promise<CartState> {
  const raw = await redis.get<CartState>(stateKey(chatId));
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) {
    return createEmptyState();
  }
  return {
    pinnedMessageId: typeof raw.pinnedMessageId === "number" ? raw.pinnedMessageId : null,
    items: raw.items,
    lastEcho: typeof raw.lastEcho === "string" ? raw.lastEcho : null,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
  };
}

export async function saveState(chatId: number, state: CartState): Promise<CartState> {
  const nextState: CartState = {
    ...state,
    updatedAt: Date.now(),
  };
  await redis.set(stateKey(chatId), nextState);
  return nextState;
}

export async function hasBackup(chatId: number): Promise<boolean> {
  const exists = await redis.exists(backupKey(chatId));
  return exists === 1;
}

export async function addItems(
  chatId: number,
  incoming: AddItemInput[],
  lastEcho?: string | null
): Promise<AddItemsResult> {
  const state = await getState(chatId);
  const existingIds = new Set(state.items.map((item) => item.id));
  const seenBatchKeys = new Set<string>();

  const added: CartItem[] = [];
  const unchecked: CartItem[] = [];
  const skippedDuplicates: string[] = [];
  const freqUpdates: Array<{ name: string; category: Category }> = [];

  const baseNow = Date.now();
  let offset = 0;

  for (const rawItem of incoming) {
    const trimmedName = rawItem.name.trim();
    if (!trimmedName) continue;

    const key = normalizeName(trimmedName);
    if (seenBatchKeys.has(key)) {
      skippedDuplicates.push(trimmedName);
      continue;
    }
    seenBatchKeys.add(key);

    const category = toCategory(rawItem.category);
    const existing = state.items.find((item) => normalizeName(item.name) === key);

    if (existing) {
      if (!existing.checked) {
        skippedDuplicates.push(trimmedName);
        continue;
      }

      // Re-adding a checked item unchecks it and moves it back into active items.
      existing.checked = false;
      existing.name = trimmedName;
      existing.category = category;
      existing.addedAt = baseNow + offset++;
      unchecked.push(existing);
      freqUpdates.push({ name: trimmedName, category });
      continue;
    }

    const created: CartItem = {
      id: generateItemId(existingIds),
      name: trimmedName,
      category,
      checked: false,
      addedAt: baseNow + offset++,
    };
    state.items.push(created);
    added.push(created);
    freqUpdates.push({ name: trimmedName, category });
  }

  if (lastEcho !== undefined) {
    state.lastEcho = lastEcho;
  }

  const nextState: CartState = {
    ...state,
    updatedAt: Date.now(),
  };

  const pipeline = redis.pipeline();
  pipeline.set(stateKey(chatId), nextState);

  if (freqUpdates.length > 0) {
    const metaPayload: Record<string, string> = {};
    for (const entry of freqUpdates) {
      pipeline.zincrby(freqKey(chatId), 1, entry.name);
      metaPayload[entry.name] = String(entry.category);
    }
    pipeline.hset(metaKey(chatId), metaPayload);
  }

  await pipeline.exec();

  return {
    state: nextState,
    added,
    unchecked,
    skippedDuplicates,
  };
}

export async function toggleItem(
  chatId: number,
  itemId: string
): Promise<ToggleItemResult> {
  const state = await getState(chatId);
  const target = state.items.find((item) => item.id === itemId);
  if (!target) {
    return { state, item: null };
  }

  target.checked = !target.checked;
  const saved = await saveState(chatId, state);
  return { state: saved, item: target };
}

export async function removeItems(
  chatId: number,
  itemIds: string[],
  lastEcho?: string | null
): Promise<RemoveItemsResult> {
  const state = await getState(chatId);
  const idSet = new Set(itemIds);
  const removed: CartItem[] = [];
  const remaining: CartItem[] = [];

  for (const item of state.items) {
    if (idSet.has(item.id)) {
      removed.push(item);
    } else {
      remaining.push(item);
    }
  }

  state.items = remaining;
  if (lastEcho !== undefined) {
    state.lastEcho = lastEcho;
  }

  const saved = await saveState(chatId, state);
  return { state: saved, removed };
}

export async function editItems(
  chatId: number,
  edits: EditItemInput[],
  lastEcho?: string | null
): Promise<EditItemsResult> {
  const state = await getState(chatId);
  const edited: Array<{ id: string; oldName: string; newName: string }> = [];
  const metaUpdates: Record<string, string> = {};
  const idsToDrop = new Set<string>();

  for (const edit of edits) {
    const trimmedNewName = edit.newName.trim();
    if (!trimmedNewName) continue;

    const target = state.items.find(
      (item) => item.id === edit.id && !idsToDrop.has(item.id)
    );
    if (!target) continue;

    const oldName = target.name;
    if (oldName === trimmedNewName) continue;

    const conflict = state.items.find(
      (item) =>
        item.id !== target.id &&
        !idsToDrop.has(item.id) &&
        normalizeName(item.name) === normalizeName(trimmedNewName)
    );

    if (conflict) {
      if (!conflict.checked) {
        // An active unchecked item with the new name already exists; drop the renamed duplicate.
        idsToDrop.add(target.id);
        edited.push({ id: target.id, oldName, newName: trimmedNewName });
        continue;
      }
      // Conflict is checked; drop the old checked copy and keep the renamed item.
      idsToDrop.add(conflict.id);
    }

    target.name = trimmedNewName;
    edited.push({ id: target.id, oldName, newName: trimmedNewName });
    metaUpdates[trimmedNewName] = String(target.category);
  }

  if (idsToDrop.size > 0) {
    state.items = state.items.filter((item) => !idsToDrop.has(item.id));
  }

  if (lastEcho !== undefined) {
    state.lastEcho = lastEcho;
  }

  const nextState: CartState = {
    ...state,
    updatedAt: Date.now(),
  };

  const pipeline = redis.pipeline();
  pipeline.set(stateKey(chatId), nextState);
  if (Object.keys(metaUpdates).length > 0) {
    pipeline.hset(metaKey(chatId), metaUpdates);
  }
  await pipeline.exec();

  return { state: nextState, edited };
}

export async function cleanChecked(chatId: number): Promise<CleanCheckedResult> {
  const state = await getState(chatId);
  const before = state.items.length;
  state.items = state.items.filter((item) => !item.checked);
  const removedCount = before - state.items.length;

  const saved = await saveState(chatId, state);
  return { state: saved, removedCount };
}

export async function clearWithBackup(
  chatId: number
): Promise<ClearWithBackupResult> {
  const state = await getState(chatId);
  const backedUpCount = state.items.length;

  const nextState: CartState = {
    ...state,
    items: [],
    lastEcho: null,
    updatedAt: Date.now(),
  };

  const pipeline = redis.pipeline();
  if (backedUpCount > 0) {
    pipeline.set(backupKey(chatId), state.items, { ex: BACKUP_TTL_SECONDS });
  }
  pipeline.set(stateKey(chatId), nextState);
  await pipeline.exec();

  return { state: nextState, backedUpCount };
}

export async function restoreBackup(chatId: number): Promise<RestoreBackupResult> {
  const [state, backup] = await Promise.all([
    getState(chatId),
    redis.get<CartItem[]>(backupKey(chatId)),
  ]);

  if (!Array.isArray(backup) || backup.length === 0) {
    return { state, restored: false };
  }

  const nextState: CartState = {
    ...state,
    items: backup,
    lastEcho: null,
    updatedAt: Date.now(),
  };

  const pipeline = redis.pipeline();
  pipeline.set(stateKey(chatId), nextState);
  pipeline.del(backupKey(chatId));
  await pipeline.exec();

  return { state: nextState, restored: true };
}

export async function getFrequentItems(
  chatId: number,
  limit = 15
): Promise<FrequentItem[]> {
  const state = await getState(chatId);
  const activeUnchecked = new Set(
    state.items
      .filter((item) => !item.checked)
      .map((item) => normalizeName(item.name))
  );

  const fetchCount = Math.max(limit + activeUnchecked.size + 10, 40);
  const [rankedNames, metaMap] = await Promise.all([
    redis.zrange<string[]>(freqKey(chatId), 0, fetchCount - 1, { rev: true }),
    redis.hgetall<Record<string, string | number>>(metaKey(chatId)),
  ]);

  if (!Array.isArray(rankedNames) || rankedNames.length === 0) {
    return [];
  }

  const result: FrequentItem[] = [];
  const seen = new Set<string>();

  for (const rawName of rankedNames) {
    const name = String(rawName).trim();
    if (!name) continue;
    const key = normalizeName(name);
    if (activeUnchecked.has(key) || seen.has(key)) continue;
    seen.add(key);

    const category = toCategory(metaMap?.[name]);
    result.push({ name, category });
    if (result.length >= limit) break;
  }

  return result;
}

export async function savePicker(
  chatId: number,
  userId: number,
  session: PickerSession
): Promise<void> {
  await redis.set(pickerKey(chatId, userId), session, { ex: PICKER_TTL_SECONDS });
}

export async function getPicker(
  chatId: number,
  userId: number
): Promise<PickerSession | null> {
  const session = await redis.get<PickerSession>(pickerKey(chatId, userId));
  if (!session || typeof session !== "object" || !Array.isArray(session.options)) {
    return null;
  }
  return session;
}

export async function deletePicker(
  chatId: number,
  userId: number
): Promise<void> {
  await redis.del(pickerKey(chatId, userId));
}
