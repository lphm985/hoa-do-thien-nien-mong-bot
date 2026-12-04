import { supabase } from "./supabase.js";

export type MutationDef = {
  code: string;
  name: string;
  icon: string;
  description: string;
  priceBonusMult: number;
  maxPerCrop: number;
};

export type WeatherDef = {
  code: string;
  name: string;
  icon: string;
  description: string;
  durationSeconds: number;
  tickIntervalSeconds: number;
  userTriggerChance: number;
  randomPlotCount: number;
  weight: number;
};

let mutationCache = new Map<string, MutationDef>();
let mutationCacheAt = 0;
const CACHE_TTL_MS = 30_000;

export async function getMutationMap(
  forceRefresh = false
): Promise<Map<string, MutationDef>> {
  const now = Date.now();
  if (!forceRefresh && mutationCache.size > 0 && now - mutationCacheAt < CACHE_TTL_MS) {
    return mutationCache;
  }

  const { data, error } = await supabase
    .from("discord_mutations")
    .select("code, name, icon, description, price_bonus_mult, max_per_crop");

  if (error) {
    console.error("Lỗi tải discord_mutations:", error);
    return mutationCache;
  }

  const next = new Map<string, MutationDef>();
  for (const r of data ?? []) {
    next.set(String(r.code), {
      code: String(r.code),
      name: String(r.name),
      icon: String(r.icon ?? "✨"),
      description: String(r.description ?? ""),
      priceBonusMult: Number(r.price_bonus_mult ?? 0),
      maxPerCrop: Number(r.max_per_crop ?? 1),
    });
  }

  mutationCache = next;
  mutationCacheAt = now;
  return next;
}

// Chuẩn hóa danh sách mutation từ cột mutations (text[]) hoặc cột mutation cũ (text)
export function extractMutationCodes(row: {
  mutations?: string[] | null;
  mutation?: string | null;
}): string[] {
  if (Array.isArray(row.mutations) && row.mutations.length > 0) {
    return row.mutations.map((m) => String(m).trim()).filter(Boolean);
  }
  if (typeof row.mutation === "string" && row.mutation.trim() !== "") {
    return row.mutation
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
  }
  return [];
}

// Hiển thị đẹp danh sách nhiều đột biến trên 1 cây
export function formatMutationBadges(
  codes: string[],
  mutMap: Map<string, MutationDef>
): string {
  if (!codes || codes.length === 0) return "";
  return codes
    .map((c) => {
      const def = mutMap.get(c);
      return def ? `${def.icon} **${def.name}**` : `✨ **${c}**`;
    })
    .join(" • ");
}

// Tính hệ số nhân giá bán từ nhiều đột biến (cộng dồn phần thưởng thêm để cân bằng)
export function calcMutationPriceMultiplier(
  codes: string[],
  mutMap: Map<string, MutationDef>
): number {
  if (!codes || codes.length === 0) return 1;
  let totalBonus = 0;
  for (const c of codes) {
    const def = mutMap.get(c);
    if (def && def.priceBonusMult > 0) {
      totalBonus += def.priceBonusMult;
    }
  }
  return Math.max(1, 1 + totalBonus);
}

// Chạy nhịp thời tiết & roll mutation (gọi định kỳ mỗi 15 giây trong bot.ts)
export async function runWeatherTickNow(forceWeatherCode?: string) {
  const { data, error } = await supabase.rpc("process_weather_tick", {
    p_force_weather_code: forceWeatherCode ?? null,
  });

  if (error) {
    console.error("Lỗi gọi process_weather_tick:", error);
    return null;
  }

  const res = data as {
    ok: boolean;
    weather_changed?: boolean;
    weather_code?: string;
    weather_name?: string;
    weather_icon?: string;
    ends_at?: string;
    tick_interval_seconds?: number;
    user_trigger_chance?: number;
    random_plot_count?: number;
    ticks_processed?: number;
    mutation_hits?: number;
    mutation_misses?: number;
  } | null;

  if (res?.ok && (res.weather_changed || (res.mutation_hits ?? 0) > 0)) {
    console.log(
      `[Weather] ${res.weather_icon ?? ""} ${res.weather_name ?? res.weather_code} | changed=${Boolean(res.weather_changed)} | ticks=${res.ticks_processed ?? 0} | hits=${res.mutation_hits ?? 0}`
    );
  }

  return res;
}

let weatherTimerStarted = false;

export function startWeatherLoop(): void {
  if (weatherTimerStarted) return;
  weatherTimerStarted = true;

  void runWeatherTickNow();
  setInterval(() => {
    void runWeatherTickNow();
  }, 15_000);
}
