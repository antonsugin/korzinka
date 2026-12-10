export interface CartItem {
  id: string;
  name: string;
  department: string;
  emoji: string;
  checked: boolean;
  addedAt: number;
}

export interface CartState {
  version: number;
  items: CartItem[];
  lastEcho: string | null;
  updatedAt: number;
}

export interface PickerOption {
  name: string;
  department: string;
  emoji: string;
  selected: boolean;
}

export interface PickerSession {
  mode: "frequent" | "recipe";
  title: string;
  messageId?: number;
  activeDepartment?: string | null;
  options: PickerOption[];
}

export interface AddItemInput {
  name: string;
  department?: string;
  emoji?: string;
}

export interface EditItemInput {
  id: string;
  newName: string;
}

export interface FrequentItem {
  name: string;
  department: string;
  emoji: string;
}

export interface MutationEchoContext {
  added: CartItem[];
  unchecked: CartItem[];
  removed: CartItem[];
  edited: EditedItemSummary[];
  skippedDuplicates: string[];
  skippedCap: string[];
}

export interface ApplyCartMutationsInput {
  add?: AddItemInput[];
  removeIds?: string[];
  editItems?: EditItemInput[];
  lastEcho?: string | null | ((ctx: MutationEchoContext) => string | null | undefined);
}

export interface EditedItemSummary {
  id: string;
  oldName: string;
  newName: string;
  department: string;
  emoji: string;
}

export interface ApplyCartMutationsResult {
  state: CartState;
  added: CartItem[];
  unchecked: CartItem[];
  removed: CartItem[];
  edited: EditedItemSummary[];
  skippedDuplicates: string[];
  skippedCap: string[];
}

export interface ToggleItemResult {
  state: CartState;
  item: CartItem | null;
}

export interface CleanCheckedResult {
  state: CartState;
  removedCount: number;
}

export interface ClearWithBackupResult {
  state: CartState;
  backedUpCount: number;
}

export interface RestoreBackupResult {
  state: CartState;
  restored: boolean;
  reason?: "empty_backup" | "not_empty";
}
