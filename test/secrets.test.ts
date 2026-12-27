import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_MODEL_ID, loadConfig } from "../src/config.js";
import { createLogger } from "../src/util/log.js";
import {
  errorMessage,
  getSearchSecrets,
  getSecret,
  REDACTED,
  redact,
  redactError,
  redactValue,
  requireSecret,
} from "../src/util/secrets.js";
import { withEnv } from "./helpers.js";

const KEY = "rk_live/abc+def=123";
const HOOK = "https://hooks.example.com/services/T000/B000/XXXXXXXXXXXXXXXXXXXX";
const SEARCH = "search key 9876";

describe("secret redactor", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = withEnv({ RESPAN_API_KEY: KEY, WEBHOOK_URL: HOOK, SEARCH_API_KEY: SEARCH, SEARCH_EXTRA_TOKEN: "extra-token-1" });
  });
  afterEach(() => restore());

  it("reads secrets from process.env", () => {
    assert.equal(getSecret("RESPAN_API_KEY"), KEY);
    assert.equal(requireSecret("WEBHOOK_URL"), HOOK);
    assert.deepEqual(getSearchSecrets(), { SEARCH_API_KEY: SEARCH, SEARCH_EXTRA_TOKEN: "extra-token-1" });
    delete process.env.WEBHOOK_URL;
    assert.throws(() => requireSecret("WEBHOOK_URL"), /WEBHOOK_URL is not set/);
  });

  it("redacts raw secret values", () => {
    const out = redact(`key=${KEY} hook=${HOOK} search=${SEARCH} extra=extra-token-1`);
    for (const secret of [KEY, HOOK, SEARCH, "extra-token-1"]) assert.ok(!out.includes(secret));
    assert.equal(out, `key=${REDACTED} hook=${REDACTED} search=${REDACTED} extra=${REDACTED}`);
  });

  it("redacts URL-encoded variants", () => {
    const encoded = encodeURIComponent(KEY);
    const lower = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    const form = new URLSearchParams({ q: SEARCH }).toString();
    const out = redact(`a=${encoded} b=${lower} ${form} c=${encodeURIComponent(HOOK)}`);
    for (const v of [encoded, lower, "search+key+9876", encodeURIComponent(HOOK)]) assert.ok(!out.includes(v), v);
  });

  it("redacts webhook path tokens and bearer tokens", () => {
    assert.ok(!redact("path /XXXXXXXXXXXXXXXXXXXX").includes("XXXXXXXXXXXXXXXXXXXX"));
    assert.equal(redact("Authorization: Bearer abc.def"), `Authorization: Bearer ${REDACTED}`);
  });

  it("redacts error messages and stacks", () => {
    const error = new Error(`request to ${HOOK} failed`);
    assert.equal(errorMessage(error), `request to ${REDACTED} failed`);
    const safe = redactError(error);
    assert.ok(!safe.message.includes(HOOK));
    assert.ok(!safe.stack?.includes(HOOK));
  });

  it("redacts structured values and logs", () => {
    const value: Record<string, unknown> = { nested: [{ key: KEY }], error: new Error(SEARCH), [KEY]: 1 };
    value.self = value;
    const json = JSON.stringify(redactValue(value));
    assert.ok(!json.includes(KEY) && !json.includes(SEARCH));
    assert.ok(json.includes("[circular]"));

    const lines: string[] = [];
    createLogger((line) => lines.push(line)).error(`failed ${KEY}`, { url: HOOK });
    assert.equal(lines.length, 1);
    assert.ok(!lines[0]!.includes(KEY) && !lines[0]!.includes(HOOK));
  });

  it("picks up secrets changed after startup", () => {
    process.env.RESPAN_API_KEY = "rotated-key-42";
    assert.equal(redact("rotated-key-42"), REDACTED);
  });
});

describe("config loader", () => {
  it("defaults MODEL_ID and never exposes secrets", () => {
    const restore = withEnv({ MODEL_ID: undefined, DAILY_REQUEST_LIMIT: undefined, RESPAN_API_KEY: KEY });
    try {
      const config = loadConfig();
      assert.equal(config.modelId, DEFAULT_MODEL_ID);
      assert.equal(config.dailyRequestLimit, 200);
      assert.ok(!JSON.stringify(config).includes(KEY));
      process.env.MODEL_ID = "deepseek/other";
      assert.equal(loadConfig().modelId, "deepseek/other");
      process.env.DAILY_REQUEST_LIMIT = "0";
      assert.throws(() => loadConfig(), /DAILY_REQUEST_LIMIT/);
    } finally {
      restore();
    }
  });
});
