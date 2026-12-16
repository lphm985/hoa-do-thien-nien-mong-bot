import { supabase } from "./supabase.js";

export type SeedEffectType =
  | "sell_bonus_pct"
  | "weather_mutation_chance"
  | "rare_mutation_weight_pct"
  | "weight_bonus_pct"
  | "grow_speed_pct";

export type SeedEffectStackMode = "unique" | "sum" | "max";

export type SeedEffectDef = {
  id: string;
  seed_item_code: string;
  effect_type: SeedEffectType;
  effect_value: number;
  stack_mode: SeedEffectStackMode;
  max_total_value: number;
  require_mature: boolean;
  is_active: boolean;
  description: string;
};

export const SEED_EFFECT_META: Record<
  SeedEffectType,
  {
    icon: string;
    label: string;
    shortLabel: string;
    unit: string;
  }
> = {
  sell_bonus_pct: {
    icon: "💰",
    label: "Tăng % tiền bán nông sản",
    shortLabel: "tiền bán",
    unit: "%",
  },
  weather_mutation_chance: {
    icon: "🌩️",
    label: "Tăng % tỉ lệ trúng đột biến thời tiết",
    shortLabel: "tỉ lệ đột biến",
    unit: "%",
  },
  rare_mutation_weight_pct: {
    icon: "✨",
    label: "Tăng % tỉ lệ ra đột biến hiếm",
    shortLabel: "đột biến hiếm",
    unit: "%",
  },
  weight_bonus_pct: {
    icon: "⚖️",
    label: "Tăng % cân nặng (kg) khi thu hoạch",
    shortLabel: "kg thu hoạch",
    unit: "%",
  },
  grow_speed_pct: {
    icon: "⚡",
    label: "Giảm % thời gian lớn khi gieo hạt",
    shortLabel: "tốc độ lớn",
    unit: "%",
  },
};

export const STACK_MODE_LABELS: Record<SeedEffectStackMode, string> = {
  unique: "unique (1 lần / loại hạt)",
  sum: "sum (cộng dồn từng ô)",
  max: "max (lấy ô cao nhất)",
};

export type UserActiveEffectsResult = {
  totals: Record<SeedEffectType, number>;
  activeLines: string[];
};

let effectsCache: Map<string, SeedEffectDef[]> = new Map();
let effectsCacheAt = 0;
const CACHE_TTL_MS = 30_000;

function normalizeEffectRow(r: Record<string, unknown>): SeedEffectDef {
  const rawType = String(r.effect_type ?? "sell_bonus_pct") as SeedEffectType;
  const effectType: SeedEffectType =
    rawType in SEED_EFFECT_META ? rawType : "sell_bonus_pct";

  const rawMode = String(r.stack_mode ?? "unique") as SeedEffectStackMode;
  const stackMode: SeedEffectStackMode =
    rawMode in STACK_MODE_LABELS ? rawMode : "unique";

  return {
    id: String(r.id ?? ""),
    seed_item_code: String(r.seed_item_code ?? "").trim(),
    effect_type: effectType,
    effect_value: Number(r.effect_value ?? 0),
    stack_mode: stackMode,
    max_total_value: Math.max(0, Number(r.max_total_value ?? 0)),
    require_mature: Boolean(r.require_mature),
    is_active: r.is_active !== false,
    description: String(r.description ?? ""),
  };
}

export async function getSeedEffectsMap(
  forceRefresh = false
): Promise<Map<string, SeedEffectDef[]>> {
  const now = Date.now();
  if (
    !forceRefresh &&
    effectsCache.size > 0 &&
    now - effectsCacheAt < CACHE_TTL_MS
  ) {
    return effectsCache;
  }

  try {
    const { data, error } = await supabase
      .from("discord_seed_effects")
      .select("*")
      .eq("is_active", true);

    if (error) {
      return effectsCache;
    }

    const next = new Map<string, SeedEffectDef[]>();
    for (const raw of (data ?? []) as Array<Record<string, unknown>>) {
      const def = normalizeEffectRow(raw);
      if (!def.seed_item_code) continue;
      const list = next.get(def.seed_item_code) ?? [];
      list.push(def);
      next.set(def.seed_item_code, list);
    }

    effectsCache = next;
    effectsCacheAt = now;
    return next;
  } catch {
    return effectsCache;
  }
}

export async function getAllSeedEffectsRaw(): Promise<SeedEffectDef[]> {
  try {
    const { data, error } = await supabase
      .from("discord_seed_effects")
      .select("*")
      .order("seed_item_code", { ascending: true });
    if (error) return [];
    return ((data ?? []) as Array<Record<string, unknown>>).map(
      normalizeEffectRow
    );
  } catch {
    return [];
  }
}

