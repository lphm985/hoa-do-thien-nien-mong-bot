import { EmbedBuilder, type Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import { getUserActiveSeedEffects } from "../seedEffects.js";
import { supabase } from "../supabase.js";
import { buildShowcaseLines, getUserMaxShowcaseSlots } from "./showcase.js";

export const commandInfo: CommandMeta = {
  name: "stats",
  command: "!stats [@user]",
  description:
    "Xem hồ sơ điểm cầu nguyện, nông trại, kho đồ và tủ trưng bày vật phẩm.",
};

export async function execute(message: Message): Promise<void> {
  const targetUser = message.mentions.users.first() ?? message.author;
  const member = message.guild?.members.cache.get(targetUser.id);
  const displayName = member?.displayName ?? targetUser.displayName;

  const [
    { data: prayRow },
    { data: itemsData },
    { data: cropsData },
    { data: farmPlots },
    { data: userPlots },
    showcaseLines,
    maxShowcaseSlots,
    userEffects,
  ] = await Promise.all([
    supabase
      .from("discord_pray_stats")
      .select("*")
      .eq("discord_id", targetUser.id)
      .maybeSingle(),
    supabase
      .from("discord_user_items")
      .select("quantity")
      .eq("discord_id", targetUser.id)
      .gt("quantity", 0),
    supabase
      .from("discord_user_crops")
      .select("weight_kg, quantity")
      .eq("discord_id", targetUser.id)
      .gt("quantity", 0),
    supabase
      .from("discord_farm_plots")
      .select("seed_item_code, ready_at")
      .eq("discord_id", targetUser.id),
    supabase
      .from("discord_user_plots")
      .select("seed_item_code, ready_at")
      .eq("discord_id", targetUser.id),
    buildShowcaseLines(targetUser.id),
    getUserMaxShowcaseSlots(targetUser.id),
    getUserActiveSeedEffects(targetUser.id),
  ]);

  const points = Number(prayRow?.pray_points ?? 0);
  const totalPrayCount =
    prayRow?.pray_count !== undefined && prayRow?.pray_count !== null
      ? Number(prayRow.pray_count)
      : null;

  const normalQty = (itemsData ?? []).reduce(
    (sum, r) => sum + Number(r.quantity ?? 0),
    0
  );
  const cropQty = (cropsData ?? []).reduce(
    (sum, r) => sum + Number(r.quantity ?? 0),
    0
  );
  const totalBagItems = normalQty + cropQty;
  const totalCropKg =
    Math.round(
      (cropsData ?? []).reduce(
        (sum, r) => sum + Number(r.weight_kg ?? 0) * Number(r.quantity ?? 0),
        0
      ) * 10
    ) / 10;

  const plots =
    (farmPlots && farmPlots.length > 0 ? farmPlots : userPlots) ?? [];
  const nowMs = Date.now();
  const plantedCount = plots.filter((p) => Boolean(p.seed_item_code)).length;
  const readyCount = plots.filter(
    (p) =>
      Boolean(p.seed_item_code) &&
      p.ready_at &&
      new Date(p.ready_at).getTime() <= nowMs
  ).length;

  const embed = new EmbedBuilder()
    .setColor(0x38bdf8)
    .setAuthor({
      name: `Hồ Sơ Tu Luyện — ${displayName}`,
      iconURL: targetUser.displayAvatarURL({ size: 128 }),
    })
    .addFields(
      {
        name: "Điểm cầu nguyện",
        value: `**${points}** điểm${totalPrayCount !== null ? ` (${totalPrayCount} lần)` : ""}`,
        inline: true,
      },
      {
        name: "Kho đồ",
        value: `**${totalBagItems}** món${totalCropKg > 0 ? ` (${totalCropKg}kg)` : ""}`,
        inline: true,
      },
      {
        name: "Nông trại",
        value:
          plots.length > 0
            ? `${plantedCount}/${plots.length} ô trồng (${readyCount} chín)`
            : "Chưa mở ruộng",
        inline: true,
      },
      {
        name: `🏛️ Tủ Trưng Bày (${showcaseLines.length}/${maxShowcaseSlots})`,
        value:
          showcaseLines.length > 0
            ? showcaseLines.join("\n").slice(0, 1020)
            : "*Chưa trưng bày vật phẩm nào. Dùng `!showcase <ID_6_số>` để cất đồ xịn!*",
        inline: false,
      },
      ...(userEffects.activeLines.length > 0
        ? [
            {
              name: "✨ Hiệu ứng ruộng đang kích hoạt",
              value: userEffects.activeLines.join(" • "),
              inline: false,
            },
          ]
        : [])
    )
    .setFooter({
      text: "Xem mã ID 6 số của cây trong !bag info <tên cây>",
      iconURL: message.client.user?.displayAvatarURL(),
    })
    .setTimestamp();

  await message.reply({ embeds: [embed] });
}
