import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type Message,
} from "discord.js";
import {
  findItemByCodeOrName,
  formatItemName,
  getItemByCode,
} from "../items.js";
import { supabase } from "../supabase.js";

export const commandInfo = {
  name: "trade",
  command: "!trade @user <món_bạn> [kg1] [sl1] <món_họ> [kg2] [sl2]",
  description:
    "Đề nghị trao đổi vật phẩm hoặc cây theo số kg chỉ định (cần đối phương bấm Đồng ý).",
};

export const buttonPrefixes = [
  "trade_accept:",
  "trade_decline:",
  "trade_cancel:",
];

const TRADE_TIMEOUT_SECONDS = 30;

type TradeRow = {
  id: string;
  requester_id: string;
  target_id: string;
  offer_item_code: string;
  offer_quantity: number;
  offer_weight_kg: number | null;
  offer_mutation: string;
  request_item_code: string;
  request_quantity: number;
  request_weight_kg: number | null;
  request_mutation: string;
  status: string;
  expires_at: string;
};

type AcceptTradeResult = {
  ok?: boolean;
  reason?: string;
  status?: string;
};

type ParsedSide = {
  itemCode: string;
  weightKg: number | null;
  quantity: number;
};

type UserCropRow = {
  weight_kg: number;
  mutation: string;
  quantity: number;
};

function parseSideTokens(tokens: string[]): ParsedSide | null {
  if (tokens.length === 0) return null;
  const copy = [...tokens];
  let quantity = 1;
  let weightKg: number | null = null;

  if (copy.length > 1 && /^\d+$/.test(copy[copy.length - 1])) {
    quantity = Math.max(1, Number.parseInt(copy.pop()!, 10));
  }
  if (
    copy.length > 1 &&
    /^(\d+(?:[.,]\d+)?)kg$/i.test(copy[copy.length - 1])
  ) {
    const m = copy.pop()!.match(/^(\d+(?:[.,]\d+)?)kg$/i);
    if (m) {
      weightKg = Math.round(Number(m[1].replace(",", ".")) * 10) / 10;
    }
  }

  const itemCode = copy.join(" ").trim();
  if (!itemCode) return null;
  return { itemCode, weightKg, quantity };
}

function parseTwoTradeSides(
  raw: string
): { left: ParsedSide; right: ParsedSide } | null {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;

  // Tách 2 vế dựa trên dấu phân cách số lượng hoặc hậu tố kg ở vế trái
  const splitIdx = tokens.findIndex(
    (t, idx) =>
      idx > 0 &&
      idx < tokens.length - 1 &&
      (/^\d+$/.test(t) || /^\d+(?:[.,]\d+)?kg$/i.test(t))
  );

  if (splitIdx !== -1) {
    // Nếu vế trái có cả <kg> và <sl> (vd: hoa 12.5kg 1 ...)
    let endLeft = splitIdx;
    if (
      /^\d+(?:[.,]\d+)?kg$/i.test(tokens[splitIdx]) &&
      splitIdx + 1 < tokens.length - 1 &&
      /^\d+$/.test(tokens[splitIdx + 1])
    ) {
      endLeft = splitIdx + 1;
    }
    const left = parseSideTokens(tokens.slice(0, endLeft + 1));
    const right = parseSideTokens(tokens.slice(endLeft + 1));
    if (left && right) return { left, right };
  }

  // Fallback nếu không ghi số lượng: từ đầu là món 1, phần còn lại là món 2
  const left = parseSideTokens([tokens[0]]);
  const right = parseSideTokens(tokens.slice(1));
  if (!left || !right) return null;
  return { left, right };
}

