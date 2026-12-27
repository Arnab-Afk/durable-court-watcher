import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isStorableCnrKey, parseCnr } from "../src/policy/cnr.js";
import type { CourtType } from "../src/state/docs.js";

const NOW = Date.parse("2026-12-28T00:00:00+05:30");

const SAMPLES: ReadonlyArray<[string, CourtType]> = [
  ["SCIN010123452024", "supreme"],
  ["DLHC010012342023", "high"],
  ["MNHC020045672022", "high"],
  ["DLCT010056782021", "district"],
  ["KAHC010099992020", "high"],
];

describe("CNR parser", () => {
  it("routes the five sample CNRs", () => {
    for (const [cnr, courtType] of SAMPLES) {
      assert.deepEqual(parseCnr(cnr, NOW), { ok: true, cnr, courtType });
    }
  });

  it("routes unseen valid CNRs", () => {
    const cases: Array<[string, CourtType]> = [
      ["SCIN019999992026", "supreme"],
      ["WBHC010000011999", "high"],
      ["TNMD020123452018", "district"],
      ["UPGB030000452025", "district"],
      ["HCDL010000012020", "district"],
    ];
    for (const [cnr, courtType] of cases) {
      assert.deepEqual(parseCnr(cnr, NOW), { ok: true, cnr, courtType });
    }
  });

  it("normalizes whitespace and case", () => {
    assert.deepEqual(parseCnr("  dlhc010012342023 ", NOW), { ok: true, cnr: "DLHC010012342023", courtType: "high" });
  });

  it("marks malformed input invalid with a null courtType", () => {
    const inputs = [
      "",
      "   ",
      "DLHC01001234202",
      "DLHC0100123420234",
      "D1HC010012342023",
      "DLHC01001234202A",
      "DLHC-10012342023",
      "DLHC010012341899",
      "DLHC010012342027",
      "not a cnr at all",
    ];
    for (const input of inputs) {
      const result = parseCnr(input, NOW);
      assert.equal(result.ok, false, input);
      assert.equal(result.courtType, null, input);
      if (!result.ok) assert.equal(result.status, "invalid");
    }
  });

  it("makes no network calls", () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new Error("unexpected network call");
    }) as typeof fetch;
    try {
      parseCnr("garbage", NOW);
      parseCnr("SCIN010123452024", NOW);
      assert.equal(calls, 0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("rejects keys that cannot be stored", () => {
    assert.equal(isStorableCnrKey(""), false);
    assert.equal(isStorableCnrKey("a\0b"), false);
    assert.equal(isStorableCnrKey("garbage"), true);
  });
});
