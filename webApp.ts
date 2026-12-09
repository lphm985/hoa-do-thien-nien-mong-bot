import crypto from "node:crypto";
import type http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { consumeDiscordLinkCode } from "./commands/linkweb.js";
import {
  getItemByCode,
  getRarityDot,
  getRarityEmbedColor,
  normalizeRarity,
} from "./items.js";
import {
  extractMutationCodes,
  formatMutationBadges,
  getMutationMap,
} from "./mutations.js";
import { supabase } from "./supabase.js";
import {
  handleWebInteraction,
  runWebCommand,
  type ChatEmbed,
  type WebComponentRow,
} from "./webCommandRunner.js";

export type WebUser = {
  id: string;
  username: string;
  display_name: string;
  player_id: string;
};

type WebMessageRow = {
  id: string;
  channel_type: "public" | "private_cmd" | "dm";
  sender_id: string;
  recipient_id: string | null;
  content: string;
  embeds_json: ChatEmbed[] | null;
  components_json?: WebComponentRow[] | null;
  is_bot?: boolean;
  created_at: string;
  sender_name?: string;
  sender_username?: string;
};

const COOKIE_NAME = "hoaphu_session";
const MAX_BODY_BYTES = 256 * 1024;
const onlineSockets = new Map<string, Set<WebSocket>>();

function getSessionSecret(): string {
  return (
    process.env.WEB_SESSION_SECRET ||
    process.env.ADMIN_PASSWORD ||
    "hoaphu-web-default-secret"
  );
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(":");
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function signSessionToken(userId: string): string {
  const exp = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({ uid: userId, exp })).toString(
    "base64url"
  );
  const sig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifySessionToken(token: string): string | null {
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = crypto
    .createHmac("sha256", getSessionSecret())
    .update(payload)
    .digest("base64url");
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    ) as { uid?: string; exp?: number };
    if (!parsed.uid || !parsed.exp || parsed.exp < Date.now()) return null;
    return parsed.uid;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

async function getSessionUser(
  req: http.IncomingMessage
): Promise<WebUser | null> {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const uid = verifySessionToken(token);
  if (!uid) return null;

  const { data } = await supabase
    .from("web_users")
    .select("id, username, display_name, player_id")
    .eq("id", uid)
    .maybeSingle();

  return (data as WebUser | null) ?? null;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    let size = 0;
    req.on("data", (chunk: Buffer | string) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      raw += chunk.toString();
    });
    req.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function broadcastAll(event: unknown): void {
  const text = JSON.stringify(event);
  for (const sockets of onlineSockets.values()) {
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(text);
      }
    }
  }
}

function sendToUser(userId: string, event: unknown): void {
  const sockets = onlineSockets.get(userId);
  if (!sockets) return;
  const text = JSON.stringify(event);
  for (const ws of sockets) {
    if (ws.readyState === ws.OPEN) {
      ws.send(text);
    }
  }
}

async function getCurrentWeatherSummary() {
  const { data: state } = await supabase
    .from("discord_weather_state")
    .select("current_weather_code, ends_at")
    .eq("id", 1)
    .maybeSingle();

  if (!state?.current_weather_code) return null;
  const { data: weather } = await supabase
    .from("discord_weathers")
    .select("code, name, icon, description, tick_interval_seconds, user_trigger_chance")
    .eq("code", state.current_weather_code)
    .maybeSingle();

  if (!weather) return null;
  return {
    ...weather,
    ends_at: state.ends_at,
  };
}

async function enrichMessages(rows: WebMessageRow[]): Promise<WebMessageRow[]> {
  const senderIds = Array.from(new Set(rows.map((r) => r.sender_id).filter(Boolean)));
  const userMap = new Map<string, { display_name: string; username: string }>();
  if (senderIds.length > 0) {
    const { data: users } = await supabase
      .from("web_users")
      .select("id, display_name, username")
      .in("id", senderIds);
    for (const u of users ?? []) {
      userMap.set(String(u.id), {
        display_name: String(u.display_name),
        username: String(u.username),
      });
    }
  }
  return rows.map((r) => {
    const u = userMap.get(r.sender_id);
    return {
      ...r,
      sender_name: r.is_bot ? "Hoạ Đồ Bot" : (u?.display_name ?? "Người chơi"),
      sender_username: r.is_bot ? "bot" : (u?.username ?? ""),
    };
  });
}