async function resolveCropVariant(params: {
  message: Message;
  ownerId: string;
  ownerLabel: string;
  itemName: string;
  itemRarity: string;
  itemCode: string;
  explicitWeight: number | null;
  quantity: number;
  stepTag: string;
}): Promise<{ ok: boolean; weightKg?: number; mutation?: string }> {
  const formatted = formatItemName(params.itemName, params.itemRarity);

  if (params.explicitWeight !== null) {
    const { data } = await supabase
      .from("discord_user_crops")
      .select("weight_kg, mutation, quantity")
      .eq("discord_id", params.ownerId)
      .eq("item_code", params.itemCode)
      .eq("weight_kg", params.explicitWeight)
      .gte("quantity", params.quantity)
      .maybeSingle();

    if (!data) {
      await params.message.reply(
        `${params.ownerLabel} không đủ \`${params.explicitWeight}kg\` ${formatted} (cần **x${params.quantity}**).`
      );
      return { ok: false };
    }
    return {
      ok: true,
      weightKg: Number(data.weight_kg),
      mutation: String(data.mutation ?? ""),
    };
  }

  const { data: rowsData } = await supabase
    .from("discord_user_crops")
    .select("weight_kg, mutation, quantity")
    .eq("discord_id", params.ownerId)
    .eq("item_code", params.itemCode)
    .gte("quantity", params.quantity)
    .order("weight_kg", { ascending: false });

  const rows = (rowsData ?? []) as UserCropRow[];
  if (rows.length === 0) {
    await params.message.reply(
      `${params.ownerLabel} không có cây ${formatted} nào đủ số lượng **x${params.quantity}**.`
    );
    return { ok: false };
  }

  if (rows.length === 1) {
    return {
      ok: true,
      weightKg: Number(rows[0].weight_kg),
      mutation: rows[0].mutation ?? "",
    };
  }

  const selectId = `trade_pick_${params.stepTag}_${params.message.id}`;
  const menuRow =
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(selectId)
        .setPlaceholder(`Chọn cây ${params.itemName} của ${params.ownerLabel}...`)
        .addOptions(
          rows.slice(0, 25).map((r) => {
            const w = Number(r.weight_kg);
            return {
              label: `${w}kg (Hiện có: x${r.quantity})`,
              description: `Chọn mức ${w}kg (x${params.quantity})`,
              value: `${w}|${r.mutation ?? ""}`,
            };
          })
        )
    );

  const promptMsg = await params.message.reply({
    content: `Chọn đúng cây ${formatted} (**x${params.quantity}**) của **${params.ownerLabel}**:`,
    components: [menuRow],
  });

  try {
    const selectInt = await promptMsg.awaitMessageComponent({
      componentType: ComponentType.StringSelect,
      time: 40_000,
      filter: (i) =>
        i.customId === selectId && i.user.id === params.message.author.id,
    });

    const [chosenW, chosenMut] = selectInt.values[0].split("|");
    await selectInt.update({
      content: `Đã chọn ${formatted} (**${chosenW}kg**).`,
      components: [],
    });

    return {
      ok: true,
      weightKg: Number(chosenW),
      mutation: chosenMut ?? "",
    };
  } catch {
    await promptMsg
      .edit({
        content: "⌛ Đã hết thời gian chọn cây trao đổi.",
        components: [],
      })
      .catch(() => {});
    return { ok: false };
  }
}

