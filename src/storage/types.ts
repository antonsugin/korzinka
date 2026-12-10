export type Category = 1 | 2 | 3 | 4 | 5 | 6;

export interface CartItem {
  id: string;
  name: string;
  category: Category;
  checked: boolean;
  addedAt: number;
}

export interface CartState {
  pinnedMessageId: number | null;
  items: CartItem[];
  lastEcho: string | null;
  updatedAt: number;
}

export interface PickerOption {
  name: string;
  category: Category;
  selected: boolean;
}

export interface PickerSession {
  mode: "frequent" | "recipe";
  title: string;
  options: PickerOption[];
}

export interface AddItemInput {
  name: string;
  category: Category;
}

export interface EditItemInput {
  id: string;
  newName: string;
}

export interface FrequentItem {
  name: string;
  category: Category;
}

export interface AddItemsResult {
  state: CartState;
  added: CartItem[];
  unchecked: CartItem[];
  skippedDuplicates: string[];
}

export interface ToggleItemResult {
  state: CartState;
  item: CartItem | null;
}

export interface RemoveItemsResult {
  state: CartState;
  removed: CartItem[];
}

export interface EditItemsResult {
  state: CartState;
  edited: Array<{ id: string; oldName: string; newName: string }>;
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
}
