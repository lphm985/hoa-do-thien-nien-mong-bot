import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Message,
} from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import {
  calcWeightedPrice,
  findItemByCodeOrName,
  formatItemName,
} from "../items.js";
import { getShopSnapshot, type ShopItemPricing } from "../shopPricing.js";
import { supabase } from "../supabase.js";

const ITEMS_PER_PAGE = 10;

export const commandInfo: CommandMeta = {
  name: "shop",
  command: "!shop [trang | từ_khóa | buy <món> [sl] | sell <món> [kg|all] [sl]]",
  description:
    "Xem bảng giá shop, mua vật phẩm hoặc bán nông sản theo đúng cân nặng.",
};

type UserCropRow = {
  weight_kg: number;
  mutation: string;
  quantity: number;
};

function normalizeSearch(text: string): string {
  return text.normalize("NFC").trim().toLowerCase();
}

function filterShopItems(
  items: ShopItemPricing[],
  keyword: string
): ShopItemPricing[] {
  const q = normalizeSearch(keyword);
  if (!q) return items;
  return items.filter(
    (it) =>
      normalizeSearch(it.name).includes(q) ||
      normalizeSearch(it.code).includes(q)
  );
}

function buildShopView(params: {
  allItems: ShopItemPricing[];
  userPoints: number;
  page: number;
  searchQuery: string;
  botAvatarUrl?: string;
  disabled?: boolean;
}): {
  embed: EmbedBuilder;
  components: ActionRowBuilder<ButtonBuilder>[];
  safePage: number;
} {
  const filtered = filterShopItems(params.allItems, params.searchQuery);
  const totalPages = Math.max(1, Math.ceil(filtered.length / ITEMS_PER_PAGE));
  const safePage = Math.min(Math.max(1, params.page), totalPages);
  const startIdx = (safePage - 1) * ITEMS_PER_PAGE;
  const pageItems = filtered.slice(startIdx, startIdx + ITEMS_PER_PAGE);

  const descLines = [`Điểm của bạn: **${params.userPoints}**`];
  if (params.searchQuery.trim()) {
    descLines.push(
      `🔍 Tìm kiếm: **${params.searchQuery.trim()}** (${filtered.length} kết quả)`
    );
  }

  const embed = new EmbedBuilder()
    .setColor(0xf59e0b)
    .setTitle("Cửa Hàng — Hoạ Đồ Thiên Niên Mộng")
    .setDescription(descLines.join("\n"))
    .setFooter({
      text: `Trang ${safePage}/${totalPages} (${filtered.length} món) • Mua: !shop buy <tên> [sl] • Bán: !shop sell <tên> [kg|all]`,
      iconURL: params.botAvatarUrl,
    })
    .setTimestamp();

  if (pageItems.length === 0) {
    embed.addFields({
      name: "Trống",
      value: params.searchQuery.trim()
        ? `Không tìm thấy vật phẩm nào khớp với từ khóa "${params.searchQuery.trim()}".`
        : "Chưa có vật phẩm nào được mở giao dịch trong shop.",
    });
  } else {
    const blocks = pageItems.map((it) => {
      const buyPart = it.canBuy ? `Mua: **${it.buyPrice}**` : "Mua: *Tắt*";
      const kgNote = it.baseKg > 0 ? ` / ${it.baseKg}kg` : "";
      const sellPart = it.canSell
        ? `Bán: **${it.sellPrice}**${kgNote}`
        : "Bán: *Tắt*";
      const trend =
        it.changePercent > 0
          ? ` • 📈 **+${it.changePercent}%**`
          : it.changePercent < 0
            ? ` • 📉 **${it.changePercent}%**`
            : "";
      return `${formatItemName(it.name, it.rarity)}\n${buyPart} | ${sellPart}${trend}`;
    });

    embed.addFields({
      name: `Danh sách vật phẩm (Trang ${safePage}/${totalPages})`,
      value: blocks.join("\n\n"),
      inline: false,
    });
  }

  const isDisabled = Boolean(params.disabled);

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("shop_prev")
      .setLabel("◀ Trước")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(isDisabled || safePage <= 1),
    new ButtonBuilder()
      .setCustomId("shop_page_info")
      .setLabel(`${safePage}/${totalPages}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId("shop_next")
      .setLabel("Sau ▶")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(isDisabled || safePage >= totalPages),
    new ButtonBuilder()
      .setCustomId("shop_search")
      .setLabel("🔍 Tìm kiếm")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(isDisabled)
  );

  if (params.searchQuery.trim()) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId("shop_clear_search")
        .setLabel("✖ Xóa lọc")
        .setStyle(ButtonStyle.Danger)
        .setDisabled(isDisabled)
    );
  }

  return {
    embed,
    components: [row],
    safePage,
  };
}

function parseSellArgs(rest: string): {
  query: string;
  sellAll: boolean;
  weightKg: number | null;
  qty: number;
} {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  let sellAll = false;
  let weightKg: number | null = null;
  let qty = 1;

  if (tokens.length > 1 && tokens[tokens.length - 1].toLowerCase() === "all") {
    sellAll = true;
    tokens.pop();
  } else {
    if (tokens.length > 1 && /^\d+$/.test(tokens[tokens.length - 1])) {
      qty = Math.max(1, Number.parseInt(tokens.pop()!, 10));
    }
    if (
      tokens.length > 1 &&
      /^(\d+(?:[.,]\d+)?)kg$/i.test(tokens[tokens.length - 1])
    ) {
      const m = tokens.pop()!.match(/^(\d+(?:[.,]\d+)?)kg$/i);
      if (m) {
        weightKg = Math.round(Number(m[1].replace(",", ".")) * 10) / 10;
      }
    }
  }

  return {
    query: tokens.join(" ").trim(),
    sellAll,
    weightKg,
    qty,
  };
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!shop\b/i, "")
    .trim();

  const snapshot = await getShopSnapshot();

  // 1. Mua vật phẩm: !shop buy <tên_hoặc_mã> [số_lượng]
  const buyMatch = rawArgs.match(/^buy\s+(.+)$/i);
  if (buyMatch) {
    const rest = buyMatch[1].trim();
    const qtyMatch = rest.match(/^(.*?)\s+(\d+)$/);
    const query = (qtyMatch ? qtyMatch[1] : rest).trim();
    const qty = qtyMatch ? Math.max(1, Number.parseInt(qtyMatch[2], 10)) : 1;

    const itemDef = await findItemByCodeOrName(query);
    const shopItem = itemDef
      ? snapshot.items.find((i) => i.code === itemDef.code)
      : undefined;

    if (!itemDef || !shopItem || !shopItem.canBuy || shopItem.buyPrice <= 0) {
      await message.reply(
        `Vật phẩm \`${query}\` hiện không mở bán trong shop.`
      );
      return;
    }

    const { data, error } = await supabase.rpc("shop_buy_item", {
      p_discord_id: message.author.id,
      p_item_code: shopItem.code,
      p_quantity: qty,
      p_unit_price: shopItem.buyPrice,
    });

    if (error) {
      console.error("Lỗi mua shop:", error);
      await message.reply("Có lỗi khi giao dịch mua vật phẩm, thử lại sau nhé.");
      return;
    }

    const res = data as {
      ok?: boolean;
      reason?: string;
      total_cost?: number;
      current_points?: number;
      remaining_points?: number;
      new_quantity?: number;
    } | null;

    if (!res?.ok) {
      if (res?.reason === "not_enough_points") {
        await message.reply(
          `Không đủ điểm để mua **x${qty}** ${formatItemName(shopItem.name, shopItem.rarity)} (cần **${res.total_cost}** điểm, bạn hiện có **${res.current_points}** điểm).`
        );
        return;
      }
      await message.reply("Không thể thực hiện giao dịch mua lúc này.");
      return;
    }

    await message.reply(
      `🛒 Đã mua \`x${qty}\` ${formatItemName(shopItem.name, shopItem.rarity)} với giá **${shopItem.buyPrice}** điểm/món (tổng: **${res.total_cost}** điểm).\n` +
        `Trong kho hiện có: **x${res.new_quantity}** • Điểm còn lại: **${res.remaining_points}**.`
    );
    return;
  }

  // 2. Bán vật phẩm: !shop sell <tên_hoặc_mã> [kg | all] [số_lượng]
  const sellMatch = rawArgs.match(/^sell\s+(.+)$/i);
  if (sellMatch) {
    const parsedSell = parseSellArgs(sellMatch[1]);
    const itemDef = await findItemByCodeOrName(parsedSell.query);
    const shopItem = itemDef
      ? snapshot.items.find((i) => i.code === itemDef.code)
      : undefined;

    if (
      !itemDef ||
      !shopItem ||
      !shopItem.canSell ||
      shopItem.sellPrice <= 0
    ) {
      await message.reply(
        `Shop hiện không thu mua vật phẩm \`${parsedSell.query}\`.`
      );
      return;
    }

    const formattedItem = formatItemName(shopItem.name, shopItem.rarity);

    // Nhánh 2A: Nông sản có cân nặng (baseKg > 0)
    if (itemDef.baseKg > 0) {
      // Bán sạch toàn bộ (!shop sell <cây> all)
      if (parsedSell.sellAll) {
        const { data, error } = await supabase.rpc("shop_sell_all_crops", {
          p_discord_id: message.author.id,
          p_item_code: shopItem.code,
          p_unit_base_sell_price: shopItem.sellPrice,
        });

        if (error) {
          console.error("Lỗi bán all crop:", error);
          await message.reply("Có lỗi khi bán nông sản, thử lại sau nhé.");
          return;
        }

        const res = data as {
          ok?: boolean;
          reason?: string;
          total_quantity?: number;
          total_gain?: number;
          remaining_points?: number;
        } | null;

        if (!res?.ok) {
          await message.reply(
            `Bạn không có ${formattedItem} nào trong kho để bán.`
          );
          return;
        }

        await message.reply(
          `💰 Đã bán toàn bộ \`x${res.total_quantity}\` ${formattedItem} (nhận **+${res.total_gain}** điểm).\n` +
            `Tổng điểm hiện tại: **${res.remaining_points}**.`
        );
        return;
      }

      // Nếu chỉ định sẵn số kg (!shop sell <cây> 12.5kg [sl])
      if (parsedSell.weightKg !== null) {
        const { data, error } = await supabase.rpc("shop_sell_crop", {
          p_discord_id: message.author.id,
          p_item_code: shopItem.code,
          p_weight_kg: parsedSell.weightKg,
          p_mutation: "",
          p_quantity: parsedSell.qty,
          p_unit_base_sell_price: shopItem.sellPrice,
        });

        if (error) {
          console.error("Lỗi bán crop theo kg:", error);
          await message.reply("Có lỗi khi bán nông sản, thử lại sau nhé.");
          return;
        }

        const res = data as {
          ok?: boolean;
          reason?: string;
          current_quantity?: number;
          unit_price?: number;
          total_gain?: number;
          remaining_quantity?: number;
          remaining_points?: number;
        } | null;

        if (!res?.ok) {
          await message.reply(
            `Bạn không đủ \`${parsedSell.weightKg}kg\` ${formattedItem} (hiện có **x${res?.current_quantity ?? 0}**, cần **x${parsedSell.qty}**).`
          );
          return;
        }

        await message.reply(
          `💰 Đã bán \`x${parsedSell.qty}\` ${formattedItem} (**${parsedSell.weightKg}kg**) với giá **${res.unit_price}** điểm/cây (nhận **+${res.total_gain}** điểm).\n` +
            `Mức ${parsedSell.weightKg}kg còn: **x${res.remaining_quantity}** • Tổng điểm: **${res.remaining_points}**.`
        );
        return;
      }

      // Không nhập kg -> lấy danh sách các mức kg đang sở hữu
      const { data: cropRowsData } = await supabase
        .from("discord_user_crops")
        .select("weight_kg, mutation, quantity")
        .eq("discord_id", message.author.id)
        .eq("item_code", shopItem.code)
        .gte("quantity", parsedSell.qty)
        .order("weight_kg", { ascending: false });

      const cropRows = (cropRowsData ?? []) as UserCropRow[];
      if (cropRows.length === 0) {
        await message.reply(
          `Bạn không có mức cân nặng nào của ${formattedItem} đủ số lượng **x${parsedSell.qty}** để bán.`
        );
        return;
      }

      // Nếu chỉ có đúng 1 mức kg -> bán luôn không cần hỏi
      if (cropRows.length === 1) {
        const w = Number(cropRows[0].weight_kg);
        const { data } = await supabase.rpc("shop_sell_crop", {
          p_discord_id: message.author.id,
          p_item_code: shopItem.code,
          p_weight_kg: w,
          p_mutation: cropRows[0].mutation ?? "",
          p_quantity: parsedSell.qty,
          p_unit_base_sell_price: shopItem.sellPrice,
        });

        const res = data as {
          ok?: boolean;
          unit_price?: number;
          total_gain?: number;
          remaining_quantity?: number;
          remaining_points?: number;
        } | null;

        if (!res?.ok) {
          await message.reply("Không thể bán nông sản lúc này, thử lại sau nhé.");
          return;
        }

        await message.reply(
          `💰 Đã bán \`x${parsedSell.qty}\` ${formattedItem} (**${w}kg**) với giá **${res.unit_price}** điểm/cây (nhận **+${res.total_gain}** điểm).\n` +
            `Mức ${w}kg còn: **x${res.remaining_quantity}** • Tổng điểm: **${res.remaining_points}**.`
        );
        return;
      }

      // Nhiều mức kg -> hiện Menu chọn đúng cây muốn bán
      const selectId = `sell_crop_select_${message.id}`;
      const options = cropRows.slice(0, 24).map((r) => {
        const w = Number(r.weight_kg);
        const unitPrice = calcWeightedPrice(
          shopItem.sellPrice,
          w,
          itemDef.baseKg
        );
        return {
          label: `${w}kg (Hiện có: x${r.quantity})`,
          description: `Bán x${parsedSell.qty} nhận +${unitPrice * parsedSell.qty} điểm (${unitPrice}/cây)`,
          value: `${w}|${r.mutation ?? ""}`,
        };
      });

      options.push({
        label: "Bán toàn bộ các cây này (ALL)",
        description: "Bán hết mọi mức kg của loại cây này trong kho",
        value: "ALL|",
      });

      const menuRow =
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(selectId)
            .setPlaceholder(`Chọn cây ${shopItem.name} muốn bán...`)
            .addOptions(options)
        );

      const promptMsg = await message.reply({
        content: `Bạn đang có nhiều cây ${formattedItem} với cân nặng khác nhau. Hãy chọn đúng cây muốn bán (**x${parsedSell.qty}**):`,
        components: [menuRow],
      });

      try {
        const selectInt = await promptMsg.awaitMessageComponent({
          componentType: ComponentType.StringSelect,
          time: 45_000,
          filter: (i) =>
            i.customId === selectId && i.user.id === message.author.id,
        });

        const [chosenW, chosenMut] = selectInt.values[0].split("|");

        if (chosenW === "ALL") {
          const { data } = await supabase.rpc("shop_sell_all_crops", {
            p_discord_id: message.author.id,
            p_item_code: shopItem.code,
            p_unit_base_sell_price: shopItem.sellPrice,
          });
          const res = data as {
            ok?: boolean;
            total_quantity?: number;
            total_gain?: number;
            remaining_points?: number;
          } | null;

          if (!res?.ok) {
            await selectInt.update({
              content: "Không thể bán nông sản lúc này.",
              components: [],
            });
            return;
          }

          await selectInt.update({
            content:
              `💰 Đã bán toàn bộ \`x${res.total_quantity}\` ${formattedItem} (nhận **+${res.total_gain}** điểm).\n` +
              `Tổng điểm hiện tại: **${res.remaining_points}**.`,
            components: [],
          });
          return;
        }

        const weightNum = Number(chosenW);
        const { data } = await supabase.rpc("shop_sell_crop", {
          p_discord_id: message.author.id,
          p_item_code: shopItem.code,
          p_weight_kg: weightNum,
          p_mutation: chosenMut ?? "",
          p_quantity: parsedSell.qty,
          p_unit_base_sell_price: shopItem.sellPrice,
        });

        const res = data as {
          ok?: boolean;
          unit_price?: number;
          total_gain?: number;
          remaining_quantity?: number;
          remaining_points?: number;
        } | null;

        if (!res?.ok) {
          await selectInt.update({
            content: "Số lượng cây đã thay đổi, không thể hoàn tất giao dịch.",
            components: [],
          });
          return;
        }

        await selectInt.update({
          content:
            `💰 Đã bán \`x${parsedSell.qty}\` ${formattedItem} (**${weightNum}kg**) với giá **${res.unit_price}** điểm/cây (nhận **+${res.total_gain}** điểm).\n` +
            `Mức ${weightNum}kg còn: **x${res.remaining_quantity}** • Tổng điểm: **${res.remaining_points}**.`,
          components: [],
        });
      } catch {
        await promptMsg
          .edit({
            content: "⌛ Đã hết thời gian chọn cây để bán.",
            components: [],
          })
          .catch(() => {});
      }
      return;
    }

    // Nhánh 2B: Vật phẩm thường không có kg
    const { data, error } = await supabase.rpc("shop_sell_item", {
      p_discord_id: message.author.id,
      p_item_code: shopItem.code,
      p_quantity: parsedSell.qty,
      p_unit_price: shopItem.sellPrice,
    });

    if (error) {
      console.error("Lỗi bán shop:", error);
      await message.reply("Có lỗi khi giao dịch bán vật phẩm, thử lại sau nhé.");
      return;
    }

    const res = data as {
      ok?: boolean;
      reason?: string;
      current_quantity?: number;
      total_gain?: number;
      remaining_points?: number;
      remaining_quantity?: number;
    } | null;

    if (!res?.ok) {
      if (res?.reason === "not_enough_items") {
        await message.reply(
          `Bạn không đủ ${formattedItem} trong kho để bán (hiện có **x${res.current_quantity ?? 0}**, cần **x${parsedSell.qty}**).`
        );
        return;
      }
      await message.reply("Không thể thực hiện giao dịch bán lúc này.");
      return;
    }

    await message.reply(
      `💰 Đã bán \`x${parsedSell.qty}\` ${formattedItem} với giá **${shopItem.sellPrice}** điểm/món (nhận **+${res.total_gain}** điểm).\n` +
        `Kho còn: **x${res.remaining_quantity}** • Tổng điểm hiện tại: **${res.remaining_points}**.`
    );
    return;
  }

  // 3. Xem bảng shop
  let currentPage = 1;
  let searchQuery = "";

  if (/^\d+$/.test(rawArgs)) {
    currentPage = Math.max(1, Number.parseInt(rawArgs, 10));
  } else if (/^search\s+/i.test(rawArgs)) {
    searchQuery = rawArgs.replace(/^search\s+/i, "").trim();
  } else if (rawArgs) {
    searchQuery = rawArgs;
  }

  const { data: statsRow } = await supabase
    .from("discord_pray_stats")
    .select("pray_points")
    .eq("discord_id", message.author.id)
    .maybeSingle();

  const userPoints = statsRow?.pray_points ?? 0;
  const botAvatarUrl = message.client.user?.displayAvatarURL();

  const initialView = buildShopView({
    allItems: snapshot.items,
    userPoints,
    page: currentPage,
    searchQuery,
    botAvatarUrl,
  });
  currentPage = initialView.safePage;

  const sentMessage = await message.reply({
    embeds: [initialView.embed],
    components: initialView.components,
  });

  const collector = sentMessage.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: 120_000,
  });

  collector.on("collect", async (interaction) => {
    if (interaction.user.id !== message.author.id) {
      await interaction.reply({
        content:
          "Bảng shop này đang được mở bởi người khác. Hãy gõ `!shop` để mở bảng riêng của bạn.",
        ephemeral: true,
      });
      return;
    }

    if (interaction.customId === "shop_prev") {
      currentPage = Math.max(1, currentPage - 1);
      const view = buildShopView({
        allItems: snapshot.items,
        userPoints,
        page: currentPage,
        searchQuery,
        botAvatarUrl,
      });
      currentPage = view.safePage;
      await interaction.update({
        embeds: [view.embed],
        components: view.components,
      });
      return;
    }

    if (interaction.customId === "shop_next") {
      currentPage += 1;
      const view = buildShopView({
        allItems: snapshot.items,
        userPoints,
        page: currentPage,
        searchQuery,
        botAvatarUrl,
      });
      currentPage = view.safePage;
      await interaction.update({
        embeds: [view.embed],
        components: view.components,
      });
      return;
    }

    if (interaction.customId === "shop_clear_search") {
      searchQuery = "";
      currentPage = 1;
      const view = buildShopView({
        allItems: snapshot.items,
        userPoints,
        page: currentPage,
        searchQuery,
        botAvatarUrl,
      });
      currentPage = view.safePage;
      await interaction.update({
        embeds: [view.embed],
        components: view.components,
      });
      return;
    }

    if (interaction.customId === "shop_search") {
      const modalId = `shop_search_modal_${interaction.id}`;
      const modal = new ModalBuilder()
        .setCustomId(modalId)
        .setTitle("Tìm kiếm vật phẩm trong Shop");

      const keywordInput = new TextInputBuilder()
        .setCustomId("search_keyword")
        .setLabel("Nhập tên vật phẩm hoặc mã (code)")
        .setPlaceholder("Ví dụ: linh thảo, seed1...")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setValue(searchQuery);

      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(keywordInput)
      );

      await interaction.showModal(modal);

      try {
        const modalSubmit = await interaction.awaitModalSubmit({
          time: 60_000,
          filter: (i) =>
            i.customId === modalId && i.user.id === message.author.id,
        });

        searchQuery = modalSubmit.fields
          .getTextInputValue("search_keyword")
          .trim();
        currentPage = 1;

        const view = buildShopView({
          allItems: snapshot.items,
          userPoints,
          page: currentPage,
          searchQuery,
          botAvatarUrl,
        });
        currentPage = view.safePage;

        await modalSubmit.deferUpdate();
        await sentMessage.edit({
          embeds: [view.embed],
          components: view.components,
        });
      } catch {
        // Người dùng đóng popup tìm kiếm mà không bấm Gửi
      }
    }
  });

  collector.on("end", async () => {
    try {
      const disabledView = buildShopView({
        allItems: snapshot.items,
        userPoints,
        page: currentPage,
        searchQuery,
        botAvatarUrl,
        disabled: true,
      });
      await sentMessage.edit({
        embeds: [disabledView.embed],
        components: disabledView.components,
      });
    } catch {
      // Bỏ qua nếu tin nhắn đã bị xóa
    }
  });
}
