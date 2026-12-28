import { defineSignal } from "@earendil-works/pi-durable";
import { bool, obj, str } from "@earendil-works/pi-schema";

export const Captcha = defineSignal({
  name: "watcher.captcha",
  version: 1,
  schema: obj({ answer: str({ minLength: 1, maxLength: 32 }) }),
});

export const Approval = defineSignal({
  name: "watcher.approval",
  version: 1,
  schema: obj({ allow: bool() }),
});

export const SIGNALS = {
  "watcher.captcha": Captcha,
  "watcher.approval": Approval,
} as const;