export async function execute(message: Message): Promise<void> {
  const targetUser = message.mentions.users.first();
  if (!targetUser) {
    await message.reply(
      "Cú pháp: `!trade @nguoi_doi <món_của_bạn> [kg1] [sl1] <món_của_họ> [kg2] [sl2]`\nVí dụ: `!trade @ten linh_huong 1 ngoc_boi_van_khi 1`"
    );
    return;
  }

  if (targetUser.id === message.author.id) {
    await message.reply("Bạn không thể tự trao đổi với chính mình!");
    return;
  }

  if (targetUser.bot) {
    await message.reply("Bạn không thể trao đổi vật phẩm với bot!");
    return;
  }

  const nowIso = new Date().toISOString();
  await supabase
    .from("discord_trade_offers")
    .update({ status: "expired" })
    .eq("status", "pending")
    .lt("expires_at", nowIso);

  const { data: activeTrades } = await supabase
    .from("discord_trade_offers")
    .select("id, requester_id, target_id, expires_at")
    .eq("status", "pending")
    .or(
      `requester_id.eq.${message.author.id},target_id.eq.${message.author.id},requester_id.eq.${targetUser.id},target_id.eq.${targetUser.id}`
    )
    .limit(1);

  if (activeTrades && activeTrades.length > 0) {
    const existing = activeTrades[0];
    const remain = Math.max(
      1,
      Math.ceil((new Date(existing.expires_at).getTime() - Date.now()) / 1000)
    );
    if (
      existing.requester_id === message.author.id ||
      existing.target_id === message.author.id
    ) {
      await message.reply(
        `Bạn đang có 1 giao dịch chưa kết thúc (tự hủy sau **${remain}s**). Hãy hoàn tất hoặc bấm **Hủy lời mời** trước khi tạo lời mời mới!`
      );
    } else {
      await message.reply(
        `<@${targetUser.id}> đang bận trong 1 giao dịch khác (tự hủy sau **${remain}s**), vui lòng đợi một lát!`
      );
    }
    return;
  }

  const rest = message.content
    .trim()
    .replace(/^!trade\s+/i, "")
    .replace(/<@!?\d+>/g, "")
    .trim();

  const parsed = parseTwoTradeSides(rest);
  if (!parsed) {
    await message.reply(
      "Thiếu thông tin vật phẩm trao đổi. Ví dụ: `!trade @ten linh_huong 1 ngoc_boi_van_khi 1`"
    );
    return;
  }

  const offerDef = await findItemByCodeOrName(parsed.left.itemCode);
  const requestDef = await findItemByCodeOrName(parsed.right.itemCode);

  if (!offerDef) {
    await message.reply(
      `Không tìm thấy vật phẩm bạn muốn đưa: \`${parsed.left.itemCode}\`.`
    );
    return;
  }
  if (!requestDef) {
    await message.reply(
      `Không tìm thấy vật phẩm bạn muốn nhận: \`${parsed.right.itemCode}\`.`
    );
    return;
  }

  let offerWeightKg: number | null = null;
  let offerMutation = "";
  let requestWeightKg: number | null = null;
  let requestMutation = "";

  // Kiểm tra / chọn biến thể vế của bạn
  if (offerDef.baseKg > 0) {
    const chosen = await resolveCropVariant({
      message,
      ownerId: message.author.id,
      ownerLabel: "Bạn",
      itemName: offerDef.name,
      itemRarity: offerDef.rarity,
      itemCode: offerDef.code,
      explicitWeight: parsed.left.weightKg,
      quantity: parsed.left.quantity,
      stepTag: "offer",
    });
    if (!chosen.ok) return;
    offerWeightKg = chosen.weightKg ?? null;
    offerMutation = chosen.mutation ?? "";
  } else {
    const { data: reqItem } = await supabase
      .from("discord_user_items")
      .select("quantity")
      .eq("discord_id", message.author.id)
      .eq("item_code", offerDef.code)
      .maybeSingle();

    if ((reqItem?.quantity ?? 0) < parsed.left.quantity) {
      await message.reply(
        `Bạn không đủ ${formatItemName(offerDef.name, offerDef.rarity)} để trao đổi (hiện có **x${reqItem?.quantity ?? 0}**, cần **x${parsed.left.quantity}**).`
      );
      return;
    }
  }

  // Kiểm tra / chọn biến thể vế của đối phương
  if (requestDef.baseKg > 0) {
    const chosen = await resolveCropVariant({
      message,
      ownerId: targetUser.id,
      ownerLabel: targetUser.displayName,
      itemName: requestDef.name,
      itemRarity: requestDef.rarity,
      itemCode: requestDef.code,
      explicitWeight: parsed.right.weightKg,
      quantity: parsed.right.quantity,
      stepTag: "request",
    });
    if (!chosen.ok) return;
    requestWeightKg = chosen.weightKg ?? null;
    requestMutation = chosen.mutation ?? "";
  } else {
    const { data: tgtItem } = await supabase
      .from("discord_user_items")
      .select("quantity")
      .eq("discord_id", targetUser.id)
      .eq("item_code", requestDef.code)
      .maybeSingle();

    if ((tgtItem?.quantity ?? 0) < parsed.right.quantity) {
      await message.reply(
        `<@${targetUser.id}> hiện không đủ ${formatItemName(requestDef.name, requestDef.rarity)} (chỉ có **x${tgtItem?.quantity ?? 0}**, cần **x${parsed.right.quantity}**).`
      );
      return;
    }
  }

  const expiresAt = new Date(
    Date.now() + TRADE_TIMEOUT_SECONDS * 1000
  ).toISOString();

  const { data: inserted, error } = await supabase
    .from("discord_trade_offers")
    .insert({
      requester_id: message.author.id,
      target_id: targetUser.id,
      offer_item_code: offerDef.code,
      offer_quantity: parsed.left.quantity,
      offer_weight_kg: offerWeightKg,
      offer_mutation: offerMutation,
      request_item_code: requestDef.code,
      request_quantity: parsed.right.quantity,
      request_weight_kg: requestWeightKg,
      request_mutation: requestMutation,
      status: "pending",
      expires_at: expiresAt,
    })
    .select("id")
    .single();

  if (error || !inserted) {
    console.error("Lỗi tạo lời mời trade:", error);
    await message.reply("Có lỗi khi tạo lời mời trao đổi, thử lại sau nhé.");
    return;
  }

  const tradeId = inserted.id as string;
  const offerKgText = offerWeightKg !== null ? ` (**${offerWeightKg}kg**)` : "";
  const requestKgText =
    requestWeightKg !== null ? ` (**${requestWeightKg}kg**)` : "";

  const embed = new EmbedBuilder()
    .setColor(0xa855f7)
    .setTitle("Lời Mời Trao Đổi Vật Phẩm")
    .setDescription(
      `<@${message.author.id}> muốn trao đổi với <@${targetUser.id}>.\nLời mời sẽ **tự động tiêu hủy sau ${TRADE_TIMEOUT_SECONDS} giây** nếu chưa được xác nhận.`
    )
    .addFields(
      {
        name: "Bên đề nghị đưa ra",
        value: `<@${message.author.id}>\n\`x${parsed.left.quantity}\` ${formatItemName(offerDef.name, offerDef.rarity)}${offerKgText}`,
        inline: true,
      },
      {
        name: "Yêu cầu nhận lại",
        value: `<@${targetUser.id}>\n\`x${parsed.right.quantity}\` ${formatItemName(requestDef.name, requestDef.rarity)}${requestKgText}`,
        inline: true,
      }
    )
    .setFooter({ text: `Hiệu lực ${TRADE_TIMEOUT_SECONDS}s • Mã: ${tradeId}` });

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`trade_accept:${tradeId}`)
      .setLabel("Đồng ý")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`trade_decline:${tradeId}`)
      .setLabel("Từ chối")
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`trade_cancel:${tradeId}`)
      .setLabel("Hủy lời mời")
      .setStyle(ButtonStyle.Secondary)
  );

  const sentMessage = await message.reply({
    content: `<@${targetUser.id}>`,
    embeds: [embed],
    components: [row],
  });

  setTimeout(async () => {
    try {
      const { data: expiredRow } = await supabase
        .from("discord_trade_offers")
        .update({ status: "expired" })
        .eq("id", tradeId)
        .eq("status", "pending")
        .select("id")
        .maybeSingle();

      if (expiredRow) {
        const expiredEmbed = EmbedBuilder.from(embed)
          .setColor(0x64748b)
          .setTitle("Lời Mời Trao Đổi Đã Tiêu Hủy (Hết 30s)");

        await sentMessage.edit({
          content: `⌛ Lời mời trao đổi giữa <@${message.author.id}> và <@${targetUser.id}> đã tự động tiêu hủy do quá **${TRADE_TIMEOUT_SECONDS} giây** không phản hồi.`,
          embeds: [expiredEmbed],
          components: [],
        });
      }
    } catch (err) {
      console.error("Lỗi khi tự động tiêu hủy lời mời trade:", err);
    }
  }, TRADE_TIMEOUT_SECONDS * 1000);
}

