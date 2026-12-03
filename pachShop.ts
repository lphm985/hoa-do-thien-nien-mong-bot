import {
  ActionRowBuilder,
  ComponentType,
  EmbedBuilder,
  StringSelectMenuBuilder,
  type Message,
} from "discord.js";
import { formatItemName, getItemByCode } from "./items.js";
import { supabase } from "./supabase.js";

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

export async function getGachaPackCodeSet(): Promise<Set<string>> {
  const { data } = await supabase
    .from("discord_gacha_packs")
    .select("pack_item_code");
  return new Set((data ?? []).map((r) => String(r.pack_item_code)));
}

export async function handlePackShopCommand(message: Message): Promise<void> {
  const [
    { data: packsData },
    { data: itemsData },
    { data: rewardsData },
    { data: statsData },
    { data: invData },
  ] = await Promise.all([
    supabase
      .from("discord_gacha_packs")
      .select("pack_item_code, is_enabled, pity_threshold, sort_order")
      .eq("is_enabled", true)
      .order("sort_order", { ascending: true }),
    supabase
      .from("discord_items")
      .select(
        "code, name, rarity, description, base_price, shop_buy_enabled, is_active"
      ),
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
  const itemMap = new Map((itemsData ?? []).map((i) => [i.code, i]));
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

    const previewNames = await Promise.all(
      pool.slice(0, 4).map(async (r) => {
        const rDef = await getItemByCode(r.reward_item_code);
        const pct =
          totalW > 0
            ? ((Number(r.weight) / totalW) * 100).toFixed(1).replace(/\.0$/, "")
            : "0";
        return `${rDef?.name ?? r.reward_item_code} (${pct}%)`;
      })
    );

    const pityStr =
      p.pity_threshold > 0 ? ` • Bảo hiểm 🌟: **${p.pity_threshold}** lần` : "";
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

  const buyOptions: Array<{ label: string; description: string; value: string }> = [];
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
        content: "Bảng mua hàng này không phải của bạn. Hãy gõ `!shop tui` nhé.",
        ephemeral: true,
      });
      return;
    }

    const [packCode, qtyStr, costStr] = interaction.values[0].split(":");
    const qty = Number.parseInt(qtyStr, 10) || 1;
    const totalCost = Number.parseInt(costStr, 10) || 0;

    const { data: latestStats } = await supabase
      .from("discord_pray_stats")
      .select("pray_points")
      .eq("discord_id", message.author.id)
      .maybeSingle();

    const curPoints = Number(latestStats?.pray_points ?? 0);
    if (curPoints < totalCost) {
      await interaction.reply({
        content: `Bạn không đủ điểm để mua (cần **${totalCost}** điểm, hiện có **${curPoints}** điểm).`,
        ephemeral: true,
      });
      return;
    }

    const { error: decErr } = await supabase
      .from("discord_pray_stats")
      .update({ pray_points: curPoints - totalCost })
      .eq("discord_id", message.author.id);

    if (decErr) {
      await interaction.reply({
        content: "Có lỗi khi trừ điểm, thử lại sau nhé.",
        ephemeral: true,
      });
      return;
    }

    const { data: curInv } = await supabase
      .from("discord_user_items")
      .select("quantity")
      .eq("discord_id", message.author.id)
      .eq("item_code", packCode)
      .maybeSingle();

    if (curInv) {
      await supabase
        .from("discord_user_items")
        .update({
          quantity: Number(curInv.quantity) + qty,
          updated_at: new Date().toISOString(),
        })
        .eq("discord_id", message.author.id)
        .eq("item_code", packCode);
    } else {
      await supabase.from("discord_user_items").insert({
        discord_id: message.author.id,
        item_code: packCode,
        quantity: qty,
        updated_at: new Date().toISOString(),
      });
    }

    const def = await getItemByCode(packCode);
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
