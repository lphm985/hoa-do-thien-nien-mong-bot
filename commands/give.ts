import {
  ActionRowBuilder,
  ComponentType,
  StringSelectMenuBuilder,
  type Message,
} from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import { findItemByCodeOrName, formatItemName } from "../items.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "give",
  command: "!give @user <item> [kg] [sl]",
  description:
    "Tặng vật phẩm hoặc chọn đúng cây theo số kg từ kho của bạn cho người khác.",
};

type TransferResult = {
  ok?: boolean;
  reason?: string;
  current_qty?: number;
  sender_qty?: number;
  receiver_qty?: number;
};

type UserCropRow = {
  weight_kg: number;
  mutation: string;
  quantity: number;
};

export async function execute(message: Message): Promise<void> {
  const targetUser = message.mentions.users.first();
  if (!targetUser) {
    await message.reply(
      "Cú pháp: `!give @nguoi_nhan <tên_vật_phẩm> [số_kg] [số_lượng]`\nVí dụ: `!give @ten Thanh Thủy Hoa 12.5kg` hoặc `!give @ten linh_huong 2`"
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
      "Bạn chưa nhập vật phẩm muốn tặng. Ví dụ: `!give @ten Thanh Thủy Hoa`"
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
    if (weightKg !== null) {
      const { data, error } = await supabase.rpc("transfer_user_crop", {
        p_sender_id: message.author.id,
        p_receiver_id: targetUser.id,
        p_item_code: itemDef.code,
        p_weight_kg: weightKg,
        p_mutation: "",
        p_quantity: quantity,
      });

      if (error) {
        console.error("Lỗi transfer_user_crop:", error);
        await message.reply("Có lỗi khi tặng cây, thử lại sau nhé.");
        return;
      }

      const res = data as TransferResult | null;
      if (!res?.ok) {
        await message.reply(
          `Bạn không đủ \`${weightKg}kg\` ${formattedItem} (hiện có **x${res?.current_qty ?? 0}**, cần **x${quantity}**).`
        );
        return;
      }

      await message.reply(
        `🎁 <@${message.author.id}> đã tặng \`x${quantity}\` ${formattedItem} (**${weightKg}kg**) cho <@${targetUser.id}>!\n` +
          `Mức ${weightKg}kg của bạn còn: **x${res.sender_qty}** | Kho của <@${targetUser.id}> có: **x${res.receiver_qty}**.`
      );
      return;
    }

    // Không chỉ định kg -> lấy các cây đủ số lượng trong kho
    const { data: cropRowsData } = await supabase
      .from("discord_user_crops")
      .select("weight_kg, mutation, quantity")
      .eq("discord_id", message.author.id)
      .eq("item_code", itemDef.code)
      .gte("quantity", quantity)
      .order("weight_kg", { ascending: false });

    const cropRows = (cropRowsData ?? []) as UserCropRow[];
    if (cropRows.length === 0) {
      await message.reply(
        `Bạn không có cây ${formattedItem} nào đủ số lượng **x${quantity}** để tặng.`
      );
      return;
    }

    if (cropRows.length === 1) {
      const w = Number(cropRows[0].weight_kg);
      const { data } = await supabase.rpc("transfer_user_crop", {
        p_sender_id: message.author.id,
        p_receiver_id: targetUser.id,
        p_item_code: itemDef.code,
        p_weight_kg: w,
        p_mutation: cropRows[0].mutation ?? "",
        p_quantity: quantity,
      });

      const res = data as TransferResult | null;
      if (!res?.ok) {
        await message.reply("Không thể thực hiện tặng cây lúc này.");
        return;
      }

      await message.reply(
        `🎁 <@${message.author.id}> đã tặng \`x${quantity}\` ${formattedItem} (**${w}kg**) cho <@${targetUser.id}>!\n` +
          `Mức ${w}kg của bạn còn: **x${res.sender_qty}** | Kho của <@${targetUser.id}> có: **x${res.receiver_qty}**.`
      );
      return;
    }

    // Nhiều mức kg -> hiện Menu chọn đúng cây muốn tặng
    const selectId = `give_crop_select_${message.id}`;
    const menuRow =
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(selectId)
          .setPlaceholder(`Chọn cây ${itemDef.name} muốn tặng...`)
          .addOptions(
            cropRows.slice(0, 25).map((r) => {
              const w = Number(r.weight_kg);
              return {
                label: `${w}kg (Hiện có: x${r.quantity})`,
                description: `Tặng x${quantity} cây ${w}kg cho ${targetUser.displayName}`,
                value: `${w}|${r.mutation ?? ""}`,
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

      const [chosenW, chosenMut] = selectInt.values[0].split("|");
      const weightNum = Number(chosenW);

      const { data } = await supabase.rpc("transfer_user_crop", {
        p_sender_id: message.author.id,
        p_receiver_id: targetUser.id,
        p_item_code: itemDef.code,
        p_weight_kg: weightNum,
        p_mutation: chosenMut ?? "",
        p_quantity: quantity,
      });

      const res = data as TransferResult | null;
      if (!res?.ok) {
        await selectInt.update({
          content: "Số lượng cây đã thay đổi, không thể hoàn tất việc tặng.",
          components: [],
        });
        return;
      }

      await selectInt.update({
        content:
          `🎁 <@${message.author.id}> đã tặng \`x${quantity}\` ${formattedItem} (**${weightNum}kg**) cho <@${targetUser.id}>!\n` +
          `Mức ${weightNum}kg của bạn còn: **x${res.sender_qty}** | Kho của <@${targetUser.id}> có: **x${res.receiver_qty}**.`,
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
