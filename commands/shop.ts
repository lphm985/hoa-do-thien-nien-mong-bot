import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  StringSelectMenuBuilder,
  type Message,
} from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import {
  findItemByCodeOrName,
  formatItemName,
  getItemByCode,
} from "../items.js";
import { getGachaPackCodeSet, handlePackShopCommand } from "../packShop.js";
import { getShopSnapshot } from "../shopPricing.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "shop",
  aliases: ["cuahang", "ch"],
  command:
    "!shop [tui | biendong | mua | ban | hat | nongsan | <tên_item>] • !shop buy <item> [sl] • !shop sell <item|#ID> [sl|all]",
  description:
    "Xem cửa hàng nông sản/hạt giống, lọc theo danh mục hoặc biến động giá, mua và bán vật phẩm.",
};

type ShopFilterMode =
  | "all"
  | "fluctuating"
  | "buyable"
  | "sellable"
  | "seeds"
  | "crops";

type MergedShopEntry = {
  code: string;
  name: string;
  rarity: string;
  description: string;
  baseKg: number;
  canBuy: boolean;
  buyPrice: number;
  canSell: boolean;
  sellPrice: number;
  changePercent: number;
  isSeed: boolean;
  isCrop: boolean;
};

type UserCropRow = {
  id?: string | number;
  discord_id: string;
  item_code: string;
  weight_kg: number;
  mutation?: string | null;
  quantity: number;
  display_id?: string | null;
  is_locked?: boolean | null;
  in_showcase?: boolean | null;
};

const ITEMS_PER_PAGE = 8;

const FILTER_LABELS: Record<ShopFilterMode, string> = {
  all: "Tất cả vật phẩm",
  fluctuating: "Đang biến động giá",
  buyable: "Có thể mua",
  sellable: "Có thể bán",
  seeds: "Hạt giống",
  crops: "Nông sản",
};

function normalizeText(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .trim();
}

