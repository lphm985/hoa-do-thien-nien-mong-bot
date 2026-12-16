import { supabase } from "./supabase.js";

export type ConsumableEffectType = "protect_plot" | "boost_plot_kg";

export type ConsumableEffectDef = {
  item_code: string;
  effect_type: ConsumableEffectType;
  effect_value: number;
  duration_seconds: number;
  is_active: boolean;
  description: string;
};

export const CONSUMABLE_EFFECT_META: Record<
  ConsumableEffectType,
  {
    icon: string;
    label: string;
  }
> = {
  protect_plot: {
    icon: "🛡️",
    label: "Bảo vệ ô ruộng khỏi bị !steal",
  },
  boost_plot_kg: {
    icon: "⚖️",
    label: "Tăng % cân nặng (kg) cho ô ruộng",
  },
};

let consumableCache = new Map<string, ConsumableEffectDef>();
let consumableCacheAt = 0;
const CACHE_TTL_MS = 30_000;

function normalizeConsumableRow(r: Record<string, unknown>): ConsumableEffectDef {
  const rawType = String(r.effect_type ?? "protect_plot") as ConsumableEffectType;
  const effectType: ConsumableEffectType =
    rawType in CONSUMABLE_EFFECT_META ? rawType : "protect_plot";

  return {
    item_code: String(r.item_code ?? "").trim(),
    effect_type: effectType,
    effect_value: Math.max(0, Number(r.effect_value ?? 0)),
    duration_seconds: Math.max(0, Number(r.duration_seconds ?? 0)),
    is_active: r.is_active !== false,
    description: String(r.description ?? ""),
  };
}

export async function getConsumableEffectsMap(
  forceRefresh = false
): Promise<Map<string, ConsumableEffectDef>> {
  const now = Date.now();
  if (
    !forceRefresh &&
    consumableCache.size > 0 &&
    now - consumableCacheAt < CACHE_TTL_MS
  ) {
    return consumableCache;
  }

  try {
    const { data, error } = await supabase
      .from("discord_consumable_effects")
      .select("*")
      .eq("is_active", true);

    if (error) return consumableCache;

    const next = new Map<string, ConsumableEffectDef>();
    for (const raw of (data ?? []) as Array<Record<string, unknown>>) {
      const def = normalizeConsumableRow(raw);
      if (def.item_code) {
        next.set(def.item_code, def);
      }
    }
    consumableCache = next;
    consumableCacheAt = now;
    return next;
  } catch {
    return consumableCache;
  }
}

export async function getAllConsumableEffectsRaw(): Promise<
  ConsumableEffectDef[]
> {
  try {
    const { data, error } = await supabase
      .from("discord_consumable_effects")
      .select("*")
      .order("item_code", { ascending: true });
    if (error) return [];
    return ((data ?? []) as Array<Record<string, unknown>>).map(
      normalizeConsumableRow
    );
  } catch {
    return [];
  }
}

export function formatConsumableEffectLine(def: ConsumableEffectDef): string {
  const meta = CONSUMABLE_EFFECT_META[def.effect_type];
  if (def.effect_type === "protect_plot") {
    const durText =
      def.duration_seconds > 0
        ? `trong **${def.duration_seconds}s**`
        : "**cho đến khi thu hoạch**";
    return `${meta.icon} Bảo vệ ô ruộng không bị trộm ${durText}${def.description ? ` — *${def.description}*` : ""}`;
  }
  return `${meta.icon} Tăng **+${def.effect_value}% kg** khi thu hoạch ô ruộng${def.description ? ` — *${def.description}*` : ""}`;
}
