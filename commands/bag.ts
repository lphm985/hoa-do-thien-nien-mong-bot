import { EmbedBuilder, type Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import {
  calcWeightedPrice,
  findItemByCodeOrName,
  formatItemName,
  getItemByCode,
  getRarityEmbedColor,
} from "../items.js";
import { getShopSnapshot } from "../shopPricing.js";
import {
  calcMutationPriceMultiplier,
  extractMutationCodes,
  formatMutationBadges,
  getMutationMap,
} from "../mutations.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "bag",
  aliases: ["inv"],
  command: "!bag [@user | info <tên_hoặc_mã> [@user]]",
  description:
    "Xem bảng kho đồ gọn hoặc xem chi tiết từng mức kg kèm ID 6 số qua !bag info <tên>.",
};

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

const RARITY_DOT_MAP: Record<string, string> = {
  "thường": "⚪",
  "quý": "🟢",
  "hiếm": "🟢",
  "tinh anh": "🔵",
  "sử thi": "🟣",
  "huyền thoại": "🟡",
  "truyền thuyết": "🟡",
  "thần thoại": "🔴",
};

function getDot(rarity?: string | null): string {
  const key = (rarity ?? "thường").trim().toLowerCase();
  return RARITY_DOT_MAP[key] ?? "⚪";
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!(bag|inv)\b/i, "")
    .trim();

  // Nhánh 1: Xem chi tiết vật phẩm (!bag info <tên_hoặc_mã> [@user])
  const infoMatch = rawArgs.match(/^info(?:\s+(.+))?$/i);
  if (infoMatch) {
    const mentionedUser = message.mentions.users.first();
    const ownerUser = mentionedUser ?? message.author;
    const ownerMember = message.guild?.members.cache.get(ownerUser.id);
    const ownerName = ownerMember?.displayName ?? ownerUser.displayName;

    const itemQuery = (infoMatch[1] ?? "")
      .replace(/<@!?\d+>/g, "")
      .trim();

    if (!itemQuery) {
      await message.reply(
        "Bạn chưa nhập tên hoặc mã vật phẩm! Ví dụ: `!bag info Thanh Thủy hoa`."
      );
      return;
    }

    const itemDef = await findItemByCodeOrName(itemQuery);
    if (!itemDef) {
      await message.reply(
        `Không tìm thấy vật phẩm nào khớp với \`${itemQuery}\`.`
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
          value: `**x${quantity}**`,
          inline: true,
        },
        {
          name: itemDef.baseKg > 0 ? "Hệ số kg cơ bản" : "Tỉ lệ rơi (!pray)",
          value:
            itemDef.baseKg > 0 ? `**${itemDef.baseKg}kg**` : `**${dropPct}%**`,
          inline: true,
        }
      )
      .setFooter({
        text: "Dùng !showcase <ID_6_số> để cất vào tủ trưng bày",
        iconURL: message.client.user?.displayAvatarURL(),
      })
      .setTimestamp();

    if (itemDef.baseKg > 0) {
      if (cropRows.length === 0) {
        detailEmbed.addFields({
          name: "Danh sách từng cây đang giữ",
          value: "*Chưa có cây nào trong kho.*",
          inline: false,
        });
      } else {
        const mutMap = await getMutationMap();
        const listLines = cropRows.map((c) => {
          const w = Number(c.weight_kg);
          const mutCodes = extractMutationCodes(c);
          const mutMult = calcMutationPriceMultiplier(mutCodes, mutMap);
          const baseWeighted = calcWeightedPrice(baseSellPrice, w, itemDef.baseKg);
          const price = baseWeighted > 0 ? Math.max(1, Math.round(baseWeighted * mutMult)) : 0;
          const priceStr =
            shopInfo?.canSell && price > 0 ? ` • **${price}**đ` : "";
          const mutStr =
            mutCodes.length > 0 ? ` • ${formatMutationBadges(mutCodes, mutMap)}` : "";
          const idStr = c.display_id ? ` • ID: \`#${c.display_id}\`` : "";
          return `• \`${w}kg\`${mutStr} **(x${c.quantity})**${priceStr}${idStr}`;
        });
        detailEmbed.addFields({
          name: `Danh sách từng cây đang giữ (${cropRows.length} mức kg)`,
          value: listLines.join("\n").slice(0, 1020),
          inline: false,
        });
      }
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

    await message.reply({ embeds: [detailEmbed] });
    return;
  }

  // Nhánh 2: Xem bảng kho đồ gọn (!bag [@user])
  const targetUser = message.mentions.users.first() ?? message.author;
  const member = message.guild?.members.cache.get(targetUser.id);
  const displayName = member?.displayName ?? targetUser.displayName;

  const [{ data: itemsData, error: itemErr }, { data: cropsData, error: cropErr }] =
    await Promise.all([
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

  const groupedCrops = new Map<
    string,
    {
      totalQty: number;
      totalKg: number;
      maxKg: number;
      variantCount: number;
      singleId?: string | null;
      mutations: Set<string>;
    }
  >();

  for (const r of cropRows) {
    const qty = Number(r.quantity);
    const w = Number(r.weight_kg);
    const cur = groupedCrops.get(r.item_code) ?? {
      totalQty: 0,
      totalKg: 0,
      maxKg: 0,
      variantCount: 0,
      singleId: r.display_id,
      mutations: new Set<string>(),
    };
    cur.totalQty += qty;
    cur.totalKg = Math.round((cur.totalKg + w * qty) * 10) / 10;
    if (w > cur.maxKg) cur.maxKg = w;
    cur.variantCount += 1;
    if (cur.variantCount > 1) cur.singleId = null;
    for (const m of extractMutationCodes(r)) {
      cur.mutations.add(m);
    }
    groupedCrops.set(r.item_code, cur);
  }

  const allCodes = Array.from(
    new Set([
      ...normalRows.map((r) => r.item_code),
      ...Array.from(groupedCrops.keys()),
    ])
  ).sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true, sensitivity: "base" })
  );

  const normalMap = new Map(normalRows.map((r) => [r.item_code, r]));

  const embed = new EmbedBuilder()
    .setColor(0x38bdf8)
    .setAuthor({
      name: `Kho Đồ — ${displayName}`,
      iconURL: targetUser.displayAvatarURL({ size: 128 }),
    })
    .setFooter({
      text: "Xem ID 6 số từng cây: !bag info <tên cây> • Trưng bày: !showcase <ID>",
      iconURL: message.client.user?.displayAvatarURL(),
    })
    .setTimestamp();

  if (allCodes.length === 0) {
    embed.setDescription(
      "Kho đồ hiện đang trống. Hãy thử `!pray` để cầu cơ duyên nhận vật phẩm!"
    );
  } else {
    const mutMap = await getMutationMap();
    const lines = await Promise.all(
      allCodes.map(async (code) => {
        const def = await getItemByCode(code);
        const name = def ? def.name : code;
        const dot = getDot(def?.rarity);
        const cropGroup = groupedCrops.get(code);

        if (cropGroup) {
          const singleTag = cropGroup.singleId ? ` \`#${cropGroup.singleId}\`` : "";
          const mutTag =
            cropGroup.mutations.size > 0
              ? ` • ${formatMutationBadges(Array.from(cropGroup.mutations), mutMap)}`
              : "";
          return `${dot} \`x${cropGroup.totalQty}\` **${name}** — **${cropGroup.totalKg}kg** *(Max: ${cropGroup.maxKg}kg)*${mutTag}${singleTag}`;
        }
        const norm = normalMap.get(code);
        const qty = norm?.quantity ?? 0;
        const idTag = norm?.display_id ? ` \`#${norm.display_id}\`` : "";
        return `${dot} \`x${qty}\` **${name}**${idTag}`;
      })
    );

    embed.setDescription(lines.join("\n"));
  }

  await message.reply({ embeds: [embed] });
}
