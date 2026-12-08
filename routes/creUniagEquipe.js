// routes/creUniagEquipe.js
// ============================================================================
// UNIAG (CRE / SEEDF) — Equipe de Servidores & Carteiras de Escolas
// Montado DENTRO de /api/cre (autenticarToken + verificarRegional já aplicados).
// Todas as rotas são exclusivas da Chefia da UNIAG (exigirChefiaUniag).
//
//   GET    /uniag/equipe                         → equipe + carteiras + resumo de cobertura
//   GET    /uniag/equipe/escolas                 → escolas da Regional (responsável + pagamento)
//   POST   /uniag/equipe                         → pré-cadastra servidor(a) + convite por e-mail
//   POST   /uniag/equipe/:id/reenviar-convite    → novo link (invalida o anterior)
//   POST   /uniag/equipe/:id/desligar            → desliga servidor(a) e libera a carteira
//   PUT    /uniag/equipe/:id/carteira            → grava carteira completa (diff transacional)
// ============================================================================

import express from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import nodemailer from "nodemailer";
import pool from "../db.js";
import { exigirChefiaUniag } from "../middleware/verificarRegional.js";
import {
  ensureCreUniagSchema,
  carregarSituacaoPagamentoEscolas,
  carregarResponsaveisEscolas,
  registrarAuditoriaUniag,
  PERFIS_CRE,
} from "../services/creUniagService.js";

const router = express.Router();

const PERFIS_CRE_SQL = [...PERFIS_CRE].map((p) => `'${p}'`).join(", ");
const HORAS_VALIDADE_CONVITE = 72;

function sha256(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex");
}

function emailValido(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim());
}

function cpfValido(cpf) {
  const n = String(cpf || "").replace(/\D/g, "");
  if (n.length !== 11 || /^(\d)\1{10}$/.test(n)) return false;
  let s = 0;
  for (let i = 0; i < 9; i++) s += Number(n[i]) * (10 - i);
  let r = (s * 10) % 11;
  if (r === 10) r = 0;
  if (r !== Number(n[9])) return false;
  s = 0;
  for (let i = 0; i < 10; i++) s += Number(n[i]) * (11 - i);
  r = (s * 10) % 11;
  if (r === 10) r = 0;
  return r === Number(n[10]);
}

function mascararCpf(cpf) {
  const n = String(cpf || "").replace(/\D/g, "");
  if (n.length !== 11) return "";
  return `***.${n.slice(3, 6)}.${n.slice(6, 9)}-**`;
}

function linkAtivacao(token) {
  const base = String(process.env.FRONTEND_URL || "https://sistemaeducamelhor.com.br").replace(/\/+$/, "");
  return `${base}/ativar-diretor?token=${encodeURIComponent(token)}`;
}

async function obterConexao(db) {
  return typeof db.getConnection === "function" ? db.getConnection() : db;
}

function liberarConexao(db, conn) {
  if (conn && conn !== db && typeof conn.release === "function") conn.release();
}

async function gerarConvite(conn, usuarioId) {
  const token = crypto.randomBytes(32).toString("hex");
  const expiraEm = new Date(Date.now() + HORAS_VALIDADE_CONVITE * 3600 * 1000);
  await conn.query(
    "UPDATE usuarios_convites SET expira_em = NOW() WHERE usuario_id = ? AND usado_em IS NULL AND expira_em > NOW()",
    [usuarioId]
  );
  await conn.query(
    "INSERT INTO usuarios_convites (usuario_id, token_hash, expira_em) VALUES (?, ?, ?)",
    [usuarioId, sha256(token), expiraEm]
  );
  return { token, expiraEm };
}

