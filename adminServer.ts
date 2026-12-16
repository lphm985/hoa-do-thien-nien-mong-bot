import http from "node:http";
import { URLSearchParams } from "node:url";
import { supabase } from "./supabase.js";
import { getActiveItems, getRarityDot, normalizeRarity } from "./items.js";
import { getMutationMap, runWeatherTickNow } from "./mutations.js";
import {
  CONSUMABLE_EFFECT_META,
  getAllConsumableEffectsRaw,
  getConsumableEffectsMap,
  type ConsumableEffectType,
} from "./consumables.js";
import {
  getAllSeedEffectsRaw,
  getSeedEffectsMap,
  SEED_EFFECT_META,
  STACK_MODE_LABELS,
  type SeedEffectType,
  type SeedEffectStackMode,
} from "./seedEffects.js";
import { getShopSnapshot } from "./shopPricing.js";
import { forceRestockNow, getRestockSnapshot } from "./shopRestock.js";
import { attachWebAppWebSocket, handleWebAppRequest } from "./webApp.js";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function readFormBody(req: http.IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 500_000) {
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => resolve(new URLSearchParams(raw)));
    req.on("error", reject);
  });
}

function checkPassword(input: string | null): boolean {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) return false;
  return input === expected;
}

function renderLoginPage(): string {
  return [
    "<!doctype html>",
    '<html lang="vi">',
    "<head>",
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    "  <title>Đăng nhập Quản Trị</title>",
    "  <style>",
    "    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; }",
    "    .card { background: #1e293b; padding: 24px; border-radius: 12px; width: 100%; max-width: 360px; }",
    "    input, button { width: 100%; padding: 10px 12px; margin-top: 12px; border-radius: 8px; border: 1px solid #334155; box-sizing: border-box; font-size: 15px; }",
    "    input { background: #0f172a; color: #fff; }",
    "    button { background: #f59e0b; color: #0f172a; font-weight: 700; border: none; cursor: pointer; }",
    "  </style>",
    "</head>",
    "<body>",
    '  <form class="card" method="GET" action="/admin">',
    '    <h2 style="margin:0 0 8px">Hoạ Đồ — Quản Trị</h2>',
    '    <p style="margin:0;color:#94a3b8;font-size:14px">Nhập mật khẩu ADMIN_PASSWORD để quản lý.</p>',
    '    <input type="password" name="pw" placeholder="Mật khẩu quản trị" required />',
    '    <button type="submit">Mở trang quản lý</button>',
    "  </form>",
    "</body>",
    "</html>",
  ].join("\n");
}

type JsonRecipeInput = {
  seed_code?: unknown;
  seed_item_code?: unknown;
  harvest_code?: unknown;
  harvest_item_code?: unknown;
  quantity?: unknown;
  harvest_quantity?: unknown;
  grow_seconds?: unknown;
};

type JsonItemInput = {
  code?: unknown;
  name?: unknown;
  rarity?: unknown;
  drop_percent?: unknown;
  base_kg?: unknown;
  description?: unknown;
  is_active?: unknown;
  buy_price?: unknown;
  base_buy_price?: unknown;
  base_price?: unknown;
  sell_price?: unknown;
  base_sell_price?: unknown;
  can_buy?: unknown;
  shop_buy_enabled?: unknown;
  is_shop_buyable?: unknown;
  can_sell?: unknown;
  shop_sell_enabled?: unknown;
  is_shop_sellable?: unknown;
  harvest_code?: unknown;
  harvest_item_code?: unknown;
  harvest_qty?: unknown;
  harvest_quantity?: unknown;
  grow_seconds?: unknown;
  recipe?: JsonRecipeInput | null;
};

type JsonWeatherInput = {
  code?: unknown;
  name?: unknown;
  icon?: unknown;
  description?: unknown;
  duration_seconds?: unknown;
  tick_interval_seconds?: unknown;
  user_trigger_chance?: unknown;
  random_plot_count?: unknown;
  weight?: unknown;
};

type JsonMutationInput = {
  code?: unknown;
  name?: unknown;
  icon?: unknown;
  description?: unknown;
  price_bonus_mult?: unknown;
  max_per_crop?: unknown;
};

type JsonWeatherMutationInput = {
  weather_code?: unknown;
  mutation_code?: unknown;
  weight?: unknown;
  is_active?: unknown;
};

