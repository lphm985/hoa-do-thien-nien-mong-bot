import {
  ActionRowBuilder,
  ComponentType,
  StringSelectMenuBuilder,
  type Message,
} from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import {
  findItemByCodeOrName,
  formatItemName,
  getItemByCode,
} from "../items.js";
import {
  extractMutationCodes,
  formatMutationBadges,
  getMutationMap,
} from "../mutations.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "give",
  command: "!give @user <#ID | item> [kg] [sl]",
  description:
    "Tặng vật phẩm hoặc chọn đúng cây (kèm chỉ số kg & đột biến) từ kho của bạn cho người khác.",
};

type TransferResult = {
  ok?: boolean;
  reason?: string;
  current_qty?: number;
  sender_qty?: number;
  receiver_qty?: number;
  display_id?: string;
  mutations?: string[];
};

type UserCropRow = {
  display_id: string | null;
  item_code: string;
  weight_kg: number;
  mutation: string | null;
  mutations: string[] | null;
  quantity: number;
};

export async function execute(message: Message): Promise<void> {
  const targetUser = message.mentions.users.first();
  if (!targetUser) {
    await message.reply(
      "Cú pháp: `!give @nguoi_nhan <#ID | tên_vật_phẩm> [số_kg] [số_lượng]`\n" +
        "Ví dụ: `!give @ten #482910`, `!give @ten Thanh Thủy Hoa 12.5kg` hoặc `!give @ten linh_huong 2`"
    );
    return;
  }

  if (targetUser.id === message.author.id) {
    await message.reply("Bạn không thể tự tặng vật phẩm cho chính mình!");
    return;
  }

  if (targetUser.bot) {
    await message.reply("Bạn không thể tặng vật phẩm cho bot!");
    return;
  }

  const withoutCmd = message.content
    .trim()
    .replace(/^!give\s+/i, "")
    .replace(/<@!?\d+>/g, "")
    .trim();

  if (!withoutCmd) {
    await message.reply(
      "Bạn chưa nhập vật phẩm muốn tặng. Ví dụ: `!give @ten Thanh Thủy Hoa` hoặc `!give @ten #482910`"
    );
    return;
  }

  // Nhánh 0: Tặng trực tiếp nông sản bằng mã ID 6 số (!give @ten #482910 [sl])
  const idMatch = withoutCmd.match(/^#?(\d{6})(?:\s+(\d+))?$/);
  if (idMatch) {
    const targetDisplayId = idMatch[1];
    const qty = idMatch[2]
      ? Math.max(1, Number.parseInt(idMatch[2], 10))
      : 1;

    const [{ data: cropRow }, mutMap] = await Promise.all([
      supabase
        .from("discord_user_crops")
        .select("*")
        .eq("discord_id", message.author.id)
        .eq("display_id", targetDisplayId)
        .gt("quantity", 0)
        .maybeSingle(),
      getMutationMap().catch(() => new Map()),
    ]);

    if (!cropRow) {
      await message.reply(
        `Không tìm thấy cây có mã \`#${targetDisplayId}\` trong kho của bạn.`
      );
      return;
    }

    const row = cropRow as UserCropRow;
    const w = Number(row.weight_kg);
    const { data, error } = await supabase.rpc("transfer_user_crop", {
      p_sender_id: message.author.id,
      p_receiver_id: targetUser.id,
      p_item_code: row.item_code,
      p_weight_kg: w,
      p_mutation: row.mutation ?? "",
      p_quantity: qty,
      p_display_id: targetDisplayId,
    });

    if (error) {
      console.error("Lỗi transfer_user_crop theo display_id:", error);
      await message.reply("Có lỗi khi tặng cây, thử lại sau nhé.");
      return;
    }

    const res = data as TransferResult | null;
    if (!res?.ok) {
      await message.reply(
        `Bạn không đủ số lượng cây \`#${targetDisplayId}\` (hiện có **x${res?.current_qty ?? 0}**).`
      );
      return;
    }

    const def = await getItemByCode(row.item_code);
    const formattedItem = formatItemName(
      def?.name ?? row.item_code,
      def?.rarity
    );
    const mutCodes = extractMutationCodes(row);
    const mutBadge = formatMutationBadges(mutCodes, mutMap);
    const mutStr = mutBadge ? ` • ${mutBadge}` : "";

    await message.reply(
      `🎁 <@${message.author.id}> đã tặng \`x${qty}\` ${formattedItem} (**${w}kg** • \`#${res.display_id ?? targetDisplayId}\`${mutStr}) cho <@${targetUser.id}>!`
    );
    return;
  }

  const parts = withoutCmd.split(/\s+/).filter(Boolean);
  let quantity = 1;
  let weightKg: number | null = null;

  if (parts.length > 1 && /^\d+$/.test(parts[parts.length - 1])) {
    quantity = Math.max(1, Number.parseInt(parts.pop()!, 10));
  }

  if (
    parts.length > 1 &&
    /^(\d+(?:[.,]\d+)?)kg$/i.test(parts[parts.length - 1])
  ) {
    const m = parts.pop()!.match(/^(\d+(?:[.,]\d+)?)kg$/i);
    if (m) {
      weightKg = Math.round(Number(m[1].replace(",", ".")) * 10) / 10;
    }
  }

  const itemQuery = parts.join(" ");
  const itemDef = await findItemByCodeOrName(itemQuery);
  if (!itemDef) {
    await message.reply(
      `Không tìm thấy vật phẩm \`${itemQuery}\`. Hãy kiểm tra lại tên trong \`!bag\`.`
    );
    return;
  }

  const formattedItem = formatItemName(itemDef.name, itemDef.rarity);

  // Nhánh 1: Nông sản có cân nặng (baseKg > 0)
  if (itemDef.baseKg > 0) {
    const mutMap = await getMutationMap().catch(() => new Map());

    let query = supabase
      .from("discord_user_crops")
      .select("*")
      .eq("discord_id", message.author.id)
      .eq("item_code", itemDef.code)
      .gte("quantity", quantity)
      .order("weight_kg", { ascending: false });

    if (weightKg !== null) {
      query = query.eq("weight_kg", weightKg);
    }

    const { data: cropRowsData, error: fetchErr } = await query;
    if (fetchErr) {
      console.error("Lỗi đọc discord_user_crops trong give:", fetchErr);
      await message.reply("Có lỗi khi đọc kho nông sản, thử lại sau nhé.");
      return;
    }

    const cropRows = (cropRowsData ?? []) as UserCropRow[];
    if (cropRows.length === 0) {
      const kgHint = weightKg !== null ? ` mức \`${weightKg}kg\`` : "";
      await message.reply(
        `Bạn không có cây ${formattedItem}${kgHint} nào đủ số lượng **x${quantity}** để tặng.`
      );
      return;
    }

    // Nếu chỉ có đúng 1 cây khớp -> chuyển trực tiếp và giữ nguyên mutations
    if (cropRows.length === 1) {
      const chosen = cropRows[0];
      const w = Number(chosen.weight_kg);
      const { data, error } = await supabase.rpc("transfer_user_crop", {
        p_sender_id: message.author.id,
        p_receiver_id: targetUser.id,
        p_item_code: itemDef.code,
        p_weight_kg: w,
        p_mutation: chosen.mutation ?? "",
        p_quantity: quantity,
        p_display_id: chosen.display_id ?? null,
      });

      if (error) {
        console.error("Lỗi transfer_user_crop:", error);
        await message.reply("Có lỗi khi tặng cây, thử lại sau nhé.");
        return;
      }

      const res = data as TransferResult | null;
      if (!res?.ok) {
        await message.reply("Không thể thực hiện tặng cây lúc này.");
        return;
      }

      const mutCodes = extractMutationCodes(chosen);
      const mutBadge = formatMutationBadges(mutCodes, mutMap);
      const mutStr = mutBadge ? ` • ${mutBadge}` : "";
      const idStr = res.display_id ? ` • \`#${res.display_id}\`` : "";

      await message.reply(
        `🎁 <@${message.author.id}> đã tặng \`x${quantity}\` ${formattedItem} (**${w}kg**${idStr}${mutStr}) cho <@${targetUser.id}>!`
      );
      return;
    }

    // Nhiều cây khớp -> hiện Menu chọn chính xác từng cây (kèm ID & đột biến)
    const selectId = `give_crop_select_${message.id}`;
    const menuRow =
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(selectId)
          .setPlaceholder(`Chọn cây ${itemDef.name} muốn tặng...`)
          .addOptions(
            cropRows.slice(0, 25).map((r, idx) => {
              const w = Number(r.weight_kg);
              const mutCodes = extractMutationCodes(r);
              const mutNames = mutCodes
                .map((c) => mutMap.get(c)?.name ?? c)
                .join(", ");
              const idLabel = r.display_id ? `#${r.display_id} • ` : "";
              const mutLabel = mutNames ? ` [${mutNames}]` : "";

              return {
                label: `${idLabel}${w}kg${mutLabel} (x${r.quantity})`.slice(0, 100),
                description: `Tặng x${quantity} cây này cho ${targetUser.displayName}`.slice(
                  0,
                  100
                ),
                value: String(idx),
              };
            })
          )
      );

    const promptMsg = await message.reply({
      content: `Chọn đúng cây ${formattedItem} (**x${quantity}**) bạn muốn tặng cho <@${targetUser.id}>:`,
      components: [menuRow],
    });

    try {
      const selectInt = await promptMsg.awaitMessageComponent({
        componentType: ComponentType.StringSelect,
        time: 45_000,
        filter: (i) =>
          i.customId === selectId && i.user.id === message.author.id,
      });

      const chosenIdx = Number.parseInt(selectInt.values[0], 10);
      const chosen = cropRows[chosenIdx];
      if (!chosen) {
        await selectInt.update({
          content: "Không tìm thấy lựa chọn hợp lệ.",
          components: [],
        });
        return;
      }

      const weightNum = Number(chosen.weight_kg);
      const { data, error } = await supabase.rpc("transfer_user_crop", {
        p_sender_id: message.author.id,
        p_receiver_id: targetUser.id,
        p_item_code: itemDef.code,
        p_weight_kg: weightNum,
        p_mutation: chosen.mutation ?? "",
        p_quantity: quantity,
        p_display_id: chosen.display_id ?? null,
      });

      if (error) {
        console.error("Lỗi transfer_user_crop sau khi chọn:", error);
        await selectInt.update({
          content: "Có lỗi khi chuyển cây, thử lại sau nhé.",
          components: [],
        });
        return;
      }

      const res = data as TransferResult | null;
      if (!res?.ok) {
        await selectInt.update({
          content: "Số lượng cây đã thay đổi, không thể hoàn tất việc tặng.",
          components: [],
        });
        return;
      }

      const mutCodes = extractMutationCodes(chosen);
      const mutBadge = formatMutationBadges(mutCodes, mutMap);
      const mutStr = mutBadge ? ` • ${mutBadge}` : "";
      const idStr = res.display_id ? ` • \`#${res.display_id}\`` : "";

      await selectInt.update({
        content:
          `🎁 <@${message.author.id}> đã tặng \`x${quantity}\` ${formattedItem} (**${weightNum}kg**${idStr}${mutStr}) cho <@${targetUser.id}>!`,
        components: [],
      });
    } catch {
      await promptMsg
        .edit({
          content: "⌛ Đã hết thời gian chọn cây để tặng.",
          components: [],
        })
        .catch(() => {});
    }
    return;
  }

  // Nhánh 2: Vật phẩm thường không có kg
  const { data, error } = await supabase.rpc("transfer_user_item", {
    p_sender_id: message.author.id,
    p_receiver_id: targetUser.id,
    p_item_code: itemDef.code,
    p_quantity: quantity,
  });

  if (error) {
    console.error("Lỗi gọi Supabase RPC transfer_user_item:", error);
    await message.reply("Có lỗi khi chuyển vật phẩm, thử lại sau nhé.");
    return;
  }

  const res = data as TransferResult | null;
  if (!res?.ok) {
    if (res?.reason === "insufficient_item") {
      await message.reply(
        `Bạn không đủ ${formattedItem} (hiện có **x${res.current_qty ?? 0}**, cần **x${quantity}**).`
      );
      return;
    }
    await message.reply("Không thể thực hiện tặng vật phẩm lúc này.");
    return;
  }

  await message.reply(
    `🎁 <@${message.author.id}> đã tặng \`x${quantity}\` ${formattedItem} cho <@${targetUser.id}>!\n` +
      `Kho của bạn còn: **x${res.sender_qty}** | Kho của <@${targetUser.id}> có: **x${res.receiver_qty}**.`
  );
}