export function attachWebAppWebSocket(server: http.Server): void {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", async (req, socket, head) => {
    const reqUrl = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`
    );
    if (reqUrl.pathname !== "/ws/play") {
      socket.destroy();
      return;
    }

    const user = await getSessionUser(req);
    if (!user) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, user);
    });
  });

  wss.on("connection", (ws: WebSocket, user: WebUser) => {
    let set = onlineSockets.get(user.id);
    const wasOffline = !set || set.size === 0;
    if (!set) {
      set = new Set();
      onlineSockets.set(user.id, set);
    }
    set.add(ws);

    if (wasOffline) {
      broadcastAll({ type: "presence", user_id: user.id, online: true });
    }

    ws.on("close", () => {
      const cur = onlineSockets.get(user.id);
      if (cur) {
        cur.delete(ws);
        if (cur.size === 0) {
          onlineSockets.delete(user.id);
          broadcastAll({ type: "presence", user_id: user.id, online: false });
        }
      }
    });
  });
}

export async function handleWebAppRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  const reqUrl = new URL(
    req.url ?? "/",
    `http://${req.headers.host ?? "localhost"}`
  );
  const path = reqUrl.pathname;

  if (
    path !== "/play" &&
    !path.startsWith("/play/") &&
    !path.startsWith("/api/play")
  ) {
    return false;
  }

  // 1. Trang HTML chính /play
  if (req.method === "GET" && (path === "/play" || path === "/play/")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderPlayPage());
    return true;
  }

  // 2. Đăng ký tài khoản web
  if (req.method === "POST" && path === "/api/play/register") {
    try {
      const body = await readJsonBody(req);
      const username = String(body.username ?? "").trim().toLowerCase();
      const password = String(body.password ?? "");
      const displayName = String(body.display_name ?? "").trim() || username;
      const discordId = String(body.discord_id ?? "").trim();

      if (!/^[a-z0-9_]{3,24}$/.test(username)) {
        sendJson(res, 400, {
          ok: false,
          error: "Tên đăng nhập phải từ 3–24 ký tự (a-z, 0-9, _).",
        });
        return true;
      }
      if (password.length < 4) {
        sendJson(res, 400, {
          ok: false,
          error: "Mật khẩu phải có ít nhất 4 ký tự.",
        });
        return true;
      }

      const { data: existing } = await supabase
        .from("web_users")
        .select("id")
        .eq("username", username)
        .maybeSingle();

      if (existing) {
        sendJson(res, 409, {
          ok: false,
          error: "Tên đăng nhập đã tồn tại.",
        });
        return true;
      }

      let resolvedDiscordId = "";
      if (discordId) {
        const fromCode = await consumeDiscordLinkCode(discordId);
        if (fromCode) {
          resolvedDiscordId = fromCode;
        } else if (/^\d{15,22}$/.test(discordId)) {
          resolvedDiscordId = discordId;
        } else {
          sendJson(res, 400, {
            ok: false,
            error: "Mã !linkweb không hợp lệ hoặc đã hết hạn (hoặc nhập Discord ID dạng số).",
          });
          return true;
        }
      }

      const playerId = resolvedDiscordId
        ? resolvedDiscordId
        : `web_${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`;

      if (resolvedDiscordId) {
        const { data: alreadyLinked } = await supabase
          .from("web_users")
          .select("id")
          .eq("player_id", resolvedDiscordId)
          .maybeSingle();

        if (alreadyLinked) {
          sendJson(res, 409, {
            ok: false,
            error: "Tài khoản Discord này đã được liên kết với một tài khoản Web khác rồi.",
          });
          return true;
        }
      }

      const { data: created, error } = await supabase
        .from("web_users")
        .insert({
          username,
          password_hash: hashPassword(password),
          display_name: displayName.slice(0, 32),
          player_id: playerId,
        })
        .select("id, username, display_name, player_id")
        .single();

      if (error || !created) {
        sendJson(res, 500, {
          ok: false,
          error: error?.message ?? "Không thể tạo tài khoản.",
        });
        return true;
      }

      const token = signSessionToken(String(created.id));
      sendJson(
        res,
        200,
        { ok: true, user: created },
        {
          "Set-Cookie": `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`,
        }
      );
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : "Lỗi đăng ký.",
      });
    }
    return true;
  }

  // 3. Đăng nhập
  if (req.method === "POST" && path === "/api/play/login") {
    try {
      const body = await readJsonBody(req);
      const username = String(body.username ?? "").trim().toLowerCase();
      const password = String(body.password ?? "");

      const { data: userRow } = await supabase
        .from("web_users")
        .select("id, username, display_name, player_id, password_hash")
        .eq("username", username)
        .maybeSingle();

      if (
        !userRow ||
        !verifyPassword(password, String(userRow.password_hash ?? ""))
      ) {
        sendJson(res, 401, {
          ok: false,
          error: "Sai tên đăng nhập hoặc mật khẩu.",
        });
        return true;
      }

      const user: WebUser = {
        id: String(userRow.id),
        username: String(userRow.username),
        display_name: String(userRow.display_name),
        player_id: String(userRow.player_id),
      };
      const token = signSessionToken(user.id);
      sendJson(
        res,
        200,
        { ok: true, user },
        {
          "Set-Cookie": `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`,
        }
      );
    } catch {
      sendJson(res, 400, { ok: false, error: "Dữ liệu đăng nhập không hợp lệ." });
    }
    return true;
  }

  // 4. Đăng xuất
  if (req.method === "POST" && path === "/api/play/logout") {
    sendJson(
      res,
      200,
      { ok: true },
      {
        "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`,
      }
    );
    return true;
  }

  // Các API bên dưới yêu cầu đăng nhập
  const user = await getSessionUser(req);
  if (!user) {
    sendJson(res, 401, { ok: false, error: "Chưa đăng nhập." });
    return true;
  }

  // 5. Lấy thông tin người dùng hiện tại + thời tiết
  if (req.method === "GET" && path === "/api/play/me") {
    const weather = await getCurrentWeatherSummary();
    sendJson(res, 200, { ok: true, user, weather });
    return true;
  }

  // 5B. Khóa liên kết Discord sau khi tài khoản đã tạo
  if (req.method === "POST" && path === "/api/play/link-discord") {
    sendJson(res, 403, {
      ok: false,
      error: "Tài khoản đã tạo không thể liên kết hoặc đổi liên kết Discord mới.",
    });
    return true;
  }

  // 6. Lấy danh sách vật phẩm trong túi để khoe
  if (req.method === "GET" && path === "/api/play/bag-items") {
    const [{ data: itemsData }, { data: cropsData }, mutMap] =
      await Promise.all([
        supabase
          .from("discord_user_items")
          .select("item_code, quantity, display_id")
          .eq("discord_id", user.player_id)
          .gt("quantity", 0),
        supabase
          .from("discord_user_crops")
          .select("item_code, weight_kg, mutation, mutations, quantity, display_id")
          .eq("discord_id", user.player_id)
          .gt("quantity", 0)
          .order("weight_kg", { ascending: false }),
        getMutationMap(),
      ]);

    const showcaseList: Array<{
      kind: "item" | "crop";
      item_code: string;
      name: string;
      rarity: string;
      dot: string;
      color: number;
      quantity: number;
      weight_kg?: number;
      display_id?: string | null;
      mutations?: string[];
      mutation_badges?: string;
    }> = [];

    for (const r of cropsData ?? []) {
      const def = await getItemByCode(String(r.item_code));
      const rarity = normalizeRarity(def?.rarity);
      const mutCodes = extractMutationCodes({
        mutations: r.mutations as string[] | null,
        mutation: r.mutation as string | null,
      });
      showcaseList.push({
        kind: "crop",
        item_code: String(r.item_code),
        name: def?.name ?? String(r.item_code),
        rarity,
        dot: getRarityDot(rarity),
        color: getRarityEmbedColor(rarity),
        quantity: Number(r.quantity ?? 1),
        weight_kg: Number(r.weight_kg ?? 0),
        display_id: r.display_id ? String(r.display_id) : null,
        mutations: mutCodes,
        mutation_badges: formatMutationBadges(mutCodes, mutMap),
      });
    }

    for (const r of itemsData ?? []) {
      const def = await getItemByCode(String(r.item_code));
      const rarity = normalizeRarity(def?.rarity);
      showcaseList.push({
        kind: "item",
        item_code: String(r.item_code),
        name: def?.name ?? String(r.item_code),
        rarity,
        dot: getRarityDot(rarity),
        color: getRarityEmbedColor(rarity),
        quantity: Number(r.quantity ?? 1),
        display_id: r.display_id ? String(r.display_id) : null,
      });
    }

    sendJson(res, 200, { ok: true, items: showcaseList });
    return true;
  }

  // 7. Lấy lịch sử tin nhắn theo kênh (public / private_cmd / dm)
  if (req.method === "GET" && path === "/api/play/messages") {
    const channel = reqUrl.searchParams.get("channel") ?? "private_cmd";
    const peerId = reqUrl.searchParams.get("peer_id") ?? "";

    let rows: WebMessageRow[] = [];
    if (channel === "public") {
      const { data } = await supabase
        .from("web_messages")
        .select("*")
        .eq("channel_type", "public")
        .order("created_at", { ascending: false })
        .limit(60);
      rows = ((data ?? []) as WebMessageRow[]).reverse();
    } else if (channel === "private_cmd") {
      const { data } = await supabase
        .from("web_messages")
        .select("*")
        .eq("channel_type", "private_cmd")
        .or(`sender_id.eq.${user.id},recipient_id.eq.${user.id}`)
        .order("created_at", { ascending: false })
        .limit(60);
      rows = ((data ?? []) as WebMessageRow[]).reverse();
    } else if (channel === "dm" && peerId) {
      const { data: friendship } = await supabase
        .from("web_friendships")
        .select("id")
        .eq("status", "accepted")
        .or(
          `and(requester_id.eq.${user.id},addressee_id.eq.${peerId}),and(requester_id.eq.${peerId},addressee_id.eq.${user.id})`
        )
        .maybeSingle();

      if (!friendship) {
        sendJson(res, 403, {
          ok: false,
          error: "Chỉ có thể nhắn tin riêng với bạn bè đã kết bạn.",
        });
        return true;
      }

      const { data } = await supabase
        .from("web_messages")
        .select("*")
        .eq("channel_type", "dm")
        .or(
          `and(sender_id.eq.${user.id},recipient_id.eq.${peerId}),and(sender_id.eq.${peerId},recipient_id.eq.${user.id})`
        )
        .order("created_at", { ascending: false })
        .limit(60);
      rows = ((data ?? []) as WebMessageRow[]).reverse();
    }

    const enriched = await enrichMessages(rows);
    sendJson(res, 200, { ok: true, messages: enriched });
    return true;
  }

  // 8. Gửi tin nhắn / lệnh / khoe vật phẩm
  if (req.method === "POST" && path === "/api/play/send") {
    try {
      const body = await readJsonBody(req);
      const channelType = String(body.channel_type ?? "public") as
        | "public"
        | "private_cmd"
        | "dm";
      const recipientId = body.recipient_id ? String(body.recipient_id) : null;
      const content = String(body.content ?? "").trim().slice(0, 1500);
      const showcase = body.showcase as
        | {
            kind?: "item" | "crop";
            item_code?: string;
            display_id?: string | null;
            weight_kg?: number;
          }
        | undefined;

      let embeds: ChatEmbed[] = [];
      let finalContent = content;

      if (showcase && showcase.item_code) {
        const def = await getItemByCode(String(showcase.item_code));
        const rarity = normalizeRarity(def?.rarity);
        const dot = getRarityDot(rarity);
        const color = getRarityEmbedColor(rarity);
        const itemName = def?.name ?? String(showcase.item_code);
        const fields: Array<{ name: string; value: string; inline?: boolean }> = [
          { name: "Cấp bậc", value: `${dot} ${rarity}`, inline: true },
        ];

        if (showcase.kind === "crop") {
          const mutMap = await getMutationMap();
          let q = supabase
            .from("discord_user_crops")
            .select("weight_kg, mutation, mutations, display_id")
            .eq("discord_id", user.player_id)
            .eq("item_code", String(showcase.item_code))
            .gt("quantity", 0);
          if (showcase.display_id) {
            q = q.eq("display_id", String(showcase.display_id));
          } else if (showcase.weight_kg) {
            q = q.eq("weight_kg", Number(showcase.weight_kg));
          }
          const { data: cropRow } = await q.limit(1).maybeSingle();
          if (cropRow) {
            fields.push({
              name: "Cân nặng",
              value: `${Number(cropRow.weight_kg ?? 0)}kg`,
              inline: true,
            });
            if (cropRow.display_id) {
              fields.push({
                name: "Mã ID",
                value: `#${cropRow.display_id}`,
                inline: true,
              });
            }
            const muts = extractMutationCodes({
              mutations: cropRow.mutations as string[] | null,
              mutation: cropRow.mutation as string | null,
            });
            if (muts.length > 0) {
              fields.push({
                name: "Đột biến",
                value: formatMutationBadges(muts, mutMap),
                inline: false,
              });
            }
          }
        } else if (showcase.display_id) {
          fields.push({
            name: "Mã ID",
            value: `#${showcase.display_id}`,
            inline: true,
          });
        }

        embeds = [
          {
            title: `🎒 ${user.display_name} khoe: ${dot} ${itemName}`,
            description: def?.description || undefined,
            color,
            fields,
          },
        ];
        if (!finalContent) finalContent = "";
      }

      if (!finalContent && embeds.length === 0) {
        sendJson(res, 400, { ok: false, error: "Tin nhắn không được trống." });
        return true;
      }

      if (channelType === "public") {
        const { data: inserted, error } = await supabase
          .from("web_messages")
          .insert({
            channel_type: "public",
            sender_id: user.id,
            content: finalContent,
            embeds_json: embeds.length > 0 ? embeds : null,
          })
          .select("*")
          .single();

        if (error || !inserted) {
          sendJson(res, 500, {
            ok: false,
            error: error?.message ?? "Không thể gửi tin nhắn.",
          });
          return true;
        }

        const enrichedUser: WebMessageRow = {
          ...(inserted as WebMessageRow),
          sender_name: user.display_name,
          sender_username: user.username,
        };
        const createdMessages: WebMessageRow[] = [enrichedUser];
        broadcastAll({ type: "message", message: enrichedUser });

        if (finalContent.startsWith("!")) {
          const botReplies = await runWebCommand(user, finalContent);
          for (const botRes of botReplies) {
            const basePayload: Record<string, unknown> = {
              channel_type: "public",
              sender_id: user.id,
              recipient_id: null,
              content: botRes.content,
              embeds_json: botRes.embeds.length > 0 ? botRes.embeds : null,
              is_bot: true,
            };

            let { data: botMsg, error: botErr } = await supabase
              .from("web_messages")
              .insert(
                botRes.components.length > 0
                  ? { ...basePayload, components_json: botRes.components }
                  : basePayload
              )
              .select("*")
              .single();

            if (botErr && botRes.components.length > 0) {
              const retry = await supabase
                .from("web_messages")
                .insert(basePayload)
                .select("*")
                .single();
              botMsg = retry.data;
            }

            const enrichedBot: WebMessageRow = {
              id: botMsg
                ? String(botMsg.id)
                : `tmp_${Date.now()}_${Math.random()}`,
              channel_type: "public",
              sender_id: user.id,
              recipient_id: null,
              content: botRes.content,
              embeds_json: botRes.embeds.length > 0 ? botRes.embeds : null,
              components_json:
                botRes.components.length > 0 ? botRes.components : null,
              is_bot: true,
              created_at: botMsg
                ? String(botMsg.created_at)
                : new Date().toISOString(),
              sender_name: "Hoạ Đồ Bot",
              sender_username: "bot",
            };
            createdMessages.push(enrichedBot);
            broadcastAll({ type: "message", message: enrichedBot });
          }
        }

        sendJson(res, 200, {
          ok: true,
          message: enrichedUser,
          messages: createdMessages,
        });
        return true;
      }

      if (channelType === "dm") {
        if (!recipientId) {
          sendJson(res, 400, { ok: false, error: "Thiếu người nhận DM." });
          return true;
        }
        const { data: friendship } = await supabase
          .from("web_friendships")
          .select("id")
          .eq("status", "accepted")
          .or(
            `and(requester_id.eq.${user.id},addressee_id.eq.${recipientId}),and(requester_id.eq.${recipientId},addressee_id.eq.${user.id})`
          )
          .maybeSingle();

        if (!friendship) {
          sendJson(res, 403, {
            ok: false,
            error: "Hai bạn chưa kết bạn trên Web.",
          });
          return true;
        }

        const { data: inserted, error } = await supabase
          .from("web_messages")
          .insert({
            channel_type: "dm",
            sender_id: user.id,
            recipient_id: recipientId,
            content: finalContent,
            embeds_json: embeds.length > 0 ? embeds : null,
          })
          .select("*")
          .single();

        if (error || !inserted) {
          sendJson(res, 500, {
            ok: false,
            error: error?.message ?? "Không thể gửi DM.",
          });
          return true;
        }

        const [enriched] = await enrichMessages([inserted as WebMessageRow]);
        sendToUser(user.id, { type: "message", message: enriched });
        sendToUser(recipientId, { type: "message", message: enriched });
        sendJson(res, 200, { ok: true, message: enriched });
        return true;
      }

      // private_cmd
      const { data: userMsg, error: uErr } = await supabase
        .from("web_messages")
        .insert({
          channel_type: "private_cmd",
          sender_id: user.id,
          recipient_id: user.id,
          content: finalContent,
          embeds_json: embeds.length > 0 ? embeds : null,
        })
        .select("*")
        .single();

      if (uErr || !userMsg) {
        sendJson(res, 500, {
          ok: false,
          error: uErr?.message ?? "Không thể lưu lệnh.",
        });
        return true;
      }

      const createdMessages: WebMessageRow[] = [
        {
          ...(userMsg as WebMessageRow),
          sender_name: user.display_name,
          sender_username: user.username,
        },
      ];

      if (finalContent.startsWith("!")) {
        const botReplies = await runWebCommand(user, finalContent);
        for (const botRes of botReplies) {
          const basePayload: Record<string, unknown> = {
            channel_type: "private_cmd",
            sender_id: user.id,
            recipient_id: user.id,
            content: botRes.content,
            embeds_json: botRes.embeds.length > 0 ? botRes.embeds : null,
            is_bot: true,
          };

          let { data: botMsg, error: botErr } = await supabase
            .from("web_messages")
            .insert(
              botRes.components.length > 0
                ? { ...basePayload, components_json: botRes.components }
                : basePayload
            )
            .select("*")
            .single();

          if (botErr && botRes.components.length > 0) {
            const retry = await supabase
              .from("web_messages")
              .insert(basePayload)
              .select("*")
              .single();
            botMsg = retry.data;
            botErr = retry.error;
          }

          createdMessages.push({
            id: botMsg ? String(botMsg.id) : `tmp_${Date.now()}_${Math.random()}`,
            channel_type: "private_cmd",
            sender_id: user.id,
            recipient_id: user.id,
            content: botRes.content,
            embeds_json: botRes.embeds.length > 0 ? botRes.embeds : null,
            components_json:
              botRes.components.length > 0 ? botRes.components : null,
            is_bot: true,
            created_at: botMsg
              ? String(botMsg.created_at)
              : new Date().toISOString(),
            sender_name: "Hoạ Đồ Bot",
            sender_username: "bot",
          });
        }
      }

      sendJson(res, 200, { ok: true, messages: createdMessages });
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : "Lỗi gửi tin nhắn.",
      });
    }
    return true;
  }

  // 8B. Tương tác nút bấm / Select menu trên tin nhắn Web
  if (req.method === "POST" && path === "/api/play/interact") {
    try {
      const body = await readJsonBody(req);
      const messageId = String(body.message_id ?? "");
      const sessionId = String(body.session_id ?? "");
      const customId = String(body.custom_id ?? "");
      const componentType =
        body.component_type === "select" ? "select" : "button";
      const values = Array.isArray(body.values)
        ? body.values.map((v) => String(v))
        : [];

      if (!customId) {
        sendJson(res, 400, { ok: false, error: "Thiếu custom_id." });
        return true;
      }

      const result = await handleWebInteraction({
        user,
        sessionId,
        customId,
        componentType,
        values,
      });

      if (!result.ok) {
        sendJson(res, 400, {
          ok: false,
          error: result.error ?? "Phiên tương tác đã hết hạn.",
        });
        return true;
      }

      let targetChannel: "public" | "private_cmd" | "dm" = "private_cmd";
      let updatedMessage: WebMessageRow | undefined;
      if (result.updated && messageId) {
        const updBase = {
          content: result.updated.content,
          embeds_json:
            result.updated.embeds.length > 0 ? result.updated.embeds : null,
        };
        let { data: updRow, error: updErr } = await supabase
          .from("web_messages")
          .update(
            result.updated.components.length > 0
              ? { ...updBase, components_json: result.updated.components }
              : updBase
          )
          .eq("id", messageId)
          .select("*")
          .maybeSingle();

        if (updErr) {
          const retryUpd = await supabase
            .from("web_messages")
            .update(updBase)
            .eq("id", messageId)
            .select("*")
            .maybeSingle();
          updRow = retryUpd.data;
        }

        if (updRow?.channel_type === "public") {
          targetChannel = "public";
        }

        updatedMessage = {
          id: messageId,
          channel_type: targetChannel,
          sender_id: user.id,
          recipient_id: targetChannel === "public" ? null : user.id,
          content: result.updated.content,
          embeds_json:
            result.updated.embeds.length > 0 ? result.updated.embeds : null,
          components_json:
            result.updated.components.length > 0
              ? result.updated.components
              : null,
          is_bot: true,
          created_at: updRow
            ? String(updRow.created_at)
            : new Date().toISOString(),
          sender_name: "Hoạ Đồ Bot",
          sender_username: "bot",
        };
        if (targetChannel === "public") {
          broadcastAll({ type: "message_update", message: updatedMessage });
        }
      } else if (messageId) {
        const { data: msgMeta } = await supabase
          .from("web_messages")
          .select("channel_type")
          .eq("id", messageId)
          .maybeSingle();
        if (msgMeta?.channel_type === "public") {
          targetChannel = "public";
        }
      }

      const newMessages: WebMessageRow[] = [];
      for (const fu of result.followUps) {
        const fuBase: Record<string, unknown> = {
          channel_type: targetChannel,
          sender_id: user.id,
          recipient_id: targetChannel === "public" ? null : user.id,
          content: fu.content,
          embeds_json: fu.embeds.length > 0 ? fu.embeds : null,
          is_bot: true,
        };
        let { data: fuRow, error: fuErr } = await supabase
          .from("web_messages")
          .insert(
            fu.components.length > 0
              ? { ...fuBase, components_json: fu.components }
              : fuBase
          )
          .select("*")
          .single();

        if (fuErr && fu.components.length > 0) {
          const retryFu = await supabase
            .from("web_messages")
            .insert(fuBase)
            .select("*")
            .single();
          fuRow = retryFu.data;
        }

        const fuMsg: WebMessageRow = {
          id: fuRow ? String(fuRow.id) : `tmp_fu_${Date.now()}`,
          channel_type: targetChannel,
          sender_id: user.id,
          recipient_id: targetChannel === "public" ? null : user.id,
          content: fu.content,
          embeds_json: fu.embeds.length > 0 ? fu.embeds : null,
          components_json: fu.components.length > 0 ? fu.components : null,
          is_bot: true,
          created_at: fuRow
            ? String(fuRow.created_at)
            : new Date().toISOString(),
          sender_name: "Hoạ Đồ Bot",
          sender_username: "bot",
        };
        newMessages.push(fuMsg);
        if (targetChannel === "public") {
          broadcastAll({ type: "message", message: fuMsg });
        }
      }

      sendJson(res, 200, {
        ok: true,
        updated_message: updatedMessage,
        new_messages: newMessages,
      });
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : "Lỗi tương tác.",
      });
    }
    return true;
  }

  // 9. Danh sách bạn bè & lời mời kết bạn
  if (req.method === "GET" && path === "/api/play/friends") {
    const { data: rows } = await supabase
      .from("web_friendships")
      .select("id, requester_id, addressee_id, status, created_at")
      .or(`requester_id.eq.${user.id},addressee_id.eq.${user.id}`);

    const allRows = (rows ?? []) as Array<{
      id: string;
      requester_id: string;
      addressee_id: string;
      status: string;
    }>;

    const otherIds = Array.from(
      new Set(
        allRows.map((r) =>
          r.requester_id === user.id ? r.addressee_id : r.requester_id
        )
      )
    );

    const otherMap = new Map<
      string,
      { id: string; username: string; display_name: string }
    >();
    if (otherIds.length > 0) {
      const { data: others } = await supabase
        .from("web_users")
        .select("id, username, display_name")
        .in("id", otherIds);
      for (const o of others ?? []) {
        otherMap.set(String(o.id), {
          id: String(o.id),
          username: String(o.username),
          display_name: String(o.display_name),
        });
      }
    }

    const friends: Array<{
      friendship_id: string;
      user_id: string;
      username: string;
      display_name: string;
      online: boolean;
    }> = [];
    const incoming: Array<{
      friendship_id: string;
      user_id: string;
      username: string;
      display_name: string;
    }> = [];
    const outgoing: Array<{
      friendship_id: string;
      user_id: string;
      username: string;
      display_name: string;
    }> = [];

    for (const r of allRows) {
      const otherId =
        r.requester_id === user.id ? r.addressee_id : r.requester_id;
      const other = otherMap.get(otherId);
      if (!other) continue;

      if (r.status === "accepted") {
        friends.push({
          friendship_id: r.id,
          user_id: other.id,
          username: other.username,
          display_name: other.display_name,
          online: (onlineSockets.get(other.id)?.size ?? 0) > 0,
        });
      } else if (r.addressee_id === user.id) {
        incoming.push({
          friendship_id: r.id,
          user_id: other.id,
          username: other.username,
          display_name: other.display_name,
        });
      } else {
        outgoing.push({
          friendship_id: r.id,
          user_id: other.id,
          username: other.username,
          display_name: other.display_name,
        });
      }
    }

    sendJson(res, 200, { ok: true, friends, incoming, outgoing });
    return true;
  }

  // 10. Gửi lời mời kết bạn
  if (req.method === "POST" && path === "/api/play/friends/request") {
    try {
      const body = await readJsonBody(req);
      const targetUsername = String(body.username ?? "").trim().toLowerCase();
      if (!targetUsername) {
        sendJson(res, 400, { ok: false, error: "Nhập username cần kết bạn." });
        return true;
      }

      const { data: target } = await supabase
        .from("web_users")
        .select("id, username, display_name")
        .eq("username", targetUsername)
        .maybeSingle();

      if (!target) {
        sendJson(res, 404, {
          ok: false,
          error: `Không tìm thấy người chơi \`${targetUsername}\`.`,
        });
        return true;
      }

      if (String(target.id) === user.id) {
        sendJson(res, 400, {
          ok: false,
          error: "Không thể tự kết bạn với chính mình.",
        });
        return true;
      }

      const { data: existing } = await supabase
        .from("web_friendships")
        .select("id, requester_id, status")
        .or(
          `and(requester_id.eq.${user.id},addressee_id.eq.${target.id}),and(requester_id.eq.${target.id},addressee_id.eq.${user.id})`
        )
        .maybeSingle();

      if (existing) {
        if (existing.status === "accepted") {
          sendJson(res, 400, { ok: false, error: "Hai bạn đã là bạn bè." });
          return true;
        }
        if (String(existing.requester_id) === String(target.id)) {
          await supabase
            .from("web_friendships")
            .update({ status: "accepted" })
            .eq("id", existing.id);
          sendToUser(String(target.id), { type: "friend_update" });
          sendJson(res, 200, {
            ok: true,
            auto_accepted: true,
            message: `Đã chấp nhận lời mời kết bạn từ ${target.display_name}!`,
          });
          return true;
        }
        sendJson(res, 400, {
          ok: false,
          error: "Đã gửi lời mời kết bạn trước đó rồi.",
        });
        return true;
      }

      const { error } = await supabase.from("web_friendships").insert({
        requester_id: user.id,
        addressee_id: String(target.id),
        status: "pending",
      });

      if (error) {
        sendJson(res, 500, { ok: false, error: error.message });
        return true;
      }

      sendToUser(String(target.id), { type: "friend_update" });
      sendJson(res, 200, {
        ok: true,
        message: `Đã gửi lời mời kết bạn tới ${target.display_name}!`,
      });
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : "Lỗi gửi lời mời.",
      });
    }
    return true;
  }

  // 11. Phản hồi lời mời kết bạn
  if (req.method === "POST" && path === "/api/play/friends/respond") {
    try {
      const body = await readJsonBody(req);
      const friendshipId = String(body.friendship_id ?? "");
      const action = String(body.action ?? "");

      const { data: row } = await supabase
        .from("web_friendships")
        .select("id, requester_id, addressee_id, status")
        .eq("id", friendshipId)
        .eq("addressee_id", user.id)
        .maybeSingle();

      if (!row) {
        sendJson(res, 404, { ok: false, error: "Không tìm thấy lời mời." });
        return true;
      }

      if (action === "accept") {
        await supabase
          .from("web_friendships")
          .update({ status: "accepted" })
          .eq("id", friendshipId);
      } else {
        await supabase.from("web_friendships").delete().eq("id", friendshipId);
      }

      sendToUser(String(row.requester_id), { type: "friend_update" });
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 400, { ok: false, error: "Yêu cầu không hợp lệ." });
    }
    return true;
  }

  // 12. Hủy kết bạn
  if (req.method === "POST" && path === "/api/play/friends/remove") {
    try {
      const body = await readJsonBody(req);
      const friendUserId = String(body.friend_user_id ?? "");
      await supabase
        .from("web_friendships")
        .delete()
        .or(
          `and(requester_id.eq.${user.id},addressee_id.eq.${friendUserId}),and(requester_id.eq.${friendUserId},addressee_id.eq.${user.id})`
        );
      sendToUser(friendUserId, { type: "friend_update" });
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 400, { ok: false, error: "Không thể hủy kết bạn." });
    }
    return true;
  }

  sendJson(res, 404, { ok: false, error: "API not found" });
  return true;
}

