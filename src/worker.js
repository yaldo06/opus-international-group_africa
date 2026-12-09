const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const jsonRes = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json;charset=utf-8", ...CORS_HEADERS },
  });

const randCode = (prefix, len = 6) => {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = prefix;
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
};

const sha256 = async (text) => {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

const q1 = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).first();
const qAll = async (env, sql, ...params) => (await env.DB.prepare(sql).bind(...params).all()).results || [];
const runSql = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).run();

const USER_PUBLIC_FIELDS =
  "id, full_name, phone, country, invite_code, referred_by, withdrawable, bonus, activated_count, trial_used, active_pass, pass_expires_at, token";

const MIN_DEPOSIT = 500;
const MIN_WITHDRAWAL = 3000;
const MIN_INVESTMENT = 500;
const SIGNUP_BONUS = 200;
const REFERRAL_BONUS = 200;
const DEFAULT_MERCHANT_PHONE = "+226 04 46 99 65";

function getStepDurationMs(stepLabel = "jours") {
  const lbl = String(stepLabel || "").toLowerCase();
  if (lbl.includes("heure") || lbl === "h") return 3600 * 1000;
  if (lbl.includes("semaine")) return 7 * 86400 * 1000;
  if (lbl.includes("mois")) return 30 * 86400 * 1000;
  return 86400 * 1000;
}

function fmtMoney(n) {
  return Math.round(Number(n || 0))
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function isPassActive(user) {
  if (!user || !user.active_pass) return false;
  if (!user.pass_expires_at) return true;
  const exp = Date.parse(user.pass_expires_at);
  return Number.isNaN(exp) ? true : exp > Date.now();
}

async function tgApi(env, method, payload) {
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) {
    console.error("[TG] TELEGRAM_BOT_TOKEN manquant");
    return { ok: false, error: "Token manquant" };
  }
  try {
    const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.ok) {
      console.error(`[TG] Erreur ${method}:`, JSON.stringify(data));
    }
    return data;
  } catch (err) {
    console.error(`[TG] Exception réseau ${method}:`, err?.message || err);
    return { ok: false, error: err?.message || "Erreur réseau" };
  }
}

async function notifyAdmin(env, htmlText, inlineKeyboard = null) {
  const adminId = String(env.ADMIN_TELEGRAM_ID || "").trim();
  if (!adminId) {
    console.warn("[TG] ADMIN_TELEGRAM_ID non configuré");
    return;
  }
  const body = {
    chat_id: adminId,
    parse_mode: "HTML",
    text: htmlText,
  };
  if (inlineKeyboard) {
    body.reply_markup = { inline_keyboard: inlineKeyboard };
  }
  await tgApi(env, "sendMessage", body);
}

