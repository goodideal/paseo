import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import {
  ClientNotificationFilterStore,
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  extractOwnerIdFromMetadata,
  getNotificationPresenceGroupKey,
  isDefaultClientNotificationFilter,
  matchesClientNotificationFilter,
  normalizeClientNotificationFilter,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_OWNER_META_KEY,
} from "./notification-filter-store.js";
import { PRIVATE_FILE_MODE } from "./private-files.js";

function createLogger(): pino.Logger {
  const logger = {
    child: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return logger as unknown as pino.Logger;
}

describe("notification-filter-store", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      removeTempDirSync(dir);
    }
  });

  it("normalizes and checks default filters cleanly", () => {
    const normalized = normalizeClientNotificationFilter({
      mode: "selected",
      ownerIds: [" jerry ", "alice", "jerry", ""],
      includeUnclaimed: true,
      events: { agentFinished: false },
    });

    expect(normalized).toEqual({
      mode: "selected",
      ownerIds: ["alice", "jerry"],
      includeUnclaimed: true,
      includeSystemBot: false,
      events: {
        agentFinished: false,
        agentPermission: true,
        agentError: true,
        terminal: true,
        plugin: true,
      },
    });
    expect(isDefaultClientNotificationFilter(DEFAULT_CLIENT_NOTIFICATION_FILTER)).toBe(true);
    expect(
      isDefaultClientNotificationFilter({
        ...DEFAULT_CLIENT_NOTIFICATION_FILTER,
        events: { ...DEFAULT_CLIENT_NOTIFICATION_FILTER.events, agentFinished: false },
      }),
    ).toBe(false);
  });

  it("extracts team-collab owner id safely from metadata", () => {
    expect(extractOwnerIdFromMetadata(null)).toBeNull();
    expect(extractOwnerIdFromMetadata({})).toBeNull();
    expect(extractOwnerIdFromMetadata({ [TEAM_COLLAB_OWNER_META_KEY]: { id: "  jerry " } })).toBe(
      "jerry",
    );
    expect(extractOwnerIdFromMetadata({ [TEAM_COLLAB_OWNER_META_KEY]: { id: "   " } })).toBeNull();
  });

  it("evaluates owner scope, unclaimed, system-bot, and event switches", () => {
    const jerryOnly = normalizeClientNotificationFilter({
      mode: "selected",
      ownerIds: ["jerry"],
      includeUnclaimed: false,
      includeSystemBot: false,
    });

    expect(
      matchesClientNotificationFilter(jerryOnly, {
        kind: "agent",
        agentReason: "finished",
        ownerId: "jerry",
        hasOwnerScope: true,
      }),
    ).toBe(true);
    expect(
      matchesClientNotificationFilter(jerryOnly, {
        kind: "agent",
        agentReason: "finished",
        ownerId: "bob",
        hasOwnerScope: true,
      }),
    ).toBe(false);
    expect(
      matchesClientNotificationFilter(jerryOnly, {
        kind: "agent",
        agentReason: "finished",
        ownerId: null,
        hasOwnerScope: true,
      }),
    ).toBe(false);
    expect(
      matchesClientNotificationFilter(jerryOnly, {
        kind: "agent",
        agentReason: "finished",
        ownerId: SYSTEM_BOT_MEMBER_ID,
        hasOwnerScope: true,
      }),
    ).toBe(false);
    // Global non-scoped plugin alerts pass through when plugin event is enabled
    expect(
      matchesClientNotificationFilter(jerryOnly, {
        kind: "plugin",
        ownerId: null,
        hasOwnerScope: false,
      }),
    ).toBe(true);

    const withSpecials = normalizeClientNotificationFilter({
      mode: "selected",
      ownerIds: ["jerry"],
      includeUnclaimed: true,
      includeSystemBot: true,
      events: { agentFinished: false, terminal: false, plugin: false },
    });
    expect(
      matchesClientNotificationFilter(withSpecials, {
        kind: "agent",
        agentReason: "permission",
        ownerId: null,
        hasOwnerScope: true,
      }),
    ).toBe(true);
    expect(
      matchesClientNotificationFilter(withSpecials, {
        kind: "agent",
        agentReason: "permission",
        ownerId: SYSTEM_BOT_MEMBER_ID,
        hasOwnerScope: true,
      }),
    ).toBe(true);
    expect(
      matchesClientNotificationFilter(withSpecials, {
        kind: "agent",
        agentReason: "finished",
        ownerId: "jerry",
        hasOwnerScope: true,
      }),
    ).toBe(false);
    expect(
      matchesClientNotificationFilter(withSpecials, {
        kind: "terminal",
        ownerId: "jerry",
        hasOwnerScope: true,
      }),
    ).toBe(false);
    expect(
      matchesClientNotificationFilter(withSpecials, {
        kind: "plugin",
        ownerId: null,
        hasOwnerScope: false,
      }),
    ).toBe(false);
  });

  it("derives stable presence group keys per owner set", () => {
    expect(getNotificationPresenceGroupKey(DEFAULT_CLIENT_NOTIFICATION_FILTER)).toBe("default");
    expect(
      getNotificationPresenceGroupKey(
        normalizeClientNotificationFilter({
          mode: "selected",
          ownerIds: ["jerry", "alice"],
          includeUnclaimed: true,
        }),
      ),
    ).toBe('owners:["alice","jerry"]');
    expect(
      getNotificationPresenceGroupKey(
        normalizeClientNotificationFilter({
          mode: "selected",
          ownerIds: ["a,b"],
        }),
      ),
    ).not.toBe(
      getNotificationPresenceGroupKey(
        normalizeClientNotificationFilter({
          mode: "selected",
          ownerIds: ["a", "b"],
        }),
      ),
    );
    expect(
      getNotificationPresenceGroupKey(
        normalizeClientNotificationFilter({
          mode: "selected",
          ownerIds: [],
          includeSystemBot: true,
        }),
      ),
    ).toBe("special:bot:");
  });

  it("persists filters atomically, cleans up defaults, and skips disk on missing file", async () => {
    const dir = createTempDirSync("paseo-notif-filter-", { cleanup: "manual" });
    tempDirs.push(dir);
    const filePath = path.join(dir, "notification-filters.json");

    const store = new ClientNotificationFilterStore(createLogger(), filePath);
    await store.ensureLoaded();
    expect(store.hasAnyActiveFilter()).toBe(false);
    await expect(store.getAsync("client-1")).resolves.toEqual(DEFAULT_CLIENT_NOTIFICATION_FILTER);

    const saved = await store.set("client-1", {
      mode: "selected",
      ownerIds: ["jerry"],
      includeUnclaimed: false,
      includeSystemBot: false,
    });
    expect(saved.mode).toBe("selected");
    expect(saved.ownerIds).toEqual(["jerry"]);
    expect(store.hasAnyActiveFilter()).toBe(true);

    if (process.platform !== "win32") {
      expect(statSync(filePath).mode & 0o777).toBe(PRIVATE_FILE_MODE);
    }

    const reloaded = new ClientNotificationFilterStore(createLogger(), filePath);
    await reloaded.ensureLoaded();
    expect(reloaded.hasAnyActiveFilter()).toBe(true);
    expect(reloaded.get("client-1").ownerIds).toEqual(["jerry"]);

    // Resetting to default removes entry from persisted store
    await reloaded.set("client-1", DEFAULT_CLIENT_NOTIFICATION_FILTER);
    expect(reloaded.hasAnyActiveFilter()).toBe(false);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({ version: 1, filters: {} });
  });

  it("does not update in-memory state when atomic write throws", async () => {
    let failWrites = true;
    const store = new ClientNotificationFilterStore(
      createLogger(),
      path.join(tmpdir(), `missing-filter-${process.pid}.json`),
      async () => {
        if (failWrites) throw new Error("disk full");
      },
    );
    await expect(store.set("client-1", { mode: "selected", ownerIds: ["jerry"] })).rejects.toThrow(
      "disk full",
    );
    expect(store.hasAnyActiveFilter()).toBe(false);

    failWrites = false;
    await store.set("client-1", { mode: "selected", ownerIds: ["jerry"] });
    expect(store.hasAnyActiveFilter()).toBe(true);
  });

  it("isolates notification filters across accounts sharing a clientId and restricts legacy fallback to owner", async () => {
    const dir = createTempDirSync("paseo-notif-filter-accounts-");
    tempDirs.push(dir);
    const filePath = path.join(dir, "notification-filters.json");
    const store = new ClientNotificationFilterStore(createLogger(), filePath);
    await store.ensureLoaded();

    // Seed legacy unscoped filter
    await store.set("shared-device", { mode: "selected", ownerIds: ["owner-only"] });
    expect(store.get("shared-device", "owner").ownerIds).toEqual(["owner-only"]);
    expect(store.get("shared-device", "bob")).toEqual(DEFAULT_CLIENT_NOTIFICATION_FILTER);

    // Non-owner write stays isolated from owner
    await store.set("shared-device", { mode: "selected", ownerIds: ["bob"] }, "bob");
    expect(store.get("shared-device", "bob").ownerIds).toEqual(["bob"]);
    expect(store.get("shared-device", "owner").ownerIds).toEqual(["owner-only"]);

    // Owner scoped write clears legacy bare key and isolates from bob
    await store.set("shared-device", { mode: "selected", ownerIds: ["jerry"] }, "owner");
    expect(store.get("shared-device", "owner").ownerIds).toEqual(["jerry"]);
    expect(store.get("shared-device", "bob").ownerIds).toEqual(["bob"]);
    const persisted = JSON.parse(readFileSync(filePath, "utf8")) as {
      filters: Record<string, unknown>;
    };
    expect(persisted.filters["shared-device"]).toBeUndefined();
  });
});
