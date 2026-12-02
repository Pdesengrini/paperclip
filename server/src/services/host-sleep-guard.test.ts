import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createHostSleepGuard } from "./host-sleep-guard.js";

type Spawned = { command: string; args: string[]; child: FakeChild };
class FakeChild extends EventEmitter {
  killed = false;
  kill() { this.killed = true; this.emit("exit", null, "SIGTERM"); return true; }
  unref() {}
}

function fakeSpawn() {
  const spawned: Spawned[] = [];
  const spawn = (command: string, args: string[]) => {
    const child = new FakeChild();
    spawned.push({ command, args, child });
    return child;
  };
  return { spawned, spawn: spawn as unknown as NonNullable<Parameters<typeof createHostSleepGuard>[0]>["spawn"] };
}

describe("host sleep guard", () => {
  it("holds one caffeinate assertion, bound to the server process, for any number of holders", () => {
    const { spawned, spawn } = fakeSpawn();
    const guard = createHostSleepGuard({ platform: "darwin", spawn, pid: 4242 });
    const first = guard.hold();
    const second = guard.hold();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ command: "/usr/bin/caffeinate", args: ["-i", "-s", "-w", "4242"] });
    first();
    first();
    expect(spawned[0]!.child.killed).toBe(false);
    second();
    expect(spawned[0]!.child.killed).toBe(true);
    expect(guard.holders()).toBe(0);
  });

  it("takes a new assertion when the last one exited while runs still hold the guard", () => {
    const { spawned, spawn } = fakeSpawn();
    const guard = createHostSleepGuard({ platform: "darwin", spawn, pid: 1 });
    const release = guard.hold();
    spawned[0]!.child.emit("exit", 1, null);
    const next = guard.hold();
    expect(spawned).toHaveLength(2);
    release();
    next();
    expect(spawned[1]!.child.killed).toBe(true);
  });

  it("keeps counting holders without an assertion when caffeinate cannot start", () => {
    const { spawned, spawn } = fakeSpawn();
    const guard = createHostSleepGuard({ platform: "darwin", spawn, pid: 1 });
    const release = guard.hold();
    spawned[0]!.child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    expect(guard.holders()).toBe(1);
    release();
    expect(guard.holders()).toBe(0);
  });

  it("does nothing on hosts other than macOS", () => {
    const { spawned, spawn } = fakeSpawn();
    const release = createHostSleepGuard({ platform: "linux", spawn, pid: 1 }).hold();
    release();
    expect(spawned).toHaveLength(0);
  });
});
