import crypto from "node:crypto";
import { getAllCommands } from "./commandLoader.js";
import { supabase } from "./supabase.js";
import type { WebUser } from "./webApp.js";

export type ChatEmbed = {
  title?: string;
  description?: string;
  color?: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  footer?: string;
};

export type WebButtonComponent = {
  kind: "button";
  custom_id: string;
  label: string;
  style: number;
  disabled: boolean;
  emoji?: string;
};

export type WebSelectComponent = {
  kind: "select";
  custom_id: string;
  placeholder: string;
  disabled: boolean;
  options: Array<{
    label: string;
    value: string;
    description?: string;
    default?: boolean;
  }>;
};

export type WebComponentRow = {
  session_id: string;
  items: Array<WebButtonComponent | WebSelectComponent>;
};

export type CommandReplyItem = {
  content: string;
  embeds: ChatEmbed[];
  components: WebComponentRow[];
  sessionId?: string;
};

type FakeDiscordUser = {
  id: string;
  username: string;
  displayName: string;
  bot: boolean;
  displayAvatarURL: () => string | undefined;
  toString: () => string;
};

type ActiveSession = {
  userId: string;
  playerId: string;
  onCollect?: (interaction: unknown) => Promise<void> | void;
  onAwaitResolve?: (interaction: unknown) => void;
  onEnd?: () => Promise<void> | void;
  setExtraSink?: (sink: ((item: CommandReplyItem) => void) | null) => void;
  timer?: ReturnType<typeof setTimeout>;
};

const activeSessions = new Map<string, ActiveSession>();

function makeFakeUser(u: {
  player_id: string;
  username: string;
  display_name: string;
}): FakeDiscordUser {
  return {
    id: u.player_id,
    username: u.username,
    displayName: u.display_name,
    bot: false,
    displayAvatarURL: () => undefined,
    toString: () => `**${u.display_name}**`,
  };
}

function serializeEmbed(raw: unknown): ChatEmbed {
  const obj =
    raw &&
    typeof raw === "object" &&
    "toJSON" in raw &&
    typeof (raw as { toJSON: unknown }).toJSON === "function"
      ? (raw as { toJSON: () => Record<string, unknown> }).toJSON()
      : ((raw ?? {}) as Record<string, unknown>);

  const fields = Array.isArray(obj.fields)
    ? obj.fields.map((f) => {
        const fd = f as Record<string, unknown>;
        return {
          name: String(fd.name ?? ""),
          value: String(fd.value ?? ""),
          inline: Boolean(fd.inline),
        };
      })
    : undefined;

  const footerObj = obj.footer as Record<string, unknown> | undefined;

  return {
    title: obj.title ? String(obj.title) : undefined,
    description: obj.description ? String(obj.description) : undefined,
    color: typeof obj.color === "number" ? obj.color : undefined,
    fields,
    footer: footerObj?.text ? String(footerObj.text) : undefined,
  };
}

function serializeComponents(
  rawComponents: unknown[] | undefined,
  sessionId: string
): WebComponentRow[] {
  if (!Array.isArray(rawComponents) || rawComponents.length === 0) return [];

  const rows: WebComponentRow[] = [];
  for (const rawRow of rawComponents) {
    const rowObj =
      rawRow &&
      typeof rawRow === "object" &&
      "toJSON" in rawRow &&
      typeof (rawRow as { toJSON: unknown }).toJSON === "function"
        ? (rawRow as { toJSON: () => Record<string, unknown> }).toJSON()
        : ((rawRow ?? {}) as Record<string, unknown>);

    const comps = Array.isArray(rowObj.components) ? rowObj.components : [];
    const items: Array<WebButtonComponent | WebSelectComponent> = [];

    for (const c of comps) {
      const comp = c as Record<string, unknown>;
      const typeNum = Number(comp.type ?? 0);
      if (typeNum === 2 && comp.custom_id) {
        const emojiObj = comp.emoji as Record<string, unknown> | undefined;
        items.push({
          kind: "button",
          custom_id: String(comp.custom_id),
          label: String(comp.label ?? ""),
          style: Number(comp.style ?? 2),
          disabled: Boolean(comp.disabled),
          emoji: emojiObj?.name ? String(emojiObj.name) : undefined,
        });
      } else if (typeNum === 3 && comp.custom_id) {
        const opts = Array.isArray(comp.options) ? comp.options : [];
        items.push({
          kind: "select",
          custom_id: String(comp.custom_id),
          placeholder: String(comp.placeholder ?? "Chọn một mục..."),
          disabled: Boolean(comp.disabled),
          options: opts.map((o) => {
            const opt = o as Record<string, unknown>;
            return {
              label: String(opt.label ?? ""),
              value: String(opt.value ?? ""),
              description: opt.description ? String(opt.description) : undefined,
              default: Boolean(opt.default),
            };
          }),
        });
      }
    }

    if (items.length > 0) {
      rows.push({ session_id: sessionId, items });
    }
  }
  return rows;
}

