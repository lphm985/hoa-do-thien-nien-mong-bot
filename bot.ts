import "dotenv/config";
import {
  Client,
  Events,
  GatewayIntentBits,
  RESTEvents,
} from "discord.js";
import { getAllCommands } from "./commandLoader.js";
import { startAdminAndHealthServer } from "./adminServer.js";
import { startWeatherLoop } from "./mutations.js";

const PREFIX = "!";
const LOGIN_WARN_TIMEOUT_MS = 30_000;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

let isBotReady = false;
let loginAttemptStartedAt = 0;

// Bắt mọi lần dính rate limit từ Discord REST API (bao gồm /gateway/bot, messages, interactions...)
client.rest.on(RESTEvents.RateLimited, (info) => {
  console.warn("[RATE LIMIT]", {
    route: info.route,
    method: info.method,
    timeoutMs: info.timeToReset,
    limit: info.limit,
    global: info.global,
    scope: info.scope,
  });
});

// Lọc log debug liên quan đến rate limit, kết nối Gateway, Identify và Session
client.on(Events.Debug, (msg) => {
  if (
    msg.includes("429") ||
    msg.toLowerCase().includes("rate limit") ||
    msg.includes("Identifying") ||
    msg.includes("Session") ||
    msg.includes("Heartbeat") ||
    msg.includes("Connecting") ||
    msg.includes("Resuming")
  ) {
    console.log("[GW DEBUG]", msg);
  }
});

client.on(Events.Error, (err) => {
  console.error("[Discord Client Error]:", err);
});

client.on(Events.ShardDisconnect, (event, shardId) => {
  console.warn(`[Shard ${shardId}] Ngắt kết nối Discord (code=${event.code})`);
});

client.on(Events.ShardReconnecting, (shardId) => {
  console.log(`[Shard ${shardId}] Đang kết nối lại Discord...`);
});

client.on(Events.ShardResume, (shardId, replayedEvents) => {
  console.log(
    `[Shard ${shardId}] Đã khôi phục kết nối Discord (replayed=${replayedEvents})`
  );
});

client.once(Events.ClientReady, async (readyClient) => {
  isBotReady = true;
  const elapsedMs =
    loginAttemptStartedAt > 0 ? Date.now() - loginAttemptStartedAt : -1;
  const cmds = await getAllCommands(true);
  startWeatherLoop();
  console.log(
    `Bot đã online: ${readyClient.user.tag} (sau ${elapsedMs}ms) | Đã nạp tự động ${cmds.length} lệnh: ${cmds
      .map((c) => `!${c.meta.name}`)
      .join(", ")}`
  );
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  const trimmed = message.content.trim();
  if (!trimmed.startsWith(PREFIX)) return;

  // Lấy từ khóa đầu tiên sau dấu "!" (vd: "!pray @ten" -> "pray")
  const firstToken = trimmed.slice(PREFIX.length).split(/\s+/)[0]?.toLowerCase();
  if (!firstToken) return;

  const commands = await getAllCommands();
  const matched = commands.find(
    (cmd) =>
      cmd.meta.name === firstToken || cmd.meta.aliases?.includes(firstToken)
  );

  if (!matched) return;

  console.log(
    `[CMD] user=${message.author.id} channel=${message.channel.id} cmd=${matched.meta.name}`
  );

  try {
    await matched.execute(message);
  } catch (err) {
    console.error(`[Lỗi thực thi !${matched.meta.name}]:`, err);
    await message
      .reply("Có lỗi xảy ra khi xử lý lệnh, vui lòng thử lại sau nhé.")
      .catch(() => {});
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isButton()) return;

  const commands = await getAllCommands();
  for (const cmd of commands) {
    if (
      cmd.handleButton &&
      cmd.buttonPrefixes?.some((prefix) => interaction.customId.startsWith(prefix))
    ) {
      try {
        await cmd.handleButton(interaction);
      } catch (err) {
        console.error(`[Lỗi xử lý nút ${interaction.customId}]:`, err);
      }
      return;
    }
  }
});

async function checkGatewayQuota(token: string) {
  try {
    const res = await fetch("https://discord.com/api/v10/gateway/bot", {
      headers: { Authorization: `Bot ${token}` },
    });
    const retryAfter = res.headers.get("retry-after");
    const rateLimitScope = res.headers.get("x-ratelimit-scope");
    const rawText = await res.text();

    console.log(
      `[GATEWAY CHECK] status=${res.status} retryAfter=${retryAfter ?? "none"} scope=${rateLimitScope ?? "none"}`
    );

    try {
      const data = JSON.parse(rawText);
      console.log("[GATEWAY CHECK] data:", JSON.stringify(data));
      if (data?.session_start_limit) {
        console.log("[GATEWAY QUOTA]", {
          total: data.session_start_limit.total,
          remaining: data.session_start_limit.remaining,
          resetAfterMs: data.session_start_limit.reset_after,
          maxConcurrency: data.session_start_limit.max_concurrency,
        });
      }
    } catch {
      console.log("[GATEWAY CHECK] body:", rawText);
    }
  } catch (err) {
    console.error("[GATEWAY CHECK] Lỗi gọi /gateway/bot:", err);
  }
}

async function bootstrapDiscordClient() {
  if (process.env.DISABLE_DISCORD === "true") {
    console.log("[WEB-ONLY] DISABLE_DISCORD=true — Bỏ qua đăng nhập Discord, chỉ chạy Web (/play & /admin) + Weather Loop.");
    startWeatherLoop();
    return;
  }

  const token = process.env.DISCORD_TOKEN?.trim();
  if (!token) {
    console.warn("[WEB-ONLY] Không có DISCORD_TOKEN — Chỉ chạy Web (/play & /admin) + Weather Loop.");
    startWeatherLoop();
    return;
  }

  await checkGatewayQuota(token);

  loginAttemptStartedAt = Date.now();
  console.log("[LOGIN] Đang gọi client.login()...");

  setTimeout(() => {
    if (!isBotReady) {
      console.warn(
        `[LOGIN TIMEOUT] Đã qua ${LOGIN_WARN_TIMEOUT_MS}ms kể từ lúc gọi client.login() nhưng ClientReady chưa kích hoạt. Hãy kiểm tra [RATE LIMIT], [GW DEBUG] hoặc Privileged Intents.`
      );
    }
  }, LOGIN_WARN_TIMEOUT_MS);

  try {
    await client.login(token);
    console.log("[LOGIN] client.login() đã resolve token/gateway handshake.");
  } catch (err) {
    console.error("Lỗi đăng nhập Discord:", err);
  }
}

startAdminAndHealthServer();
void bootstrapDiscordClient();
