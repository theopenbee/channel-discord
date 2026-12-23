import { Client, Events, GatewayIntentBits, MessageFlags, Partials, type ButtonInteraction, type Message } from "discord.js";
import { ConfigError, type Attachment, type ChannelContext, type ChannelDefinition, type SendRequest } from "@theopenbee/channel-sdk";

import { ButtonStore, buttonRows, handleButtonClick, type ButtonClick } from "./buttons.js";
import {
  attachmentType,
  chunkText,
  classifyLoginError,
  decodeRaw,
  downloadFile,
  encodeRaw,
  observedMessage,
  planAttachments,
  replyTarget,
  routeMessage,
  stripMention,
} from "./helpers.js";

const DEFAULT_MAX_MEDIA_SIZE = 10 * 1024 * 1024;

interface DiscordConfig {
  token: string;
  allowedGuilds: string[];
  maxMediaSize: number;
  observeGroups: boolean;
}

function readConfig(raw: Record<string, unknown>): DiscordConfig {
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  if (!token) throw new ConfigError("token is required");
  const allowedGuilds = Array.isArray(raw.allowed_guilds) ? raw.allowed_guilds.filter((g): g is string => typeof g === "string") : [];
  const maxMediaSize = typeof raw.max_media_size === "number" && raw.max_media_size > 0 ? raw.max_media_size : DEFAULT_MAX_MEDIA_SIZE;
  const observeGroups = raw.observe_groups === true;
  return { token, allowedGuilds, maxMediaSize, observeGroups };
}

function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

function asClick(i: ButtonInteraction): ButtonClick {
  return {
    customId: i.customId,
    channelId: i.channelId,
    guildId: i.guildId,
    user: { id: i.user.id, username: i.user.username },
    message: { id: i.message.id, content: i.message.content },
    update: (options) => i.update(options),
    reply: (options) => i.reply({ content: options.content, flags: MessageFlags.Ephemeral }),
    followUp: (options) => i.followUp({ content: options.content, flags: MessageFlags.Ephemeral }),
  };
}

