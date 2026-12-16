import { EmbedBuilder, type Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import { findItemByCodeOrName, getItemByCode } from "../items.js";
import {
  extractMutationCodes,
  formatMutationBadges,
  getMutationMap,
} from "../mutations.js";
import { getUserActiveSeedEffects } from "../seedEffects.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "plant",
  aliases: ["farm"],
  command:
    "!plant [stt | unlock | info <stt> | mutations [nhóm | #<stt>] | lock <stt>]",
  description:
    "Xem lưới ruộng (✅/❌/🔒/🔐), kiểm tra đột biến (!plant mutations), khóa thu hoạch (!plant lock), mở khóa ruộng hoặc gieo hạt giống.",
};

const MAX_PLOTS = 20;
const ICONS_PER_ROW = 10;
const MUTATIONS_PER_PAGE = 5;
const DEFAULT_UNLOCKED_PLOTS = 2;

type PlotRow = {
  plot_index: number;
  seed_item_code: string | null;
  planted_at: string | null;
  ready_at: string | null;
  mutations?: string[] | null;
  is_locked?: boolean | null;
};

type UnlockSingleResult = {
  ok?: boolean;
  reason?: string;
  unlocked?: number;
  cost?: number;
  current_points?: number;
  remaining_points?: number;
  next_plot?: number;
};

type UnlockBatchResult = {
  ok?: boolean;
  reason?: string;
  unlocked?: number;
  unlocked_plots?: number[];
  new_total_unlocked?: number;
  total_cost?: number;
  current_points?: number;
  remaining_points?: number;
  expected_next?: number;
  max_plots?: number;
  target_plots?: number[];
};

type PlantResult = {
  ok?: boolean;
  reason?: string;
  planted?: number[];
  skipped?: string[];
  remaining_seeds?: number;
  grow_seconds?: number;
};

function normalizeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function getDisplayName(message: Message): string {
  return message.member?.displayName ?? message.author.displayName;
}