async function enviarEmailConviteServidor({ nome, email, regionalNome, chefeNome, token }) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS) return false;
  const link = linkAtivacao(token);
  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: Number(SMTP_PORT),
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });
    await transporter.sendMail({
      from: `"Educa.Melhor" <${SMTP_USER}>`,
      to: email,
      subject: `Convite UNIAG — ${regionalNome}`,
      text: `Olá, ${nome}!\n\n${chefeNome} (Chefe da UNIAG — ${regionalNome}) cadastrou você para acompanhar as prestações de contas PDAF das escolas da sua carteira.\n\nAtive sua conta em até ${HORAS_VALIDADE_CONVITE}h:\n${link}\n\nEquipe Educa.Melhor`,
      html: `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:14px;border:1px solid #e2e8f0">
        <h2 style="color:#2e1065;margin:0 0 8px">Educa.Melhor • UNIAG ${regionalNome}</h2>
        <p style="color:#334155;font-size:14px;line-height:1.5">Olá, <strong>${nome}</strong>!</p>
        <p style="color:#475569;font-size:14px;line-height:1.5">
          <strong>${chefeNome}</strong>, Chefe da UNIAG, cadastrou você para acompanhar as prestações de contas PDAF das escolas da sua carteira.
        </p>
        <div style="margin:20px 0;text-align:center">
          <a href="${link}" style="display:inline-block;padding:12px 24px;background:#6d28d9;color:#ffffff;text-decoration:none;font-weight:700;border-radius:10px;font-size:14px">Ativar minha conta</a>
        </div>
        <p style="color:#64748b;font-size:12px;line-height:1.4">Link válido por ${HORAS_VALIDADE_CONVITE} horas. Na ativação, um código de segurança será enviado para este mesmo e-mail.</p>
      </div>`,
    });
    return true;
  } catch (err) {
    console.warn("[CRE_UNIAG][SMTP_CONVITE] Aviso:", err?.message);
    return false;
  }
}

const SQL_SITUACAO_CONTA = `
  CASE
    WHEN u.desligado_em IS NOT NULL THEN 'desligado'
    WHEN NOT EXISTS (
      SELECT 1 FROM usuarios_convites ucx WHERE ucx.usuario_id = u.id AND ucx.usado_em IS NOT NULL
    ) THEN 'pendente'
    WHEN u.ativo = 1 THEN 'ativo'
    ELSE 'bloqueado'
  END
`;

async function carregarServidorDaRegional(db, regionalId, servidorId) {
  const [[row]] = await db.query(
    `SELECT u.id, u.nome, u.email, u.perfil, u.cargo_regional, u.regional_id, u.desligado_em,
            ${SQL_SITUACAO_CONTA} AS situacao
       FROM usuarios u
      WHERE u.id = ? AND u.regional_id = ? AND u.perfil = 'servidor_regional'
      LIMIT 1`,
    [Number(servidorId), Number(regionalId)]
  );
  return row || null;
}

router.use("/uniag/equipe", exigirChefiaUniag, async (req, _res, next) => {
  try {
    await ensureCreUniagSchema(req.db || pool);
    next();
  } catch (err) {
    next(err);
  }
});

