import { randomInt } from "node:crypto";
import { normalizeCatalogKey, resolveCatalogMeta } from "../catalog.js";
import { redis } from "./redis.js";
import type {
  AddItemInput,
  ApplyCartMutationsInput,
  ApplyCartMutationsResult,
  CartItem,
  CartState,
  CleanCheckedResult,
  ClearWithBackupResult,
  EditedItemSummary,
  FrequentItem,
  PickerOption,
  PickerSession,
  RestoreBackupResult,
  ToggleItemResult,
} from "./types.js";

export const MAX_CART_ITEMS = 80;

const DEDUP_TTL_SECONDS = 300;
const BACKUP_TTL_SECONDS = 86_400;
const PICKER_TTL_SECONDS = 900;
const FREQ_MAX_ENTRIES = 100;
const MAX_OPTIMISTIC_RETRIES = 5;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const ID_LENGTH = 6;

const dedupKey = (updateId: number): string => `dedup:update:${updateId}`;
const stateKey = (chatId: number): string => `cart:${chatId}:state`;
const listMsgIdKey = (chatId: number): string => `cart:${chatId}:listMsgId`;
const backupKey = (chatId: number): string => `cart:${chatId}:backup`;
const freqKey = (chatId: number): string => `cart:${chatId}:freq`;
const metaKey = (chatId: number): string => `cart:${chatId}:meta`;
const pickerKey = (chatId: number, userId: number): string =>
  `cart:${chatId}:picker:${userId}`;

const freqMemberKey = (name: string): string => `i:${normalizeCatalogKey(name)}`;

const SWAP_LIST_MSG_ID_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]))
local newId = tonumber(ARGV[1])
if current == nil then
  redis.call('SET', KEYS[1], ARGV[1])
  return 0
end
if newId > current then
  redis.call('SET', KEYS[1], ARGV[1])
  return current
end
if newId == current then
  return 0
end
return newId
`;

const COMPARE_AND_SWAP_LUA = `
local current = redis.call('GET', KEYS[1])
local expectedVersion = tonumber(ARGV[1])
local newPayload = ARGV[2]
if current == false then
  if expectedVersion ~= 0 then
    return 0
  end
else
  local ok, decoded = pcall(cjson.decode, current)
  local currentVersion = (ok and type(decoded) == 'table' and tonumber(decoded.version)) or 0
  if currentVersion ~= expectedVersion then
    return 0
  end
