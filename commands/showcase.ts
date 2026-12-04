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
  calcWeightedPrice,
  formatItemName,
  getItemByCode,
} from "../items.js";
import {
  calcMutationPriceMultiplier,
  extractMutationCodes,
  formatMutationBadges,
  getMutationMap,
} from "../mutations.js";
import { getShopSnapshot } from "../shopPricing.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "showcase",
  aliases: ["trungbay", "tb"],
  command: "!showcase [ID_6_số | gỡ <ID_6_số> | expand | @user]",
  description:
    "Trưng bày cây/vật phẩm xịn bằng ID 6 số (khóa bán, hiện ở !stats), gỡ trưng bày hoặc mở thêm ô.",
};

type ShowcaseRow = {
  display_id: string;
  item_code: string;
  weight_kg: number | null;
  mutation?: string | null;
  mutations?: string[] | null;
  quantity: number;
};

type CropBagRow = {
  display_id: string;
  item_code: string;
  weight_kg: number;
  mutation: string;
  quantity: number;
};

type NormalBagRow = {
  display_id: string;
  item_code: string;
  quantity: number;
};

export async function getUserMaxShowcaseSlots(
  discordId: string
): Promise<number> {
  const { data } = await supabase
    .from("discord_pray_stats")
    .select("max_showcase_slots")
    .eq("discord_id", discordId)
    .maybeSingle();

  return Math.max(10, Number(data?.max_showcase_slots ?? 10));
}

