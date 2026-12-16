import type { Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import { formatItemName, getItemByCode } from "../items.js";
import {
  extractMutationCodes,
  formatMutationBadges,
  getMutationMap,
} from "../mutations.js";
import { getUserActiveSeedEffects } from "../seedEffects.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "harvest",
  command: "!harvest [stt]",
  description:
    "Thu hoạch nông sản trên các ô ruộng đã chín (vd: !harvest hoặc !harvest 1-3,5).",
};

const MAX_CHUNK_LENGTH = 3500;
const MAX_ITEMS_PER_MSG = 5;

type CropHarvestEntry = {
  item_code: string;
  weight_kg: number;
  base_kg: number;
  display_id?: string;
  quantity: number;
};

type HarvestResult = {
  ok?: boolean;
  harvested_plots?: number[];
  rewards?: Record<string, number>;
  crop_harvests?: CropHarvestEntry[];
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

async function sendChunkedHarvest(
  message: Message,
  header: string,
  itemLines: string[],
  footer = ""
): Promise<void> {
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentLength = header.length;

  for (const line of itemLines) {
    const isFirstChunk = chunks.length === 0;
    const baseLength = isFirstChunk ? header.length : 0;

    if (
      currentLines.length >= MAX_ITEMS_PER_MSG ||
      baseLength + currentLength + line.length + 1 > MAX_CHUNK_LENGTH
    ) {
      if (currentLines.length > 0) {
        chunks.push(
          isFirstChunk
            ? `${header}\n${currentLines.join("\n")}`
            : currentLines.join("\n")
        );
        currentLines = [];
        currentLength = 0;
      }
    }

    currentLines.push(line);
    currentLength += line.length + 1;
  }

  if (currentLines.length > 0) {
    const isFirstChunk = chunks.length === 0;
    chunks.push(
      isFirstChunk
        ? `${header}\n${currentLines.join("\n")}`
        : currentLines.join("\n")
    );
  }

  if (chunks.length === 0) {
    chunks.push(header);
  }

  // Gắn footer (thông báo các ô bị khóa) vào cuối tin nhắn cuối cùng
  if (footer) {
    const lastIdx = chunks.length - 1;
    if (chunks[lastIdx].length + footer.length <= 3950) {
      chunks[lastIdx] += footer;
    } else {
      chunks.push(footer.trimStart());
    }
  }

  for (let i = 0; i < chunks.length; i++) {
    if (i === 0) {
      await message.reply(chunks[i]);
    } else if ("send" in message.channel) {
      await message.channel.send(chunks[i]);
    }
  }
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content.trim().replace(/^!harvest\b/i, "").trim();

  let plotIndices: number[] | null = null;
  if (rawArgs) {
    plotIndices = parsePlotIndices(rawArgs);
    if (!plotIndices) {
      await message.reply(
        `Định dạng số thứ tự ô ruộng không hợp lệ (\`${rawArgs}\`). Hãy dùng dạng \`1\`, \`1-4\` hoặc \`1,3,5\`.`
      );
      return;
    }
  }

  // Đọc trước mutations, is_locked & kg_bonus_pct trên các ô ruộng trước khi RPC thu hoạch làm trống ô
  let prePlotsQuery = supabase
    .from("discord_farm_plots")
    .select("plot_index, mutations, is_locked, kg_bonus_pct")
    .eq("discord_id", message.author.id)
    .not("seed_item_code", "is", null);

  if (plotIndices && plotIndices.length > 0) {
    prePlotsQuery = prePlotsQuery.in("plot_index", plotIndices);
  }

  let { data: prePlotsData, error: prePlotsErr } = await prePlotsQuery;
  if (prePlotsErr) {
    let fallbackQuery = supabase
      .from("discord_farm_plots")
      .select("plot_index, mutations, is_locked")
      .eq("discord_id", message.author.id)
      .not("seed_item_code", "is", null);
    if (plotIndices && plotIndices.length > 0) {
      fallbackQuery = fallbackQuery.in("plot_index", plotIndices);
    }
    const fb = await fallbackQuery;
    prePlotsData = fb.data as typeof prePlotsData;
  }

  const plotMutationsMap = new Map<number, string[]>();
  const plotKgBonusMap = new Map<number, number>();
  const lockedPlots: number[] = [];
  const unlockedPlantedPlots: number[] = [];

  for (const row of (prePlotsData ?? []) as Array<{
    plot_index: number;
    mutations?: string[] | null;
    is_locked?: boolean | null;
    kg_bonus_pct?: number | null;
  }>) {
    const idx = Number(row.plot_index);
    if (row.is_locked) {
      lockedPlots.push(idx);
    } else {
      unlockedPlantedPlots.push(idx);
    }
    const kgBonus = Math.max(0, Number(row.kg_bonus_pct ?? 0));
    if (kgBonus > 0) {
      plotKgBonusMap.set(idx, kgBonus);
    }
    const muts = extractMutationCodes({ mutations: row.mutations });
    if (muts.length > 0) {
      plotMutationsMap.set(idx, muts);
    }
  }

  if (lockedPlots.length > 0) {
    const lockedSet = new Set(lockedPlots);
    if (plotIndices && plotIndices.length > 0) {
      plotIndices = plotIndices.filter((idx) => !lockedSet.has(idx));
      if (plotIndices.length === 0) {
        await message.reply(
          `🔐 Các ô bạn chọn (**${lockedPlots.map((n) => `#${n}`).join(", ")}**) đều đang được khóa thu hoạch! Dùng \`!plant lock <stt>\` để mở khóa trước.`
        );
        return;
      }
    } else {
      if (unlockedPlantedPlots.length === 0) {
        await message.reply(
          `🔐 Tất cả các ô ruộng đang trồng (**${lockedPlots.map((n) => `#${n}`).join(", ")}**) đều đang được khóa thu hoạch! Dùng \`!plant lock <stt>\` để mở khóa.`
        );
        return;
      }
      plotIndices = unlockedPlantedPlots;
    }
  }

  const userEffectsBeforeHarvest = await getUserActiveSeedEffects(
    message.author.id
  );
  const weightBonusPct = Math.max(
    0,
    userEffectsBeforeHarvest.totals.weight_bonus_pct
  );

  const { data, error } = await supabase.rpc("harvest_farm_plots", {
    p_discord_id: message.author.id,
    p_plot_indices: plotIndices,
  });

  if (error) {
    console.error("Lỗi gọi RPC harvest_farm_plots:", error);
    await message.reply("Có lỗi khi thu hoạch nông sản, thử lại sau nhé.");
    return;
  }

  const res = data as HarvestResult | null;
  const harvestedPlots = res?.harvested_plots ?? [];
  const rewards = res?.rewards ?? {};
  const cropHarvests = res?.crop_harvests ?? [];

  if (harvestedPlots.length === 0) {
    await message.reply(
      "Hiện chưa có ô ruộng nào chín để thu hoạch! Gõ `!plant` để xem thời gian còn lại nhé."
    );
    return;
  }

  // Áp dụng buff tăng % cân nặng (kg) từ hiệu ứng ruộng + vật phẩm dùng 1 lần trên từng ô
  if (cropHarvests.length > 0) {
    for (let i = 0; i < cropHarvests.length; i++) {
      const crop = cropHarvests[i];
      const plotIdx =
        harvestedPlots.length === cropHarvests.length ? harvestedPlots[i] : -1;
      const plotBonus = plotIdx >= 0 ? (plotKgBonusMap.get(plotIdx) ?? 0) : 0;
      const totalKgPct = weightBonusPct + plotBonus;
      if (totalKgPct <= 0) continue;

      const mult = 1 + totalKgPct / 100;
      const oldWeight = Number(crop.weight_kg);
      const newWeight = Math.round(oldWeight * mult * 10) / 10;
      if (newWeight <= oldWeight) continue;

      let wUpd = supabase
        .from("discord_user_crops")
        .update({ weight_kg: newWeight })
        .eq("discord_id", message.author.id);

      if (crop.display_id) {
        wUpd = wUpd.eq("display_id", crop.display_id);
      } else {
        wUpd = wUpd
          .eq("item_code", crop.item_code)
          .eq("weight_kg", oldWeight);
      }

      const { error: wErr } = await wUpd;
      if (!wErr) {
        crop.weight_kg = newWeight;
      }
    }
  }

  // Lưu mutations từ ô ruộng sang dòng nông sản trong discord_user_crops và làm trống mutations trên ô ruộng
  const cropMutationsByIndex = new Map<number, string[]>();
  if (harvestedPlots.length === cropHarvests.length) {
    for (let i = 0; i < cropHarvests.length; i++) {
      const plotIdx = harvestedPlots[i];
      const crop = cropHarvests[i];
      const muts = plotMutationsMap.get(plotIdx) ?? [];
      if (muts.length === 0) continue;

      cropMutationsByIndex.set(i, muts);

      let updateQuery = supabase
        .from("discord_user_crops")
        .update({ mutations: muts })
        .eq("discord_id", message.author.id);

      if (crop.display_id) {
        updateQuery = updateQuery.eq("display_id", crop.display_id);
      } else {
        updateQuery = updateQuery
          .eq("item_code", crop.item_code)
          .eq("weight_kg", crop.weight_kg);
      }

      const { error: mutSaveErr } = await updateQuery;
      if (mutSaveErr) {
        console.error("Lỗi lưu mutations sang discord_user_crops:", mutSaveErr);
      }
    }
  }

  const { error: clearPlotMutErr } = await supabase
    .from("discord_farm_plots")
    .update({ mutations: [], protected_until: null, kg_bonus_pct: 0 })
    .eq("discord_id", message.author.id)
    .in("plot_index", harvestedPlots);

  if (clearPlotMutErr) {
    await supabase
      .from("discord_farm_plots")
      .update({ mutations: [] })
      .eq("discord_id", message.author.id)
      .in("plot_index", harvestedPlots);
  }

  const mutMap = await getMutationMap();
  const rewardLines: string[] = [];
  const weightedCodes = new Set(cropHarvests.map((c) => c.item_code));

  for (let i = 0; i < cropHarvests.length; i++) {
    const crop = cropHarvests[i];
    const itemDef = await getItemByCode(crop.item_code);
    const formatted = formatItemName(
      itemDef?.name ?? crop.item_code,
      itemDef?.rarity
    );
    const ratio =
      crop.base_kg > 0 ? (crop.weight_kg / crop.base_kg).toFixed(2) : "1.00";
    const bigTag = Number(ratio) >= 1.5 ? " 🔥" : "";
    const idTag = crop.display_id ? ` • \`#${crop.display_id}\`` : "";
    const muts = cropMutationsByIndex.get(i) ?? [];
    const mutTag =
      muts.length > 0 ? ` • ${formatMutationBadges(muts, mutMap)}` : "";
    rewardLines.push(
      `• \`${crop.weight_kg}kg\` ${formatted} *(${ratio}x)*${bigTag}${mutTag}${idTag}`
    );
  }

  for (const [itemCode, qty] of Object.entries(rewards)) {
    if (weightedCodes.has(itemCode)) continue;
    const itemDef = await getItemByCode(itemCode);
    const formatted = formatItemName(
      itemDef?.name ?? itemCode,
      itemDef?.rarity
    );
    rewardLines.push(`• \`x${qty}\` ${formatted}`);
  }

  const header =
    `🌾 Thu hoạch thành công các ô: **${harvestedPlots
      .map((n) => `#${n}`)
      .join(", ")}**!\n` + `Nông sản nhận được vào kho:`;

  const lockedNote =
    lockedPlots.length > 0
      ? `\n🔐 Đã bỏ qua các ô đang khóa: **${lockedPlots
          .sort((a, b) => a - b)
          .map((n) => `#${n}`)
          .join(", ")}**.`
      : "";

  const weightBuffNote =
    weightBonusPct > 0
      ? `\n⚖️ Đã áp dụng buff ruộng: **+${weightBonusPct}% kg** thu hoạch!`
      : "";

  await sendChunkedHarvest(
    message,
    header,
    rewardLines,
    `${weightBuffNote}${lockedNote}`
  );
}
