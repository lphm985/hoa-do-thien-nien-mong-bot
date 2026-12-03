import {
  ActionRowBuilder,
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
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "open",
  aliases: ["mo", "tuihat", "gacha"],
  command: "!open [<tên_hoặc_mã_túi> [số_lượng] | info <tên_túi>]",
  description:
    "Mở Túi Hạt Gacha đang có trong kho để nhận hạt giống ngẫu nhiên hoặc xem tỉ lệ bên trong túi.",
};

type GachaPackRow = {
  pack_item_code: string;
  is_enabled: boolean;
  pity_threshold: number;
  sort_order: number;
};

type GachaPackItemRow = {
  id: string;
  pack_item_code: string;
  reward_item_code: string;
  quantity: number;
  weight: number;
  is_featured: boolean;
  is_active: boolean;
};

type PullResultEntry = {
  item_code: string;
  quantity: number;
  weight_kg: number | null;
  display_id?: string;
  is_featured?: boolean;
};

type OpenPackRpcResponse = {
  ok?: boolean;
  reason?: string;
  current_qty?: number;
  needed_qty?: number;
  pack_item_code?: string;
  opened_count?: number;
  remaining_packs?: number;
  pity_count?: number;
  pity_threshold?: number;
  results?: PullResultEntry[];
};

async function formatPullLines(results: PullResultEntry[]): Promise<string[]> {
  const grouped = new Map<
    string,
    { item_code: string; qty: number; is_featured: boolean }
  >();
  const weighted: PullResultEntry[] = [];

  for (const r of results) {
    if (r.weight_kg !== null && r.weight_kg !== undefined) {
      weighted.push(r);
    } else {
      const key = `${r.item_code}:${r.is_featured ? "1" : "0"}`;
      const cur = grouped.get(key) ?? {
        item_code: r.item_code,
        qty: 0,
        is_featured: Boolean(r.is_featured),
      };
      cur.qty += Number(r.quantity ?? 1);
      grouped.set(key, cur);
    }
  }

  const lines: string[] = [];
  for (const g of grouped.values()) {
    const def = await getItemByCode(g.item_code);
    const formatted = formatItemName(def?.name ?? g.item_code, def?.rarity);
    const star = g.is_featured ? " 🌟 **CỰC HIẾM!**" : "";
    lines.push(`• \`x${g.qty}\` ${formatted}${star}`);
  }

  for (const w of weighted) {
    const def = await getItemByCode(w.item_code);
    const formatted = formatItemName(def?.name ?? w.item_code, def?.rarity);
    const idTag = w.display_id ? ` • \`#${w.display_id}\`` : "";
    const star = w.is_featured ? " 🌟" : "";
    lines.push(`• \`${w.weight_kg}kg\` ${formatted}${idTag}${star}`);
  }

  return lines;
}

async function resolvePackItem(query: string) {
  const { data: packsData } = await supabase
    .from("discord_gacha_packs")
    .select("pack_item_code, is_enabled, pity_threshold, sort_order")
    .order("sort_order", { ascending: true });

  const packs = (packsData ?? []) as GachaPackRow[];
  if (packs.length === 0) return null;

  const q = query.trim().toLowerCase();
  const direct = packs.find((p) => p.pack_item_code.toLowerCase() === q);
  if (direct) return direct;

  const foundItem = await findItemByCodeOrName(query);
  if (foundItem) {
    const byItem = packs.find((p) => p.pack_item_code === foundItem.code);
    if (byItem) return byItem;
  }

  for (const p of packs) {
    const def = await getItemByCode(p.pack_item_code);
    if (def && def.name.toLowerCase().includes(q)) {
      return p;
    }
  }

  return null;
}

