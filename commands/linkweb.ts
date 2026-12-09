import crypto from "node:crypto";
import type { Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";

export const commandInfo: CommandMeta = {
  name: "linkweb",
  command: "!linkweb",
  description:
    "Tạo mã liên kết 1 lần (hiệu lực 10 phút) để đồng bộ tài khoản Discord sang Web /play.",
};

type PendingLink = {
  discordId: string;
  expiresAt: number;
};

const pendingLinks = new Map<string, PendingLink>();

export function consumeDiscordLinkCode(codeRaw: string): string | null {
  const code = codeRaw.trim().toUpperCase();
  if (!code) return null;
  const entry = pendingLinks.get(code);
  if (!entry) return null;
  pendingLinks.delete(code);
  if (entry.expiresAt < Date.now()) return null;
  return entry.discordId;
}

export async function execute(message: Message): Promise<void> {
  const code = crypto.randomBytes(3).toString("hex").toUpperCase();
  pendingLinks.set(code, {
    discordId: message.author.id,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });

  await message.reply(
    `🔗 Mã liên kết Web của bạn là: \`${code}\` *(có hiệu lực trong 10 phút)*.\n` +
      `Hãy vào trang Web **/play**, chọn **Liên kết Discord** (hoặc nhập vào ô mã liên kết khi đăng ký) để đồng bộ toàn bộ kho đồ, ruộng và điểm!`
  );
}
