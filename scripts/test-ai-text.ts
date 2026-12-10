import {
  GEMINI_COOLDOWN_KEY,
  GeminiProvider,
  GroqProvider,
  type CurrentCartItem,
  type ParseResult,
  type VoiceParser,
} from "../src/ai/index.js";
import { isValidDepartmentId, isValidEmoji } from "../src/catalog.js";
import { redis } from "../src/storage/redis.js";
import { formatSafeError } from "../src/utils/redact.js";

interface TestCase {
  id: string;
  title: string;
  text: string;
  currentItems: CurrentCartItem[];
  verify: (result: ParseResult) => string[];
}

function checkItemMeta(
  items: Array<{ name: string; department: string; emoji: string }>,
  errors: string[]
): void {
  for (const item of items) {
    if (!isValidDepartmentId(item.department)) {
      errors.push(`Invalid department "${item.department}" on item "${item.name}"`);
    }
    if (!isValidEmoji(item.emoji)) {
      errors.push(`Invalid emoji "${item.emoji}" on item "${item.name}"`);
    }
  }
}

const TEST_CASES: TestCase[] = [
  {
    id: "case-1",
    title: "Bilingual mix + synonyms + catalog override (лингвини)",
    text: "купить помидоры, potatoes, bananas, томаты, яблоки и лингвини",
    currentItems: [],
    verify(result) {
      const errors: string[] = [];
      if (result.intent !== "update_cart") {
        errors.push(`Expected intent="update_cart", got "${result.intent}"`);
      }
      if (result.recipe !== null) {
        errors.push("Expected recipe=null");
      }
      checkItemMeta(result.add, errors);

      const byLower = new Map(
        result.add.map((i) => [i.name.toLowerCase(), i])
      );
      if (result.add.length !== 5) {
        errors.push(
          `Expected 5 merged items in add, got ${result.add.length}: ${JSON.stringify([...byLower.keys()])}`
        );
      }
      const tomatoes = byLower.get("помидоры");
      if (!tomatoes) {
        errors.push(`Expected Russian "Помидоры" in add`);
      } else if (tomatoes.department !== "produce" || tomatoes.emoji !== "🍅") {
        errors.push(
          `Expected Помидоры override produce/🍅, got ${tomatoes.department}/${tomatoes.emoji}`
        );
      }
      if (byLower.has("томаты") || byLower.has("tomatoes")) {
        errors.push(`Expected synonyms merged into single Russian item`);
      }
      if (!byLower.has("potatoes")) {
        errors.push(`Expected English "Potatoes" preserved`);
      }
      if (!byLower.has("bananas")) {
        errors.push(`Expected English "Bananas" preserved`);
      }
      if (!byLower.has("яблоки")) {
        errors.push(`Expected Russian "Яблоки" preserved`);
      }
      const linguine = byLower.get("лингвини");
      if (!linguine) {
        errors.push(`Expected "Лингвини" in add`);
      } else if (linguine.department !== "pasta_grains" || linguine.emoji !== "🍝") {
        errors.push(
          `Expected Лингвини override pasta_grains/🍝, got ${linguine.department}/${linguine.emoji}`
        );
      }
      return errors;
    },
  },
  {
    id: "case-2",
    title: "Duplicate against existing list (RU priority + uncheck checked item)",
    text: "купить помидоры, молоко и bread",
    currentItems: [
      { id: "abc111", name: "Tomatoes", checked: false },
      { id: "def222", name: "Молоко", checked: true },
    ],
    verify(result) {
      const errors: string[] = [];
      if (result.intent !== "update_cart") {
        errors.push(`Expected intent="update_cart", got "${result.intent}"`);
      }
      checkItemMeta(result.add, errors);

      const byLower = new Map(
        result.add.map((i) => [i.name.toLowerCase(), i])
      );
      if (byLower.has("помидоры") || byLower.has("tomatoes")) {
        errors.push(`Should NOT duplicate unchecked Tomatoes/Помидоры in add`);
      }
      const switchedToRu = result.editItems.some(
        (e) => e.id === "abc111" && e.newName.toLowerCase() === "помидоры"
      );
      if (!switchedToRu) {
        errors.push(
          `Expected editItems to rename abc111 -> "Помидоры", got ${JSON.stringify(result.editItems)}`
        );
      }
      const milk = byLower.get("молоко");
      if (!milk) {
        errors.push(`Expected checked "Молоко" included in add to uncheck it`);
      } else if (milk.department !== "dairy" || milk.emoji !== "🥛") {
        errors.push(`Expected Молоко dairy/🥛, got ${milk.department}/${milk.emoji}`);
      }
      const bread = byLower.get("bread");
      if (!bread) {
        errors.push(`Expected English "Bread" in add`);
      } else if (bread.department !== "bakery" || bread.emoji !== "🍞") {
        errors.push(`Expected Bread bakery/🍞, got ${bread.department}/${bread.emoji}`);
      }
      if (result.removeIds.length !== 0) {
        errors.push(`Expected removeIds=[], got ${JSON.stringify(result.removeIds)}`);
      }
      return errors;
    },
  },
  {
    id: "case-3",
    title: "Voice/text removal",
    text: "убери bananas",
    currentItems: [
      { id: "item01", name: "Помидоры", checked: false },
      { id: "item02", name: "Bananas", checked: false },
      { id: "item03", name: "Молоко", checked: false },
    ],
    verify(result) {
      const errors: string[] = [];
      if (result.intent !== "update_cart") {
        errors.push(`Expected intent="update_cart", got "${result.intent}"`);
      }
      if (result.removeIds.length !== 1 || result.removeIds[0] !== "item02") {
        errors.push(
          `Expected removeIds=["item02"], got ${JSON.stringify(result.removeIds)}`
        );
      }
      if (result.add.length !== 0) {
        errors.push(`Expected add=[], got ${JSON.stringify(result.add)}`);
      }
      return errors;
    },
  },
  {
    id: "case-4",
    title: "Recipe intent (with individual emojis & departments)",
    text: "хочу салат оливье",
    currentItems: [],
    verify(result) {
      const errors: string[] = [];
      if (result.intent !== "recipe") {
        errors.push(`Expected intent="recipe", got "${result.intent}"`);
      }
      if (result.add.length !== 0) {
        errors.push(`Expected add=[] for recipe intent`);
      }
      if (!result.recipe) {
        errors.push("Expected non-null recipe object");
      } else {
        if (result.recipe.ingredients.length < 4) {
          errors.push(
            `Expected at least 4 ingredients for Olivier salad, got ${result.recipe.ingredients.length}`
          );
        }
        checkItemMeta(result.recipe.ingredients, errors);
        const hasCyrillic = /[а-яё]/i.test(
          `${result.recipe.dishName} ${result.recipe.ingredients.map((i) => i.name).join(" ")}`
        );
        if (!hasCyrillic) {
          errors.push(
            "Expected Russian recipe dishName/ingredients for Russian request"
          );
        }
      }
      return errors;
    },
  },
];

