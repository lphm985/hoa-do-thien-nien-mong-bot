import { supabase } from "./supabase.js";

export type ItemDefinition = {
  code: string;
  name: string;
  rarity: string;
  dropRate: number;
  description: string;
  baseKg: number;
};

type DiscordItemRow = {
  code: string;
  name: string;
  rarity: string;
  drop_rate: number;
  description: string;
  is_active: boolean;
  base_kg: number | null;
};

const RARITY_CANONICAL_MAP: Record<string, string> = {
  "thường": "Thường",
  "quý": "Quý",
  "hiếm": "Quý",
  "tinh anh": "Tinh Anh",
  "sử thi": "Sử Thi",
  "huyền thoại": "Huyền Thoại",
  "truyền thuyết": "Huyền Thoại",
  "thần thoại": "Thần Thoại",
};

const RARITY_DOT_MAP: Record<string, string> = {
  "thường": "⚪",
  "quý": "🟢",
  "hiếm": "🟢",
  "tinh anh": "🔵",
  "sử thi": "🟣",
  "huyền thoại": "🟡",
  "truyền thuyết": "🟡",
  "thần thoại": "🔴",
};

const RARITY_EMBED_COLOR_MAP: Record<string, number> = {
  "thường": 0xffffff,
  "quý": 0x22c55e,
  "hiếm": 0x22c55e,
  "tinh anh": 0x3b82f6,
  "sử thi": 0xa855f7,
  "huyền thoại": 0xeab308,
  "truyền thuyết": 0xeab308,
  "thần thoại": 0xef4444,
};

export function normalizeRarity(rarity?: string | null): string {
  const key = (rarity ?? "thường").trim().toLowerCase();
  return RARITY_CANONICAL_MAP[key] ?? "Thường";
}

export function getRarityDot(rarity?: string | null): string {
  const key = (rarity ?? "thường").trim().toLowerCase();
  return RARITY_DOT_MAP[key] ?? "⚪";
}

export function formatItemName(name: string, rarity?: string | null): string {
  return `${getRarityDot(rarity)} **${name}**`;
}

export function getRarityEmbedColor(rarity?: string | null): number {
  const key = (rarity ?? "thường").trim().toLowerCase();
  return RARITY_EMBED_COLOR_MAP[key] ?? 0xffffff;
}

export function calcWeightedPrice(
  baseSellPrice: number,
  actualKg: number,
  baseKg: number
): number {
  if (baseSellPrice <= 0) return 0;
  if (baseKg <= 0 || actualKg <= 0) return baseSellPrice;
  return Math.max(1, Math.round(baseSellPrice * (actualKg / baseKg)));
}

export function colorizeItemName(name: string, rarity?: string | null): string {
  return formatItemName(name, rarity);
}

export function wrapAnsiBlock(lines: string[]): string {
  return lines.join("\n");
}

const CACHE_TTL_MS = 30_000;
let cachedItems: ItemDefinition[] = [];
let lastFetchedAt = 0;

export async function getActiveItems(
  forceRefresh = false
): Promise<ItemDefinition[]> {
  const now = Date.now();
  if (!forceRefresh && cachedItems.length > 0 && now - lastFetchedAt < CACHE_TTL_MS) {
    return cachedItems;
  }

  const { data, error } = await supabase
    .from("discord_items")
    .select("code, name, rarity, drop_rate, description, is_active, base_kg")
    .eq("is_active", true);

  if (error) {
    console.error("Lỗi tải danh sách vật phẩm từ Supabase:", error);
    return cachedItems;
  }

  const rows = (data ?? []) as DiscordItemRow[];
  cachedItems = rows.map((row) => ({
    code: row.code,
    name: row.name,
    rarity: row.rarity,
    dropRate: Number(row.drop_rate ?? 0),
    description: row.description ?? "",
    baseKg: Number(row.base_kg ?? 0),
  }));
  lastFetchedAt = now;

  return cachedItems;
}

export async function getItemByCode(
  code: string
): Promise<ItemDefinition | undefined> {
  const items = await getActiveItems();
  return items.find((item) => item.code === code);
}

function normalizeText(str: string): string {
  return str
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function removeAccents(str: string): string {
  return normalizeText(str)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d");
}

export async function findItemByCodeOrName(
  query: string
): Promise<ItemDefinition | undefined> {
  const cleaned = normalizeText(query);
  if (!cleaned) return undefined;

  const noAccentQuery = removeAccents(query);
  const items = await getActiveItems();

  return (
    items.find((item) => normalizeText(item.code) === cleaned) ??
    items.find((item) => normalizeText(item.name) === cleaned) ??
    items.find((item) => removeAccents(item.name) === noAccentQuery)
  );
}

export async function rollPrayItemDrop(): Promise<ItemDefinition | null> {
  const items = await getActiveItems();
  if (items.length === 0) return null;

  const roll = Math.random();
  let cumulative = 0;

  for (const item of items) {
    if (item.dropRate <= 0) continue;
    cumulative += item.dropRate;
    if (roll < cumulative) {
      return item;
    }
  }

  return null;
}

export async function grantItemToUser(
  discordId: string,
  itemCode: string,
  quantity = 1
): Promise<{ ok: boolean; newQuantity?: number }> {
  const { data, error } = await supabase.rpc("add_user_item", {
    p_discord_id: discordId,
    p_item_code: itemCode,
    p_quantity: quantity,
  });

  if (error) {
    console.error("Lỗi gọi Supabase RPC add_user_item:", error);
    return { ok: false };
  }

  return { ok: true, newQuantity: Number(data ?? quantity) };
}
