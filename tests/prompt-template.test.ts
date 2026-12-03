import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SQLiteStore } from "../src/adapters/sqlite.js";
import { AdminInputError, AdminPanel, type AdminConfig } from "../src/admin-panel.js";
import { DEFAULT_INSTRUCTIONS } from "../src/agent-runner.js";
import { PROMPT_FEATURES, expandPrompt } from "../src/prompt-template.js";
import { UserLimiter } from "../src/user-limiter.js";
import { MemberDirectory } from "../src/member-directory.js";
import { fakeSource } from "./member-fakes.js";

const config: AdminConfig = { model: "nimbus", jevModel: "cirrus", embeddingModel: "embed", baseUrl: "https://models.example.com/v1", modelPrices: {}, fallbackPrice: { input: 1, cached_input: 1, output: 1 }, userLimit5hCostMicros: 100, userLimitWeekCostMicros: 0 } as AdminConfig;
function panel() {
  const store = new SQLiteStore();
  const limiter = new UserLimiter(store, { fiveHourCostMicros: 100, weekCostMicros: 0, gracePercent: 10 });
  return { store, panel: new AdminPanel(config, store, limiter, new MemberDirectory(fakeSource({}))) };
}

test("features placeholder expands", () => {
  const text = expandPrompt("Be brief.\n{{features}}");
  assert.equal(text, `Be brief.\n${PROMPT_FEATURES}`);
  assert.ok(PROMPT_FEATURES.length <= 1500);
});
test("default placeholder expands", () => {
  const text = expandPrompt("{{default}}\nExtra rule.");
  assert.ok(text.startsWith("You are Slopbot."));
  assert.ok(text.includes(PROMPT_FEATURES) && text.endsWith("Extra rule."));
  assert.ok(!text.includes("{{"));
});
test("override without placeholders is unchanged", () => {
  assert.equal(expandPrompt("Team rule: answer in French."), "Team rule: answer in French.");
});
test("default instructions include features", () => {
  assert.ok(expandPrompt(DEFAULT_INSTRUCTIONS).includes(PROMPT_FEATURES));
});
test("unknown placeholder rejected at save", async t => {
  const { store, panel: admin } = panel(); t.after(() => store.close());
  await assert.rejects(admin.saveSystemPrompt({ text: "Hi {{feature}}" }), (error: unknown) => error instanceof AdminInputError && error.message === "Unknown placeholder {{feature}}. Use {{features}} or {{default}}.");
  assert.equal(admin.systemPrompt().text, null);
  assert.equal((await admin.saveSystemPrompt({ text: "{{default}} {{features}}" })).text, "{{default}} {{features}}");
});
test("admin full prompt shows expanded text", async t => {
  const { store, panel: admin } = panel(); t.after(() => store.close());
  await admin.saveSystemPrompt({ text: "Team rule.\n{{features}}" });
  const text = admin.fullSystemPrompt().text;
  assert.ok(text.includes(PROMPT_FEATURES) && !text.includes("{{"));
  await admin.saveSystemPrompt({ text: "" });
  assert.ok(admin.fullSystemPrompt().text.includes(PROMPT_FEATURES), "the default has the features too");
});
test("features name only real bot_info topics", () => {
  const guide = readFileSync(new URL("../architecture/BOT_GUIDE.md", import.meta.url), "utf8");
  const topics = new Set([...guide.matchAll(/^## (\S+)/gm)].map(found => found[1]));
  const named = [...PROMPT_FEATURES.matchAll(/bot_info (\w+)\)/g)].map(found => found[1]!);
  assert.ok(named.length >= 8);
  for (const topic of named) assert.ok(topics.has(topic), topic);
});
