import type { Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import {
  formatConsumableEffectLine,
  getConsumableEffectsMap,
} from "../consumables.js";
import { findItemByCodeOrName, formatItemName } from "../items.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "use",
  aliases: ["dung", "sudung"],
  command: "!use <tên_vật_phẩm> <stt_ô>",
  description:
    "Dùng vật phẩm tiêu hao 1 lần lên ô ruộng (vd: !use bua bao ve 1 hoặc !use phan bon 1-3).",
};

function parsePlotIndices(spec: string): number[] | null {
  const cleaned = spec.replace(/\s+/g, "");
  if (!/^[0-9,-]+$/.test(cleaned)) return null;

  const result = new Set<number>();
  for (const seg of cleaned.split(",").filter(Boolean)) {
    if (seg.includes("-")) {
      const [a, b] = seg.split("-");
      const start = Number.parseInt(a, 10);
      const end = Number.parseInt(b, 10);
      if (
        Number.isNaN(start) ||
        Number.isNaN(end) ||
        start < 1 ||
        end < start ||
        end > 50
      ) {
        return null;
      }
      for (let i = start; i <= end; i++) result.add(i);
    } else {
      const num = Number.parseInt(seg, 10);
      if (Number.isNaN(num) || num < 1 || num > 50) return null;
      result.add(num);
    }
  }
  return Array.from(result).sort((a, b) => a - b);
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!(use|dung|sudung)\b/i, "")
    .trim();

  if (!rawArgs) {
    await message.reply(
      "Cách dùng: `!use <tên_hoặc_mã_vật_phẩm> <stt_ô>` (vd: `!use bua bao ve 1` hoặc `!use phan bon 1-3`)."
    );
    return;
  }

  const tokens = rawArgs.split(/\s+/);
  if (tokens.length < 2) {
    await message.reply(
      "Thiếu số thứ tự ô ruộng! Ví dụ: `!use bua_bao_ve 1` hoặc `!use phan_bon 1-3`."
    );
    return;
  }

  const lastTok = tokens[tokens.length - 1];
  const plotIndices = parsePlotIndices(lastTok);
  if (!plotIndices || plotIndices.length === 0) {
    await message.reply(
      `Số ô ruộng \`${lastTok}\` không hợp lệ. Hãy đặt số ô ở cuối lệnh, vd: \`!use bua_bao_ve 1,2\`.`
    );
    return;
  }

  const itemQuery = tokens.slice(0, -1).join(" ").trim();
  const itemDef = await findItemByCodeOrName(itemQuery);
  if (!itemDef) {
    await message.reply(`Không tìm thấy vật phẩm \`${itemQuery}\` trong hệ thống.`);
    return;
  }

  const consMap = await getConsumableEffectsMap();
  const consDef = consMap.get(itemDef.code);
  if (!consDef) {
    await message.reply(
      `${formatItemName(itemDef.name, itemDef.rarity)} không phải là vật phẩm dùng 1 lần.`
    );
    return;
  }

  const [{ data: invRow }, { data: plotsData }] = await Promise.all([
    supabase
      .from("discord_user_items")
      .select("quantity")
      .eq("discord_id", message.author.id)
      .eq("item_code", itemDef.code)
      .maybeSingle(),
    supabase
      .from("discord_farm_plots")
      .select("plot_index, seed_item_code, kg_bonus_pct")
      .eq("discord_id", message.author.id)
      .in("plot_index", plotIndices),
  ]);

  const validPlots = (plotsData ?? []).filter((p) => Boolean(p.seed_item_code));
  if (validPlots.length === 0) {
    await message.reply(
      `Không có ô ruộng nào đang trồng cây trong danh sách \`${plotIndices.map((n) => `#${n}`).join(", ")}\`!`
    );
    return;
  }

  const needQty = validPlots.length;
  const ownedQty = Number(invRow?.quantity ?? 0);
  if (ownedQty < needQty) {
    await message.reply(
      `Bạn không đủ ${formatItemName(itemDef.name, itemDef.rarity)} (cần **x${needQty}**, bạn chỉ có **x${ownedQty}**).`
    );
    return;
  }

  const remainingQty = ownedQty - needQty;
  const { error: dedErr } = await supabase
    .from("discord_user_items")
    .update({
      quantity: remainingQty,
      updated_at: new Date().toISOString(),
    })
    .eq("discord_id", message.author.id)
    .eq("item_code", itemDef.code);

  if (dedErr) {
    console.error("Lỗi trừ vật phẩm dùng 1 lần:", dedErr);
    await message.reply("Có lỗi khi sử dụng vật phẩm, thử lại sau nhé.");
    return;
  }

  const targetIndices = validPlots.map((p) => Number(p.plot_index));

  if (consDef.effect_type === "protect_plot") {
    const sec =
      consDef.duration_seconds > 0
        ? consDef.duration_seconds
        : 365 * 24 * 3600;
    const protectedUntil = new Date(Date.now() + sec * 1000).toISOString();

    const { error: updErr } = await supabase
      .from("discord_farm_plots")
      .update({ protected_until: protectedUntil })
      .eq("discord_id", message.author.id)
      .in("plot_index", targetIndices);

    if (updErr) {
      await supabase
        .from("discord_user_items")
        .update({ quantity: ownedQty })
        .eq("discord_id", message.author.id)
        .eq("item_code", itemDef.code);
      await message.reply(
        `Không thể kích hoạt bảo vệ ô ruộng: ${updErr.message}`
      );
      return;
    }
  } else if (consDef.effect_type === "boost_plot_kg") {
    for (const p of validPlots) {
      const nextBonus =
        Math.round(
          (Number(p.kg_bonus_pct ?? 0) + consDef.effect_value) * 100
        ) / 100;
      const { error: updErr } = await supabase
        .from("discord_farm_plots")
        .update({ kg_bonus_pct: nextBonus })
        .eq("discord_id", message.author.id)
        .eq("plot_index", Number(p.plot_index));

      if (updErr) {
        await supabase
          .from("discord_user_items")
          .update({ quantity: ownedQty })
          .eq("discord_id", message.author.id)
          .eq("item_code", itemDef.code);
        await message.reply(
          `Không thể tăng kg cho ô ruộng: ${updErr.message}`
        );
        return;
      }
    }
  }

  const plotListText = targetIndices.map((n) => `#${n}`).join(", ");
  await message.reply(
    `✨ Đã dùng **x${needQty}** ${formatItemName(itemDef.name, itemDef.rarity)} lên các ô: **${plotListText}**!\n` +
      `${formatConsumableEffectLine(consDef)}\n` +
      `Số lượng còn lại trong kho: **x${remainingQty}**.`
  );
}
