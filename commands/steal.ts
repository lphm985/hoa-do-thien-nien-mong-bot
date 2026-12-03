import { EmbedBuilder, type Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "steal",
  command: "!steal <@người_chơi> <ô_1> [ô_2 ...]",
  description:
    "Trộm cây đã chín của người chơi khác tại các ô chỉ định. Tỉ lệ khởi điểm 65% cho 1 ô, chọn càng nhiều ô tỉ lệ càng giảm (-15%/ô).",
  aliases: ["trom"],
};

const STEAL_COOLDOWN_MS = 60_000;
const stealCooldownMap = new Map<string, number>();

export function calcStealSuccessRate(slotCount: number): number {
  const n = Math.max(1, Math.floor(slotCount));
  return Math.max(5, 65 - (n - 1) * 15);
}

export async function execute(message: Message): Promise<void> {
  const targetUser = message.mentions.users.first();
  if (!targetUser) {
    await message.reply(
      "Hãy nhắc tên người chơi muốn trộm và số ô đất. Ví dụ: `!steal @ten 1` hoặc `!steal @ten 1 2 3`."
    );
    return;
  }

  if (targetUser.bot) {
    await message.reply("Không thể trộm vườn của bot.");
    return;
  }

  if (targetUser.id === message.author.id) {
    await message.reply("Bạn không thể tự trộm vườn của chính mình!");
    return;
  }

  // Loại bỏ mention <@...> và lấy danh sách số ô
  const cleanedArgs = message.content
    .trim()
    .replace(/^!(?:steal|trom)\b/i, "")
    .replace(/<@!?\d+>/g, " ")
    .trim();

  const rawTokens = cleanedArgs
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  if (rawTokens.length === 0) {
    await message.reply(
      "Vui lòng chỉ định ít nhất 1 ô đất muốn trộm (ví dụ: `!steal @ten 1 2`)."
    );
    return;
  }

  const slotSet = new Set<number>();
  for (const tok of rawTokens) {
    if (!/^\d+$/.test(tok)) {
      await message.reply(`Số ô \`${tok}\` không hợp lệ.`);
      return;
    }
    const num = Number.parseInt(tok, 10);
    if (num < 1) {
      await message.reply("Số thứ tự ô đất phải từ `1` trở lên.");
      return;
    }
    slotSet.add(num);
  }

  const slots = [...slotSet].sort((a, b) => a - b);

  // Kiểm tra cooldown
  const now = Date.now();
  const lastAt = stealCooldownMap.get(message.author.id) ?? 0;
  const remainMs = STEAL_COOLDOWN_MS - (now - lastAt);
  if (remainMs > 0) {
    const remainSec = Math.ceil(remainMs / 1000);
    await message.reply(
      `Bạn vừa hành động xong, hãy chờ **${remainSec}s** nữa mới có thể đi trộm tiếp!`
    );
    return;
  }

  const { data, error } = await supabase.rpc("steal_user_plots", {
    p_thief_id: message.author.id,
    p_victim_id: targetUser.id,
    p_slot_numbers: slots,
  });

  if (error) {
    console.error("Lỗi thực thi steal_user_plots:", error);
    await message.reply("Có lỗi xảy ra khi thực hiện lệnh trộm, thử lại sau nhé.");
    return;
  }

  const res = data as {
    ok?: boolean;
    reason?: string;
    slot?: number;
    ready_at?: string;
    stolen?: boolean;
    success_rate?: number;
    slot_count?: number;
    items?: Array<{
      slot: number;
      item_code: string;
      item_name: string;
      quantity: number;
    }>;
  } | null;

  if (!res?.ok) {
    if (res?.reason === "slot_empty") {
      await message.reply(
        `Ô số **${res.slot}** trên vườn của **${targetUser.displayName}** hiện đang trống (hoặc không tồn tại).`
      );
      return;
    }
    if (res?.reason === "not_ready") {
      const readyTs = res.ready_at
        ? Math.floor(new Date(res.ready_at).getTime() / 1000)
        : null;
      const timeHint = readyTs ? ` (chín vào <t:${readyTs}:R>)` : "";
      await message.reply(
        `Ô số **${res.slot}** của **${targetUser.displayName}** chưa lớn xong${timeHint} — chỉ có thể trộm cây đã lớn!`
      );
      return;
    }
    await message.reply("Không thể thực hiện hành động trộm lúc này.");
    return;
  }

  // Đặt cooldown sau khi đã quay kết quả thật
  stealCooldownMap.set(message.author.id, Date.now());

  const rate = res.success_rate ?? calcStealSuccessRate(slots.length);
  const slotListText = slots.map((s) => `#${s}`).join(", ");

  if (!res.stolen) {
    const failEmbed = new EmbedBuilder()
      .setColor(0xef4444)
      .setTitle("Trộm Thất Bại!")
      .setDescription(
        `${message.author} lẻn vào vườn của **${targetUser.displayName}** (ô ${slotListText}) nhưng bị phát hiện!\n` +
          `Tỉ lệ thành công lượt này: **${rate}%** (${slots.length} ô).`
      )
      .setTimestamp();

    await message.reply({ embeds: [failEmbed] });
    return;
  }

  // Gom nhóm sản lượng theo từng loại nông sản nếu trộm nhiều ô cùng loại
  const summaryMap = new Map<string, { name: string; quantity: number }>();
  for (const it of res.items ?? []) {
    const prev = summaryMap.get(it.item_code);
    if (prev) {
      prev.quantity += it.quantity;
    } else {
      summaryMap.set(it.item_code, {
        name: it.item_name,
        quantity: it.quantity,
      });
    }
  }

  const lootLines = [...summaryMap.values()].map(
    (entry) => `• **${entry.name}** ×**${entry.quantity}**`
  );

  const successEmbed = new EmbedBuilder()
    .setColor(0x10b981)
    .setTitle("Trộm Thành Công!")
    .setDescription(
      `${message.author} đã trộm thành công các ô **${slotListText}** từ vườn của **${targetUser.displayName}** *(tỉ lệ: **${rate}%**)*!`
    )
    .addFields({
      name: "Chiến lợi phẩm",
      value: lootLines.join("\n") || "Không có vật phẩm.",
    })
    .setTimestamp();

  await message.reply({ embeds: [successEmbed] });
    }
      