function formatSeconds(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${mins}p ${rem}s` : `${mins} phút`;
}

async function getUserPoints(discordId: string): Promise<number> {
  const { data } = await supabase
    .from("discord_pray_stats")
    .select("pray_points")
    .eq("discord_id", discordId)
    .maybeSingle();
  return Number(data?.pray_points ?? 0);
}

async function updateUserPoints(
  discordId: string,
  newPoints: number
): Promise<boolean> {
  const { error } = await supabase.from("discord_pray_stats").upsert(
    {
      discord_id: discordId,
      pray_points: Math.max(0, Math.round(newPoints)),
    },
    { onConflict: "discord_id" }
  );
  return !error;
}

async function loadRegularShopEntries(): Promise<{
  entries: MergedShopEntry[];
  cycleSeconds: number;
}> {
  const [
    snapshot,
    packCodeSet,
    { data: itemsData },
    { data: recipesData },
  ] = await Promise.all([
    getShopSnapshot(),
    getGachaPackCodeSet(),
    supabase
      .from("discord_items")
      .select(
        "code, name, rarity, description, base_kg, base_price, base_sell_price, shop_buy_enabled, shop_sell_enabled"
      ),
    supabase
      .from("discord_crop_recipes")
      .select("seed_item_code, harvest_item_code"),
  ]);

  const itemMetaMap = new Map((itemsData ?? []).map((i) => [i.code, i]));
  const seedCodeSet = new Set(
    (recipesData ?? []).map((r) => String(r.seed_item_code))
  );
  const harvestCodeSet = new Set(
    (recipesData ?? []).map((r) => String(r.harvest_item_code))
  );

  const entries: MergedShopEntry[] = [];

  for (const s of snapshot.items) {
    // Lọc bỏ toàn bộ Túi Hạt Gacha khỏi shop thường (đã có nhánh !shop tui riêng)
    if (packCodeSet.has(s.code)) continue;
    if (!s.canBuy && !s.canSell) continue;

    const meta = itemMetaMap.get(s.code);
    const baseKg = Number(meta?.base_kg ?? 0);

    entries.push({
      code: s.code,
      name: meta?.name ?? s.code,
      rarity: meta?.rarity ?? "Thường",
      description: meta?.description ?? "",
      baseKg,
      canBuy: Boolean(s.canBuy) && Number(s.buyPrice) > 0,
      buyPrice: Math.max(0, Number(s.buyPrice ?? 0)),
      canSell: Boolean(s.canSell) && Number(s.sellPrice) > 0,
      sellPrice: Math.max(0, Number(s.sellPrice ?? 0)),
      changePercent: Number(s.changePercent ?? 0),
      isSeed: seedCodeSet.has(s.code),
      isCrop: harvestCodeSet.has(s.code) || baseKg > 0,
    });
  }

  return {
    entries,
    cycleSeconds: Number(snapshot.config?.cycleSeconds ?? 3600),
  };
}

function applyShopFilter(
  entries: MergedShopEntry[],
  mode: ShopFilterMode,
  keyword: string
): MergedShopEntry[] {
  let list = entries;

  switch (mode) {
    case "fluctuating":
      list = list.filter((e) => e.changePercent !== 0);
      break;
    case "buyable":
      list = list.filter((e) => e.canBuy);
      break;
    case "sellable":
      list = list.filter((e) => e.canSell);
      break;
    case "seeds":
      list = list.filter((e) => e.isSeed);
      break;
    case "crops":
      list = list.filter((e) => e.isCrop);
      break;
    case "all":
    default:
      break;
  }

  if (keyword.trim()) {
    const q = normalizeText(keyword);
    list = list.filter(
      (e) =>
        normalizeText(e.name).includes(q) || normalizeText(e.code).includes(q)
    );
  }

  return list;
}

async function buyItemForUser(
  discordId: string,
  itemCode: string,
  qty: number
): Promise<{
  ok: boolean;
  message: string;
  remainingPoints?: number;
}> {
  const safeQty = Math.max(1, Math.min(999, Math.floor(qty)));

  // Tìm giá từ snapshot trước; nếu là Túi Hạt đã lọc thì lấy từ discord_items
  const snapshot = await getShopSnapshot();
  const snapItem = snapshot.items.find((i) => i.code === itemCode);
  const itemDef = await getItemByCode(itemCode);

  if (!itemDef) {
    return { ok: false, message: `Không tìm thấy vật phẩm \`${itemCode}\`.` };
  }

  const canBuy = snapItem
    ? Boolean(snapItem.canBuy)
    : itemDef.shop_buy_enabled !== false;
  const unitPrice = snapItem
    ? Number(snapItem.buyPrice ?? 0)
    : Number(itemDef.base_price ?? 0);

  if (!canBuy || unitPrice <= 0) {
    return {
      ok: false,
      message: `${formatItemName(itemDef.name, itemDef.rarity)} hiện không mở bán trong cửa hàng.`,
    };
  }

  const totalCost = unitPrice * safeQty;
  const curPoints = await getUserPoints(discordId);

  if (curPoints < totalCost) {
    return {
      ok: false,
      message: `Bạn không đủ điểm (cần **${totalCost}** điểm, hiện có **${curPoints}** điểm).`,
    };
  }

  const deducted = await updateUserPoints(discordId, curPoints - totalCost);
  if (!deducted) {
    return { ok: false, message: "Có lỗi khi trừ điểm, vui lòng thử lại." };
  }

  const baseKg = Number(itemDef.base_kg ?? 0);
  const nowIso = new Date().toISOString();

  if (baseKg > 0) {
    for (let i = 0; i < safeQty; i++) {
      const { data: existingCrop } = await supabase
        .from("discord_user_crops")
        .select("id, quantity")
        .eq("discord_id", discordId)
        .eq("item_code", itemCode)
        .eq("weight_kg", baseKg)
        .eq("mutation", "")
        .maybeSingle();

      if (existingCrop) {
        await supabase
          .from("discord_user_crops")
          .update({
            quantity: Number(existingCrop.quantity) + 1,
            updated_at: nowIso,
          })
          .eq("id", existingCrop.id);
      } else {
        await supabase.from("discord_user_crops").insert({
          discord_id: discordId,
          item_code: itemCode,
          weight_kg: baseKg,
          mutation: "",
          quantity: 1,
          updated_at: nowIso,
        });
      }
    }
  } else {
    const { data: existingItem } = await supabase
      .from("discord_user_items")
      .select("quantity")
      .eq("discord_id", discordId)
      .eq("item_code", itemCode)
      .maybeSingle();

    if (existingItem) {
      await supabase
        .from("discord_user_items")
        .update({
          quantity: Number(existingItem.quantity) + safeQty,
          updated_at: nowIso,
        })
        .eq("discord_id", discordId)
        .eq("item_code", itemCode);
    } else {
      await supabase.from("discord_user_items").insert({
        discord_id: discordId,
        item_code: itemCode,
        quantity: safeQty,
        updated_at: nowIso,
      });
    }
  }

  const packSet = await getGachaPackCodeSet();
  const extraHint = packSet.has(itemCode)
    ? `\nGõ \`!open ${itemCode} ${safeQty}\` để mở túi ngay nhé!`
    : "";

  const remainingPoints = curPoints - totalCost;
  return {
    ok: true,
    remainingPoints,
    message:
      `✅ Mua thành công \`x${safeQty}\` ${formatItemName(itemDef.name, itemDef.rarity)} ` +
      `với giá **${totalCost}** điểm (còn lại **${remainingPoints}** điểm).${extraHint}`,
  };
}

