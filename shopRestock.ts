import crypto from "node:crypto";
import { supabase } from "./supabase.js";

export type RestockConfig = {
  restockEnabled: boolean;
  restockIntervalSeconds: number;
  restockSeedCount: number;
  restockEpoch: number;
};

export type ItemRestockStatus = {
  code: string;
  alwaysInStock: boolean;
  isStocked: boolean;
  stockedQty: number | null;
  maxBuyPerUser: number;
  userBought: number;
  userLimit: number | null;
  remainingForUser: number | null;
};

export type RestockSnapshot = {
  config: RestockConfig;
  cycleId: number;
  cycleKey: string;
  secondsUntilNextRestock: number;
  itemStatusMap: Map<string, ItemRestockStatus>;
};

const DEFAULT_RESTOCK_CONFIG: RestockConfig = {
  restockEnabled: false,
  restockIntervalSeconds: 300,
  restockSeedCount: 4,
  restockEpoch: 0,
};

function seededFloat(seedStr: string): number {
  const digest = crypto.createHash("sha256").update(seedStr).digest();
  const num = digest.readUInt32BE(0);
  return num / 0xffffffff;
}

function seededInt(seedStr: string, min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  if (hi <= lo) return lo;
  const digest = crypto.createHash("sha256").update(seedStr).digest();
  const num = digest.readUInt32BE(0);
  return lo + (num % (hi - lo + 1));
}