function replacePlayerMentions(
  text: string,
  nameByPlayerId: Map<string, string>
): string {
  return text.replace(/<@!?([^>]+)>/g, (_m, pid: string) => {
    const name = nameByPlayerId.get(pid);
    return name ? `**@${name}**` : `@${pid}`;
  });
}

function formatPayload(
  payload: unknown,
  sessionId: string,
  nameByPlayerId: Map<string, string>
): CommandReplyItem {
  if (typeof payload === "string") {
    return {
      content: replacePlayerMentions(payload, nameByPlayerId),
      embeds: [],
      components: [],
      sessionId,
    };
  }
  const p = (payload ?? {}) as {
    content?: unknown;
    embeds?: unknown[];
    components?: unknown[];
  };
  const embeds = Array.isArray(p.embeds)
    ? p.embeds.map((em) => {
        const se = serializeEmbed(em);
        return {
          ...se,
          description: se.description
            ? replacePlayerMentions(se.description, nameByPlayerId)
            : undefined,
          fields: se.fields?.map((f) => ({
            ...f,
            value: replacePlayerMentions(f.value, nameByPlayerId),
          })),
        };
      })
    : [];

  return {
    content: p.content
      ? replacePlayerMentions(String(p.content), nameByPlayerId)
      : "",
    embeds,
    components: serializeComponents(p.components, sessionId),
    sessionId,
  };
}

function registerSessionTimer(sessionId: string, timeMs: number): void {
  const sess = activeSessions.get(sessionId);
  if (!sess) return;
  if (sess.timer) clearTimeout(sess.timer);
  sess.timer = setTimeout(() => {
    const cur = activeSessions.get(sessionId);
    if (cur?.onEnd) void cur.onEnd();
    activeSessions.delete(sessionId);
  }, Math.min(Math.max(timeMs, 10_000), 300_000));
}