export async function buildShowcaseLines(discordId: string): Promise<string[]> {
  const [{ data: rowsData }, shopSnapshot, mutMap] = await Promise.all([
    supabase
      .from("discord_user_showcase")
      .select("*")
      .eq("discord_id", discordId)
      .order("showcased_at", { ascending: false }),
    getShopSnapshot(),
    getMutationMap().catch(() => new Map()),
  ]);

  const rows = (rowsData ?? []) as ShowcaseRow[];
  if (rows.length === 0) return [];

  const shopMap = new Map(shopSnapshot.items.map((s) => [s.code, s]));

  return Promise.all(
    rows.map(async (r) => {
      const def = await getItemByCode(r.item_code);
      const formatted = formatItemName(def?.name ?? r.item_code, def?.rarity);
      const qtyPrefix = r.quantity > 1 ? `\`x${r.quantity}\` ` : "";

      const mutCodes = extractMutationCodes(r);
      const mutBadge = formatMutationBadges(mutCodes, mutMap);
      const mutMult = calcMutationPriceMultiplier(mutCodes, mutMap);

      const shopInfo = shopMap.get(r.item_code);
      const hasWeight =
        r.weight_kg !== null &&
        r.weight_kg !== undefined &&
        def &&
        def.baseKg > 0;

      // Dòng 1: Tên, kg, hệ số, ID
      let line1 = `• ${qtyPrefix}${formatted} • \`#${r.display_id}\``;
      let totalPrice = 0;

      if (hasWeight) {
        const w = Number(r.weight_kg);
        const ratio = (w / def.baseKg).toFixed(2);
        line1 = `• ${qtyPrefix}${formatted} — **${w}kg** — \`${ratio}x\` — \`#${r.display_id}\``;

        if (shopInfo && shopInfo.sellPrice > 0) {
          const baseWeighted = calcWeightedPrice(
            shopInfo.sellPrice,
            w,
            def.baseKg
          );
          totalPrice = Math.max(1, Math.round(baseWeighted * mutMult));
        }
      } else if (shopInfo && shopInfo.sellPrice > 0) {
        totalPrice = Math.max(
          1,
          Math.round(shopInfo.sellPrice * Math.max(1, Number(r.quantity ?? 1)) * mutMult)
        );
      }

      const lines = [line1];

      // Dòng 2: Mutation (chỉ xuống hàng nếu có)
      if (mutBadge) {
        lines.push(`  ↳ Đột biến: ${mutBadge}`);
      }

      // Dòng 3: Giá tiền
      lines.push(
        totalPrice > 0
          ? `  ↳ Giá trị: **${totalPrice.toLocaleString("vi-VN")}** điểm`
          : `  ↳ Giá trị: *Không định giá*`
      );

      return lines.join("\n");
    })
  );
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!(showcase|trungbay|tb)\b/i, "")
    .trim();

  // 0. Mở khóa thêm ô Tủ Trưng Bày: !showcase expand
  if (/^(expand|morong|mở rộng)$/i.test(rawArgs)) {
    const { data, error } = await supabase.rpc("expand_showcase_slot", {
      p_discord_id: message.author.id,
    });

    if (error) {
      console.error("Lỗi expand_showcase_slot:", error);
      await message.reply("Có lỗi khi mở khóa ô trưng bày, thử lại sau nhé.");
      return;
    }

    const res = data as {
      ok?: boolean;
      reason?: string;
      cost?: number;
      current_points?: number;
      max_slots?: number;
      new_max_slots?: number;
      cost_paid?: number;
      remaining_points?: number;
      next_cost?: number | null;
    } | null;

    if (!res?.ok) {
      if (res?.reason === "max_reached") {
        await message.reply(
          `Tủ Trưng Bày của bạn đã đạt tối đa **${res.max_slots}** ô rồi!`
        );
        return;
      }
      if (res?.reason === "not_enough_points") {
        await message.reply(
          `Không đủ điểm để mở thêm ô trưng bày (cần **${res.cost}** điểm, bạn hiện có **${res.current_points}** điểm).`
        );
        return;
      }
      await message.reply("Không thể mở khóa ô trưng bày lúc này.");
      return;
    }

    const nextStr = res.next_cost
      ? ` • Ô tiếp theo: **${res.next_cost}** điểm`
      : " • Đã đạt giới hạn tối đa!";
    await message.reply(
      `🏛️ Mở khóa thành công ô Tủ Trưng Bày thứ **${res.new_max_slots}** (đã trừ **${res.cost_paid}** điểm)!\n` +
        `Điểm còn lại: **${res.remaining_points}**${nextStr}`
    );
    return;
  }

  // 1. Gỡ trưng bày: !showcase gỡ <ID>
  const removeMatch = rawArgs.match(
    /^(?:gỡ|go|remove|del|xoa|xóa)\s+#?(\d{6})$/i
  );
  if (removeMatch) {
    const targetId = removeMatch[1];
    const { data, error } = await supabase.rpc("showcase_remove_by_id", {
      p_discord_id: message.author.id,
      p_display_id: targetId,
      p_quantity: null,
    });

    if (error) {
      console.error("Lỗi showcase_remove_by_id:", error);
      await message.reply("Có lỗi khi gỡ trưng bày, thử lại sau nhé.");
      return;
    }

    const res = data as {
      ok?: boolean;
      reason?: string;
      display_id?: string;
      item_code?: string;
      weight_kg?: number | null;
      quantity?: number;
    } | null;

    if (!res?.ok) {
      await message.reply(
        `Không tìm thấy vật phẩm có ID \`#${targetId}\` trong Tủ Trưng Bày của bạn.`
      );
      return;
    }

    const def = await getItemByCode(res.item_code ?? "");
    const formatted = formatItemName(
      def?.name ?? res.item_code ?? "",
      def?.rarity
    );
    const kgStr =
      res.weight_kg !== null && res.weight_kg !== undefined
        ? ` (**${res.weight_kg}kg**)`
        : "";

    await message.reply(
      `📦 Đã gỡ \`x${res.quantity ?? 1}\` ${formatted}${kgStr} (\`#${res.display_id}\`) khỏi Tủ Trưng Bày và trả về kho!`
    );
    return;
  }

  // 2. Thêm trưng bày nhanh bằng ID 6 số: !showcase 482910
  const addMatch = rawArgs.match(
    /^(?:(?:add|cat|cất)\s+)?#?(\d{6})(?:\s+(\d+))?$/i
  );
  if (addMatch) {
    const targetId = addMatch[1];
    const qty = addMatch[2]
      ? Math.max(1, Number.parseInt(addMatch[2], 10))
      : 1;

    const { data, error } = await supabase.rpc("showcase_add_by_id", {
      p_discord_id: message.author.id,
      p_display_id: targetId,
      p_quantity: qty,
    });

    if (error) {
      console.error("Lỗi showcase_add_by_id:", error);
      await message.reply("Có lỗi khi trưng bày vật phẩm, thử lại sau nhé.");
      return;
    }

    const res = data as {
      ok?: boolean;
      reason?: string;
      max_slots?: number;
      current_qty?: number;
      display_id?: string;
      item_code?: string;
      weight_kg?: number | null;
      quantity?: number;
    } | null;

    if (!res?.ok) {
      if (res?.reason === "showcase_full") {
        await message.reply(
          `Tủ Trưng Bày đã đầy **${res.max_slots ?? 10}** ô! Dùng \`!showcase expand\` để mở khóa thêm ô hoặc \`!showcase gỡ <ID>\` để gỡ bớt.`
        );
        return;
      }
      if (res?.reason === "not_enough_qty") {
        await message.reply(
          `Không đủ số lượng trong kho (hiện có **x${res.current_qty ?? 0}**, cần **x${qty}**).`
        );
        return;
      }
      await message.reply(
        `Không tìm thấy cây hoặc vật phẩm nào mang ID \`#${targetId}\` trong kho của bạn. Hãy xem ID 6 số trong \`!bag info <tên cây>\`.`
      );
      return;
    }

    const def = await getItemByCode(res.item_code ?? "");
    const formatted = formatItemName(
      def?.name ?? res.item_code ?? "",
      def?.rarity
    );
    const kgStr =
      res.weight_kg !== null && res.weight_kg !== undefined
        ? ` (**${res.weight_kg}kg**)`
        : "";

    await message.reply(
      `🏛️ Đã đưa \`x${res.quantity ?? qty}\` ${formatted}${kgStr} (\`#${res.display_id}\`) vào **Tủ Trưng Bày**!\n` +
        `Vật phẩm này đã được **khóa bán** và sẽ hiển thị ở cuối bảng \`!stats\`.`
    );
    return;
  }

  // 3. Xem Tủ Trưng Bày của người khác: !showcase @user
  const mentionedUser = message.mentions.users.first();
  if (mentionedUser && mentionedUser.id !== message.author.id) {
    const member = message.guild?.members.cache.get(mentionedUser.id);
    const displayName = member?.displayName ?? mentionedUser.displayName;
    const [lines, maxSlots] = await Promise.all([
      buildShowcaseLines(mentionedUser.id),
      getUserMaxShowcaseSlots(mentionedUser.id),
    ]);

    const embed = new EmbedBuilder()
      .setColor(0xf59e0b)
      .setAuthor({
        name: `Tủ Trưng Bày — ${displayName} (${lines.length}/${maxSlots})`,
        iconURL: mentionedUser.displayAvatarURL({ size: 128 }),
      })
      .setDescription(
        lines.length > 0
          ? lines.join("\n")
          : "*Người chơi này chưa trưng bày vật phẩm nào.*"
      )
      .setTimestamp();

    await message.reply({ embeds: [embed] });
    return;
  }

  // 4. Mở giao diện Tủ Trưng Bày của bản thân
  const [
    showcaseLines,
    maxSlots,
    { data: cropsData },
    { data: itemsData },
    { data: sinkCfg },
  ] = await Promise.all([
    buildShowcaseLines(message.author.id),
    getUserMaxShowcaseSlots(message.author.id),
    supabase
      .from("discord_user_crops")
      .select("display_id, item_code, weight_kg, mutation, quantity")
      .eq("discord_id", message.author.id)
      .gt("quantity", 0)
      .order("weight_kg", { ascending: false }),
    supabase
      .from("discord_user_items")
      .select("display_id, item_code, quantity")
      .eq("discord_id", message.author.id)
      .gt("quantity", 0),
    supabase.from("discord_sink_config").select("*").eq("id", 1).maybeSingle(),
  ]);

  const member = message.guild?.members.cache.get(message.author.id);
  const displayName = member?.displayName ?? message.author.displayName;

  const embed = new EmbedBuilder()
    .setColor(0xf59e0b)
    .setAuthor({
      name: `Tủ Trưng Bày — ${displayName} (${showcaseLines.length}/${maxSlots})`,
      iconURL: message.author.displayAvatarURL({ size: 128 }),
    })
    .setDescription(
      showcaseLines.length > 0
        ? showcaseLines.join("\n")
        : "*Tủ trưng bày đang trống. Nhập `!showcase <ID_6_số>` hoặc chọn ở menu bên dưới để cất cây xịn vào trưng bày!*"
    )
    .setFooter({
      text: "Cất: !showcase <ID> • Gỡ: !showcase gỡ <ID> • Mở thêm ô: !showcase expand",
      iconURL: message.client.user?.displayAvatarURL(),
    })
    .setTimestamp();

  const components: ActionRowBuilder<
    StringSelectMenuBuilder | ButtonBuilder
  >[] = [];

  const bagCrops = (cropsData ?? []) as CropBagRow[];
  const bagItems = (itemsData ?? []) as NormalBagRow[];
  const addOptions: Array<{
    label: string;
    description: string;
    value: string;
  }> = [];

  for (const c of bagCrops) {
    if (!c.display_id || addOptions.length >= 25) continue;
    const def = await getItemByCode(c.item_code);
    addOptions.push({
      label: `#${c.display_id} • ${def?.name ?? c.item_code} (${c.weight_kg}kg)`,
      description: `Hiện có: x${c.quantity} • Đưa 1 cây vào tủ trưng bày`,
      value: `add:${c.display_id}`,
    });
  }

  for (const it of bagItems) {
    if (!it.display_id || addOptions.length >= 25) continue;
    const def = await getItemByCode(it.item_code);
    addOptions.push({
      label: `#${it.display_id} • ${def?.name ?? it.item_code}`,
      description: `Hiện có: x${it.quantity} • Đưa 1 món vào tủ trưng bày`,
      value: `add:${it.display_id}`,
    });
  }

  if (addOptions.length > 0 && showcaseLines.length < maxSlots) {
    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`sc_add_${message.id}`)
          .setPlaceholder("➕ Chọn cây/vật phẩm muốn trưng bày...")
          .addOptions(addOptions)
      )
    );
  }

  const { data: scRaw } = await supabase
    .from("discord_user_showcase")
    .select("display_id, item_code, weight_kg, quantity")
    .eq("discord_id", message.author.id)
    .order("showcased_at", { ascending: false });

  const scRows = (scRaw ?? []) as ShowcaseRow[];
  if (scRows.length > 0) {
    const remOptions = await Promise.all(
      scRows.slice(0, 25).map(async (r) => {
        const def = await getItemByCode(r.item_code);
        const kgPart = r.weight_kg !== null ? ` (${r.weight_kg}kg)` : "";
        return {
          label: `Gỡ #${r.display_id} • ${def?.name ?? r.item_code}${kgPart}`,
          description: `Số lượng: x${r.quantity} • Trả lại vào kho`,
          value: `rem:${r.display_id}`,
        };
      })
    );

    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`sc_rem_${message.id}`)
          .setPlaceholder("➖ Chọn vật phẩm muốn gỡ trưng bày...")
          .addOptions(remOptions)
      )
    );
  }

  const hardMax = Number(sinkCfg?.showcase_max_slots ?? 25);
  if (maxSlots < hardMax) {
    const baseCost = Number(sinkCfg?.showcase_base_cost ?? 2000);
    const mult = Number(sinkCfg?.showcase_multiplier ?? 2.0);
    const freeSlots = Number(sinkCfg?.showcase_free_slots ?? 10);
    const step = Math.max(0, maxSlots - freeSlots);
    const nextCost = Math.max(1, Math.round(baseCost * Math.pow(mult, step)));

    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`sc_expand_${message.id}`)
          .setLabel(`🔓 Mở thêm ô #${maxSlots + 1} (${nextCost}đ)`)
          .setStyle(ButtonStyle.Secondary)
      )
    );
  }

  const sentMsg = await message.reply({
    embeds: [embed],
    components,
  });

  if (components.length === 0) return;

  const collector = sentMsg.createMessageComponentCollector({
    time: 60_000,
  });

  collector.on("collect", async (interaction) => {
    if (interaction.user.id !== message.author.id) {
      await interaction.reply({
        content: "Bảng trưng bày này không phải của bạn. Hãy gõ `!showcase` nhé.",
        ephemeral: true,
      });
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith("sc_expand_")) {
      const { data } = await supabase.rpc("expand_showcase_slot", {
        p_discord_id: message.author.id,
      });
      if (!data?.ok) {
        await interaction.reply({
          content:
            data?.reason === "not_enough_points"
              ? `Không đủ điểm (cần **${data.cost}** điểm)!`
              : "Không thể mở thêm ô trưng bày lúc này.",
          ephemeral: true,
        });
        return;
      }
      await interaction.update({
        content: `🏛️ Đã mở khóa ô Tủ Trưng Bày thứ **${data.new_max_slots}** (-**${data.cost_paid}** điểm)!`,
        components: [],
      });
      return;
    }

    if (!interaction.isStringSelectMenu()) return;

    const [mode, targetId] = interaction.values[0].split(":");
    if (mode === "add") {
      const { data } = await supabase.rpc("showcase_add_by_id", {
        p_discord_id: message.author.id,
        p_display_id: targetId,
        p_quantity: 1,
      });
      const res = data as {
        ok?: boolean;
        reason?: string;
        max_slots?: number;
        item_code?: string;
        weight_kg?: number | null;
      } | null;

      if (!res?.ok) {
        await interaction.update({
          content:
            res?.reason === "showcase_full"
              ? `Tủ Trưng Bày đã đầy **${res.max_slots ?? maxSlots}** ô! Dùng \`!showcase expand\` để mở thêm ô.`
              : "Không thể trưng bày vật phẩm này lúc này.",
          components: [],
        });
        return;
      }

      const def = await getItemByCode(res.item_code ?? "");
      const formatted = formatItemName(
        def?.name ?? res.item_code ?? "",
        def?.rarity
      );
      const kgStr =
        res.weight_kg !== null && res.weight_kg !== undefined
          ? ` (**${res.weight_kg}kg**)`
          : "";

      await interaction.update({
        content: `🏛️ Đã đưa ${formatted}${kgStr} (\`#${targetId}\`) vào **Tủ Trưng Bày**!`,
        components: [],
      });
      return;
    }

    if (mode === "rem") {
      const { data } = await supabase.rpc("showcase_remove_by_id", {
        p_discord_id: message.author.id,
        p_display_id: targetId,
        p_quantity: null,
      });
      const res = data as {
        ok?: boolean;
        item_code?: string;
        weight_kg?: number | null;
      } | null;

      if (!res?.ok) {
        await interaction.update({
          content: "Không thể gỡ trưng bày lúc này.",
          components: [],
        });
        return;
      }

      const def = await getItemByCode(res.item_code ?? "");
      const formatted = formatItemName(
        def?.name ?? res.item_code ?? "",
        def?.rarity
      );
      const kgStr =
        res.weight_kg !== null && res.weight_kg !== undefined
          ? ` (**${res.weight_kg}kg**)`
          : "";

      await interaction.update({
        content: `📦 Đã gỡ ${formatted}${kgStr} (\`#${targetId}\`) khỏi Tủ Trưng Bày và trả về kho!`,
        components: [],
      });
    }
  });

  collector.on("end", async () => {
    await sentMsg.edit({ components: [] }).catch(() => {});
  });
}