export async function getRestockSnapshot(
  playerId?: string
): Promise<RestockSnapshot> {
  let config: RestockConfig = { ...DEFAULT_RESTOCK_CONFIG };

  try {
    const { data: cfgRow, error: cfgErr } = await supabase
      .from("discord_shop_config")
      .select("*")
      .eq("id", 1)
      .maybeSingle();

    if (!cfgErr && cfgRow) {
      config = {
        restockEnabled: Boolean(cfgRow.restock_enabled),
        restockIntervalSeconds: Math.max(
          10,
          Number(cfgRow.restock_interval_seconds ?? 300)
        ),
        restockSeedCount: Math.max(
          0,
          Number(cfgRow.restock_seed_count ?? 4)
        ),
        restockEpoch: Math.max(0, Number(cfgRow.restock_epoch ?? 0)),
      };
    }
  } catch {
    // Fallback mặc định nếu chưa chạy SQL thêm cột restock
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const cycleId = Math.floor(nowSec / config.restockIntervalSeconds);
  const cycleKey = `${config.restockEpoch}:${cycleId}`;
  const secondsUntilNextRestock =
    (cycleId + 1) * config.restockIntervalSeconds - nowSec;

  const itemStatusMap = new Map<string, ItemRestockStatus>();
  if (!config.restockEnabled) {
    return {
      config,
      cycleId,
      cycleKey,
      secondsUntilNextRestock,
      itemStatusMap,
    };
  }

  const [{ data: itemsRows }, { data: packRows }, { data: purchaseRows }] =
    await Promise.all([
      supabase.from("discord_items").select("*").eq("is_active", true),
      supabase.from("discord_gacha_packs").select("pack_item_code"),
      playerId
        ? supabase
            .from("discord_shop_user_purchases")
            .select("item_code, bought_qty")
            .eq("discord_id", playerId)
            .eq("cycle_key", cycleKey)
        : Promise.resolve({ data: [] as Array<{ item_code: string; bought_qty: number }> }),
    ]);

  const packCodeSet = new Set(
    (packRows ?? []).map((p) => String(p.pack_item_code))
  );
  const boughtMap = new Map<string, number>();
  for (const p of purchaseRows ?? []) {
    boughtMap.set(String(p.item_code), Number(p.bought_qty ?? 0));
  }

  const buyableNonPacks = (itemsRows ?? []).filter((r) => {
    const code = String(r.code);
    if (packCodeSet.has(code)) return false;
    const basePrice = Math.max(0, Number(r.base_price ?? 0));
    return r.shop_buy_enabled !== false && basePrice > 0;
  });

  // Tách hạt luôn có hàng vs hạt random restock
  const randomPool = buyableNonPacks.filter(
    (r) => !Boolean(r.always_in_stock)
  );

  // Weighted random selection không lặp (deterministic theo cycleKey)
  const chosenSet = new Set<string>();
  const available = [...randomPool];
  const pickCount = Math.min(config.restockSeedCount, available.length);

  for (let step = 0; step < pickCount; step++) {
    const totalW = available.reduce(
      (s, r) => s + Math.max(0, Number(r.restock_weight ?? 100)),
      0
    );
    if (totalW <= 0) break;

    let roll = seededFloat(`restock_pick:${cycleKey}:${step}`) * totalW;
    let pickedIdx = 0;
    for (let i = 0; i < available.length; i++) {
      const w = Math.max(0, Number(available[i].restock_weight ?? 100));
      roll -= w;
      if (roll <= 0) {
        pickedIdx = i;
        break;
      }
    }
    const [picked] = available.splice(pickedIdx, 1);
    if (picked) {
      chosenSet.add(String(picked.code));
    }
  }

  for (const r of buyableNonPacks) {
    const code = String(r.code);
    const alwaysInStock = Boolean(r.always_in_stock);
    const maxBuyPerUser = Math.max(0, Number(r.max_buy_per_user ?? 0));
    const userBought = boughtMap.get(code) ?? 0;

    if (alwaysInStock) {
      const userLimit = maxBuyPerUser > 0 ? maxBuyPerUser : null;
      const remainingForUser =
        userLimit !== null ? Math.max(0, userLimit - userBought) : null;
      itemStatusMap.set(code, {
        code,
        alwaysInStock: true,
        isStocked: true,
        stockedQty: null,
        maxBuyPerUser,
        userBought,
        userLimit,
        remainingForUser,
      });
      continue;
    }

    const isStocked = chosenSet.has(code);
    if (!isStocked) {
      itemStatusMap.set(code, {
        code,
        alwaysInStock: false,
        isStocked: false,
        stockedQty: 0,
        maxBuyPerUser,
        userBought,
        userLimit: 0,
        remainingForUser: 0,
      });
      continue;
    }

    const minQty = Math.max(1, Number(r.restock_min_qty ?? 3));
    const maxQty = Math.max(minQty, Number(r.restock_max_qty ?? 8));
    const stockedQty = seededInt(`restock_qty:${cycleKey}:${code}`, minQty, maxQty);
    const userLimit =
      maxBuyPerUser > 0 ? Math.min(stockedQty, maxBuyPerUser) : stockedQty;
    const remainingForUser = Math.max(0, userLimit - userBought);

    itemStatusMap.set(code, {
      code,
      alwaysInStock: false,
      isStocked: true,
      stockedQty,
      maxBuyPerUser,
      userBought,
      userLimit,
      remainingForUser,
    });
  }

  return {
    config,
    cycleId,
    cycleKey,
    secondsUntilNextRestock,
    itemStatusMap,
  };
}

export async function recordUserRestockPurchase(
  playerId: string,
  cycleKey: string,
  itemCode: string,
  qty: number
): Promise<void> {
  const { data: existing } = await supabase
    .from("discord_shop_user_purchases")
    .select("bought_qty")
    .eq("discord_id", playerId)
    .eq("cycle_key", cycleKey)
    .eq("item_code", itemCode)
    .maybeSingle();

  const nextQty = Number(existing?.bought_qty ?? 0) + qty;
  await supabase.from("discord_shop_user_purchases").upsert(
    {
      discord_id: playerId,
      cycle_key: cycleKey,
      item_code: itemCode,
      bought_qty: nextQty,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "discord_id,cycle_key,item_code" }
  );
}

export async function forceRestockNow(): Promise<number> {
  const { data: cfgRow } = await supabase
    .from("discord_shop_config")
    .select("restock_epoch")
    .eq("id", 1)
    .maybeSingle();

  const nextEpoch = Number(cfgRow?.restock_epoch ?? 0) + 1;
  await supabase
    .from("discord_shop_config")
    .update({
      restock_epoch: nextEpoch,
      updated_at: new Date().toISOString(),
    })
    .eq("id", 1);
  return nextEpoch;
}