// ── 1) Equipe + carteiras + resumo de cobertura ─────────────────────────────
router.get("/uniag/equipe", async (req, res) => {
  const db = req.db || pool;
  const regionalId = Number(req.regional_id);
  try {
    const [servidores] = await db.query(
      `SELECT u.id, u.nome, u.email, u.cpf, u.perfil, u.cargo_regional, u.desligado_em,
              ${SQL_SITUACAO_CONTA} AS situacao,
              (SELECT MAX(uc.expira_em) FROM usuarios_convites uc
                WHERE uc.usuario_id = u.id AND uc.usado_em IS NULL) AS convite_expira_em
         FROM usuarios u
        WHERE u.regional_id = ?
          AND u.perfil = 'servidor_regional'
          AND u.desligado_em IS NULL
        ORDER BY u.nome ASC`,
      [regionalId]
    );

    const [carteiraRows] = await db.query(
      `SELECT c.servidor_id, c.escola_id
         FROM cre_uniag_carteira c
         JOIN escolas e ON e.id = c.escola_id AND e.regional_id = c.regional_id
        WHERE c.regional_id = ? AND c.ativo = 1`,
      [regionalId]
    );
    const carteiraPorServidor = new Map();
    for (const r of carteiraRows || []) {
      const sid = Number(r.servidor_id);
      if (!carteiraPorServidor.has(sid)) carteiraPorServidor.set(sid, []);
      carteiraPorServidor.get(sid).push(Number(r.escola_id));
    }

    const [[totEscolas]] = await db.query(
      `SELECT COUNT(*) AS total
         FROM escolas e
        WHERE e.regional_id = ?
          AND COALESCE(e.eh_uex_regional, 0) = 0
          AND COALESCE(LOWER(e.status), 'ativa') <> 'cancelada'`,
      [regionalId]
    );

    const agora = Date.now();
    const chefeId = Number(req.cre_usuario.id);
    const membros = [
      {
        id: chefeId,
        nome: req.cre_usuario.nome,
        eh_chefe: true,
        situacao: "ativo",
        email: null,
        cpf_mascarado: null,
        convite_expira_em: null,
        convite_expirado: false,
        escola_ids: carteiraPorServidor.get(chefeId) || [],
      },
      ...(servidores || []).map((s) => ({
        id: Number(s.id),
        nome: s.nome,
        eh_chefe: false,
        situacao: s.situacao,
        email: s.email,
        cpf_mascarado: mascararCpf(s.cpf),
        convite_expira_em: s.convite_expira_em,
        convite_expirado:
          s.situacao === "pendente" &&
          (!s.convite_expira_em || new Date(s.convite_expira_em).getTime() < agora),
        escola_ids: carteiraPorServidor.get(Number(s.id)) || [],
      })),
    ];

    const totalAtribuidas = (carteiraRows || []).length;
    return res.json({
      ok: true,
      membros,
      resumo: {
        total_escolas: Number(totEscolas?.total || 0),
        atribuidas: totalAtribuidas,
        sem_responsavel: Math.max(0, Number(totEscolas?.total || 0) - totalAtribuidas),
        total_servidores: (servidores || []).length,
      },
    });
  } catch (err) {
    console.error("[CRE_UNIAG][GET /uniag/equipe]", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar a equipe da UNIAG." });
  }
});

// ── 2) Escolas da Regional com responsável atual e situação de pagamento ────
router.get("/uniag/equipe/escolas", async (req, res) => {
  const db = req.db || pool;
  const regionalId = Number(req.regional_id);
  try {
    const [escolasRows] = await db.query(
      `SELECT e.id, e.nome, e.apelido, e.cidade
         FROM escolas e
        WHERE e.regional_id = ?
          AND COALESCE(e.eh_uex_regional, 0) = 0
          AND COALESCE(LOWER(e.status), 'ativa') <> 'cancelada'
        ORDER BY e.apelido ASC, e.nome ASC`,
      [regionalId]
    );
    const ids = (escolasRows || []).map((e) => Number(e.id));
    const [pagamentos, responsaveis] = await Promise.all([
      carregarSituacaoPagamentoEscolas(db, ids),
      carregarResponsaveisEscolas(db, regionalId),
    ]);

    const escolas = (escolasRows || []).map((e) => {
      const eid = Number(e.id);
      const pag = pagamentos.get(eid) || { situacao: "SEM_CONTRATO", liberado_uniag: false };
      const resp = responsaveis.get(eid) || null;
      return {
        id: eid,
        nome: e.nome,
        apelido: e.apelido || e.nome,
        cidade: e.cidade || null,
        situacao_pagamento: pag.situacao,
        liberado_uniag: Boolean(pag.liberado_uniag),
        cobertura_fim: pag.cobertura_fim || null,
        responsavel_id: resp?.servidor_id || null,
        responsavel_nome: resp?.servidor_nome || null,
      };
    });

    return res.json({ ok: true, escolas });
  } catch (err) {
    console.error("[CRE_UNIAG][GET /uniag/equipe/escolas]", err);
    return res.status(500).json({ ok: false, message: "Erro ao carregar as escolas da Regional." });
  }
});

// ── 3) Pré-cadastrar servidor(a) + convite ──────────────────────────────────
router.post("/uniag/equipe", async (req, res) => {
  const db = req.db || pool;
  const regionalId = Number(req.regional_id);
  const nome = String(req.body?.nome || "").trim().toUpperCase();
  const cpf = String(req.body?.cpf || "").replace(/\D/g, "");
  const email = String(req.body?.email || "").trim().toLowerCase();

  if (nome.length < 5) return res.status(400).json({ ok: false, message: "Informe o nome completo do(a) servidor(a)." });
  if (!cpfValido(cpf)) return res.status(400).json({ ok: false, message: "CPF inválido. Verifique os dígitos informados." });
  if (!emailValido(email)) {
    return res.status(400).json({ ok: false, message: "Informe um e-mail válido. O convite de ativação fica vinculado a ele." });
  }

  let conn = null;
  try {
    conn = await obterConexao(db);
    await conn.query("START TRANSACTION");

    const [[reg]] = await conn.query(
      "SELECT id, nome, apelido, status FROM regionais WHERE id = ? LIMIT 1 FOR UPDATE",
      [regionalId]
    );
    if (!reg || String(reg.status || "ativa").toLowerCase() !== "ativa") {
      await conn.query("ROLLBACK");
      return res.status(403).json({ ok: false, message: "Regional inativa." });
    }

    const [emailEmUso] = await conn.query(
      `SELECT u.id, u.nome FROM usuarios u
        WHERE LOWER(u.email) = ? AND u.perfil IN (${PERFIS_CRE_SQL}) AND u.desligado_em IS NULL
        LIMIT 1`,
      [email]
    );
    if (emailEmUso.length) {
      await conn.query("ROLLBACK");
      return res.status(409).json({ ok: false, message: `Este e-mail já pertence a ${emailEmUso[0].nome} em uma Regional.` });
    }

    const [cpfEmUso] = await conn.query(
      `SELECT u.id, u.nome FROM usuarios u
        WHERE REPLACE(REPLACE(u.cpf, '.', ''), '-', '') = ?
          AND u.perfil IN (${PERFIS_CRE_SQL}) AND u.desligado_em IS NULL
        LIMIT 1`,
      [cpf]
    );
    if (cpfEmUso.length) {
      await conn.query("ROLLBACK");
      return res.status(409).json({ ok: false, message: `Este CPF já está cadastrado em uma Regional (${cpfEmUso[0].nome}).` });
    }

    const senhaProvisoriaHash = await bcrypt.hash(crypto.randomUUID(), 10);
    const [ins] = await conn.query(
      `INSERT INTO usuarios (cpf, nome, email, senha_hash, ativo, perfil, escola_id, regional_id, cargo_regional)
       VALUES (?, ?, ?, ?, 0, 'servidor_regional', 0, ?, 'servidor_uniag')`,
      [cpf, nome, email, senhaProvisoriaHash, regionalId]
    );
    const servidorId = ins.insertId;
    const { token, expiraEm } = await gerarConvite(conn, servidorId);
    await conn.query("COMMIT");

    const regionalNome = reg.apelido || reg.nome;
    const emailEnviado = await enviarEmailConviteServidor({
      nome,
      email,
      regionalNome,
      chefeNome: req.cre_usuario.nome,
      token,
    });

    await registrarAuditoriaUniag(db, req, "servidor.pre_cadastrar", servidorId, { nome, email, email_enviado: emailEnviado });

    return res.status(201).json({
      ok: true,
      servidor_id: servidorId,
      nome,
      email,
      email_enviado: emailEnviado,
      link_ativacao: linkAtivacao(token),
      expira_em: expiraEm,
      message: emailEnviado
        ? `Convite enviado para ${email}.`
        : "Servidor(a) cadastrado(a). O e-mail não pôde ser enviado: copie o link e envie manualmente.",
    });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[CRE_UNIAG][POST /uniag/equipe]", err);
    if (err?.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        ok: false,
        message: "CPF ou e-mail já cadastrado no sistema em outro vínculo. Use outro e-mail ou contate o suporte.",
      });
    }
    return res.status(500).json({ ok: false, message: "Erro ao cadastrar servidor(a)." });
  } finally {
    liberarConexao(db, conn);
  }
});

