import assert from "node:assert/strict";
import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Model,
  ProviderEnv,
  Usage,
} from "@earendil-works/pi-ai";
import type {
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";

type LastRequest =
  | { type: "cold"; reason: "compacted" | "branched" }
  | {
      type: "request";
      provider: string;
      model: string;
      timestamp: number;
      thinkingLevel: string | undefined;
    };

function promptTokens({ input, cacheRead, cacheWrite }: Usage) {
  return input + cacheRead + cacheWrite;
}

// Usage means the provider read the prompt, touching its cache, even if the
// response then failed or was aborted. Without usage, assume it never did.
function isRequest(
  e: SessionEntry,
): e is SessionMessageEntry & { message: AssistantMessage } {
  return (
    e.type === "message" &&
    e.message.role === "assistant" &&
    promptTokens(e.message.usage) > 0
  );
}

// The last request, or why the cache went cold since.
function lastRequest(
  entries: SessionEntry[],
  branch: SessionEntry[],
): LastRequest | undefined {
  const newest = entries.findLast(isRequest);
  if (newest && !branch.some((e) => e.id === newest.id)) {
    return { type: "cold", reason: "branched" };
  }
  let last: LastRequest | undefined;
  for (const e of branch) {
    if (e.type === "compaction") last = { type: "cold", reason: "compacted" };
    else if (
      e.type === "usage" &&
      e.kind === "cache_warm" &&
      last?.type === "request"
    ) {
      // Re-sends the last request, but may report a different model id.
      last.timestamp = Date.parse(e.timestamp);
    } else if (isRequest(e)) {
      last = {
        type: "request",
        provider: e.message.provider,
        model: e.message.model,
        timestamp: e.message.timestamp,
        thinkingLevel: e.message.thinkingLevel,
      };
    }
  }
  return last;
}

export type ColdReason =
  "compacted" | "branched" | "model changed" | "thinking changed" | "expired";

export type CacheStatus =
  | { type: "active" }
  | { type: "warm"; left: number; ttl: number }
  | { type: "cold"; reason: ColdReason };

interface CacheStatusOptions {
  model: Model<Api> | undefined;
  entries: SessionEntry[];
  branch: SessionEntry[];
  thinkingLevel: string;
  now: number;
  idle: boolean;
  env?: ProviderEnv;
}

export function cacheStatus({
  model,
  entries,
  branch,
  thinkingLevel,
  now,
  idle,
  env,
}: CacheStatusOptions): CacheStatus | undefined {
  if (!model) {
    return;
  }
  const ttl = getPromptCacheTtlMs(model, { env });
  if (ttl === undefined) {
    return;
  }
  assert.ok(ttl > 0, "prompt cache TTL must be positive");
  if (!idle) {
    return { type: "active" };
  }
  const last = lastRequest(entries, branch);
  if (!last) {
    return;
  }
  if (last.type === "cold") {
    return last;
  }
  if (last.provider !== model.provider || last.model !== model.id) {
    return { type: "cold", reason: "model changed" };
  }
  if (last.thinkingLevel !== thinkingLevel) {
    return { type: "cold", reason: "thinking changed" };
  }

  const left = Math.min(ttl, ttl + last.timestamp - now);
  if (left <= 0) {
    return { type: "cold", reason: "expired" };
  } else {
    return { type: "warm", left, ttl };
  }
}

// Rounds up in the last minute, so it never shows 0 while warm.
function formatDuration(milliseconds: number) {
  if (milliseconds < 60_000) return `${Math.ceil(milliseconds / 1000)}s`;
  const minutes = Math.floor(milliseconds / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export function statusText(status: CacheStatus) {
  switch (status.type) {
    case "active":
      return "cache active";
    case "warm":
      return `cache warm ${formatDuration(status.left)}`;
    case "cold":
      return `cache cold: ${status.reason}`;
  }
}

export function heat(status: CacheStatus) {
  switch (status.type) {
    case "active":
      return 1;
    case "warm":
      return status.left / status.ttl;
    case "cold":
      return 0;
  }
}