export async function handleTradeButton(
  interaction: ButtonInteraction
): Promise<void> {
  const [action, tradeId] = interaction.customId.split(":");
  if (
    !tradeId ||
    (action !== "trade_accept" &&
      action !== "trade_decline" &&
      action !== "trade_cancel")
  ) {
    return;
  }

  const { data: tradeData, error: fetchErr } = await supabase
    .from("discord_trade_offers")
    .select("*")
    .eq("id", tradeId)
    .maybeSingle();

  if (fetchErr || !tradeData) {
    await interaction.reply({
      content: "Không tìm thấy lời mời trao đổi này.",
      ephemeral: true,
    });
    return;
  }

  const trade = tradeData as TradeRow;

  if (trade.status !== "pending") {
    await interaction.reply({
      content: "Lời mời trao đổi này đã kết thúc hoặc đã bị tiêu hủy.",
      ephemeral: true,
    });
    return;
  }

  if (Date.now() > new Date(trade.expires_at).getTime()) {
    await supabase
      .from("discord_trade_offers")
      .update({ status: "expired" })
      .eq("id", tradeId)
      .eq("status", "pending");

    await interaction.update({
      content: `⌛ Lời mời trao đổi đã tự động tiêu hủy do quá **${TRADE_TIMEOUT_SECONDS} giây**.`,
      components: [],
    });
    return;
  }

  if (action === "trade_cancel") {
    if (interaction.user.id !== trade.requester_id) {
      await interaction.reply({
        content: `Chỉ người gửi (<@${trade.requester_id}>) mới có thể hủy lời mời này.`,
        ephemeral: true,
      });
      return;
    }

    await supabase
      .from("discord_trade_offers")
      .update({ status: "cancelled" })
      .eq("id", tradeId)
      .eq("status", "pending");

    await interaction.update({
      content: `🚫 <@${trade.requester_id}> đã **hủy** lời mời trao đổi với <@${trade.target_id}>.`,
      components: [],
    });
    return;
  }

  if (interaction.user.id !== trade.target_id) {
    await interaction.reply({
      content: `Chỉ <@${trade.target_id}> mới có quyền Đồng ý hoặc Từ chối lời mời này.`,
      ephemeral: true,
    });
    return;
  }

  if (action === "trade_decline") {
    await supabase
      .from("discord_trade_offers")
      .update({ status: "declined" })
      .eq("id", tradeId)
      .eq("status", "pending");

    await interaction.update({
      content: `❌ <@${trade.target_id}> đã **từ chối** lời mời trao đổi của <@${trade.requester_id}>.`,
      components: [],
    });
    return;
  }

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "accept_trade_offer",
    {
      p_trade_id: tradeId,
      p_actor_id: interaction.user.id,
    }
  );

  if (rpcErr) {
    console.error("Lỗi gọi RPC accept_trade_offer:", rpcErr);
    await interaction.reply({
      content: "Có lỗi khi hoàn tất trao đổi, thử lại sau nhé.",
      ephemeral: true,
    });
    return;
  }

  const res = rpcData as AcceptTradeResult | null;
  if (!res?.ok) {
    const reasonMap: Record<string, string> = {
      expired: `Lời mời trao đổi đã hết hạn sau ${TRADE_TIMEOUT_SECONDS} giây.`,
      already_closed:
        "Lời mời trao đổi này đã được xử lý hoặc đã hủy trước đó.",
      requester_missing_item: `<@${trade.requester_id}> hiện không còn đủ vật phẩm để giao dịch.`,
      target_missing_item: "Bạn hiện không còn đủ vật phẩm để hoàn tất trao đổi.",
    };
    await interaction.reply({
      content:
        reasonMap[res?.reason ?? ""] ?? "Không thể hoàn tất giao dịch lúc này.",
      ephemeral: true,
    });
    return;
  }

  const offerDef = await getItemByCode(trade.offer_item_code);
  const requestDef = await getItemByCode(trade.request_item_code);
  const offerFormatted = formatItemName(
    offerDef?.name ?? trade.offer_item_code,
    offerDef?.rarity
  );
  const requestFormatted = formatItemName(
    requestDef?.name ?? trade.request_item_code,
    requestDef?.rarity
  );
  const offerKgStr =
    trade.offer_weight_kg !== null ? ` (**${trade.offer_weight_kg}kg**)` : "";
  const requestKgStr =
    trade.request_weight_kg !== null
      ? ` (**${trade.request_weight_kg}kg**)`
      : "";

  await interaction.update({
    content:
      `✅ **Trao đổi thành công!**\n` +
      `• <@${trade.requester_id}> nhận \`x${trade.request_quantity}\` ${requestFormatted}${requestKgStr} và giao \`x${trade.offer_quantity}\` ${offerFormatted}${offerKgStr}.\n` +
      `• <@${trade.target_id}> nhận \`x${trade.offer_quantity}\` ${offerFormatted}${offerKgStr} và giao \`x${trade.request_quantity}\` ${requestFormatted}${requestKgStr}.`,
    components: [],
  });
}

export const handleButton = handleTradeButton;