// ── 4) Reenviar convite (apenas contas pendentes) ───────────────────────────
router.post("/uniag/equipe/:id/reenviar-convite", async (req, res) => {
  const db = req.db || pool;
  const regionalId = Number(req.regional_id);
  try {
    const servidor = await carregarServidorDaRegional(db, regionalId, req.params.id);
    if (!servidor) return res.status(404).json({ ok: false, message: "Servidor(a) não encontrado(a) nesta Regional." });
    if (servidor.situacao !== "pendente") {
      return res.status(409).json({
        ok: false,
        message: servidor.situacao === "desligado"
          ? "Este(a) servidor(a) foi desligado(a). Cadastre novamente."
          : "Esta conta já foi ativada. Não é necessário novo convite.",
      });
    }

    const { token, expiraEm } = await gerarConvite(db, servidor.id);
    const [[reg]] = await db.query("SELECT nome, apelido FROM regionais WHERE id = ? LIMIT 1", [regionalId]);
    const emailEnviado = await enviarEmailConviteServidor({
      nome: servidor.nome,
      email: servidor.email,
      regionalNome: reg?.apelido || reg?.nome || "CRE",
      chefeNome: req.cre_usuario.nome,
      token,
    });

    await registrarAuditoriaUniag(db, req, "servidor.reenviar_convite", servidor.id, { email_enviado: emailEnviado });

    return res.json({
      ok: true,
      email_enviado: emailEnviado,
      link_ativacao: linkAtivacao(token),
      expira_em: expiraEm,
      message: emailEnviado ? `Novo convite enviado para ${servidor.email}.` : "Novo link gerado. Copie e envie manualmente.",
    });
  } catch (err) {
    console.error("[CRE_UNIAG][REENVIAR CONVITE]", err);
    return res.status(500).json({ ok: false, message: "Erro ao gerar novo convite." });
  }
});

