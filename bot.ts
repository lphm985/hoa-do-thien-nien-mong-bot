Import "dotenv/config";
import { Client, Events, GatewayIntentBits } from "discord.js";
import { getAllCommands } from "./commandLoader.js";
import { startAdminAndHealthServer } from "./adminServer.js";
import { startWeatherLoop } from "./mutations.js";

const PREFIX = "!";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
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

if (!process.env.DISCORD_TOKEN) {
  console.error("Thiếu biến môi trường DISCORD_TOKEN!");
}

void client.login(process.env.DISCORD_TOKEN).catch((err) => {
  console.error("Lỗi đăng nhập Discord:", err);
});

startAdminAndHealthServer();
