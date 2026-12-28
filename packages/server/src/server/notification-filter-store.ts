import { readFile } from "node:fs/promises";
import { BUILT_IN_OWNER_ACCOUNT_ID } from "@getpaseo/protocol/access";
import type pino from "pino";
import { z } from "zod";
import { ensurePrivateFileAsync, writePrivateFileAtomic } from "./private-files.js";

export const CLIENT_NOTIFICATION_FILTER_GET_RPC = "paseo.notifications.filter.get.request" as const;
export const CLIENT_NOTIFICATION_FILTER_SET_RPC = "paseo.notifications.filter.set.request" as const;
export const TEAM_COLLAB_OWNER_META_KEY = "team-collab.owner" as const;
export const SYSTEM_BOT_MEMBER_ID = "system-bot" as const;

export const ClientNotificationFilterEventsSchema = z.object({
  agentFinished: z.boolean().default(true),
  agentPermission: z.boolean().default(true),
  agentError: z.boolean().default(true),
  terminal: z.boolean().default(true),
  plugin: z.boolean().default(true),
});

export type ClientNotificationFilterEvents = z.infer<typeof ClientNotificationFilterEventsSchema>;

export const ClientNotificationFilterSchema = z.object({
  mode: z.enum(["all", "selected"]).default("all"),
  ownerIds: z.array(z.string().trim().min(1)).default([]),
  includeUnclaimed: z.boolean().default(false),
  includeSystemBot: z.boolean().default(false),
  events: ClientNotificationFilterEventsSchema.default({
    agentFinished: true,
    agentPermission: true,
    agentError: true,
    terminal: true,
    plugin: true,
  }),
});

export type ClientNotificationFilter = z.infer<typeof ClientNotificationFilterSchema>;
export type ClientNotificationFilterInput = z.input<typeof ClientNotificationFilterSchema>;

export const DEFAULT_CLIENT_NOTIFICATION_FILTER: ClientNotificationFilter = {
  mode: "all",
  ownerIds: [],
  includeUnclaimed: false,
  includeSystemBot: false,
  events: {
    agentFinished: true,
    agentPermission: true,
    agentError: true,
    terminal: true,
    plugin: true,
  },
};

export interface NotificationFilterEventContext {
  kind: "agent" | "terminal" | "plugin";
  agentReason?: "finished" | "error" | "permission";
  ownerId: string | null;
  hasOwnerScope: boolean;
}

function cloneFilter(filter: ClientNotificationFilter): ClientNotificationFilter {
  return {
    mode: filter.mode,
    ownerIds: [...filter.ownerIds],
    includeUnclaimed: filter.includeUnclaimed,
    includeSystemBot: filter.includeSystemBot,
    events: { ...filter.events },
  };
}

function normalizeOwnerIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      unique.add(trimmed);
    }
  }
  return Array.from(unique).sort();
}

export function normalizeClientNotificationFilter(raw?: unknown): ClientNotificationFilter {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneFilter(DEFAULT_CLIENT_NOTIFICATION_FILTER);
  }
  const candidate = raw as {
    mode?: unknown;
    ownerIds?: unknown;
    includeUnclaimed?: unknown;
    includeSystemBot?: unknown;
    events?: unknown;
  };
  const eventsCandidate =
    candidate.events && typeof candidate.events === "object" && !Array.isArray(candidate.events)
      ? (candidate.events as Record<string, unknown>)
      : {};

  return {
    mode: candidate.mode === "selected" ? "selected" : "all",
    ownerIds: normalizeOwnerIds(candidate.ownerIds),
    includeUnclaimed:
      typeof candidate.includeUnclaimed === "boolean"
        ? candidate.includeUnclaimed
        : DEFAULT_CLIENT_NOTIFICATION_FILTER.includeUnclaimed,
    includeSystemBot:
      typeof candidate.includeSystemBot === "boolean"
        ? candidate.includeSystemBot
        : DEFAULT_CLIENT_NOTIFICATION_FILTER.includeSystemBot,
    events: {
      agentFinished:
        typeof eventsCandidate.agentFinished === "boolean"
          ? eventsCandidate.agentFinished
          : DEFAULT_CLIENT_NOTIFICATION_FILTER.events.agentFinished,
      agentPermission:
        typeof eventsCandidate.agentPermission === "boolean"
          ? eventsCandidate.agentPermission
          : DEFAULT_CLIENT_NOTIFICATION_FILTER.events.agentPermission,
      agentError:
        typeof eventsCandidate.agentError === "boolean"
          ? eventsCandidate.agentError
          : DEFAULT_CLIENT_NOTIFICATION_FILTER.events.agentError,
      terminal:
        typeof eventsCandidate.terminal === "boolean"
          ? eventsCandidate.terminal
          : DEFAULT_CLIENT_NOTIFICATION_FILTER.events.terminal,
      plugin:
        typeof eventsCandidate.plugin === "boolean"
          ? eventsCandidate.plugin
          : DEFAULT_CLIENT_NOTIFICATION_FILTER.events.plugin,
    },
  };
}

