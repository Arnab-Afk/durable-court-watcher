const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The IST calendar date (YYYY-MM-DD) of an epoch-millisecond instant. */
export function istDate(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function istYear(ms: number): number {
  return new Date(ms + IST_OFFSET_MS).getUTCFullYear();
}

/** The next IST midnight strictly after `ms`. */
export function nextIstMidnight(ms: number): number {
  return (Math.floor((ms + IST_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - IST_OFFSET_MS;
}

/** Epoch milliseconds of `hour:minute` IST on an IST calendar date (`YYYY-MM-DD`). */
export function istAt(date: string, hour: number, minute = 0): number {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year!, month! - 1, day!, hour, minute) - IST_OFFSET_MS;
}

/** Whole IST calendar days from `from` to `to`, both `YYYY-MM-DD`. */
export function istDaysBetween(from: string, to: string): number {
  return Math.round((istAt(to, 0) - istAt(from, 0)) / DAY_MS);
}

/** A readable IST timestamp for CLI output. */
export function formatIst(ms: number): string {
  const shifted = new Date(ms + IST_OFFSET_MS);
  const iso = shifted.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} IST`;
}