// ── 5) Desligar servidor(a): bloqueia acesso (401 imediato) e libera a carteira ──
router.post("/uniag/equipe/:id/desligar", async (req, res) => {
  const db = req.db || pool;
  const regionalId = Number(req.regional_id);
  let conn = null;
  try {
    const servidor = await carregarServidorDaRegional(db, regionalId, req.params.id);
    if (!servidor) return res.status(404).json({ ok: false, message: "Servidor(a) não encontrado(a) nesta Regional." });
    if (servidor.situacao === "desligado") {
      return res.status(409).json({ ok: false, message: "Este(a) servidor(a) já está desligado(a)." });
    }

    conn = await obterConexao(db);
    await conn.query("START TRANSACTION");
    await conn.query(
      "UPDATE usuarios SET ativo = 0, desligado_em = NOW() WHERE id = ? AND regional_id = ? AND perfil = 'servidor_regional'",
      [servidor.id, regionalId]
    );
    await conn.query(
      "UPDATE usuarios_convites SET expira_em = NOW() WHERE usuario_id = ? AND usado_em IS NULL",
      [servidor.id]
    );
    const [enc] = await conn.query(
      `UPDATE cre_uniag_carteira
          SET ativo = 0, encerrado_em = NOW(), encerrado_por = ?
        WHERE regional_id = ? AND servidor_id = ? AND ativo = 1`,
      [req.cre_usuario.id, regionalId, servidor.id]
    );
    try {
      await conn.query("DELETE FROM dispositivos_confiados WHERE usuario_id = ?", [servidor.id]);
    } catch {}
    await conn.query("COMMIT");

    await registrarAuditoriaUniag(db, req, "servidor.desligar", servidor.id, {
      nome: servidor.nome,
      escolas_liberadas: Number(enc?.affectedRows || 0),
    });

    return res.json({
      ok: true,
      escolas_liberadas: Number(enc?.affectedRows || 0),
      message: `${servidor.nome} foi desligado(a). ${Number(enc?.affectedRows || 0)} escola(s) voltaram para "sem responsável".`,
    });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[CRE_UNIAG][DESLIGAR]", err);
    return res.status(500).json({ ok: false, message: "Erro ao desligar servidor(a)." });
  } finally {
    liberarConexao(db, conn);
  }
});