async function syncBotCommands(env) {
  await tgApi(env, "setMyCommands", {
    commands: [
      { command: "start", description: "Infos, ID chat et liens officiels" },
      { command: "stats", description: "Statistiques globales (Admin)" },
      { command: "depots", description: "Dépôts en attente (Admin)" },
      { command: "retraits", description: "Retraits en attente (Admin)" },
      { command: "user", description: "Rechercher un membre par téléphone/code (Admin)" },
    ],
  });
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(req.url);
    const path = url.pathname;

    try {
      // Webhook Telegram
      if (path === "/api/telegram/webhook" && req.method === "POST") {
        const update = await req.json().catch(() => null);
        if (update) {
          await handleTelegramUpdate(update, env);
        }
        return jsonRes({ ok: true });
      }

      // Configuration publique par pays
      if (path === "/api/config" && req.method === "GET") {
        const country = String(url.searchParams.get("country") || "BF").toUpperCase();
        const settingsRows = await qAll(env, "SELECT key, value FROM app_settings");
        const settings = Object.fromEntries(settingsRows.map((r) => [r.key, r.value]));
        let merchants = await qAll(
          env,
          "SELECT id, country, operator, phone FROM merchant_numbers WHERE country=? AND active=1",
          country
        );
        if (!merchants.length) {
          merchants = await qAll(
            env,
            "SELECT id, country, operator, phone FROM merchant_numbers WHERE country='BF' AND active=1"
          );
        }
        return jsonRes({
          country,
          settings: {
            telegram_channel: settings.telegram_channel || "https://t.me/Opus_international_group",
            telegram_support: settings.telegram_support || "https://t.me/Opus_suppor",
            ...settings,
          },
          merchants,
          limits: {
            min_deposit: MIN_DEPOSIT,
            min_withdrawal: MIN_WITHDRAWAL,
            min_investment: MIN_INVESTMENT,
            signup_bonus: SIGNUP_BONUS,
            referral_bonus: REFERRAL_BONUS,
          },
        });
      }

      // Inscription
      if (path === "/api/auth/register" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const fullName = String(body.full_name || "").trim();
        const phone = String(body.phone || "").trim();
        const password = String(body.password || "");
        const country = String(body.country || "BF").toUpperCase();
        const rawRef = body.referred_by ? String(body.referred_by).trim().toUpperCase() : "";

        if (!fullName || !phone || password.length < 4) {
          return jsonRes({ error: "Nom, téléphone et mot de passe (min 4 caractères) requis." }, 400);
        }

        const existing = await q1(env, "SELECT id FROM users WHERE phone=?", phone);
        if (existing) {
          return jsonRes({ error: "Ce numéro est déjà inscrit." }, 409);
        }

        let validRef = null;
        if (rawRef) {
          const sponsor = await q1(env, "SELECT invite_code FROM users WHERE UPPER(invite_code)=?", rawRef);
          if (sponsor) validRef = sponsor.invite_code;
        }

        const token = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
        const inviteCode = randCode("OPUS", 6);
        const passHash = await sha256(password);

        await runSql(
          env,
          `INSERT INTO users (full_name, phone, password_hash, country, invite_code, referred_by, withdrawable, bonus, token)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          fullName,
          phone,
          passHash,
          country,
          inviteCode,
          validRef,
          SIGNUP_BONUS,
          SIGNUP_BONUS,
          token
        );

        const createdUser = await q1(env, `SELECT ${USER_PUBLIC_FIELDS} FROM users WHERE phone=?`, phone);
        await notifyAdmin(
          env,
          `🆕 <b>NOUVEL INSCRIT</b>\n` +
            `• <b>${fullName}</b> (${phone}) | ${country}\n` +
            `• Code: <code>${inviteCode}</code> | Parrain: <code>${validRef || "Aucun"}</code>`
        );

        return jsonRes({ user: createdUser, token }, 201);
      }

      // Connexion
      if (path === "/api/auth/login" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const phone = String(body.phone || "").trim();
        const password = String(body.password || "");
        const passHash = await sha256(password);

        const user = await q1(env, "SELECT * FROM users WHERE phone=? AND password_hash=?", phone, passHash);
        if (!user) {
          return jsonRes({ error: "Identifiants invalides." }, 401);
        }

        const token = user.token || `${crypto.randomUUID()}-${crypto.randomUUID()}`;
        if (!user.token) {
          await runSql(env, "UPDATE users SET token=? WHERE id=?", token, user.id);
        }
        delete user.password_hash;
        user.token = token;

        return jsonRes({ user, token });
      }

      // Authentification par Bearer Token
      const authHeader = req.headers.get("Authorization") || "";
      const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const currentUser = bearerToken ? await q1(env, "SELECT * FROM users WHERE token=?", bearerToken) : null;

      if (path.startsWith("/api/") && !currentUser) {
        return jsonRes({ error: "Non autorisé." }, 401);
      }

      // Profil & données utilisateur
      if (path === "/api/me" && req.method === "GET") {
        delete currentUser.password_hash;
        const [cycles, deposits, withdrawals, referrals] = await Promise.all([
          qAll(env, "SELECT * FROM cycles WHERE user_id=? ORDER BY created_at DESC", currentUser.id),
          qAll(env, "SELECT * FROM deposits WHERE user_id=? ORDER BY id DESC LIMIT 25", currentUser.id),
          qAll(env, "SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 25", currentUser.id),
          qAll(
            env,
            "SELECT id, full_name, phone, country, created_at FROM users WHERE referred_by=? ORDER BY id DESC",
            currentUser.invite_code
          ),
        ]);
        return jsonRes({ user: currentUser, cycles, deposits, withdrawals, referrals });
      }

      // Mise à jour du pays préféré
      if (path === "/api/profile/country" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const country = String(body.country || "BF").toUpperCase();
        await runSql(env, "UPDATE users SET country=? WHERE id=?", country, currentUser.id);
        return jsonRes({ ok: true, country });
      }

      // Création d'une session de dépôt (15 min)
      if (path === "/api/deposits/create" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const amount = Number(body.amount || 0);
        const operator = String(body.operator || "Orange Money").trim();
        const senderPhone = String(body.sender_phone || currentUser.phone).trim();

        if (!Number.isFinite(amount) || amount < MIN_DEPOSIT) {
          return jsonRes({ error: `Montant minimum : ${fmtMoney(MIN_DEPOSIT)} FCFA.` }, 400);
        }

        const merchantRow = await q1(
          env,
          "SELECT phone FROM merchant_numbers WHERE country=? AND active=1 LIMIT 1",
          currentUser.country || "BF"
        );
        const merchantPhone = merchantRow?.phone || DEFAULT_MERCHANT_PHONE;
        const sessionCode = randCode("DEP-", 6);
        const expiresAt = Date.now() + 15 * 60 * 1000;

        const ins = await runSql(
          env,
          `INSERT INTO deposits (session_code, user_id, amount, operator, sender_phone, merchant_phone, status, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
          sessionCode,
          currentUser.id,
          amount,
          operator,
          senderPhone,
          merchantPhone,
          expiresAt
        );

        return jsonRes({
          deposit: {
            id: ins.meta.last_row_id,
            session_code: sessionCode,
            amount,
            operator,
            sender_phone: senderPhone,
            merchant_phone: merchantPhone,
            status: "pending",
            expires_at: expiresAt,
          },
        });
      }

      // Soumission de la référence SMS -> envoi à l'admin Telegram
      if (path === "/api/deposits/submit-ref" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const sessionCode = String(body.session_code || "").trim();
        const smsRef = String(body.sms_ref || "").trim().toUpperCase();

        if (!sessionCode || !smsRef) {
          return jsonRes({ error: "Code de session et référence SMS requis." }, 400);
        }

        const dep = await q1(env, "SELECT * FROM deposits WHERE session_code=? AND user_id=?", sessionCode, currentUser.id);
        if (!dep) {
          return jsonRes({ error: "Session de dépôt introuvable." }, 404);
        }

        if (Date.now() > Number(dep.expires_at)) {
          await runSql(env, "UPDATE deposits SET status='expired' WHERE id=?", dep.id);
          return jsonRes({ error: "Session expirée (15 min dépassées)." }, 400);
        }

        const duplicate = await q1(env, "SELECT id FROM deposits WHERE sms_ref=? AND id!=?", smsRef, dep.id);
        if (duplicate) {
          return jsonRes({ error: "Cette référence SMS a déjà été utilisée." }, 409);
        }

        await runSql(env, "UPDATE deposits SET sms_ref=?, status='awaiting_admin' WHERE id=?", smsRef, dep.id);

        await notifyAdmin(
          env,
          `📥 <b>DÉPÔT</b> <code>${sessionCode}</code>\n` +
            `• ${currentUser.full_name} (${currentUser.phone}) | Parrain: ${currentUser.referred_by || "Aucun"} | ${currentUser.country}\n` +
            `• <b>${fmtMoney(dep.amount)} FCFA</b> (${dep.operator})\n` +
            `• ${dep.sender_phone} → ${dep.merchant_phone}\n` +
            `• Réf: <code>${smsRef}</code>`,
          [
            [
              { text: "✅ Valider", callback_data: `dep_approve:${dep.id}` },
              { text: "❌ Refuser", callback_data: `dep_reject:${dep.id}` },
            ],
            [
              { text: "👤 Infos Membre", callback_data: `user_info:${currentUser.id}` },
            ],
          ]
        );

        return jsonRes({ ok: true, status: "awaiting_admin", message: "Référence envoyée. Validation en cours." });
      }

      // Création d'un retrait
      if (path === "/api/withdrawals/create" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const gross = Number(body.amount || 0);
        const operator = String(body.operator || "Orange Money").trim();
        const destPhone = String(body.phone || currentUser.phone).trim();

        if (!Number.isFinite(gross) || gross < MIN_WITHDRAWAL) {
          return jsonRes({ error: `Montant minimum de retrait : ${fmtMoney(MIN_WITHDRAWAL)} FCFA.` }, 400);
        }
        if (Number(currentUser.withdrawable || 0) < gross) {
          return jsonRes({ error: "Solde retirable insuffisant." }, 400);
        }

        const feeRate = isPassActive(currentUser) ? 5 : 10;
        const net = Math.round(gross * (1 - feeRate / 100));
        const refCode = randCode("RET-", 6);

        await runSql(env, "UPDATE users SET withdrawable=withdrawable-? WHERE id=?", gross, currentUser.id);
        const ins = await runSql(
          env,
          `INSERT INTO withdrawals (ref_code, user_id, gross_amount, fee_rate, net_amount, operator, phone, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
          refCode,
          currentUser.id,
          gross,
          feeRate,
          net,
          operator,
          destPhone
        );
        const wdId = ins.meta.last_row_id;

        await notifyAdmin(
          env,
          `📤 <b>RETRAIT</b> <code>${refCode}</code>\n` +
            `• ${currentUser.full_name} (${currentUser.phone}) | ${currentUser.country}\n` +
            `• Brut: <b>${fmtMoney(gross)} FCFA</b> | Frais (${feeRate}%) → Net: <b>${fmtMoney(net)} FCFA</b>\n` +
            `• ${operator} → <code>${destPhone}</code>`,
          [
            [
              { text: "✅ Confirmer", callback_data: `wd_approve:${wdId}` },
              { text: "❌ Refuser", callback_data: `wd_reject:${wdId}` },
            ],
            [
              { text: "👤 Infos Membre", callback_data: `user_info:${currentUser.id}` },
            ],
          ]
        );

        return jsonRes({
          withdrawal: {
            id: wdId,
            ref_code: refCode,
            gross_amount: gross,
            fee_rate: feeRate,
            net_amount: net,
            operator,
            phone: destPhone,
            status: "pending",
          },
        });
      }

      // Activation d'un pôle / cycle
      if (path === "/api/cycles/invest" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const invested = Number(b.invested || 0);
        const stepsTotal = Math.max(1, Number(b.steps_total || 3));
        const stepLabel = String(b.step_label || "jours");
        const stepMs = Number(b.step_interval_ms) > 0 ? Number(b.step_interval_ms) : getStepDurationMs(stepLabel);
        const now = Date.now();

        if (!Number.isFinite(invested) || invested < MIN_INVESTMENT) {
          return jsonRes({ error: `Montant minimum : ${fmtMoney(MIN_INVESTMENT)} FCFA.` }, 400);
        }
        if (Number(currentUser.withdrawable || 0) < invested) {
          return jsonRes({ error: "Solde retirable insuffisant. Veuillez effectuer un dépôt." }, 400);
        }

        await runSql(
          env,
          "UPDATE users SET withdrawable=withdrawable-?, activated_count=activated_count+1 WHERE id=?",
          invested,
          currentUser.id
        );

        const uid = "CYC-" + crypto.randomUUID().slice(0, 8).toUpperCase();
        const cycleName = String(b.name || "Pôle Opus");
        await runSql(
          env,
          `INSERT INTO cycles (uid, user_id, product_id, name, category_label, invested, steps_done, steps_total, step_label, base_claim_amount, maturity_bonus, is_trial, started_at, last_claimed_at, next_claim_at, ends_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          uid,
          currentUser.id,
          String(b.product_id || "pole-1"),
          cycleName,
          String(b.category_label || "Pôle Opus"),
          invested,
          stepsTotal,
          stepLabel,
          Number(b.base_claim_amount || 0),
          Number(b.maturity_bonus || 0),
          now,
          now,
          now + stepMs,
          now + stepsTotal * stepMs
        );

        await notifyAdmin(
          env,
          `⚡ <b>NOUVEAU CYCLE</b> <code>${uid}</code>\n• ${currentUser.full_name} (${currentUser.phone})\n• Pôle: <b>${cycleName}</b> | Mise: <b>${fmtMoney(invested)} FCFA</b>`
        );

        return jsonRes({ ok: true, cycle_uid: uid, next_claim_at: now + stepMs, ends_at: now + stepsTotal * stepMs });
      }

      // Réclamation d'un palier / versement de cycle
      if (path === "/api/cycles/claim" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const uid = String(body.uid || "");
        const cycle = await q1(env, "SELECT * FROM cycles WHERE uid=? AND user_id=?", uid, currentUser.id);
        if (!cycle) {
          return jsonRes({ error: "Cycle introuvable." }, 404);
        }

        const stepsDone = Number(cycle.steps_done || 0);
        const stepsTotal = Number(cycle.steps_total || 1);
        if (stepsDone >= stepsTotal) {
          return jsonRes({ error: "Cycle déjà terminé." }, 400);
        }

        const now = Date.now();
        const stepMs = Number(cycle.step_interval_ms) > 0 ? Number(cycle.step_interval_ms) : getStepDurationMs(cycle.step_label);
        const baseTime = Number(cycle.last_claimed_at || cycle.created_at || now);
        const unlockAt = Number(cycle.next_claim_at || baseTime + stepMs);

        if (now < unlockAt) {
          const remainingMs = unlockAt - now;
          const remainingHours = Math.ceil(remainingMs / (1000 * 60 * 60));
          const remainingMinutes = Math.ceil(remainingMs / (1000 * 60));
          return jsonRes(
            {
              error:
                remainingHours >= 1
                  ? `Patientez encore environ ${remainingHours} h avant de récupérer ce versement.`
                  : `Patientez encore ${remainingMinutes} min avant de récupérer ce versement.`,
              remaining_ms: remainingMs,
              unlock_at: unlockAt,
            },
            400
          );
        }

        const today = new Date(now).toISOString().slice(0, 10);
        const nextStep = stepsDone + 1;
        const nextUnlockAt = nextStep < stepsTotal ? now + stepMs : null;
        const reward =
          Number(cycle.base_claim_amount || 0) +
          (nextStep === stepsTotal ? Number(cycle.maturity_bonus || 0) + Number(cycle.invested || 0) : 0);

        await runSql(
          env,
          "UPDATE cycles SET steps_done=?, last_claimed_date=?, last_claimed_at=?, next_claim_at=? WHERE uid=?",
          nextStep,
          today,
          now,
          nextUnlockAt,
          cycle.uid
        );
        await runSql(env, "UPDATE users SET withdrawable=withdrawable+? WHERE id=?", reward, currentUser.id);

        return jsonRes({ ok: true, reward, steps_done: nextStep, next_claim_at: nextUnlockAt });
      }

      // Achat Opus Pass (30 jours)
      if (path === "/api/pass/buy" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        const passName = String(body.pass_name || "Opus Pass");
        const cost = Number(body.price || 5000);
        const days = Number(body.days || 30);

        if (Number(currentUser.withdrawable || 0) < cost) {
          return jsonRes({ error: "Solde retirable insuffisant pour ce Pass." }, 400);
        }

        const expiresAt = new Date(Date.now() + days * 86400000).toISOString();
        await runSql(
          env,
          "UPDATE users SET withdrawable=withdrawable-?, active_pass=?, pass_expires_at=? WHERE id=?",
          cost,
          passName,
          expiresAt,
          currentUser.id
        );

        await notifyAdmin(
          env,
          `⭐ <b>OPUS PASS ACTIVÉ</b>\n• ${currentUser.full_name} (${currentUser.phone}) | ${passName} (${fmtMoney(cost)} FCFA)`
        );

        return jsonRes({ ok: true, active_pass: passName, pass_expires_at: expiresAt });
      }

      return path.startsWith("/api/")
        ? jsonRes({ error: "Route introuvable" }, 404)
        : jsonRes({ status: "online", service: "Opus International Group API" });
    } catch (err) {
      console.error("[WORKER] Erreur:", err?.stack || err);
      return jsonRes({ error: err?.message || "Erreur interne du serveur" }, 500);
    }
  },
};

async function handleTelegramUpdate(update, env) {
  // 1. Boutons inline
  if (update?.callback_query?.data) {
    const cb = update.callback_query;
    const [action, rawId] = String(cb.data).split(":");
    const id = Number(rawId);
    const chatId = cb.message?.chat?.id;
    const messageId = cb.message?.message_id;
    const originalText = cb.message?.text || "";

    const answer = (text, showAlert = false) =>
      tgApi(env, "answerCallbackQuery", { callback_query_id: cb.id, text, show_alert: showAlert });

    const updateMessage = async (suffix) => {
      if (!chatId || !messageId) return;
      await tgApi(env, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: originalText + suffix,
        reply_markup: { inline_keyboard: [] },
      });
    };

    if (!Number.isInteger(id) || id <= 0) {
      await answer("Identifiant invalide.");
      return;
    }

    if (action === "user_info") {
      const targetUser = await q1(
        env,
        `SELECT id, full_name, phone, country, invite_code, referred_by, withdrawable, bonus, activated_count, active_pass
         FROM users WHERE id=?`,
        id
      );
      if (!targetUser) {
        await answer("Membre introuvable.");
        return;
      }
      await answer(
        `${targetUser.full_name} | Solde: ${fmtMoney(targetUser.withdrawable)} F | Pass: ${targetUser.active_pass || "Non"}`,
        true
      );
      return;
    }

    if (action === "dep_approve" || action === "dep_reject") {
      const dep = await q1(env, "SELECT * FROM deposits WHERE id=?", id);
      if (!dep) {
        await answer("Dépôt introuvable.");
        return;
      }
      if (dep.status === "approved" || dep.status === "rejected") {
        await answer("Déjà traité.");
        return;
      }

      if (action === "dep_approve") {
        await runSql(env, "UPDATE deposits SET status='approved' WHERE id=?", id);
        await runSql(env, "UPDATE users SET withdrawable=withdrawable+? WHERE id=?", dep.amount, dep.user_id);

        let refNote = "";
        const approvedRow = await q1(
          env,
          "SELECT COUNT(*) AS cnt FROM deposits WHERE user_id=? AND status='approved'",
          dep.user_id
        );
        if (Number(approvedRow?.cnt || 0) === 1) {
          const buyer = await q1(env, "SELECT referred_by FROM users WHERE id=?", dep.user_id);
          const sponsor = buyer?.referred_by
            ? await q1(env, "SELECT id, full_name FROM users WHERE invite_code=?", buyer.referred_by)
            : null;
          if (sponsor) {
            await runSql(
              env,
              "UPDATE users SET withdrawable=withdrawable+?, activated_count=activated_count+1 WHERE id=?",
              REFERRAL_BONUS,
              sponsor.id
            );
            refNote = `\n🎁 Parrainage : +${fmtMoney(REFERRAL_BONUS)} FCFA crédités à ${sponsor.full_name}.`;
          }
        }

        await updateMessage(`\n\n✅ VALIDÉ (+${fmtMoney(dep.amount)} FCFA)${refNote}`);
        await answer("Dépôt validé !");
        return;
      }

      await runSql(env, "UPDATE deposits SET status='rejected' WHERE id=?", id);
      await updateMessage("\n\n❌ REFUSÉ");
      await answer("Dépôt refusé.");
      return;
    }

    if (action === "wd_approve" || action === "wd_reject") {
      const wd = await q1(env, "SELECT * FROM withdrawals WHERE id=?", id);
      if (!wd) {
        await answer("Retrait introuvable.");
        return;
      }
      if (wd.status === "approved" || wd.status === "rejected") {
        await answer("Déjà traité.");
        return;
      }

      if (action === "wd_approve") {
        await runSql(env, "UPDATE withdrawals SET status='approved' WHERE id=?", id);
        await updateMessage("\n\n✅ PAIEMENT CONFIRMÉ");
        await answer("Retrait confirmé.");
        return;
      }

      await runSql(env, "UPDATE withdrawals SET status='rejected' WHERE id=?", id);
      await runSql(env, "UPDATE users SET withdrawable=withdrawable+? WHERE id=?", wd.gross_amount, wd.user_id);
      await updateMessage("\n\n❌ REFUSÉ & REMBOURSÉ");
      await answer("Retrait refusé et remboursé.");
      return;
    }
  }

  // 2. Commandes Bot Telegram
  const msg = update?.message;
  if (!msg?.chat?.id || !msg?.text) return;

  const chatId = msg.chat.id;
  const rawText = String(msg.text).trim();
  const parts = rawText.split(/\s+/);
  const cmd = parts[0].toLowerCase().split("@")[0];
  const arg = parts.slice(1).join(" ").trim();
  const adminId = String(env.ADMIN_TELEGRAM_ID || "").trim();
  const isAdmin = adminId && String(chatId) === adminId;

  if (cmd === "/start" || cmd === "/aide" || cmd === "/help") {
    if (isAdmin) {
      await syncBotCommands(env);
    }
    await tgApi(env, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text:
        `⚡ <b>OPUS INTERNATIONAL GROUP — BOT</b>\n\n` +
        `Votre ID Chat : <code>${chatId}</code>\n` +
        `Canal officiel : https://t.me/Opus_international_group\n` +
        `Support : https://t.me/Opus_suppor\n\n` +
        (isAdmin
          ? `<b>Commandes Admin :</b>\n` +
            `• /stats — Statistiques globales\n` +
            `• /depots — Dépôts en attente\n` +
            `• /retraits — Retraits en attente\n` +
            `• /user &lt;tél ou code&gt; — Rechercher un membre`
          : `Utilisez les liens officiels pour rejoindre le canal ou contacter le support.`),
    });
    return;
  }

  if (!isAdmin) {
    await tgApi(env, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text:
        `Bonjour 👋 Retrouvez nos annonces sur <b>@Opus_international_group</b> ou contactez notre service clients sur <b>@Opus_suppor</b>.`,
    });
    return;
  }

  if (cmd === "/stats") {
    const [uRow, depPending, wdPending, depApproved, activeCyclesRow] = await Promise.all([
      q1(env, "SELECT COUNT(*) AS cnt FROM users"),
      q1(env, "SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total FROM deposits WHERE status='awaiting_admin'"),
      q1(env, "SELECT COUNT(*) AS cnt, COALESCE(SUM(net_amount), 0) AS total FROM withdrawals WHERE status='pending'"),
      q1(env, "SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total FROM deposits WHERE status='approved'"),
      q1(env, "SELECT COUNT(*) AS cnt FROM cycles WHERE steps_done < steps_total"),
    ]);

    await tgApi(env, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text:
        `📊 <b>STATISTIQUES OPUS</b>\n` +
        `• Membres inscrits : <b>${uRow?.cnt || 0}</b>\n` +
        `• Cycles actifs : <b>${activeCyclesRow?.cnt || 0}</b>\n` +
        `• Dépôts validés : <b>${depApproved?.cnt || 0}</b> (${fmtMoney(depApproved?.total)} FCFA)\n` +
        `• Dépôts en attente : <b>${depPending?.cnt || 0}</b> (${fmtMoney(depPending?.total)} FCFA)\n` +
        `• Retraits en attente : <b>${wdPending?.cnt || 0}</b> (${fmtMoney(wdPending?.total)} FCFA)`,
    });
    return;
  }

  if (cmd === "/depots") {
    const pendingDeps = await qAll(
      env,
      `SELECT d.id, d.session_code, d.amount, d.operator, d.sms_ref, u.full_name, u.phone
       FROM deposits d JOIN users u ON u.id = d.user_id
       WHERE d.status='awaiting_admin' ORDER BY d.id DESC LIMIT 5`
    );
    if (!pendingDeps.length) {
      await tgApi(env, "sendMessage", { chat_id: chatId, text: "Aucun dépôt en attente de validation." });
      return;
    }
    for (const d of pendingDeps) {
      await tgApi(env, "sendMessage", {
        chat_id: chatId,
        parse_mode: "HTML",
        text: `⏳ <b>DÉPÔT</b> <code>${d.session_code}</code>\n• ${d.full_name} (${d.phone})\n• <b>${fmtMoney(d.amount)} FCFA</b> (${d.operator}) | Réf: <code>${d.sms_ref || "-"}</code>`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Valider", callback_data: `dep_approve:${d.id}` },
              { text: "❌ Refuser", callback_data: `dep_reject:${d.id}` },
            ],
          ],
        },
      });
    }
    return;
  }

  if (cmd === "/retraits") {
    const pendingWds = await qAll(
      env,
      `SELECT w.id, w.ref_code, w.gross_amount, w.net_amount, w.operator, w.phone, u.full_name
       FROM withdrawals w JOIN users u ON u.id = w.user_id
       WHERE w.status='pending' ORDER BY w.id DESC LIMIT 5`
    );
    if (!pendingWds.length) {
      await tgApi(env, "sendMessage", { chat_id: chatId, text: "Aucun retrait en attente de confirmation." });
      return;
    }
    for (const w of pendingWds) {
      await tgApi(env, "sendMessage", {
        chat_id: chatId,
        parse_mode: "HTML",
        text: `⏳ <b>RETRAIT</b> <code>${w.ref_code}</code>\n• ${w.full_name}\n• Brut: <b>${fmtMoney(w.gross_amount)} FCFA</b> → Net: <b>${fmtMoney(w.net_amount)} FCFA</b>\n• ${w.operator} → <code>${w.phone}</code>`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Confirmer", callback_data: `wd_approve:${w.id}` },
              { text: "❌ Refuser", callback_data: `wd_reject:${w.id}` },
            ],
          ],
        },
      });
    }
    return;
  }

  if (cmd === "/user") {
    if (!arg) {
      await tgApi(env, "sendMessage", {
        chat_id: chatId,
        parse_mode: "HTML",
        text: "Usage : <code>/user +22670123456</code> ou <code>/user OPUSXXXXXX</code>",
      });
      return;
    }
    const found = await q1(
      env,
      `SELECT id, full_name, phone, country, invite_code, referred_by, withdrawable, bonus, activated_count, active_pass
       FROM users WHERE phone LIKE ? OR UPPER(invite_code)=?`,
      `%${arg}%`,
      arg.toUpperCase()
    );
    if (!found) {
      await tgApi(env, "sendMessage", { chat_id: chatId, text: "Aucun membre trouvé." });
      return;
    }
    await tgApi(env, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text:
        `👤 <b>${found.full_name}</b> (#${found.id})\n` +
        `• Tél: <code>${found.phone}</code> (${found.country})\n` +
        `• Code: <code>${found.invite_code}</code> | Parrain: <code>${found.referred_by || "Aucun"}</code>\n` +
        `• Solde retirable: <b>${fmtMoney(found.withdrawable)} FCFA</b> | Prime: ${fmtMoney(found.bonus)} FCFA\n` +
        `• Parrainages validés: <b>${found.activated_count || 0}</b> | Pass: <b>${found.active_pass || "Aucun"}</b>`,
    });
  }
}
