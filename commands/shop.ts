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
import { formatItemName, grantItemToUser } from "../items.js";
import {
  calcMutationPriceMultiplier,
  extractMutationCodes,
  getMutationMap,
} from "../mutations.js";
import { getShopSnapshot } from "../shopPricing.js";
import {
  getRestockSnapshot,
  recordUserRestockPurchase,
  type RestockSnapshot,
} from "../shopRestock.js";
import { getUserActiveSeedEffects } from "../seedEffects.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "shop",
  aliases: ["cuahang", "ch"],
  command:
    "!shop [tui | biendong | mua | ban | hat | nongsan | <tên_item>] • !shop buy <item> [sl] • !shop sell <item|#ID|all> [sl|all]",
  description:
    "Xem cửa hàng nông sản/hạt giống, lọc theo danh mục hoặc biến động giá, mua túi hạt và giao dịch vật phẩm.",
};

type ShopFilterMode =
  | "all"
  | "fluctuating"
  | "buyable"
  | "sellable"
  | "seeds"
  | "crops";

type FullItemRow = {
  code: string;
  name: string;
  rarity: string;
  description: string | null;
  base_kg: number | null;
  base_price: number | null;
  base_sell_price: number | null;
  shop_buy_enabled: boolean | null;
  shop_sell_enabled: boolean | null;
  is_active: boolean | null;
};

type ItemMap = Map<string, FullItemRow>;
type StringSet = Set<string>;
type ShopComponentRow = ActionRowBuilder<
  StringSelectMenuBuilder | ButtonBuilder
>;
type SelectOption = {
  label: string;
  description: string;
  value: string;
};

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
  id?: string | number | null;
  crop_id?: string | number | null;
  discord_id: string;
  item_code: string;
  weight_kg: number | string | null;
  mutation?: string | null;
  mutations?: string[] | null;
  quantity?: number | null;
  display_id?: string | null;
  is_locked?: boolean | null;
  in_showcase?: boolean | null;
  is_showcased?: boolean | null;
};

type PackShopRow = {
  pack_item_code: string;
  is_enabled: boolean;
  pity_threshold: number;
  sort_order: number;
};

