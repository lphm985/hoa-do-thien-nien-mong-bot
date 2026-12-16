import { EmbedBuilder, type Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import {
  calcWeightedPrice,
  findItemByCodeOrName,
  formatItemName,
  getItemByCode,
  getRarityDot,
  getRarityEmbedColor,
} from "../items.js";
import { getShopSnapshot } from "../shopPricing.js";
import {
  calcMutationPriceMultiplier,
  extractMutationCodes,
  formatMutationBadges,
  getMutationMap,
} from "../mutations.js";
import { formatSeedEffectLine, getSeedEffectsForItem } from "../seedEffects.js";
import {
  formatConsumableEffectLine,
  getConsumableEffectsMap,
} from "../consumables.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "bag",
  aliases: ["inv"],
  command:
    "!bag [trang | @user] | !bag info <tên> [số_đột_biến] [trang] [@user]",
  description:
    "Xem tiền, tổng kg, top cây nhiều đột biến nhất; hoặc gom cây theo số đột biến qua !bag info.",
};

const BAG_ITEMS_PER_PAGE = 8;
const TOP_MUTATED_LIMIT = 5;
const INFO_CROPS_PER_PAGE = 5;
const MAX_EMBED_DESC = 3900;
const MAX_FIELD_VALUE = 1000;

type UserItemRow = {
  item_code: string;
  quantity: number;
  display_id?: string | null;
};

type UserCropRow = {
  item_code: string;
  weight_kg: number;
  mutation?: string | null;
  mutations?: string[] | null;
  quantity: number;
  display_id?: string | null;
};

type CropRecipeInfo = {
  seed_item_code: string;
  harvest_item_code: string;
  harvest_quantity: number;
  grow_seconds: number;
};

function joinLinesSafely(lines: string[], maxLen: number): string {
  const kept: string[] = [];
  let total = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const addLen = (kept.length > 0 ? 1 : 0) + line.length;
    const remaining = lines.length - i;
    const overflowNote =
      remaining > 0 ? `\n*... và còn ${remaining} mục khác.*` : "";

    if (total + addLen + overflowNote.length > maxLen) {
      if (remaining > 0) {
        kept.push(`*... và còn ${remaining} mục khác.*`);
      }
      break;
    }

    kept.push(line);
    total += addLen;
  }

  return kept.join("\n");
}