// ── 6) Gravar carteira completa de um membro (servidor(a) ou a própria Chefe) ──
// body: { escola_ids: number[], transferir: boolean }
router.put("/uniag/equipe/:id/carteira", async (req, res) => {
  const db = req.db || pool;
  const regionalId = Number(req.regional_id);
  const membroId = Number(req.params.id);
  const chefeId = Number(req.cre_usuario.id);
  const transferir = req.body?.transferir === true;
  const escolaIds = [
    ...new Set((Array.isArray(req.body?.escola_ids) ? req.body.escola_ids : []).map(Number).filter((n) => n > 0)),
  ];

  if (!membroId) return res.status(400).json({ ok: false, message: "Membro da equipe inválido." });

  let conn = null;
  try {
    let membroNome = req.cre_usuario.nome;
    if (membroId !== chefeId) {
      const servidor = await carregarServidorDaRegional(db, regionalId, membroId);
      if (!servidor || servidor.situacao === "desligado") {
        return res.status(404).json({ ok: false, message: "Servidor(a) não encontrado(a) ou desligado(a)." });
      }
      membroNome = servidor.nome;
    }

    if (escolaIds.length > 0) {
      const ph = escolaIds.map(() => "?").join(", ");
      const [validas] = await db.query(
        `SELECT id FROM escolas
          WHERE id IN (${ph}) AND regional_id = ?
            AND COALESCE(eh_uex_regional, 0) = 0
            AND COALESCE(LOWER(status), 'ativa') <> 'cancelada'`,
        [...escolaIds, regionalId]
      );
      if ((validas || []).length !== escolaIds.length) {
        return res.status(400).json({ ok: false, message: "Uma ou mais escolas não pertencem a esta Regional." });
      }
    }

    conn = await obterConexao(db);
    await conn.query("START TRANSACTION");

    // Trava todas as linhas ativas da Regional: evita corrida entre duas abas da Chefe
    const [ativas] = await conn.query(
      `SELECT c.id, c.servidor_id, c.escola_id, u.nome AS servidor_nome, e.apelido, e.nome AS escola_nome
         FROM cre_uniag_carteira c
         JOIN usuarios u ON u.id = c.servidor_id
         JOIN escolas e ON e.id = c.escola_id
        WHERE c.regional_id = ? AND c.ativo = 1
        FOR UPDATE`,
      [regionalId]
    );

    const desejadas = new Set(escolaIds);
    const conflitos = (ativas || []).filter(
      (r) => desejadas.has(Number(r.escola_id)) && Number(r.servidor_id) !== membroId
    );
    if (conflitos.length > 0 && !transferir) {
      await conn.query("ROLLBACK");
      return res.status(409).json({
        ok: false,
        code: "ESCOLA_COM_OUTRO_RESPONSAVEL",
        message: `${conflitos.length} escola(s) já estão com outro(a) responsável. Confirme a transferência.`,
        conflitos: conflitos.map((c) => ({
          escola_id: Number(c.escola_id),
          escola_nome: c.apelido || c.escola_nome,
          responsavel_nome: c.servidor_nome,
        })),
      });
    }

    const encerrarIds = [
      ...conflitos.map((c) => Number(c.id)),
      ...(ativas || [])
        .filter((r) => Number(r.servidor_id) === membroId && !desejadas.has(Number(r.escola_id)))
        .map((r) => Number(r.id)),
    ];
    if (encerrarIds.length > 0) {
      await conn.query(
        `UPDATE cre_uniag_carteira
            SET ativo = 0, encerrado_em = NOW(), encerrado_por = ?
          WHERE id IN (${encerrarIds.map(() => "?").join(", ")})`,
        [chefeId, ...encerrarIds]
      );
    }

    const jaDoMembro = new Set(
      (ativas || []).filter((r) => Number(r.servidor_id) === membroId).map((r) => Number(r.escola_id))
    );
    const novas = escolaIds.filter((id) => !jaDoMembro.has(id));
    for (const eid of novas) {
      await conn.query(
        `INSERT INTO cre_uniag_carteira (regional_id, servidor_id, escola_id, ativo, atribuido_por)
         VALUES (?, ?, ?, 1, ?)`,
        [regionalId, membroId, eid, chefeId]
      );
    }

    await conn.query("COMMIT");

    const removidas = encerrarIds.length - conflitos.length;
    await registrarAuditoriaUniag(db, req, "carteira.atualizar", membroId, {
      membro_nome: membroNome,
      adicionadas: novas,
      removidas_qtd: removidas,
      transferidas_de_outros: conflitos.map((c) => ({ escola_id: Number(c.escola_id), de: c.servidor_nome })),
    });

    return res.json({
      ok: true,
      total: escolaIds.length,
      adicionadas: novas.length,
      removidas,
      transferidas: conflitos.length,
      message: `Carteira de ${membroNome} atualizada: ${escolaIds.length} escola(s).`,
    });
  } catch (err) {
    try { if (conn) await conn.query("ROLLBACK"); } catch {}
    console.error("[CRE_UNIAG][PUT carteira]", err);
    if (err?.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        ok: false,
        message: "Outra alteração de carteira foi salva ao mesmo tempo. Recarregue a página e tente novamente.",
      });
    }
    return res.status(500).json({ ok: false, message: "Erro ao salvar a carteira." });
  } finally {
    liberarConexao(db, conn);
  }
});

export default router;