end
redis.call('SET', KEYS[1], newPayload)
return 1
`;

interface RawLegacyCartItem {
  id?: unknown;
  name?: unknown;
  department?: unknown;
  category?: unknown;
  emoji?: unknown;
  checked?: unknown;
  addedAt?: unknown;
}

interface StoredMetaEntry {
  name: string;
  department: string;
  emoji: string;
}

function migrateItem(raw: unknown): CartItem | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as RawLegacyCartItem;
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : null;
  const name =
    typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : null;
  if (!id || !name) return null;

  const { department, emoji } = resolveCatalogMeta(
    name,
    obj.department ?? obj.category,
    obj.emoji
  );

  return {
    id,
    name,
    department,
    emoji,
    checked: Boolean(obj.checked),
    addedAt: typeof obj.addedAt === "number" ? obj.addedAt : Date.now(),
  };
}

function migratePickerOption(raw: unknown): PickerOption | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const name =
    typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : null;
  if (!name) return null;

  const { department, emoji } = resolveCatalogMeta(
    name,
    obj.department ?? obj.category,
    obj.emoji
  );

  return {
    name,
    department,
    emoji,
    selected: Boolean(obj.selected),
  };
}

function createEmptyState(): CartState {
  return {
    version: 0,
    items: [],
    lastEcho: null,
    updatedAt: Date.now(),
  };
}

function normalizeState(raw: unknown): CartState {
  if (!raw || typeof raw !== "object") {
    return createEmptyState();
  }
  const obj = raw as Record<string, unknown>;
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const items = rawItems
    .map(migrateItem)
    .filter((item): item is CartItem => item !== null);

  return {
    version:
      typeof obj.version === "number" && Number.isInteger(obj.version) && obj.version >= 0
        ? obj.version
        : 0,
    items,
    lastEcho: typeof obj.lastEcho === "string" ? obj.lastEcho : null,
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : Date.now(),
  };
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function claimUpdate(updateId: number): Promise<boolean> {
  const result = await redis.set(dedupKey(updateId), "1", {
    nx: true,
    ex: DEDUP_TTL_SECONDS,
  });
  return result === "OK";
}

export async function getActiveListMessageId(
  chatId: number
): Promise<number | null> {
  const raw = await redis.get<number | string>(listMsgIdKey(chatId));
  if (raw === null || raw === undefined) return null;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function setActiveListMessageId(
  chatId: number,
  messageId: number
): Promise<void> {
  await redis.set(listMsgIdKey(chatId), messageId);
}

/**
 * Atomically swaps the active list message ID using Telegram's monotonic message_id.
 * Returns the message ID that should be deleted (the older message if newMsgId won,
 * or newMsgId itself if a newer message already superseded it), or null if none.
 */
export async function swapActiveListMessageId(
  chatId: number,
  newMsgId: number
): Promise<number | null> {
  const toDelete = await redis.eval<string[], number>(
    SWAP_LIST_MSG_ID_LUA,
    [listMsgIdKey(chatId)],
    [String(newMsgId)]
  );
  const parsed = Number(toDelete);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function clearActiveListMessageId(chatId: number): Promise<void> {
  await redis.del(listMsgIdKey(chatId));
}

export async function getState(chatId: number): Promise<CartState> {
  const raw = await redis.get<unknown>(stateKey(chatId));
  return normalizeState(raw);
}

export async function hasBackup(chatId: number): Promise<boolean> {
  const exists = await redis.exists(backupKey(chatId));
  return exists === 1;
}

export async function mutateState<T>(
  chatId: number,
  mutator: (draft: CartState) => { changed: boolean; result: T }
): Promise<{ state: CartState; result: T }> {
  for (let attempt = 1; attempt <= MAX_OPTIMISTIC_RETRIES; attempt++) {
    const current = await getState(chatId);
    const expectedVersion = current.version;
    const draft: CartState = {
      version: expectedVersion,
      items: current.items.map((item) => ({ ...item })),
      lastEcho: current.lastEcho,
      updatedAt: current.updatedAt,
    };

    const { changed, result } = mutator(draft);
    if (!changed) {
      return { state: current, result };
    }

    const nextState: CartState = {
      ...draft,
      version: expectedVersion + 1,
      updatedAt: Date.now(),
    };

    const casResult = await redis.eval<string[], number>(
      COMPARE_AND_SWAP_LUA,
      [stateKey(chatId)],
      [String(expectedVersion), JSON.stringify(nextState)]
    );

    if (Number(casResult) === 1) {
      return { state: nextState, result };
    }

    if (attempt < MAX_OPTIMISTIC_RETRIES) {
      await sleep(20 + randomInt(0, 40));
    }
  }

  throw new Error(
    `Concurrent cart state update conflict after ${MAX_OPTIMISTIC_RETRIES} retries`
  );
}

async function syncFreqAndMeta(
  chatId: number,
  addedOrUnchecked: CartItem[],
  edited: EditedItemSummary[]
): Promise<void> {
  if (addedOrUnchecked.length === 0 && edited.length === 0) {
    return;
  }

  // Read existing scores for renamed items before executing the atomic multi block.
  const renameTransfers: Array<{
    oldKey: string;
    newKey: string;
    score: number;
    entry: StoredMetaEntry;
  }> = [];

  for (const edit of edited) {
    const oldKey = freqMemberKey(edit.oldName);
    const newKey = freqMemberKey(edit.newName);
    const score =
      oldKey !== newKey
        ? Number((await redis.zscore(freqKey(chatId), oldKey)) ?? 0)
        : 0;
    renameTransfers.push({
      oldKey,
      newKey,
      score,
      entry: {
        name: edit.newName,
        department: edit.department,
        emoji: edit.emoji,
      },
    });
  }

  const tx = redis.multi();
  const metaUpdates: Record<string, string> = {};

  for (const item of addedOrUnchecked) {
    const key = freqMemberKey(item.name);
    tx.zincrby(freqKey(chatId), 1, key);
    metaUpdates[key] = JSON.stringify({
      name: item.name,
      department: item.department,
      emoji: item.emoji,
    } satisfies StoredMetaEntry);
  }

  for (const transfer of renameTransfers) {
    if (transfer.oldKey !== transfer.newKey) {
      if (transfer.score > 0) {
        tx.zrem(freqKey(chatId), transfer.oldKey);
        tx.zincrby(freqKey(chatId), transfer.score, transfer.newKey);
      }
      tx.hdel(metaKey(chatId), transfer.oldKey);
    }
    metaUpdates[transfer.newKey] = JSON.stringify(transfer.entry);
  }

  if (Object.keys(metaUpdates).length > 0) {
    tx.hset(metaKey(chatId), metaUpdates);
  }

  // Keep only the top FREQ_MAX_ENTRIES highest-scoring items.
  tx.zremrangebyrank(freqKey(chatId), 0, -(FREQ_MAX_ENTRIES + 1));

  await tx.exec();
}

export async function applyCartMutations(
  chatId: number,
  input: ApplyCartMutationsInput
): Promise<ApplyCartMutationsResult> {
  const { state, result } = await mutateState(chatId, (draft) => {
    const removed: CartItem[] = [];
    const edited: EditedItemSummary[] = [];
    const added: CartItem[] = [];
    const unchecked: CartItem[] = [];
    const skippedDuplicates: string[] = [];
    const skippedCap: string[] = [];

    let changed = false;

    // 1. Removals
    if (input.removeIds && input.removeIds.length > 0) {
      const idSet = new Set(input.removeIds);
      const remaining: CartItem[] = [];
      for (const item of draft.items) {
        if (idSet.has(item.id)) {
          removed.push(item);
          changed = true;
        } else {
          remaining.push(item);
        }
      }
      draft.items = remaining;
    }

    // 2. Edits / Renames
    if (input.editItems && input.editItems.length > 0) {
      const idsToDrop = new Set<string>();
      for (const edit of input.editItems) {
        const trimmedNewName = edit.newName.trim();
        if (!trimmedNewName) continue;

        const target = draft.items.find(
          (item) => item.id === edit.id && !idsToDrop.has(item.id)
        );
        if (!target) continue;

        const oldName = target.name;
        if (oldName === trimmedNewName) continue;

        const conflict = draft.items.find(
          (item) =>
            item.id !== target.id &&
            !idsToDrop.has(item.id) &&
            normalizeCatalogKey(item.name) === normalizeCatalogKey(trimmedNewName)
        );

        const resolved = resolveCatalogMeta(
          trimmedNewName,
          target.department,
          target.emoji
        );

        if (conflict) {
          if (!conflict.checked) {
            idsToDrop.add(target.id);
            edited.push({
              id: target.id,
              oldName,
              newName: trimmedNewName,
              department: conflict.department,
              emoji: conflict.emoji,
            });
            changed = true;
            continue;
          }
          idsToDrop.add(conflict.id);
        }

        target.name = trimmedNewName;
        target.department = resolved.department;
        target.emoji = resolved.emoji;
        edited.push({
          id: target.id,
          oldName,
          newName: trimmedNewName,
          department: target.department,
          emoji: target.emoji,
        });
        changed = true;
      }

      if (idsToDrop.size > 0) {
        draft.items = draft.items.filter((item) => !idsToDrop.has(item.id));
      }
    }

    // 3. Additions (with dedup, re-add unchecking, catalog overrides, and 80-item cap)
    if (input.add && input.add.length > 0) {
      const existingIds = new Set(draft.items.map((item) => item.id));
      const seenBatchKeys = new Set<string>();
      const baseNow = Date.now();
      let offset = 0;

      for (const rawItem of input.add) {
        const trimmedName = rawItem.name.trim();
        if (!trimmedName) continue;

        const key = normalizeCatalogKey(trimmedName);
        if (seenBatchKeys.has(key)) {
          skippedDuplicates.push(trimmedName);
          continue;
        }
        seenBatchKeys.add(key);

        const resolved = resolveCatalogMeta(
          trimmedName,
          rawItem.department,
          rawItem.emoji
        );

        const existing = draft.items.find(
          (item) => normalizeCatalogKey(item.name) === key
        );

        if (existing) {
          if (!existing.checked) {
            skippedDuplicates.push(trimmedName);
            continue;
          }

          existing.checked = false;
          existing.name = trimmedName;
          existing.department = resolved.department;
          existing.emoji = resolved.emoji;
          existing.addedAt = baseNow + offset++;
          unchecked.push({ ...existing });
          changed = true;
          continue;
        }

        if (draft.items.length >= MAX_CART_ITEMS) {
          skippedCap.push(trimmedName);
          continue;
        }

        const created: CartItem = {
          id: generateItemId(existingIds),
          name: trimmedName,
          department: resolved.department,
          emoji: resolved.emoji,
          checked: false,
          addedAt: baseNow + offset++,
        };
        draft.items.push(created);
        added.push({ ...created });
        changed = true;
      }
    }

    // 4. Echo update (computed inside the single atomic CAS write)
    if (input.lastEcho !== undefined) {
      const nextEcho =
        typeof input.lastEcho === "function"
          ? input.lastEcho({
              added,
              unchecked,
              removed,
              edited,
              skippedDuplicates,
              skippedCap,
            })
          : input.lastEcho;
      if (nextEcho !== undefined && draft.lastEcho !== nextEcho) {
        draft.lastEcho = nextEcho;
        changed = true;
      }
    }

    return {
      changed,
      result: {
        added,
        unchecked,
        removed,
        edited,
        skippedDuplicates,
        skippedCap,
      },
    };
  });

  await syncFreqAndMeta(
    chatId,
    [...result.added, ...result.unchecked],
    result.edited
  );

  return { state, ...result };
}

export async function addItems(
  chatId: number,
  incoming: AddItemInput[],
  lastEcho?: string | null
): Promise<ApplyCartMutationsResult> {
  return applyCartMutations(chatId, { add: incoming, lastEcho });
}

export async function toggleItem(
  chatId: number,
  itemId: string
): Promise<ToggleItemResult> {
  const { state, result } = await mutateState(chatId, (draft) => {
    const target = draft.items.find((item) => item.id === itemId);
    if (!target) {
      return { changed: false, result: null as CartItem | null };
    }
    target.checked = !target.checked;
    draft.lastEcho = null;
    return { changed: true, result: { ...target } };
  });

  return { state, item: result };
}

export async function cleanChecked(chatId: number): Promise<CleanCheckedResult> {
  const { state, result } = await mutateState(chatId, (draft) => {
    const before = draft.items.length;
    draft.items = draft.items.filter((item) => !item.checked);
    const removedCount = before - draft.items.length;
    if (removedCount === 0) {
      return { changed: false, result: 0 };
    }
    draft.lastEcho = null;
    return { changed: true, result: removedCount };
  });

  return { state, removedCount: result };
}

export async function clearWithBackup(
  chatId: number
): Promise<ClearWithBackupResult> {
  const { state, result: previousItems } = await mutateState(chatId, (draft) => {
    if (draft.items.length === 0) {
      return { changed: false, result: [] as CartItem[] };
    }
    const snapshot = draft.items.map((item) => ({ ...item }));
    draft.items = [];
    draft.lastEcho = null;
    return { changed: true, result: snapshot };
  });

  if (previousItems.length > 0) {
    await redis.set(backupKey(chatId), previousItems, {
      ex: BACKUP_TTL_SECONDS,
    });
  }

  return { state, backedUpCount: previousItems.length };
}

export async function restoreBackup(chatId: number): Promise<RestoreBackupResult> {
  const rawBackup = await redis.get<unknown>(backupKey(chatId));
  const backupItems = Array.isArray(rawBackup)
    ? rawBackup
        .map(migrateItem)
        .filter((item): item is CartItem => item !== null)
    : [];

  if (backupItems.length === 0) {
    const state = await getState(chatId);
    return { state, restored: false, reason: "empty_backup" };
  }

  const { state, result } = await mutateState<{
    restored: boolean;
    reason?: "not_empty";
  }>(chatId, (draft) => {
    if (draft.items.length > 0) {
      return {
        changed: false,
        result: { restored: false, reason: "not_empty" },
      };
    }

    draft.items = backupItems.slice(0, MAX_CART_ITEMS);
    draft.lastEcho = null;
    return {
      changed: true,
      result: { restored: true },
    };
  });

  if (result.restored) {
    await redis.del(backupKey(chatId));
  }

  return { state, restored: result.restored, reason: result.reason };
}

function parseMetaEntry(
  rawValue: unknown,
  fallbackName: string
): StoredMetaEntry {
  if (rawValue && typeof rawValue === "object") {
    const obj = rawValue as Record<string, unknown>;
    const name =
      typeof obj.name === "string" && obj.name.trim()
        ? obj.name.trim()
        : fallbackName;
    const resolved = resolveCatalogMeta(name, obj.department ?? obj.category, obj.emoji);
    return { name, department: resolved.department, emoji: resolved.emoji };
  }

  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const name =
          typeof parsed.name === "string" && parsed.name.trim()
            ? parsed.name.trim()
            : fallbackName;
        const resolved = resolveCatalogMeta(
          name,
          parsed.department ?? parsed.category,
          parsed.emoji
        );
        return { name, department: resolved.department, emoji: resolved.emoji };
      } catch {
        // Fall through to legacy string category handling.
      }
    }
    const resolved = resolveCatalogMeta(fallbackName, trimmed);
    return {
      name: fallbackName,
      department: resolved.department,
      emoji: resolved.emoji,
    };
  }

  const resolved = resolveCatalogMeta(fallbackName, rawValue);
  return {
    name: fallbackName,
    department: resolved.department,
    emoji: resolved.emoji,
  };
}

export async function getFrequentItems(
  chatId: number,
  limit = 50
): Promise<FrequentItem[]> {
  const state = await getState(chatId);
  const activeUnchecked = new Set(
    state.items
      .filter((item) => !item.checked)
      .map((item) => normalizeCatalogKey(item.name))
  );

  const fetchCount = Math.max(limit + activeUnchecked.size + 10, FREQ_MAX_ENTRIES);
  const [rankedMembers, metaMap] = await Promise.all([
    redis.zrange<string[]>(freqKey(chatId), 0, fetchCount - 1, { rev: true }),
    redis.hgetall<Record<string, unknown>>(metaKey(chatId)),
  ]);

  if (!Array.isArray(rankedMembers) || rankedMembers.length === 0) {
    return [];
  }

  const result: FrequentItem[] = [];
  const seen = new Set<string>();

  for (const rawMember of rankedMembers) {
    const memberStr = String(rawMember).trim();
    if (!memberStr) continue;

    // Support both new `i:<normalized>` keys and legacy unprefixed keys.
    const isPrefixed = memberStr.startsWith("i:");
    const rawFallbackName = isPrefixed ? memberStr.slice(2) : memberStr;
    const rawMeta = metaMap?.[memberStr] ?? metaMap?.[rawFallbackName];
    const fallbackDisplay =
      rawFallbackName.length > 0
        ? rawFallbackName[0].toUpperCase() + rawFallbackName.slice(1)
        : "";
    const entry = parseMetaEntry(rawMeta, fallbackDisplay);
    if (!entry.name) continue;

    const normKey = normalizeCatalogKey(entry.name);
    if (activeUnchecked.has(normKey) || seen.has(normKey)) continue;
    seen.add(normKey);

    result.push({
      name: entry.name,
      department: entry.department,
      emoji: entry.emoji,
    });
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
  const raw = await redis.get<unknown>(pickerKey(chatId, userId));
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    (obj.mode !== "frequent" && obj.mode !== "recipe") ||
    typeof obj.title !== "string" ||
    !Array.isArray(obj.options)
  ) {
    return null;
  }

  const options = obj.options
    .map(migratePickerOption)
    .filter((opt): opt is PickerOption => opt !== null);

  return {
    mode: obj.mode,
    title: obj.title,
    messageId: typeof obj.messageId === "number" ? obj.messageId : undefined,
    activeDepartment:
      typeof obj.activeDepartment === "string" ? obj.activeDepartment : null,
    options,
  };
}

export async function deletePicker(
  chatId: number,
  userId: number
): Promise<void> {
  await redis.del(pickerKey(chatId, userId));
}
