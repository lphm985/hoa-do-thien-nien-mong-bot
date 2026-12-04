import { EmbedBuilder, type Message } from "discord.js";
import type { CommandMeta } from "../commandLoader.js";
import { getMutationMap, runWeatherTickNow } from "../mutations.js";
import { supabase } from "../supabase.js";

export const commandInfo: CommandMeta = {
  name: "weather",
  aliases: ["thoitiet", "tt"],
  command: "!weather",
  description:
    "Xem thời tiết hiện tại, số ô ngẫu nhiên roll mỗi nhịp và các đột biến có thể xuất hiện.",
};

export async function execute(message: Message): Promise<void> {
  await runWeatherTickNow();

  const [{ data: state }, mutMap] = await Promise.all([
    supabase.from("discord_weather_state").select("*").eq("id", 1).maybeSingle(),
    getMutationMap(),
  ]);

  if (!state?.current_weather_code) {
    await message.reply("Hiện chưa có dữ liệu thời tiết nào được kích hoạt.");
    return;
  }

  const [{ data: weather }, { data: poolRows }] = await Promise.all([
    supabase
      .from("discord_weathers")
      .select("*")
      .eq("code", state.current_weather_code)
      .maybeSingle(),
    supabase
      .from("discord_weather_mutations")
      .select("mutation_code, weight")
      .eq("weather_code", state.current_weather_code)
      .eq("is_active", true)
      .gt("weight", 0),
  ]);

  if (!weather) {
    await message.reply("Không tìm thấy cấu hình thời tiết hiện tại.");
    return;
  }

  const endsTs = Math.floor(new Date(state.ends_at).getTime() / 1000);
  const chancePct = Math.round(Number(weather.user_trigger_chance ?? 0) * 100);
  const tickSec = Number(weather.tick_interval_seconds ?? 300);
  const randomPlots = Number(weather.random_plot_count ?? 1);

  const totalW = (poolRows ?? []).reduce((s, r) => s + Number(r.weight), 0);
  const mutLines = (poolRows ?? []).map((r) => {
    const def = mutMap.get(String(r.mutation_code));
    const pct =
      totalW > 0
        ? ((Number(r.weight) / totalW) * 100).toFixed(1).replace(/\.0$/, "")
        : "0";
    const bonusPct = def ? Math.round(def.priceBonusMult * 100) : 0;
    return `• ${def ? `${def.icon} **${def.name}**` : r.mutation_code} — Tỉ lệ: **${pct}%** *(+${bonusPct}% giá bán)*`;
  });

  const embed = new EmbedBuilder()
    .setColor(0x38bdf8)
    .setTitle(`${weather.icon ?? "🌤️"} Thời Tiết Hiện Tại: ${weather.name}`)
    .setDescription(
      `${weather.description ? `*${weather.description}*\n\n` : ""}` +
        `⏳ Đổi thời tiết: <t:${endsTs}:R>\n` +
        `⏱️ Chu kỳ giáng đột biến: mỗi **${tickSec} giây**\n` +
        `🎲 Tỉ lệ trúng mỗi nhịp: **${chancePct}%**\n` +
        `🌾 Số ô ruộng roll ngẫu nhiên: **${randomPlots} ô / lần trúng** *(ô trống sẽ mất)*`
    )
    .addFields({
      name: "✨ Đột Biến Có Thể Xuất Hiện",
      value: mutLines.join("\n") || "*Thời tiết này không có đột biến nào.*",
      inline: false,
    })
    .setTimestamp();

  await message.reply({ embeds: [embed] });
}