function parsePlotIndices(spec: string): number[] | null {
  const cleaned = spec.replace(/\s+/g, "");
  if (!/^[0-9,-]+$/.test(cleaned)) return null;

  const result = new Set<number>();
  const segments = cleaned.split(",").filter(Boolean);
  if (segments.length === 0) return null;

  for (const seg of segments) {
    if (seg.includes("-")) {
      const bounds = seg.split("-");
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) return null;
      const start = Number.parseInt(bounds[0], 10);
      const end = Number.parseInt(bounds[1], 10);
      if (
        Number.isNaN(start) ||
        Number.isNaN(end) ||
        start < 1 ||
        end < start ||
        end > MAX_PLOTS
      ) {
        return null;
      }
      for (let i = start; i <= end; i++) {
        result.add(i);
      }
    } else {
      const num = Number.parseInt(seg, 10);
      if (Number.isNaN(num) || num < 1 || num > MAX_PLOTS) return null;
      result.add(num);
    }
  }

  return Array.from(result).sort((a, b) => a - b);
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}g ${m}p ${sec}s`;
  if (m > 0) return `${m}p ${sec}s`;
  return `${sec}s`;
}

async function getPlotUnlockPreviewCost(targetPlotIndex: number): Promise<number> {
  const { data: cfg } = await supabase
    .from("discord_sink_config")
    .select("plot_base_cost, plot_multiplier, plot_free_slots")
    .eq("id", 1)
    .maybeSingle();

  const baseCost = Number(cfg?.plot_base_cost ?? 2000);
  const multiplier = Number(cfg?.plot_multiplier ?? 2.2);
  const freeSlots = Number(cfg?.plot_free_slots ?? DEFAULT_UNLOCKED_PLOTS);
  const step = Math.max(0, targetPlotIndex - freeSlots - 1);

  return Math.max(1, Math.round(baseCost * Math.pow(multiplier, step)));
}

async function getUserFarmState(discordId: string): Promise<{
  unlockedPlots: number;
  plotsMap: Map<number, PlotRow>;
}> {
  await supabase
    .from("discord_user_farms")
    .upsert(
      { discord_id: discordId, unlocked_plots: DEFAULT_UNLOCKED_PLOTS },
      { onConflict: "discord_id", ignoreDuplicates: true }
    );

  const [{ data: farmData }, { data: plotsData }] = await Promise.all([
    supabase
      .from("discord_user_farms")
      .select("unlocked_plots")
      .eq("discord_id", discordId)
      .maybeSingle(),
    supabase
      .from("discord_farm_plots")
      .select(
        "plot_index, seed_item_code, planted_at, ready_at, mutations, is_locked"
      )
      .eq("discord_id", discordId)
      .order("plot_index", { ascending: true }),
  ]);

  const unlockedPlots = Number(
    farmData?.unlocked_plots ?? DEFAULT_UNLOCKED_PLOTS
  );
  const plotsMap = new Map<number, PlotRow>();
  for (const row of (plotsData ?? []) as PlotRow[]) {
    plotsMap.set(row.plot_index, row);
  }

  return { unlockedPlots, plotsMap };
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!(plant|farm)\b/i, "")
    .trim();

  // 1. !plant -> Lưới icon mỗi hàng 10 ô
  if (!rawArgs) {
    const [{ unlockedPlots, plotsMap }, userEffects] = await Promise.all([
      getUserFarmState(message.author.id),
      getUserActiveSeedEffects(message.author.id),
    ]);

    const gridLines: string[] = [];
    for (let rowStart = 1; rowStart <= MAX_PLOTS; rowStart += ICONS_PER_ROW) {
      const rowEnd = Math.min(rowStart + ICONS_PER_ROW - 1, MAX_PLOTS);
      const rowIcons: string[] = [];

      for (let i = rowStart; i <= rowEnd; i++) {
        if (i > unlockedPlots) {
          rowIcons.push("🔒");
        } else {
          const plot = plotsMap.get(i);
          if (plot?.seed_item_code) {
            rowIcons.push(plot.is_locked ? "🔐" : "✅");
          } else {
            rowIcons.push("❌");
          }
        }
      }

      gridLines.push(`**#${rowStart}–#${rowEnd}:** ${rowIcons.join("")}`);
    }

    const nextCost =
      unlockedPlots < MAX_PLOTS
        ? await getPlotUnlockPreviewCost(unlockedPlots + 1)
        : null;

    const footerHint = nextCost
      ? `Đã mở ${unlockedPlots}/${MAX_PLOTS} ô • Mở ô #${unlockedPlots + 1}: !plant unlock (${nextCost} điểm)`
      : `Đã mở tối đa ${MAX_PLOTS}/${MAX_PLOTS} ô ruộng`;

    const avatarUrl = normalizeUrl(
      message.author.displayAvatarURL({ size: 256 })
    );

    const embed = new EmbedBuilder()
      .setColor(0x22c55e)
      .setTitle(`Linh Điền — ${getDisplayName(message)}`)
      .setThumbnail(avatarUrl)
      .setDescription(
        `✅ Đã trồng  |  🔐 Khóa thu hoạch  |  ❌ Chưa trồng  |  🔒 Chưa mở\n\n` +
          gridLines.join("\n")
      )
      .addFields({
        name: "Thao tác nhanh",
        value:
          "• Xem chi tiết 1 ô: `!plant info <stt>`\n" +
          "• Xem cây có đột biến: `!plant mutations [nhóm | #<stt>]`\n" +
          "• Khóa/mở khóa thu hoạch: `!plant lock <stt>`\n" +
          "• Gieo hạt: `!plant <stt> <hạt_giống>` (vd: `!plant 1-3,5 thanh thuy hat`)\n" +
          "• Thu hoạch: `!harvest` hoặc `!harvest 1-3,5`",
        inline: false,
      });

    if (userEffects.activeLines.length > 0) {
      embed.addFields({
        name: "✨ Hiệu ứng ruộng đang kích hoạt",
        value: userEffects.activeLines.join(" • "),
        inline: false,
      });
    }

    embed
      .setFooter({ text: footerHint })
      .setTimestamp();

    await message.reply({ embeds: [embed] });
    return;
  }

  // 1B. Kiểm tra các ô ruộng đang có đột biến (!plant mutations [nhóm | #<stt> | o <stt>])
  const mutMatch = rawArgs.match(/^(?:mutations?|dotbien|mut)(?:\s+(.+))?$/i);
  if (mutMatch) {
    const mutSubArg = (mutMatch[1] ?? "").trim();
    const [{ plotsMap }, mutMap] = await Promise.all([
      getUserFarmState(message.author.id),
      getMutationMap(),
    ]);

    const mutatedPlots = Array.from(plotsMap.values())
      .filter((p) => {
        if (!p.seed_item_code) return false;
        return extractMutationCodes({ mutations: p.mutations }).length > 0;
      })
      .sort((a, b) => a.plot_index - b.plot_index);

    if (mutatedPlots.length === 0) {
      await message.reply(
        "Hiện chưa có ô ruộng nào đang trồng có đột biến. Bạn có thể thu hoạch bình thường bằng `!harvest`."
      );
      return;
    }

    const nowMs = Date.now();
    const formatPlotMutLine = async (p: PlotRow): Promise<string> => {
      const seedDef = p.seed_item_code
        ? await getItemByCode(p.seed_item_code)
        : null;
      const seedName = seedDef?.name ?? p.seed_item_code ?? "Không rõ";
      const muts = extractMutationCodes({ mutations: p.mutations });
      const badges = formatMutationBadges(muts, mutMap);

      let statusText = "⏳ Đang lớn";
      if (p.ready_at) {
        const readyMs = new Date(p.ready_at).getTime();
        if (!Number.isNaN(readyMs)) {
          if (readyMs <= nowMs) {
            statusText = "✅ Đã chín";
          } else {
            const readyTs = Math.floor(readyMs / 1000);
            statusText = `⏳ Chín <t:${readyTs}:R>`;
          }
        }
      }

      const lockTag = p.is_locked ? " 🔐" : "";
      return `• **Ô #${p.plot_index}**${lockTag}: **${seedName}** (${statusText})\n  ↳ ${badges}`;
    };

    const specificPlotMatch = mutSubArg.match(/^(?:#|(?:o|slot)\s*)(\d+)$/i);
    if (specificPlotMatch) {
      const targetIdx = Number.parseInt(specificPlotMatch[1], 10);
      const found = mutatedPlots.find((p) => p.plot_index === targetIdx);
      if (!found) {
        await message.reply(
          `Ô **#${targetIdx}** hiện không có cây đột biến nào.`
        );
        return;
      }

      const line = await formatPlotMutLine(found);
      const embed = new EmbedBuilder()
        .setColor(0xa855f7)
        .setTitle(`✨ Đột Biến Ô #${targetIdx} — ${getDisplayName(message)}`)
        .setDescription(line)
        .setFooter({
          text: "Gõ !plant mutations để xem theo từng nhóm (5 ô/nhóm) hoặc !harvest <stt> để thu hoạch ô này.",
        })
        .setTimestamp();

      await message.reply({ embeds: [embed] });
      return;
    }

    const totalPages = Math.max(
      1,
      Math.ceil(mutatedPlots.length / MUTATIONS_PER_PAGE)
    );
    let page = 1;
    if (mutSubArg) {
      const parsedPage = Number.parseInt(mutSubArg, 10);
      if (
        Number.isNaN(parsedPage) ||
        parsedPage < 1 ||
        parsedPage > totalPages
      ) {
        await message.reply(
          `Nhóm đột biến không hợp lệ. Hiện có **${totalPages}** nhóm (mỗi nhóm tối đa **${MUTATIONS_PER_PAGE}** ô). Dùng \`!plant mutations 1\`..` +
            `\`${totalPages}\` hoặc \`!plant mutations #<stt>\`.`
        );
        return;
      }
      page = parsedPage;
    }

    const startIdx = (page - 1) * MUTATIONS_PER_PAGE;
    const pagePlots = mutatedPlots.slice(startIdx, startIdx + MUTATIONS_PER_PAGE);
    const lines = await Promise.all(pagePlots.map(formatPlotMutLine));

    const embed = new EmbedBuilder()
      .setColor(0xa855f7)
      .setTitle(
        `✨ Ruộng Có Đột Biến (Nhóm ${page}/${totalPages}) — ${getDisplayName(message)}`
      )
      .setDescription(lines.join("\n"))
      .setFooter({
        text: `Tổng ${mutatedPlots.length} ô đột biến • Xem nhóm khác: !plant mutations <1-${totalPages}> • Soi 1 ô: !plant mutations #<stt>`,
      })
      .setTimestamp();

    await message.reply({ embeds: [embed] });
    return;
  }

  // 1C. Khóa / mở khóa thu hoạch ô ruộng (!plant lock [off] <stt>)
  const lockMatch = rawArgs.match(/^lock(?:\s+(.+))?$/i);
  if (lockMatch) {
    const lockArgs = (lockMatch[1] ?? "").trim();
    const { unlockedPlots, plotsMap } = await getUserFarmState(
      message.author.id
    );

    if (!lockArgs) {
      const lockedPlots = Array.from(plotsMap.values())
        .filter((p) => p.is_locked)
        .sort((a, b) => a.plot_index - b.plot_index);

      if (lockedPlots.length === 0) {
        await message.reply(
          "Hiện chưa có ô ruộng nào bị khóa thu hoạch.\nDùng `!plant lock <stt>` (vd: `!plant lock 1-3,5`) để khóa ô không muốn thu hoạch (lưu ý: người khác vẫn có thể `!steal` ô đã khóa)."
        );
        return;
      }

      const lines = await Promise.all(
        lockedPlots.map(async (p) => {
          const seedDef = p.seed_item_code
            ? await getItemByCode(p.seed_item_code)
            : null;
          const label = seedDef?.name ?? p.seed_item_code ?? "Ô trống";
          return `• **Ô #${p.plot_index}**: ${label}`;
        })
      );

      await message.reply(
        `🔐 **Các ô ruộng đang khóa thu hoạch** *(vẫn có thể bị trộm)*:\n${lines.join("\n")}\n\nGõ \`!plant lock <stt>\` lần nữa để mở khóa.`
      );
      return;
    }

    let forceUnlock = false;
    let specPart = lockArgs;
    const offMatch = lockArgs.match(/^(?:off|mo|unlock|open)\s+(.+)$/i);
    if (offMatch) {
      forceUnlock = true;
      specPart = offMatch[1].trim();
    }

    const targetIndices = parsePlotIndices(specPart);
    if (!targetIndices || targetIndices.length === 0) {
      await message.reply(
        `Định dạng số thứ tự ô ruộng không hợp lệ (\`${specPart}\`). Hãy dùng dạng \`1\`, \`1-4\` hoặc \`1,3,5\`.`
      );
      return;
    }

    const validIndices = targetIndices.filter((idx) => idx <= unlockedPlots);
    if (validIndices.length === 0) {
      await message.reply(
        `Các ô bạn chọn đều chưa được mở khóa (hiện bạn có **${unlockedPlots}** ô).`
      );
      return;
    }

    const allAlreadyLocked = validIndices.every(
      (idx) => plotsMap.get(idx)?.is_locked === true
    );
    const nextLocked = forceUnlock ? false : !allAlreadyLocked;

    const { error: lockErr } = await supabase
      .from("discord_farm_plots")
      .update({ is_locked: nextLocked })
      .eq("discord_id", message.author.id)
      .in("plot_index", validIndices);

    if (lockErr) {
      console.error("Lỗi cập nhật is_locked trên discord_farm_plots:", lockErr);
      await message.reply(
        "Có lỗi khi cập nhật trạng thái khóa ô ruộng (kiểm tra cột `is_locked` trên bảng `discord_farm_plots`)."
      );
      return;
    }

    const idxText = validIndices.map((n) => `#${n}`).join(", ");
    if (nextLocked) {
      await message.reply(
        `🔐 Đã **khóa thu hoạch** các ô: **${idxText}**!\n` +
          `Khi dùng \`!harvest\` hệ thống sẽ tự bỏ qua các ô này (nhưng người khác vẫn có thể \`!steal\`). Gõ lại \`!plant lock ${specPart}\` để mở khóa.`
      );
    } else {
      await message.reply(
        `🔓 Đã **mở khóa thu hoạch** các ô: **${idxText}**! Bạn có thể thu hoạch bình thường bằng \`!harvest\`.`
      );
    }
    return;
  }

  // 2. Mở khóa mảnh ruộng (!plant unlock [stt])
  const unlockMatch = rawArgs.match(/^unlock(?:\s+(.+))?$/i);
  if (unlockMatch) {
    const specArg = unlockMatch[1]?.trim();

    if (!specArg) {
      const { data, error } = await supabase.rpc(
        "unlock_farm_plot_exponential",
        {
          p_discord_id: message.author.id,
          p_max_plots: MAX_PLOTS,
        }
      );

      if (error) {
        console.error("Lỗi mở khóa ruộng:", error);
        await message.reply("Có lỗi khi mở khóa mảnh ruộng, thử lại sau nhé.");
        return;
      }

      const res = data as UnlockSingleResult | null;
      if (!res?.ok) {
        if (res?.reason === "max_reached") {
          await message.reply(
            `Bạn đã mở khóa tối đa **${MAX_PLOTS}** mảnh ruộng rồi!`
          );
          return;
        }
        if (res?.reason === "not_enough_points") {
          await message.reply(
            `Không đủ điểm để mở **Ô #${res.next_plot}** (cần **${res.cost}** điểm, bạn hiện có **${res.current_points}** điểm).`
          );
          return;
        }
        await message.reply("Không thể mở khóa mảnh ruộng lúc này.");
        return;
      }

      await message.reply(
        `🌱 Chúc mừng! Bạn đã dùng **${res.cost}** điểm cầu nguyện để mở khóa **Ô ruộng #${res.unlocked}**!\nĐiểm còn lại: **${res.remaining_points}**.`
      );
      return;
    }

    const targetIndices = parsePlotIndices(specArg);
    if (!targetIndices || targetIndices.length === 0) {
      await message.reply(
        `Định dạng số thứ tự ô ruộng không hợp lệ (\`${specArg}\`). Hãy dùng dạng \`3-5\`, \`3,5\` hoặc \`1-3,5\`.`
      );
      return;
    }

    const { data, error } = await supabase.rpc(
      "unlock_farm_plot_exponential",
      {
        p_discord_id: message.author.id,
        p_target_plots: targetIndices,
        p_max_plots: MAX_PLOTS,
      }
    );

    if (error) {
      console.error("Lỗi mở khóa nhiều ô ruộng:", error);
      await message.reply(
        "Có lỗi khi mở khóa các mảnh ruộng, thử lại sau nhé."
      );
      return;
    }

    const res = data as UnlockBatchResult | null;
    if (!res?.ok) {
      if (res?.reason === "already_unlocked") {
        await message.reply(
          `Các ô bạn chọn đã được mở khóa từ trước (hiện đã mở **${res.unlocked}** ô).`
        );
        return;
      }
      if (res?.reason === "non_sequential") {
        await message.reply(
          `Bạn cần mở nối tiếp từ **Ô #${res.expected_next}** trở lên (không thể bỏ qua ô trống ở giữa).`
        );
        return;
      }
      if (res?.reason === "exceeds_max") {
        await message.reply(
          `Số thứ tự ô vượt quá giới hạn tối đa **${res.max_plots ?? MAX_PLOTS}** ô.`
        );
        return;
      }
      if (res?.reason === "not_enough_points") {
        await message.reply(
          `Không đủ điểm để mở **${(res.target_plots ?? []).map((n) => `#${n}`).join(", ")}** (tổng cần **${res.total_cost}** điểm, bạn hiện có **${res.current_points}** điểm).`
        );
        return;
      }
      await message.reply("Không thể mở khóa các mảnh ruộng lúc này.");
      return;
    }

    await message.reply(
      `🌱 Chúc mừng! Đã mở khóa các ô **${(res.unlocked_plots ?? []).map((n) => `#${n}`).join(", ")}** (tổng đang mở: **${res.new_total_unlocked}/${MAX_PLOTS}** ô)!\n` +
        `Đã dùng **${res.total_cost}** điểm cầu nguyện • Điểm còn lại: **${res.remaining_points}**.`
    );
    return;
  }

  // 3. Kiểm tra chi tiết 1 ô ruộng (!plant info <stt> hoặc !plant <stt>)
  const infoMatch = rawArgs.match(/^(?:info\s+)?(\d+)$/i);
  if (infoMatch) {
    const plotIndex = Number.parseInt(infoMatch[1], 10);
    if (plotIndex < 1 || plotIndex > MAX_PLOTS) {
      await message.reply(
        `Số thứ tự ô ruộng chỉ nằm trong khoảng từ **1** đến **${MAX_PLOTS}**.`
      );
      return;
    }

    const { unlockedPlots, plotsMap } = await getUserFarmState(
      message.author.id
    );
    if (plotIndex > unlockedPlots) {
      const unlockCost = await getPlotUnlockPreviewCost(plotIndex);
      await message.reply(
        `🔒 **Ô ruộng #${plotIndex}** hiện **chưa mở khóa** (giá mở ô này là **${unlockCost}** điểm).`
      );
      return;
    }

    const plot = plotsMap.get(plotIndex);
    if (!plot || !plot.seed_item_code) {
      const emptyEmbed = new EmbedBuilder()
        .setColor(0xef4444)
        .setTitle(`Chi Tiết Ô Ruộng #${plotIndex}`)
        .setDescription("❌ **Trạng thái:** Chưa trồng (đất trống).")
        .addFields({
          name: "Gợi ý gieo trồng",
          value: `Gõ \`!plant ${plotIndex} <tên_hoặc_mã_hạt_giống>\` để gieo hạt lên ô này.`,
        });
      await message.reply({ embeds: [emptyEmbed] });
      return;
    }

    const [seedDef, { data: recipe }, mutMap] = await Promise.all([
      getItemByCode(plot.seed_item_code),
      supabase
        .from("discord_crop_recipes")
        .select("harvest_item_code, harvest_quantity, grow_seconds")
        .eq("seed_item_code", plot.seed_item_code)
        .maybeSingle(),
      getMutationMap(),
    ]);

    const harvestDef = recipe?.harvest_item_code
      ? await getItemByCode(recipe.harvest_item_code)
      : undefined;

    const now = Date.now();
    const plantedUnix = plot.planted_at
      ? Math.floor(new Date(plot.planted_at).getTime() / 1000)
      : null;
    const readyMs = plot.ready_at ? new Date(plot.ready_at).getTime() : now;
    const readyUnix = Math.floor(readyMs / 1000);
    const isReady = now >= readyMs;
    const mutCodes = extractMutationCodes({ mutations: plot.mutations });

    const detailEmbed = new EmbedBuilder()
      .setColor(0x22c55e)
      .setTitle(`Chi Tiết Ô Ruộng #${plotIndex}`)
      .setDescription(
        isReady
          ? "✅ **Trạng thái:** Đã trồng • 🌟 **Đã chín** (sẵn sàng thu hoạch)"
          : `✅ **Trạng thái:** Đã trồng • ⏳ Đang lớn *(còn **${formatDuration((readyMs - now) / 1000)}**)*`
      )
      .addFields(
        {
          name: "Hạt giống đã gieo",
          value: `**${seedDef?.name ?? plot.seed_item_code}**`,
          inline: true,
        },
        {
          name: "Nông sản thu hoạch",
          value: `**x${recipe?.harvest_quantity ?? 1} ${harvestDef?.name ?? recipe?.harvest_item_code ?? "Chưa rõ"}**`,
          inline: true,
        },
        {
          name: "Thời gian gieo & chín",
          value:
            `• Gieo lúc: ${plantedUnix ? `<t:${plantedUnix}:T>` : "Không rõ"}\n` +
            `• Chín lúc: <t:${readyUnix}:T> (<t:${readyUnix}:R>)`,
          inline: false,
        }
      );

    if (mutCodes.length > 0) {
      detailEmbed.addFields({
        name: "Đột biến hiện có",
        value: formatMutationBadges(mutCodes, mutMap),
        inline: false,
      });
    }

    await message.reply({ embeds: [detailEmbed] });
    return;
  }

  // 4. Gieo hạt giống lên 1 hoặc nhiều ô (!plant 1-3,5 thanh thuy hat)
  const firstSpaceIdx = rawArgs.search(/\s+/);
  if (firstSpaceIdx === -1) {
    await message.reply(
      "Thiếu tên hoặc mã hạt giống! Ví dụ: `!plant 1 thanh thuy hat` hoặc `!plant 1-3,5 thanh thuy hat`"
    );
    return;
  }

  const plotSpec = rawArgs.slice(0, firstSpaceIdx).trim();
  const seedQuery = rawArgs.slice(firstSpaceIdx + 1).trim();

  const plotIndices = parsePlotIndices(plotSpec);
  if (!plotIndices || plotIndices.length === 0) {
    await message.reply(
      `Định dạng số thứ tự ô ruộng không hợp lệ (\`${plotSpec}\`). Hãy dùng dạng \`1\`, \`1-4\` hoặc \`1,3,5\`.`
    );
    return;
  }

  const seedDef = await findItemByCodeOrName(seedQuery);
  if (!seedDef) {
    await message.reply(
      `Không tìm thấy vật phẩm hạt giống \`${seedQuery}\` trong hệ thống.`
    );
    return;
  }

  const { data, error } = await supabase.rpc("plant_seeds_on_plots", {
    p_discord_id: message.author.id,
    p_plot_indices: plotIndices,
    p_seed_code: seedDef.code,
  });

  if (error) {
    console.error("Lỗi gọi RPC plant_seeds_on_plots:", error);
    await message.reply("Có lỗi khi gieo hạt giống, thử lại sau nhé.");
    return;
  }

  const res = data as PlantResult | null;
  if (!res?.ok) {
    if (res?.reason === "not_a_seed") {
      await message.reply(
        `**${seedDef.name}** không phải là hạt giống có thể gieo trồng (chưa có công thức trên hệ thống).`
      );
      return;
    }
    if (res?.reason === "not_enough_seeds") {
      await message.reply(
        `Bạn không đủ **${seedDef.name}** trong túi (còn **${res.remaining_seeds ?? 0}**).`
      );
      return;
    }
    if (res?.reason === "no_valid_plots") {
      const skipList = (res.skipped ?? []).join(", ");
      await message.reply(
        `Không có ô hợp lệ để gieo trồng.${skipList ? ` Lý do bỏ qua: ${skipList}.` : ""}`
      );
      return;
    }
    await message.reply("Không thể gieo hạt giống lúc này.");
    return;
  }

  const plantedNums = res.planted ?? [];
  const plantedList = plantedNums.map((n) => `#${n}`).join(", ");
  const skippedList = (res.skipped ?? []).join(", ");
  let growSec = Number(res.grow_seconds ?? 0);
  let speedNote = "";

  if (plantedNums.length > 0) {
    await supabase
      .from("discord_farm_plots")
      .update({ mutations: [], protected_until: null, kg_bonus_pct: 0 })
      .eq("discord_id", message.author.id)
      .in("plot_index", plantedNums);
  }

  if (plantedNums.length > 0 && growSec > 0) {
    const userEffects = await getUserActiveSeedEffects(message.author.id);
    const speedPct = Math.min(80, Math.max(0, userEffects.totals.grow_speed_pct));
    if (speedPct > 0) {
      const reducedSec = Math.max(5, Math.round(growSec * (1 - speedPct / 100)));
      const newReadyAt = new Date(Date.now() + reducedSec * 1000).toISOString();
      await supabase
        .from("discord_farm_plots")
        .update({ ready_at: newReadyAt })
        .eq("discord_id", message.author.id)
        .in("plot_index", plantedNums);
      growSec = reducedSec;
      speedNote = ` *(⚡ -${speedPct}% thời gian từ buff ruộng)*`;
    }
  }

  let replyText =
    `🌱 Đã gieo **${seedDef.name}** lên các ô: **${plantedList || "—"}**` +
    (growSec > 0 ? ` (chín sau **${formatDuration(growSec)}**)${speedNote}` : "") +
    `\nSố hạt còn lại trong túi: **${res.remaining_seeds ?? 0}**.`;

  if (skippedList) {
    replyText += `\n⚠️ Đã bỏ qua: ${skippedList}.`;
  }

  await message.reply(replyText);
}