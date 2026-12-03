import http from "node:http";
import { URLSearchParams } from "node:url";
import { supabase } from "./supabase.js";
import { getActiveItems } from "./items.js";
import { getShopSnapshot } from "./shopPricing.js";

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
  description?: unknown;
  is_active?: unknown;
  buy_price?: unknown;
  base_buy_price?: unknown;
  base_price?: unknown;
  sell_price?: unknown;
  base_sell_price?: unknown;
  can_buy?: unknown;
  shop_buy_enabled?: unknown;
  can_sell?: unknown;
  shop_sell_enabled?: unknown;
  recipe?: JsonRecipeInput | null;
};

export function startAdminAndHealthServer(): void {
  const port = process.env.PORT || 3000;

  http
    .createServer(async (req, res) => {
      const reqUrl = new URL(
        req.url ?? "/",
        `http://${req.headers.host ?? "localhost"}`
      );

      // 1. Giữ cổng healthcheck cho UptimeRobot (GET & HEAD)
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

      // 2. Lưu vật phẩm (Tab 1)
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

          const code = (form.get("code") ?? "").trim().toLowerCase();
          const name = (form.get("name") ?? "")
            .normalize("NFC")
            .trim()
            .replace(/\s+/g, " ");
          const rarity = (form.get("rarity") ?? "Thường").trim();
          const dropPercent = Number(form.get("drop_percent") ?? "0");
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

          const { error } = await supabase.from("discord_items").upsert(
            {
              code,
              name,
              rarity,
              drop_rate: dropPercent / 100,
              description,
              is_active: isActive,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "code" }
          );

          if (error) {
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<h3>Lỗi lưu Supabase: ${escapeHtml(error.message)}</h3>`
            );
            return;
          }

          await getActiveItems(true);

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

      // 3. Lưu công thức trồng trọt (Tab 2)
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

      // 4. Lưu cấu hình biến động Shop (Tab 3)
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

      // 5. Lưu giá gốc mua/bán & công tắc bật/tắt mua/bán riêng biệt (Tab 3)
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

          if (!code) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>Thiếu mã vật phẩm. <a href='javascript:history.back()'>Quay lại</a></h3>"
            );
            return;
          }

          const { error } = await supabase
            .from("discord_items")
            .update({
              base_price: baseBuyPrice,
              base_sell_price: baseSellPrice,
              shop_buy_enabled: shopBuyEnabled,
              shop_sell_enabled: shopSellEnabled,
              shop_enabled: shopBuyEnabled || shopSellEnabled,
              updated_at: new Date().toISOString(),
            })
            .eq("code", code);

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

      // 6. Nhập hàng loạt từ JSON (Tab 4)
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

          if (Array.isArray(parsed)) {
            rawItems = parsed as JsonItemInput[];
          } else if (parsed && typeof parsed === "object") {
            const obj = parsed as {
              items?: unknown;
              recipes?: unknown;
            };
            if (Array.isArray(obj.items)) {
              rawItems = obj.items as JsonItemInput[];
            }
            if (Array.isArray(obj.recipes)) {
              extraRecipes = obj.recipes as JsonRecipeInput[];
            }
          }

          if (rawItems.length === 0 && extraRecipes.length === 0) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              "<h3>JSON phải là mảng vật phẩm [...] hoặc object { items: [...], recipes: [...] }. <a href='javascript:history.back()'>Quay lại</a></h3>"
            );
            return;
          }

          const nowIso = new Date().toISOString();
          const itemsToUpsert: Array<Record<string, unknown>> = [];
          const recipesToUpsert: Array<Record<string, unknown>> = [];

          for (let idx = 0; idx < rawItems.length; idx++) {
            const entry = rawItems[idx];
            if (!entry || typeof entry !== "object") continue;

            const code = String(entry.code ?? "")
              .trim()
              .toLowerCase();
            const name = String(entry.name ?? "")
              .normalize("NFC")
              .trim()
              .replace(/\s+/g, " ");

            if (!code || !name) {
              res.writeHead(400, {
                "Content-Type": "text/html; charset=utf-8",
              });
              res.end(
                `<h3>Phần tử thứ ${idx + 1} thiếu 'code' hoặc 'name'. <a href='javascript:history.back()'>Quay lại</a></h3>`
              );
              return;
            }

            const rarity = String(entry.rarity ?? "Thường").trim() || "Thường";
            const dropPctRaw = Number(entry.drop_percent ?? 0);
            const dropPct = Number.isNaN(dropPctRaw)
              ? 0
              : Math.max(0, Math.min(100, dropPctRaw));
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
              entry.sell_price !== undefined ||
              entry.base_sell_price !== undefined;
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
                  : buyPrice > 0;

            const canSell =
              entry.can_sell !== undefined
                ? Boolean(entry.can_sell)
                : entry.shop_sell_enabled !== undefined
                  ? Boolean(entry.shop_sell_enabled)
                  : sellPrice > 0;

            itemsToUpsert.push({
              code,
              name,
              rarity,
              drop_rate: dropPct / 100,
              description,
              is_active: isActive,
              base_price: buyPrice,
              base_sell_price: sellPrice,
              shop_buy_enabled: canBuy,
              shop_sell_enabled: canSell,
              shop_enabled: canBuy || canSell,
              updated_at: nowIso,
            });

            if (entry.recipe && typeof entry.recipe === "object") {
              const r = entry.recipe;
              const harvestCode = String(
                r.harvest_code ?? r.harvest_item_code ?? ""
              )
                .trim()
                .toLowerCase();
              if (harvestCode) {
                const qtyRaw = Number(r.quantity ?? r.harvest_quantity ?? 1);
                const growRaw = Number(r.grow_seconds ?? 120);
                recipesToUpsert.push({
                  seed_item_code: code,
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

          if (itemsToUpsert.length > 0) {
            const { error: itemErr } = await supabase
              .from("discord_items")
              .upsert(itemsToUpsert, { onConflict: "code" });

            if (itemErr) {
              res.writeHead(500, {
                "Content-Type": "text/html; charset=utf-8",
              });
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
              res.writeHead(500, {
                "Content-Type": "text/html; charset=utf-8",
              });
              res.end(
                `<h3>Lỗi lưu công thức trồng: ${escapeHtml(recErr.message)}</h3>`
              );
              return;
            }
          }

          await getActiveItems(true);

          const summary = `Đã nhập ${itemsToUpsert.length} vật phẩm và ${recipesToUpsert.length} công thức trồng!`;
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

      // 7. Giao diện trang quản trị /admin (4 Tab)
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
                : "items";

        if (!checkPassword(pw)) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderLoginPage());
          return;
        }

        const [{ data: itemsData }, { data: recipesData }, shopSnapshot] =
          await Promise.all([
            supabase
              .from("discord_items")
              .select(
                "code, name, rarity, drop_rate, description, is_active, base_price, base_sell_price, shop_buy_enabled, shop_sell_enabled"
              )
              .order("drop_rate", { ascending: false }),
            supabase
              .from("discord_crop_recipes")
              .select(
                "seed_item_code, harvest_item_code, harvest_quantity, grow_seconds"
              )
              .order("grow_seconds", { ascending: true }),
            getShopSnapshot(),
          ]);

        const items = itemsData ?? [];
        const recipes = recipesData ?? [];
        const itemNameMap = new Map(items.map((i) => [i.code, i.name]));
        const shopPricingMap = new Map(
          shopSnapshot.items.map((s) => [s.code, s])
        );

        const totalPercent = items
          .filter((i) => i.is_active)
          .reduce((sum, i) => sum + Number(i.drop_rate ?? 0) * 100, 0);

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
            return [
              "<tr>",
              `  <td><code>${escapeHtml(item.code)}</code></td>`,
              `  <td><strong>${escapeHtml(item.name)}</strong></td>`,
              `  <td>${escapeHtml(item.rarity)}</td>`,
              `  <td>${pct}%</td>`,
              `  <td>${item.is_active ? "Đang bật" : "Đã ẩn"}</td>`,
              `  <td style="color:#94a3b8;font-size:13px">${escapeHtml(item.description ?? "")}</td>`,
              "  <td>",
              '    <button type="button" class="btn-edit"',
              `      data-code="${escapeHtml(item.code)}"`,
              `      data-name="${escapeHtml(item.name)}"`,
              `      data-rarity="${escapeHtml(item.rarity)}"`,
              `      data-pct="${pct}"`,
              `      data-desc="${escapeHtml(item.description ?? "")}"`,
              `      data-active="${item.is_active ? "1" : "0"}"`,
              '      onclick="editItem(this)">Sửa</button>',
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
            const liveText = live
              ? `${live.canBuy ? "Mua " + live.buyPrice : "Tắt mua"} / ${live.canSell ? "Bán " + live.sellPrice : "Tắt bán"}${deltaText}`
              : "Chưa mở giao dịch";

            return [
              "<tr>",
              `  <td><strong>${escapeHtml(item.name)}</strong> <code>${escapeHtml(item.code)}</code></td>`,
              `  <td><strong>${baseBuy}</strong></td>`,
              `  <td><strong>${baseSell}</strong></td>`,
              `  <td>${escapeHtml(statusText)}</td>`,
              `  <td style="color:#94a3b8;font-size:13px">${escapeHtml(liveText)}</td>`,
              "  <td>",
              '    <button type="button" class="btn-edit"',
              `      data-code="${escapeHtml(item.code)}"`,
              `      data-name="${escapeHtml(item.name)}"`,
              `      data-buy="${baseBuy}"`,
              `      data-sell="${baseSell}"`,
              `      data-buyon="${buyOn ? "1" : "0"}"`,
              `      data-sellon="${sellOn ? "1" : "0"}"`,
              '      onclick="editBasePrice(this)">Sửa giá</button>',
              "  </td>",
              "</tr>",
            ].join("\n");
          })
          .join("\n");

        const totalPctLabel = totalPercent.toFixed(2).replace(/\.00$/, "");
        const pwAttr = escapeHtml(pw);
        const noticeText = customMsg
          ? escapeHtml(customMsg)
          : "Đã lưu dữ liệu và cập nhật hệ thống thành công!";

        const sampleJson = JSON.stringify(
          [
            {
              code: "linh_thao_hat",
              name: "Linh Thảo Hạt",
              rarity: "Thường",
              drop_percent: 25,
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
              description: "Nông sản thu hoạch từ Linh Thảo Hạt",
              is_active: true,
              buy_price: 0,
              sell_price: 45,
              can_buy: false,
              can_sell: true,
            },
          ],
          null,
          2
        );

        const clientScript = [
          "<script>",
          "function switchTab(tab) {",
          "  ['items', 'recipes', 'shop', 'import'].forEach(function(t) {",
          "    document.getElementById('panel-' + t).classList.toggle('active', t === tab);",
          "    document.getElementById('btn-tab-' + t).classList.toggle('active', t === tab);",
          "  });",
          "}",
          "function editItem(btn) {",
          "  switchTab('items');",
          "  document.getElementById('f-code').value = btn.dataset.code || '';",
          "  document.getElementById('f-name').value = btn.dataset.name || '';",
          "  document.getElementById('f-rarity').value = btn.dataset.rarity || 'Thường';",
          "  document.getElementById('f-pct').value = btn.dataset.pct || '0';",
          "  document.getElementById('f-desc').value = btn.dataset.desc || '';",
          "  document.getElementById('f-active').checked = btn.dataset.active === '1';",
          "  document.getElementById('item-form-title').textContent = 'Đang sửa vật phẩm: ' + (btn.dataset.name || btn.dataset.code);",
          "  document.getElementById('item-submit-btn').textContent = 'Cập nhật vật phẩm';",
          "  document.getElementById('item-form').scrollIntoView({ behavior: 'smooth' });",
          "}",
          "function resetItemForm() {",
          "  document.getElementById('item-form').reset();",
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
          "  document.getElementById('price-form-title').textContent = 'Cấu hình Shop cho: ' + (btn.dataset.name || btn.dataset.code);",
          "  document.getElementById('price-form').scrollIntoView({ behavior: 'smooth' });",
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
          "    .container { max-width: 960px; margin: 0 auto; }",
          "    .tabs { display: flex; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }",
          "    .tab-btn { flex: 1; min-width: 110px; padding: 11px; border-radius: 10px; border: 1px solid #334155; background: #1e293b; color: #cbd5e1; font-weight: 700; font-size: 14px; cursor: pointer; margin-top: 0; }",
          "    .tab-btn.active { background: #f59e0b; color: #0f172a; border-color: #f59e0b; }",
          "    .tab-panel { display: none; }",
          "    .tab-panel.active { display: block; }",
          "    .card { background: #1e293b; padding: 18px; border-radius: 12px; margin-bottom: 18px; }",
          "    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }",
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
          "    </div>",
          `    <div id="panel-items" class="tab-panel ${activeTab === "items" ? "active" : ""}">`,
          '      <form id="item-form" class="card" method="POST" action="/admin/save">',
          '        <h3 id="item-form-title" style="margin-top:0">Thêm mới hoặc Cập nhật vật phẩm</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          "          <div>",
          "            <label>Mã vật phẩm (code)</label>",
          '            <input type="text" id="f-code" name="code" required />',
          "          </div>",
          "          <div>",
          "            <label>Tên hiển thị</label>",
          '            <input type="text" id="f-name" name="name" required />',
          "          </div>",
          "          <div>",
          "            <label>Độ hiếm</label>",
          '            <select id="f-rarity" name="rarity">',
          '              <option value="Thường">Thường</option>',
          '              <option value="Hiếm">Hiếm</option>',
          '              <option value="Sử Thi">Sử Thi</option>',
          '              <option value="Truyền Thuyết">Truyền Thuyết</option>',
          "            </select>",
          "          </div>",
          "          <div>",
          "            <label>Tỉ lệ rơi (%)</label>",
          '            <input type="number" id="f-pct" name="drop_percent" step="0.01" min="0" max="100" required />',
          "          </div>",
          "        </div>",
          '        <div style="margin-top:12px">',
          "          <label>Mô tả vật phẩm</label>",
          '          <input type="text" id="f-desc" name="description" />',
          "        </div>",
          '        <div style="margin-top:12px">',
          '          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer">',
          '            <input type="checkbox" id="f-active" name="is_active" checked style="width:auto" />',
          "            Đang kích hoạt (cho phép rơi khi !pray)",
          "          </label>",
          "        </div>",
          '        <button type="submit" id="item-submit-btn" class="btn-submit">Lưu vật phẩm</button>',
          '        <button type="button" class="btn-reset" onclick="resetItemForm()">Nhập mới</button>',
          "      </form>",
          '      <div class="card">',
          `        <h3 style="margin-top:0">Danh sách vật phẩm (Tổng tỉ lệ rơi: ${totalPctLabel}%)</h3>`,
          '        <div style="overflow-x:auto"><table><thead><tr><th>Mã</th><th>Tên</th><th>Độ hiếm</th><th>Tỉ lệ</th><th>Trạng thái</th><th>Mô tả</th><th>Thao tác</th></tr></thead><tbody>',
          rowsHtml ||
            '<tr><td colspan="7" style="color:#94a3b8">Chưa có vật phẩm nào.</td></tr>',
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
          recipeRowsHtml ||
            '<tr><td colspan="5" style="color:#94a3b8">Chưa có công thức gieo trồng nào.</td></tr>',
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
          '      <form id="price-form" class="card" method="POST" action="/admin/save-base-price">',
          '        <h3 id="price-form-title" style="margin-top:0">Thiết lập giá gốc Mua/Bán &amp; Bật/Tắt riêng</h3>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <div class="grid">',
          `          <div><label>Chọn vật phẩm</label><select id="p-code" name="item_code" required>${itemOptionsHtml}</select></div>`,
          '          <div><label>Giá gốc Mua (điểm)</label><input type="number" id="p-buy" name="base_buy_price" min="0" value="0" oninput="autoFillSellPrice()" required /></div>',
          '          <div><label>Giá gốc Bán (mặc định 80%, tự chỉnh được)</label><input type="number" id="p-sell" name="base_sell_price" min="0" value="0" required /></div>',
          "        </div>",
          '        <div style="margin-top:12px;display:flex;gap:18px;flex-wrap:wrap">',
          '          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="p-buy-on" name="shop_buy_enabled" checked style="width:auto" /> Cho phép Mua trong Shop</label>',
          '          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="p-sell-on" name="shop_sell_enabled" checked style="width:auto" /> Cho phép Bán trong Shop</label>',
          "        </div>",
          '        <button type="submit" class="btn-submit">Lưu thiết lập Shop</button>',
          "      </form>",
          '      <div class="card"><h3 style="margin-top:0">Bảng giá gốc &amp; trạng thái Mua/Bán</h3><div style="overflow-x:auto"><table><thead><tr><th>Vật phẩm</th><th>Giá gốc Mua</th><th>Giá gốc Bán</th><th>Trạng thái</th><th>Giá chu kỳ hiện tại</th><th>Thao tác</th></tr></thead><tbody>',
          shopPriceRowsHtml ||
            '<tr><td colspan="6" style="color:#94a3b8">Chưa có vật phẩm nào.</td></tr>',
          "      </tbody></table></div></div>",
          "    </div>",
          `    <div id="panel-import" class="tab-panel ${activeTab === "import" ? "active" : ""}">`,
          '      <form class="card" method="POST" action="/admin/import-json">',
          '        <h3 style="margin-top:0">Nhập hàng loạt Vật phẩm, Giá Shop &amp; Công thức trồng (JSON)</h3>',
          '        <p style="margin:0 0 12px;color:#94a3b8;font-size:13px">Dán mảng JSON các vật phẩm (tự động cập nhật nếu trùng <code>code</code>). Có thể gắn trực tiếp <code>recipe</code> vào từng hạt giống để chỉ định hạt nào ra cây nào, sản lượng và thời gian lớn.</p>',
          `        <input type="hidden" name="password" value="${pwAttr}" />`,
          '        <textarea id="json-payload" name="json_payload" rows="16" placeholder="Dán mảng JSON [...] vào đây..." required></textarea>',
          `        <textarea id="json-sample-tpl" style="display:none">${escapeHtml(sampleJson)}</textarea>`,
          '        <div>',
          '          <button type="submit" class="btn-submit" style="background:#10b981;color:#fff">Nhập dữ liệu JSON</button>',
          '          <button type="button" class="btn-reset" onclick="fillSampleJson()">Điền JSON mẫu</button>',
          '          <button type="button" class="btn-reset" onclick="formatJsonBox()">Định dạng đẹp JSON</button>',
          "        </div>",
          "      </form>",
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
    })
    .listen(port, () => {
      console.log(`Server & trang quan tri dang chay tai cong ${port}`);
    });
}