export function startAdminAndHealthServer(): void {
  const port = process.env.PORT || 3000;

  const server = http.createServer(async (req, res) => {
    try {
      if (await handleWebAppRequest(req, res)) return;

      const reqUrl = new URL(
        req.url ?? "/",
        `http://${req.headers.host ?? "localhost"}`
      );

      if (
        (req.method === "GET" || req.method === "HEAD") &&
        reqUrl.pathname === "/"
      ) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end("Bot Hoa Do Thien Nien Mong dang hoat dong!");
        }
        return;
      }

      // 1. Lưu vật phẩm (Tab 1)
      if (req.method === "POST" && reqUrl.pathname === "/admin/save") {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const originalCode = (form.get("original_code") ?? "").trim().toLowerCase();
          const code = (form.get("code") ?? "").trim().toLowerCase();
          const name = (form.get("name") ?? "")
            .normalize("NFC")
            .trim()
            .replace(/\s+/g, " ");
          const rarity = normalizeRarity(form.get("rarity") ?? "Thường");
          const dropPercent = Number(form.get("drop_percent") ?? "0");
          const baseKgRaw = Number(form.get("base_kg") ?? "0");
          const baseKg = Number.isNaN(baseKgRaw)
            ? 0
            : Math.max(0, Math.round(baseKgRaw * 100) / 100);
          const description = (form.get("description") ?? "").trim();
          const isActive = form.get("is_active") === "on";

          if (
            !code ||
            !name ||
            Number.isNaN(dropPercent) ||
            dropPercent < 0 ||
            dropPercent > 100
          ) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Dữ liệu không hợp lệ. <a href='javascript:history.back()'>Quay lại</a></h3>"
            );
            return;
          }

          const nowIso = new Date().toISOString();
          let saveError: { message: string } | null = null;

          if (originalCode && originalCode !== code) {
            const { data: dupRow } = await supabase
              .from("discord_items")
              .select("code")
              .eq("code", code)
              .maybeSingle();

            if (dupRow) {
              res.writeHead(409, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Mã mới <code>${escapeHtml(code)}</code> đã tồn tại, không thể đổi đè! <a href='javascript:history.back()'>Quay lại</a></h3>`
              );
              return;
            }

            const { data: oldItemRow } = await supabase
              .from("discord_items")
              .select("*")
              .eq("code", originalCode)
              .maybeSingle();

            if (!oldItemRow) {
              saveError = { message: `Không tìm thấy vật phẩm gốc ${originalCode}` };
            } else {
              const { error: insNewErr } = await supabase
                .from("discord_items")
                .insert({
                  ...oldItemRow,
                  code,
                  name,
                  rarity,
                  drop_rate: dropPercent / 100,
                  base_kg: baseKg,
                  description,
                  is_active: isActive,
                  updated_at: nowIso,
                });

              if (insNewErr) {
                saveError = insNewErr;
              } else {
                await Promise.all([
                  supabase
                    .from("discord_crop_recipes")
                    .update({ seed_item_code: code })
                    .eq("seed_item_code", originalCode),
                  supabase
                    .from("discord_crop_recipes")
                    .update({ harvest_item_code: code })
                    .eq("harvest_item_code", originalCode),
                  supabase
                    .from("discord_gacha_packs")
                    .update({ pack_item_code: code })
                    .eq("pack_item_code", originalCode),
                  supabase
                    .from("discord_gacha_pack_items")
                    .update({ pack_item_code: code })
                    .eq("pack_item_code", originalCode),
                  supabase
                    .from("discord_gacha_pack_items")
                    .update({ reward_item_code: code })
                    .eq("reward_item_code", originalCode),
                  supabase
                    .from("discord_seed_effects")
                    .update({ seed_item_code: code })
                    .eq("seed_item_code", originalCode),
                  supabase
                    .from("discord_farm_plots")
                    .update({ seed_item_code: code })
                    .eq("seed_item_code", originalCode),
                  supabase
                    .from("discord_user_items")
                    .update({ item_code: code })
                    .eq("item_code", originalCode),
                  supabase
                    .from("discord_user_crops")
                    .update({ item_code: code })
                    .eq("item_code", originalCode),
                  supabase
                    .from("discord_user_showcase")
                    .update({ item_code: code })
                    .eq("item_code", originalCode),
                  supabase
                    .from("discord_trade_offers")
                    .update({ offer_item_code: code })
                    .eq("offer_item_code", originalCode),
                  supabase
                    .from("discord_trade_offers")
                    .update({ request_item_code: code })
                    .eq("request_item_code", originalCode),
                  supabase
                    .from("discord_user_gacha_pity")
                    .update({ pack_item_code: code })
                    .eq("pack_item_code", originalCode),
                  supabase
                    .from("discord_user_plots")
                    .update({ seed_item_code: code })
                    .eq("seed_item_code", originalCode),
                ]);

                const { error: delOldErr } = await supabase
                  .from("discord_items")
                  .delete()
                  .eq("code", originalCode);
                if (delOldErr) {
                  saveError = delOldErr;
                }
              }
            }
          } else {
            const { error: upsErr } = await supabase
              .from("discord_items")
              .upsert(
                {
                  code,
                  name,
                  rarity,
                  drop_rate: dropPercent / 100,
                  base_kg: baseKg,
                  description,
                  is_active: isActive,
                  updated_at: nowIso,
                },
                { onConflict: "code" }
              );
            saveError = upsErr;
          }

          if (saveError) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu Supabase: ${escapeHtml(saveError.message)}</h3>`
            );
            return;
          }

          await Promise.all([getActiveItems(true), getSeedEffectsMap(true)]);

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=items&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi xử lý form admin:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu dữ liệu.");
        }
        return;
      }

      // 1B. Xóa vật phẩm (Tab 1)
      if (req.method === "POST" && reqUrl.pathname === "/admin/delete-item") {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const code = (form.get("code") ?? "").trim().toLowerCase();
          if (!code) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Thiếu mã vật phẩm cần xóa.");
            return;
          }

          await Promise.all([
            supabase
              .from("discord_crop_recipes")
              .delete()
              .or(`seed_item_code.eq.${code},harvest_item_code.eq.${code}`),
            supabase
              .from("discord_seed_effects")
              .delete()
              .eq("seed_item_code", code),
            supabase
              .from("discord_gacha_pack_items")
              .delete()
              .or(`pack_item_code.eq.${code},reward_item_code.eq.${code}`),
            supabase
              .from("discord_gacha_packs")
              .delete()
              .eq("pack_item_code", code),
            supabase
              .from("discord_farm_plots")
              .update({ seed_item_code: null, planted_at: null, ready_at: null, mutations: [] })
              .eq("seed_item_code", code),
            supabase
              .from("discord_user_items")
              .delete()
              .eq("item_code", code),
            supabase
              .from("discord_user_crops")
              .delete()
              .eq("item_code", code),
            supabase
              .from("discord_user_showcase")
              .delete()
              .eq("item_code", code),
            supabase
              .from("discord_trade_offers")
              .delete()
              .or(`offer_item_code.eq.${code},request_item_code.eq.${code}`),
            supabase
              .from("discord_user_gacha_pity")
              .delete()
              .eq("pack_item_code", code),
            supabase
              .from("discord_user_plots")
              .update({ seed_item_code: null, planted_at: null, ready_at: null })
              .eq("seed_item_code", code),
          ]);

          const { error: delErr } = await supabase
            .from("discord_items")
            .delete()
            .eq("code", code);

          if (delErr) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Không thể xóa vật phẩm <code>${escapeHtml(code)}</code>: ${escapeHtml(delErr.message)}</h3>`
            );
            return;
          }

          await Promise.all([getActiveItems(true), getSeedEffectsMap(true)]);

          const msg = `Đã xóa vật phẩm ${code}!`;
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=items&saved=1&msg=${encodeURIComponent(msg)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi xóa vật phẩm:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi xóa vật phẩm.");
        }
        return;
      }

      // 2. Lưu công thức trồng trọt (Tab 2)
      if (req.method === "POST" && reqUrl.pathname === "/admin/save-recipe") {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const seedCode = (form.get("seed_item_code") ?? "")
            .trim()
            .toLowerCase();
          const harvestCode = (form.get("harvest_item_code") ?? "")
            .trim()
            .toLowerCase();
          const harvestQty = Math.max(
            1,
            Number.parseInt(form.get("harvest_quantity") ?? "1", 10) || 1
          );
          const growSeconds = Math.max(
            5,
            Number.parseInt(form.get("grow_seconds") ?? "120", 10) || 120
          );

          if (!seedCode || !harvestCode) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Vui lòng chọn đầy đủ hạt giống và nông sản. <a href='javascript:history.back()'>Quay lại</a></h3>"
            );
            return;
          }

          const { error } = await supabase.from("discord_crop_recipes").upsert(
            {
              seed_item_code: seedCode,
              harvest_item_code: harvestCode,
              harvest_quantity: harvestQty,
              grow_seconds: growSeconds,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "seed_item_code" }
          );

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu công thức: ${escapeHtml(error.message)}</h3>`
            );
            return;
          }

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=recipes&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu recipe:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu công thức.");
        }
        return;
      }

      // 3. Lưu cấu hình biến động Shop (Tab 3)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-shop-config"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const cycleSeconds = Math.max(
            10,
            Number.parseInt(form.get("cycle_seconds") ?? "3600", 10) || 3600
          );
          const randomItemCount = Math.max(
            0,
            Number.parseInt(form.get("random_item_count") ?? "3", 10) || 0
          );
          const maxChangePercent = Math.max(
            0,
            Math.min(95, Number(form.get("max_change_percent") ?? "30") || 0)
          );

          const { error } = await supabase.from("discord_shop_config").upsert(
            {
              id: 1,
              cycle_seconds: cycleSeconds,
              random_item_count: randomItemCount,
              max_change_percent: maxChangePercent,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "id" }
          );

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu cấu hình shop: ${escapeHtml(error.message)}</h3>`
            );
            return;
          }

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=shop&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu shop config:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu cấu hình shop.");
        }
        return;
      }

      // 4. Lưu giá gốc Mua/Bán & công tắc (Tab 3)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-base-price"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const code = (form.get("item_code") ?? "").trim().toLowerCase();
          const baseBuyPrice = Math.max(
            0,
            Number.parseInt(form.get("base_buy_price") ?? "0", 10) || 0
          );
          const rawSell = form.get("base_sell_price");
          const baseSellPrice =
            rawSell !== null && rawSell.trim() !== ""
              ? Math.max(0, Number.parseInt(rawSell, 10) || 0)
              : baseBuyPrice > 0
                ? Math.max(1, Math.floor(baseBuyPrice * 0.8))
                : 0;

          const shopBuyEnabled = form.get("shop_buy_enabled") === "on";
          const shopSellEnabled = form.get("shop_sell_enabled") === "on";
          const restockMinQty = Math.max(
            1,
            Number.parseInt(form.get("restock_min_qty") ?? "3", 10) || 3
          );
          const restockMaxQty = Math.max(
            restockMinQty,
            Number.parseInt(form.get("restock_max_qty") ?? String(restockMinQty), 10) ||
              restockMinQty
          );
          const maxBuyPerUser = Math.max(
            0,
            Number.parseInt(form.get("max_buy_per_user") ?? "0", 10) || 0
          );
          const restockWeight = Math.max(
            0,
            Number.parseInt(form.get("restock_weight") ?? "100", 10) || 0
          );
          const alwaysInStock = form.get("always_in_stock") === "on";

          if (!code) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Thiếu mã vật phẩm. <a href='javascript:history.back()'>Quay lại</a></h3>"
            );
            return;
          }

          const baseUpdatePayload = {
            base_price: baseBuyPrice,
            base_sell_price: baseSellPrice,
            shop_buy_enabled: shopBuyEnabled,
            shop_sell_enabled: shopSellEnabled,
            shop_enabled: shopBuyEnabled || shopSellEnabled,
            updated_at: new Date().toISOString(),
          };

          let { error } = await supabase
            .from("discord_items")
            .update({
              ...baseUpdatePayload,
              restock_min_qty: restockMinQty,
              restock_max_qty: restockMaxQty,
              max_buy_per_user: maxBuyPerUser,
              restock_weight: restockWeight,
              always_in_stock: alwaysInStock,
            })
            .eq("code", code);

          if (error) {
            const retry = await supabase
              .from("discord_items")
              .update(baseUpdatePayload)
              .eq("code", code);
            error = retry.error;
          }

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu giá shop: ${escapeHtml(error.message)}</h3>`
            );
            return;
          }

          await getActiveItems(true);

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=shop&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu base price:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu giá shop.");
        }
        return;
      }

      // 4B. Lưu cấu hình Restock / Out-of-Stock (Tab 3)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-restock-config"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const restockEnabled = form.get("restock_enabled") === "on";
          const restockIntervalSeconds = Math.max(
            10,
            Number.parseInt(form.get("restock_interval_seconds") ?? "300", 10) ||
              300
          );
          const restockSeedCount = Math.max(
            0,
            Number.parseInt(form.get("restock_seed_count") ?? "4", 10) || 0
          );

          const { error } = await supabase
            .from("discord_shop_config")
            .upsert(
              {
                id: 1,
                restock_enabled: restockEnabled,
                restock_interval_seconds: restockIntervalSeconds,
                restock_seed_count: restockSeedCount,
                updated_at: new Date().toISOString(),
              },
              { onConflict: "id" }
            );

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu cấu hình Restock: ${escapeHtml(error.message)}</h3>`
            );
            return;
          }

          const msg = "Đã lưu cấu hình Restock Shop!";
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=shop&saved=1&msg=${encodeURIComponent(msg)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu restock config:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu cấu hình Restock.");
        }
        return;
      }

      // 4C. Ép Restock ngay lập tức (Tab 3)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/force-restock"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          await forceRestockNow();
          const msg = "Đã ép Restock đợt hàng mới thành công!";
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=shop&saved=1&msg=${encodeURIComponent(msg)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi ép restock:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi ép restock.");
        }
        return;
      }

      // 5. Nhập hàng loạt từ JSON (Tab 4) — hỗ trợ đầy đủ items, recipes, weathers, mutations, weather_mutations
      if (req.method === "POST" && reqUrl.pathname === "/admin/import-json") {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const rawJson = (form.get("json_payload") ?? "").trim();
          if (!rawJson) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Chưa nhập nội dung JSON. <a href='javascript:history.back()'>Quay lại</a></h3>"
            );
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(rawJson);
          } catch (e) {
            const msg = e instanceof Error ? e.message : "JSON không hợp lệ";
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi cú pháp JSON: ${escapeHtml(msg)} <a href='javascript:history.back()'>Quay lại</a></h3>`
            );
            return;
          }

          let rawItems: JsonItemInput[] = [];
          let extraRecipes: JsonRecipeInput[] = [];
          let rawWeathers: JsonWeatherInput[] = [];
          let rawMutations: JsonMutationInput[] = [];
          let rawWeatherMutations: JsonWeatherMutationInput[] = [];

          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              if (!entry || typeof entry !== "object") continue;
              const rec = entry as Record<string, unknown>;
              if ("weather_code" in rec && "mutation_code" in rec) {
                rawWeatherMutations.push(rec as JsonWeatherMutationInput);
              } else if (
                "tick_interval_seconds" in rec ||
                "random_plot_count" in rec ||
                "user_trigger_chance" in rec
              ) {
                rawWeathers.push(rec as JsonWeatherInput);
              } else if ("price_bonus_mult" in rec || "max_per_crop" in rec) {
                rawMutations.push(rec as JsonMutationInput);
              } else {
                rawItems.push(rec as JsonItemInput);
              }
            }
          } else if (parsed && typeof parsed === "object") {
            const obj = parsed as {
              items?: unknown;
              recipes?: unknown;
              weathers?: unknown;
              mutations?: unknown;
              weather_mutations?: unknown;
            };
            if (Array.isArray(obj.items)) rawItems = obj.items as JsonItemInput[];
            if (Array.isArray(obj.recipes))
              extraRecipes = obj.recipes as JsonRecipeInput[];
            if (Array.isArray(obj.weathers))
              rawWeathers = obj.weathers as JsonWeatherInput[];
            if (Array.isArray(obj.mutations))
              rawMutations = obj.mutations as JsonMutationInput[];
            if (Array.isArray(obj.weather_mutations))
              rawWeatherMutations =
                obj.weather_mutations as JsonWeatherMutationInput[];
          }

          if (
            rawItems.length === 0 &&
            extraRecipes.length === 0 &&
            rawWeathers.length === 0 &&
            rawMutations.length === 0 &&
            rawWeatherMutations.length === 0
          ) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>JSON không có dữ liệu hợp lệ (hỗ trợ mảng [...] hoặc object { items, recipes, weathers, mutations, weather_mutations }). <a href='javascript:history.back()'>Quay lại</a></h3>"
            );
            return;
          }

          const nowIso = new Date().toISOString();
          const itemsToUpsert: Array<Record<string, unknown>> = [];
          const recipesToUpsert: Array<Record<string, unknown>> = [];
          const weathersToUpsert: Array<Record<string, unknown>> = [];
          const mutationsToUpsert: Array<Record<string, unknown>> = [];
          const weatherMutationsMap = new Map<
            string,
            {
              weather_code: string;
              mutation_code: string;
              weight: number;
              is_active: boolean;
            }
          >();

          for (let idx = 0; idx < rawItems.length; idx++) {
            const entry = rawItems[idx];
            if (!entry || typeof entry !== "object") continue;

            const code = String(entry.code ?? "").trim().toLowerCase();
            const name = String(entry.name ?? "")
              .normalize("NFC")
              .trim()
              .replace(/\s+/g, " ");

            if (!code || !name) {
              res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Item thứ ${idx + 1} thiếu 'code' hoặc 'name'. <a href='javascript:history.back()'>Quay lại</a></h3>`
              );
              return;
            }

            const rarity = normalizeRarity(String(entry.rarity ?? "Thường"));
            const dropPctRaw = Number(entry.drop_percent ?? 0);
            const dropPct = Number.isNaN(dropPctRaw)
              ? 0
              : Math.max(0, Math.min(100, dropPctRaw));
            const baseKgRaw = Number(entry.base_kg ?? 0);
            const baseKg = Number.isNaN(baseKgRaw)
              ? 0
              : Math.max(0, Math.round(baseKgRaw * 100) / 100);
            const description = String(entry.description ?? "").trim();
            const isActive =
              entry.is_active === undefined ? true : Boolean(entry.is_active);

            const buyRaw = Number(
              entry.buy_price ?? entry.base_buy_price ?? entry.base_price ?? 0
            );
            const buyPrice = Number.isNaN(buyRaw)
              ? 0
              : Math.max(0, Math.floor(buyRaw));

            const hasExplicitSell =
              entry.sell_price !== undefined || entry.base_sell_price !== undefined;
            const sellRaw = Number(
              entry.sell_price ?? entry.base_sell_price ?? 0
            );
            const sellPrice = hasExplicitSell
              ? Number.isNaN(sellRaw)
                ? 0
                : Math.max(0, Math.floor(sellRaw))
              : buyPrice > 0
                ? Math.max(1, Math.floor(buyPrice * 0.8))
                : 0;

            const canBuy =
              entry.can_buy !== undefined
                ? Boolean(entry.can_buy)
                : entry.shop_buy_enabled !== undefined
                  ? Boolean(entry.shop_buy_enabled)
                  : entry.is_shop_buyable !== undefined
                    ? Boolean(entry.is_shop_buyable)
                    : buyPrice > 0;

            const canSell =
              entry.can_sell !== undefined
                ? Boolean(entry.can_sell)
                : entry.shop_sell_enabled !== undefined
                  ? Boolean(entry.shop_sell_enabled)
                  : entry.is_shop_sellable !== undefined
                    ? Boolean(entry.is_shop_sellable)
                    : sellPrice > 0;

            itemsToUpsert.push({
              code,
              name,
              rarity,
              drop_rate: dropPct / 100,
              base_kg: baseKg,
              description,
              is_active: isActive,
              base_price: buyPrice,
              base_sell_price: sellPrice,
              shop_buy_enabled: canBuy,
              shop_sell_enabled: canSell,
              shop_enabled: canBuy || canSell,
              updated_at: nowIso,
            });

            const recipeObj =
              entry.recipe && typeof entry.recipe === "object"
                ? entry.recipe
                : null;
            const flatHarvestCode = String(
              recipeObj?.harvest_code ??
                recipeObj?.harvest_item_code ??
                entry.harvest_item_code ??
                entry.harvest_code ??
                ""
            )
              .trim()
              .toLowerCase();

            if (flatHarvestCode) {
              const qtyRaw = Number(
                recipeObj?.quantity ??
                  recipeObj?.harvest_quantity ??
                  entry.harvest_qty ??
                  entry.harvest_quantity ??
                  1
              );
              const growRaw = Number(
                recipeObj?.grow_seconds ?? entry.grow_seconds ?? 120
              );
              recipesToUpsert.push({
                seed_item_code: code,
                harvest_item_code: flatHarvestCode,
                harvest_quantity: Math.max(
                  1,
                  Number.isNaN(qtyRaw) ? 1 : Math.floor(qtyRaw)
                ),
                grow_seconds: Math.max(
                  5,
                  Number.isNaN(growRaw) ? 120 : Math.floor(growRaw)
                ),
                updated_at: nowIso,
              });
            }
          }

          for (const r of extraRecipes) {
            if (!r || typeof r !== "object") continue;
            const seedCode = String(r.seed_code ?? r.seed_item_code ?? "")
              .trim()
              .toLowerCase();
            const harvestCode = String(
              r.harvest_code ?? r.harvest_item_code ?? ""
            )
              .trim()
              .toLowerCase();
            if (!seedCode || !harvestCode) continue;

            const qtyRaw = Number(r.quantity ?? r.harvest_quantity ?? 1);
            const growRaw = Number(r.grow_seconds ?? 120);
            recipesToUpsert.push({
              seed_item_code: seedCode,
              harvest_item_code: harvestCode,
              harvest_quantity: Math.max(
                1,
                Number.isNaN(qtyRaw) ? 1 : Math.floor(qtyRaw)
              ),
              grow_seconds: Math.max(
                5,
                Number.isNaN(growRaw) ? 120 : Math.floor(growRaw)
              ),
              updated_at: nowIso,
            });
          }

          for (let idx = 0; idx < rawWeathers.length; idx++) {
            const w = rawWeathers[idx];
            if (!w || typeof w !== "object") continue;
            const code = String(w.code ?? "").trim().toLowerCase();
            const name = String(w.name ?? "").trim();
            if (!code || !name) {
              res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Thời tiết thứ ${idx + 1} thiếu 'code' hoặc 'name'. <a href='javascript:history.back()'>Quay lại</a></h3>`
              );
              return;
            }

            weathersToUpsert.push({
              code,
              name,
              icon: String(w.icon ?? "🌤️").trim() || "🌤️",
              description: String(w.description ?? "").trim(),
              duration_seconds: Math.max(
                10,
                Number.parseInt(String(w.duration_seconds ?? 300), 10) || 300
              ),
              tick_interval_seconds: Math.max(
                5,
                Number.parseInt(String(w.tick_interval_seconds ?? 30), 10) || 30
              ),
              user_trigger_chance: Math.min(
                1,
                Math.max(
                  0,
                  Number.parseFloat(String(w.user_trigger_chance ?? 0.3)) || 0
                )
              ),
              random_plot_count: Math.max(
                0,
                Number.parseInt(String(w.random_plot_count ?? 1), 10) || 0
              ),
              weight: Math.max(
                0,
                Number.parseInt(String(w.weight ?? 10), 10) || 0
              ),
            });
          }

          for (let idx = 0; idx < rawMutations.length; idx++) {
            const m = rawMutations[idx];
            if (!m || typeof m !== "object") continue;
            const code = String(m.code ?? "").trim().toLowerCase();
            const name = String(m.name ?? "").trim();
            if (!code || !name) {
              res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Đột biến thứ ${idx + 1} thiếu 'code' hoặc 'name'. <a href='javascript:history.back()'>Quay lại</a></h3>`
              );
              return;
            }

            mutationsToUpsert.push({
              code,
              name,
              icon: String(m.icon ?? "✨").trim() || "✨",
              description: String(m.description ?? "").trim(),
              price_bonus_mult: Math.max(
                0,
                Number.parseFloat(String(m.price_bonus_mult ?? 0.5)) || 0
              ),
              max_per_crop: Math.max(
                1,
                Number.parseInt(String(m.max_per_crop ?? 1), 10) || 1
              ),
            });
          }

          for (const wm of rawWeatherMutations) {
            if (!wm || typeof wm !== "object") continue;
            const wCode = String(wm.weather_code ?? "").trim().toLowerCase();
            const mCode = String(wm.mutation_code ?? "").trim().toLowerCase();
            if (!wCode || !mCode) continue;

            weatherMutationsMap.set(`${wCode}::${mCode}`, {
              weather_code: wCode,
              mutation_code: mCode,
              weight: Math.max(
                0,
                Number.parseInt(String(wm.weight ?? 10), 10) || 0
              ),
              is_active:
                wm.is_active === undefined ? true : Boolean(wm.is_active),
            });
          }

          if (itemsToUpsert.length > 0) {
            const { error: itemErr } = await supabase
              .from("discord_items")
              .upsert(itemsToUpsert, { onConflict: "code" });

            if (itemErr) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi lưu danh sách vật phẩm: ${escapeHtml(itemErr.message)}</h3>`
              );
              return;
            }
          }

          if (recipesToUpsert.length > 0) {
            const { error: recErr } = await supabase
              .from("discord_crop_recipes")
              .upsert(recipesToUpsert, { onConflict: "seed_item_code" });

            if (recErr) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi lưu công thức trồng: ${escapeHtml(recErr.message)}</h3>`
              );
              return;
            }
          }

          if (weathersToUpsert.length > 0) {
            const { error: wErr } = await supabase
              .from("discord_weathers")
              .upsert(weathersToUpsert, { onConflict: "code" });

            if (wErr) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi lưu danh sách thời tiết: ${escapeHtml(wErr.message)}</h3>`
              );
              return;
            }
          }

          if (mutationsToUpsert.length > 0) {
            const { error: mErr } = await supabase
              .from("discord_mutations")
              .upsert(mutationsToUpsert, { onConflict: "code" });

            if (mErr) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi lưu danh sách đột biến: ${escapeHtml(mErr.message)}</h3>`
              );
              return;
            }
          }

          const wmToUpsert = Array.from(weatherMutationsMap.values());
          if (wmToUpsert.length > 0) {
            const { error: wmErr } = await supabase
              .from("discord_weather_mutations")
              .upsert(wmToUpsert, { onConflict: "weather_code,mutation_code" });

            if (wmErr) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi lưu liên kết thời tiết - đột biến: ${escapeHtml(wmErr.message)}</h3>`
              );
              return;
            }
          }

          await Promise.all([getActiveItems(true), getMutationMap(true)]);

          const summary = `Đã nhập ${itemsToUpsert.length} vật phẩm, ${recipesToUpsert.length} công thức, ${weathersToUpsert.length} thời tiết, ${mutationsToUpsert.length} đột biến và ${wmToUpsert.length} liên kết!`;
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=import&saved=1&msg=${encodeURIComponent(summary)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi import JSON:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi nhập JSON.");
        }
        return;
      }

      // 6. Tạo mới / Cập nhật Túi Hạt Gacha (Tab 5)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-gacha-pack"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const code = (form.get("pack_item_code") ?? "").trim().toLowerCase();
          const name = (form.get("pack_name") ?? "")
            .normalize("NFC")
            .trim()
            .replace(/\s+/g, " ");
          const rarity = normalizeRarity(form.get("rarity") ?? "Quý");
          const buyPrice = Math.max(
            0,
            Number.parseInt(form.get("buy_price") ?? "1000", 10) || 0
          );
          const pityThreshold = Math.max(
            0,
            Number.parseInt(form.get("pity_threshold") ?? "0", 10) || 0
          );
          const sortOrder =
            Number.parseInt(form.get("sort_order") ?? "0", 10) || 0;
          const description = (form.get("description") ?? "").trim();
          const shopBuyEnabled = form.get("shop_buy_enabled") === "on";
          const isEnabled = form.get("is_enabled") === "on";

          if (!code || !name) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Vui lòng nhập đầy đủ mã túi và tên túi. <a href='javascript:history.back()'>Quay lại</a></h3>"
            );
            return;
          }

          const nowIso = new Date().toISOString();

          const { error: itemErr } = await supabase
            .from("discord_items")
            .upsert(
              {
                code,
                name,
                rarity,
                drop_rate: 0,
                base_kg: 0,
                description,
                is_active: false,
                base_price: buyPrice,
                base_sell_price: 0,
                shop_buy_enabled: shopBuyEnabled,
                shop_sell_enabled: false,
                shop_enabled: shopBuyEnabled,
                updated_at: nowIso,
              },
              { onConflict: "code" }
            );

          if (itemErr) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu vật phẩm túi hạt: ${escapeHtml(itemErr.message)}</h3>`
            );
            return;
          }

          const { error: packErr } = await supabase
            .from("discord_gacha_packs")
            .upsert(
              {
                pack_item_code: code,
                is_enabled: isEnabled,
                pity_threshold: pityThreshold,
                sort_order: sortOrder,
                updated_at: nowIso,
              },
              { onConflict: "pack_item_code" }
            );

          if (packErr) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu cấu hình túi hạt: ${escapeHtml(packErr.message)}</h3>`
            );
            return;
          }

          await getActiveItems(true);

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=gacha&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu gacha pack:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu Túi Hạt.");
        }
        return;
      }

      // 7. Thêm / Sửa phần thưởng bên trong Túi Hạt (Tab 5)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-gacha-pack-item"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const entryId = (form.get("entry_id") ?? "").trim();
          const packCode = (form.get("pack_item_code") ?? "")
            .trim()
            .toLowerCase();
          const rewardCode = (form.get("reward_item_code") ?? "")
            .trim()
            .toLowerCase();
          const quantity = Math.max(
            1,
            Number.parseInt(form.get("quantity") ?? "1", 10) || 1
          );
          const weightRaw = Number(form.get("weight") ?? "10");
          const weight = Number.isNaN(weightRaw)
            ? 10
            : Math.max(0.0001, Math.round(weightRaw * 10000) / 10000);
          const isFeatured = form.get("is_featured") === "on";
          const isActive = form.get("is_active") === "on";

          if (!packCode || !rewardCode) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Vui lòng chọn Túi Hạt và Vật phẩm rơi ra. <a href='javascript:history.back()'>Quay lại</a></h3>"
            );
            return;
          }

          if (entryId) {
            const { error } = await supabase
              .from("discord_gacha_pack_items")
              .update({
                pack_item_code: packCode,
                reward_item_code: rewardCode,
                quantity,
                weight,
                is_featured: isFeatured,
                is_active: isActive,
              })
              .eq("id", entryId);

            if (error) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi cập nhật vật phẩm trong túi: ${escapeHtml(error.message)}</h3>`
              );
              return;
            }
          } else {
            const { error } = await supabase
              .from("discord_gacha_pack_items")
              .insert({
                pack_item_code: packCode,
                reward_item_code: rewardCode,
                quantity,
                weight,
                is_featured: isFeatured,
                is_active: isActive,
              });

            if (error) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi thêm vật phẩm vào túi: ${escapeHtml(error.message)}</h3>`
              );
              return;
            }
          }

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=gacha&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu gacha pack item:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu phần thưởng Túi Hạt.");
        }
        return;
      }

      // 8. Xóa phần thưởng khỏi Túi Hạt (Tab 5)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/delete-gacha-pack-item"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const entryId = (form.get("entry_id") ?? "").trim();
          if (entryId) {
            await supabase
              .from("discord_gacha_pack_items")
              .delete()
              .eq("id", entryId);
          }

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=gacha&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi xóa gacha pack item:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi xóa phần thưởng Túi Hạt.");
        }
        return;
      }

      // 9. Lưu cấu hình giá mở rộng Ô Ruộng & Tủ Trưng Bày (Tab 5)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-sink-config"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Sai mật khẩu quản trị! <a href='/admin'>Quay lại</a></h3>"
            );
            return;
          }

          const plotBaseCost = Math.max(
            1,
            Number.parseInt(form.get("plot_base_cost") ?? "2000", 10) || 2000
          );
          const plotMultiplier = Math.max(
            1,
            Number(form.get("plot_multiplier") ?? "2.2") || 2.2
          );
          const plotMaxSlots = Math.max(
            4,
            Math.min(
              50,
              Number.parseInt(form.get("plot_max_slots") ?? "20", 10) || 20
            )
          );

          const showcaseBaseCost = Math.max(
            1,
            Number.parseInt(form.get("showcase_base_cost") ?? "2000", 10) ||
              2000
          );
          const showcaseMultiplier = Math.max(
            1,
            Number(form.get("showcase_multiplier") ?? "2.0") || 2.0
          );
          const showcaseMaxSlots = Math.max(
            10,
            Math.min(
              50,
              Number.parseInt(form.get("showcase_max_slots") ?? "25", 10) || 25
            )
          );

          const { error } = await supabase.from("discord_sink_config").upsert(
            {
              id: 1,
              plot_base_cost: plotBaseCost,
              plot_multiplier: plotMultiplier,
              plot_max_slots: plotMaxSlots,
              showcase_base_cost: showcaseBaseCost,
              showcase_multiplier: showcaseMultiplier,
              showcase_max_slots: showcaseMaxSlots,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "id" }
          );

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu cấu hình mở rộng: ${escapeHtml(error.message)}</h3>`
            );
            return;
          }

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=gacha&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu sink config:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu cấu hình mở rộng.");
        }
        return;
      }

      // 9A. Lưu hàng loạt vật phẩm bên trong 1 Túi Hạt Gacha (Tab 5)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-gacha-pack-batch"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const packItemCode = (form.get("pack_item_code") ?? "").trim();
          const rowsRaw = form.get("rows_json") ?? "[]";
          const deletedRaw = form.get("deleted_ids_json") ?? "[]";

          if (!packItemCode) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Thiếu mã túi hạt.");
            return;
          }

          const rows = JSON.parse(rowsRaw) as Array<{
            id?: string;
            reward_item_code: string;
            quantity: number;
            weight: number;
            is_featured: boolean;
            is_active: boolean;
          }>;
          const deletedIds = (JSON.parse(deletedRaw) as Array<string | number>)
            .map((v) => String(v).trim())
            .filter(Boolean);

          if (deletedIds.length > 0) {
            const { error: delErr } = await supabase
              .from("discord_gacha_pack_items")
              .delete()
              .eq("pack_item_code", packItemCode)
              .in("id", deletedIds);
            if (delErr) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi xóa vật phẩm khỏi túi: ${escapeHtml(delErr.message)}</h3>`
              );
              return;
            }
          }

          for (const r of rows) {
            const rewardCode = String(r.reward_item_code ?? "").trim();
            if (!rewardCode) continue;
            const payload = {
              pack_item_code: packItemCode,
              reward_item_code: rewardCode,
              quantity: Math.max(
                1,
                Number.parseInt(String(r.quantity ?? 1), 10) || 1
              ),
              weight: Math.max(
                0.01,
                Number.parseFloat(String(r.weight ?? 10)) || 10
              ),
              is_featured: Boolean(r.is_featured),
              is_active: Boolean(r.is_active),
            };
            const rowId = String(r.id ?? "").trim();
            if (rowId) {
              const { error: updErr } = await supabase
                .from("discord_gacha_pack_items")
                .update(payload)
                .eq("id", rowId)
                .eq("pack_item_code", packItemCode);
              if (updErr) {
                res.writeHead(500, {
                  "Content-Type": "text/html; charset=utf-8",
                });
                res.end(
                  `<h3>Lỗi cập nhật vật phẩm trong túi: ${escapeHtml(updErr.message)}</h3>`
                );
                return;
              }
            } else {
              const { error: insErr } = await supabase
                .from("discord_gacha_pack_items")
                .insert(payload);
              if (insErr) {
                res.writeHead(500, {
                  "Content-Type": "text/html; charset=utf-8",
                });
                res.end(
                  `<h3>Lỗi thêm vật phẩm vào túi: ${escapeHtml(insErr.message)}</h3>`
                );
                return;
              }
            }
          }

          const msg = `Đã lưu thay đổi cho túi ${packItemCode} (${rows.length} dòng)!`;
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=gacha&saved=1&msg=${encodeURIComponent(msg)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu batch túi hạt:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu hàng loạt túi hạt.");
        }
        return;
      }

      // 9A2. Lưu hàng loạt cấu hình + đột biến của 1 Thời tiết (Tab 6)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-weather-batch"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const code = (form.get("weather_code") ?? "").trim().toLowerCase();
          const name = (form.get("name") ?? "").trim();
          const icon = (form.get("icon") ?? "🌤️").trim() || "🌤️";
          const description = (form.get("description") ?? "").trim();
          const durationSeconds = Math.max(
            10,
            Number.parseInt(form.get("duration_seconds") ?? "300", 10) || 300
          );
          const tickIntervalSeconds = Math.max(
            5,
            Number.parseInt(form.get("tick_interval_seconds") ?? "30", 10) || 30
          );
          const userTriggerChance = Math.min(
            1,
            Math.max(
              0,
              Number.parseFloat(form.get("user_trigger_chance") ?? "0") || 0
            )
          );
          const randomPlotCount = Math.max(
            0,
            Number.parseInt(form.get("random_plot_count") ?? "1", 10) || 0
          );
          const weight = Math.max(
            0,
            Number.parseInt(form.get("weight") ?? "10", 10) || 0
          );
          const rowsRaw = form.get("rows_json") ?? "[]";

          if (!code || !name) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Mã và Tên thời tiết không được để trống.");
            return;
          }

          const { error: wErr } = await supabase.from("discord_weathers").upsert(
            {
              code,
              name,
              icon,
              description,
              duration_seconds: durationSeconds,
              tick_interval_seconds: tickIntervalSeconds,
              user_trigger_chance: userTriggerChance,
              random_plot_count: randomPlotCount,
              weight,
            },
            { onConflict: "code" }
          );

          if (wErr) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<h3>Lỗi lưu thời tiết: ${escapeHtml(wErr.message)}</h3>`);
            return;
          }

          const rows = JSON.parse(rowsRaw) as Array<{
            mutation_code: string;
            weight: number;
            is_active: boolean;
          }>;

          const { error: delErr } = await supabase
            .from("discord_weather_mutations")
            .delete()
            .eq("weather_code", code);

          if (delErr) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi đồng bộ đột biến của thời tiết: ${escapeHtml(delErr.message)}</h3>`
            );
            return;
          }

          const deduped = new Map<
            string,
            {
              weather_code: string;
              mutation_code: string;
              weight: number;
              is_active: boolean;
            }
          >();
          for (const r of rows) {
            const mutCode = String(r.mutation_code ?? "").trim();
            if (!mutCode) continue;
            deduped.set(mutCode, {
              weather_code: code,
              mutation_code: mutCode,
              weight: Math.max(
                0,
                Number.parseInt(String(r.weight ?? 10), 10) || 0
              ),
              is_active: Boolean(r.is_active),
            });
          }

          if (deduped.size > 0) {
            const { error: insErr } = await supabase
              .from("discord_weather_mutations")
              .insert(Array.from(deduped.values()));
            if (insErr) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi lưu đột biến của thời tiết: ${escapeHtml(insErr.message)}</h3>`
              );
              return;
            }
          }

          const msg = `Đã lưu cấu hình & ${deduped.size} đột biến cho ${name}!`;
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=weather&saved=1&msg=${encodeURIComponent(msg)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu batch thời tiết:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu hàng loạt thời tiết.");
        }
        return;
      }

      // 9B. Lưu cấu hình từng Thời tiết (Tab 6)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-weather"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const originalCode = (form.get("original_code") ?? "").trim().toLowerCase();
          const code = (form.get("code") ?? "").trim().toLowerCase();
          const name = (form.get("name") ?? "").trim();
          const icon = (form.get("icon") ?? "🌤️").trim() || "🌤️";
          const description = (form.get("description") ?? "").trim();
          const durationSeconds = Math.max(
            10,
            Number.parseInt(form.get("duration_seconds") ?? "300", 10) || 300
          );
          const tickIntervalSeconds = Math.max(
            5,
            Number.parseInt(form.get("tick_interval_seconds") ?? "30", 10) || 30
          );
          const userTriggerChance = Math.min(
            1,
            Math.max(
              0,
              Number.parseFloat(form.get("user_trigger_chance") ?? "0") || 0
            )
          );
          const randomPlotCount = Math.max(
            0,
            Number.parseInt(form.get("random_plot_count") ?? "1", 10) || 0
          );
          const weight = Math.max(
            0,
            Number.parseInt(form.get("weight") ?? "10", 10) || 0
          );

          if (!code || !name) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Mã và Tên thời tiết không được để trống.");
            return;
          }

          const { error } = await supabase.from("discord_weathers").upsert(
            {
              code,
              name,
              icon,
              description,
              duration_seconds: durationSeconds,
              tick_interval_seconds: tickIntervalSeconds,
              user_trigger_chance: userTriggerChance,
              random_plot_count: randomPlotCount,
              weight,
            },
            { onConflict: "code" }
          );

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<h3>Lỗi lưu thời tiết: ${escapeHtml(error.message)}</h3>`);
            return;
          }

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=weather&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu thời tiết:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu thời tiết.");
        }
        return;
      }

      // 9C. Ép đổi thời tiết ngay (Tab 6)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/force-weather"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const weatherCode = (form.get("weather_code") ?? "").trim();
          if (!weatherCode) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Vui lòng chọn thời tiết muốn ép đổi.");
            return;
          }

          const tickRes = await runWeatherTickNow(weatherCode);
          if (!tickRes || !tickRes.ok) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Không thể ép đổi thời tiết (kiểm tra RPC process_weather_tick hoặc mã thời tiết).</h3>"
            );
            return;
          }

          const msg = `Đã ép đổi thời tiết sang ${tickRes.weather_icon ?? ""} ${tickRes.weather_name ?? weatherCode}!`;
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=weather&saved=1&msg=${encodeURIComponent(msg)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi ép đổi thời tiết:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi ép đổi thời tiết.");
        }
        return;
      }

      // 9D. Lưu cấu hình Đột biến (Tab 6)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-mutation"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const originalCode = (form.get("original_code") ?? "").trim().toLowerCase();
          const code = (form.get("code") ?? "").trim().toLowerCase();
          const name = (form.get("name") ?? "").trim();
          const icon = (form.get("icon") ?? "✨").trim() || "✨";
          const description = (form.get("description") ?? "").trim();
          const priceBonusMult = Math.max(
            0,
            Number.parseFloat(form.get("price_bonus_mult") ?? "0") || 0
          );
          const maxPerCrop = Math.max(
            1,
            Number.parseInt(form.get("max_per_crop") ?? "1", 10) || 1
          );

          if (!code || !name) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Mã và Tên đột biến không được để trống.");
            return;
          }

          const { error } = await supabase.from("discord_mutations").upsert(
            {
              code,
              name,
              icon,
              description,
              price_bonus_mult: priceBonusMult,
              max_per_crop: maxPerCrop,
            },
            { onConflict: "code" }
          );

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<h3>Lỗi lưu đột biến: ${escapeHtml(error.message)}</h3>`);
            return;
          }

          await getMutationMap(true);

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=weather&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu đột biến:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu đột biến.");
        }
        return;
      }

      // 9E. Lưu bảng ghép Thời tiết - Đột biến (Tab 6)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-weather-mutation"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const weatherCode = (form.get("weather_code") ?? "").trim();
          const mutationCode = (form.get("mutation_code") ?? "").trim();
          const weight = Math.max(
            0,
            Number.parseInt(form.get("weight") ?? "10", 10) || 0
          );
          const isActive = form.get("is_active") === "1";

          if (!weatherCode || !mutationCode) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Vui lòng chọn đầy đủ Thời tiết và Đột biến.");
            return;
          }

          const { data: existing } = await supabase
            .from("discord_weather_mutations")
            .select("weather_code, mutation_code")
            .eq("weather_code", weatherCode)
            .eq("mutation_code", mutationCode)
            .maybeSingle();

          const { error } = existing
            ? await supabase
                .from("discord_weather_mutations")
                .update({ weight, is_active: isActive })
                .eq("weather_code", weatherCode)
                .eq("mutation_code", mutationCode)
            : await supabase.from("discord_weather_mutations").insert({
                weather_code: weatherCode,
                mutation_code: mutationCode,
                weight,
                is_active: isActive,
              });

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu bảng thời tiết - đột biến: ${escapeHtml(error.message)}</h3>`
            );
            return;
          }

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=weather&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu weather_mutations:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu bảng thời tiết - đột biến.");
        }
        return;
      }

      // 9F. Xóa dòng khỏi bảng discord_weather_mutations (Tab 6)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/delete-weather-mutation"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const weatherCode = (form.get("weather_code") ?? "").trim();
          const mutationCode = (form.get("mutation_code") ?? "").trim();
          if (weatherCode && mutationCode) {
            await supabase
              .from("discord_weather_mutations")
              .delete()
              .eq("weather_code", weatherCode)
              .eq("mutation_code", mutationCode);
          }

          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=weather&saved=1`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi xóa weather_mutations:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi xóa dòng thời tiết - đột biến.");
        }
        return;
      }

      // 9G. Lưu hàng loạt Hiệu ứng Hạt giống (Tab 7)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-seed-effects-batch"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const seedItemCode = (form.get("seed_item_code") ?? "").trim();
          const rowsRaw = form.get("rows_json") ?? "[]";
          if (!seedItemCode) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Vui lòng chọn hạt giống.");
            return;
          }

          const rows = JSON.parse(rowsRaw) as Array<{
            effect_type: string;
            effect_value: number;
            stack_mode: string;
            max_total_value: number;
            require_mature: boolean;
            is_active: boolean;
            description?: string;
          }>;

          const { error: delErr } = await supabase
            .from("discord_seed_effects")
            .delete()
            .eq("seed_item_code", seedItemCode);

          if (delErr) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu hiệu ứng hạt giống: ${escapeHtml(delErr.message)}</h3>`
            );
            return;
          }

          const toInsert = rows
            .filter((r) => Number(r.effect_value ?? 0) > 0)
            .map((r) => ({
              seed_item_code: seedItemCode,
              effect_type: String(r.effect_type ?? "sell_bonus_pct"),
              effect_value: Math.max(0, Number(r.effect_value ?? 0)),
              stack_mode: String(r.stack_mode ?? "unique"),
              max_total_value: Math.max(0, Number(r.max_total_value ?? 0)),
              require_mature: Boolean(r.require_mature),
              is_active: r.is_active !== false,
              description: String(r.description ?? "").trim(),
            }));

          if (toInsert.length > 0) {
            const { error: insErr } = await supabase
              .from("discord_seed_effects")
              .insert(toInsert);
            if (insErr) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                `<h3>Lỗi thêm hiệu ứng hạt giống: ${escapeHtml(insErr.message)}</h3>`
              );
              return;
            }
          }

          await getSeedEffectsMap(true);

          const msg = `Đã lưu ${toInsert.length} hiệu ứng cho hạt giống ${seedItemCode}!`;
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=effects&saved=1&msg=${encodeURIComponent(msg)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu batch hiệu ứng hạt giống:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu hiệu ứng hạt giống.");
        }
        return;
      }

      // 9H. Thêm 1 hiệu ứng mới cho hạt giống (Tab 7)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/add-seed-effect"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const seedItemCode = (form.get("seed_item_code") ?? "").trim();
          const effectType = (form.get("effect_type") ?? "sell_bonus_pct").trim();
          const effectValue = Math.max(
            0,
            Number.parseFloat(form.get("effect_value") ?? "10") || 0
          );
          const stackMode = (form.get("stack_mode") ?? "unique").trim();
          const maxTotalValue = Math.max(
            0,
            Number.parseFloat(form.get("max_total_value") ?? "0") || 0
          );
          const requireMature = form.get("require_mature") === "1";
          const isActive = form.get("is_active") === "1";
          const description = (form.get("description") ?? "").trim();

          if (!seedItemCode || effectValue <= 0) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Hạt giống và giá trị (%) phải hợp lệ.");
            return;
          }

          const { error } = await supabase.from("discord_seed_effects").insert({
            seed_item_code: seedItemCode,
            effect_type: effectType,
            effect_value: effectValue,
            stack_mode: stackMode,
            max_total_value: maxTotalValue,
            require_mature: requireMature,
            is_active: isActive,
            description,
          });

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi thêm hiệu ứng hạt giống: ${escapeHtml(error.message)}</h3>`
            );
            return;
          }

          await getSeedEffectsMap(true);

          const msg = `Đã thêm hiệu ứng cho hạt giống ${seedItemCode}!`;
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=effects&saved=1&msg=${encodeURIComponent(msg)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi thêm hiệu ứng hạt giống:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi thêm hiệu ứng hạt giống.");
        }
        return;
      }

      // 9I. Lưu Vật phẩm dùng 1 lần (Tab 8)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/save-consumable"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }

          const itemCode = (form.get("item_code") ?? "").trim().toLowerCase();
          const effectType = (form.get("effect_type") ?? "protect_plot").trim();
          const effectValue = Math.max(
            0,
            Number.parseFloat(form.get("effect_value") ?? "0") || 0
          );
          const durationSeconds = Math.max(
            0,
            Number.parseInt(form.get("duration_seconds") ?? "0", 10) || 0
          );
          const isActive = form.get("is_active") === "on";
          const description = (form.get("description") ?? "").trim();

          if (!itemCode) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Vui lòng chọn vật phẩm.");
            return;
          }

          const { error } = await supabase
            .from("discord_consumable_effects")
            .upsert(
              {
                item_code: itemCode,
                effect_type: effectType,
                effect_value: effectValue,
                duration_seconds: durationSeconds,
                is_active: isActive,
                description,
              },
              { onConflict: "item_code" }
            );

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu vật phẩm dùng 1 lần: ${escapeHtml(error.message)}</h3>`
            );
            return;
          }

          await getConsumableEffectsMap(true);
          const msg = `Đã lưu vật phẩm dùng 1 lần: ${itemCode}!`;
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=consumables&saved=1&msg=${encodeURIComponent(msg)}`,
          });
          res.end();
        } catch (err) {
          console.error("Lỗi lưu consumable:", err);
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi máy chủ khi lưu vật phẩm dùng 1 lần.");
        }
        return;
      }

      // 9J. Xóa Vật phẩm dùng 1 lần (Tab 8)
      if (
        req.method === "POST" &&
        reqUrl.pathname === "/admin/delete-consumable"
      ) {
        try {
          const form = await readFormBody(req);
          const password = form.get("password") ?? "";
          if (!checkPassword(password)) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Sai mật khẩu quản trị.");
            return;
          }
          const itemCode = (form.get("item_code") ?? "").trim().toLowerCase();
          if (itemCode) {
            await supabase
              .from("discord_consumable_effects")
              .delete()
              .eq("item_code", itemCode);
            await getConsumableEffectsMap(true);
          }
          res.writeHead(302, {
            Location: `/admin?pw=${encodeURIComponent(password)}&tab=consumables&saved=1`,
          });
          res.end();
        } catch {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Lỗi xóa vật phẩm dùng 1 lần.");
        }
        return;
      }

      // 10. Giao diện trang quản trị /admin
      if (req.method === "GET" && reqUrl.pathname === "/admin") {
        const pw = reqUrl.searchParams.get("pw") ?? "";
        const saved = reqUrl.searchParams.get("saved") === "1";
        const customMsg = reqUrl.searchParams.get("msg") ?? "";
        const tabParam = reqUrl.searchParams.get("tab");
        const activeTab =
          tabParam === "recipes"
            ? "recipes"
            : tabParam === "shop"
              ? "shop"
              : tabParam === "import"
                ? "import"
                : tabParam === "gacha"
                  ? "gacha"
                  : tabParam === "weather"
                    ? "weather"
                    : tabParam === "effects"
                      ? "effects"
                      : tabParam === "consumables"
                        ? "consumables"
                        : "items";

        if (!checkPassword(pw)) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderLoginPage());
          return;
        }

        const [
          { data: itemsData },
          { data: recipesData },
          shopSnapshot,
          { data: gachaPacksData },
          { data: gachaPackItemsData },
          { data: sinkCfgData },
          { data: weatherStateData },
          { data: weathersData },
          { data: mutationsData },
          { data: weatherMutationsData },
          allSeedEffects,
          restockSnapshot,
          allConsumables,
        ] = await Promise.all([
          supabase
            .from("discord_items")
            .select("*")
            .order("drop_rate", { ascending: false }),
          supabase
            .from("discord_crop_recipes")
            .select(
              "seed_item_code, harvest_item_code, harvest_quantity, grow_seconds"
            )
            .order("grow_seconds", { ascending: true }),
          getShopSnapshot(),
          supabase
            .from("discord_gacha_packs")
            .select("*")
            .order("sort_order", { ascending: true }),
          supabase
            .from("discord_gacha_pack_items")
            .select("*")
            .order("weight", { ascending: false }),
          supabase
            .from("discord_sink_config")
            .select("*")
            .eq("id", 1)
            .maybeSingle(),
          supabase
            .from("discord_weather_state")
            .select("*")
            .eq("id", 1)
            .maybeSingle(),
          supabase
            .from("discord_weathers")
            .select("*")
            .order("weight", { ascending: false }),
          supabase
            .from("discord_mutations")
            .select("*")
            .order("price_bonus_mult", { ascending: true }),
          supabase
            .from("discord_weather_mutations")
            .select("*")
            .order("weather_code", { ascending: true }),
          getAllSeedEffectsRaw(),
          getRestockSnapshot(),
          getAllConsumableEffectsRaw(),
        ]);

        const items = [...(itemsData ?? [])].sort((a, b) =>
          String(a.code).localeCompare(String(b.code), "en", {
            numeric: true,
            sensitivity: "base",
          })
        );
        const recipes = [...(recipesData ?? [])].sort((a, b) =>
          String(a.seed_item_code).localeCompare(
            String(b.seed_item_code),
            "en",
            { numeric: true, sensitivity: "base" }
          )
        );
        const gachaPacks = gachaPacksData ?? [];
        const gachaPackItems = gachaPackItemsData ?? [];
        const weathers = weathersData ?? [];
        const mutationsList = mutationsData ?? [];
        const weatherMutations = weatherMutationsData ?? [];
        const itemMap = new Map(items.map((i) => [i.code, i]));
        const itemNameMap = new Map(items.map((i) => [i.code, i.name]));
        const shopPricingMap = new Map(
          shopSnapshot.items.map((s) => [s.code, s])
        );

        const sinkCfg = {
          plot_base_cost: Number(sinkCfgData?.plot_base_cost ?? 2000),
          plot_multiplier: Number(sinkCfgData?.plot_multiplier ?? 2.2),
          plot_max_slots: Number(sinkCfgData?.plot_max_slots ?? 20),
          showcase_base_cost: Number(sinkCfgData?.showcase_base_cost ?? 2000),
          showcase_multiplier: Number(sinkCfgData?.showcase_multiplier ?? 2.0),
          showcase_max_slots: Number(sinkCfgData?.showcase_max_slots ?? 25),
        };

        const totalPercent = items
          .filter((i) => i.is_active)
          .reduce((sum, i) => sum + Number(i.drop_rate ?? 0) * 100, 0);
        const pwAttr = escapeHtml(pw);

        const itemOptionsHtml = items
          .map(
            (i) =>
              `<option value="${escapeHtml(i.code)}">${escapeHtml(i.name)} (${escapeHtml(i.code)})</option>`
          )
          .join("");

        const rowsHtml = items
          .map((item) => {
            const pct = (Number(item.drop_rate ?? 0) * 100)
              .toFixed(2)
              .replace(/\.00$/, "");
            const kgVal = Number(item.base_kg ?? 0);
            const kgLabel = kgVal > 0 ? `${kgVal} kg` : "—";
            return [
              "<tr>",
              `  <td><code>${escapeHtml(item.code)}</code></td>`,
              `  <td><strong>${escapeHtml(item.name)}</strong></td>`,
              `  <td>${getRarityDot(item.rarity)} ${escapeHtml(normalizeRarity(item.rarity))}</td>`,
              `  <td>${pct}%</td>`,
              `  <td>${kgLabel}</td>`,
              `  <td>${item.is_active ? "Đang bật" : "Đã ẩn"}</td>`,
              `  <td style="color:#94a3b8;font-size:13px">${escapeHtml(item.description ?? "")}</td>`,
              '  <td style="white-space:nowrap">',
              '    <button type="button" class="btn-edit"',
              `      data-code="${escapeHtml(item.code)}"`,
              `      data-name="${escapeHtml(item.name)}"`,
              `      data-rarity="${escapeHtml(normalizeRarity(item.rarity))}"`,
              `      data-pct="${pct}"`,
              `      data-kg="${kgVal}"`,
              `      data-desc="${escapeHtml(item.description ?? "")}"`,
              `      data-active="${item.is_active ? "1" : "0"}"`,
              '      onclick="editItem(this)">Sửa</button>',
              '    <form method="POST" action="/admin/delete-item" style="display:inline;margin-left:4px" onsubmit="return confirm(\'Xóa vật phẩm này khỏi hệ thống (công thức & hiệu ứng liên quan cũng sẽ bị xóa)?\')">',
              `      <input type="hidden" name="password" value="${pwAttr}" />`,
              `      <input type="hidden" name="code" value="${escapeHtml(item.code)}" />`,
              '      <button type="submit" style="background:#ef4444;color:#fff;font-weight:700;border:none;padding:6px 10px;border-radius:6px;cursor:pointer;font-size:13px">Xóa</button>',
              "    </form>",
              "  </td>",
              "</tr>",
            ].join("\n");
          })
          .join("\n");

        const recipeRowsHtml = recipes
          .map((r) => {
            const seedLabel = itemNameMap.get(r.seed_item_code)
              ? `${itemNameMap.get(r.seed_item_code)} (${r.seed_item_code})`
              : r.seed_item_code;
            const harvestLabel = itemNameMap.get(r.harvest_item_code)
              ? `${itemNameMap.get(r.harvest_item_code)} (${r.harvest_item_code})`
              : r.harvest_item_code;

            return [
              "<tr>",
              `  <td><strong>${escapeHtml(seedLabel)}</strong></td>`,
              `  <td>${escapeHtml(harvestLabel)}</td>`,
              `  <td>x${r.harvest_quantity}</td>`,
              `  <td><strong>${r.grow_seconds}s</strong></td>`,
              "  <td>",
              '    <button type="button" class="btn-edit"',
              `      data-seed="${escapeHtml(r.seed_item_code)}"`,
              `      data-harvest="${escapeHtml(r.harvest_item_code)}"`,
              `      data-qty="${r.harvest_quantity}"`,
              `      data-grow="${r.grow_seconds}"`,
              '      onclick="editRecipe(this)">Sửa</button>',
              "  </td>",
              "</tr>",
            ].join("\n");
          })
          .join("\n");

        const shopPriceRowsHtml = items
          .map((item) => {
            const baseBuy = Math.max(0, Number(item.base_price ?? 0));
            const baseSell = Math.max(0, Number(item.base_sell_price ?? 0));
            const kgVal = Number(item.base_kg ?? 0);
            const buyOn = item.shop_buy_enabled !== false;
            const sellOn = item.shop_sell_enabled !== false;
            const live = shopPricingMap.get(item.code);

            const statusText = `Mua: ${buyOn ? "Bật" : "Tắt"} | Bán: ${sellOn ? "Bật" : "Tắt"}`;
            const deltaText =
              live && live.changePercent !== 0
                ? live.changePercent > 0
                  ? ` (+${live.changePercent}%)`
                  : ` (${live.changePercent}%)`
                : "";
            const kgSuffix = kgVal > 0 ? ` / ${kgVal}kg` : "";
            const liveText = live
              ? `${live.canBuy ? "Mua " + live.buyPrice : "Tắt mua"} / ${live.canSell ? "Bán " + live.sellPrice + kgSuffix : "Tắt bán"}${deltaText}`
              : "Chưa mở giao dịch";

            const minQty = Math.max(1, Number(item.restock_min_qty ?? 3));
            const maxQty = Math.max(minQty, Number(item.restock_max_qty ?? 8));
            const maxBuy = Math.max(0, Number(item.max_buy_per_user ?? 0));
            const rWeight = Math.max(0, Number(item.restock_weight ?? 100));
            const alwaysStock = Boolean(item.always_in_stock);
            const rSt = restockSnapshot.itemStatusMap.get(item.code);
            const stockInfo = !restockSnapshot.config.restockEnabled
              ? "Tắt Restock"
              : alwaysStock
                ? "♾️ Luôn có hàng"
                : rSt?.isStocked
                  ? `✅ Đang bán (${rSt.stockedQty} hạt)`
                  : "❌ Out of Stock";

            return [
              "<tr>",
              `  <td><code>${escapeHtml(item.code)}</code></td>`,
              `  <td><strong>${escapeHtml(item.name)}</strong></td>`,
              `  <td><strong>${baseBuy}</strong></td>`,
              `  <td><strong>${baseSell}${kgSuffix}</strong></td>`,
              `  <td>${escapeHtml(statusText)}</td>`,
              `  <td style="color:#94a3b8;font-size:13px">${escapeHtml(liveText)}<br>${stockInfo} • Nhập ${minQty}–${maxQty}${maxBuy > 0 ? ` • Max ${maxBuy}/ng` : ""} • W:${rWeight}</td>`,
              "  <td>",
              '    <button type="button" class="btn-edit"',
              `      data-code="${escapeHtml(item.code)}"`,
              `      data-name="${escapeHtml(item.name)}"`,
              `      data-buy="${baseBuy}"`,
              `      data-sell="${baseSell}"`,
              `      data-buyon="${buyOn ? "1" : "0"}"`,
              `      data-sellon="${sellOn ? "1" : "0"}"`,
              `      data-rmin="${minQty}"`,
              `      data-rmax="${maxQty}"`,
              `      data-rmaxbuy="${maxBuy}"`,
              `      data-rweight="${rWeight}"`,
              `      data-ralways="${alwaysStock ? "1" : "0"}"`,
              '      onclick="editBasePrice(this)">Sửa giá</button>',
              "  </td>",
              "</tr>",
            ].join("\n");
          })
          .join("\n");

        const packRowsHtml = gachaPacks
          .map((p) => {
            const def = itemMap.get(p.pack_item_code);
            const name = def?.name ?? p.pack_item_code;
            const rarity = normalizeRarity(def?.rarity ?? "Quý");
            const buyPrice = Number(def?.base_price ?? 0);
            const shopOn = def?.shop_buy_enabled !== false;
            const desc = def?.description ?? "";

            return [
              "<tr>",
              `  <td><code>${escapeHtml(p.pack_item_code)}</code></td>`,
              `  <td><strong>${escapeHtml(name)}</strong></td>`,
              `  <td>${escapeHtml(rarity)}</td>`,
              `  <td><strong>${buyPrice}</strong>đ (${shopOn ? "Bán !shop tui" : "Ẩn shop"})</td>`,
              `  <td>${p.pity_threshold > 0 ? p.pity_threshold + " lần" : "Tắt"}</td>`,
              `  <td>${p.is_enabled ? "Cho mở" : "Khóa mở"}</td>`,
              "  <td>",
              '    <button type="button" class="btn-edit"',
              `      data-code="${escapeHtml(p.pack_item_code)}"`,
              `      data-name="${escapeHtml(name)}"`,
              `      data-rarity="${escapeHtml(rarity)}"`,
              `      data-price="${buyPrice}"`,
              `      data-pity="${p.pity_threshold}"`,
              `      data-sort="${p.sort_order}"`,
              `      data-desc="${escapeHtml(desc)}"`,
              `      data-shopon="${shopOn ? "1" : "0"}"`,
              `      data-enabled="${p.is_enabled ? "1" : "0"}"`,
              '      onclick="editGachaPack(this)">Sửa túi</button>',
              "  </td>",
              "</tr>",
            ].join("\n");
          })
          .join("\n");

        const weightByPack = new Map<string, number>();
        for (const entry of gachaPackItems) {
          if (!entry.is_active) continue;
          weightByPack.set(
            entry.pack_item_code,
            (weightByPack.get(entry.pack_item_code) ?? 0) +
              Number(entry.weight ?? 0)
          );
        }

        const totalPctLabel = totalPercent.toFixed(2).replace(/\.00$/, "");

        const buildItemOptions = (selectedCode: string) =>
          items
            .map(
              (i) =>
                `<option value="${escapeHtml(i.code)}" ${i.code === selectedCode ? "selected" : ""}>${escapeHtml(i.name)} (${escapeHtml(i.code)})</option>`
            )
            .join("");

        const packItemsByPack = new Map<string, typeof gachaPackItems>();
        for (const entry of gachaPackItems) {
          const arr = packItemsByPack.get(entry.pack_item_code) ?? [];
          arr.push(entry);
          packItemsByPack.set(entry.pack_item_code, arr);
        }

        const packAccordionsHtml = gachaPacks
          .map((p) => {
            const def = itemMap.get(p.pack_item_code);
            const name = def?.name ?? p.pack_item_code;
            const packEntries = packItemsByPack.get(p.pack_item_code) ?? [];
            const totalW = weightByPack.get(p.pack_item_code) ?? 0;

            const rowsHtml = packEntries
              .map((entry) => {
                const w = Number(entry.weight ?? 0);
                const pct =
                  entry.is_active && totalW > 0
                    ? ((w / totalW) * 100).toFixed(1).replace(/\.0$/, "") + "%"
                    : "0%";
                return [
                  `<tr data-entry-id="${escapeHtml(String(entry.id))}">`,
                  `  <td><select class="b-reward">${buildItemOptions(String(entry.reward_item_code))}</select></td>`,
                  `  <td style="width:90px"><input type="number" class="b-qty" min="1" value="${Number(entry.quantity ?? 1)}" /></td>`,
                  `  <td style="width:105px"><input type="number" class="b-weight" step="0.01" min="0.01" value="${w}" /></td>`,
                  `  <td style="width:70px;color:#94a3b8">${pct}</td>`,
                  `  <td style="width:80px;text-align:center"><input type="checkbox" class="b-featured" style="width:auto" ${entry.is_featured ? "checked" : ""} /></td>`,
                  `  <td style="width:70px;text-align:center"><input type="checkbox" class="b-active" style="width:auto" ${entry.is_active ? "checked" : ""} /></td>`,
                  '  <td style="width:64px"><button type="button" class="btn-del-row" onclick="removeBatchRow(this)">Xóa</button></td>',
                  "</tr>",
                ].join("\n");
              })
              .join("\n");

            return [
              '<details class="acc-item">',
              `  <summary class="acc-summary">`,
              `    <span>🎒 <strong>${escapeHtml(name)}</strong> <code style="color:#94a3b8">${escapeHtml(p.pack_item_code)}</code></span>`,
              `    <span style="color:#94a3b8;font-size:13px">${packEntries.length} vật phẩm • ${p.is_enabled ? '<span class="badge-on">Cho mở</span>' : '<span class="badge-off">Khóa mở</span>'}</span>`,
              "  </summary>",
              '  <div class="acc-body">',
              '    <form method="POST" action="/admin/save-gacha-pack-batch" onsubmit="return submitPackBatch(this)">',
              `      <input type="hidden" name="password" value="${pwAttr}" />`,
              `      <input type="hidden" name="pack_item_code" value="${escapeHtml(p.pack_item_code)}" />`,
              '      <input type="hidden" name="rows_json" class="batch-rows-json" />',
              '      <input type="hidden" name="deleted_ids_json" class="batch-del-json" value="[]" />',
              '      <div style="overflow-x:auto"><table><thead><tr><th>Vật phẩm rơi ra</th><th>Số lượng</th><th>Trọng số</th><th>Tỉ lệ</th><th>Pity 🌟</th><th>Bật</th><th>Xóa</th></tr></thead><tbody class="batch-tbody">',
              rowsHtml,
              "      </tbody></table></div>",
              '      <div style="margin-top:12px;display:flex;gap:10px;flex-wrap:wrap">',
              '        <button type="button" class="btn-add-row" onclick="addPackRewardRow(this)">+ Thêm vật phẩm</button>',
              '        <button type="submit" class="btn-submit" style="margin-top:0;background:#10b981;color:#fff">💾 Lưu tất cả thay đổi</button>',
              "      </div>",
              "    </form>",
              "  </div>",
              "</details>",
            ].join("\n");
          })
          .join("\n");

        const weatherMap = new Map(weathers.map((w) => [String(w.code), w]));
        const curWeatherCode = String(
          weatherStateData?.current_weather_code ?? ""
        );
        const curWeather = curWeatherCode ? weatherMap.get(curWeatherCode) : null;
        const curEndsAt = weatherStateData?.ends_at
          ? new Date(String(weatherStateData.ends_at)).toLocaleString("vi-VN")
          : "Chưa có";

        const weatherOptionsHtml = weathers
          .map(
            (w) =>
              `<option value="${escapeHtml(String(w.code))}" ${String(w.code) === curWeatherCode ? "selected" : ""}>${escapeHtml(String(w.icon ?? "🌤️"))} ${escapeHtml(String(w.name))} (${escapeHtml(String(w.code))})</option>`
          )
          .join("");

        const mutationOptionsHtml = mutationsList
          .map(
            (m) =>
              `<option value="${escapeHtml(String(m.code))}">${escapeHtml(String(m.icon ?? "✨"))} ${escapeHtml(String(m.name))} (${escapeHtml(String(m.code))})</option>`
          )
          .join("");

        const mutationRowsHtml = mutationsList
          .map((m) => {
            const bonusPct = Math.round(
              Number(m.price_bonus_mult ?? 0) * 100
            );
            return [
              "<tr>",
              `  <td><strong>${escapeHtml(String(m.icon ?? "✨"))} ${escapeHtml(String(m.name))}</strong><br><code style="color:#94a3b8;font-size:12px">${escapeHtml(String(m.code))}</code></td>`,
              `  <td>+${Number(m.price_bonus_mult ?? 0)}x <em>(+${bonusPct}%)</em></td>`,
              `  <td>${Number(m.max_per_crop ?? 1)}</td>`,
              `  <td>${escapeHtml(String(m.description ?? ""))}</td>`,
              `  <td><button type="button" class="btn-edit" data-code="${escapeHtml(String(m.code))}" data-name="${escapeHtml(String(m.name))}" data-icon="${escapeHtml(String(m.icon ?? "✨"))}" data-desc="${escapeHtml(String(m.description ?? ""))}" data-mult="${Number(m.price_bonus_mult ?? 0)}" data-max="${Number(m.max_per_crop ?? 1)}" onclick="editMutation(this)">Sửa</button></td>`,
              "</tr>",
            ].join("\n");
          })
          .join("\n");

        const weatherWeightTotals = new Map<string, number>();
        for (const wm of weatherMutations) {
          if (wm.is_active !== false && Number(wm.weight ?? 0) > 0) {
            const wc = String(wm.weather_code);
            weatherWeightTotals.set(
              wc,
              (weatherWeightTotals.get(wc) ?? 0) + Number(wm.weight ?? 0)
            );
          }
        }

        const wmByWeather = new Map<string, typeof weatherMutations>();
        for (const wm of weatherMutations) {
          const wc = String(wm.weather_code);
          const arr = wmByWeather.get(wc) ?? [];
          arr.push(wm);
          wmByWeather.set(wc, arr);
        }

        const buildMutOptions = (selectedCode: string) =>
          mutationsList
            .map(
              (m) =>
                `<option value="${escapeHtml(String(m.code))}" ${String(m.code) === selectedCode ? "selected" : ""}>${escapeHtml(String(m.icon ?? "✨"))} ${escapeHtml(String(m.name))} (${escapeHtml(String(m.code))})</option>`
            )
            .join("");

        const weatherAccordionsHtml = weathers
          .map((w) => {
            const wCode = String(w.code);
            const isCurrent = wCode === curWeatherCode;
            const chancePct = Math.round(
              Number(w.user_trigger_chance ?? 0) * 100
            );
            const wmList = wmByWeather.get(wCode) ?? [];
            const totalW = weatherWeightTotals.get(wCode) ?? 0;

            const mutRowsHtml = wmList
              .map((wm) => {
                const mCode = String(wm.mutation_code);
                const active = wm.is_active !== false;
                const wVal = Number(wm.weight ?? 0);
                const pct =
                  active && totalW > 0
                    ? ((wVal / totalW) * 100).toFixed(1).replace(/\.0$/, "") + "%"
                    : "0%";
                return [
                  "<tr>",
                  `  <td><select class="wm-mut">${buildMutOptions(mCode)}</select></td>`,
                  `  <td style="width:110px"><input type="number" class="wm-weight" min="0" value="${wVal}" /></td>`,
                  `  <td style="width:75px;color:#94a3b8">${pct}</td>`,
                  `  <td style="width:70px;text-align:center"><input type="checkbox" class="wm-active" style="width:auto" ${active ? "checked" : ""} /></td>`,
                  '  <td style="width:64px"><button type="button" class="btn-del-row" onclick="removeBatchRow(this)">Xóa</button></td>',
                  "</tr>",
                ].join("\n");
              })
              .join("\n");

            return [
              `<details class="acc-item"${isCurrent ? " open" : ""}>`,
              '  <summary class="acc-summary">',
              `    <span>${escapeHtml(String(w.icon ?? "🌤️"))} <strong>${escapeHtml(String(w.name))}</strong> <code style="color:#94a3b8">${escapeHtml(wCode)}</code>${isCurrent ? ' <span class="badge-on">Đang chạy</span>' : ""}</span>`,
              `    <span style="color:#94a3b8;font-size:13px">${Number(w.duration_seconds ?? 300)}s • tick ${Number(w.tick_interval_seconds ?? 30)}s • ${chancePct}% • ${Number(w.random_plot_count ?? 1)} ô • ${wmList.length} đột biến</span>`,
              "  </summary>",
              '  <div class="acc-body">',
              '    <form method="POST" action="/admin/force-weather" style="margin-bottom:12px">',
              `      <input type="hidden" name="password" value="${pwAttr}" />`,
              `      <input type="hidden" name="weather_code" value="${escapeHtml(wCode)}" />`,
              '      <button type="submit" style="background:#0284c7;color:#fff;font-weight:700;border:none;padding:7px 14px;border-radius:6px;cursor:pointer;font-size:13px">⚡ Ép bật thời tiết này ngay</button>',
              "    </form>",
              '    <form method="POST" action="/admin/save-weather-batch" onsubmit="return submitWeatherBatch(this)">',
              `      <input type="hidden" name="password" value="${pwAttr}" />`,
              `      <input type="hidden" name="weather_code" value="${escapeHtml(wCode)}" />`,
              '      <input type="hidden" name="rows_json" class="batch-rows-json" />',
              '      <div class="grid">',
              `        <div><label>Tên hiển thị</label><input name="name" value="${escapeHtml(String(w.name))}" required /></div>`,
              `        <div><label>Icon</label><input name="icon" value="${escapeHtml(String(w.icon ?? "🌤️"))}" /></div>`,
              `        <div><label>Thời lượng (duration_seconds)</label><input type="number" min="10" name="duration_seconds" value="${Number(w.duration_seconds ?? 300)}" required /></div>`,
              `        <div><label>Chu kỳ tick (tick_interval_seconds)</label><input type="number" min="5" name="tick_interval_seconds" value="${Number(w.tick_interval_seconds ?? 30)}" required /></div>`,
              `        <div><label>Tỉ lệ/nhịp (user_trigger_chance)</label><input type="number" step="0.01" min="0" max="1" name="user_trigger_chance" value="${Number(w.user_trigger_chance ?? 0)}" required /></div>`,
              `        <div><label>Số ô roll (random_plot_count)</label><input type="number" min="0" name="random_plot_count" value="${Number(w.random_plot_count ?? 1)}" required /></div>`,
              `        <div><label>Trọng số (weight)</label><input type="number" min="0" name="weight" value="${Number(w.weight ?? 10)}" required /></div>`,
              "      </div>",
              `      <div style="margin-top:10px"><label>Mô tả thời tiết</label><input name="description" value="${escapeHtml(String(w.description ?? ""))}" /></div>`,
              '      <h4 style="margin:14px 0 8px">Đột biến trong thời tiết này</h4>',
              '      <div style="overflow-x:auto"><table><thead><tr><th>Đột biến</th><th>Trọng số (weight)</th><th>Tỉ lệ</th><th>Bật</th><th>Xóa</th></tr></thead><tbody class="batch-tbody">',
              mutRowsHtml,
              "      </tbody></table></div>",
              '      <div style="margin-top:12px;display:flex;gap:10px;flex-wrap:wrap">',
              '        <button type="button" class="btn-add-row" onclick="addWeatherMutRow(this)">+ Thêm đột biến</button>',
              '        <button type="submit" class="btn-submit" style="margin-top:0;background:#10b981;color:#fff">💾 Lưu tất cả thay đổi</button>',
              "      </div>",
              "    </form>",
              "  </div>",
              "</details>",
            ].join("\n");
          })
          .join("\n");

        const seedCodesSet = new Set<string>(
          recipes.map((r) => String(r.seed_item_code))
        );
        for (const eff of allSeedEffects) {
          seedCodesSet.add(eff.seed_item_code);
        }
        const seedOptionsHtml = Array.from(seedCodesSet)
          .sort((a, b) =>
            a.localeCompare(b, "en", { numeric: true, sensitivity: "base" })
          )
          .map((code) => {
            const label = itemNameMap.get(code)
              ? `${itemNameMap.get(code)} (${code})`
              : code;
            return `<option value="${escapeHtml(code)}">${escapeHtml(label)}</option>`;
          })
          .join("");

        const buildEffectTypeOptions = (selected: SeedEffectType) =>
          (Object.keys(SEED_EFFECT_META) as SeedEffectType[])
            .map((k) => {
              const m = SEED_EFFECT_META[k];
              return `<option value="${k}" ${k === selected ? "selected" : ""}>${m.icon} ${escapeHtml(m.label)}</option>`;
            })
            .join("");

        const buildStackModeOptions = (selected: SeedEffectStackMode) =>
          (Object.keys(STACK_MODE_LABELS) as SeedEffectStackMode[])
            .map(
              (k) =>
                `<option value="${k}" ${k === selected ? "selected" : ""}>${escapeHtml(STACK_MODE_LABELS[k])}</option>`
            )
            .join("");

        const effectsBySeed = new Map<string, typeof allSeedEffects>();
        for (const eff of allSeedEffects) {
          const arr = effectsBySeed.get(eff.seed_item_code) ?? [];
          arr.push(eff);
          effectsBySeed.set(eff.seed_item_code, arr);
        }

        const seedEffectAccordionsHtml = Array.from(effectsBySeed.entries())
          .map(([seedCode, effList]) => {
            const seedLabel = itemNameMap.get(seedCode) ?? seedCode;
            const rowsHtml = effList
              .map((eff) =>
                [
                  "<tr>",
                  `  <td><select class="se-type">${buildEffectTypeOptions(eff.effect_type)}</select></td>`,
                  `  <td style="width:90px"><input type="number" class="se-val" step="0.1" min="0.1" value="${eff.effect_value}" /></td>`,
                  `  <td><select class="se-mode">${buildStackModeOptions(eff.stack_mode)}</select></td>`,
                  `  <td style="width:90px"><input type="number" class="se-cap" step="0.1" min="0" value="${eff.max_total_value}" title="0 = không giới hạn" /></td>`,
                  `  <td style="width:85px;text-align:center"><input type="checkbox" class="se-mature" style="width:auto" ${eff.require_mature ? "checked" : ""} /></td>`,
                  `  <td style="width:65px;text-align:center"><input type="checkbox" class="se-active" style="width:auto" ${eff.is_active ? "checked" : ""} /></td>`,
                  `  <td><input type="text" class="se-desc" value="${escapeHtml(eff.description)}" placeholder="Mô tả..." /></td>`,
                  '  <td style="width:64px"><button type="button" class="btn-del-row" onclick="removeBatchRow(this)">Xóa</button></td>',
                  "</tr>",
                ].join("\n")
              )
              .join("\n");

            return [
              '<details class="acc-item" open>',
              '  <summary class="acc-summary">',
              `    <span>🌱 <strong>${escapeHtml(seedLabel)}</strong> <code style="color:#94a3b8">${escapeHtml(seedCode)}</code></span>`,
              `    <span style="color:#94a3b8;font-size:13px">${effList.length} hiệu ứng</span>`,
              "  </summary>",
              '  <div class="acc-body">',
              '    <form method="POST" action="/admin/save-seed-effects-batch" onsubmit="return submitSeedEffectBatch(this)">',
              `      <input type="hidden" name="password" value="${pwAttr}" />`,
              `      <input type="hidden" name="seed_item_code" value="${escapeHtml(seedCode)}" />`,
              '      <input type="hidden" name="rows_json" class="batch-rows-json" />',
              '      <div style="overflow-x:auto"><table><thead><tr><th>Loại hiệu ứng</th><th>Giá trị (%)</th><th>Cộng dồn</th><th>Trần tối đa (%)</th><th>Khi chín</th><th>Bật</th><th>Mô tả</th><th>Xóa</th></tr></thead><tbody class="batch-tbody">',
              rowsHtml,
              "      </tbody></table></div>",
              '      <div style="margin-top:12px;display:flex;gap:10px;flex-wrap:wrap">',
              '        <button type="button" class="btn-add-row" onclick="addSeedEffectRow(this)">+ Thêm hiệu ứng</button>',
              '        <button type="submit" class="btn-submit" style="margin-top:0;background:#10b981;color:#fff">💾 Lưu tất cả thay đổi</button>',
              "      </div>",
              "    </form>",
              "  </div>",
              "</details>",
            ].join("\n");
          })
          .join("\n");

        const consumableTypeOptionsHtml = (
          Object.keys(CONSUMABLE_EFFECT_META) as ConsumableEffectType[]
        )
          .map((k) => {
            const m = CONSUMABLE_EFFECT_META[k];
            return `<option value="${k}">${m.icon} ${escapeHtml(m.label)}</option>`;
          })
          .join("");

        const consumableRowsHtml = allConsumables
          .map((c) => {
            const label = itemNameMap.get(c.item_code)
              ? `${itemNameMap.get(c.item_code)} (${c.item_code})`
              : c.item_code;
            const meta = CONSUMABLE_EFFECT_META[c.effect_type];
            const valText =
              c.effect_type === "protect_plot"
                ? c.duration_seconds > 0
                  ? `${c.duration_seconds}s`
                  : "Tới khi thu hoạch"
                : `+${c.effect_value}% kg`;
            return [
              "<tr>",
              `  <td><strong>${escapeHtml(label)}</strong></td>`,
              `  <td>${meta.icon} ${escapeHtml(meta.label)}</td>`,
              `  <td><strong>${valText}</strong></td>`,
              `  <td>${c.is_active ? '<span class="badge-on">Đang bật</span>' : '<span class="badge-off">Đang tắt</span>'}</td>`,
              `  <td style="color:#94a3b8;font-size:13px">${escapeHtml(c.description)}</td>`,
              '  <td style="white-space:nowrap">',
              `    <button type="button" class="btn-edit" data-code="${escapeHtml(c.item_code)}" data-type="${escapeHtml(c.effect_type)}" data-val="${c.effect_value}" data-dur="${c.duration_seconds}" data-active="${c.is_active ? "1" : "0"}" data-desc="${escapeHtml(c.description)}" onclick="editConsumable(this)">Sửa</button>`,
              '    <form method="POST" action="/admin/delete-consumable" style="display:inline;margin-left:4px" onsubmit="return confirm(\'Xóa cấu hình vật phẩm dùng 1 lần này?\')">',
              `      <input type="hidden" name="password" value="${pwAttr}" />`,
              `      <input type="hidden" name="item_code" value="${escapeHtml(c.item_code)}" />`,
              '      <button type="submit" style="background:#ef4444;color:#fff;font-weight:700;border:none;padding:6px 10px;border-radius:6px;cursor:pointer;font-size:13px">Xóa</button>',
              "    </form>",
              "  </td>",
              "</tr>",
            ].join("\n");
          })
          .join("\n");

        const noticeText = customMsg
          ? escapeHtml(customMsg)
          : "Đã lưu dữ liệu và cập nhật hệ thống thành công!";

        const sampleJson = JSON.stringify(
          {
            items: [
              {
                code: "linh_thao_hat",
                name: "Linh Thảo Hạt",
                rarity: "Thường",
                drop_percent: 25,
                base_kg: 0,
                description: "Hạt giống linh thảo cơ bản",
                is_active: true,
                buy_price: 20,
                sell_price: 10,
                can_buy: true,
                can_sell: false,
                recipe: {
                  harvest_code: "linh_thao",
                  quantity: 2,
                  grow_seconds: 120,
                },
              },
              {
                code: "linh_thao",
                name: "Linh Thảo",
                rarity: "Thường",
                drop_percent: 0,
                base_kg: 5,
                description: "Nông sản thu hoạch từ Linh Thảo Hạt (5kg cơ bản)",
                is_active: true,
                buy_price: 0,
                sell_price: 50,
                can_buy: false,
                can_sell: true,
              },
            ],
            weathers: [
              {
                code: "mua_linh_lo",
                name: "Mưa Linh Lộ",
                icon: "🌧️",
                description: "Mưa linh khí rơi xuống, tăng cơ hội đột biến.",
                duration_seconds: 600,
                tick_interval_seconds: 60,
                user_trigger_chance: 0.4,
                random_plot_count: 2,
                weight: 30,
              },
            ],
            mutations: [
              {
                code: "linh_lo",
                name: "Linh Lộ",
                icon: "💧",
                description: "Tăng 50% giá trị bán nông sản.",
                price_bonus_mult: 0.5,
                max_per_crop: 1,
              },
            ],
            weather_mutations: [
              {
                weather_code: "mua_linh_lo",
                mutation_code: "linh_lo",
                weight: 100,
                is_active: true,
              },
            ],
          },
          null,
          2
        );

        const clientScript = [
          "<script>",
          "function switchTab(tab) {",
          "  ['items', 'recipes', 'shop', 'import', 'gacha', 'weather', 'effects', 'consumables'].forEach(function(t) {",
          "    document.getElementById('panel-' + t).classList.toggle('active', t === tab);",
          "    document.getElementById('btn-tab-' + t).classList.toggle('active', t === tab);",
          "  });",
          "}",
          "function editMutation(btn) {",
          "  switchTab('weather');",
          "  document.getElementById('m-code').value = btn.dataset.code || '';",
          "  document.getElementById('m-name').value = btn.dataset.name || '';",
          "  document.getElementById('m-icon').value = btn.dataset.icon || '✨';",
          "  document.getElementById('m-desc').value = btn.dataset.desc || '';",
          "  document.getElementById('m-mult').value = btn.dataset.mult || '0.5';",
          "  document.getElementById('m-max').value = btn.dataset.max || '1';",
          "  document.getElementById('mutation-form-title').textContent = 'Đang sửa đột biến: ' + (btn.dataset.name || btn.dataset.code);",
          "  document.getElementById('mutation-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function resetMutationForm() {",
          "  document.getElementById('mutation-form').reset();",
          "  document.getElementById('m-icon').value = '✨';",
          "  document.getElementById('m-mult').value = '0.5';",
          "  document.getElementById('m-max').value = '1';",
          "  document.getElementById('mutation-form-title').textContent = 'Thêm mới hoặc Cập nhật Đột biến (discord_mutations)';",
          "}",
          "function removeBatchRow(btn) {",
          "  var tr = btn.closest('tr');",
          "  var form = btn.closest('form');",
          "  var entryId = tr.dataset.entryId;",
          "  if (entryId && form) {",
          "    var delInput = form.querySelector('.batch-del-json');",
          "    if (delInput) {",
          "      var arr = JSON.parse(delInput.value || '[]');",
          "      arr.push(entryId);",
          "      delInput.value = JSON.stringify(arr);",
          "    }",
          "  }",
          "  tr.remove();",
          "}",
          "function addPackRewardRow(btn) {",
          "  var form = btn.closest('form');",
          "  var tbody = form.querySelector('.batch-tbody');",
          "  var tpl = document.getElementById('tpl-item-options').innerHTML;",
          "  var tr = document.createElement('tr');",
          "  tr.innerHTML = '<td><select class=\"b-reward\">' + tpl + '</select></td>' +",
          "    '<td style=\"width:90px\"><input type=\"number\" class=\"b-qty\" min=\"1\" value=\"1\" /></td>' +",
          "    '<td style=\"width:105px\"><input type=\"number\" class=\"b-weight\" step=\"0.01\" min=\"0.01\" value=\"10\" /></td>' +",
          "    '<td style=\"width:70px;color:#94a3b8\">mới</td>' +",
          "    '<td style=\"width:80px;text-align:center\"><input type=\"checkbox\" class=\"b-featured\" style=\"width:auto\" /></td>' +",
          "    '<td style=\"width:70px;text-align:center\"><input type=\"checkbox\" class=\"b-active\" style=\"width:auto\" checked /></td>' +",
          "    '<td style=\"width:64px\"><button type=\"button\" class=\"btn-del-row\" onclick=\"removeBatchRow(this)\">Xóa</button></td>';",
          "  tbody.appendChild(tr);",
          "}",
          "function submitPackBatch(form) {",
          "  var rows = [];",
          "  form.querySelectorAll('.batch-tbody tr').forEach(function(tr) {",
          "    rows.push({",
          "      id: tr.dataset.entryId || '',",
          "      reward_item_code: tr.querySelector('.b-reward').value,",
          "      quantity: parseInt(tr.querySelector('.b-qty').value || '1', 10) || 1,",
          "      weight: parseFloat(tr.querySelector('.b-weight').value || '10') || 10,",
          "      is_featured: tr.querySelector('.b-featured').checked,",
          "      is_active: tr.querySelector('.b-active').checked",
          "    });",
          "  });",
          "  form.querySelector('.batch-rows-json').value = JSON.stringify(rows);",
          "  return true;",
          "}",
          "function editConsumable(btn) {",
          "  switchTab('consumables');",
          "  document.getElementById('c-code').value = btn.dataset.code || '';",
          "  document.getElementById('c-type').value = btn.dataset.type || 'protect_plot';",
          "  document.getElementById('c-val').value = btn.dataset.val || '0';",
          "  document.getElementById('c-dur').value = btn.dataset.dur || '0';",
          "  document.getElementById('c-active').checked = btn.dataset.active === '1';",
          "  document.getElementById('c-desc').value = btn.dataset.desc || '';",
          "  document.getElementById('cons-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function addSeedEffectRow(btn) {",
          "  var form = btn.closest('form');",
          "  var tbody = form.querySelector('.batch-tbody');",
          "  var typeTpl = document.getElementById('tpl-eff-types').innerHTML;",
          "  var modeTpl = document.getElementById('tpl-eff-modes').innerHTML;",
          "  var tr = document.createElement('tr');",
          "  tr.innerHTML = '<td><select class=\"se-type\">' + typeTpl + '</select></td>' +",
          "    '<td style=\"width:90px\"><input type=\"number\" class=\"se-val\" step=\"0.1\" min=\"0.1\" value=\"10\" /></td>' +",
          "    '<td><select class=\"se-mode\">' + modeTpl + '</select></td>' +",
          "    '<td style=\"width:90px\"><input type=\"number\" class=\"se-cap\" step=\"0.1\" min=\"0\" value=\"0\" /></td>' +",
          "    '<td style=\"width:85px;text-align:center\"><input type=\"checkbox\" class=\"se-mature\" style=\"width:auto\" /></td>' +",
          "    '<td style=\"width:65px;text-align:center\"><input type=\"checkbox\" class=\"se-active\" style=\"width:auto\" checked /></td>' +",
          "    '<td><input type=\"text\" class=\"se-desc\" placeholder=\"Mô tả...\" /></td>' +",
          "    '<td style=\"width:64px\"><button type=\"button\" class=\"btn-del-row\" onclick=\"removeBatchRow(this)\">Xóa</button></td>';",
          "  tbody.appendChild(tr);",
          "}",
          "function submitSeedEffectBatch(form) {",
          "  var rows = [];",
          "  form.querySelectorAll('.batch-tbody tr').forEach(function(tr) {",
          "    rows.push({",
          "      effect_type: tr.querySelector('.se-type').value,",
          "      effect_value: parseFloat(tr.querySelector('.se-val').value || '0') || 0,",
          "      stack_mode: tr.querySelector('.se-mode').value,",
          "      max_total_value: parseFloat(tr.querySelector('.se-cap').value || '0') || 0,",
          "      require_mature: tr.querySelector('.se-mature').checked,",
          "      is_active: tr.querySelector('.se-active').checked,",
          "      description: tr.querySelector('.se-desc').value || ''",
          "    });",
          "  });",
          "  form.querySelector('.batch-rows-json').value = JSON.stringify(rows);",
          "  return true;",
          "}",
          "function editConsumable(btn) {",
          "  switchTab('consumables');",
          "  document.getElementById('c-code').value = btn.dataset.code || '';",
          "  document.getElementById('c-type').value = btn.dataset.type || 'protect_plot';",
          "  document.getElementById('c-val').value = btn.dataset.val || '0';",
          "  document.getElementById('c-dur').value = btn.dataset.dur || '0';",
          "  document.getElementById('c-active').checked = btn.dataset.active === '1';",
          "  document.getElementById('c-desc').value = btn.dataset.desc || '';",
          "  document.getElementById('cons-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function addWeatherMutRow(btn) {",
          "  var form = btn.closest('form');",
          "  var tbody = form.querySelector('.batch-tbody');",
          "  var tpl = document.getElementById('tpl-mut-options').innerHTML;",
          "  var tr = document.createElement('tr');",
          "  tr.innerHTML = '<td><select class=\"wm-mut\">' + tpl + '</select></td>' +",
          "    '<td style=\"width:110px\"><input type=\"number\" class=\"wm-weight\" min=\"0\" value=\"10\" /></td>' +",
          "    '<td style=\"width:75px;color:#94a3b8\">mới</td>' +",
          "    '<td style=\"width:70px;text-align:center\"><input type=\"checkbox\" class=\"wm-active\" style=\"width:auto\" checked /></td>' +",
          "    '<td style=\"width:64px\"><button type=\"button\" class=\"btn-del-row\" onclick=\"removeBatchRow(this)\">Xóa</button></td>';",
          "  tbody.appendChild(tr);",
          "}",
          "function submitWeatherBatch(form) {",
          "  var rows = [];",
          "  form.querySelectorAll('.batch-tbody tr').forEach(function(tr) {",
          "    rows.push({",
          "      mutation_code: tr.querySelector('.wm-mut').value,",
          "      weight: parseInt(tr.querySelector('.wm-weight').value || '10', 10) || 0,",
          "      is_active: tr.querySelector('.wm-active').checked",
          "    });",
          "  });",
          "  form.querySelector('.batch-rows-json').value = JSON.stringify(rows);",
          "  return true;",
          "}",
          "function editConsumable(btn) {",
          "  switchTab('consumables');",
          "  document.getElementById('c-code').value = btn.dataset.code || '';",
          "  document.getElementById('c-type').value = btn.dataset.type || 'protect_plot';",
          "  document.getElementById('c-val').value = btn.dataset.val || '0';",
          "  document.getElementById('c-dur').value = btn.dataset.dur || '0';",
          "  document.getElementById('c-active').checked = btn.dataset.active === '1';",
          "  document.getElementById('c-desc').value = btn.dataset.desc || '';",
          "  document.getElementById('cons-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function addSeedEffectRow(btn) {",
          "  var form = btn.closest('form');",
          "  var tbody = form.querySelector('.batch-tbody');",
          "  var typeTpl = document.getElementById('tpl-eff-types').innerHTML;",
          "  var modeTpl = document.getElementById('tpl-eff-modes').innerHTML;",
          "  var tr = document.createElement('tr');",
          "  tr.innerHTML = '<td><select class=\"se-type\">' + typeTpl + '</select></td>' +",
          "    '<td style=\"width:90px\"><input type=\"number\" class=\"se-val\" step=\"0.1\" min=\"0.1\" value=\"10\" /></td>' +",
          "    '<td><select class=\"se-mode\">' + modeTpl + '</select></td>' +",
          "    '<td style=\"width:90px\"><input type=\"number\" class=\"se-cap\" step=\"0.1\" min=\"0\" value=\"0\" /></td>' +",
          "    '<td style=\"width:85px;text-align:center\"><input type=\"checkbox\" class=\"se-mature\" style=\"width:auto\" /></td>' +",
          "    '<td style=\"width:65px;text-align:center\"><input type=\"checkbox\" class=\"se-active\" style=\"width:auto\" checked /></td>' +",
          "    '<td><input type=\"text\" class=\"se-desc\" placeholder=\"Mô tả...\" /></td>' +",
          "    '<td style=\"width:64px\"><button type=\"button\" class=\"btn-del-row\" onclick=\"removeBatchRow(this)\">Xóa</button></td>';",
          "  tbody.appendChild(tr);",
          "}",
          "function submitSeedEffectBatch(form) {",
          "  var rows = [];",
          "  form.querySelectorAll('.batch-tbody tr').forEach(function(tr) {",
          "    rows.push({",
          "      effect_type: tr.querySelector('.se-type').value,",
          "      effect_value: parseFloat(tr.querySelector('.se-val').value || '0') || 0,",
          "      stack_mode: tr.querySelector('.se-mode').value,",
          "      max_total_value: parseFloat(tr.querySelector('.se-cap').value || '0') || 0,",
          "      require_mature: tr.querySelector('.se-mature').checked,",
          "      is_active: tr.querySelector('.se-active').checked,",
          "      description: tr.querySelector('.se-desc').value || ''",
          "    });",
          "  });",
          "  form.querySelector('.batch-rows-json').value = JSON.stringify(rows);",
          "  return true;",
          "}",
          "function editConsumable(btn) {",
          "  switchTab('consumables');",
          "  document.getElementById('c-code').value = btn.dataset.code || '';",
          "  document.getElementById('c-type').value = btn.dataset.type || 'protect_plot';",
          "  document.getElementById('c-val').value = btn.dataset.val || '0';",
          "  document.getElementById('c-dur').value = btn.dataset.dur || '0';",
          "  document.getElementById('c-active').checked = btn.dataset.active === '1';",
          "  document.getElementById('c-desc').value = btn.dataset.desc || '';",
          "  document.getElementById('cons-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function editItem(btn) {",
          "  switchTab('items');",
          "  document.getElementById('f-orig-code').value = btn.dataset.code || '';",
          "  document.getElementById('f-code').value = btn.dataset.code || '';",
          "  document.getElementById('f-name').value = btn.dataset.name || '';",
          "  document.getElementById('f-rarity').value = btn.dataset.rarity || 'Thường';",
          "  document.getElementById('f-pct').value = btn.dataset.pct || '0';",
          "  document.getElementById('f-kg').value = btn.dataset.kg || '0';",
          "  document.getElementById('f-desc').value = btn.dataset.desc || '';",
          "  document.getElementById('f-active').checked = btn.dataset.active === '1';",
          "  document.getElementById('item-form-title').textContent = 'Đang sửa vật phẩm: ' + (btn.dataset.name || btn.dataset.code);",
          "  document.getElementById('item-submit-btn').textContent = 'Cập nhật vật phẩm';",
          "  document.getElementById('item-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function resetItemForm() {",
          "  document.getElementById('item-form').reset();",
          "  document.getElementById('f-orig-code').value = '';",
          "  document.getElementById('f-kg').value = '0';",
          "  document.getElementById('f-active').checked = true;",
          "  document.getElementById('item-form-title').textContent = 'Thêm mới hoặc Cập nhật vật phẩm';",
          "  document.getElementById('item-submit-btn').textContent = 'Lưu vật phẩm';",
          "}",
          "function editRecipe(btn) {",
          "  switchTab('recipes');",
          "  document.getElementById('r-seed').value = btn.dataset.seed || '';",
          "  document.getElementById('r-harvest').value = btn.dataset.harvest || '';",
          "  document.getElementById('r-qty').value = btn.dataset.qty || '1';",
          "  document.getElementById('r-grow').value = btn.dataset.grow || '120';",
          "  document.getElementById('recipe-form-title').textContent = 'Đang sửa công thức: ' + (btn.dataset.seed || '');",
          "  document.getElementById('recipe-submit-btn').textContent = 'Cập nhật công thức';",
          "  document.getElementById('recipe-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function resetRecipeForm() {",
          "  document.getElementById('recipe-form').reset();",
          "  document.getElementById('recipe-form-title').textContent = 'Thêm hoặc Sửa công thức gieo trồng';",
          "  document.getElementById('recipe-submit-btn').textContent = 'Lưu công thức trồng';",
          "}",
          "function autoFillSellPrice() {",
          "  var buyVal = parseInt(document.getElementById('p-buy').value || '0', 10);",
          "  if (!isNaN(buyVal) && buyVal > 0) {",
          "    document.getElementById('p-sell').value = Math.max(1, Math.floor(buyVal * 0.8));",
          "  } else {",
          "    document.getElementById('p-sell').value = 0;",
          "  }",
          "}",
          "function editBasePrice(btn) {",
          "  switchTab('shop');",
          "  document.getElementById('p-code').value = btn.dataset.code || '';",
          "  document.getElementById('p-buy').value = btn.dataset.buy || '0';",
          "  document.getElementById('p-sell').value = btn.dataset.sell || '0';",
          "  document.getElementById('p-buy-on').checked = btn.dataset.buyon === '1';",
          "  document.getElementById('p-sell-on').checked = btn.dataset.sellon === '1';",
          "  document.getElementById('p-rmin').value = btn.dataset.rmin || '3';",
          "  document.getElementById('p-rmax').value = btn.dataset.rmax || '8';",
          "  document.getElementById('p-rmaxbuy').value = btn.dataset.rmaxbuy || '0';",
          "  document.getElementById('p-rweight').value = btn.dataset.rweight || '100';",
          "  document.getElementById('p-ralways').checked = btn.dataset.ralways === '1';",
          "  document.getElementById('price-form-title').textContent = 'Cấu hình Shop cho: ' + (btn.dataset.name || btn.dataset.code);",
          "  document.getElementById('price-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function editGachaPack(btn) {",
          "  switchTab('gacha');",
          "  document.getElementById('pk-code').value = btn.dataset.code || '';",
          "  document.getElementById('pk-name').value = btn.dataset.name || '';",
          "  document.getElementById('pk-rarity').value = btn.dataset.rarity || 'Quý';",
          "  document.getElementById('pk-price').value = btn.dataset.price || '1000';",
          "  document.getElementById('pk-pity').value = btn.dataset.pity || '0';",
          "  document.getElementById('pk-sort').value = btn.dataset.sort || '0';",
          "  document.getElementById('pk-desc').value = btn.dataset.desc || '';",
          "  document.getElementById('pk-shopon').checked = btn.dataset.shopon === '1';",
          "  document.getElementById('pk-enabled').checked = btn.dataset.enabled === '1';",
          "  document.getElementById('pack-form-title').textContent = 'Đang sửa Túi Hạt: ' + (btn.dataset.name || btn.dataset.code);",
          "  document.getElementById('pack-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function resetGachaPackForm() {",
          "  document.getElementById('pack-form').reset();",
          "  document.getElementById('pk-price').value = '1000';",
          "  document.getElementById('pk-pity').value = '0';",
          "  document.getElementById('pk-sort').value = '0';",
          "  document.getElementById('pk-shopon').checked = true;",
          "  document.getElementById('pk-enabled').checked = true;",
          "  document.getElementById('pack-form-title').textContent = 'Tạo mới hoặc Cập nhật Túi Hạt Gacha';",
          "}",
          "function editPackReward(btn) {",
          "  switchTab('gacha');",
          "  document.getElementById('pr-id').value = btn.dataset.id || '';",
          "  document.getElementById('pr-pack').value = btn.dataset.pack || '';",
          "  document.getElementById('pr-reward').value = btn.dataset.reward || '';",
          "  document.getElementById('pr-qty').value = btn.dataset.qty || '1';",
          "  document.getElementById('pr-weight').value = btn.dataset.weight || '10';",
          "  document.getElementById('pr-featured').checked = btn.dataset.featured === '1';",
          "  document.getElementById('pr-active').checked = btn.dataset.active === '1';",
          "  document.getElementById('pack-reward-title').textContent = 'Đang sửa vật phẩm trong túi: ' + (btn.dataset.pack || '');",
          "  document.getElementById('pack-reward-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function resetPackRewardForm() {",
          "  document.getElementById('pack-reward-form').reset();",
          "  document.getElementById('pr-id').value = '';",
          "  document.getElementById('pr-qty').value = '1';",
          "  document.getElementById('pr-weight').value = '10';",
          "  document.getElementById('pr-active').checked = true;",
          "  document.getElementById('pack-reward-title').textContent = 'Thêm hoặc Sửa hạt giống bên trong Túi Hạt';",
          "}",
          "function fillSampleJson() {",
          "  var tpl = document.getElementById('json-sample-tpl').value;",
          "  document.getElementById('json-payload').value = tpl;",
          "}",
          "function formatJsonBox() {",
          "  var box = document.getElementById('json-payload');",
          "  try {",
          "    var obj = JSON.parse(box.value);",
          "    box.value = JSON.stringify(obj, null, 2);",
          "  } catch (e) {",
          "    alert('JSON chưa đúng cú pháp: ' + e.message);",
          "  }",
          "}",
          "</script>",
        ].join("\n");

        const pageHtml = [
          "<!doctype html>",
          '<html lang="vi">',
          "<head>",
          '  <meta charset="utf-8" />',
          '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
          "  <title>Quản Trị — Hoạ Đồ</title>",
          "  <style>",
          "    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 16px; }",
          "    .container { max-width: 980px; margin: 0 auto; }",
          "    .tabs { display: flex; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }",
          "    .tab-btn { flex: 1; min-width: 110px; padding: 11px; border-radius: 10px; border: 1px solid #334155; background: #1e293b; color: #cbd5e1; font-weight: 700; font-size: 14px; cursor: pointer; margin-top: 0; }",
          "    .tab-btn.active { background: #f59e0b; color: #0f172a; border-color: #f59e0b; }",
          "    .tab-panel { display: none; }",
          "    .tab-panel.active { display: block; }",
          "    .card { background: #1e293b; padding: 18px; border-radius: 12px; margin-bottom: 18px; }",
          "    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }",
          "    label { display: block; font-size: 13px; color: #cbd5e1; margin-bottom: 4px; }",
          "    input, select, textarea { width: 100%; padding: 9px 10px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #fff; box-sizing: border-box; font-size: 14px; }",
          "    textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; line-height: 1.45; }",
          "    .btn-submit { background: #f59e0b; color: #0f172a; font-weight: 700; border: none; padding: 11px 18px; border-radius: 8px; cursor: pointer; margin-top: 12px; font-size: 15px; }",
          "    .btn-reset { background: #334155; color: #f8fafc; font-weight: 600; border: none; padding: 11px 14px; border-radius: 8px; cursor: pointer; margin-top: 12px; margin-left: 8px; font-size: 14px; }",
          "    .btn-edit { background: #38bdf8; color: #0f172a; font-weight: 700; border: none; padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 13px; margin-top: 0; }",
          "    table { width: 100%; border-collapse: collapse; font-size: 14px; }",
          "    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #334155; }",
          "    th { color: #94a3b8; font-weight: 600; }",
          "    .notice { background: #065f46; color: #d1fae5; padding: 10px 14px; border-radius: 8px; margin-bottom: 14px; }",
          "    .badge-on { background: #065f46; color: #6ee7b7; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; }",
          "    .badge-off { background: #7f1d1d; color: #fca5a5; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; }",
          "    .acc-item { background: #0f172a; border: 1px solid #334155; border-radius: 10px; margin-bottom: 10px; overflow: hidden; }",
          "    .acc-summary { padding: 12px 14px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; background: #1e293b; list-style: none; }",
          "    .acc-summary:hover { background: #263349; }",
          "    .acc-body { padding: 14px; border-top: 1px solid #334155; }",
          "    .btn-add-row { background: #334155; color: #f8fafc; font-weight: 700; border: 1px dashed #64748b; padding: 9px 14px; border-radius: 8px; cursor: pointer; font-size: 13px; }",
          "    .btn-del-row { background: #ef4444; color: #fff; font-weight: 700; border: none; padding: 6px 10px; border-radius: 6px; cursor: pointer; font-size: 12px; }",
          "  </style>",
          "</head>",
          "<body>",
          '  <div class="container">',
          '    <h2 style="margin:0 0 12px">Hoạ Đồ — Trang Quản Trị</h2>',
          saved ? `    <div class="notice">${noticeText}</div>` : "",
          '    <div class="tabs">',
          `      <button type="button" id="btn-tab-items" class="tab-btn ${activeTab === "items" ? "active" : ""}" onclick="switchTab('items')">1. Vật phẩm (${items.length})</button>`,
          `      <button type="button" id="btn-tab-recipes" class="tab-btn ${activeTab === "recipes" ? "active" : ""}" onclick="switchTab('recipes')">2. Công thức trồng (${recipes.length})</button>`,
          `      <button type="button" id="btn-tab-shop" class="tab-btn ${activeTab === "shop" ? "active" : ""}" onclick="switchTab('shop')">3. Shop &amp; Biến động</button>`,
          `      <button type="button" id="btn-tab-import" class="tab-btn ${activeTab === "import" ? "active" : ""}" onclick="switchTab('import')">4. Nhập JSON</button>`,
          `      <button type="button" id="btn-tab-gacha" class="tab-btn ${activeTab === "gacha" ? "active" : ""}" onclick="switchTab('gacha')">5. Túi Hạt &amp; Mở rộng (${gachaPacks.length})</button>`,
          `      <button type="button" id="btn-tab-weather" class="tab-btn ${activeTab === "weather" ? "active" : ""}" onclick="switchTab('weather')">6. Thời tiết &amp; Đột biến (${weathers.length})</button>`,
      `      <button type="button" id="btn-tab-effects" class="tab-btn ${activeTab === "effects" ? "active" : ""}" onclick="switchTab('effects')">7. Hiệu ứng Hạt (${effectsBySeed.size})</button>`,
      `      <button type="button" id="btn-tab-consumables" class="tab-btn ${activeTab === "consumables" ? "active" : ""}" onclick="switchTab('consumables')">8. Đồ dùng 1 lần (${allConsumables.length})</button>`,
          "    </div>",
          `    <div id="panel-items" class="tab-panel ${activeTab === "items" ? "active" : ""}">`,
          '      <form id="item-form" class="card" method="POST" action="/admin/save">',
          '        <h3 id="item-form-title" style="margin-top:0">Thêm mới hoặc Cập nhật vật phẩm</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <input type="hidden" id="f-orig-code" name="original_code" value="" />',
          '        <div class="grid">',
          '          <div><label>Mã vật phẩm (code)</label><input type="text" id="f-code" name="code" required /></div>',
          '          <div><label>Tên hiển thị</label><input type="text" id="f-name" name="name" required /></div>',
          '          <div><label>Độ hiếm</label><select id="f-rarity" name="rarity"><option value="Thường">Thường (Trắng)</option><option value="Quý">Quý (Xanh lá)</option><option value="Tinh Anh">Tinh Anh (Xanh dương)</option><option value="Sử Thi">Sử Thi (Tím)</option><option value="Huyền Thoại">Huyền Thoại (Vàng)</option><option value="Thần Thoại">Thần Thoại (Đỏ)</option></select></div>',
          '          <div><label>Tỉ lệ rơi (%)</label><input type="number" id="f-pct" name="drop_percent" step="0.01" min="0" max="100" required /></div>',
          '          <div><label>Hệ số kg cơ bản (0 = thường)</label><input type="number" id="f-kg" name="base_kg" step="0.1" min="0" value="0" required /></div>',
          "        </div>",
          '        <div style="margin-top:12px"><label>Mô tả vật phẩm</label><input type="text" id="f-desc" name="description" /></div>',
          '        <div style="margin-top:12px"><label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="f-active" name="is_active" checked style="width:auto" /> Đang kích hoạt (cho phép rơi khi !pray)</label></div>',
          '        <button type="submit" id="item-submit-btn" class="btn-submit">Lưu vật phẩm</button>',
          '        <button type="button" class="btn-reset" onclick="resetItemForm()">Nhập mới</button>',
          "      </form>",
          '      <div class="card">',
          `        <h3 style="margin-top:0">Danh sách vật phẩm (Tổng tỉ lệ rơi: ${totalPctLabel}%)</h3>`,
          '        <div style="overflow-x:auto"><table><thead><tr><th>Mã</th><th>Tên</th><th>Độ hiếm</th><th>Tỉ lệ</th><th>Kg gốc</th><th>Trạng thái</th><th>Mô tả</th><th>Thao tác</th></tr></thead><tbody>',
          rowsHtml || '<tr><td colspan="8" style="color:#94a3b8">Chưa có vật phẩm nào.</td></tr>',
          "        </tbody></table></div></div>",
          "    </div>",
          `    <div id="panel-recipes" class="tab-panel ${activeTab === "recipes" ? "active" : ""}">`,
          '      <form id="recipe-form" class="card" method="POST" action="/admin/save-recipe">',
          '        <h3 id="recipe-form-title" style="margin-top:0">Thêm hoặc Sửa công thức gieo trồng</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          `          <div><label>Hạt giống (Item 1)</label><select id="r-seed" name="seed_item_code" required>${itemOptionsHtml}</select></div>`,
          `          <div><label>Nông sản thu hoạch (Item 2)</label><select id="r-harvest" name="harvest_item_code" required>${itemOptionsHtml}</select></div>`,
          '          <div><label>Số lượng nông sản thu</label><input type="number" id="r-qty" name="harvest_quantity" min="1" value="1" required /></div>',
          '          <div><label>Thời gian lớn (giây)</label><input type="number" id="r-grow" name="grow_seconds" min="5" value="120" required /></div>',
          "        </div>",
          '        <button type="submit" id="recipe-submit-btn" class="btn-submit" style="background:#10b981;color:#fff">Lưu công thức trồng</button>',
          '        <button type="button" class="btn-reset" onclick="resetRecipeForm()">Nhập mới</button>',
          "      </form>",
          '      <div class="card"><h3 style="margin-top:0">Danh sách công thức gieo trồng</h3><div style="overflow-x:auto"><table><thead><tr><th>Hạt giống (Item 1)</th><th>Nông sản (Item 2)</th><th>Sản lượng</th><th>Thời gian lớn</th><th>Thao tác</th></tr></thead><tbody>',
          recipeRowsHtml || '<tr><td colspan="5" style="color:#94a3b8">Chưa có công thức gieo trồng nào.</td></tr>',
          "      </tbody></table></div></div>",
          "    </div>",
          `    <div id="panel-shop" class="tab-panel ${activeTab === "shop" ? "active" : ""}">`,
          '      <form class="card" method="POST" action="/admin/save-shop-config">',
          '        <h3 style="margin-top:0">Cấu hình chu kỳ biến động giá</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          `          <div><label>Chu kỳ đổi giá (giây)</label><input type="number" name="cycle_seconds" min="10" value="${shopSnapshot.config.cycleSeconds}" required /></div>`,
          `          <div><label>Số lượng item ngẫu nhiên biến động</label><input type="number" name="random_item_count" min="0" value="${shopSnapshot.config.randomItemCount}" required /></div>`,
          `          <div><label>Khoảng tăng/giảm lớn nhất (%)</label><input type="number" name="max_change_percent" step="1" min="0" max="95" value="${shopSnapshot.config.maxChangePercent}" required /></div>`,
          "        </div>",
          '        <button type="submit" class="btn-submit" style="background:#10b981;color:#fff">Lưu cấu hình biến động</button>',
          "      </form>",
          '      <form class="card" method="POST" action="/admin/save-restock-config">',
          '        <h3 style="margin-top:0">Cấu hình Restock &amp; Out of Stock (Hạt giống)</h3>',
          `        <p style="margin:0 0 12px;color:#94a3b8;font-size:13px">Trạng thái: <strong>${restockSnapshot.config.restockEnabled ? "Đang bật" : "Đang tắt"}</strong> • Đợt mới sau: <strong>${restockSnapshot.secondsUntilNextRestock}s</strong> (không áp dụng cho Túi Hạt Gacha)</p>`,
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          `          <div><label>Thời gian nhập hàng (giây)</label><input type="number" name="restock_interval_seconds" min="10" value="${restockSnapshot.config.restockIntervalSeconds}" required /></div>`,
          `          <div><label>Số loại hạt random mỗi đợt</label><input type="number" name="restock_seed_count" min="0" value="${restockSnapshot.config.restockSeedCount}" required /></div>`,
          `          <div style="display:flex;align-items:flex-end;padding-bottom:8px"><label class="inline-check" style="margin:0"><input type="checkbox" name="restock_enabled" ${restockSnapshot.config.restockEnabled ? "checked" : ""} /> Bật Out of Stock</label></div>`,
          "        </div>",
          '        <div style="display:flex;gap:10px;flex-wrap:wrap">',
          '          <button type="submit" class="btn-submit">Lưu cấu hình Restock</button>',
          '          <button type="submit" formaction="/admin/force-restock" class="btn-submit" style="background:#0284c7;color:#fff">🔄 Restock ngay</button>',
          "        </div>",
          "      </form>",
          '      <form id="price-form" class="card" method="POST" action="/admin/save-base-price">',
          '        <h3 id="price-form-title" style="margin-top:0">Thiết lập giá gốc Mua/Bán &amp; Restock từng vật phẩm</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          `          <div><label>Chọn vật phẩm</label><select id="p-code" name="item_code" required>${itemOptionsHtml}</select></div>`,
          '          <div><label>Giá gốc Mua (điểm)</label><input type="number" id="p-buy" name="base_buy_price" min="0" value="0" oninput="autoFillSellPrice()" required /></div>',
          '          <div><label>Giá gốc Bán (ứng với mức kg cơ bản)</label><input type="number" id="p-sell" name="base_sell_price" min="0" value="0" required /></div>',
          '          <div><label>SL nhập tối thiểu / đợt</label><input type="number" id="p-rmin" name="restock_min_qty" min="1" value="3" /></div>',
          '          <div><label>SL nhập tối đa / đợt</label><input type="number" id="p-rmax" name="restock_max_qty" min="1" value="8" /></div>',
          '          <div><label>SL tối đa được mua / người (0 = theo SL nhập)</label><input type="number" id="p-rmaxbuy" name="max_buy_per_user" min="0" value="0" /></div>',
          '          <div><label>Trọng số xuất hiện khi random</label><input type="number" id="p-rweight" name="restock_weight" min="0" value="100" /></div>',
          "        </div>",
          '        <div style="margin-top:12px;display:flex;gap:18px;flex-wrap:wrap">',
          '          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="p-buy-on" name="shop_buy_enabled" checked style="width:auto" /> Cho phép Mua trong Shop</label>',
          '          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="p-sell-on" name="shop_sell_enabled" checked style="width:auto" /> Cho phép Bán trong Shop</label>',
          '          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="p-ralways" name="always_in_stock" style="width:auto" /> Luôn có hàng (tắt Out of Stock cho hạt này)</label>',
          "        </div>",
          '        <button type="submit" class="btn-submit">Lưu thiết lập Shop</button>',
          "      </form>",
          '      <div class="card"><h3 style="margin-top:0">Bảng giá gốc &amp; trạng thái Restock</h3><div style="overflow-x:auto"><table><thead><tr><th>Mã</th><th>Tên</th><th>Giá gốc Mua</th><th>Giá gốc Bán</th><th>Trạng thái</th><th>Chu kỳ &amp; Restock hiện tại</th><th>Thao tác</th></tr></thead><tbody>',
          shopPriceRowsHtml || '<tr><td colspan="7" style="color:#94a3b8">Chưa có vật phẩm nào.</td></tr>',
          "      </tbody></table></div></div>",
          "    </div>",
          `    <div id="panel-import" class="tab-panel ${activeTab === "import" ? "active" : ""}">`,
          '      <form class="card" method="POST" action="/admin/import-json">',
          '        <h3 style="margin-top:0">Nhập hàng loạt Vật phẩm, Công thức, Thời tiết &amp; Đột biến (JSON)</h3>',
          '        <p style="margin:0 0 12px;color:#94a3b8;font-size:13px">Hỗ trợ object <code>{ items, recipes, weathers, mutations, weather_mutations }</code> hoặc mảng <code>[...]</code>. Thêm <code>"base_kg": 5</code> cho nông sản cần cân nặng dao động (để <code>0</code> với hạt giống/vật phẩm thường).</p>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <textarea id="json-payload" name="json_payload" rows="18" placeholder="Dán JSON vào đây..." required></textarea>',
          `        <textarea id="json-sample-tpl" style="display:none">${escapeHtml(sampleJson)}</textarea>`,
          "        <div>",
          '          <button type="submit" class="btn-submit" style="background:#10b981;color:#fff">Nhập dữ liệu JSON</button>',
          '          <button type="button" class="btn-reset" onclick="fillSampleJson()">Điền JSON mẫu</button>',
          '          <button type="button" class="btn-reset" onclick="formatJsonBox()">Định dạng đẹp JSON</button>',
          "        </div>",
          "      </form>",
          "    </div>",
          `    <div id="panel-gacha" class="tab-panel ${activeTab === "gacha" ? "active" : ""}">`,
          '      <form id="pack-form" class="card" method="POST" action="/admin/save-gacha-pack">',
          '        <h3 id="pack-form-title" style="margin-top:0">Tạo mới hoặc Cập nhật Túi Hạt Gacha</h3>',
          '        <p style="margin:0 0 12px;color:#94a3b8;font-size:13px">Mỗi Túi Hạt được tạo ra như một vật phẩm thật, tự động bày bán trong <code>!shop tui</code> và mở bằng <code>!open &lt;mã_túi&gt;</code>.</p>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          '          <div><label>Mã Túi Hạt (vd: tui_hat_thuong)</label><input type="text" id="pk-code" name="pack_item_code" required /></div>',
          '          <div><label>Tên hiển thị (vd: Túi Hạt Thường)</label><input type="text" id="pk-name" name="pack_name" required /></div>',
          '          <div><label>Độ hiếm</label><select id="pk-rarity" name="rarity"><option value="Thường">Thường (Trắng)</option><option value="Quý" selected>Quý (Xanh lá)</option><option value="Tinh Anh">Tinh Anh (Xanh dương)</option><option value="Sử Thi">Sử Thi (Tím)</option><option value="Huyền Thoại">Huyền Thoại (Vàng)</option><option value="Thần Thoại">Thần Thoại (Đỏ)</option></select></div>',
          '          <div><label>Giá bán trong !shop tui (điểm)</label><input type="number" id="pk-price" name="buy_price" min="0" value="1000" required /></div>',
          '          <div><label>Mốc bảo hiểm Pity (0 = tắt)</label><input type="number" id="pk-pity" name="pity_threshold" min="0" value="0" required /></div>',
          '          <div><label>Thứ tự hiển thị</label><input type="number" id="pk-sort" name="sort_order" value="0" required /></div>',
          "        </div>",
          '        <div style="margin-top:12px"><label>Mô tả túi hạt</label><input type="text" id="pk-desc" name="description" placeholder="Ví dụ: Chứa hạt giống sơ cấp và trung cấp..." /></div>',
          '        <div style="margin-top:12px;display:flex;gap:18px;flex-wrap:wrap">',
          '          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="pk-shopon" name="shop_buy_enabled" checked style="width:auto" /> Mở bán trong !shop tui</label>',
          '          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="pk-enabled" name="is_enabled" checked style="width:auto" /> Cho phép người chơi !open túi này</label>',
          "        </div>",
          '        <button type="submit" class="btn-submit" style="background:#a855f7;color:#fff">Lưu Túi Hạt</button>',
          '        <button type="button" class="btn-reset" onclick="resetGachaPackForm()">Tạo túi mới</button>',
          "      </form>",
          '      <div class="card"><h3 style="margin-top:0">Danh sách các loại Túi Hạt Gacha</h3><div style="overflow-x:auto"><table><thead><tr><th>Mã túi</th><th>Tên túi</th><th>Độ hiếm</th><th>Giá Shop</th><th>Bảo hiểm Pity</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>',
          packRowsHtml || '<tr><td colspan="7" style="color:#94a3b8">Chưa có Túi Hạt nào. Hãy tạo túi đầu tiên ở form phía trên!</td></tr>',
          "      </tbody></table></div></div>",
          '      <div class="card">',
          '        <h3 style="margin-top:0">Thành phần bên trong từng Túi Hạt (bấm vào túi để mở rộng &amp; chỉnh hàng loạt)</h3>',
          `        <template id="tpl-item-options">${itemOptionsHtml}</template>`,
          packAccordionsHtml || '<p style="color:#94a3b8;margin:0">Chưa có Túi Hạt Gacha nào.</p>',
          "      </div>",
          '      <form class="card" method="POST" action="/admin/save-sink-config">',
          '        <h3 style="margin-top:0">Cấu hình giá mở rộng cấp số nhân (!plant unlock &amp; !showcase expand)</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          `          <div><label>Giá gốc mở ô ruộng đầu (điểm)</label><input type="number" name="plot_base_cost" min="1" value="${sinkCfg.plot_base_cost}" required /></div>`,
          `          <div><label>Hệ số nhân giá ô ruộng</label><input type="number" name="plot_multiplier" step="0.05" min="1" value="${sinkCfg.plot_multiplier}" required /></div>`,
          `          <div><label>Số ô ruộng tối đa</label><input type="number" name="plot_max_slots" min="4" max="50" value="${sinkCfg.plot_max_slots}" required /></div>`,
          `          <div><label>Giá gốc mở ô Tủ Trưng Bày</label><input type="number" name="showcase_base_cost" min="1" value="${sinkCfg.showcase_base_cost}" required /></div>`,
          `          <div><label>Hệ số nhân giá Tủ Trưng Bày</label><input type="number" name="showcase_multiplier" step="0.05" min="1" value="${sinkCfg.showcase_multiplier}" required /></div>`,
          `          <div><label>Số ô Tủ Trưng Bày tối đa</label><input type="number" name="showcase_max_slots" min="10" max="50" value="${sinkCfg.showcase_max_slots}" required /></div>`,
          "        </div>",
          '        <button type="submit" class="btn-submit">Lưu cấu hình mở rộng</button>',
          "      </form>",
          "    </div>",
          `    <div id="panel-weather" class="tab-panel ${activeTab === "weather" ? "active" : ""}">`,
          '      <form class="card" method="POST" action="/admin/force-weather">',
          '        <h3 style="margin-top:0">Thời tiết hiện tại &amp; Ép đổi thời tiết ngay</h3>',
          `        <p style="margin:6px 0 12px;color:#cbd5e1">Đang kích hoạt: <strong>${curWeather ? `${escapeHtml(String(curWeather.icon ?? "🌤️"))} ${escapeHtml(String(curWeather.name))}` : escapeHtml(curWeatherCode || "Chưa có")}</strong> • Hết hạn lúc: <code>${escapeHtml(curEndsAt)}</code></p>`,
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          `          <div><label>Chọn thời tiết muốn ép đổi ngay</label><select name="weather_code" required>${weatherOptionsHtml || '<option value="">Chưa có thời tiết nào</option>'}</select></div>`,
          '          <div style="display:flex;align-items:flex-end"><button type="submit" class="btn-submit" style="background:#0284c7;color:#fff;width:100%">Ép đổi thời tiết ngay</button></div>',
          "        </div>",
          "      </form>",
          '      <div class="card">',
          '        <h3 style="margin-top:0">Cấu hình từng Thời tiết &amp; Đột biến bên trong (bấm vào để mở rộng &amp; chỉnh hàng loạt)</h3>',
          `        <template id="tpl-mut-options">${mutationOptionsHtml}</template>`,
          weatherAccordionsHtml || '<p style="color:#94a3b8;margin:0">Chưa có cấu hình thời tiết nào.</p>',
          "      </div>",
          '      <details class="acc-item" style="margin-bottom:18px">',
          '        <summary class="acc-summary"><span>➕ <strong>Thêm mới Thời tiết</strong></span><span style="color:#94a3b8;font-size:13px">Bấm để mở form tạo thời tiết mới</span></summary>',
          '        <div class="acc-body">',
          '          <form id="weather-form" method="POST" action="/admin/save-weather">',
          `            <input type="hidden" name="password" value="${pwAttr}" />`,
          '            <div class="grid">',
          '              <div><label>Mã thời tiết (code)</label><input id="w-code" name="code" placeholder="vd: mua_linh_lo" required /></div>',
          '              <div><label>Tên hiển thị</label><input id="w-name" name="name" placeholder="vd: Mưa Linh Lộ" required /></div>',
          '              <div><label>Icon (emoji)</label><input id="w-icon" name="icon" value="🌤️" /></div>',
          '              <div><label>Thời lượng (duration_seconds)</label><input id="w-duration" type="number" min="10" name="duration_seconds" value="300" required /></div>',
          '              <div><label>Chu kỳ tick (tick_interval_seconds)</label><input id="w-tick" type="number" min="5" name="tick_interval_seconds" value="30" required /></div>',
          '              <div><label>Tỉ lệ trúng mỗi nhịp (user_trigger_chance, 0..1)</label><input id="w-chance" type="number" step="0.01" min="0" max="1" name="user_trigger_chance" value="0.3" required /></div>',
          '              <div><label>Số ô roll ngẫu nhiên (random_plot_count)</label><input id="w-plots" type="number" min="0" name="random_plot_count" value="1" required /></div>',
          '              <div><label>Trọng số xuất hiện (weight)</label><input id="w-weight" type="number" min="0" name="weight" value="10" required /></div>',
          "            </div>",
          '            <label style="margin-top:10px">Mô tả thời tiết</label><textarea id="w-desc" name="description" rows="2"></textarea>',
          '            <button type="submit" class="btn-submit">Tạo thời tiết mới</button>',
          "          </form>",
          "        </div>",
          "      </details>",
          '      <form id="mutation-form" class="card" method="POST" action="/admin/save-mutation">',
          '        <h3 id="mutation-form-title" style="margin-top:0">Thêm mới hoặc Cập nhật Đột biến (discord_mutations)</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          '          <div><label>Mã đột biến (code)</label><input id="m-code" name="code" placeholder="vd: linh_lo" required /></div>',
          '          <div><label>Tên đột biến</label><input id="m-name" name="name" placeholder="vd: Linh Lộ" required /></div>',
          '          <div><label>Icon (emoji)</label><input id="m-icon" name="icon" value="✨" /></div>',
          '          <div><label>Hệ số cộng giá (price_bonus_mult, vd: 0.5 = +50%)</label><input id="m-mult" type="number" step="0.05" min="0" name="price_bonus_mult" value="0.5" required /></div>',
          '          <div><label>Số lượng tối đa / cây (max_per_crop)</label><input id="m-max" type="number" min="1" name="max_per_crop" value="1" required /></div>',
          "        </div>",
          '        <label>Mô tả đột biến</label><textarea id="m-desc" name="description" rows="2"></textarea>',
          '        <button type="submit" class="btn-submit" style="background:#10b981;color:#fff">Lưu đột biến</button>',
          '        <button type="button" class="btn-reset" onclick="resetMutationForm()">Nhập mới</button>',
          "      </form>",
          '      <div class="card"><h3 style="margin-top:0">Danh sách Đột biến (discord_mutations)</h3><div style="overflow-x:auto"><table><thead><tr><th>Đột biến</th><th>Hệ số cộng giá</th><th>Max/cây</th><th>Mô tả</th><th>Thao tác</th></tr></thead><tbody>',
          mutationRowsHtml || '<tr><td colspan="5" style="color:#94a3b8">Chưa có đột biến nào.</td></tr>',
          "      </tbody></table></div></div>",
          "    </div>",
          `    <div id="panel-effects" class="tab-panel ${activeTab === "effects" ? "active" : ""}">`,
          '      <form class="card" method="POST" action="/admin/add-seed-effect">',
          '        <h3 style="margin-top:0">Thêm Hiệu ứng cho Hạt giống trồng trên ruộng</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          `          <div><label>Chọn hạt giống</label><select name="seed_item_code" required>${seedOptionsHtml || '<option value="">Chưa có công thức hạt giống</option>'}</select></div>`,
          `          <div><label>Loại hiệu ứng</label><select name="effect_type">${buildEffectTypeOptions("sell_bonus_pct")}</select></div>`,
          '          <div><label>Giá trị (%)</label><input type="number" name="effect_value" step="0.1" min="0.1" value="15" required /></div>',
          `          <div><label>Chế độ cộng dồn</label><select name="stack_mode">${buildStackModeOptions("unique")}</select></div>`,
          '          <div><label>Trần tối đa (%, 0 = không giới hạn)</label><input type="number" name="max_total_value" step="0.1" min="0" value="0" /></div>',
          '          <div style="display:flex;flex-direction:column;justify-content:flex-end;gap:6px;padding-bottom:6px"><label class="inline-check" style="margin:0"><input type="checkbox" name="require_mature" value="1" /> Chỉ kích hoạt khi cây đã chín</label><label class="inline-check" style="margin:0"><input type="checkbox" name="is_active" value="1" checked /> Đang bật</label></div>',
          "        </div>",
          '        <div style="margin-top:10px"><label>Mô tả hiệu ứng (tùy chọn)</label><input name="description" placeholder="vd: Tăng giá bán nông sản cho chủ vườn" /></div>',
          '        <button type="submit" class="btn-submit">➕ Thêm hiệu ứng</button>',
          "      </form>",
          '      <div class="card">',
          '        <h3 style="margin-top:0">Danh sách Hạt giống có Hiệu ứng (chỉnh nhiều dòng rồi lưu)</h3>',
          `        <template id="tpl-eff-types">${buildEffectTypeOptions("sell_bonus_pct")}</template>`,
          `        <template id="tpl-eff-modes">${buildStackModeOptions("unique")}</template>`,
          seedEffectAccordionsHtml || '<p style="color:#94a3b8;margin:0">Chưa có hạt giống nào được gắn hiệu ứng. Hãy thêm ở form phía trên!</p>',
          "      </div>",
          "    </div>",
          `    <div id="panel-consumables" class="tab-panel ${activeTab === "consumables" ? "active" : ""}">`,
          '      <form id="cons-form" class="card" method="POST" action="/admin/save-consumable">',
          '        <h3 style="margin-top:0">Thiết lập Vật phẩm dùng 1 lần (!use &lt;tên&gt; &lt;stt_ô&gt;)</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          `          <div><label>Chọn vật phẩm</label><select id="c-code" name="item_code" required>${itemOptionsHtml}</select></div>`,
          `          <div><label>Tác dụng</label><select id="c-type" name="effect_type">${consumableTypeOptionsHtml}</select></div>`,
          '          <div><label>Giá trị (% kg nếu là tăng kg)</label><input type="number" id="c-val" name="effect_value" step="0.1" min="0" value="50" /></div>',
          '          <div><label>Thời gian bảo vệ (giây, 0 = tới khi thu hoạch)</label><input type="number" id="c-dur" name="duration_seconds" min="0" value="0" /></div>',
          "        </div>",
          '        <div style="margin-top:10px"><label>Mô tả tác dụng</label><input id="c-desc" name="description" placeholder="vd: Bảo vệ ô ruộng không bị trộm đến khi thu hoạch" /></div>',
          '        <div style="margin-top:12px"><label class="inline-check"><input type="checkbox" id="c-active" name="is_active" checked /> Đang kích hoạt</label></div>',
          '        <button type="submit" class="btn-submit" style="background:#10b981;color:#fff">Lưu vật phẩm dùng 1 lần</button>',
          "      </form>",
          '      <div class="card"><h3 style="margin-top:0">Danh sách Vật phẩm dùng 1 lần</h3><div style="overflow-x:auto"><table><thead><tr><th>Vật phẩm</th><th>Tác dụng</th><th>Thông số</th><th>Trạng thái</th><th>Mô tả</th><th>Thao tác</th></tr></thead><tbody>',
          consumableRowsHtml || '<tr><td colspan="6" style="color:#94a3b8">Chưa có vật phẩm dùng 1 lần nào.</td></tr>',
          "      </tbody></table></div></div>",
          "    </div>",
          "  </div>",
          clientScript,
          "</body>",
          "</html>",
        ].join("\n");

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(pageHtml);
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    } catch (err) {
      console.error("[HTTP SERVER ERROR]", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      }
      const msg = err instanceof Error ? err.message : String(err);
      res.end(`<h3>Lỗi máy chủ: ${escapeHtml(msg)}</h3>`);
    }
  });

  attachWebAppWebSocket(server);
  server.listen(port, () => {
    console.log(`Server & trang quan tri dang chay tai cong ${port}`);
  });
}
