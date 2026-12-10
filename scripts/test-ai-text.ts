import {
  GeminiProvider,
  GroqProvider,
  type CurrentCartItem,
  type ParseResult,
  type VoiceParser,
} from "../src/ai/index.js";

interface TestCase {
  id: string;
  title: string;
  text: string;
  currentItems: CurrentCartItem[];
  verify: (result: ParseResult) => string[];
}

const TEST_CASES: TestCase[] = [
  {
    id: "case-1",
    title: "Bilingual mix + synonyms",
    text: "купить помидоры, potatoes, bananas, томаты, яблоки",
    currentItems: [],
    verify(result) {
      const errors: string[] = [];
      if (result.intent !== "update_cart") {
        errors.push(`Expected intent="update_cart", got "${result.intent}"`);
      }
      if (result.recipe !== null) {
        errors.push("Expected recipe=null");
      }
      const names = result.add.map((i) => i.name.toLowerCase());
      if (result.add.length !== 4) {
        errors.push(`Expected 4 merged items in add, got ${result.add.length}: ${JSON.stringify(names)}`);
      }
      if (!names.includes("помидоры")) {
        errors.push(`Expected Russian "Помидоры" in add, got ${JSON.stringify(names)}`);
      }
      if (names.includes("томаты") || names.includes("tomatoes")) {
        errors.push(`Expected synonyms merged into single Russian item, got ${JSON.stringify(names)}`);
      }
      if (!names.includes("potatoes")) {
        errors.push(`Expected English "Potatoes" preserved, got ${JSON.stringify(names)}`);
      }
      if (!names.includes("bananas")) {
        errors.push(`Expected English "Bananas" preserved, got ${JSON.stringify(names)}`);
      }
      if (!names.includes("яблоки")) {
        errors.push(`Expected Russian "Яблоки" preserved, got ${JSON.stringify(names)}`);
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
      const addNames = result.add.map((i) => i.name.toLowerCase());
      if (addNames.includes("помидоры") || addNames.includes("tomatoes")) {
        errors.push(`Should NOT duplicate unchecked Tomatoes/Помидоры in add: ${JSON.stringify(addNames)}`);
      }
      const switchedToRu = result.editItems.some(
        (e) => e.id === "abc111" && e.newName.toLowerCase() === "помидоры"
      );
      if (!switchedToRu) {
        errors.push(`Expected editItems to rename abc111 -> "Помидоры", got ${JSON.stringify(result.editItems)}`);
      }
      if (!addNames.includes("молоко")) {
        errors.push(`Expected checked "Молоко" included in add to uncheck it, got ${JSON.stringify(addNames)}`);
      }
      if (!addNames.includes("bread")) {
        errors.push(`Expected English "Bread" in add, got ${JSON.stringify(addNames)}`);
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
        errors.push(`Expected removeIds=["item02"], got ${JSON.stringify(result.removeIds)}`);
      }
      if (result.add.length !== 0) {
        errors.push(`Expected add=[], got ${JSON.stringify(result.add)}`);
      }
      return errors;
    },
  },
  {
    id: "case-4",
    title: "Recipe intent",
    text: "хочу салат оливье",
    currentItems: [],
    verify(result) {
      const errors: string[] = [];
      if (result.intent !== "recipe") {
        errors.push(`Expected intent="recipe", got "${result.intent}"`);
      }
      if (result.add.length !== 0) {
        errors.push(`Expected add=[] for recipe intent, got ${JSON.stringify(result.add)}`);
      }
      if (!result.recipe) {
        errors.push("Expected non-null recipe object");
      } else {
        if (result.recipe.ingredients.length < 4) {
          errors.push(
            `Expected at least 4 ingredients for Olivier salad, got ${result.recipe.ingredients.length}`
          );
        }
        const hasCyrillic = /[а-яё]/i.test(
          `${result.recipe.dishName} ${result.recipe.ingredients.map((i) => i.name).join(" ")}`
        );
        if (!hasCyrillic) {
          errors.push("Expected Russian recipe dishName/ingredients for Russian request");
        }
      }
      return errors;
    },
  },
];

async function runSuite(provider: VoiceParser): Promise<{ passed: number; total: number; latencies: number[] }> {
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
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`\n[ERROR] ${tc.id}: ${tc.title} (${elapsedMs} ms): ${msg}`);
    }
  }

  return { passed, total: TEST_CASES.length, latencies };
}

async function main(): Promise<void> {
  const modelFlag = process.argv.find((arg) => arg.startsWith("--gemini-model="));
  const overrideGeminiModel = modelFlag ? modelFlag.slice("--gemini-model=".length) : undefined;

  const providers: VoiceParser[] = overrideGeminiModel
    ? [new GeminiProvider({ model: overrideGeminiModel })]
    : [new GeminiProvider(), new GroqProvider()];

  if (overrideGeminiModel) {
    console.log(`Benchmarking Gemini model override: ${overrideGeminiModel}`);
  }
  let allPassed = true;

  for (const provider of providers) {
    const summary = await runSuite(provider);
    const avgMs =
      summary.latencies.length > 0
        ? Math.round(summary.latencies.reduce((a, b) => a + b, 0) / summary.latencies.length)
        : 0;
    console.log(
      `\nSummary (${provider.name}): ${summary.passed}/${summary.total} passed (avg latency: ${avgMs} ms)`
    );
    if (summary.passed !== summary.total) {
      allPassed = false;
    }
  }

  if (!allPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Test runner failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
