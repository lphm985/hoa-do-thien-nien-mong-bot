import { supabase } from "./supabase.js";

export type ImportSummary = {
  ok: boolean;
  imported: {
    items: number;
    weathers: number;
    mutations: number;
    weather_mutations: number;
  };
  errors: string[];
};

function toNum(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNum(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function toBool(val: unknown, fallback: boolean): boolean {
  if (typeof val === "boolean") return val;
  if (val === "true" || val === 1 || val === "1") return true;
  if (val === "false" || val === 0 || val === "0") return false;
  return fallback;
}

function normalizeItemRow(raw: Record<string, unknown>) {
  const code = String(raw.code ?? "").trim();
  const name = String(raw.name ?? "").trim();
  if (!code || !name) {
    throw new Error(`Item thiếu 'code' hoặc 'name': ${JSON.stringify(raw)}`);
  }

  const itemType = String(raw.item_type ?? raw.type ?? "crop").trim();
  const baseKg = toNum(raw.base_kg ?? raw.baseKg, 0);

  return {
    code,
    name,
    icon: String(raw.icon ?? raw.emoji ?? "🌿").trim(),
    description: String(raw.description ?? "").trim(),
    item_type: itemType,
    rarity: String(raw.rarity ?? "Thường").trim(),
    buy_price: Math.max(0, Math.round(toNum(raw.buy_price ?? raw.buyPrice, 0))),
    sell_price: Math.max(0, Math.round(toNum(raw.sell_price ?? raw.sellPrice, 0))),
    base_kg: baseKg,
    min_kg: toNullableNum(raw.min_kg ?? raw.minKg),
    max_kg: toNullableNum(raw.max_kg ?? raw.maxKg),
    grow_seconds: Math.max(
      0,
      Math.round(toNum(raw.grow_seconds ?? raw.growSeconds, 0))
    ),
    harvest_item_code: raw.harvest_item_code
      ? String(raw.harvest_item_code).trim()
      : raw.harvestItemCode
        ? String(raw.harvestItemCode).trim()
        : null,
    harvest_qty: Math.max(
      1,
      Math.round(toNum(raw.harvest_qty ?? raw.harvestQty, 1))
    ),
    is_shop_buyable: toBool(
      raw.is_shop_buyable ?? raw.in_shop ?? raw.buyable,
      itemType === "seed"
    ),
    is_shop_sellable: toBool(
      raw.is_shop_sellable ?? raw.sellable,
      true
    ),
    is_enabled: toBool(raw.is_enabled, true),
    metadata:
      raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {},
    updated_at: new Date().toISOString(),
  };
}

function normalizeWeatherRow(raw: Record<string, unknown>) {
  const code = String(raw.code ?? "").trim();
  const name = String(raw.name ?? "").trim();
  if (!code || !name) {
    throw new Error(`Weather thiếu 'code' hoặc 'name': ${JSON.stringify(raw)}`);
  }

  return {
    code,
    name,
    icon: String(raw.icon ?? "🌤️").trim(),
    description: String(raw.description ?? "").trim(),
    duration_seconds: Math.max(
      60,
      Math.round(toNum(raw.duration_seconds ?? raw.durationSeconds, 1800))
    ),
    tick_interval_seconds: Math.max(
      15,
      Math.round(
        toNum(raw.tick_interval_seconds ?? raw.tickIntervalSeconds, 300)
      )
    ),
    user_trigger_chance: Math.max(
      0,
      Math.min(
        1,
        toNum(raw.user_trigger_chance ?? raw.userTriggerChance, 0.35)
      )
    ),
    random_plot_count: Math.max(
      1,
      Math.round(toNum(raw.random_plot_count ?? raw.randomPlotCount, 1))
    ),
    weight: Math.max(0, Math.round(toNum(raw.weight, 100))),
    is_enabled: toBool(raw.is_enabled, true),
    updated_at: new Date().toISOString(),
  };
}

function normalizeMutationRow(raw: Record<string, unknown>) {
  const code = String(raw.code ?? "").trim();
  const name = String(raw.name ?? "").trim();
  if (!code || !name) {
    throw new Error(`Mutation thiếu 'code' hoặc 'name': ${JSON.stringify(raw)}`);
  }

  return {
    code,
    name,
    icon: String(raw.icon ?? "✨").trim(),
    description: String(raw.description ?? "").trim(),
    price_bonus_mult: Math.max(
      0,
      toNum(raw.price_bonus_mult ?? raw.priceBonusMult, 0.5)
    ),
    max_per_crop: Math.max(
      1,
      Math.round(toNum(raw.max_per_crop ?? raw.maxPerCrop, 1))
    ),
    is_enabled: toBool(raw.is_enabled, true),
    updated_at: new Date().toISOString(),
  };
}

function normalizeWeatherMutationRow(raw: Record<string, unknown>) {
  const weatherCode = String(
    raw.weather_code ?? raw.weatherCode ?? ""
  ).trim();
  const mutationCode = String(
    raw.mutation_code ?? raw.mutationCode ?? ""
  ).trim();

  if (!weatherCode || !mutationCode) {
    throw new Error(
      `WeatherMutation thiếu 'weather_code' hoặc 'mutation_code': ${JSON.stringify(raw)}`
    );
  }

  return {
    weather_code: weatherCode,
    mutation_code: mutationCode,
    weight: Math.max(0, Math.round(toNum(raw.weight, 100))),
    is_active: toBool(raw.is_active, true),
  };
}

export async function importAdminJsonPayload(
  rawInput: unknown
): Promise<ImportSummary> {
  const parsed =
    typeof rawInput === "string" ? JSON.parse(rawInput) : rawInput;

  const itemBuckets: Record<string, unknown>[] = [];
  const weatherBuckets: Record<string, unknown>[] = [];
  const mutationBuckets: Record<string, unknown>[] = [];
  const wmBuckets: Record<string, unknown>[] = [];
  const errors: string[] = [];

  const classifyObject = (obj: Record<string, unknown>) => {
    if ("weather_code" in obj || "weatherCode" in obj) {
      wmBuckets.push(obj);
    } else if (
      "tick_interval_seconds" in obj ||
      "tickIntervalSeconds" in obj ||
      "random_plot_count" in obj ||
      "randomPlotCount" in obj ||
      "user_trigger_chance" in obj
    ) {
      weatherBuckets.push(obj);
    } else if (
      "price_bonus_mult" in obj ||
      "priceBonusMult" in obj ||
      "max_per_crop" in obj
    ) {
      mutationBuckets.push(obj);
    } else {
      itemBuckets.push(obj);
    }
  };

  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (entry && typeof entry === "object") {
        classifyObject(entry as Record<string, unknown>);
      }
    }
  } else if (parsed && typeof parsed === "object") {
    const root = parsed as Record<string, unknown>;
    const hasExplicitArrays =
      Array.isArray(root.items) ||
      Array.isArray(root.weathers) ||
      Array.isArray(root.mutations) ||
      Array.isArray(root.weather_mutations);

    if (hasExplicitArrays) {
      if (Array.isArray(root.items)) itemBuckets.push(...root.items);
      if (Array.isArray(root.weathers)) weatherBuckets.push(...root.weathers);
      if (Array.isArray(root.mutations))
        mutationBuckets.push(...root.mutations);
      if (Array.isArray(root.weather_mutations))
        wmBuckets.push(...root.weather_mutations);
    } else {
      classifyObject(root);
    }
  } else {
    throw new Error("Dữ liệu JSON phải là Object hoặc Array hợp lệ.");
  }

  const imported = {
    items: 0,
    weathers: 0,
    mutations: 0,
    weather_mutations: 0,
  };

  // 1. Nạp discord_items
  if (itemBuckets.length > 0) {
    const validItems = [];
    for (const raw of itemBuckets) {
      try {
        validItems.push(normalizeItemRow(raw));
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    if (validItems.length > 0) {
      const { error } = await supabase
        .from("discord_items")
        .upsert(validItems, { onConflict: "code" });
      if (error) errors.push(`Lỗi upsert discord_items: ${error.message}`);
      else imported.items = validItems.length;
    }
  }

  // 2. Nạp discord_weathers
  if (weatherBuckets.length > 0) {
    const validWeathers = [];
    for (const raw of weatherBuckets) {
      try {
        validWeathers.push(normalizeWeatherRow(raw));
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    if (validWeathers.length > 0) {
      const { error } = await supabase
        .from("discord_weathers")
        .upsert(validWeathers, { onConflict: "code" });
      if (error) errors.push(`Lỗi upsert discord_weathers: ${error.message}`);
      else imported.weathers = validWeathers.length;
    }
  }

  // 3. Nạp discord_mutations
  if (mutationBuckets.length > 0) {
    const validMutations = [];
    for (const raw of mutationBuckets) {
      try {
        validMutations.push(normalizeMutationRow(raw));
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    if (validMutations.length > 0) {
      const { error } = await supabase
        .from("discord_mutations")
        .upsert(validMutations, { onConflict: "code" });
      if (error) errors.push(`Lỗi upsert discord_mutations: ${error.message}`);
      else imported.mutations = validMutations.length;
    }
  }

  // 4. Nạp discord_weather_mutations (chạy sau weathers & mutations để đảm bảo khóa ngoại)
  if (wmBuckets.length > 0) {
    const validWm = [];
    for (const raw of wmBuckets) {
      try {
        validWm.push(normalizeWeatherMutationRow(raw));
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    if (validWm.length > 0) {
      const { error } = await supabase
        .from("discord_weather_mutations")
        .upsert(validWm, { onConflict: "weather_code,mutation_code" });
      if (error)
        errors.push(`Lỗi upsert discord_weather_mutations: ${error.message}`);
      else imported.weather_mutations = validWm.length;
    }
  }

  return {
    ok: errors.length === 0,
    imported,
    errors,
  };
}
