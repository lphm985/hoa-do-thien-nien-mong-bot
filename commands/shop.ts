import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Message,
} from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import { findItemByCodeOrName } from "../items.js";
import { getShopSnapshot, type ShopItemPricing } from "../shopPricing.js";
import { supabase } from "../supabase.js";
import {
  colorizeItemName,
  findItemByCodeOrName,
  wrapAnsiBlock,
} from "../items.js";


const ITEMS_PER_PAGE = 10;

export const commandInfo: CommandMeta = {
  name: "shop",
  command: "!shop [trang | từ_khóa | buy <món> [sl] | sell <món> [sl]]",
  description:
    "Xem bảng giá shop xếp theo code (A-Z, 1-9), chia 10 món/trang, hỗ trợ thanh tìm kiếm, mua và bán vật phẩm.",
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
    if (pageItems.length === 0) {
    embed.addFields({
      name: "Trống",
      value: params.searchQuery.trim()
        ? `Không tìm thấy vật phẩm nào khớp với từ khóa "${params.searchQuery.trim()}".`
        : "Chưa có vật phẩm nào được mở giao dịch trong shop.",
    });
  } else {
    const ansiLines = pageItems.flatMap((it, idx) => {
      const coloredName = colorizeItemName(it.name, it.rarity);
      const buyPart = it.canBuy ? `Mua: ${it.buyPrice}` : "Mua: Tắt";
      const sellPart = it.canSell ? `Bán: ${it.sellPrice}` : "Bán: Tắt";
      const trend =
        it.changePercent > 0
          ? ` • \u001b[0;32m+${it.changePercent}%\u001b[0m`
          : it.changePercent < 0
            ? ` • \u001b[0;31m${it.changePercent}%\u001b[0m`
            : "";

      const entry = [`${coloredName} (${it.code})`, `${buyPart} | ${sellPart}${trend}`];
      if (idx < pageItems.length - 1) entry.push("");
      return entry;
    });

    embed.addFields({
      name: `Danh sách vật phẩm (Trang ${safePage}/${totalPages})`,
      value: wrapAnsiBlock(ansiLines),
      inline: false,
    });
  }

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
      text: `Trang ${safePage}/${totalPages} (${filtered.length} vật phẩm) • Mua: !shop buy <tên> [sl] • Bán: !shop sell <tên> [sl]`,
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
      const sellPart = it.canSell ? `Bán: **${it.sellPrice}**` : "Bán: *Tắt*";
      const trend =
        it.changePercent > 0
          ? ` • 📈 **+${it.changePercent}%**`
          : it.changePercent < 0
            ? ` • 📉 **${it.changePercent}%**`
            : "";
      return `**${it.name}** (\`${it.code}\`)\n${buyPart} | ${sellPart}${trend}`;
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
          `Không đủ điểm để mua **x${qty} ${shopItem.name}** (cần **${res.total_cost}** điểm, bạn hiện có **${res.current_points}** điểm).`
        );
        return;
      }
      await message.reply("Không thể thực hiện giao dịch mua lúc này.");
      return;
    }

    await message.reply(
      `🛒 Đã mua **x${qty} ${shopItem.name}** với giá **${shopItem.buyPrice}** điểm/món (tổng: **${res.total_cost}** điểm).\n` +
        `Trong kho hiện có: **x${res.new_quantity}** • Điểm còn lại: **${res.remaining_points}**.`
    );
    return;
  }

  // 2. Bán vật phẩm: !shop sell <tên_hoặc_mã> [số_lượng]
  const sellMatch = rawArgs.match(/^sell\s+(.+)$/i);
  if (sellMatch) {
    const rest = sellMatch[1].trim();
    const qtyMatch = rest.match(/^(.*?)\s+(\d+)$/);
    const query = (qtyMatch ? qtyMatch[1] : rest).trim();
    const qty = qtyMatch ? Math.max(1, Number.parseInt(qtyMatch[2], 10)) : 1;

    const itemDef = await findItemByCodeOrName(query);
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
        `Shop hiện không thu mua vật phẩm \`${query}\`.`
      );
      return;
    }

    const { data, error } = await supabase.rpc("shop_sell_item", {
      p_discord_id: message.author.id,
      p_item_code: shopItem.code,
      p_quantity: qty,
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
          `Bạn không đủ **${shopItem.name}** trong kho để bán (hiện có **x${res.current_quantity ?? 0}**, cần **x${qty}**).`
        );
        return;
      }
      await message.reply("Không thể thực hiện giao dịch bán lúc này.");
      return;
    }

    await message.reply(
      `💰 Đã bán **x${qty} ${shopItem.name}** với giá **${shopItem.sellPrice}** điểm/món (nhận **+${res.total_gain}** điểm).\n` +
        `Kho còn: **x${res.remaining_quantity}** • Tổng điểm hiện tại: **${res.remaining_points}**.`
    );
    return;
  }

  // 3. Xem bảng shop (hỗ trợ !shop, !shop 2, !shop <từ_khóa>, !shop search <từ_khóa>)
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
        content: "Bảng shop này đang được mở bởi người khác. Hãy gõ `!shop` để mở bảng riêng của bạn.",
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