export function isDefaultClientNotificationFilter(filter: ClientNotificationFilter): boolean {
  return (
    filter.mode === "all" &&
    filter.events.agentFinished &&
    filter.events.agentPermission &&
    filter.events.agentError &&
    filter.events.terminal &&
    filter.events.plugin
  );
}

export function extractOwnerIdFromMetadata(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  const rawOwner = (metadata as Record<string, unknown>)[TEAM_COLLAB_OWNER_META_KEY];
  if (!rawOwner || typeof rawOwner !== "object" || Array.isArray(rawOwner)) {
    return null;
  }
  const rawId = (rawOwner as Record<string, unknown>).id;
  if (typeof rawId !== "string") {
    return null;
  }
  const trimmed = rawId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isEventEnabled(
  filter: ClientNotificationFilter,
  event: NotificationFilterEventContext,
): boolean {
  if (event.kind === "agent") {
    switch (event.agentReason) {
      case "finished":
        return filter.events.agentFinished;
      case "permission":
        return filter.events.agentPermission;
      case "error":
        return filter.events.agentError;
      default:
        return true;
    }
  }
  if (event.kind === "terminal") {
    return filter.events.terminal;
  }
  return filter.events.plugin;
}

export function matchesClientNotificationFilter(
  filter: ClientNotificationFilter,
  event: NotificationFilterEventContext,
): boolean {
  if (!isEventEnabled(filter, event)) {
    return false;
  }
  if (filter.mode === "all" || !event.hasOwnerScope) {
    return true;
  }
  if (event.ownerId === null) {
    return filter.includeUnclaimed;
  }
  if (event.ownerId === SYSTEM_BOT_MEMBER_ID) {
    return filter.includeSystemBot || filter.ownerIds.includes(SYSTEM_BOT_MEMBER_ID);
  }
  return filter.ownerIds.includes(event.ownerId);
}

export function getNotificationPresenceGroupKey(filter: ClientNotificationFilter): string {
  if (filter.mode === "all") {
    return "default";
  }
  if (filter.ownerIds.length > 0) {
    return `owners:${JSON.stringify([...filter.ownerIds].sort())}`;
  }
  const botPart = filter.includeSystemBot ? "bot" : "";
  const unclaimedPart = filter.includeUnclaimed ? "unclaimed" : "";
  return `special:${botPart}:${unclaimedPart}`;
}

function scopedFilterKey(clientId: string, accountId?: string | null): string {
  const normalizedAccountId = typeof accountId === "string" ? accountId.trim() : "";
  if (!normalizedAccountId) {
    return clientId;
  }
  return JSON.stringify([normalizedAccountId, clientId]);
}

export class ClientNotificationFilterStore {
  private readonly logger: pino.Logger;
  private filters = new Map<string, ClientNotificationFilter>();
  private readonly filePath: string;
  private readonly write: typeof writePrivateFileAtomic;
  private readonly loadPromise: Promise<void>;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    logger: pino.Logger,
    filePath: string,
    write: typeof writePrivateFileAtomic = writePrivateFileAtomic,
  ) {
    this.logger = logger.child({ component: "notification-filter-store" });
    this.filePath = filePath;
    this.write = write;
    this.loadPromise = this.loadFromDisk();
  }

  ensureLoaded(): Promise<void> {
    return this.loadPromise;
  }

  get(clientId: string | null | undefined, accountId?: string | null): ClientNotificationFilter {
    const normalized = typeof clientId === "string" ? clientId.trim() : "";
    if (!normalized) {
      return cloneFilter(DEFAULT_CLIENT_NOTIFICATION_FILTER);
    }
    const normalizedAccountId = typeof accountId === "string" ? accountId.trim() : "";
    const scoped = normalizedAccountId
      ? this.filters.get(scopedFilterKey(normalized, normalizedAccountId))
      : undefined;
    if (scoped) {
      return cloneFilter(scoped);
    }
    // Only the built-in owner (or unscoped legacy callers) may read legacy bare clientId keys.
    if (!normalizedAccountId || normalizedAccountId === BUILT_IN_OWNER_ACCOUNT_ID) {
      const legacy = this.filters.get(normalized);
      if (legacy) {
        return cloneFilter(legacy);
      }
    }
    return cloneFilter(DEFAULT_CLIENT_NOTIFICATION_FILTER);
  }

  async getAsync(
    clientId: string | null | undefined,
    accountId?: string | null,
  ): Promise<ClientNotificationFilter> {
    await this.loadPromise;
    return this.get(clientId, accountId);
  }

  async set(
    clientId: string,
    rawInput: unknown,
    accountId?: string | null,
  ): Promise<ClientNotificationFilter> {
    const normalizedClientId = clientId.trim();
    if (!normalizedClientId) {
      throw new Error("Client ID is required");
    }
    const normalizedAccountId = typeof accountId === "string" ? accountId.trim() : "";
    const storageKey = scopedFilterKey(normalizedClientId, normalizedAccountId);
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      await this.loadPromise;
      const parsed = ClientNotificationFilterSchema.parse(rawInput);
      const normalized = normalizeClientNotificationFilter(parsed);

      const next = new Map(this.filters);
      if (isDefaultClientNotificationFilter(normalized)) {
        next.delete(storageKey);
      } else {
        next.set(storageKey, normalized);
      }
      // Clear any shadowed legacy bare key when the built-in owner writes a scoped entry.
      if (normalizedAccountId === BUILT_IN_OWNER_ACCOUNT_ID && storageKey !== normalizedClientId) {
        next.delete(normalizedClientId);
      }

      await this.persist(next);
      this.filters = next;
      return cloneFilter(normalized);
    } finally {
      release();
    }
  }

  hasAnyActiveFilter(): boolean {
    return this.filters.size > 0;
  }

  private async loadFromDisk(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      await ensurePrivateFileAsync(this.filePath);
      const parsed = JSON.parse(raw) as { filters?: unknown };
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      const rawFilters = parsed.filters;
      if (!rawFilters || typeof rawFilters !== "object" || Array.isArray(rawFilters)) {
        return;
      }
      const loaded = new Map<string, ClientNotificationFilter>();
      for (const [key, value] of Object.entries(rawFilters as Record<string, unknown>)) {
        const clientId = key.trim();
        if (!clientId) continue;
        const normalized = normalizeClientNotificationFilter(value);
        if (!isDefaultClientNotificationFilter(normalized)) {
          loaded.set(clientId, normalized);
        }
      }
      this.filters = loaded;
      this.logger.info({ total: this.filters.size }, "Loaded client notification filters");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn({ err }, "Failed to load client notification filters");
    }
  }

  private async persist(filters: ReadonlyMap<string, ClientNotificationFilter>): Promise<void> {
    try {
      const serialized =
        JSON.stringify(
          {
            version: 1,
            filters: Object.fromEntries(filters),
          },
          null,
          2,
        ) + "\n";
      await this.write(this.filePath, serialized);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn({ err }, "Failed to persist client notification filters");
      throw err;
    }
  }
}
