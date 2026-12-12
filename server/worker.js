// Переменные и секреты: см. .env.example. Cron Trigger: * * * * *
const esc = s => String(s).replace(/[&<>"']/g, c => "&#" + c.charCodeAt(0) + ";");
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
const random = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const now = () => new Date().toISOString();
const get = (o, ...paths) => {
  for (const p of paths) {
    const v = p.split(".").reduce((a, k) => a?.[k], o);
    if (v != null && v !== "") return v;
  }
};

async function sb(env, path, method = "GET", body) {
  const headers = { apikey: env.SUPABASE_KEY, "Content-Type": "application/json", Prefer: "return=representation" };
  if (env.SUPABASE_KEY.startsWith("eyJ")) headers.Authorization = "Bearer " + env.SUPABASE_KEY;
  const r = await fetch(env.SUPABASE_URL + path, { method, headers, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
  return r.json();
}
const db = (env, q, method, body) => sb(env, "/rest/v1/" + q, method, body);

async function findOrder(env, id, token) {
  if (!/^[0-9a-f-]{36}$/.test(id) || !/^[0-9a-f]{48}$/.test(token || "")) return null;
  const [o] = await db(env, `orders?id=eq.${id}&token=eq.${token}`);
  return o;
}

// POST https://coinso.io/api/payment/create
async function createPayment(env, order) {
  const r = await fetch("https://coinso.io/api/payment/create", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.COINSO_SECRET_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      project_id: Number(env.COINSO_PROJECT_ID),
      amount: Number(order.amount),
      description: "Оплата курса: " + order.title,
      client_email: order.email
    })
  });
  const text = await r.text();
  let j = {};
  try { j = JSON.parse(text); } catch (_) {}
  // Названия полей ответа сверьте с документацией Coinso (см. README, шаг 6)
  const url = get(j, "url", "payment_url", "pay_url", "link", "payment_link", "checkout_url", "data.url", "data.payment_url", "data.link");
  const id = get(j, "id", "payment_id", "uuid", "data.id", "data.payment_id");
  if (!r.ok || !/^https:\/\//.test(url || "") || id == null) {
    console.error("Coinso create failed", r.status, text.slice(0, 300));
    throw new Error("coinso");
  }
  return { url, id: String(id) };
}

async function createOrder(req, env) {
  if (!env.COINSO_SECRET_KEY || !env.COINSO_PROJECT_ID) return [{ error: "Оплата ещё не подключена." }, 503];
  const body = await req.json().catch(() => null);
  const email = String(body?.email || "").trim().toLowerCase();
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return [{ error: "Проверьте адрес почты." }, 400];
  const [p] = await db(env, "products?id=eq." + encodeURIComponent(body.courseId));
  if (!p) return [{ error: "Курс не найден." }, 404];
  const hourAgo = new Date(Date.now() - 3600e3).toISOString();
  const recent = await db(env, `orders?select=id&email=eq.${encodeURIComponent(email)}&created_at=gt.${hourAgo}`);
  if (recent.length >= 5) return [{ error: "Слишком много заказов. Попробуйте через час." }, 429];
  const [o] = await db(env, "orders", "POST", { token: random(24), product_id: p.id, title: p.title, email, amount: p.price });
  try {
    const pay = await createPayment(env, o);
    await db(env, "orders?id=eq." + o.id, "PATCH", { payment_id: pay.id, pay_url: pay.url });
    return [{ orderId: o.id, token: o.token, paymentUrl: pay.url }, 201];
  } catch (e) {
    await db(env, "orders?id=eq." + o.id, "DELETE").catch(() => {});
    return [{ error: "Не удалось создать платёж. Попробуйте позже." }, 502];
  }
}

// Уведомление Coinso. Без секрета и верной подписи заказ НИКОГДА не станет PAID.
async function webhook(req, env) {
  if (!env.COINSO_WEBHOOK_SECRET) return [{ error: "Webhook не настроен." }, 503];
  const body = await req.text();
  const sigHex = (req.headers.get(env.COINSO_SIGNATURE_HEADER || "x-signature") || "").replace(/^sha256=/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sigHex)) return [{ error: "Нет подписи." }, 401];
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(env.COINSO_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const sig = Uint8Array.from(sigHex.match(/../g), h => parseInt(h, 16));
  if (!await crypto.subtle.verify("HMAC", key, sig, enc.encode(body))) return [{ error: "Подпись неверна." }, 401];
  let j;
  try { j = JSON.parse(body); } catch (_) { return [{ error: "Неверный формат." }, 400]; }
  const id = get(j, "id", "payment_id", "uuid", "data.id", "data.payment_id");
  const status = String(get(j, "status", "data.status", "payment_status") || "").toLowerCase();
  const paid = (env.COINSO_PAID_STATUSES || "paid,success,completed,confirmed,finished").split(",").map(s => s.trim());
  if (id == null || !paid.includes(status)) return [{ ok: true, ignored: true }];
  // Сумма берётся из нашего заказа: платёж в Coinso создан сервером с этой суммой
  await db(env, `orders?payment_id=eq.${encodeURIComponent(id)}&status=in.(PENDING,EXPIRED)`, "PATCH", { status: "PAID", paid_at: now() });
  return [{ ok: true }];
}

async function deliver(env) {
  const list = await db(env, "orders?status=eq.PAID&delivery=neq.SENT&order=tried_at.asc.nullsfirst&limit=5");
  for (const o of list) {
    try {
      const files = await db(env, `materials?select=id&product_id=eq.${o.product_id}&limit=1`);
      let delivery = "WAITING_MATERIALS";
      if (files.length) {
        const link = `${env.PUBLIC_URL}/api/download/${o.id}?token=${o.token}`;
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json", "Idempotency-Key": "order-" + o.id },
          body: JSON.stringify({
            from: env.MAIL_FROM, to: [o.email], subject: "Ваш курс: " + o.title,
            html: `<h2>Оплата подтверждена</h2><p>Курс: <b>${esc(o.title)}</b></p><p>Сумма: $${esc(o.amount)}</p><p><a href="${esc(link)}">Получить материалы</a></p><p>Откройте ссылку и скачайте файлы. Ссылка персональная, не передавайте её другим.</p>`
          })
        });
        if (r.ok) delivery = "SENT";
        else console.error("Resend", r.status, await r.text());
      }
      await db(env, "orders?id=eq." + o.id, "PATCH", { delivery, tried_at: now() });
    } catch (e) { console.error(o.id, e.message); }
  }
}