async function runSuite(
  provider: VoiceParser
): Promise<{ passed: number; total: number; latencies: number[] }> {
  console.log(`\n=== Testing provider: ${provider.name} ===`);
  let passed = 0;
  const latencies: number[] = [];

  for (const tc of TEST_CASES) {
    const startedAt = Date.now();
    try {
      const result = await provider.parse({
        media: { kind: "text", text: tc.text },
        currentItems: tc.currentItems,
      });
      const elapsedMs = Date.now() - startedAt;
      latencies.push(elapsedMs);

      const errors = tc.verify(result);
      const status = errors.length === 0 ? "PASS" : "FAIL";
      if (errors.length === 0) passed++;

      console.log(`\n[${status}] ${tc.id}: ${tc.title} (${elapsedMs} ms)`);
      console.log(`  Input: ${JSON.stringify(tc.text)}`);
      console.log(`  Output: ${JSON.stringify(result)}`);
      if (errors.length > 0) {
        for (const err of errors) {
          console.error(`  Assertion error: ${err}`);
        }
      }
    } catch (err) {
      const elapsedMs = Date.now() - startedAt;
      console.error(
        `\n[ERROR] ${tc.id}: ${tc.title} (${elapsedMs} ms): ${formatSafeError(err)}`
      );
    }
  }

  return { passed, total: TEST_CASES.length, latencies };
}

async function main(): Promise<void> {
  const modelFlag = process.argv.find((arg) =>
    arg.startsWith("--gemini-model=")
  );
  const overrideGeminiModel = modelFlag
    ? modelFlag.slice("--gemini-model=".length)
    : undefined;

  const providers: VoiceParser[] = [];

  if (overrideGeminiModel) {
    console.log(`Benchmarking Gemini model override: ${overrideGeminiModel}`);
    providers.push(new GeminiProvider({ model: overrideGeminiModel }));
  } else {
    providers.push(new GroqProvider());

    let geminiInCooldown = false;
    try {
      geminiInCooldown = (await redis.exists(GEMINI_COOLDOWN_KEY)) === 1;
    } catch {
      geminiInCooldown = false;
    }

    if (geminiInCooldown) {
      console.log(
        `Skipping direct Gemini suite: Redis cooldown (${GEMINI_COOLDOWN_KEY}) is currently active.`
      );
    } else {
      providers.push(new GeminiProvider());
    }
  }

  let groqFailed = false;

  for (const provider of providers) {
    const summary = await runSuite(provider);
    const avgMs =
      summary.latencies.length > 0
        ? Math.round(
            summary.latencies.reduce((a, b) => a + b, 0) /
              summary.latencies.length
          )
        : 0;
    console.log(
      `\nSummary (${provider.name}): ${summary.passed}/${summary.total} passed (avg latency: ${avgMs} ms)`
    );
    if (provider.name === "groq" && summary.passed !== summary.total) {
      groqFailed = true;
    }
    if (overrideGeminiModel && summary.passed !== summary.total) {
      process.exitCode = 1;
    }
  }

  if (groqFailed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Test runner failed:", formatSafeError(err));
  process.exit(1);
});