type PackRewardPreview = {
  pack_item_code: string;
  reward_item_code: string;
  quantity: number;
  weight: number;
  is_featured: boolean;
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
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function removeAccents(input: string): string {
  return normalizeText(input)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d");
}

function formatSeconds(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${mins}p ${rem}s` : `${mins} phút`;
}

async function fetchAllItemsMap(): Promise<ItemMap> {
  const { data, error } = await supabase
    .from("discord_items")
    .select(
      "code, name, rarity, description, base_kg, base_price, base_sell_price, shop_buy_enabled, shop_sell_enabled, is_active"
    );

  if (error) {
    console.error("Lỗi tải discord_items trong shop:", error);
    return new Map();
  }

  return new Map(
    ((data ?? []) as FullItemRow[]).map((row) => [row.code, row])
  );
}

async function getFullItemByCode(
  code: string
): Promise<FullItemRow | undefined> {
  const map = await fetchAllItemsMap();
  return map.get(code);
}

async function findFullItemByCodeOrName(
  query: string
): Promise<FullItemRow | undefined> {
  const cleaned = normalizeText(query);
  if (!cleaned) return undefined;

  const noAccentQuery = removeAccents(query);
  const items = Array.from((await fetchAllItemsMap()).values());

  return (
    items.find((it) => normalizeText(it.code) === cleaned) ??
    items.find((it) => normalizeText(it.name) === cleaned) ??
    items.find((it) => removeAccents(it.name) === noAccentQuery) ??
    items.find((it) => removeAccents(it.name).includes(noAccentQuery))
  );
}

async function getGachaPackCodeSet(): Promise<StringSet> {
  const { data } = await supabase
    .from("discord_gacha_packs")
    .select("pack_item_code");
  return new Set((data ?? []).map((r) => String(r.pack_item_code)));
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

async function deductCropFromBag(
  discordId: string,
  crop: UserCropRow,
  takeQty: number
): Promise<{ ok: boolean; errorMsg?: string }> {
  const rowQty = Number(crop.quantity ?? 1);
  const newQty = rowQty - takeQty;

  const applyExactCropFilter = <
    T extends {
      eq: (col: string, val: unknown) => T;
    },
  >(
    query: T
  ): T => {
    let q = query
      .eq("discord_id", discordId)
      .eq("item_code", crop.item_code);

    if (
      crop.display_id !== undefined &&
      crop.display_id !== null &&
      String(crop.display_id).trim() !== ""
    ) {
      q = q.eq("display_id", String(crop.display_id));
    }

    if (crop.weight_kg !== undefined && crop.weight_kg !== null) {
      q = q.eq("weight_kg", crop.weight_kg);
    }

    if (crop.mutation === null || crop.mutation === undefined) {
      q = q.eq("mutation", "");
    } else {
      q = q.eq("mutation", crop.mutation);
    }

    return q;
  };

  if (newQty <= 0) {
    const delQuery = supabase.from("discord_user_crops").delete();
    const { data, error } = await applyExactCropFilter(delQuery).select("*");

    if (error) {
      console.error("Lỗi xóa discord_user_crops:", error);
      return { ok: false, errorMsg: error.message };
    }
    if (!data || data.length === 0) {
      return {
        ok: false,
        errorMsg:
          "Supabase trả về 0 dòng bị xóa trên bảng `discord_user_crops` (kiểm tra Policy RLS DELETE hoặc khớp cột `display_id`/`weight_kg`).",
      };
    }
    return { ok: true };
  }

  const updQuery = supabase
    .from("discord_user_crops")
    .update({ quantity: newQty });
  const { data, error } = await applyExactCropFilter(updQuery).select("*");

  if (error) {
    console.error("Lỗi cập nhật discord_user_crops:", error);
    return { ok: false, errorMsg: error.message };
  }
  if (!data || data.length === 0) {
    return {
      ok: false,
      errorMsg:
        "Supabase trả về 0 dòng được cập nhật trên bảng `discord_user_crops` (kiểm tra Policy RLS UPDATE).",
    };
  }
  return { ok: true };
}

async function deductStackItemFromBag(
  discordId: string,
  itemCode: string,
  qtyToSell: number,
  ownedQty: number
): Promise<{ ok: boolean; errorMsg?: string }> {
  const remaining = ownedQty - qtyToSell;

  if (remaining <= 0) {
    const { data, error } = await supabase
      .from("discord_user_items")
      .delete()
      .eq("discord_id", discordId)
      .eq("item_code", itemCode)
      .select("*");

    if (!error && data && data.length > 0) {
      return { ok: true };
    }

    const rpcRes = await grantItemToUser(discordId, itemCode, -qtyToSell);
    if (
      rpcRes.ok &&
      (rpcRes.newQuantity === undefined || rpcRes.newQuantity < ownedQty)
    ) {
      return { ok: true };
    }

    console.error("Lỗi xóa discord_user_items:", error);
    return {
      ok: false,
      errorMsg:
        error?.message ??
        "Supabase trả về 0 dòng bị xóa trên bảng `discord_user_items` (kiểm tra Policy RLS DELETE).",
    };
  }

  const { data, error } = await supabase
    .from("discord_user_items")
    .update({ quantity: remaining })
    .eq("discord_id", discordId)
    .eq("item_code", itemCode)
    .select("*");

  if (!error && data && data.length > 0) {
    return { ok: true };
  }

  const rpcRes = await grantItemToUser(discordId, itemCode, -qtyToSell);
  if (
    rpcRes.ok &&
    (rpcRes.newQuantity === undefined || rpcRes.newQuantity < ownedQty)
  ) {
    return { ok: true };
  }

  console.error("Lỗi cập nhật discord_user_items:", error);
  return {
    ok: false,
    errorMsg:
      error?.message ??
      "Supabase trả về 0 dòng được cập nhật trên bảng `discord_user_items` (kiểm tra Policy RLS UPDATE).",
  };
}

async function handlePackShopCommand(message: Message): Promise<void> {
  const [
    { data: packsData },
    itemMap,
    { data: rewardsData },
    { data: statsData },
    { data: invData },
  ] = await Promise.all([
    supabase
      .from("discord_gacha_packs")
      .select("pack_item_code, is_enabled, pity_threshold, sort_order")
      .eq("is_enabled", true)
      .order("sort_order", { ascending: true }),
    fetchAllItemsMap(),
    supabase
      .from("discord_gacha_pack_items")
      .select("pack_item_code, reward_item_code, quantity, weight, is_featured")
      .eq("is_active", true)
      .gt("weight", 0)
      .order("weight", { ascending: false }),
    supabase
      .from("discord_pray_stats")
      .select("pray_points")
      .eq("discord_id", message.author.id)
      .maybeSingle(),
    supabase
      .from("discord_user_items")
      .select("item_code, quantity")
      .eq("discord_id", message.author.id)
      .gt("quantity", 0),
  ]);

  const packs = (packsData ?? []) as PackShopRow[];
  const invMap = new Map(
    (invData ?? []).map((r) => [r.item_code, Number(r.quantity)])
  );
  const userPoints = Number(statsData?.pray_points ?? 0);

  const rewardsByPack = new Map<string, PackRewardPreview[]>();
  for (const r of (rewardsData ?? []) as PackRewardPreview[]) {
    const arr = rewardsByPack.get(r.pack_item_code) ?? [];
    arr.push(r);
    rewardsByPack.set(r.pack_item_code, arr);
  }

  const sellablePacks = packs.filter((p) => {
    const def = itemMap.get(p.pack_item_code);
    return (
      def &&
      def.shop_buy_enabled !== false &&
      Number(def.base_price ?? 0) > 0
    );
  });

  const embed = new EmbedBuilder()
    .setColor(0xa855f7)
    .setTitle("🎒 Cửa Hàng Túi Hạt Gacha")
    .setDescription(
      `Điểm hiện có của bạn: **${userPoints}** điểm\n` +
        `*Mua túi hạt xong dùng \`!open <mã_túi>\` để mở, hoặc \`!open info <mã_túi>\` xem tỉ lệ chi tiết.*`
    )
    .setFooter({
      text: "Mua nhanh: !shop buy <mã_túi> <số_lượng> • Mở túi: !open",
      iconURL: message.client.user?.displayAvatarURL(),
    })
    .setTimestamp();

  if (sellablePacks.length === 0) {
    embed.addFields({
      name: "Danh sách Túi Hạt",
      value:
        "*Hiện chưa có Túi Hạt nào được mở bán. Hãy tạo túi ở tab **Túi Hạt** trên trang `/admin`!*",
      inline: false,
    });
    await message.reply({ embeds: [embed] });
    return;
  }

  for (const p of sellablePacks) {
    const def = itemMap.get(p.pack_item_code)!;
    const price = Number(def.base_price);
    const owned = invMap.get(p.pack_item_code) ?? 0;
    const pool = rewardsByPack.get(p.pack_item_code) ?? [];
    const totalW = pool.reduce((s, r) => s + Number(r.weight), 0);

    const previewNames = pool.slice(0, 4).map((r) => {
      const rDef = itemMap.get(r.reward_item_code);
      const pct =
        totalW > 0
          ? ((Number(r.weight) / totalW) * 100).toFixed(1).replace(/\.0$/, "")
          : "0";
      return `${rDef?.name ?? r.reward_item_code} (${pct}%)`;
    });

    const pityStr =
      p.pity_threshold > 0
        ? ` • Bảo hiểm 🌟: **${p.pity_threshold}** lần`
        : "";
    const previewStr =
      previewNames.length > 0
        ? `\nGồm: ${previewNames.join(", ")}${pool.length > 4 ? "..." : ""}`
        : "";

    embed.addFields({
      name: `${formatItemName(def.name, def.rarity)} (\`${def.code}\`) — **${price}**đ / túi`,
      value:
        `${def.description ? `*${def.description}*\n` : ""}` +
        `Đang có trong kho: **x${owned}**${pityStr}${previewStr}`,
      inline: false,
    });
  }

  const buyOptions: SelectOption[] = [];
  for (const p of sellablePacks) {
    const def = itemMap.get(p.pack_item_code)!;
    const price = Number(def.base_price);
    for (const qty of [1, 5, 10]) {
      if (buyOptions.length >= 25) break;
      const totalCost = price * qty;
      buyOptions.push({
        label: `Mua x${qty} ${def.name} (${totalCost}đ)`,
        description: `Mã: ${def.code} • Đơn giá: ${price}đ`,
        value: `${def.code}:${qty}:${totalCost}`,
      });
    }
  }

  const components: ActionRowBuilder<StringSelectMenuBuilder>[] = [];
  if (buyOptions.length > 0) {
    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`packshop_buy_${message.id}`)
          .setPlaceholder("🛒 Chọn gói Túi Hạt muốn mua nhanh...")
          .addOptions(buyOptions)
      )
    );
  }

  const sentMsg = await message.reply({
    embeds: [embed],
    components,
  });

  if (components.length === 0) return;

  const collector = sentMsg.createMessageComponentCollector({
    componentType: ComponentType.StringSelect,
    time: 60_000,
  });

  collector.on("collect", async (interaction) => {
    if (interaction.user.id !== message.author.id) {
      await interaction.reply({
        content:
          "Bảng mua hàng này không phải của bạn. Hãy gõ `!shop tui` nhé.",
        ephemeral: true,
      });
      return;
    }

    const [packCode, qtyStr, costStr] = interaction.values[0].split(":");
    const qty = Number.parseInt(qtyStr, 10) || 1;
    const totalCost = Number.parseInt(costStr, 10) || 0;

    const curPoints = await getUserPoints(message.author.id);
    if (curPoints < totalCost) {
      await interaction.reply({
        content: `Bạn không đủ điểm để mua (cần **${totalCost}** điểm, hiện có **${curPoints}** điểm).`,
        ephemeral: true,
      });
      return;
    }

    const deducted = await updateUserPoints(
      message.author.id,
      curPoints - totalCost
    );
    if (!deducted) {
      await interaction.reply({
        content: "Có lỗi khi trừ điểm, thử lại sau nhé.",
        ephemeral: true,
      });
      return;
    }

    const granted = await grantItemToUser(message.author.id, packCode, qty);
    if (!granted.ok) {
      await updateUserPoints(message.author.id, curPoints);
      await interaction.reply({
        content: "Có lỗi khi thêm Túi Hạt vào kho, đã hoàn lại điểm.",
        ephemeral: true,
      });
      return;
    }

    const def = await getFullItemByCode(packCode);
    const formatted = formatItemName(def?.name ?? packCode, def?.rarity);

    await interaction.update({
      content:
        `✅ Mua thành công \`x${qty}\` ${formatted} (đã trừ **${totalCost}** điểm, còn lại **${curPoints - totalCost}** điểm)!\n` +
        `Gõ \`!open ${packCode} ${qty}\` để mở ngay nhé!`,
      components: [],
    });
  });

  collector.on("end", async () => {
    await sentMsg.edit({ components: [] }).catch(() => {});
  });
}