export async function getSeedEffectsForItem(
  seedCode: string
): Promise<SeedEffectDef[]> {
  const map = await getSeedEffectsMap();
  return map.get(seedCode) ?? [];
}

export function formatSeedEffectLine(eff: SeedEffectDef): string {
  const meta = SEED_EFFECT_META[eff.effect_type];
  const sign = eff.effect_type === "grow_speed_pct" ? "-" : "+";
  const cond = eff.require_mature ? "chỉ khi đã chín" : "ngay khi trồng";
  const cap =
    eff.max_total_value > 0 ? `, trần ${eff.max_total_value}%` : "";
  const extra = eff.description ? ` — *${eff.description}*` : "";
  return `${meta.icon} **${sign}${eff.effect_value}${meta.unit}** ${meta.shortLabel} *(${eff.stack_mode}${cap}, ${cond})*${extra}`;
}

export async function getUserActiveSeedEffects(
  playerId: string
): Promise<UserActiveEffectsResult> {
  const totals: Record<SeedEffectType, number> = {
    sell_bonus_pct: 0,
    weather_mutation_chance: 0,
    rare_mutation_weight_pct: 0,
    weight_bonus_pct: 0,
    grow_speed_pct: 0,
  };

  const effectsMap = await getSeedEffectsMap();
  if (effectsMap.size === 0) {
    return { totals, activeLines: [] };
  }

  const { data: plotsData } = await supabase
    .from("discord_farm_plots")
    .select("plot_index, seed_item_code, ready_at")
    .eq("discord_id", playerId)
    .not("seed_item_code", "is", null);

  const plots = (plotsData ?? []) as Array<{
    plot_index: number;
    seed_item_code: string | null;
    ready_at: string | null;
  }>;

  if (plots.length === 0) {
    return { totals, activeLines: [] };
  }

  const nowMs = Date.now();

  // Gom giá trị theo (effect_type -> seed_item_code -> các lần kích hoạt)
  const uniqueTracker = new Map<string, number>();
  const sumTracker = new Map<SeedEffectType, number>();
  const maxTracker = new Map<SeedEffectType, number>();
  const capTracker = new Map<SeedEffectType, number>();

  for (const plot of plots) {
    const seedCode = plot.seed_item_code;
    if (!seedCode) continue;
    const defs = effectsMap.get(seedCode);
    if (!defs || defs.length === 0) continue;

    const isMature = Boolean(
      plot.ready_at && new Date(plot.ready_at).getTime() <= nowMs
    );

    for (const def of defs) {
      if (def.require_mature && !isMature) continue;
      if (def.effect_value <= 0) continue;

      if (def.max_total_value > 0) {
        const prevCap = capTracker.get(def.effect_type) ?? 0;
        capTracker.set(
          def.effect_type,
          prevCap > 0 ? Math.max(prevCap, def.max_total_value) : def.max_total_value
        );
      }

      if (def.stack_mode === "unique") {
        const key = `${def.effect_type}::${seedCode}`;
        const prev = uniqueTracker.get(key) ?? 0;
        if (def.effect_value > prev) {
          uniqueTracker.set(key, def.effect_value);
        }
      } else if (def.stack_mode === "sum") {
        sumTracker.set(
          def.effect_type,
          (sumTracker.get(def.effect_type) ?? 0) + def.effect_value
        );
      } else if (def.stack_mode === "max") {
        const prev = maxTracker.get(def.effect_type) ?? 0;
        if (def.effect_value > prev) {
          maxTracker.set(def.effect_type, def.effect_value);
        }
      }
    }
  }

  for (const [key, val] of uniqueTracker.entries()) {
    const effType = key.split("::")[0] as SeedEffectType;
    totals[effType] += val;
  }
  for (const [effType, val] of sumTracker.entries()) {
    totals[effType] += val;
  }
  for (const [effType, val] of maxTracker.entries()) {
    totals[effType] = Math.max(totals[effType], val);
  }

  for (const effType of Object.keys(totals) as SeedEffectType[]) {
    const cap = capTracker.get(effType) ?? 0;
    if (cap > 0 && totals[effType] > cap) {
      totals[effType] = cap;
    }
    totals[effType] = Math.round(totals[effType] * 100) / 100;
  }

  const activeLines: string[] = [];
  for (const effType of Object.keys(totals) as SeedEffectType[]) {
    const val = totals[effType];
    if (val <= 0) continue;
    const meta = SEED_EFFECT_META[effType];
    const sign = effType === "grow_speed_pct" ? "-" : "+";
    activeLines.push(`${meta.icon} **${sign}${val}%** ${meta.shortLabel}`);
  }

  return { totals, activeLines };
}
