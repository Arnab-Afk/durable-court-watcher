import {
  type CheckpointInfo,
  type ConversationId,
  defineDoc,
  defineDocFamily,
  type TaskId,
} from "@earendil-works/pi-durable";
import { DEFAULT_DAILY_REQUEST_LIMIT } from "../config.js";

export type CourtType = "supreme" | "high" | "district";
export type CaseStatus = "active" | "dormant" | "disposed" | "not_found" | "invalid";

export type Order = {
  orderId: string;
  orderDate: string;
  title: string;
  url: string | null;
};

export type EffectRecord = {
  state: "claimed" | "done" | "uncertain";
  taskId: TaskId;
  at: number;
};

export type CaseState = {
  cnr: string;
  courtType: CourtType | null;
  status: CaseStatus;
  lastHearingDate: string | null;
  nextHearingDate: string | null;
  orderListHash: string | null;
  orders: Order[];
  lastCheckedAt: number | null;
  nextCheckAt: number | null;
  consecutiveErrors: number;
  backoffUntil: number | null;
  sentNotifications: Record<string, EffectRecord>;
  downloadedOrders: Record<string, EffectRecord>;
  /** A detected change whose notification has not been claimed yet. */
  pendingNotify: PendingNotify | null;
};

export type PendingNotify = {
  changeHash: string;
  summary: string;
  newOrderIds: string[];
};

export type CaseSeed = {
  cnr: string;
  courtType: CourtType | null;
  now: number;
};

export type CaptchaMetadata = {
  imagePath: string | null;
  prompt: string | null;
  sessionRef: string;
  attempt: number;
};

export type ApprovalMetadata = {
  orderId: string;
  orderDate: string;
  idempotencyKey: string;
};

export type PendingWait = {
  waitId: string;
  cnr: string;
  taskId: TaskId;
  token: "watcher.captcha" | "watcher.approval";
  signalKey: string;
  createdAt: number;
  expiresAt: number;
  resolved: boolean;
} & ({ type: "captcha"; metadata: CaptchaMetadata } | { type: "download_approval"; metadata: ApprovalMetadata });

export type Budget = {
  dailyLimit: number;
  usedToday: number;
  windowDateIST: string;
  totalRequests: number;
};

export type WatchIndexEntry = {
  conversationId: ConversationId | null;
  taskId: TaskId | null;
  lastChangeAt: number | null;
  disposedAt: number | null;
  notFoundCount: number;
};

export type WatchIndex = {
  cases: Record<string, WatchIndexEntry>;
  openWaits: Record<string, true>;
  approvalsByKey: Record<string, string>;
};

export type CheckOutcome = "ok" | "not_found" | "error" | "budget" | "captcha_expired";

export type CheckState = {
  cnr: string;
  cycle: number;
  fetched: boolean;
  outcome: CheckOutcome | null;
  changeHash: string | null;
  summary: string | null;
  newOrderIds: string[];
  retryAfter: number | null;
  reviewContinuations: number;
};

const checkpointWhen = (_value: unknown, _ops: unknown, info: CheckpointInfo) => info.deltasSinceBase >= 50;

export const CaseDoc = defineDocFamily<CaseState, CaseSeed>({
  kind: "watcher.case",
  version: 1,
  scope: "session",
  family: true,
  initial: ({ cnr, courtType, now }) => ({
    cnr,
    courtType,
    status: courtType === null ? "invalid" : "active",
    lastHearingDate: null,
    nextHearingDate: null,
    orderListHash: null,
    orders: [],
    lastCheckedAt: null,
    nextCheckAt: courtType === null ? null : now,
    consecutiveErrors: 0,
    backoffUntil: null,
    sentNotifications: {},
    downloadedOrders: {},
    pendingNotify: null,
  }),
  checkpointWhen,
});

export const PendingWaitDoc = defineDocFamily<PendingWait, PendingWait>({
  kind: "watcher.pending-wait",
  version: 1,
  scope: "session",
  family: true,
  initial: (wait) => wait,
  checkpointWhen,
});

export const BudgetDoc = defineDoc<Budget>({
  kind: "watcher.budget",
  version: 1,
  scope: "session",
  initial: () => ({
    dailyLimit: DEFAULT_DAILY_REQUEST_LIMIT,
    usedToday: 0,
    windowDateIST: "",
    totalRequests: 0,
  }),
  checkpointWhen,
});

export const WatchIndexDoc = defineDoc<WatchIndex>({
  kind: "watcher.index",
  version: 1,
  scope: "session",
  initial: () => ({ cases: {}, openWaits: {}, approvalsByKey: {} }),
  checkpointWhen,
});

export const CheckDoc = defineDoc<CheckState>({
  kind: "watcher.check",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    cnr: "",
    cycle: 0,
    fetched: false,
    outcome: null,
    changeHash: null,
    summary: null,
    newOrderIds: [],
    retryAfter: null,
    reviewContinuations: 0,
  }),
  checkpointWhen,
});