async function getUserBalance(discordId: string): Promise<number> {
  const { data } = await supabase
    .from("discord_users")
    .select("*")
    .eq("discord_id", discordId)
    .maybeSingle();

  if (!data || typeof data !== "object") return 0;
  const record = data as Record<string, unknown>;
  const rawVal =
    record.points ??
    record.balance ??
    record.coins ??
    record.spirit_stones ??
    record.prayer_points ??
    0;
  return Number(rawVal) || 0;
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!(bag|inv)\b/i, "")
    .trim();

  // =========================================================================
  // NHÁNH 1: !bag info <tên_hoặc_mã> [số_đột_biến] [trang] [@user]
  // =========================================================================
  const infoMatch = rawArgs.match(/^info(?:\s+(.+))?$/i);
  if (infoMatch) {
    const mentionedUser = message.mentions.users.first();
    const ownerUser = mentionedUser ?? message.author;
    const ownerMember = message.guild?.members.cache.get(ownerUser.id);
    const ownerName = ownerMember?.displayName ?? ownerUser.displayName;

    let cleanedQuery = (infoMatch[1] ?? "")
      .replace(/<@!?\d+>/g, "")
      .trim();

    let targetMutCount: number | null = null;
    let requestedPage = 1;

    // Bắt 2 số ở cuối: !bag info Lam Diễm Quả 10 2 -> mutCount=10, page=2
    const twoNumsMatch = cleanedQuery.match(/^(.*?)\s+(\d+)\s+(?:trang\s+|p)?(\d+)$/i);
    if (twoNumsMatch && twoNumsMatch[1].trim()) {
      cleanedQuery = twoNumsMatch[1].trim();
      targetMutCount = Number.parseInt(twoNumsMatch[2], 10);
      requestedPage = Math.max(1, Number.parseInt(twoNumsMatch[3], 10));
    } else {
      // Bắt 1 số ở cuối: !bag info Lam Diễm Quả 10 -> mutCount=10, page=1
      const oneNumMatch = cleanedQuery.match(/^(.*?)\s+(\d+)$/i);
      if (oneNumMatch && oneNumMatch[1].trim()) {
        cleanedQuery = oneNumMatch[1].trim();
        targetMutCount = Number.parseInt(oneNumMatch[2], 10);
      }
    }

    if (!cleanedQuery) {
      await message.reply(
        "Bạn chưa nhập tên hoặc mã vật phẩm! Ví dụ: `!bag info Lam Diễm Quả`."
      );
      return;
    }

    const itemDef = await findItemByCodeOrName(cleanedQuery);
    if (!itemDef) {
      await message.reply(
        `Không tìm thấy vật phẩm nào khớp với \`${cleanedQuery}\`.`
      );
      return;
    }

    const [
      { data: ownedRow },
      { data: cropRowsData },
      { data: asSeedRecipe },
      { data: asHarvestRecipe },
      shopSnapshot,
    ] = await Promise.all([
      supabase
        .from("discord_user_items")
        .select("quantity, display_id")
        .eq("discord_id", ownerUser.id)
        .eq("item_code", itemDef.code)
        .maybeSingle(),
      supabase
        .from("discord_user_crops")
        .select("item_code, weight_kg, mutation, mutations, quantity, display_id")
        .eq("discord_id", ownerUser.id)
        .eq("item_code", itemDef.code)
        .gt("quantity", 0)
        .order("weight_kg", { ascending: false }),
      supabase
        .from("discord_crop_recipes")
        .select("seed_item_code, harvest_item_code, harvest_quantity, grow_seconds")
        .eq("seed_item_code", itemDef.code)
        .maybeSingle(),
      supabase
        .from("discord_crop_recipes")
        .select("seed_item_code, harvest_item_code, harvest_quantity, grow_seconds")
        .eq("harvest_item_code", itemDef.code)
        .maybeSingle(),
      getShopSnapshot(),
    ]);

    const cropRows = (cropRowsData ?? []) as UserCropRow[];
    const totalCropQty = cropRows.reduce((s, r) => s + Number(r.quantity), 0);
    const totalCropKg =
      Math.round(
        cropRows.reduce((s, r) => s + Number(r.weight_kg) * Number(r.quantity), 0) * 10
      ) / 10;
    const quantity = itemDef.baseKg > 0 ? totalCropQty : (ownedRow?.quantity ?? 0);

    const dropPct = (itemDef.dropRate * 100)
      .toFixed(2)
      .replace(/\.00$/, "");

    const shopInfo = shopSnapshot.items.find((s) => s.code === itemDef.code);
    const baseSellPrice = shopInfo?.sellPrice ?? 0;

    const idBadge =
      itemDef.baseKg <= 0 && ownedRow?.display_id
        ? ` • ID: \`#${ownedRow.display_id}\``
        : "";

    const detailEmbed = new EmbedBuilder()
      .setColor(getRarityEmbedColor(itemDef.rarity))
      .setTitle("Chi Tiết Vật Phẩm")
      .setDescription(
        `${formatItemName(itemDef.name, itemDef.rarity)}${idBadge}\n` +
          (itemDef.description
            ? `*${itemDef.description}*`
            : "*Vật phẩm chưa có mô tả chi tiết.*")
      )
      .addFields(
        {
          name: `Số lượng của ${ownerName}`,
          value:
            itemDef.baseKg > 0
              ? `**x${quantity}** *(Tổng: **${totalCropKg}kg**)*`
              : `**x${quantity}**`,
          inline: true,
        },
        {
          name: itemDef.baseKg > 0 ? "Hệ số kg cơ bản" : "Tỉ lệ rơi (!pray)",
          value:
            itemDef.baseKg > 0 ? `**${itemDef.baseKg}kg**` : `**${dropPct}%**`,
          inline: true,
        }
      )
      .setTimestamp();

    if (itemDef.baseKg > 0) {
      if (cropRows.length === 0) {
        detailEmbed.addFields({
          name: "Phân loại theo đột biến",
          value: "*Chưa có cây nào trong kho.*",
          inline: false,
        });
      } else if (targetMutCount === null) {
        // MODE A: Gom nhóm theo số lượng đột biến đang có
        const groupsByMutCount = new Map<
          number,
          { totalQty: number; totalKg: number; maxKg: number }
        >();

        for (const c of cropRows) {
          const mutCount = extractMutationCodes(c).length;
          const qty = Number(c.quantity);
          const w = Number(c.weight_kg);
          const cur = groupsByMutCount.get(mutCount) ?? {
            totalQty: 0,
            totalKg: 0,
            maxKg: 0,
          };
          cur.totalQty += qty;
          cur.totalKg = Math.round((cur.totalKg + w * qty) * 10) / 10;
          if (w > cur.maxKg) cur.maxKg = w;
          groupsByMutCount.set(mutCount, cur);
        }

        const sortedCounts = Array.from(groupsByMutCount.keys()).sort(
          (a, b) => b - a
        );
        const groupLines = sortedCounts.map((count) => {
          const g = groupsByMutCount.get(count)!;
          const label =
            count > 0 ? `✨ **${count} đột biến**` : `🌱 **0 đột biến** (thường)`;
          return `• ${label}: **${g.totalQty} cây** *(Tổng: ${g.totalKg}kg • Max: ${g.maxKg}kg)*`;
        });

        detailEmbed.addFields({
          name: "Nhóm cây theo số đột biến đang có",
          value: joinLinesSafely(groupLines, MAX_FIELD_VALUE),
          inline: false,
        });

        const exampleCount = sortedCounts[0] ?? 0;
        detailEmbed.setFooter({
          text: `Soi chi tiết từng cây: !bag info ${itemDef.name} ${exampleCount} • Trưng bày: !showcase <ID>`,
          iconURL: message.client.user?.displayAvatarURL(),
        });
      } else {
        // MODE B: Xem chi tiết từng cây thuộc nhóm <targetMutCount> đột biến + chia trang
        const filteredCrops = cropRows.filter(
          (c) => extractMutationCodes(c).length === targetMutCount
        );

        if (filteredCrops.length === 0) {
          detailEmbed.addFields({
            name: `Nhóm ${targetMutCount} đột biến`,
            value: `*Không có cây ${itemDef.name} nào có đúng **${targetMutCount}** đột biến.*`,
            inline: false,
          });
          detailEmbed.setFooter({
            text: `Gõ !bag info ${itemDef.name} để xem các nhóm đột biến đang có`,
            iconURL: message.client.user?.displayAvatarURL(),
          });
        } else {
          const totalPages = Math.max(
            1,
            Math.ceil(filteredCrops.length / INFO_CROPS_PER_PAGE)
          );
          const page = Math.min(requestedPage, totalPages);
          const startIdx = (page - 1) * INFO_CROPS_PER_PAGE;
          const pageCrops = filteredCrops.slice(
            startIdx,
            startIdx + INFO_CROPS_PER_PAGE
          );

          const mutMap = await getMutationMap();
          const listLines = pageCrops.map((c, idx) => {
            const rank = startIdx + idx + 1;
            const w = Number(c.weight_kg);
            const mutCodes = extractMutationCodes(c);
            const mutMult = calcMutationPriceMultiplier(mutCodes, mutMap);
            const baseWeighted = calcWeightedPrice(
              baseSellPrice,
              w,
              itemDef.baseKg
            );
            const price =
              baseWeighted > 0
                ? Math.max(1, Math.round(baseWeighted * mutMult))
                : 0;
            const priceStr =
              shopInfo?.canSell && price > 0 ? ` • **${price}**đ` : "";
            const mutStr =
              mutCodes.length > 0
                ? `\n  ↳ ${formatMutationBadges(mutCodes, mutMap)}`
                : "";
            const idStr = c.display_id ? ` • ID: \`#${c.display_id}\`` : "";
            return `**${rank}.** \`${w}kg\` **(x${c.quantity})**${priceStr}${idStr}${mutStr}`;
          });

          const fieldTitle =
            totalPages > 1
              ? `Chi tiết nhóm ${targetMutCount} đột biến (Trang ${page}/${totalPages} — ${filteredCrops.length} cây)`
              : `Chi tiết nhóm ${targetMutCount} đột biến (${filteredCrops.length} cây)`;

          detailEmbed.addFields({
            name: fieldTitle,
            value: joinLinesSafely(listLines, MAX_FIELD_VALUE),
            inline: false,
          });

          detailEmbed.setFooter({
            text:
              totalPages > 1
                ? `Trang ${page}/${totalPages}: !bag info ${itemDef.name} ${targetMutCount} <1-${totalPages}> • !showcase <ID>`
                : `Quay lại tổng quan nhóm: !bag info ${itemDef.name} • !showcase <ID>`,
            iconURL: message.client.user?.displayAvatarURL(),
          });
        }
      }
    } else {
      detailEmbed.setFooter({
        text: "Dùng !showcase <ID_6_số> để cất vào tủ trưng bày",
        iconURL: message.client.user?.displayAvatarURL(),
      });
    }

    const seedRecipe = asSeedRecipe as CropRecipeInfo | null;
    const harvestRecipe = asHarvestRecipe as CropRecipeInfo | null;

    if (seedRecipe) {
      const harvestDef = await getItemByCode(seedRecipe.harvest_item_code);
      detailEmbed.addFields({
        name: "Công thức gieo trồng",
        value: `Gieo hạt này mất **${seedRecipe.grow_seconds}s** → thu hoạch **x${seedRecipe.harvest_quantity}** ${formatItemName(harvestDef?.name ?? seedRecipe.harvest_item_code, harvestDef?.rarity)}.`,
        inline: false,
      });
    } else if (harvestRecipe) {
      const seedDef = await getItemByCode(harvestRecipe.seed_item_code);
      detailEmbed.addFields({
        name: "Nguồn gốc nông sản",
        value: `Thu hoạch từ hạt giống ${formatItemName(seedDef?.name ?? harvestRecipe.seed_item_code, seedDef?.rarity)} (**x${harvestRecipe.harvest_quantity}**/ô, mất **${harvestRecipe.grow_seconds}s** lớn).`,
        inline: false,
      });
    }

    const [seedEffects, consMap] = await Promise.all([
      getSeedEffectsForItem(itemDef.code),
      getConsumableEffectsMap(),
    ]);
    if (seedEffects.length > 0) {
      detailEmbed.addFields({
        name: "✨ Hiệu ứng khi trồng trên ruộng",
        value: seedEffects.map(formatSeedEffectLine).join("\n"),
        inline: false,
      });
    }
    const consDef = consMap.get(itemDef.code);
    if (consDef) {
      detailEmbed.addFields({
        name: "🧪 Vật phẩm dùng 1 lần (!use)",
        value: `${formatConsumableEffectLine(consDef)}\nCách dùng: \`!use ${itemDef.code} <stt_ô>\``,
        inline: false,
      });
    }

    await message.reply({ embeds: [detailEmbed] });
    return;
  }

  // =========================================================================
  // NHÁNH 2: !bag [trang] [@user]
  // Hiện Tiền + Tổng kg + Top cây nhiều đột biến nhất (đánh số) + Danh sách gọn
  // =========================================================================
  const targetUser = message.mentions.users.first() ?? message.author;
  const member = message.guild?.members.cache.get(targetUser.id);
  const displayName = member?.displayName ?? targetUser.displayName;

  const argsWithoutMention = rawArgs.replace(/<@!?\d+>/g, "").trim();
  let requestedBagPage = 1;
  if (argsWithoutMention) {
    const pageMatch = argsWithoutMention.match(/^(?:trang\s+|p)?(\d+)$/i);
    if (!pageMatch) {
      await message.reply(
        `Tham số không hợp lệ (\`${argsWithoutMention}\`). Dùng \`!bag\`, \`!bag <trang>\` hoặc \`!bag info <tên>\`.`
      );
      return;
    }
    requestedBagPage = Math.max(1, Number.parseInt(pageMatch[1], 10));
  }

  const [
    userBalance,
    { data: itemsData, error: itemErr },
    { data: cropsData, error: cropErr },
  ] = await Promise.all([
    getUserBalance(targetUser.id),
    supabase
      .from("discord_user_items")
      .select("item_code, quantity, display_id")
      .eq("discord_id", targetUser.id)
      .gt("quantity", 0),
    supabase
      .from("discord_user_crops")
      .select("item_code, weight_kg, mutation, mutations, quantity, display_id")
      .eq("discord_id", targetUser.id)
      .gt("quantity", 0),
  ]);

  if (itemErr || cropErr) {
    console.error("Lỗi truy vấn kho đồ:", itemErr ?? cropErr);
    await message.reply("Có lỗi khi mở kho đồ, thử lại sau nhé.");
    return;
  }

  const normalRows = (itemsData ?? []) as UserItemRow[];
  const cropRows = (cropsData ?? []) as UserCropRow[];

  let grandTotalKg = 0;
  let grandTotalCrops = 0;

  const groupedCrops = new Map<
    string,
    {
      totalQty: number;
      totalKg: number;
      maxKg: number;
      maxMutCount: number;
      singleId?: string | null;
    }
  >();

  for (const r of cropRows) {
    const qty = Number(r.quantity);
    const w = Number(r.weight_kg);
    const mutCount = extractMutationCodes(r).length;

    grandTotalCrops += qty;
    grandTotalKg = Math.round((grandTotalKg + w * qty) * 10) / 10;

    const cur = groupedCrops.get(r.item_code) ?? {
      totalQty: 0,
      totalKg: 0,
      maxKg: 0,
      maxMutCount: 0,
      singleId: r.display_id,
    };
    cur.totalQty += qty;
    cur.totalKg = Math.round((cur.totalKg + w * qty) * 10) / 10;
    if (w > cur.maxKg) cur.maxKg = w;
    if (mutCount > cur.maxMutCount) cur.maxMutCount = mutCount;
    if (cur.totalQty > 1) cur.singleId = null;
    groupedCrops.set(r.item_code, cur);
  }

  // Top cây có nhiều đột biến nhất (đánh số 1, 2, 3...)
  const mutatedCropsSorted = cropRows
    .map((r) => ({
      row: r,
      mutCodes: extractMutationCodes(r),
    }))
    .filter((entry) => entry.mutCodes.length > 0)
    .sort((a, b) => {
      if (b.mutCodes.length !== a.mutCodes.length) {
        return b.mutCodes.length - a.mutCodes.length;
      }
      return Number(b.row.weight_kg) - Number(a.row.weight_kg);
    })
    .slice(0, TOP_MUTATED_LIMIT);

  const mutMap = await getMutationMap();
  const topMutLines = await Promise.all(
    mutatedCropsSorted.map(async (entry, idx) => {
      const def = await getItemByCode(entry.row.item_code);
      const name = def?.name ?? entry.row.item_code;
      const idStr = entry.row.display_id ? ` \`#${entry.row.display_id}\`` : "";
      const previewBadges = formatMutationBadges(
        entry.mutCodes.slice(0, 4),
        mutMap
      );
      const extraCount = entry.mutCodes.length - 4;
      const extraTag = extraCount > 0 ? ` *(+${extraCount})*` : "";
      return `**${idx + 1}.** **${name}** — **${entry.mutCodes.length} đột biến** • \`${entry.row.weight_kg}kg\`${idStr}\n  ↳ ${previewBadges}${extraTag}`;
    })
  );

  const allCodes = Array.from(
    new Set([
      ...normalRows.map((r) => r.item_code),
      ...Array.from(groupedCrops.keys()),
    ])
  ).sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true, sensitivity: "base" })
  );

  const normalMap = new Map(normalRows.map((r) => [r.item_code, r]));
  const totalBagPages = Math.max(
    1,
    Math.ceil(allCodes.length / BAG_ITEMS_PER_PAGE)
  );
  const currentBagPage = Math.min(requestedBagPage, totalBagPages);

  const summaryHeader =
    `💰 **Tiền hiện có:** **${userBalance.toLocaleString("vi-VN")}** điểm\n` +
    `⚖️ **Tổng khối lượng nông sản:** **${grandTotalKg}kg** *(**${grandTotalCrops}** cây)*`;

  const embed = new EmbedBuilder()
    .setColor(0x38bdf8)
    .setAuthor({
      name:
        totalBagPages > 1
          ? `Kho Đồ — ${displayName} (Trang ${currentBagPage}/${totalBagPages})`
          : `Kho Đồ — ${displayName}`,
      iconURL: targetUser.displayAvatarURL({ size: 128 }),
    })
    .setDescription(summaryHeader)
    .setFooter({
      text:
        totalBagPages > 1
          ? `Trang ${currentBagPage}/${totalBagPages} (!bag <1-${totalBagPages}>) • Gom theo đột biến: !bag info <tên cây>`
          : "Gom theo đột biến: !bag info <tên cây> • Trưng bày: !showcase <ID>",
      iconURL: message.client.user?.displayAvatarURL(),
    })
    .setTimestamp();

  if (topMutLines.length > 0) {
    embed.addFields({
      name: `✨ Top Cây Nhiều Đột Biến Nhất (${topMutLines.length})`,
      value: joinLinesSafely(topMutLines, MAX_FIELD_VALUE),
      inline: false,
    });
  }

  if (allCodes.length === 0) {
    embed.addFields({
      name: "Vật phẩm & Nông sản",
      value: "*Kho đồ hiện đang trống. Hãy thử `!pray` để cầu cơ duyên nhận vật phẩm!*",
      inline: false,
    });
  } else {
    const startIdx = (currentBagPage - 1) * BAG_ITEMS_PER_PAGE;
    const pageCodes = allCodes.slice(startIdx, startIdx + BAG_ITEMS_PER_PAGE);

    const itemLines = await Promise.all(
      pageCodes.map(async (code) => {
        const def = await getItemByCode(code);
        const name = def ? def.name : code;
        const dot = getRarityDot(def?.rarity);
        const cropGroup = groupedCrops.get(code);

        if (cropGroup) {
          const singleTag = cropGroup.singleId ? ` \`#${cropGroup.singleId}\`` : "";
          const maxMutTag =
            cropGroup.maxMutCount > 0
              ? ` • Max **${cropGroup.maxMutCount}** ĐB`
              : "";
          return `${dot} \`x${cropGroup.totalQty}\` **${name}** — **${cropGroup.totalKg}kg**${maxMutTag}${singleTag}`;
        }
        const norm = normalMap.get(code);
        const qty = norm?.quantity ?? 0;
        const idTag = norm?.display_id ? ` \`#${norm.display_id}\`` : "";
        return `${dot} \`x${qty}\` **${name}**${idTag}`;
      })
    );

    embed.addFields({
      name:
        totalBagPages > 1
          ? `Danh sách trong kho (Trang ${currentBagPage}/${totalBagPages})`
          : "Danh sách trong kho",
      value: joinLinesSafely(itemLines, MAX_FIELD_VALUE),
      inline: false,
    });
  }

  await message.reply({ embeds: [embed] });
}