export function createDiscordChannel(): ChannelDefinition {
  let client: Client | undefined;
  let cfg: DiscordConfig;
  let buttons: ButtonStore | undefined;

  const downloadAttachments = async (ctx: ChannelContext, message: Message): Promise<{ attachments: Attachment[]; notes: string[] }> => {
    const list = [...message.attachments.values()].map((a) => ({ name: a.name, size: a.size, url: a.url, contentType: a.contentType }));
    const plan = planAttachments(list, cfg.maxMediaSize);
    const attachments: Attachment[] = [];
    for (const a of plan.keep) {
      try {
        const data = await downloadFile(a.url, {
          onRetry: (err) => ctx.log.warn("attachment download failed, retrying", { name: a.name, error: String(err) }),
        });
        const path = await ctx.saveMedia(data, extension(a.name));
        attachments.push({ type: attachmentType(a.contentType), path, name: a.name });
      } catch (err) {
        ctx.log.warn("attachment download failed", { name: a.name, error: String(err) });
        plan.notes.push(`[attachment unavailable: ${a.name}]`);
      }
    }
    return { attachments, notes: plan.notes };
  };

  const observe = (ctx: ChannelContext, message: Message<true>) => {
    const observed = observedMessage({
      id: message.id,
      channelId: message.channelId,
      channelName: message.channel.name,
      guildId: message.guildId,
      guildName: message.guild?.name,
      authorId: message.author.id,
      authorUsername: message.author.username,
      memberName: message.member?.displayName,
      content: message.cleanContent,
      attachments: [...message.attachments.values()].map((a) => ({ name: a.name, contentType: a.contentType })),
      createdTimestamp: message.createdTimestamp,
    });
    if (observed) ctx.observe(observed);
  };

  const onMessage = async (ctx: ChannelContext, message: Message) => {
    if (!client?.user) return;
    const botId = client.user.id;
    const route = routeMessage({
      fromBot: message.author.bot,
      system: message.system,
      guildId: message.inGuild() ? message.guildId : null,
      mentionsBot: message.mentions.users.has(botId),
      allowedGuilds: cfg.allowedGuilds,
      observeGroups: cfg.observeGroups,
    });
    if (route === "drop") return;
    if (route === "observe") {
      if (message.inGuild()) observe(ctx, message);
      return;
    }
    const { attachments, notes } = await downloadAttachments(ctx, message);
    const text = [stripMention(message.content, botId), ...notes].filter(Boolean).join("\n");
    if (!text && attachments.length === 0) return;
    if (message.channel.isSendable()) {
      message.channel.sendTyping().catch(() => undefined);
    }
    ctx.dispatch({
      chat_id: message.channelId,
      sender_id: message.author.id,
      message_id: message.id,
      text,
      attachments,
      raw: encodeRaw({ channel_id: message.channelId, message_id: message.id }),
      context: {
        guild_id: message.guildId ?? "",
        channel_id: message.channelId,
        author_name: message.author.username,
      },
      time: message.createdTimestamp,
    });
  };

  const onButton = async (ctx: ChannelContext, i: ButtonInteraction) => {
    if (i.inGuild() && cfg.allowedGuilds.length > 0 && !cfg.allowedGuilds.includes(i.guildId)) return;
    await handleButtonClick(ctx, buttons!, asClick(i), () => {
      if (i.channel?.isSendable()) i.channel.sendTyping().catch(() => undefined);
    });
  };

  return {
    capabilities: { buttons: true },
    async start(ctx) {
      cfg = readConfig(ctx.config);
      const openedButtons = await ButtonStore.open(ctx.dataDir);
      buttons = openedButtons.store;
      if (openedButtons.problem) ctx.log.error("cannot read stored buttons, starting with none", { error: openedButtons.problem });
      client = new Client({
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
        partials: [Partials.Channel],
      });
      client.on(Events.MessageCreate, (message) => {
        onMessage(ctx, message).catch((err) => ctx.log.error("handle message failed", { error: String(err) }));
      });
      client.on(Events.InteractionCreate, (interaction) => {
        if (!interaction.isButton()) return;
        onButton(ctx, interaction).catch((err) => ctx.log.error("handle button failed", { error: String(err) }));
      });
      client.on(Events.Error, (err) => ctx.log.error("discord client error", { error: String(err) }));
      const ready = new Promise<void>((resolve) => client!.once(Events.ClientReady, () => resolve()));
      try {
        await client.login(cfg.token);
      } catch (err) {
        const problem = classifyLoginError(err);
        if (problem === "token") throw new ConfigError("Discord rejected the bot token");
        if (problem === "intents") throw new ConfigError("enable MESSAGE CONTENT INTENT for the bot in the Discord Developer Portal");
        throw err;
      }
      await ready;
      ctx.log.info("discord bot connected", { user: client.user?.tag ?? "" });
      return {
        stop: async () => {
          await client?.destroy();
        },
      };
    },

    async send(msg: SendRequest, ctx, signal) {
      if (!client) throw new Error("discord client is not started");
      const channel = await client.channels.fetch(msg.chat_id);
      if (!channel || !channel.isSendable()) throw new Error(`discord channel ${msg.chat_id} is not sendable`);
      const replyId = msg.proactive ? undefined : replyTarget(msg.reply_to?.message_id, decodeRaw(msg.reply_to?.raw)?.message_id);
      let reply = replyId ? { messageReference: replyId, failIfNotExists: false } : undefined;
      let lastId: string | undefined;
      const chunks = chunkText(msg.content ?? "");
      const withButtons = msg.buttons?.length && buttons ? msg.buttons : undefined;
      for (const [i, chunk] of chunks.entries()) {
        if (signal.aborted) throw new Error("send cancelled");
        const components = withButtons && i === chunks.length - 1 ? buttonRows(withButtons) : undefined;
        const sent = await channel.send({ content: chunk, reply, components, allowedMentions: { parse: [], repliedUser: true } });
        lastId = sent.id;
        reply = undefined;
        if (components) {
          await buttons!.add(sent.id, msg.session_scope, withButtons!).catch((err) => {
            ctx.log.error("store buttons failed", { message_id: sent.id, error: String(err) });
          });
        }
      }
      if (msg.media) {
        if (signal.aborted) throw new Error("send cancelled");
        const sent = await channel.send({ files: [{ attachment: msg.media.path, name: msg.media.name }], reply, allowedMentions: { parse: [], repliedUser: true } });
        lastId = sent.id;
      }
      return lastId ? { platform_message_id: lastId } : {};
    },
  };
}