async function download(env, o) {
  const files = await db(env, "materials?order=id&product_id=eq." + o.product_id);
  const items = await Promise.all(files.map(async f => {
    const path = f.path.split("/").map(encodeURIComponent).join("/");
    const s = await sb(env, "/storage/v1/object/sign/materials/" + path, "POST", { expiresIn: 3600 });
    return `<li><a href="${esc(env.SUPABASE_URL + "/storage/v1" + s.signedURL)}&download">${esc(f.title)}</a></li>`;
  }));
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><h1>${esc(o.title)}</h1><ul>${items.join("")}</ul><p>Ссылки на файлы действуют 1 час. Обновите страницу, чтобы получить новые.</p>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

async function admin(req, env, url, action) {
  const sha = async t => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))));
  const pass = env.ADMIN_PASSWORD || "";
  if (pass.length < 16 || await sha(req.headers.get("Authorization") || "") !== await sha("Bearer " + pass)) {
    await new Promise(r => setTimeout(r, 1000));
    return [{ error: "Нет доступа." }, 401];
  }
  const q = url.searchParams, m = req.method;
  if (m === "GET" && action === "data") return [{
    orders: await db(env, "orders?select=id,email,title,amount,payment_id,status,delivery,created_at&order=created_at.desc&limit=500"),
    products: await db(env, "products?order=id"),
    materials: await db(env, "materials?order=product_id,id")
  }];
  if (m === "POST" && action === "product") {
    const b = await req.json();
    if (!b.title || !b.description || !(Number(b.price) > 0)) return [{ error: "Заполните все поля." }, 400];
    await db(env, "products?id=eq." + encodeURIComponent(b.id), "PATCH", { title: b.title, description: b.description, price: Number(b.price) });
    return [{ ok: true }];
  }
  if (m === "POST" && action === "markpaid") {
    const id = q.get("id") || "";
    if (!/^[0-9a-f-]{36}$/.test(id)) return [{ error: "Неверный заказ." }, 400];
    await db(env, `orders?id=eq.${id}&status=in.(PENDING,EXPIRED)`, "PATCH", { status: "PAID", paid_at: now() });
    return [{ ok: true }];
  }
  if (m === "POST" && action === "upload") {
    const product = q.get("product"), title = q.get("title"), name = (q.get("name") || "").replace(/[^\w.-]/g, "_");
    if (!/^[a-z]+$/.test(product) || !title || !name) return [{ error: "Выберите курс, файл и название." }, 400];
    const path = `${product}/${Date.now()}-${name}`;
    const headers = { apikey: env.SUPABASE_KEY, "Content-Type": req.headers.get("Content-Type") || "application/octet-stream" };
    if (env.SUPABASE_KEY.startsWith("eyJ")) headers.Authorization = "Bearer " + env.SUPABASE_KEY;
    const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/materials/${path}`, { method: "POST", headers, body: req.body });
    if (!r.ok) return [{ error: "Файл не загружен: " + await r.text() }, 400];
    await db(env, "materials", "POST", { product_id: product, title, path });
    return [{ ok: true }];
  }
  if (m === "DELETE" && action === "material") {
    await db(env, "materials?id=eq." + Number(q.get("id")), "DELETE");
    return [{ ok: true }];
  }
  return [{ error: "Не найдено." }, 404];
}

export default {
  async fetch(req, env) {
    const cors = { "Access-Control-Allow-Origin": env.SITE_ORIGIN, "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET, POST, DELETE", "Cache-Control": "no-store" };
    const json = (data, status = 200) => Response.json(data, { status, headers: cors });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    try {
      const url = new URL(req.url);
      const [, api, section, id] = url.pathname.split("/");
      if (api !== "api") return json({ error: "Не найдено." }, 404);
      if (section === "coinso" && id === "webhook" && req.method === "POST") return json(...await webhook(req, env));
      if (section === "admin") return json(...await admin(req, env, url, id));
      if (section === "products" && req.method === "GET") return json(await db(env, "products?order=id"));
      if (section === "orders" && !id && req.method === "POST") return json(...await createOrder(req, env));
      if ((section === "orders" || section === "download") && id && req.method === "GET") {
        const o = await findOrder(env, id, url.searchParams.get("token"));
        if (!o) return json({ error: "Заказ не найден." }, 404);
        if (section === "download")
          return o.status === "PAID" ? download(env, o) : json({ error: "Заказ не оплачен." }, 403);
        return json({
          status: o.status, delivery: o.delivery, course: o.title, email: o.email,
          amount: Number(o.amount), paymentUrl: o.status === "PENDING" ? o.pay_url : null
        });
      }
      return json({ error: "Не найдено." }, 404);
    } catch (e) {
      console.error(e.message);
      return json({ error: "Ошибка сервера. Попробуйте позже." }, 500);
    }
  },
  async scheduled(event, env) {
    try {
      const old = new Date(Date.now() - 72 * 3600e3).toISOString();
      await db(env, `orders?status=eq.PENDING&created_at=lt.${old}`, "PATCH", { status: "EXPIRED" });
    } catch (e) { console.error(e.message); }
    await deliver(env);
  }
};