export async function execute(message: Message): Promise<void> {
  const rawArgs = message.content
    .trim()
    .replace(/^!(open|mo|tuihat|gacha)\b/i, "")
    .trim();

  // Nhánh 1: Xem tỉ lệ phần thưởng bên trong 1 túi (!open info <tên_túi>)
  const infoMatch = rawArgs.match(/^info(?:\s+(.+))?$/i);
  if (infoMatch) {
    const query = (infoMatch[1] ?? "").trim();
    if (!query) {
      await message.reply(
        "Nhập tên hoặc mã túi cần xem tỉ lệ! Ví dụ: `!open info Túi Hạt Thường`."
      );
      return;
    }

    const pack = await resolvePackItem(query);
    if (!pack) {
      await message.reply(`Không tìm thấy Túi Hạt nào khớp với \`${query}\`.`);
      return;
    }

    const [packDef, { data: poolData }, { data: pityRow }] = await Promise.all([
      getItemByCode(pack.pack_item_code),
      supabase
        .from("discord_gacha_pack_items")
        .select("*")
        .eq("pack_item_code", pack.pack_item_code)
        .eq("is_active", true)
        .gt("weight", 0)
        .order("weight", { ascending: false }),
      supabase
        .from("discord_user_gacha_pity")
        .select("pity_count")
        .eq("discord_id", message.author.id)
        .eq("pack_item_code", pack.pack_item_code)
        .maybeSingle(),
    ]);

    const pool = (poolData ?? []) as GachaPackItemRow[];
    const totalWeight = pool.reduce((s, r) => s + Number(r.weight), 0);

    const lines =
      pool.length === 0
        ? ["*Túi này chưa được cấu hình phần thưởng bên trong.*"]
        : await Promise.all(
            pool.map(async (r) => {
              const def = await getItemByCode(r.reward_item_code);
              const formatted = formatItemName(
                def?.name ?? r.reward_item_code,
                def?.rarity
              );
              const pct =
                totalWeight > 0
                  ? ((Number(r.weight) / totalWeight) * 100)
                      .toFixed(2)
                      .replace(/\.00$/, "")
                  : "0";
              const star = r.is_featured ? " 🌟" : "";
              return `• \`x${r.quantity}\` ${formatted}${star} — **${pct}%**`;
            })
          );

    const pityNote =
      pack.pity_threshold > 0
        ? `\nBảo hiểm vật phẩm 🌟: **${pityRow?.pity_count ?? 0}/${pack.pity_threshold}** lượt`
        : "";

    const embed = new EmbedBuilder()
      .setColor(0xa855f7)
      .setTitle(
        `🎲 Chi Tiết ${packDef?.name ?? pack.pack_item_code} (${pack.pack_item_code})`
      )
      .setDescription(
        `${packDef?.description ? `*${packDef.description}*\n` : ""}` +
          `Mở túi bằng lệnh: \`!open ${pack.pack_item_code} 1\`${pityNote}`
      )
      .addFields({
        name: "Tỉ lệ phần thưởng bên trong",
        value: lines.join("\n").slice(0, 1020),
        inline: false,
      })
      .setTimestamp();

    await message.reply({ embeds: [embed] });
    return;
  }

  // Nhánh 2: Mở trực tiếp túi hạt (!open <tên_hoặc_mã_túi> [số_lượng])
  if (rawArgs.length > 0) {
    let packQuery = rawArgs;
    let times = 1;

    const trailingNum = rawArgs.match(/^(.+?)\s+x?(\d+)$/i);
    if (trailingNum) {
      packQuery = trailingNum[1].trim();
      times = Math.max(
        1,
        Math.min(20, Number.parseInt(trailingNum[2], 10) || 1)
      );
    }

    const pack = await resolvePackItem(packQuery);
    if (!pack) {
      await message.reply(
        `Không tìm thấy Túi Hạt nào khớp với \`${packQuery}\`. Gõ \`!shop tui\` để xem danh sách các loại túi hạt!`
      );
      return;
    }

    const { data, error } = await supabase.rpc("open_gacha_pack", {
      p_discord_id: message.author.id,
      p_pack_item_code: pack.pack_item_code,
      p_times: times,
    });

    if (error) {
      console.error("Lỗi open_gacha_pack:", error);
      await message.reply("Có lỗi khi mở túi hạt, thử lại sau nhé.");
      return;
    }

    const res = data as OpenPackRpcResponse | null;
    const packDef = await getItemByCode(pack.pack_item_code);
    const packFormatted = formatItemName(
      packDef?.name ?? pack.pack_item_code,
      packDef?.rarity
    );

    if (!res?.ok) {
      if (res?.reason === "disabled") {
        await message.reply(`${packFormatted} hiện đang tạm đóng mở.`);
        return;
      }
      if (res?.reason === "empty_pool") {
        await message.reply(
          `${packFormatted} chưa có phần thưởng bên trong. Hãy cấu hình ở tab **Túi Hạt** trên trang \`/admin\`!`
        );
        return;
      }
      if (res?.reason === "not_enough_packs") {
        await message.reply(
          `Bạn không đủ ${packFormatted} trong kho (đang có **x${res.current_qty ?? 0}**, cần **x${times}**).\n` +
            `Mua thêm tại \`!shop tui\`!`
        );
        return;
      }
      await message.reply("Không thể mở túi hạt lúc này.");
      return;
    }

    const lines = await formatPullLines(res.results ?? []);
    const pityFooter =
      (res.pity_threshold ?? 0) > 0
        ? ` • Bảo hiểm 🌟: ${res.pity_count}/${res.pity_threshold}`
        : "";

    const embed = new EmbedBuilder()
      .setColor(0xf59e0b)
      .setTitle(`🎁 Mở x${res.opened_count} ${packDef?.name ?? pack.pack_item_code}`)
      .setDescription(lines.join("\n"))
      .setFooter({
        text: `Còn lại trong kho: x${res.remaining_packs ?? 0} túi${pityFooter}`,
        iconURL: message.client.user?.displayAvatarURL(),
      })
      .setTimestamp();

    await message.reply({ embeds: [embed] });
    return;
  }

  // Nhánh 3: Gõ !open không tham số -> Hiện túi hạt đang có trong kho + menu mở nhanh
  const [{ data: packsData }, { data: invData }] = await Promise.all([
    supabase
      .from("discord_gacha_packs")
      .select("pack_item_code, is_enabled, pity_threshold, sort_order")
      .order("sort_order", { ascending: true }),
    supabase
      .from("discord_user_items")
      .select("item_code, quantity")
      .eq("discord_id", message.author.id)
      .gt("quantity", 0),
  ]);

  const packs = (packsData ?? []) as GachaPackRow[];
  const invMap = new Map(
    (invData ?? []).map((r) => [r.item_code, Number(r.quantity)])
  );

  const ownedPacks = packs.filter((p) => (invMap.get(p.pack_item_code) ?? 0) > 0);

  if (ownedPacks.length === 0) {
    await message.reply(
      "🎒 Bạn chưa có **Túi Hạt** nào trong kho!\n" +
        "Hãy gõ **`!shop tui`** để xem và mua các loại Túi Hạt Gacha bằng điểm nhé."
    );
    return;
  }

  const ownedLines = await Promise.all(
    ownedPacks.map(async (p) => {
      const def = await getItemByCode(p.pack_item_code);
      const formatted = formatItemName(
        def?.name ?? p.pack_item_code,
        def?.rarity
      );
      const qty = invMap.get(p.pack_item_code) ?? 0;
      return `• \`x${qty}\` ${formatted} — \`!open ${p.pack_item_code} 1\``;
    })
  );

  const embed = new EmbedBuilder()
    .setColor(0xa855f7)
    .setTitle("🎒 Túi Hạt Gacha Trong Kho Của Bạn")
    .setDescription(ownedLines.join("\n"))
    .setFooter({
      text: "Chọn túi bên dưới để mở nhanh hoặc gõ !open <mã_túi> <số_lượng>",
      iconURL: message.client.user?.displayAvatarURL(),
    })
    .setTimestamp();

  const options = await Promise.all(
    ownedPacks.slice(0, 25).map(async (p) => {
      const def = await getItemByCode(p.pack_item_code);
      const qty = invMap.get(p.pack_item_code) ?? 0;
      return {
        label: `Mở 1x ${def?.name ?? p.pack_item_code}`,
        description: `Đang có: x${qty} túi • Mã: ${p.pack_item_code}`,
        value: `${p.pack_item_code}:1`,
      };
    })
  );

  const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`open_pack_${message.id}`)
      .setPlaceholder("🎁 Chọn Túi Hạt muốn mở ngay (x1)...")
      .addOptions(options)
  );

  const sentMsg = await message.reply({
    embeds: [embed],
    components: [row],
  });

  const collector = sentMsg.createMessageComponentCollector({
    componentType: ComponentType.StringSelect,
    time: 60_000,
  });

  collector.on("collect", async (interaction) => {
    if (interaction.user.id !== message.author.id) {
      await interaction.reply({
        content: "Menu này không phải của bạn. Hãy gõ `!open` nhé.",
        ephemeral: true,
      });
      return;
    }

    const [packCode, timesStr] = interaction.values[0].split(":");
    const times = Number.parseInt(timesStr, 10) || 1;

    const { data, error } = await supabase.rpc("open_gacha_pack", {
      p_discord_id: message.author.id,
      p_pack_item_code: packCode,
      p_times: times,
    });

    const res = data as OpenPackRpcResponse | null;
    if (error || !res?.ok) {
      await interaction.update({
        content: "Không thể mở túi hạt này lúc này (kiểm tra lại số lượng trong kho).",
        components: [],
      });
      return;
    }

    const packDef = await getItemByCode(packCode);
    const lines = await formatPullLines(res.results ?? []);
    const pityFooter =
      (res.pity_threshold ?? 0) > 0
        ? ` • Bảo hiểm 🌟: ${res.pity_count}/${res.pity_threshold}`
        : "";

    const resultEmbed = new EmbedBuilder()
      .setColor(0xf59e0b)
      .setTitle(`🎁 Mở x${res.opened_count} ${packDef?.name ?? packCode}`)
      .setDescription(lines.join("\n"))
      .setFooter({
        text: `Còn lại trong kho: x${res.remaining_packs ?? 0} túi${pityFooter}`,
        iconURL: message.client.user?.displayAvatarURL(),
      })
      .setTimestamp();

    await interaction.update({
      embeds: [resultEmbed],
      components: [],
    });
  });

  collector.on("end", async () => {
    await sentMsg.edit({ components: [] }).catch(() => {});
  });
}
