import crypto from "node:crypto";
import type { Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import { supabase } from "../supabase.js";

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

export async function consumeDiscordLinkCode(
  codeRaw: string
): Promise<string | null> {
  const code = codeRaw.trim().toUpperCase();
  if (!code) return null;

  const memEntry = pendingLinks.get(code);
  if (memEntry) {
    pendingLinks.delete(code);
    if (memEntry.expiresAt >= Date.now()) {
      return memEntry.discordId;
    }
  }

  try {
    const { data, error } = await supabase
      .from("web_link_codes")
      .select("code, discord_id, expires_at")
      .eq("code", code)
      .maybeSingle();

    if (!error && data) {
      await supabase.from("web_link_codes").delete().eq("code", code);
      if (new Date(String(data.expires_at)).getTime() >= Date.now()) {
        return String(data.discord_id);
      }
    }
  } catch {
    // Bỏ qua nếu bảng web_link_codes chưa được tạo trên Supabase
  }

  return null;
}

export async function execute(message: Message): Promise<void> {
  const code = crypto.randomBytes(3).toString("hex").toUpperCase();
  const expiresAtMs = Date.now() + 10 * 60 * 1000;

  pendingLinks.set(code, {
    discordId: message.author.id,
    expiresAt: expiresAtMs,
  });

  try {
    await supabase.from("web_link_codes").upsert(
      {
        code,
        discord_id: message.author.id,
        expires_at: new Date(expiresAtMs).toISOString(),
      },
      { onConflict: "code" }
    );
  } catch {
    // Fallback in-memory nếu chưa tạo bảng web_link_codes
  }

  await message.reply(
    `🔗 Mã liên kết Web của bạn là: \`${code}\` *(có hiệu lực trong 10 phút)*.\n` +
      `Hãy vào trang Web **/play**, chọn **🔗 Discord** (hoặc nhập vào ô mã liên kết khi đăng ký) để đồng bộ toàn bộ kho đồ, ruộng và điểm!`
  );
}