async function loadRegularShopEntries(): Promise<{
  entries: MergedShopEntry[];
  cycleSeconds: number;
}> {
  const [snapshot, packCodeSet, itemMetaMap, { data: recipesData }] =
    await Promise.all([
      getShopSnapshot(),
      getGachaPackCodeSet(),
      fetchAllItemsMap(),
      supabase
        .from("discord_crop_recipes")
        .select("seed_item_code, harvest_item_code"),
    ]);

  const seedCodeSet = new Set(
    (recipesData ?? []).map((r) => String(r.seed_item_code))
  );
  const harvestCodeSet = new Set(
    (recipesData ?? []).map((r) => String(r.harvest_item_code))
  );

  const entries: MergedShopEntry[] = [];

  for (const s of snapshot.items) {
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
    const q = removeAccents(keyword);
    list = list.filter(
      (e) =>
        removeAccents(e.name).includes(q) || removeAccents(e.code).includes(q)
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

  const [snapshot, itemDef, restockSnap, packSet] = await Promise.all([
    getShopSnapshot(),
    getFullItemByCode(itemCode),
    getRestockSnapshot(discordId),
    getGachaPackCodeSet(),
  ]);
  const snapItem = snapshot.items.find((i) => i.code === itemCode);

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

  // Kiểm tra Out of Stock & giới hạn mua trong chu kỳ restock (không áp dụng cho Túi Hạt)
  const isPack = packSet.has(itemCode);
  let activeCycleKey: string | null = null;
  if (restockSnap.config.restockEnabled && !isPack) {
    const st = restockSnap.itemStatusMap.get(itemCode);
    if (!st || !st.isStocked) {
      return {
        ok: false,
        message: `❌ ${formatItemName(itemDef.name, itemDef.rarity)} hiện **Out of Stock** (không nhập hàng trong đợt này). Chờ đợt nhập hàng sau **${formatSeconds(restockSnap.secondsUntilNextRestock)}** nhé!`,
      };
    }
    if (st.remainingForUser !== null) {
      if (st.remainingForUser <= 0) {
        return {
          ok: false,
          message: `❌ Bạn đã mua hết giới hạn ${formatItemName(itemDef.name, itemDef.rarity)} (**${st.userBought}/${st.userLimit}**) trong đợt này! Chờ đợt nhập hàng sau **${formatSeconds(restockSnap.secondsUntilNextRestock)}**.`,
        };
      }
      if (safeQty > st.remainingForUser) {
        return {
          ok: false,
          message: `❌ Bạn chỉ còn có thể mua tối đa **x${st.remainingForUser}** ${formatItemName(itemDef.name, itemDef.rarity)} trong đợt nhập hàng này!`,
        };
      }
    }
    activeCycleKey = restockSnap.cycleKey;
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

  if (baseKg > 0) {
    for (let i = 0; i < safeQty; i++) {
      const { error: insertErr } = await supabase
        .from("discord_user_crops")
        .insert({
          discord_id: discordId,
          item_code: itemCode,
          weight_kg: baseKg,
          mutation: "",
          quantity: 1,
        });

      if (insertErr) {
        console.error("Lỗi thêm nông sản khi mua:", insertErr);
        await updateUserPoints(discordId, curPoints);
        return {
          ok: false,
          message: "Có lỗi khi thêm nông sản vào kho, đã hoàn lại điểm.",
        };
      }
    }
  } else {
    const granted = await grantItemToUser(discordId, itemCode, safeQty);
    if (!granted.ok) {
      await updateUserPoints(discordId, curPoints);
      return {
        ok: false,
        message: "Có lỗi khi thêm vật phẩm vào kho, đã hoàn lại điểm.",
      };
    }
  }

  if (activeCycleKey) {
    await recordUserRestockPurchase(discordId, activeCycleKey, itemCode, safeQty);
  }

  const extraHint = isPack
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

async function handleBuyCommand(
  message: Message,
  rawBuyArgs: string
): Promise<void> {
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

  const found = await findFullItemByCodeOrName(itemQuery);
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
      "Nhập tên/mã vật phẩm, `#ID` nông sản hoặc `all` để bán toàn bộ nông sản! Ví dụ: `!shop sell plant8 all`, `!shop sell #184496`, `!shop sell all`."
    );
    return;
  }

  const [snapshot, itemMap, userEffects] = await Promise.all([
    getShopSnapshot(),
    fetchAllItemsMap(),
    getUserActiveSeedEffects(message.author.id),
  ]);
  const snapMap = new Map(snapshot.items.map((s) => [s.code, s]));
  const mutMap = await getMutationMap();
  const sellBonusPct = Math.max(0, userEffects.totals.sell_bonus_pct);
  const sellBonusMult = 1 + sellBonusPct / 100;
  const sellBuffTag =
    sellBonusPct > 0 ? ` *(+💰${sellBonusPct}% buff ruộng)*` : "";

  // Trường hợp 1: Bán toàn bộ nông sản trong kho (!shop sell all)
  if (/^(all|tatca|het)$/i.test(rawSellArgs.trim())) {
    const { data: cropRows, error: cropErr } = await supabase
      .from("discord_user_crops")
      .select("*")
      .eq("discord_id", message.author.id);

    if (cropErr) {
      console.error("Lỗi đọc discord_user_crops khi sell all:", cropErr);
      await message.reply("Có lỗi khi đọc kho nông sản, thử lại sau nhé.");
      return;
    }

    const unlockedCrops = ((cropRows ?? []) as UserCropRow[]).filter(
      (c) =>
        Number(c.quantity ?? 1) > 0 &&
        !c.is_locked &&
        !c.in_showcase &&
        !c.is_showcased
    );

    let totalEarned = 0;
    let totalSoldCount = 0;
    let totalKgSold = 0;
    let lastError: string | undefined;

    for (const crop of unlockedCrops) {
      const def = itemMap.get(crop.item_code);
      if (!def) continue;

      const snap = snapMap.get(crop.item_code);
      const canSell = snap
        ? Boolean(snap.canSell)
        : def.shop_sell_enabled !== false;
      const baseSellPrice = snap
        ? Number(snap.sellPrice ?? 0)
        : Number(def.base_sell_price ?? 0);

      if (!canSell || baseSellPrice <= 0) continue;

      const baseKg = Math.max(0.1, Number(def.base_kg ?? 1));
      const wKg = Number(crop.weight_kg ?? baseKg);
      const qty = Number(crop.quantity ?? 1);
      const mutMult = calcMutationPriceMultiplier(
        extractMutationCodes(crop),
        mutMap
      );
      const unitEarned = Math.max(
        1,
        Math.round(baseSellPrice * (wKg / baseKg) * mutMult * sellBonusMult)
      );

      const ded = await deductCropFromBag(message.author.id, crop, qty);
      if (!ded.ok) {
        lastError = ded.errorMsg;
        continue;
      }

      totalEarned += unitEarned * qty;
      totalSoldCount += qty;
      totalKgSold += wKg * qty;
    }

    if (totalSoldCount === 0) {
      if (lastError) {
        await message.reply(`⚠️ Không thể trừ nông sản trong túi: ${lastError}`);
      } else {
        await message.reply(
          "Bạn không có nông sản nào mở khóa và có thể bán trong kho (các cây đang trưng bày trong Tủ sẽ được giữ lại)."
        );
      }
      return;
    }

    const curPoints = await getUserPoints(message.author.id);
    const newPoints = curPoints + totalEarned;
    await updateUserPoints(message.author.id, newPoints);

    const roundedKg = Math.round(totalKgSold * 10) / 10;
    await message.reply(
      `💰 Đã bán toàn bộ **${totalSoldCount}** nông sản (tổng \`${roundedKg}kg\`) ` +
        `nhận **+${totalEarned}** điểm${sellBuffTag} (tổng điểm: **${newPoints}**).`
    );
    return;
  }

  // Trường hợp 2: Bán trực tiếp 1 cây nông sản theo #ID (!shop sell #184496)
  const idMatch = rawSellArgs.match(/^#?(\d{6})$/);
  if (idMatch) {
    const displayId = idMatch[1];
    const { data: cropRows, error: cropErr } = await supabase
      .from("discord_user_crops")
      .select("*")
      .eq("discord_id", message.author.id);

    if (cropErr) {
      console.error("Lỗi truy vấn discord_user_crops theo display_id:", cropErr);
      await message.reply("Có lỗi khi đọc kho nông sản, thử lại sau nhé.");
      return;
    }

    const crop = ((cropRows ?? []) as UserCropRow[]).find((c) => {
      const cleanId = String(c.display_id ?? "")
        .replace(/^#/, "")
        .trim();
      return cleanId === displayId && Number(c.quantity ?? 1) > 0;
    });

    if (!crop) {
      await message.reply(
        `Không tìm thấy nông sản có mã \`#${displayId}\` trong kho của bạn.`
      );
      return;
    }

    if (crop.is_locked || crop.in_showcase || crop.is_showcased) {
      await message.reply(
        `🔒 Nông sản \`#${displayId}\` đang được trưng bày trong **Tủ Trưng Bày** nên không thể bán! Hãy gỡ khỏi tủ bằng \`!showcase go ${displayId}\` trước.`
      );
      return;
    }

    const itemDef = itemMap.get(crop.item_code);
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

    const ded = await deductCropFromBag(message.author.id, crop, 1);
    if (!ded.ok) {
      await message.reply(
        `⚠️ Không thể trừ nông sản \`#${displayId}\` khỏi túi: ${ded.errorMsg}`
      );
      return;
    }

    const weightKg = Number(crop.weight_kg ?? baseKg);
    const mutMult = calcMutationPriceMultiplier(
      extractMutationCodes(crop),
      mutMap
    );
    const earned = Math.max(
      1,
      Math.round(baseSellPrice * (weightKg / baseKg) * mutMult * sellBonusMult)
    );

    const curPoints = await getUserPoints(message.author.id);
    const newPoints = curPoints + earned;
    await updateUserPoints(message.author.id, newPoints);

    await message.reply(
      `💰 Đã bán \`${weightKg}kg\` ${formatItemName(itemDef?.name ?? crop.item_code, itemDef?.rarity)} (\`#${displayId}\`) ` +
        `nhận **+${earned}** điểm${sellBuffTag} (tổng điểm: **${newPoints}**).`
    );
    return;
  }

  // Trường hợp 3: Bán theo tên/mã vật phẩm (!shop sell <item> [số_lượng | all])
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

  const found = await findFullItemByCodeOrName(itemQuery);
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

  // 3A. Bán nông sản theo cân nặng (discord_user_crops)
  if (baseKg > 0) {
    const { data: cropRows, error: cropErr } = await supabase
      .from("discord_user_crops")
      .select("*")
      .eq("discord_id", message.author.id)
      .eq("item_code", found.code)
      .order("weight_kg", { ascending: true });

    if (cropErr) {
      console.error("Lỗi đọc discord_user_crops khi sell:", cropErr);
      await message.reply("Có lỗi khi đọc kho nông sản, thử lại sau nhé.");
      return;
    }

    const allCrops = ((cropRows ?? []) as UserCropRow[]).filter(
      (c) => Number(c.quantity ?? 1) > 0
    );
    const unlockedCrops = allCrops.filter(
      (c) => !c.is_locked && !c.in_showcase && !c.is_showcased
    );

    if (unlockedCrops.length === 0) {
      if (allCrops.length > 0) {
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
      (s, c) => s + Number(c.quantity ?? 1),
      0
    );
    const qtyToSell = sellAll
      ? totalAvailable
      : Math.min(targetQty, totalAvailable);

    let remainingToSell = qtyToSell;
    let totalEarned = 0;
    let totalKgSold = 0;
    let actualSoldCount = 0;
    let lastError: string | undefined;

    for (const crop of unlockedCrops) {
      if (remainingToSell <= 0) break;
      const rowQty = Number(crop.quantity ?? 1);
      const take = Math.min(rowQty, remainingToSell);
      const wKg = Number(crop.weight_kg ?? baseKg);
      const mutMult = calcMutationPriceMultiplier(
        extractMutationCodes(crop),
        mutMap
      );
      const unitEarned = Math.max(
        1,
        Math.round(sellPrice * (wKg / baseKg) * mutMult * sellBonusMult)
      );

      const ded = await deductCropFromBag(message.author.id, crop, take);
      if (!ded.ok) {
        lastError = ded.errorMsg;
        break;
      }

      totalEarned += unitEarned * take;
      totalKgSold += wKg * take;
      actualSoldCount += take;
      remainingToSell -= take;
    }

    if (actualSoldCount === 0) {
      await message.reply(
        `⚠️ Không thể trừ nông sản khỏi túi: ${lastError ?? "Lỗi không xác định."}`
      );
      return;
    }

    const curPoints = await getUserPoints(message.author.id);
    const newPoints = curPoints + totalEarned;
    await updateUserPoints(message.author.id, newPoints);

    const roundedKg = Math.round(totalKgSold * 10) / 10;
    await message.reply(
      `💰 Đã bán \`x${actualSoldCount}\` ${formatItemName(found.name, found.rarity)} (tổng \`${roundedKg}kg\`) ` +
        `nhận **+${totalEarned}** điểm${sellBuffTag} (tổng điểm: **${newPoints}**).`
    );
    return;
  }

  // 3B. Bán vật phẩm xếp chồng (discord_user_items)
  const { data: invRow, error: invErr } = await supabase
    .from("discord_user_items")
    .select("quantity")
    .eq("discord_id", message.author.id)
    .eq("item_code", found.code)
    .maybeSingle();

  if (invErr) {
    console.error("Lỗi đọc discord_user_items khi sell:", invErr);
    await message.reply("Có lỗi khi đọc túi đồ, thử lại sau nhé.");
    return;
  }

  const ownedQty = Number(invRow?.quantity ?? 0);
  if (ownedQty <= 0) {
    await message.reply(
      `Bạn không có ${formatItemName(found.name, found.rarity)} nào trong kho.`
    );
    return;
  }

  const qtyToSell = sellAll ? ownedQty : Math.min(targetQty, ownedQty);
  const ded = await deductStackItemFromBag(
    message.author.id,
    found.code,
    qtyToSell,
    ownedQty
  );

  if (!ded.ok) {
    await message.reply(
      `⚠️ Không thể trừ vật phẩm trong túi: ${ded.errorMsg}`
    );
    return;
  }

  const totalEarned = sellPrice * qtyToSell;
  const remaining = ownedQty - qtyToSell;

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
  restockSnap?: RestockSnapshot;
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

  const restockLine = params.restockSnap?.config.restockEnabled
    ? ` • 🔄 Nhập hàng sau: **${formatSeconds(params.restockSnap.secondsUntilNextRestock)}**`
    : "";

  const embed = new EmbedBuilder()
    .setColor(0x10b981)
    .setTitle("🏪 Cửa Hàng Hoạ Đồ — Nông Sản & Hạt Giống")
    .setDescription(
      `Điểm hiện có: **${params.userPoints}** điểm • Chu kỳ đổi giá: **${formatSeconds(params.cycleSeconds)}**${restockLine}\n` +
        `${filterBadge} (${filtered.length} mặt hàng)\n` +
        `*Muốn mua Túi Hạt Gacha? Gõ \`!shop tui\` hoặc chọn ở menu lọc bên dưới.*`
    )
    .setFooter({
      text: `Trang ${safePage + 1}/${totalPages} • !shop buy <mã> [sl] • !shop sell <mã|#ID|all> [sl|all]`,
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
      let stockTag = "";
      if (item.canBuy && params.restockSnap?.config.restockEnabled) {
        const st = params.restockSnap.itemStatusMap.get(item.code);
        if (!st || !st.isStocked) {
          stockTag = " • ❌ **Out of Stock**";
        } else if (st.remainingForUser !== null) {
          stockTag =
            st.remainingForUser > 0
              ? ` • 📦 Còn: **${st.remainingForUser}/${st.userLimit}**`
              : ` • ❌ **Hết hàng (0/${st.userLimit})**`;
        } else {
          stockTag = " • ♾️ *Luôn có hàng*";
        }
      }

      const buyText = item.canBuy
        ? `Mua: **${item.buyPrice}**đ${stockTag}`
        : "Mua: *Đóng*";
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

  const components: ShopComponentRow[] = [];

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

  const buyableOnPage = pageItems.filter((i) => {
    if (!i.canBuy) return false;
    if (!params.restockSnap?.config.restockEnabled) return true;
    const st = params.restockSnap.itemStatusMap.get(i.code);
    if (!st || !st.isStocked) return false;
    if (st.remainingForUser !== null && st.remainingForUser <= 0) return false;
    return true;
  });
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

function rawSellArgsMatch(rawArgs: string): string | null {
  const m = rawArgs.match(/^(sell|ban|bán)(?:\s+(.+))?$/i);
  if (!m) return null;
  return (m[2] ?? "").trim();
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!(shop|cuahang|ch)\b/i, "")
    .trim();

  if (/^(tui|túi|tuihat|pack|packs|gacha)$/i.test(rawArgs)) {
    await handlePackShopCommand(message);
    return;
  }

  const buyMatch = rawArgs.match(/^(buy|mua)(?:\s+(.+))?$/i);
  if (buyMatch) {
    await handleBuyCommand(message, (buyMatch[2] ?? "").trim());
    return;
  }

  const sellMatch = rawSellArgsMatch(rawArgs);
  if (sellMatch !== null) {
    await handleSellCommand(message, sellMatch);
    return;
  }

  let currentMode: ShopFilterMode = "all";
  let currentKeyword = "";

  const normArg = removeAccents(rawArgs);
  if (normArg === "biendong" || normArg === "bien dong" || normArg === "hot") {
    currentMode = "fluctuating";
  } else if (normArg === "mua" || normArg === "buyable") {
    currentMode = "buyable";
  } else if (normArg === "ban" || normArg === "sellable") {
    currentMode = "sellable";
  } else if (
    normArg === "hat" ||
    normArg === "hatgiong" ||
    normArg === "hat giong" ||
    normArg === "seed" ||
    normArg === "seeds"
  ) {
    currentMode = "seeds";
  } else if (
    normArg === "nongsan" ||
    normArg === "nong san" ||
    normArg === "crop" ||
    normArg === "crops"
  ) {
    currentMode = "crops";
  } else if (rawArgs.length > 0) {
    currentKeyword = rawArgs;
  }

  const [{ entries, cycleSeconds }, initialPoints, initialRestock] =
    await Promise.all([
      loadRegularShopEntries(),
      getUserPoints(message.author.id),
      getRestockSnapshot(message.author.id),
    ]);

  let currentPage = 0;
  let userPoints = initialPoints;
  let restockSnap = initialRestock;

  const initialView = buildShopRender({
    entries,
    mode: currentMode,
    keyword: currentKeyword,
    page: currentPage,
    userPoints,
    cycleSeconds,
    restockSnap,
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
        restockSnap,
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
      restockSnap = await getRestockSnapshot(message.author.id);

      const updated = buildShopRender({
        entries,
        mode: currentMode,
        keyword: currentKeyword,
        page: currentPage,
        userPoints,
        cycleSeconds,
        restockSnap,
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
        restockSnap,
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
