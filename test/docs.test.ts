import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TaskId } from "@earendil-works/pi-durable";
import { CaseDoc, CheckDoc, PendingWaitDoc, type PendingWait, WatchIndexDoc } from "../src/state/docs.js";
import { context, memorySession } from "./helpers.js";

describe("document definitions", () => {
  it("round-trips each document", async () => {
    const session = memorySession();
    const wait: PendingWait = {
      waitId: "captcha-1-1",
      type: "captcha",
      cnr: "DLHC010012342023",
      taskId: 1 as TaskId,
      token: "watcher.captcha",
      signalKey: "captcha-1-1",
      metadata: { imagePath: null, prompt: "2+2", sessionRef: "s1", attempt: 1 },
      createdAt: 1,
      expiresAt: 2,
      resolved: false,
    };
    const conversationId = await session.commit(async (tx) => {
      await tx.doc(CaseDoc, "BAD", { cnr: "BAD", courtType: null, now: 5 });
      await tx.doc(PendingWaitDoc, wait.waitId, wait);
      (await tx.doc(WatchIndexDoc)).openWaits[wait.waitId] = true;
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      (await tx.doc(CheckDoc, conversation.id)).cnr = wait.cnr;
      return conversation.id;
    }, context);

    const invalid = await session.snapshot(CaseDoc, "BAD", context);
    assert.equal(invalid?.status, "invalid");
    assert.equal(invalid?.courtType, null);
    assert.equal(invalid?.nextCheckAt, null);
    assert.deepEqual(await session.snapshot(PendingWaitDoc, wait.waitId, context), wait);
    assert.deepEqual((await session.snapshot(WatchIndexDoc, context))?.openWaits, { [wait.waitId]: true });
    assert.equal((await session.snapshot(CheckDoc, conversationId, context))?.cnr, wait.cnr);
    await session.close(context);
  });
});
