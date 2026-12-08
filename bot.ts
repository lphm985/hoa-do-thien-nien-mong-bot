import "dotenv/config";
import { Client, Events, GatewayIntentBits } from "discord.js";
import { getAllCommands } from "./commandLoader.js";
import { startAdminAndHealthServer } from "./adminServer.js";
import { startWeatherLoop } from "./mutations.js";

const PREFIX = "!";
const LOGIN_TIMEOUT_MS = 45_000;
const OFFLINE_RECOVERY_MS = 90_000;

process.on("uncaughtException", (err) => {
  console.error("[Uncaught Exception]:", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("[Unhandled Rejection]:", reason);
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

let hasEverBeenReady = false;
let offlineSinceMs: number | null = null;
let isRecovering = false;

client.on(Events.Error, (err) => {
  console.error("[Discord Client Error]:", err);
});

client.on(Events.ShardReady, (shardId) => {
  offlineSinceMs = null;
  console.log(`[Shard ${shardId}] Đã sẵn sàng trên Discord Gateway`);
});

client.on(Events.ShardDisconnect, (event, shardId) => {
  if (offlineSinceMs === null) offlineSinceMs = Date.now();
  console.warn(`[Shard ${shardId}] Ngắt kết nối Discord (code=${event.code})`);
});

client.on(Events.ShardReconnecting, (shardId) => {
  if (offlineSinceMs === null) offlineSinceMs = Date.now();
  console.log(`[Shard ${shardId}] Đang kết nối lại Discord...`);
});

client.on(Events.ShardResume, (shardId, replayedEvents) => {
  offlineSinceMs = null;
  console.log(
    `[Shard ${shardId}] Đã khôi phục kết nối Discord (replayed=${replayedEvents})`
  );
});

client.once(Events.ClientReady, async (readyClient) => {
  hasEverBeenReady = true;
  offlineSinceMs = null;
  isRecovering = false;

  const cmds = await getAllCommands(true);
  startWeatherLoop();
  console.log(
    `Bot đã online: ${readyClient.user.tag} | Đã nạp tự động ${cmds.length} lệnh: ${cmds
      .map((c) => `!${c.meta.name}`)
      .join(", ")}`
  );
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;

  const trimmed = message.content.trim();
  if (!trimmed.startsWith(PREFIX)) return;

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

async function loginDiscord(): Promise<void> {
  if (!process.env.DISCORD_TOKEN) {
    console.error("Thiếu biến môi trường DISCORD_TOKEN!");
    return;
  }

  try {
    await client.login(process.env.DISCORD_TOKEN);
  } catch (err) {
    console.error("Lỗi đăng nhập Discord:", err);
  }
}

const startedAtMs = Date.now();
void loginDiscord();
startAdminAndHealthServer();

setInterval(() => {
  if (client.isReady()) {
    offlineSinceMs = null;
    return;
  }

  const now = Date.now();

  // Nếu khởi động ban đầu bị treo login quá lâu -> thoát để Render restart sạch
  if (!hasEverBeenReady && now - startedAtMs > LOGIN_TIMEOUT_MS) {
    console.error(
      `[Watchdog] Quá ${LOGIN_TIMEOUT_MS / 1000}s vẫn chưa đăng nhập Discord thành công, khởi động lại process...`
    );
    process.exit(1);
  }

  if (offlineSinceMs === null) {
    offlineSinceMs = now;
    return;
  }

  if (now - offlineSinceMs >= OFFLINE_RECOVERY_MS && !isRecovering) {
    isRecovering = true;
    console.warn(
      `[Watchdog] Bot mất kết nối Discord hơn ${OFFLINE_RECOVERY_MS / 1000}s, thử đăng nhập lại...`
    );

    void (async () => {
      try {
        client.destroy();
      } catch {
        // bỏ qua lỗi khi destroy client cũ
      }

      await loginDiscord();

      // Đợi thêm 20s để kiểm tra có lên Ready lại không
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      if (!client.isReady()) {
        console.error(
          "[Watchdog] Đăng nhập lại vẫn không lên Ready, thoát process để Render khởi động lại..."
        );
        process.exit(1);
      }
      isRecovering = false;
    })();
  }
}, 120_000);
