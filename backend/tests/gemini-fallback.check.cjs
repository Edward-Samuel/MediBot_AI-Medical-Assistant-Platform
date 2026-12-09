const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../services/openRouterService"), "utf8");
const primary = "gemini-3.1-flash-lite-preview";
const second = "gemini-3.5-flash-lite";
const third = "gemini-4-hydrogen";
const messages = [{ role: "user", content: [
  { type: "text", text: "Return a JSON object." },
  { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
] }];

function makeService(responses, overrides = {}) {
  const requests = [];
  let now = 1_000;
  const sandbox = {
    module: { exports: {} },
    process: { env: { GEMINI_API_KEY: "test-key", GEMINI_MODEL: primary, ...overrides } },
    console: { log() {}, warn() {} },
    Date: class extends Date { static now() { return now; } },
    require(name) {
      if (name === "./responseTemplates") return {};
      assert.equal(name, "axios");
      return {
        async post(url, payload) {
          requests.push({ model: new URL(url).pathname.split("/").pop().split(":")[0], payload });
          assert.ok(responses.length, "unexpected network attempt");
          const response = responses.shift();
          if (response instanceof Error) throw response;
          return { data: response };
        },
      };
    },
  };
  vm.runInNewContext(source, sandbox);
  return {
    service: sandbox.module.exports,
    requests,
    attempted: () => requests.map(({ model }) => model),
    advance: (ms) => { now += ms; },
  };
}

function failure(status, headers = {}, data) {
  return Object.assign(new Error("mock upstream error"), { response: { status, headers, data } });
}

const success = { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] };

test("prefers the existing model and sends one request when it succeeds", async () => {
  const h = makeService([success]);
  const result = await h.service.callGemini(messages);
  assert.equal(result.model, primary);
  assert.deepEqual(h.attempted(), [primary]);
});

test("tries both backups only on quota errors and preserves images and JSON options", async () => {
  const h = makeService([failure(429), failure(429), success]);
  const result = await h.service.callGemini(messages, { responseMimeType: "application/json" });
  assert.deepEqual(h.attempted(), [primary, second, third]);
  assert.equal(result.model, third);
  assert.equal(result.content, '{"ok":true}');
  for (const { payload } of h.requests) {
    assert.equal(payload.generationConfig.responseMimeType, "application/json");
    assert.equal(payload.contents[0].parts[1].inlineData.mimeType, "image/png");
  }
});

test("honors Retry-After and returns to the primary after cooldown", async () => {
  const h = makeService([failure(429, { "retry-after": "120" }), success, success, success]);
  await h.service.callGemini(messages);
  h.advance(61_000);
  assert.equal((await h.service.callGemini(messages)).model, second);
  h.advance(60_000);
  assert.equal((await h.service.callGemini(messages)).model, primary);
  assert.deepEqual(h.attempted(), [primary, second, second, primary]);
});

test("all candidates exhausted returns a safe error without retrying cooling models", async () => {
  const h = makeService([failure(429), failure(429), failure(429)]);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(h.service.callGemini(messages), { status: 429, code: "GEMINI_QUOTA_EXHAUSTED" });
  }
  assert.deepEqual(h.attempted(), [primary, second, third]);
});

test("does not retry authentication or validation errors", async () => {
  for (const status of [400, 401, 403]) {
    const h = makeService([failure(status), success]);
    await assert.rejects(h.service.callGemini(messages), /mock upstream error/);
    assert.deepEqual(h.attempted(), [primary]);
  }
});

test("the optional model list overrides defaults and removes duplicates", async () => {
  const h = makeService([failure(429), success], {
    GEMINI_FALLBACK_MODELS: ` ${primary}, ${third}, , ${third} `,
  });
  assert.equal((await h.service.callGemini(messages)).model, third);
  assert.deepEqual(h.attempted(), [primary, third]);
});
