import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  agents, agentWakeupRequests, approvals, companies, createDb, heartbeatRuns, issueApprovals, issueComments,
  issueRecoveryActions, issueThreadInteractions, issues,
} from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { heartbeatService } from "./heartbeat.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { taskInterruptionPresentation } from "./task-interruption-presentation.js";

/**
 * A run cancelled after its work finished leaves a resolved no-replay hold
 * ("Automatic recovery stopped", no Retry, no Continue). Its next action is a
 * new message from a person. A confirmation card the agent left open before
 * that message must not park the message: the card stays open for later, and
 * the message continues the task. Governed requests (approvals, credentials,
 * tool actions) and cards the agent asked after the message still hold it, and
 * the task then says what the message waits for.
 */
describe("a person's message on a task with an old stopped-recovery hold", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("stale-hold-comment-");
    db = createDb(temporary.connectionString);
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function seed(gate: "none" | "old_card" | "new_card" | "approval", times = {
    commentAt: new Date("2026-11-30T02:41:44Z"), newCardAt: new Date("2026-11-30T02:50:00Z") }) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const sourceRunId = randomUUID(), commentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stale hold", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Claude worker", role: "engineer",
      adapterType: "claude_local", status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Finished work, stopped run", status: "blocked", assigneeAgentId: agentId });
    // The agent asked for a confirmation, then its run was cancelled after the work was done.
    if (gate === "old_card") await db.insert(issueThreadInteractions).values({ companyId, issueId, createdByAgentId: agentId,
      kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Run the test call?", supersedeOnUserComment: false } as never,
      createdAt: new Date("2026-11-19T13:45:56Z") });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, status: "cancelled", runtimeMode: "legacy",
      processPid: 999999999, errorCode: "legacy_disposition_repair_suppressed",
      error: "Execution stopped without a recorded cancellation request: Disposition repair suppressed: recorded_disposition",
      contextSnapshot: { issueId }, startedAt: new Date("2026-11-19T13:40:00Z"), finishedAt: new Date("2026-11-19T13:46:00Z") });
    await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: sourceRunId, status: "resolved", outcome: "blocked",
      nextAction: "Automatic recovery stopped. Recorded work is preserved; actions with unverified outcomes will not be repeated.",
      evidence: { runId: sourceRunId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" },
        freshContinuationCheck: { kind: "person_owned", reason: "question_pending", checks: 24 } } });
    await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorType: "user", authorUserId: "board",
      body: "Any problem with the system? I'm not getting answers.", createdAt: times.commentAt });
    if (gate === "new_card") await db.insert(issueThreadInteractions).values({ companyId, issueId, createdByAgentId: agentId,
      kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Asked after the message", supersedeOnUserComment: false } as never,
      createdAt: times.newCardAt });
    if (gate === "approval") {
      const [approval] = await db.insert(approvals).values({ companyId, type: "hire_agent", status: "pending", payload: {} }).returning();
      await db.insert(issueApprovals).values({ companyId, issueId, approvalId: approval!.id });
    }
    // Another run of the agent keeps the successor queued, so no provider is launched.
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" });
    expect(await getExecutionBlocker(db, companyId, issueId)).toMatchObject({ canRetry: false, canContinue: false });
    const run = await heartbeatService(db).wakeup(agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      requestedByActorType: "user", requestedByActorId: "board",
      payload: { issueId, commentId }, contextSnapshot: { issueId, wakeCommentId: commentId },
    });
    const parked = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"), sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`));
    return { companyId, agentId, issueId, sourceRunId, commentId, run, parked };
  }

  it.each(["none", "old_card"] as const)("starts the message as the continuation (%s)", async gate => {
    const f = await seed(gate);
    expect(f.run).toMatchObject({ status: "queued", contextSnapshot: { previousRunId: f.sourceRunId,
      explicitUserContinuation: { previousRunId: f.sourceRunId, commentId: f.commentId } } });
    expect(f.parked).toEqual([]);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    // The card is not answered or withdrawn by the message; it stays for later.
    const cards = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId));
    expect(cards.map(card => card.status)).toEqual(gate === "old_card" ? ["pending"] : []);
  });

  it.each(["new_card", "approval"] as const)("keeps the message saved behind a %s and says why", async gate => {
    const f = await seed(gate);
    expect(f.run).toBeNull();
    expect(f.parked).toHaveLength(1);
    expect(f.parked[0]!.payload).toMatchObject({ executionWait: { reason: "decision_pending" } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ savedMessageCount: 1 });
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    const presentation = await taskInterruptionPresentation(db, issue!);
    if (gate === "approval") expect(presentation).toMatchObject({ responsibility: "user", state: "waiting_for_user", userAction: "approval" });
    else expect(presentation).toMatchObject({ canRetry: false,
      retryWait: { reason: "decision_pending", message: expect.stringContaining("Your message is saved") } });
  });

  async function withdrawHoldingCard(f: Awaited<ReturnType<typeof seed>>) {
    const [card] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId));
    await issueThreadInteractionService(db).withdrawInteraction({ id: f.issueId, companyId: f.companyId, status: "blocked" },
      card!.id, { reason: "No longer needed" }, { agentId: f.agentId });
    await heartbeatService(db).resumeQueuedRuns();
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, f.parked[0]!.id));
    const queued = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.companyId),
      eq(heartbeatRuns.status, "queued")));
    return { wake: wake!, queued };
  }

  it("starts the saved message once the card holding it is withdrawn", async () => {
    const f = await seed("new_card");
    const { wake, queued } = await withdrawHoldingCard(f);
    expect(wake.status).not.toBe("deferred_issue_execution");
    expect(queued).toHaveLength(1);
    expect(queued[0]!.contextSnapshot).toMatchObject({ previousRunId: f.sourceRunId,
      explicitUserContinuation: { previousRunId: f.sourceRunId, commentId: f.commentId } });
  });

  it("does not let a released message from before the stop restart the cancelled run", async () => {
    const f = await seed("new_card", { commentAt: new Date("2026-11-19T13:45:00Z"), newCardAt: new Date("2026-11-19T13:45:30Z") });
    expect(f.parked).toHaveLength(1);
    const { wake, queued } = await withdrawHoldingCard(f);
    expect(wake.status).toBe("deferred_issue_execution");
    expect(queued).toEqual([]);
  });
});