export async function runWebCommand(
  user: WebUser,
  rawContent: string
): Promise<CommandReplyItem[]> {
  const trimmed = rawContent.trim();
  const firstToken = trimmed.slice(1).split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!firstToken) return [];

  const commands = await getAllCommands();
  const matched = commands.find(
    (cmd) =>
      cmd.meta.name === firstToken || cmd.meta.aliases?.includes(firstToken)
  );

  if (!matched) {
    return [
      {
        content: `Không tìm thấy lệnh \`!${firstToken}\`. Gõ \`!help\` để xem danh sách lệnh.`,
        embeds: [],
        components: [],
      },
    ];
  }

  const mentionTokens = Array.from(
    new Set(
      Array.from(trimmed.matchAll(/@([^\s@]+)/g)).map((m) =>
        m[1].trim().toLowerCase()
      )
    )
  );

  const mentionedUsers = new Map<string, FakeDiscordUser>();
  const nameByPlayerId = new Map<string, string>([
    [user.player_id, user.display_name],
  ]);

  let normalizedContent = trimmed;

  if (mentionTokens.length > 0) {
    const { data: webUsers } = await supabase
      .from("web_users")
      .select("player_id, username, display_name");

    for (const tok of mentionTokens) {
      const found = (webUsers ?? []).find(
        (wu) =>
          String(wu.username).toLowerCase() === tok ||
          String(wu.display_name).toLowerCase() === tok
      );
      if (found) {
        const fakeTarget = makeFakeUser({
          player_id: String(found.player_id),
          username: String(found.username),
          display_name: String(found.display_name),
        });
        mentionedUsers.set(fakeTarget.id, fakeTarget);
        nameByPlayerId.set(fakeTarget.id, fakeTarget.displayName);
        normalizedContent = normalizedContent.replace(
          new RegExp(`@${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi"),
          `<@${fakeTarget.id}>`
        );
      }
    }
  }

  const usersCollection = Object.assign(new Map(mentionedUsers), {
    first: () => mentionedUsers.values().next().value,
  });

  const authorFake = makeFakeUser(user);
  const replies: CommandReplyItem[] = [];
  let extraSink: ((item: CommandReplyItem) => void) | null = null;

  const captureReply = (payload: unknown) => {
    const sessionId = `wint_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const formatted = formatPayload(payload, sessionId, nameByPlayerId);
    const targetList = extraSink ? null : replies;
    const idx = targetList ? targetList.length : -1;
    if (extraSink) {
      extraSink(formatted);
    } else {
      replies.push(formatted);
    }

    activeSessions.set(sessionId, {
      userId: user.id,
      playerId: user.player_id,
      setExtraSink: (sink) => {
        extraSink = sink;
      },
    });
    registerSessionTimer(sessionId, 180_000);

    return {
      edit: async (nextPayload: unknown) => {
        const nextFormatted = formatPayload(nextPayload, sessionId, nameByPlayerId);
        if (targetList && idx >= 0) {
          targetList[idx] = nextFormatted;
        }
        return nextFormatted;
      },
      createMessageComponentCollector: (opts?: { time?: number }) => {
        registerSessionTimer(sessionId, opts?.time ?? 180_000);
        return {
          on: (event: string, fn: (...args: unknown[]) => void) => {
            const sess = activeSessions.get(sessionId);
            if (!sess) return;
            if (event === "collect") {
              sess.onCollect = fn as (interaction: unknown) => void;
            } else if (event === "end") {
              sess.onEnd = fn as () => void;
            }
          },
          stop: () => {
            const sess = activeSessions.get(sessionId);
            if (sess?.timer) clearTimeout(sess.timer);
            activeSessions.delete(sessionId);
          },
        };
      },
      awaitMessageComponent: (opts?: { time?: number }) => {
        return new Promise((resolve, reject) => {
          const sess = activeSessions.get(sessionId);
          if (!sess) {
            reject(new Error("Session expired"));
            return;
          }
          const t = setTimeout(() => {
            reject(new Error("time"));
          }, Math.min(opts?.time ?? 45_000, 120_000));

          sess.onAwaitResolve = (interaction: unknown) => {
            clearTimeout(t);
            resolve(interaction);
          };
        });
      },
    };
  };

  const fakeMessage = {
    id: `web_${Date.now()}`,
    content: normalizedContent,
    author: authorFake,
    member: { displayName: user.display_name },
    guild: {
      members: {
        cache: {
          get: (id: string) => {
            const u =
              id === user.player_id ? authorFake : mentionedUsers.get(id);
            return u ? { displayName: u.displayName } : undefined;
          },
        },
      },
    },
    client: {
      user: {
        displayAvatarURL: () => undefined,
      },
    },
    mentions: {
      users: usersCollection,
    },
    channel: {
      send: async (payload: unknown) => captureReply(payload),
    },
    reply: async (payload: unknown) => captureReply(payload),
  };

  try {
    await matched.execute(fakeMessage as never);
  } catch (err) {
    console.error(`Lỗi chạy lệnh web !${firstToken}:`, err);
    if (replies.length === 0) {
      replies.push({
        content: `Có lỗi xảy ra khi chạy lệnh \`!${firstToken}\`.`,
        embeds: [],
        components: [],
      });
    }
  }

  return replies;
}

export async function handleWebInteraction(params: {
  user: WebUser;
  sessionId: string;
  customId: string;
  componentType: "button" | "select";
  values?: string[];
}): Promise<{
  ok: boolean;
  updated?: CommandReplyItem;
  followUps: CommandReplyItem[];
  error?: string;
}> {
  const { user, sessionId, customId, componentType, values } = params;
  const nameByPlayerId = new Map<string, string>([
    [user.player_id, user.display_name],
  ]);

  let updatedItem: CommandReplyItem | undefined;
  const followUps: CommandReplyItem[] = [];

  const fakeUser = makeFakeUser(user);
  const fakeInteraction = {
    customId,
    componentType: componentType === "select" ? 3 : 2,
    values: values ?? [],
    user: fakeUser,
    member: { displayName: user.display_name },
    replied: false,
    deferred: false,
    isButton: () => componentType === "button",
    isStringSelectMenu: () => componentType === "select",
    deferUpdate: async () => {
      fakeInteraction.deferred = true;
    },
    update: async (payload: unknown) => {
      fakeInteraction.replied = true;
      updatedItem = formatPayload(payload, sessionId, nameByPlayerId);
    },
    reply: async (payload: unknown) => {
      fakeInteraction.replied = true;
      followUps.push(formatPayload(payload, sessionId, nameByPlayerId));
    },
    followUp: async (payload: unknown) => {
      followUps.push(formatPayload(payload, sessionId, nameByPlayerId));
    },
  };

  const sess = sessionId ? activeSessions.get(sessionId) : undefined;
  if (sess) {
    if (sess.onAwaitResolve) {
      const resolver = sess.onAwaitResolve;
      sess.onAwaitResolve = undefined;
      resolver(fakeInteraction);
      // Chờ microtask để handler xử lý xong interaction.update/reply
      await new Promise((r) => setTimeout(r, 250));
      return { ok: true, updated: updatedItem, followUps };
    }
    if (sess.onCollect) {
      sess.setExtraSink?.((item) => followUps.push(item));
      try {
        await sess.onCollect(fakeInteraction);
      } finally {
        sess.setExtraSink?.(null);
      }
      return { ok: true, updated: updatedItem, followUps };
    }
  }

  // Fallback sang global handleButton (vd: trade_accept_ / trade_decline_)
  if (componentType === "button") {
    const commands = await getAllCommands();
    for (const cmd of commands) {
      if (
        cmd.handleButton &&
        cmd.buttonPrefixes?.some((prefix) => customId.startsWith(prefix))
      ) {
        await cmd.handleButton(fakeInteraction as never);
        return { ok: true, updated: updatedItem, followUps };
      }
    }
  }

  return {
    ok: false,
    followUps: [],
    error: "Phiên tương tác đã hết hạn, hãy gõ lại lệnh nhé.",
  };
}
