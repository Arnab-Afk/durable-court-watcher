import type { CaseState, CaseStatus, WatchIndexEntry } from "../state/docs.js";
import { istAt, istDate, istDaysBetween, nextIstMidnight } from "../util/time.js";
import { stableFraction } from "./backoff.js";

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
export const OFFSET_MAX_MS = 30 * 60 * 1000;

export const ACTIVE_INTERVAL_MS = 6 * HOUR_MS;
export const NORMAL_INTERVAL_MS = 24 * HOUR_MS;
export const DORMANT_INTERVAL_MS = 7 * DAY_MS;
export const DISPOSED_INTERVAL_MS = 30 * DAY_MS;
export const DISPOSED_WATCH_MS = 90 * DAY_MS;
export const NOT_FOUND_FIRST_MS = 24 * HOUR_MS;
export const NOT_FOUND_SECOND_MS = 72 * HOUR_MS;
export const NOT_FOUND_LIMIT = 3;
export const CAPTCHA_EXPIRED_MS = 6 * HOUR_MS;
export const MIN_AFTER_CHECK_MS = 6 * HOUR_MS;

const ACTIVE_WINDOW_DAYS = 7;
const DORMANT_WINDOW_DAYS = 180;
const HEARING_HOUR_IST = 8;

/** Deterministic 0–30 minute offset derived from the CNR. */
export function cnrOffsetMs(cnr: string): number {
  return Math.min(OFFSET_MAX_MS, Math.floor(stableFraction(cnr) * (OFFSET_MAX_MS + 1)));
}

/** When a case paused by the daily budget checks again. */
export function budgetWakeAt(now: number, cnr: string): number {
  return nextIstMidnight(now) + cnrOffsetMs(cnr);
}

/** When a case whose CAPTCHA went unanswered checks again. */
export function captchaExpiredAt(now: number, cnr: string): number {
  return now + CAPTCHA_EXPIRED_MS + cnrOffsetMs(cnr);
}

export interface ScheduleInput {
  readonly cnr: string;
  readonly status: CaseStatus;
  readonly nextHearingDate: string | null;
  readonly lastHearingDate: string | null;
  readonly lastCheckedAt: number | null;
  readonly lastChangeAt: number | null;
  readonly disposedAt: number | null;
  readonly notFoundCount: number;
  readonly now: number;
}

export interface ScheduleResult {
  readonly status: CaseStatus;
  readonly nextCheckAt: number | null;
}

function pending(input: ScheduleInput): { status: CaseStatus; interval: number } {
  const today = istDate(input.now);
  const sinceChange = input.lastChangeAt === null ? Infinity : input.now - input.lastChangeAt;
  const untilHearing = input.nextHearingDate === null ? null : istDaysBetween(today, input.nextHearingDate);

  if ((untilHearing !== null && untilHearing >= 0 && untilHearing <= ACTIVE_WINDOW_DAYS) || sinceChange <= ACTIVE_WINDOW_DAYS * DAY_MS) {
    return { status: "active", interval: ACTIVE_INTERVAL_MS };
  }
  if (untilHearing !== null) {
    if (untilHearing > DORMANT_WINDOW_DAYS) return { status: "dormant", interval: DORMANT_INTERVAL_MS };
    return { status: "active", interval: NORMAL_INTERVAL_MS };
  }
  const sinceHearing =
    input.lastHearingDate === null ? Infinity : (istDaysBetween(input.lastHearingDate, today) * DAY_MS);
  if (Math.min(sinceHearing, sinceChange) >= DORMANT_WINDOW_DAYS * DAY_MS) {
    return { status: "dormant", interval: DORMANT_INTERVAL_MS };
  }
  return { status: "active", interval: NORMAL_INTERVAL_MS };
}

/** Moves a check to 08:00 IST on an earlier upcoming hearing date, never within 6 hours of the last check. */
export function pullForward(computed: number, nextHearingDate: string | null, lastCheckedAt: number, cnr: string): number {
  if (nextHearingDate === null) return computed;
  const hearing = istAt(nextHearingDate, HEARING_HOUR_IST) + cnrOffsetMs(cnr);
  if (hearing <= lastCheckedAt || hearing >= computed) return computed;
  return Math.min(computed, Math.max(hearing, lastCheckedAt + MIN_AFTER_CHECK_MS));
}

/** Next check time and status for a completed portal answer. */
export function nextSchedule(input: ScheduleInput): ScheduleResult {
  const offset = cnrOffsetMs(input.cnr);
  const from = input.lastCheckedAt ?? input.now;

  switch (input.status) {
    case "invalid":
      return { status: "invalid", nextCheckAt: null };
    case "not_found": {
      if (input.notFoundCount >= NOT_FOUND_LIMIT) return { status: "not_found", nextCheckAt: null };
      const interval = input.notFoundCount <= 1 ? NOT_FOUND_FIRST_MS : NOT_FOUND_SECOND_MS;
      return { status: "not_found", nextCheckAt: from + interval + offset };
    }
    case "disposed": {
      const end = (input.disposedAt ?? input.now) + DISPOSED_WATCH_MS;
      if (input.now >= end) return { status: "disposed", nextCheckAt: null };
      return { status: "disposed", nextCheckAt: Math.min(from + DISPOSED_INTERVAL_MS + offset, end + offset) };
    }
    case "active":
    case "dormant": {
      const { status, interval } = pending(input);
      const computed = Math.max(from, input.now) + interval + offset;
      return { status, nextCheckAt: pullForward(computed, input.nextHearingDate, from, input.cnr) };
    }
  }
}

export function scheduleFromCase(state: CaseState, entry: WatchIndexEntry | undefined, now: number): ScheduleResult {
  return nextSchedule({
    cnr: state.cnr,
    status: state.status,
    nextHearingDate: state.nextHearingDate,
    lastHearingDate: state.lastHearingDate,
    lastCheckedAt: state.lastCheckedAt,
    lastChangeAt: entry?.lastChangeAt ?? null,
    disposedAt: entry?.disposedAt ?? null,
    notFoundCount: entry?.notFoundCount ?? 0,
    now,
  });
}
