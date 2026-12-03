import {
  ActionRowBuilder,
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
import { getShopSnapshot } from "../shopPricing.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "showcase",
  aliases: ["trungbay", "tb"],
  command: "!showcase [ID_6_số | gỡ <ID_6_số> | @user]",
  description:
    "Trưng bày cây/vật phẩm xịn bằng ID 6 số (khóa bán, hiện ở !stats) hoặc gỡ trưng bày.",
};

type ShowcaseRow = {
  display_id: string;
  item_code: string;
  weight_kg: number | null;
  mutation: string;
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

export async function buildShowcaseLines(discordId: string): Promise<string[]> {
  const [{ data: rowsData }, shopSnapshot] = await Promise.all([
    supabase
      .from("discord_user_showcase")
      .select("display_id, item_code, weight_kg, mutation, quantity")
      .eq("discord_id", discordId)
      .order("showcased_at", { ascending: false }),
    getShopSnapshot(),
  ]);

  const rows = (rowsData ?? []) as ShowcaseRow[];
  if (rows.length === 0) return [];

  const shopMap = new Map(shopSnapshot.items.map((s) => [s.code, s]));

  return Promise.all(
    rows.map(async (r) => {
      const def = await getItemByCode(r.item_code);
      const formatted = formatItemName(def?.name ?? r.item_code, def?.rarity);
      const qtyPrefix = r.quantity > 1 ? `\`x${r.quantity}\` ` : "";
      const mutStr = r.mutation ? ` [${r.mutation}]` : "";

      if (r.weight_kg !== null && def && def.baseKg > 0) {
        const w = Number(r.weight_kg);
        const ratio = (w / def.baseKg).toFixed(2);
        const shopInfo = shopMap.get(r.item_code);
        const val =
          shopInfo && shopInfo.sellPrice > 0
            ? calcWeightedPrice(shopInfo.sellPrice, w, def.baseKg)
            : 0;
        const valStr = val > 0 ? ` • **${val}**đ` : "";
        return `• ${qtyPrefix}${formatted} — **${w}kg** *(${ratio}x)*${mutStr}${valStr} • \`#${r.display_id}\``;
      }

      return `• ${qtyPrefix}${formatted}${mutStr} • \`#${r.display_id}\``;
    })
  );
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!(showcase|trungbay|tb)\b/i, "")
    .trim();

  // 1. Gỡ trưng bày: !showcase gỡ <ID> | !showcase remove <ID> | !showcase go <ID>
  const removeMatch = rawArgs.match(/^(?:gỡ|go|remove|del|xoa|xóa)\s+#?(\d{6})$/i);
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

  // 2. Thêm trưng bày nhanh bằng ID 6 số: !showcase 482910 hoặc !showcase add 482910
  const addMatch = rawArgs.match(/^(?:(?:add|cat|cất)\s+)?#?(\d{6})(?:\s+(\d+))?$/i);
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
      current_qty?: number;
      display_id?: string;
      item_code?: string;
      weight_kg?: number | null;
      quantity?: number;
    } | null;

    if (!res?.ok) {
      if (res?.reason === "showcase_full") {
        await message.reply(
          "Tủ Trưng Bày đã đầy tối đa **10** ô! Hãy gỡ bớt bằng `!showcase gỡ <ID_6_số>` trước nhé."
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
    const lines = await buildShowcaseLines(mentionedUser.id);

    const embed = new EmbedBuilder()
      .setColor(0xf59e0b)
      .setAuthor({
        name: `Tủ Trưng Bày — ${displayName}`,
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

  // 4. Mở giao diện Tủ Trưng Bày của bản thân kèm Menu chọn nhanh
  const [showcaseLines, { data: cropsData }, { data: itemsData }] =
    await Promise.all([
      buildShowcaseLines(message.author.id),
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
    ]);

  const member = message.guild?.members.cache.get(message.author.id);
  const displayName = member?.displayName ?? message.author.displayName;

  const embed = new EmbedBuilder()
    .setColor(0xf59e0b)
    .setAuthor({
      name: `Tủ Trưng Bày — ${displayName} (${showcaseLines.length}/10)`,
      iconURL: message.author.displayAvatarURL({ size: 128 }),
    })
    .setDescription(
      showcaseLines.length > 0
        ? showcaseLines.join("\n")
        : "*Tủ trưng bày đang trống. Nhập `!showcase <ID_6_số>` hoặc chọn ở menu bên dưới để cất cây xịn vào trưng bày!*"
    )
    .setFooter({
      text: "Cất nhanh: !showcase <ID_6_số> • Gỡ: !showcase gỡ <ID_6_số>",
      iconURL: message.client.user?.displayAvatarURL(),
    })
    .setTimestamp();

  const components: ActionRowBuilder<StringSelectMenuBuilder>[] = [];

  // Menu 1: Chọn từ kho để đưa vào trưng bày
  const bagCrops = (cropsData ?? []) as CropBagRow[];
  const bagItems = (itemsData ?? []) as NormalBagRow[];
  const addOptions: Array<{ label: string; description: string; value: string }> = [];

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

  if (addOptions.length > 0 && showcaseLines.length < 10) {
    components.push(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`sc_add_${message.id}`)
          .setPlaceholder("➕ Chọn cây/vật phẩm muốn trưng bày...")
          .addOptions(addOptions)
      )
    );
  }

  // Menu 2: Chọn để gỡ khỏi tủ trưng bày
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
        content: "Bảng trưng bày này không phải của bạn. Hãy gõ `!showcase` nhé.",
        ephemeral: true,
      });
      return;
    }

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
        item_code?: string;
        weight_kg?: number | null;
      } | null;

      if (!res?.ok) {
        await interaction.update({
          content:
            res?.reason === "showcase_full"
              ? "Tủ Trưng Bày đã đầy 10 ô!"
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