async function handleBuyCommand(message: Message, rawBuyArgs: string): Promise<void> {
  if (!rawBuyArgs) {
    await message.reply(
      "Nhập tên hoặc mã vật phẩm cần mua! Ví dụ: `!shop buy hat_cai 5`."
    );
    return;
  }

  let itemQuery = rawBuyArgs;
  let qty = 1;

  const trailingMatch = rawBuyArgs.match(/^(.+?)\s+x?(\d+)$/i);
  if (trailingMatch) {
    itemQuery = trailingMatch[1].trim();
    qty = Math.max(1, Number.parseInt(trailingMatch[2], 10) || 1);
  }

  const found = await findItemByCodeOrName(itemQuery);
  if (!found) {
    await message.reply(
      `Không tìm thấy vật phẩm nào khớp với \`${itemQuery}\`.`
    );
    return;
  }

  const result = await buyItemForUser(message.author.id, found.code, qty);
  await message.reply(result.message);
}

async function handleSellCommand(
  message: Message,
  rawSellArgs: string
): Promise<void> {
  if (!rawSellArgs) {
    await message.reply(
      "Nhập tên/mã vật phẩm hoặc `#ID` nông sản cần bán! Ví dụ: `!shop sell cai_xanh all` hoặc `!shop sell #123456`."
    );
    return;
  }

  const snapshot = await getShopSnapshot();
  const snapMap = new Map(snapshot.items.map((s) => [s.code, s]));

  // Trường hợp 1: Bán trực tiếp 1 cây nông sản theo #ID 6 số (!shop sell #123456)
  const idMatch = rawSellArgs.match(/^#?(\d{6})$/);
  if (idMatch) {
    const displayId = idMatch[1];
    const { data: cropRows } = await supabase
      .from("discord_user_crops")
      .select("*")
      .eq("discord_id", message.author.id)
      .eq("display_id", displayId)
      .gt("quantity", 0);

    const crop = (cropRows ?? [])[0] as UserCropRow | undefined;
    if (!crop) {
      await message.reply(
        `Không tìm thấy nông sản có mã \`#${displayId}\` trong kho của bạn.`
      );
      return;
    }

    if (crop.is_locked || crop.in_showcase) {
      await message.reply(
        `🔒 Nông sản \`#${displayId}\` đang được trưng bày trong **Tủ Trưng Bày** nên không thể bán! Hãy gỡ khỏi tủ bằng \`!showcase go ${displayId}\` trước.`
      );
      return;
    }

    const itemDef = await getItemByCode(crop.item_code);
    const snap = snapMap.get(crop.item_code);
    const canSell = snap
      ? Boolean(snap.canSell)
      : itemDef?.shop_sell_enabled !== false;
    const baseSellPrice = snap
      ? Number(snap.sellPrice ?? 0)
      : Number(itemDef?.base_sell_price ?? 0);
    const baseKg = Math.max(0.1, Number(itemDef?.base_kg ?? 1));

    if (!canSell || baseSellPrice <= 0) {
      await message.reply("Cửa hàng hiện không thu mua nông sản này.");
      return;
    }

    const weightKg = Number(crop.weight_kg ?? baseKg);
    const earned = Math.max(
      1,
      Math.round(baseSellPrice * (weightKg / baseKg))
    );

    if (Number(crop.quantity) <= 1) {
      await supabase.from("discord_user_crops").delete().eq("id", crop.id);
    } else {
      await supabase
        .from("discord_user_crops")
        .update({
          quantity: Number(crop.quantity) - 1,
          updated_at: new Date().toISOString(),
        })
        .eq("id", crop.id);
    }

    const curPoints = await getUserPoints(message.author.id);
    const newPoints = curPoints + earned;
    await updateUserPoints(message.author.id, newPoints);

    await message.reply(
      `💰 Đã bán \`${weightKg}kg\` ${formatItemName(itemDef?.name ?? crop.item_code, itemDef?.rarity)} (\`#${displayId}\`) ` +
        `nhận **+${earned}** điểm (tổng điểm: **${newPoints}**).`
    );
    return;
  }

  // Trường hợp 2: Bán theo tên/mã vật phẩm (!shop sell <item> [số_lượng | all])
  let itemQuery = rawSellArgs;
  let sellAll = false;
  let targetQty = 1;

  const allMatch = rawSellArgs.match(/^(.+?)\s+(all|tatca|het)$/i);
  if (allMatch) {
    itemQuery = allMatch[1].trim();
    sellAll = true;
  } else {
    const qtyMatch = rawSellArgs.match(/^(.+?)\s+x?(\d+)$/i);
    if (qtyMatch) {
      itemQuery = qtyMatch[1].trim();
      targetQty = Math.max(1, Number.parseInt(qtyMatch[2], 10) || 1);
    }
  }

  const found = await findItemByCodeOrName(itemQuery);
  if (!found) {
    await message.reply(
      `Không tìm thấy vật phẩm nào khớp với \`${itemQuery}\`.`
    );
    return;
  }

  const snap = snapMap.get(found.code);
  const canSell = snap
    ? Boolean(snap.canSell)
    : found.shop_sell_enabled !== false;
  const sellPrice = snap
    ? Number(snap.sellPrice ?? 0)
    : Number(found.base_sell_price ?? 0);

  if (!canSell || sellPrice <= 0) {
    await message.reply(
      `${formatItemName(found.name, found.rarity)} hiện không thể bán cho cửa hàng.`
    );
    return;
  }

  const baseKg = Number(found.base_kg ?? 0);

  // 2A. Bán nông sản theo cân nặng (discord_user_crops)
  if (baseKg > 0) {
    const { data: cropRows } = await supabase
      .from("discord_user_crops")
      .select("*")
      .eq("discord_id", message.author.id)
      .eq("item_code", found.code)
      .gt("quantity", 0)
      .order("weight_kg", { ascending: true });

    const allCrops = (cropRows ?? []) as UserCropRow[];
    const unlockedCrops = allCrops.filter(
      (c) => !c.is_locked && !c.in_showcase
    );

    if (unlockedCrops.length === 0) {
      const lockedCount = allCrops.length;
      if (lockedCount > 0) {
        await message.reply(
          `🔒 Toàn bộ ${formatItemName(found.name, found.rarity)} của bạn đều đang nằm trong **Tủ Trưng Bày** nên không thể bán!`
        );
      } else {
        await message.reply(
          `Bạn không có ${formatItemName(found.name, found.rarity)} nào trong kho.`
        );
      }
      return;
    }

    const totalAvailable = unlockedCrops.reduce(
      (s, c) => s + Number(c.quantity),
      0
    );
    const qtyToSell = sellAll
      ? totalAvailable
      : Math.min(targetQty, totalAvailable);

    let remainingToSell = qtyToSell;
    let totalEarned = 0;
    let totalKgSold = 0;

    for (const crop of unlockedCrops) {
      if (remainingToSell <= 0) break;
      const rowQty = Number(crop.quantity);
      const take = Math.min(rowQty, remainingToSell);
      const wKg = Number(crop.weight_kg ?? baseKg);
      const unitEarned = Math.max(1, Math.round(sellPrice * (wKg / baseKg)));

      totalEarned += unitEarned * take;
      totalKgSold += wKg * take;
      remainingToSell -= take;

      if (rowQty - take <= 0) {
        await supabase.from("discord_user_crops").delete().eq("id", crop.id);
      } else {
        await supabase
          .from("discord_user_crops")
          .update({
            quantity: rowQty - take,
            updated_at: new Date().toISOString(),
          })
          .eq("id", crop.id);
      }
    }

    const curPoints = await getUserPoints(message.author.id);
    const newPoints = curPoints + totalEarned;
    await updateUserPoints(message.author.id, newPoints);

    const roundedKg = Math.round(totalKgSold * 10) / 10;
    await message.reply(
      `💰 Đã bán \`x${qtyToSell}\` ${formatItemName(found.name, found.rarity)} (tổng \`${roundedKg}kg\`) ` +
        `nhận **+${totalEarned}** điểm (tổng điểm: **${newPoints}**).`
    );
    return;
  }

  // 2B. Bán vật phẩm xếp chồng (discord_user_items)
  const { data: invRow } = await supabase
    .from("discord_user_items")
    .select("quantity")
    .eq("discord_id", message.author.id)
    .eq("item_code", found.code)
    .maybeSingle();

  const ownedQty = Number(invRow?.quantity ?? 0);
  if (ownedQty <= 0) {
    await message.reply(
      `Bạn không có ${formatItemName(found.name, found.rarity)} nào trong kho.`
    );
    return;
  }

  const qtyToSell = sellAll ? ownedQty : Math.min(targetQty, ownedQty);
  const totalEarned = sellPrice * qtyToSell;
  const remaining = ownedQty - qtyToSell;

  if (remaining <= 0) {
    await supabase
      .from("discord_user_items")
      .delete()
      .eq("discord_id", message.author.id)
      .eq("item_code", found.code);
  } else {
    await supabase
      .from("discord_user_items")
      .update({
        quantity: remaining,
        updated_at: new Date().toISOString(),
      })
      .eq("discord_id", message.author.id)
      .eq("item_code", found.code);
  }

  const curPoints = await getUserPoints(message.author.id);
  const newPoints = curPoints + totalEarned;
  await updateUserPoints(message.author.id, newPoints);

  await message.reply(
    `💰 Đã bán \`x${qtyToSell}\` ${formatItemName(found.name, found.rarity)} ` +
      `nhận **+${totalEarned}** điểm (còn trong kho: **x${remaining}**, tổng điểm: **${newPoints}**).`
  );
}

function buildShopRender(params: {
  entries: MergedShopEntry[];
  mode: ShopFilterMode;
  keyword: string;
  page: number;
  userPoints: number;
  cycleSeconds: number;
  messageId: string;
  botAvatarUrl?: string;
}) {
  const filtered = applyShopFilter(params.entries, params.mode, params.keyword);
  const totalPages = Math.max(1, Math.ceil(filtered.length / ITEMS_PER_PAGE));
  const safePage = Math.max(0, Math.min(totalPages - 1, params.page));
  const pageItems = filtered.slice(
    safePage * ITEMS_PER_PAGE,
    (safePage + 1) * ITEMS_PER_PAGE
  );

  const filterBadge = params.keyword
    ? `Lọc: **${FILTER_LABELS[params.mode]}** • Từ khóa: \`${params.keyword}\``
    : `Bộ lọc: **${FILTER_LABELS[params.mode]}**`;

  const embed = new EmbedBuilder()
    .setColor(0x10b981)
    .setTitle("🏪 Cửa Hàng Hoạ Đồ — Nông Sản & Hạt Giống")
    .setDescription(
      `Điểm hiện có: **${params.userPoints}** điểm • Chu kỳ đổi giá: **${formatSeconds(params.cycleSeconds)}**\n` +
        `${filterBadge} (${filtered.length} mặt hàng)\n` +
        `*Muốn mua Túi Hạt Gacha? Gõ \`!shop tui\` hoặc chọn ở menu lọc bên dưới.*`
    )
    .setFooter({
      text: `Trang ${safePage + 1}/${totalPages} • !shop buy <mã> [sl] • !shop sell <mã|#ID> [sl|all]`,
      iconURL: params.botAvatarUrl,
    })
    .setTimestamp();

  if (pageItems.length === 0) {
    embed.addFields({
      name: "Không có mặt hàng phù hợp",
      value:
        "Thử đổi bộ lọc khác ở menu bên dưới hoặc gõ `!shop` để xem toàn bộ cửa hàng.",
      inline: false,
    });
  } else {
    for (const item of pageItems) {
      const deltaBadge =
        item.changePercent > 0
          ? ` 📈 **+${item.changePercent}%**`
          : item.changePercent < 0
            ? ` 📉 **${item.changePercent}%**`
            : "";

      const kgTag = item.baseKg > 0 ? ` / ${item.baseKg}kg` : "";
      const buyText = item.canBuy ? `Mua: **${item.buyPrice}**đ` : "Mua: *Đóng*";
      const sellText = item.canSell
        ? `Bán: **${item.sellPrice}**đ${kgTag}`
        : "Bán: *Đóng*";

      embed.addFields({
        name: `${formatItemName(item.name, item.rarity)} (\`${item.code}\`)${deltaBadge}`,
        value:
          `${buyText}  |  ${sellText}` +
          (item.description ? `\n*${item.description}*` : ""),
        inline: false,
      });
    }
  }

  const components: ActionRowBuilder<
    StringSelectMenuBuilder | ButtonBuilder
  >[] = [];

  // Hàng 1: Menu bộ lọc danh mục & chuyển nhanh sang Shop Túi Hạt
  const filterMenu = new StringSelectMenuBuilder()
    .setCustomId(`shop_filter_${params.messageId}`)
    .setPlaceholder(`🔍 Bộ lọc: ${FILTER_LABELS[params.mode]}`)
    .addOptions([
      {
        label: "Tất cả vật phẩm",
        description: "Hiển thị toàn bộ hạt giống & nông sản đang mở giao dịch",
        value: "all",
        default: params.mode === "all",
      },
      {
        label: "📈 Đang biến động giá",
        description: "Lọc các vật phẩm đang tăng hoặc giảm giá trong chu kỳ",
        value: "fluctuating",
        default: params.mode === "fluctuating",
      },
      {
        label: "🛒 Có thể mua",
        description: "Chỉ hiện vật phẩm cửa hàng đang mở bán",
        value: "buyable",
        default: params.mode === "buyable",
      },
      {
        label: "💰 Có thể bán",
        description: "Chỉ hiện nông sản/vật phẩm cửa hàng thu mua",
        value: "sellable",
        default: params.mode === "sellable",
      },
      {
        label: "🌱 Hạt giống",
        description: "Lọc các loại hạt giống gieo trồng",
        value: "seeds",
        default: params.mode === "seeds",
      },
      {
        label: "🌾 Nông sản",
        description: "Lọc các loại nông sản thu hoạch",
        value: "crops",
        default: params.mode === "crops",
      },
      {
        label: "🎒 Mở Shop Túi Hạt Gacha (!shop tui)",
        description: "Chuyển sang gian hàng bán các loại Túi Hạt Gacha",
        value: "goto_packs",
      },
    ]);

  components.push(
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(filterMenu)
  );

  // Hàng 2: Menu mua nhanh x1 cho các item có thể mua ở trang hiện tại
  const buyableOnPage = pageItems.filter((i) => i.canBuy);
  if (buyableOnPage.length > 0) {
    const quickBuyMenu = new StringSelectMenuBuilder()
      .setCustomId(`shop_qbuy_${params.messageId}`)
      .setPlaceholder("⚡ Mua nhanh x1 vật phẩm ở trang này...")
      .addOptions(
        buyableOnPage.slice(0, 25).map((item) => ({
          label: `Mua x1 ${item.name} (${item.buyPrice}đ)`,
          description: `Mã: ${item.code} • Độ hiếm: ${item.rarity}`,
          value: item.code,
        }))
      );

    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(quickBuyMenu)
    );
  }

  // Hàng 3: Nút chuyển trang nếu có nhiều hơn 1 trang
  if (totalPages > 1) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`shop_prev_${params.messageId}`)
          .setLabel("◀ Trang trước")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(safePage <= 0),
        new ButtonBuilder()
          .setCustomId(`shop_next_${params.messageId}`)
          .setLabel("Trang sau ▶")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(safePage >= totalPages - 1)
      )
    );
  }

  return { embed, components, safePage };
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!(shop|cuahang|ch)\b/i, "")
    .trim();

  // Nhánh 1: Gian hàng Túi Hạt Gacha riêng (!shop tui / !shop pack / !shop gacha)
  if (/^(tui|túi|tuihat|pack|packs|gacha)$/i.test(rawArgs)) {
    await handlePackShopCommand(message);
    return;
  }

  // Nhánh 2: Mua vật phẩm (!shop buy <tên_hoặc_mã> [số_lượng])
  const buyMatch = rawArgs.match(/^(buy|mua)(?:\s+(.+))?$/i);
  if (buyMatch) {
    await handleBuyCommand(message, (buyMatch[2] ?? "").trim());
    return;
  }

  // Nhánh 3: Bán vật phẩm (!shop sell <tên_hoặc_mã | #ID> [số_lượng | all])
  const sellMatch = rawSellArgsMatch(rawArgs);
  if (sellMatch) {
    await handleSellCommand(message, sellMatch);
    return;
  }

  // Nhánh 4: Mở giao diện Shop kèm bộ lọc khởi tạo từ tham số lệnh (nếu có)
  let currentMode: ShopFilterMode = "all";
  let currentKeyword = "";

  const normArg = normalizeText(rawArgs);
  if (normArg === "biendong" || normArg === "bien dong" || normArg === "hot") {
    currentMode = "fluctuating";
  } else if (normArg === "mua" || normArg === "buyable") {
    currentMode = "buyable";
  } else if (normArg === "ban" || normArg === "sellable") {
    currentMode = "sellable";
  } else if (normArg === "hat" || normArg === "hatgiong" || normArg === "hat giong" || normArg === "seed" || normArg === "seeds") {
    currentMode = "seeds";
  } else if (normArg === "nongsan" || normArg === "nong san" || normArg === "crop" || normArg === "crops") {
    currentMode = "crops";
  } else if (rawArgs.length > 0) {
    currentKeyword = rawArgs;
  }

  const [{ entries, cycleSeconds }, initialPoints] = await Promise.all([
    loadRegularShopEntries(),
    getUserPoints(message.author.id),
  ]);

  let currentPage = 0;
  let userPoints = initialPoints;

  const initialView = buildShopRender({
    entries,
    mode: currentMode,
    keyword: currentKeyword,
    page: currentPage,
    userPoints,
    cycleSeconds,
    messageId: message.id,
    botAvatarUrl: message.client.user?.displayAvatarURL(),
  });
  currentPage = initialView.safePage;

  const sentMsg = await message.reply({
    embeds: [initialView.embed],
    components: initialView.components,
  });

  const collector = sentMsg.createMessageComponentCollector({
    time: 90_000,
  });

  collector.on("collect", async (interaction) => {
    if (interaction.user.id !== message.author.id) {
      await interaction.reply({
        content: "Bảng cửa hàng này không phải của bạn. Hãy gõ `!shop` nhé.",
        ephemeral: true,
      });
      return;
    }

    if (
      interaction.componentType === ComponentType.StringSelect &&
      interaction.customId === `shop_filter_${message.id}`
    ) {
      const selected = interaction.values[0];
      if (selected === "goto_packs") {
        collector.stop("switched_to_packs");
        await interaction.update({
          content: "🎒 Đang mở **Cửa Hàng Túi Hạt Gacha**...",
          embeds: [],
          components: [],
        });
        await handlePackShopCommand(message);
        return;
      }

      currentMode = selected as ShopFilterMode;
      currentKeyword = "";
      currentPage = 0;

      const updated = buildShopRender({
        entries,
        mode: currentMode,
        keyword: currentKeyword,
        page: currentPage,
        userPoints,
        cycleSeconds,
        messageId: message.id,
        botAvatarUrl: message.client.user?.displayAvatarURL(),
      });
      currentPage = updated.safePage;

      await interaction.update({
        embeds: [updated.embed],
        components: updated.components,
      });
      return;
    }

    if (
      interaction.componentType === ComponentType.StringSelect &&
      interaction.customId === `shop_qbuy_${message.id}`
    ) {
      const itemCode = interaction.values[0];
      const buyRes = await buyItemForUser(message.author.id, itemCode, 1);

      if (!buyRes.ok) {
        await interaction.reply({
          content: buyRes.message,
          ephemeral: true,
        });
        return;
      }

      if (buyRes.remainingPoints !== undefined) {
        userPoints = buyRes.remainingPoints;
      }

      const updated = buildShopRender({
        entries,
        mode: currentMode,
        keyword: currentKeyword,
        page: currentPage,
        userPoints,
        cycleSeconds,
        messageId: message.id,
        botAvatarUrl: message.client.user?.displayAvatarURL(),
      });

      await interaction.update({
        content: buyRes.message,
        embeds: [updated.embed],
        components: updated.components,
      });
      return;
    }

    if (interaction.componentType === ComponentType.Button) {
      if (interaction.customId === `shop_prev_${message.id}`) {
        currentPage = Math.max(0, currentPage - 1);
      } else if (interaction.customId === `shop_next_${message.id}`) {
        currentPage += 1;
      }

      const updated = buildShopRender({
        entries,
        mode: currentMode,
        keyword: currentKeyword,
        page: currentPage,
        userPoints,
        cycleSeconds,
        messageId: message.id,
        botAvatarUrl: message.client.user?.displayAvatarURL(),
      });
      currentPage = updated.safePage;

      await interaction.update({
        embeds: [updated.embed],
        components: updated.components,
      });
    }
  });

  collector.on("end", async (_collected, reason) => {
    if (reason === "switched_to_packs") return;
    await sentMsg.edit({ components: [] }).catch(() => {});
  });
}

function rawSellArgsMatch(rawArgs: string): string | null {
  const m = rawArgs.match(/^(sell|ban|bán)(?:\s+(.+))?$/i);
  if (!m) return null;
  return (m[2] ?? "").trim();
}