function renderPlayPage(): string {
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Hoạ Đồ — Web Play</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; height: 100vh; overflow: hidden; }
    .auth-wrap { display: flex; align-items: center; justify-content: center; height: 100vh; padding: 16px; }
    .auth-card { width: 100%; max-width: 400px; background: #1e293b; padding: 24px; border-radius: 14px; border: 1px solid #334155; }
    .auth-tabs { display: flex; gap: 8px; margin-bottom: 16px; }
    .auth-tab { flex: 1; padding: 9px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #cbd5e1; font-weight: 700; cursor: pointer; }
    .auth-tab.active { background: #f59e0b; color: #0f172a; border-color: #f59e0b; }
    label { display: block; font-size: 13px; color: #cbd5e1; margin: 10px 0 4px; }
    input { width: 100%; padding: 10px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #fff; font-size: 14px; }
    .btn { padding: 10px 14px; border-radius: 8px; border: none; font-weight: 700; cursor: pointer; font-size: 14px; }
    .btn-primary { background: #f59e0b; color: #0f172a; width: 100%; margin-top: 14px; }
    .btn-sm { padding: 5px 10px; font-size: 12px; border-radius: 6px; border: none; cursor: pointer; font-weight: 700; }
    .app { display: none; height: 100vh; grid-template-columns: 280px 1fr; }
    .sidebar { background: #111827; border-right: 1px solid #1e293b; display: flex; flex-direction: column; overflow: hidden; }
    .sb-top { padding: 14px; border-bottom: 1px solid #1e293b; }
    .weather-pill { margin-top: 8px; background: #1e293b; padding: 8px 10px; border-radius: 8px; font-size: 12px; color: #bae6fd; }
    .sb-scroll { flex: 1; overflow-y: auto; padding: 10px; }
    .sb-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin: 12px 6px 6px; font-weight: 700; }
    .nav-item { display: flex; align-items: center; justify-content: space-between; padding: 9px 10px; border-radius: 8px; cursor: pointer; font-size: 14px; color: #cbd5e1; margin-bottom: 4px; }
    .nav-item:hover { background: #1e293b; }
    .nav-item.active { background: #334155; color: #fff; font-weight: 700; }
    .dot-on { width: 8px; height: 8px; border-radius: 50%; background: #22c55e; display: inline-block; margin-right: 6px; }
    .dot-off { width: 8px; height: 8px; border-radius: 50%; background: #64748b; display: inline-block; margin-right: 6px; }
    .main { display: flex; flex-direction: column; height: 100vh; background: #0f172a; }
    .chat-header { padding: 14px 18px; border-bottom: 1px solid #1e293b; display: flex; justify-content: space-between; align-items: center; background: #1e293b; }
    .chat-feed { flex: 1; overflow-y: auto; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
    .msg { display: flex; flex-direction: column; gap: 4px; }
    .msg-head { display: flex; align-items: baseline; gap: 8px; }
    .msg-author { font-weight: 700; font-size: 14px; color: #f8fafc; }
    .msg-author.bot { color: #38bdf8; }
    .msg-time { font-size: 11px; color: #64748b; }
    .msg-text { font-size: 14px; color: #e2e8f0; white-space: pre-wrap; line-height: 1.45; }
    .embed { background: #1e293b; border-left: 4px solid #38bdf8; border-radius: 6px; padding: 10px 12px; max-width: 520px; margin-top: 4px; }
    .embed-title { font-weight: 700; font-size: 14px; margin-bottom: 4px; }
    .embed-desc { font-size: 13px; color: #cbd5e1; white-space: pre-wrap; line-height: 1.45; }
    .embed-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; margin-top: 8px; }
    .embed-field-name { font-size: 11px; color: #94a3b8; font-weight: 700; }
    .embed-field-val { font-size: 13px; color: #f8fafc; }
    .embed-footer { font-size: 11px; color: #94a3b8; margin-top: 8px; }
    .composer { padding: 12px 16px; border-top: 1px solid #1e293b; display: flex; gap: 8px; background: #111827; align-items: center; }
    .composer input { flex: 1; }
    .quick-bar { display: flex; gap: 6px; padding: 8px 16px; background: #111827; border-top: 1px solid #1e293b; overflow-x: auto; }
    .quick-chip { background: #1e293b; color: #cbd5e1; border: 1px solid #334155; padding: 4px 10px; border-radius: 999px; font-size: 12px; cursor: pointer; white-space: nowrap; }
    .quick-chip:hover { background: #334155; color: #fff; }
    .inline-code { background: #0f172a; padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, monospace; font-size: 12px; color: #bae6fd; }
    .comp-rows { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; max-width: 520px; }
    .comp-row { display: flex; gap: 8px; flex-wrap: wrap; }
    .comp-btn { padding: 7px 12px; border-radius: 6px; border: none; font-size: 13px; font-weight: 700; cursor: pointer; color: #fff; background: #475569; }
    .comp-btn.s1 { background: #5865f2; }
    .comp-btn.s3 { background: #10b981; }
    .comp-btn.s4 { background: #ef4444; }
    .comp-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .comp-select { width: 100%; padding: 8px 10px; border-radius: 6px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; font-size: 13px; }
    .modal-bg { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.65); align-items: center; justify-content: center; padding: 16px; z-index: 50; }
    .modal-bg.open { display: flex; }
    .modal { background: #1e293b; border: 1px solid #334155; border-radius: 12px; width: 100%; max-width: 520px; max-height: 80vh; display: flex; flex-direction: column; overflow: hidden; }
    .modal-head { padding: 14px 16px; border-bottom: 1px solid #334155; display: flex; justify-content: space-between; align-items: center; font-weight: 700; }
    .modal-body { padding: 12px 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
    .bag-pick { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 10px 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .err-txt { color: #fca5a5; font-size: 13px; margin-top: 8px; }
    @media (max-width: 720px) { .app { grid-template-columns: 1fr; } .sidebar { display: none; } .sidebar.mobile-open { display: flex; position: fixed; inset: 0; z-index: 40; } }
  </style>
</head>
<body>
  <div id="auth-screen" class="auth-wrap">
    <div class="auth-card">
      <h2 style="margin:0 0 12px;text-align:center">🌸 Hoạ Đồ — Web Play</h2>
      <div class="auth-tabs">
        <button type="button" id="tab-login" class="auth-tab active" onclick="setAuthMode('login')">Đăng nhập</button>
        <button type="button" id="tab-reg" class="auth-tab" onclick="setAuthMode('register')">Đăng ký</button>
      </div>
      <form id="auth-form" onsubmit="submitAuth(event)">
        <label>Tên đăng nhập</label>
        <input id="auth-user" placeholder="vd: minhvuive" required />
        <label>Mật khẩu</label>
        <input id="auth-pass" type="password" required />
        <div id="reg-extra" style="display:none">
          <label>Tên hiển thị</label>
          <input id="auth-name" placeholder="vd: Minh Vui Vẻ" />
          <label>Mã !linkweb hoặc Discord ID cũ (tùy chọn)</label>
          <input id="auth-discord" placeholder="Bỏ trống nếu tạo tài khoản mới" />
        </div>
        <div id="auth-err" class="err-txt"></div>
        <button type="submit" id="auth-btn" class="btn btn-primary">Đăng nhập</button>
      </form>
    </div>
  </div>

  <div id="app-screen" class="app">
    <aside id="sidebar" class="sidebar">
      <div class="sb-top">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <div>
            <div id="me-name" style="font-weight:700;font-size:15px">...</div>
            <div id="me-sub" style="font-size:12px;color:#94a3b8">...</div>
          </div>
          <button type="button" class="btn-sm" style="background:#334155;color:#fff" onclick="logout()">Thoát</button>
        </div>
        <div id="weather-box" class="weather-pill">🌤️ Đang tải thời tiết...</div>
      </div>
      <div class="sb-scroll">
        <div class="sb-title">Phòng Chat</div>
        <div id="nav-private" class="nav-item active" onclick="selectChannel('private_cmd', null)">
          <span>🔒 Phòng Lệnh Riêng</span>
        </div>
        <div id="nav-public" class="nav-item" onclick="selectChannel('public', null)">
          <span>🌐 Sảnh Chung</span>
        </div>

        <div class="sb-title">Kết bạn nhanh</div>
        <form onsubmit="sendFriendReq(event)" style="display:flex;gap:6px;margin-bottom:8px">
          <input id="add-friend-input" placeholder="Nhập username..." style="padding:7px 9px;font-size:13px" />
          <button type="submit" class="btn-sm" style="background:#10b981;color:#fff">+</button>
        </form>
        <div id="friend-msg" style="font-size:12px;color:#94a3b8;margin-bottom:6px"></div>
        <div id="incoming-list"></div>
        <div class="sb-title">Bạn bè (<span id="friend-count">0</span>)</div>
        <div id="friends-list"></div>
      </div>
    </aside>

    <main class="main">
      <div class="chat-header">
        <div>
          <strong id="chat-title">🔒 Phòng Lệnh Riêng</strong>
          <div id="chat-sub" style="font-size:12px;color:#94a3b8">Chỉ mình bạn thấy các lệnh và kết quả tại đây</div>
        </div>
        <button type="button" class="btn-sm" style="background:#334155;color:#fff" onclick="document.getElementById('sidebar').classList.toggle('mobile-open')">☰ Menu</button>
      </div>
      <div id="chat-feed" class="chat-feed"></div>
      <div id="quick-bar" class="quick-bar">
        <button type="button" class="quick-chip" onclick="runQuick('!pray')">🙏 !pray</button>
        <button type="button" class="quick-chip" onclick="runQuick('!plant')">🌱 !plant</button>
        <button type="button" class="quick-chip" onclick="runQuick('!plant mutations')">✨ !plant mutations</button>
        <button type="button" class="quick-chip" onclick="runQuick('!harvest')">🌾 !harvest</button>
        <button type="button" class="quick-chip" onclick="runQuick('!bag')">🎒 !bag</button>
        <button type="button" class="quick-chip" onclick="runQuick('!shop')">🛒 !shop</button>
        <button type="button" class="quick-chip" onclick="runQuick('!open')">🎁 !open</button>
        <button type="button" class="quick-chip" onclick="runQuick('!showcase')">🏆 !showcase</button>
        <button type="button" class="quick-chip" onclick="runQuick('!weather')">🌤️ !weather</button>
        <button type="button" class="quick-chip" onclick="runQuick('!stats')">📊 !stats</button>
        <button type="button" class="quick-chip" onclick="runQuick('!help')">📜 !help</button>
      </div>
      <form class="composer" onsubmit="sendMessage(event)">
        <button type="button" id="btn-showcase" class="btn-sm" style="background:#8b5cf6;color:#fff;padding:10px 12px;display:none" onclick="openBagModal()">🎒 Khoe đồ</button>
        <input id="msg-input" placeholder="Nhập lệnh (vd: !help, !weather)..." autocomplete="off" />
        <button type="submit" class="btn" style="background:#f59e0b;color:#0f172a">Gửi</button>
      </form>
    </main>
  </div>

  <div id="bag-modal" class="modal-bg" onclick="if(event.target===this) closeBagModal()">
    <div class="modal">
      <div class="modal-head">
        <span>🎒 Chọn vật phẩm / nông sản để khoe</span>
        <button type="button" class="btn-sm" style="background:#334155;color:#fff" onclick="closeBagModal()">Đóng</button>
      </div>
      <div id="bag-list" class="modal-body">Đang tải túi đồ...</div>
    </div>
  </div>

  <script>
    var authMode = 'login';
    var currentUser = null;
    var activeChannel = 'private_cmd';
    var activePeer = null;
    var ws = null;
    var cachedBagItems = [];

    function esc(s) {
      return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    function fmtMd(s) {
      var out = esc(s);
      out = out.replace(/&lt;t:(\\d+):[Rt]&gt;/g, function(_m, ts) {
        var diff = Math.round(Number(ts) - Date.now() / 1000);
        if (diff <= 0) return 'đã xong';
        if (diff < 60) return 'còn ' + diff + 's';
        var mins = Math.floor(diff / 60);
        var secs = diff % 60;
        return 'còn ' + mins + 'm ' + secs + 's';
      });
      out = out.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
      out = out.replace(/\\*([^*]+)\\*/g, '<em>$1</em>');
      out = out.replace(/\`([^\`]+)\`/g, '<code class="inline-code">$1</code>');
      return out;
    }

    function runQuick(cmd) {
      if (activeChannel === 'dm') selectChannel('private_cmd', null);
      document.getElementById('msg-input').value = cmd;
      document.querySelector('.composer').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    }

    function setAuthMode(m) {
      authMode = m;
      document.getElementById('tab-login').classList.toggle('active', m === 'login');
      document.getElementById('tab-reg').classList.toggle('active', m === 'register');
      document.getElementById('reg-extra').style.display = m === 'register' ? 'block' : 'none';
      document.getElementById('auth-btn').textContent = m === 'register' ? 'Tạo tài khoản' : 'Đăng nhập';
      document.getElementById('auth-err').textContent = '';
    }

    async function submitAuth(e) {
      e.preventDefault();
      var url = authMode === 'register' ? '/api/play/register' : '/api/play/login';
      var payload = {
        username: document.getElementById('auth-user').value,
        password: document.getElementById('auth-pass').value,
        display_name: document.getElementById('auth-name').value,
        discord_id: document.getElementById('auth-discord').value
      };
      var res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      var data = await res.json();
      if (!data.ok) {
        document.getElementById('auth-err').textContent = data.error || 'Có lỗi xảy ra.';
        return;
      }
      initApp();
    }

    async function logout() {
      await fetch('/api/play/logout', { method: 'POST' });
      if (ws) ws.close();
      location.reload();
    }

    async function initApp() {
      var res = await fetch('/api/play/me');
      if (!res.ok) {
        document.getElementById('auth-screen').style.display = 'flex';
        document.getElementById('app-screen').style.display = 'none';
        return;
      }
      var data = await res.json();
      currentUser = data.user;
      document.getElementById('auth-screen').style.display = 'none';
      document.getElementById('app-screen').style.display = 'grid';
      document.getElementById('me-name').textContent = currentUser.display_name;
      document.getElementById('me-sub').textContent = '@' + currentUser.username;
      if (data.weather) {
        startWeatherBanner(data.weather);
      }
      connectWs();
      loadFriends();
      selectChannel('private_cmd', null);
    }

    var weatherTimer = null;
    function startWeatherBanner(w) {
      if (weatherTimer) clearInterval(weatherTimer);
      function tick() {
        var box = document.getElementById('weather-box');
        if (!w || !w.ends_at) {
          box.textContent = (w && w.icon ? w.icon : '🌤️') + ' ' + (w ? w.name : 'Chưa có thời tiết');
          return;
        }
        var diff = Math.max(0, Math.floor((new Date(w.ends_at).getTime() - Date.now()) / 1000));
        var m = Math.floor(diff / 60);
        var s = diff % 60;
        box.textContent = (w.icon || '🌤️') + ' ' + w.name + ' • ' + m + 'm ' + (s < 10 ? '0' : '') + s + 's';
        if (diff <= 0) {
          clearInterval(weatherTimer);
          setTimeout(async function() {
            var r = await fetch('/api/play/me');
            if (r.ok) {
              var d = await r.json();
              if (d.weather) startWeatherBanner(d.weather);
            }
          }, 2000);
        }
      }
      tick();
      weatherTimer = setInterval(tick, 1000);
    }

    function connectWs() {
      var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(proto + '//' + location.host + '/ws/play');
      ws.onmessage = function(ev) {
        var msg = JSON.parse(ev.data);
        if (msg.type === 'message') {
          var m = msg.message;
          var matchPublic = activeChannel === 'public' && m.channel_type === 'public';
          var matchDm = activeChannel === 'dm' && m.channel_type === 'dm' && activePeer &&
            ((m.sender_id === currentUser.id && m.recipient_id === activePeer.user_id) ||
             (m.sender_id === activePeer.user_id && m.recipient_id === currentUser.id));
          if (matchPublic || matchDm) {
            appendMessage(m);
          }
        } else if (msg.type === 'message_update') {
          var um = msg.message;
          if (activeChannel === 'public' && um && um.channel_type === 'public') {
            var el = document.querySelector('.msg[data-msg-id="' + um.id + '"]');
            if (el) el.innerHTML = renderMessageHtml(um);
          }
        } else if (msg.type === 'friend_update' || msg.type === 'presence') {
          loadFriends();
        }
      };
    }

    async function selectChannel(ch, peer) {
      activeChannel = ch;
      activePeer = peer;
      document.getElementById('sidebar').classList.remove('mobile-open');
      document.getElementById('nav-private').classList.toggle('active', ch === 'private_cmd');
      document.getElementById('nav-public').classList.toggle('active', ch === 'public');
      document.querySelectorAll('.friend-nav').forEach(function(el) {
        el.classList.toggle('active', ch === 'dm' && peer && el.dataset.uid === peer.user_id);
      });

      var btnShow = document.getElementById('btn-showcase');
      var qbar = document.getElementById('quick-bar');
      var inp = document.getElementById('msg-input');
      if (ch === 'private_cmd') {
        document.getElementById('chat-title').textContent = '🔒 Phòng Lệnh Riêng';
        document.getElementById('chat-sub').textContent = 'Chỉ mình bạn thấy các lệnh và kết quả tại đây';
        btnShow.style.display = 'none';
        qbar.style.display = 'flex';
        inp.placeholder = 'Nhập lệnh (vd: !pray, !plant, !harvest, !steal @ten 1)...';
      } else if (ch === 'public') {
        document.getElementById('chat-title').textContent = '🌐 Sảnh Chung';
        document.getElementById('chat-sub').textContent = 'Trò chuyện, dùng lệnh (!pray, !plant, !shop...) & khoe vật phẩm cùng mọi người';
        btnShow.style.display = 'inline-block';
        qbar.style.display = 'flex';
        inp.placeholder = 'Nhắn tin hoặc nhập lệnh (vd: !pray, !shop, !steal @ten 1)...';
      } else if (ch === 'dm' && peer) {
        document.getElementById('chat-title').textContent = '💬 ' + peer.display_name + ' (@' + peer.username + ')';
        document.getElementById('chat-sub').textContent = 'Tin nhắn riêng tư giữa hai bạn';
        btnShow.style.display = 'inline-block';
        qbar.style.display = 'none';
        inp.placeholder = 'Nhắn riêng cho ' + peer.display_name + '...';
      }

      var url = '/api/play/messages?channel=' + encodeURIComponent(ch) + (peer ? '&peer_id=' + encodeURIComponent(peer.user_id) : '');
      var res = await fetch(url);
      var data = await res.json();
      var feed = document.getElementById('chat-feed');
      feed.innerHTML = '';
      (data.messages || []).forEach(appendMessage);
    }

    function renderMessageHtml(m) {
      var t = new Date(m.created_at).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
      var html = '<div class="msg-head"><span class="msg-author ' + (m.is_bot ? 'bot' : '') + '">' + esc(m.sender_name) + '</span><span class="msg-time">' + t + '</span></div>';
      if (m.content) html += '<div class="msg-text">' + fmtMd(m.content) + '</div>';
      (m.embeds_json || []).forEach(function(em) {
        var col = em.color ? '#' + Number(em.color).toString(16).padStart(6, '0') : '#38bdf8';
        html += '<div class="embed" style="border-left-color:' + col + '">';
        if (em.title) html += '<div class="embed-title">' + fmtMd(em.title) + '</div>';
        if (em.description) html += '<div class="embed-desc">' + fmtMd(em.description) + '</div>';
        if (em.fields && em.fields.length) {
          html += '<div class="embed-fields">';
          em.fields.forEach(function(f) {
            html += '<div><div class="embed-field-name">' + fmtMd(f.name) + '</div><div class="embed-field-val">' + fmtMd(f.value) + '</div></div>';
          });
          html += '</div>';
        }
        if (em.footer) html += '<div class="embed-footer">' + fmtMd(em.footer) + '</div>';
        html += '</div>';
      });
      if (m.components_json && m.components_json.length) {
        html += '<div class="comp-rows">';
        m.components_json.forEach(function(row) {
          var sid = esc(row.session_id || '');
          html += '<div class="comp-row">';
          (row.items || []).forEach(function(it) {
            if (it.kind === 'button') {
              var dis = it.disabled ? ' disabled' : '';
              var lbl = (it.emoji ? it.emoji + ' ' : '') + it.label;
              html += '<button type="button" class="comp-btn s' + (it.style || 2) + '"' + dis +
                ' onclick="interactComp(\\'' + esc(m.id) + '\\',\\'' + sid + '\\',\\'' + esc(it.custom_id) + '\\',\\'button\\',[])">' +
                esc(lbl) + '</button>';
            } else if (it.kind === 'select') {
              var sdis = it.disabled ? ' disabled' : '';
              html += '<select class="comp-select"' + sdis +
                ' onchange="if(this.value) interactComp(\\'' + esc(m.id) + '\\',\\'' + sid + '\\',\\'' + esc(it.custom_id) + '\\',\\'select\\',[this.value])">';
              html += '<option value="">' + esc(it.placeholder || 'Chọn một mục...') + '</option>';
              (it.options || []).forEach(function(opt) {
                html += '<option value="' + esc(opt.value) + '"' + (opt.default ? ' selected' : '') + '>' + esc(opt.label) + '</option>';
              });
              html += '</select>';
            }
          });
          html += '</div>';
        });
        html += '</div>';
      }
      return html;
    }

    function appendMessage(m) {
      var feed = document.getElementById('chat-feed');
      var div = document.createElement('div');
      div.className = 'msg';
      div.dataset.msgId = m.id;
      div.innerHTML = renderMessageHtml(m);
      feed.appendChild(div);
      feed.scrollTop = feed.scrollHeight;
    }

    async function interactComp(msgId, sessionId, customId, compType, values) {
      var res = await fetch('/api/play/interact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message_id: msgId,
          session_id: sessionId,
          custom_id: customId,
          component_type: compType,
          values: values || []
        })
      });
      var data = await res.json();
      if (!data.ok) {
        alert(data.error || 'Không thể tương tác lúc này.');
        return;
      }
      if (data.updated_message) {
        var el = document.querySelector('.msg[data-msg-id="' + msgId + '"]');
        if (el) el.innerHTML = renderMessageHtml(data.updated_message);
      }
      (data.new_messages || []).forEach(appendMessage);
    }

    async function sendMessage(e) {
      e.preventDefault();
      var inp = document.getElementById('msg-input');
      var text = inp.value.trim();
      if (!text) return;
      inp.value = '';

      var tempUserEl = null;
      var tempBotEl = null;
      if (activeChannel === 'private_cmd') {
        var feed = document.getElementById('chat-feed');
        tempUserEl = document.createElement('div');
        tempUserEl.className = 'msg';
        tempUserEl.innerHTML = renderMessageHtml({
          id: 'tmp_u',
          sender_name: currentUser.display_name,
          content: text,
          created_at: new Date().toISOString()
        });
        feed.appendChild(tempUserEl);

        if (text.startsWith('!')) {
          tempBotEl = document.createElement('div');
          tempBotEl.className = 'msg';
          tempBotEl.innerHTML = renderMessageHtml({
            id: 'tmp_b',
            sender_name: 'Hoạ Đồ Bot',
            is_bot: true,
            content: '⏳ Đang xử lý lệnh...',
            created_at: new Date().toISOString()
          });
          feed.appendChild(tempBotEl);
        }
        feed.scrollTop = feed.scrollHeight;
      }

      var res = await fetch('/api/play/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel_type: activeChannel,
          recipient_id: activePeer ? activePeer.user_id : null,
          content: text
        })
      });
      var data = await res.json();
      if (tempUserEl) tempUserEl.remove();
      if (tempBotEl) tempBotEl.remove();

      if (!data.ok) {
        appendMessage({
          id: 'err_' + Date.now(),
          sender_name: 'Hệ thống',
          is_bot: true,
          content: '⚠️ ' + (data.error || 'Không gửi được.'),
          created_at: new Date().toISOString()
        });
        return;
      }
      if (activeChannel === 'private_cmd' && data.messages) {
        data.messages.forEach(appendMessage);
      }
    }

    async function loadFriends() {
      var res = await fetch('/api/play/friends');
      if (!res.ok) return;
      var data = await res.json();
      var incEl = document.getElementById('incoming-list');
      incEl.innerHTML = '';
      (data.incoming || []).forEach(function(r) {
        var box = document.createElement('div');
        box.style.cssText = 'background:#1e293b;padding:8px;border-radius:8px;margin-bottom:6px;font-size:13px';
        box.innerHTML = '<div><strong>' + esc(r.display_name) + '</strong> muốn kết bạn</div>' +
          '<div style="margin-top:6px;display:flex;gap:6px">' +
          '<button class="btn-sm" style="background:#10b981;color:#fff" onclick="respondFriend(\\'' + r.friendship_id + '\\',\\'accept\\')">Đồng ý</button>' +
          '<button class="btn-sm" style="background:#ef4444;color:#fff" onclick="respondFriend(\\'' + r.friendship_id + '\\',\\'reject\\')">Từ chối</button></div>';
        incEl.appendChild(box);
      });

      var friends = data.friends || [];
      document.getElementById('friend-count').textContent = friends.length;
      var listEl = document.getElementById('friends-list');
      listEl.innerHTML = '';
      friends.forEach(function(f) {
        var item = document.createElement('div');
        item.className = 'nav-item friend-nav' + (activeChannel === 'dm' && activePeer && activePeer.user_id === f.user_id ? ' active' : '');
        item.dataset.uid = f.user_id;
        item.innerHTML = '<span><span class="' + (f.online ? 'dot-on' : 'dot-off') + '"></span>' + esc(f.display_name) + '</span>' +
          '<button type="button" class="btn-sm" style="background:transparent;color:#94a3b8" onclick="event.stopPropagation();removeFriend(\\'' + f.user_id + '\\')">✕</button>';
        item.onclick = function() { selectChannel('dm', f); };
        listEl.appendChild(item);
      });
    }

    async function sendFriendReq(e) {
      e.preventDefault();
      var inp = document.getElementById('add-friend-input');
      var username = inp.value.trim();
      if (!username) return;
      var res = await fetch('/api/play/friends/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username })
      });
      var data = await res.json();
      document.getElementById('friend-msg').textContent = data.message || data.error || '';
      if (data.ok) { inp.value = ''; loadFriends(); }
    }

    async function respondFriend(id, action) {
      await fetch('/api/play/friends/respond', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ friendship_id: id, action: action })
      });
      loadFriends();
    }

    async function removeFriend(uid) {
      if (!confirm('Hủy kết bạn với người này?')) return;
      await fetch('/api/play/friends/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ friend_user_id: uid })
      });
      if (activeChannel === 'dm' && activePeer && activePeer.user_id === uid) {
        selectChannel('private_cmd', null);
      }
      loadFriends();
    }

    async function openBagModal() {
      document.getElementById('bag-modal').classList.add('open');
      var body = document.getElementById('bag-list');
      body.innerHTML = 'Đang tải túi đồ...';
      var res = await fetch('/api/play/bag-items');
      var data = await res.json();
      cachedBagItems = data.items || [];
      if (cachedBagItems.length === 0) {
        body.innerHTML = '<div style="color:#94a3b8">Túi đồ của bạn đang trống.</div>';
        return;
      }
      body.innerHTML = '';
      cachedBagItems.forEach(function(it, idx) {
        var row = document.createElement('div');
        row.className = 'bag-pick';
        var extra = it.kind === 'crop' ? ' • ' + it.weight_kg + 'kg' + (it.display_id ? ' #' + it.display_id : '') : (it.display_id ? ' #' + it.display_id : '');
        row.innerHTML = '<div><div>' + esc(it.dot + ' ' + it.name) + ' <strong>(x' + it.quantity + ')</strong>' + esc(extra) + '</div>' +
          (it.mutation_badges ? '<div style="font-size:12px;color:#cbd5e1">' + esc(it.mutation_badges.replace(/\\*\\*/g, '')) + '</div>' : '') +
          '</div><button type="button" class="btn-sm" style="background:#8b5cf6;color:#fff" onclick="showcaseItem(' + idx + ')">Khoe</button>';
        body.appendChild(row);
      });
    }

    function closeBagModal() {
      document.getElementById('bag-modal').classList.remove('open');
    }

    async function showcaseItem(idx) {
      var it = cachedBagItems[idx];
      if (!it) return;
      closeBagModal();
      await fetch('/api/play/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel_type: activeChannel,
          recipient_id: activePeer ? activePeer.user_id : null,
          showcase: {
            kind: it.kind,
            item_code: it.item_code,
            display_id: it.display_id,
            weight_kg: it.weight_kg
          }
        })
      });
    }

    initApp();
  </script>
</body>
</html>`;
}
