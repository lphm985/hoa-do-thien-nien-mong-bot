import { EmbedBuilder, type Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import { formatItemName, getItemByCode } from "../items.js";
import {
  extractMutationCodes,
  formatMutationBadges,
  getMutationMap,
} from "../mutations.js";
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

  // Đọc trước mutations & lá chắn bảo vệ trên các ô ruộng của nạn nhân trước khi RPC steal_user_plots xử lý
  let { data: preVictimPlots, error: preVictimErr } = await supabase
    .from("discord_farm_plots")
    .select("plot_index, mutations, protected_until")
    .eq("discord_id", targetUser.id)
    .in("plot_index", slots);

  if (preVictimErr) {
    const fb = await supabase
      .from("discord_farm_plots")
      .select("plot_index, mutations")
      .eq("discord_id", targetUser.id)
      .in("plot_index", slots);
    preVictimPlots = fb.data as typeof preVictimPlots;
  }

  const victimPlotMutations = new Map<number, string[]>();
  const protectedSlots: number[] = [];
  const nowMs = Date.now();
  for (const row of (preVictimPlots ?? []) as Array<{
    plot_index: number;
    mutations?: string[] | null;
    protected_until?: string | null;
  }>) {
    if (
      row.protected_until &&
      new Date(row.protected_until).getTime() > nowMs
    ) {
      protectedSlots.push(Number(row.plot_index));
    }
    const muts = extractMutationCodes({ mutations: row.mutations });
    if (muts.length > 0) {
      victimPlotMutations.set(Number(row.plot_index), muts);
    }
  }

  if (protectedSlots.length > 0) {
    await message.reply(
      `🛡️ Ô số **${protectedSlots.sort((a, b) => a - b).map((n) => `#${n}`).join(", ")}** trên vườn của **${targetUser.displayName}** đang có **lá chắn bảo vệ**, không thể trộm!`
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
      weight_kg?: number | string | null;
      base_kg?: number | string | null;
      display_id?: string | null;
      mutations?: string[] | null;
      mutation?: string | null;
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

  const mutMap = await getMutationMap();
  const lootLines: string[] = [];
  const stolenSlots: number[] = [];

  for (const it of res.items ?? []) {
    stolenSlots.push(it.slot);
    const muts = extractMutationCodes({
      mutations: it.mutations ?? victimPlotMutations.get(it.slot),
      mutation: it.mutation,
    });

    if (muts.length > 0 && Number(it.weight_kg ?? 0) > 0) {
      let updCrop = supabase
        .from("discord_user_crops")
        .update({ mutations: muts })
        .eq("discord_id", message.author.id);

      if (it.display_id) {
        updCrop = updCrop.eq("display_id", it.display_id);
      } else {
        updCrop = updCrop
          .eq("item_code", it.item_code)
          .eq("weight_kg", Number(it.weight_kg));
      }

      const { error: mutErr } = await updCrop;
      if (mutErr) {
        console.error("Lỗi chuyển mutations sang discord_user_crops khi trộm:", mutErr);
      }
    }

    const itemDef = await getItemByCode(it.item_code);
    const formattedName = formatItemName(
      itemDef?.name ?? it.item_name,
      itemDef?.rarity
    );
    const weightNum = Number(it.weight_kg ?? 0);
    const kgText =
      weightNum > 0 ? ` — \`${weightNum.toFixed(1)}kg\`` : "";
    const mutText =
      muts.length > 0 ? ` • ${formatMutationBadges(muts, mutMap)}` : "";
    const idText = it.display_id ? ` (\`#${it.display_id}\`)` : "";
    const qtyText =
      weightNum <= 0 && Number(it.quantity ?? 1) > 1
        ? ` ×**${it.quantity}**`
        : "";

    lootLines.push(
      `• Ô #${it.slot}: ${formattedName}${kgText}${mutText}${idText}${qtyText}`
    );
  }

  if (stolenSlots.length > 0) {
    await supabase
      .from("discord_farm_plots")
      .update({ mutations: [] })
      .eq("discord_id", targetUser.id)
      .in("plot_index", stolenSlots);
  }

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
