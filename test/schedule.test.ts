import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { settleCase } from "../src/agent/tasks/case-watch.js";
import {
  ACTIVE_INTERVAL_MS,
  CAPTCHA_EXPIRED_MS,
  DAY_MS,
  DISPOSED_INTERVAL_MS,
  DISPOSED_WATCH_MS,
  DORMANT_INTERVAL_MS,
  HOUR_MS,
  NORMAL_INTERVAL_MS,
  NOT_FOUND_FIRST_MS,
  NOT_FOUND_SECOND_MS,
  OFFSET_MAX_MS,
  budgetWakeAt,
  captchaExpiredAt,
  cnrOffsetMs,
  nextSchedule,
  pullForward,
  type ScheduleInput,
} from "../src/policy/schedule.js";
import type { CaseState, CheckOutcome, CheckState, WatchIndexEntry } from "../src/state/docs.js";
import { formatIst, istAt, nextIstMidnight } from "../src/util/time.js";
import { HIGH_CNR as CNR } from "./fixtures/portals.js";

const NOW = istAt("2026-12-01", 12);
const offset = cnrOffsetMs(CNR);

const base: ScheduleInput = {
  cnr: CNR,
  status: "active",
  nextHearingDate: "2027-01-15",
  lastHearingDate: "2026-11-20",
  lastCheckedAt: NOW,
  lastChangeAt: null,
  disposedAt: null,
  notFoundCount: 0,
  now: NOW,
};

describe("check schedule", () => {
  it("uses a deterministic 0-30 minute CNR offset", () => {
    for (const cnr of [CNR, "A", "B", "SCIN010067792025"]) {
      const value = cnrOffsetMs(cnr);
      assert.equal(value, cnrOffsetMs(cnr));
      assert.ok(value >= 0 && value <= OFFSET_MAX_MS);
    }
    assert.notEqual(offset, cnrOffsetMs("DLHC010112222024"));
  });

  it("applies each interval", () => {
    const at = (patch: Partial<ScheduleInput>) => nextSchedule({ ...base, ...patch });
    assert.deepEqual(at({ nextHearingDate: "2026-12-04" }), { status: "active", nextCheckAt: NOW + ACTIVE_INTERVAL_MS + offset });
    assert.deepEqual(at({ lastChangeAt: NOW - DAY_MS }), { status: "active", nextCheckAt: NOW + ACTIVE_INTERVAL_MS + offset });
    assert.deepEqual(at({}), { status: "active", nextCheckAt: NOW + NORMAL_INTERVAL_MS + offset });
    assert.deepEqual(at({ nextHearingDate: null, lastHearingDate: "2026-01-01" }), {
      status: "dormant",
      nextCheckAt: NOW + DORMANT_INTERVAL_MS + offset,
    });
    assert.equal(at({ nextHearingDate: "2027-09-01" }).status, "dormant");
    assert.equal(at({ status: "dormant" }).status, "active");

    assert.equal(at({ status: "disposed", disposedAt: NOW }).nextCheckAt, NOW + DISPOSED_INTERVAL_MS + offset);
    assert.equal(at({ status: "disposed", disposedAt: NOW - DISPOSED_WATCH_MS }).nextCheckAt, null);

    assert.equal(at({ status: "not_found", notFoundCount: 1 }).nextCheckAt, NOW + NOT_FOUND_FIRST_MS + offset);
    assert.equal(at({ status: "not_found", notFoundCount: 2 }).nextCheckAt, NOW + NOT_FOUND_SECOND_MS + offset);
    assert.equal(at({ status: "not_found", notFoundCount: 3 }).nextCheckAt, null);
    assert.deepEqual(at({ status: "invalid" }), { status: "invalid", nextCheckAt: null });
  });

  it("pulls a check forward to 08:00 IST on the hearing date", () => {
    assert.equal(pullForward(NOW + 3 * DAY_MS, "2026-12-02", NOW, CNR), istAt("2026-12-02", 8) + offset);
    const early = istAt("2026-12-02", 4);
    assert.equal(pullForward(early + DAY_MS, "2026-12-02", early, CNR), early + 6 * HOUR_MS);
    assert.equal(pullForward(NOW + DAY_MS, "2026-11-30", NOW, CNR), NOW + DAY_MS);
  });

  it("formats IST and computes pause wakeups", () => {
    assert.equal(formatIst(Date.UTC(2026, 11, 1, 0, 0)), "2026-12-01 05:30:00 IST");
    assert.equal(budgetWakeAt(NOW, CNR), nextIstMidnight(NOW) + offset);
    assert.equal(captchaExpiredAt(NOW, CNR), NOW + CAPTCHA_EXPIRED_MS + offset);
  });
});

describe("settling a check", () => {
  const entry: WatchIndexEntry = { conversationId: null, taskId: null, lastChangeAt: null, disposedAt: null, notFoundCount: 0 };
  const state = (patch: Partial<CaseState> = {}): CaseState => ({
    cnr: CNR,
    courtType: "high",
    status: "active",
    lastHearingDate: "2026-11-20",
    nextHearingDate: "2027-01-15",
    orderListHash: null,
    orders: [],
    lastCheckedAt: NOW,
    nextCheckAt: NOW,
    consecutiveErrors: 2,
    backoffUntil: NOW - 1,
    sentNotifications: {},
    downloadedOrders: {},
    pendingNotify: null,
    ...patch,
  });
  const check = (outcome: CheckOutcome): CheckState => ({
    cnr: CNR,
    cycle: 1,
    fetched: true,
    outcome,
    changeHash: null,
    summary: null,
    newOrderIds: [],
    retryAfter: null,
    reviewContinuations: 0,
  });
  const settle = (s: CaseState, outcome: CheckOutcome, answered = true) =>
    settleCase(s, entry, { check: check(outcome), cycle: 1, answered, errorsBefore: 2, now: NOW });

  it("keeps the error count for budget and expired CAPTCHAs", () => {
    const budget = state();
    settle(budget, "budget");
    assert.equal(budget.consecutiveErrors, 2);
    assert.equal(budget.nextCheckAt, budgetWakeAt(NOW, CNR));
    const captcha = state();
    settle(captcha, "captcha_expired");
    assert.equal(captcha.consecutiveErrors, 2);
    assert.equal(captcha.nextCheckAt, captchaExpiredAt(NOW, CNR));
  });

  it("counts errors once and clears them only after a full check", () => {
    const failed = state();
    settle(failed, "error");
    assert.equal(failed.consecutiveErrors, 3);
    assert.equal(failed.nextCheckAt, failed.backoffUntil);

    const client = state({ consecutiveErrors: 3, backoffUntil: NOW + HOUR_MS });
    settle(client, "error");
    assert.equal(client.consecutiveErrors, 3);
    assert.equal(client.nextCheckAt, NOW + HOUR_MS);

    const partial = state();
    settle(partial, "ok", false);
    assert.equal(partial.consecutiveErrors, 3);

    const ok = state();
    settle(ok, "ok");
    assert.equal(ok.consecutiveErrors, 0);
    assert.equal(ok.backoffUntil, null);
    assert.equal(ok.nextCheckAt, NOW + NORMAL_INTERVAL_MS + offset);
  });
});
