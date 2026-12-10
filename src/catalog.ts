import { readFileSync } from "node:fs";
import { z } from "zod";

export const DEFAULT_DEPARTMENT_ID = "frozen_other";

const departmentIdSchema = z
  .string()
  .regex(/^[a-z0-9_]{1,20}$/, "Department id must match /^[a-z0-9_]{1,20}$/");

const departmentSchema = z.object({
  id: departmentIdSchema,
  name: z.string().trim().min(1),
  emoji: z.string().trim().min(1),
  order: z.number().int().min(1),
  hints: z.string().trim().min(1),
});

const overrideSchema = z.object({
  department: departmentIdSchema,
  emoji: z.string().trim().min(1),
});

const catalogSchema = z
  .object({
    departments: z.array(departmentSchema).min(1),
    overrides: z.record(z.string(), overrideSchema),
  })
  .superRefine((data, ctx) => {
    const ids = new Set<string>();
    for (let i = 0; i < data.departments.length; i++) {
      const dept = data.departments[i];
      if (ids.has(dept.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["departments", i, "id"],
          message: `Duplicate department id "${dept.id}"`,
        });
      }
      ids.add(dept.id);
    }

    if (!ids.has(DEFAULT_DEPARTMENT_ID)) {
      ctx.addIssue({
        code: "custom",
        path: ["departments"],
        message: `Catalog must include fallback department "${DEFAULT_DEPARTMENT_ID}"`,
      });
    }

    for (const [key, entry] of Object.entries(data.overrides)) {
      if (!ids.has(entry.department)) {
        ctx.addIssue({
          code: "custom",
          path: ["overrides", key, "department"],
          message: `Override "${key}" references unknown department "${entry.department}"`,
        });
      }
    }
  });

export type DepartmentConfig = z.infer<typeof departmentSchema>;
export type CatalogOverride = z.infer<typeof overrideSchema>;
export type CatalogConfig = z.infer<typeof catalogSchema>;

export function normalizeCatalogKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function loadCatalog(): {
  departments: DepartmentConfig[];
  byId: Map<string, DepartmentConfig>;
  overrides: Map<string, CatalogOverride>;
} {
  const catalogUrl = new URL("../config/catalog.json", import.meta.url);
  const rawJson = readFileSync(catalogUrl, "utf8");
  const parsed = catalogSchema.parse(JSON.parse(rawJson));

  const departments = [...parsed.departments].sort((a, b) => a.order - b.order);
  const byId = new Map<string, DepartmentConfig>(
    departments.map((dept) => [dept.id, dept])
  );
  const overrides = new Map<string, CatalogOverride>();
  for (const [key, value] of Object.entries(parsed.overrides)) {
    overrides.set(normalizeCatalogKey(key), value);
  }

  return { departments, byId, overrides };
}

const loaded = loadCatalog();

export const DEPARTMENTS: readonly DepartmentConfig[] = loaded.departments;
export const DEPARTMENT_IDS: readonly string[] = loaded.departments.map(
  (d) => d.id
);

const LEGACY_CATEGORY_MAP: Record<number, string> = {
  1: "produce",
  2: "bakery",
  3: "dairy",
  4: "spices_pantry",
  5: "frozen_other",
  6: "household",
};

export function isValidDepartmentId(value: unknown): value is string {
  return typeof value === "string" && loaded.byId.has(value);
}

export function getDepartment(id: string): DepartmentConfig {
  return (
    loaded.byId.get(id) ??
    loaded.byId.get(DEFAULT_DEPARTMENT_ID) ??
    loaded.departments[0]
  );
}

export function mapLegacyCategory(category: unknown): string {
  const num = typeof category === "number" ? category : Number(category);
  const mapped = LEGACY_CATEGORY_MAP[num];
  if (mapped && loaded.byId.has(mapped)) {
    return mapped;
  }
  return DEFAULT_DEPARTMENT_ID;
}

const EMOJI_PATTERN = /\p{Extended_Pictographic}/u;

export function isValidEmoji(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 16) return false;
  if (/[A-Za-z0-9]/.test(trimmed)) return false;
  return EMOJI_PATTERN.test(trimmed);
}

export function resolveDepartmentId(raw: unknown): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (loaded.byId.has(trimmed)) {
      return trimmed;
    }
    const asNumber = Number(trimmed);
    if (Number.isInteger(asNumber) && LEGACY_CATEGORY_MAP[asNumber]) {
      return mapLegacyCategory(asNumber);
    }
  } else if (typeof raw === "number" && Number.isInteger(raw)) {
    return mapLegacyCategory(raw);
  }
  return DEFAULT_DEPARTMENT_ID;
}

export function resolveCatalogMeta(
  name: string,
  aiDepartment?: unknown,
  aiEmoji?: unknown
): { department: string; emoji: string } {
  const override = loaded.overrides.get(normalizeCatalogKey(name));
  if (override) {
    return {
      department: override.department,
      emoji: override.emoji,
    };
  }

  const department = resolveDepartmentId(aiDepartment);
  const emoji = isValidEmoji(aiEmoji)
    ? aiEmoji.trim()
    : getDepartment(department).emoji;

  return { department, emoji };
}

export function buildDepartmentPromptGuide(): string {
  return DEPARTMENTS.map(
    (dept) => `- "${dept.id}" (${dept.emoji} ${dept.name}): ${dept.hints}`
  ).join("\n");
}
