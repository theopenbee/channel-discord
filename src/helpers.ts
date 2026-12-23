import type { ObservedMessage } from "@theopenbee/channel-sdk";

export const DISCORD_MESSAGE_LIMIT = 2000;

const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_RETRY_DELAY = 500;
const DOWNLOAD_TIMEOUT = 120_000;

export function chunkText(text: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const newline = window.lastIndexOf("\n");
    let cut = newline > 0 ? newline + 1 : limit;
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export function stripMention(text: string, botId: string): string {
  return text.replace(new RegExp(`<@!?${botId}>`, "g"), "").trim();
}

export type AttachmentKind = "image" | "audio" | "video" | "document";

export function attachmentType(contentType: string | null | undefined): AttachmentKind {
  if (contentType?.startsWith("image/")) return "image";
  if (contentType?.startsWith("audio/")) return "audio";
  if (contentType?.startsWith("video/")) return "video";
  return "document";
}

export interface RawRef {
  channel_id: string;
  message_id: string;
}

export function encodeRaw(ref: RawRef): string {
  return JSON.stringify(ref);
}

export function decodeRaw(raw: string | undefined): RawRef | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw);
    if (v && typeof v.channel_id === "string" && typeof v.message_id === "string") return v;
  } catch {
    return undefined;
  }
  return undefined;
}

const SNOWFLAKE = /^\d+$/;

export function replyTarget(...ids: (string | undefined)[]): string | undefined {
  return ids.find((id) => id !== undefined && SNOWFLAKE.test(id));
}

export interface SizedAttachment {
  name: string;
  size: number;
}

export function planAttachments<T extends SizedAttachment>(list: T[], maxSize: number): { keep: T[]; notes: string[] } {
  const keep: T[] = [];
  const notes: string[] = [];
  for (const a of list) {
    if (a.size > maxSize) notes.push(`[attachment too large: ${a.name}]`);
    else keep.push(a);
  }
  return { keep, notes };
}

export interface DownloadOptions {
  delay?: number;
  timeout?: number;
  onRetry?: (err: unknown) => void;
}

export async function downloadFile(url: string, { delay = DOWNLOAD_RETRY_DELAY, timeout = DOWNLOAD_TIMEOUT, onRetry }: DownloadOptions = {}): Promise<Uint8Array> {
  let wait = delay;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      if (attempt >= DOWNLOAD_ATTEMPTS) throw err;
      onRetry?.(err);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait *= 2;
  }
}

export type LoginProblem = "token" | "intents";

export function classifyLoginError(err: unknown): LoginProblem | undefined {
  if (!(err instanceof Error)) return undefined;
  const code = "code" in err ? String((err as { code: unknown }).code) : "";
  if (code === "TokenInvalid" || /invalid token|authentication failed/i.test(err.message)) return "token";
  if (code === "DisallowedIntents" || /disallowed intents/i.test(err.message)) return "intents";
  return undefined;
}

export type MessageRoute = "dispatch" | "observe" | "drop";

export interface RouteInput {
  fromBot: boolean;
  system: boolean;
  guildId: string | null;
  mentionsBot: boolean;
  allowedGuilds: string[];
  observeGroups: boolean;
}

export function routeMessage(m: RouteInput): MessageRoute {
  if (m.fromBot) return "drop";
  if (!m.guildId) return "dispatch";
  if (m.allowedGuilds.length > 0 && !m.allowedGuilds.includes(m.guildId)) return "drop";
  if (m.mentionsBot) return "dispatch";
  return m.observeGroups && !m.system ? "observe" : "drop";
}

export interface ObservedSource {
  id: string;
  channelId: string;
  channelName?: string;
  guildId: string;
  guildName?: string;
  authorId: string;
  authorUsername: string;
  memberName?: string;
  content: string;
  attachments: { name: string; contentType?: string | null }[];
  createdTimestamp: number;
}

export function observedMessage(m: ObservedSource): ObservedMessage | undefined {
  const attachments = m.attachments.map((a) => ({ type: attachmentType(a.contentType), path: "", name: a.name }));
  if (!m.content && attachments.length === 0) return undefined;
  const chatName = [m.guildName, m.channelName ? "#" + m.channelName : ""].filter(Boolean).join(" / ");
  return {
    chat_id: m.channelId,
    chat_name: chatName || undefined,
    sender_id: m.authorId,
    sender_name: m.memberName || m.authorUsername,
    message_id: m.id,
    text: m.content,
    attachments,
    context: { guild_id: m.guildId, channel_id: m.channelId, author_name: m.authorUsername },
    time: m.createdTimestamp,
  };
}
