// api/routes/auth.js
import express from "express";
import bcrypt from "bcryptjs";;
import jwt from "jsonwebtoken";
import pool from "../db.js";
import nodemailer from "nodemailer";
import { randomInt, createHash, randomBytes } from "crypto";
import { getPermissoesPorPerfil } from "../routes/rbacMatrix.js";
import {
  CARGOS_CRE_LABELS,
  PERFIS_CRE,
  resolveModulosCre,
  resolveModulosCreDinamico,
} from "../middleware/verificarRegional.js";

import multer from "multer";
import fs from "fs";
import { registrarAcesso } from "../middleware/logAccess.js";
import path from "path";
import { ensureContabilidadeSchema } from "../services/contabilidadeSchemaService.js";
import {
  ensureEscolaHorariosSchema,
  obterContextoGovernancaEscola,
  registrarSessaoUnicaHorarios,
  extrairIpClienteESubnet,
  MODULOS_SUITE_HORARIOS_STANDALONE,
} from "../services/escolaHorariosSchemaService.js";


const router = express.Router();

// ────────────────────────────────────────────────────────────────────────────────
// HELPER: resolveModulosAtivos — arquitetura de permissões em 3 camadas
//
//  Camada 1 (CEO / escola_modulos):       teto geral da escola
//  Camada 2 (CEO / escola_perfil_modulos): o que o CEO libera por perfil
//  Camada 3 (Diretor / direcao_modulos):  o que o Diretor mantém ou restringe
//
//  Regra de Ouro:
//   • Diretor NUNCA pode conceder mais do que o CEO liberou.
//   • Diretor = UNIÃO de todos os perfis configurados pelo CEO (ele vislumbra tudo).
//   • Perfil sem config do Diretor → fallback = o que o CEO definiu para esse perfil.
//   • Retrocompatível: sem nenhuma config (nova tabela vazia) → escola_modulos como fallback.
// ────────────────────────────────────────────────────────────────────────────────
// Perfis que recebem acesso IRRESTRITO (null = sem filtragem alguma)
const PERFIS_SUPER = new Set(['super_admin', 'admin_global', 'ceo', 'plataforma']);

// Perfis MILITARES: sempre recebem disciplinar.* do teto geral da escola.
// Regra de Ouro — não passam pelo CEO por-perfil (escola_perfil_modulos).
// 'disciplinar' = Agente Disciplinar, perfil base dos militares não-diretores.
const PERFIS_MILITARES = new Set([
  'diretor_disciplinar', 'comandante',
  'disciplinar', 'subcomandante', 'supervisor_disciplinar', 'monitor_disciplinar',
]);

// PERFIS_DIRECAO_PEDAGOGICO e PERFIS_DIRECAO removidos (16/07/2026):
// Diretor agora segue a mesma regra de todos os perfis — apenas o CEO determina o acesso.

const MODULOS_EXCLUSIVOS_PUBLICA = new Set([
  'agente_educa', 'agente_educa.credenciais', 'agente_educa.planos', 'agente_educa.notas',
  'secretaria.sincronizar_seedf', 'secretaria.agente', 'secretaria.tabela_codigos',
  'financeiro.pdaf', 'financeiro.pdde',
]);

const MODULOS_EXCLUSIVOS_PARTICULAR = new Set([
  'financeiro.mensalidades', 'financeiro.boletos_pix', 'financeiro.contratos',
  'financeiro.inadimplencia', 'financeiro.caixa_dre',
]);

async function resolveEscolaOrigem(dbPool, escola_id) {
  const escolaIdNum = Number(escola_id);
  if (!escola_id || isNaN(escolaIdNum) || escolaIdNum <= 0) return 'publica';
  try {
    const [[row]] = await dbPool.query(
      'SELECT origem FROM escolas WHERE id = ? LIMIT 1',
      [escolaIdNum]
    );
    const orig = String(row?.origem || '').toLowerCase().trim();
    return orig === 'particular' ? 'particular' : 'publica';
  } catch {
    return 'publica';
  }
}

async function resolveModulosAtivos(dbPool, escola_id, perfil, cargo_regional = null, regional_id = null) {
  let perfilNorm = String(perfil || '').toLowerCase().trim();

  // ── Normalização de Legados (CEO unificou a nomenclatura) ──
  if (perfilNorm === 'secretario') perfilNorm = 'secretaria';
  if (perfilNorm === 'vigilante') perfilNorm = 'vigilancia';
  if (perfilNorm === 'coordenador') perfilNorm = 'coordenacao';
  if (perfilNorm === 'supervisor') perfilNorm = 'supervisor_pedagogico';
  if (perfilNorm === 'sala_de_recurso') perfilNorm = 'sala_recurso';

  // ── Coordenações Regionais de Ensino (CRE): escopo isolado, modulado pelo CEO ──
  if (PERFIS_CRE.has(perfilNorm)) {
    return resolveModulosCreDinamico(dbPool, regional_id, cargo_regional);
  }

  // ── CEO / Super Admin: acesso IRRESTRITO (null = sem filtragem) ──────────────────
  if (PERFIS_SUPER.has(perfilNorm)) return null;

  // ── Sem escola_id válido: acesso irrestrito apenas para contas globais não-CRE ──
  const escolaIdNum = Number(escola_id);
  if (!escola_id || isNaN(escolaIdNum) || escolaIdNum <= 0) return null;

  // ── Modo Isolado Educa Horários Standalone: retorna estritamente a suíte de horários ──
  const ctxGov = await obterContextoGovernancaEscola(dbPool, escolaIdNum).catch(() => null);
  if (ctxGov?.isHorariosStandalone) {
    return ["secretaria.horarios_suite", ...MODULOS_SUITE_HORARIOS_STANDALONE];
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────
  const normalizarPais = (lista) => {
    const pais = lista.filter(m => m.includes('.')).map(m => m.split('.')[0]);
    return [...new Set([...lista, ...pais])];
  };

  const escolaOrigem = await resolveEscolaOrigem(dbPool, escolaIdNum);

  // ── Camada 1: teto geral da escola (escola_modulos) ──────────────────────────
  const [ceoCeilingRows] = await dbPool.query(
    'SELECT modulo FROM escola_modulos WHERE escola_id = ? AND ativo = 1',
    [escolaIdNum]
  ).catch(() => [[]]);
  const ceoCeiling = ceoCeilingRows.map(r => r.modulo);

  // ── Perfis MILITARES: SEMPRE recebem disciplinar.* — Regra de Ouro ───────────
  if (PERFIS_MILITARES.has(perfilNorm)) {
    return normalizarPais(ceoCeiling.filter(m => m.startsWith('disciplinar')));
  }

  // ── TODOS os demais perfis (diretor, vice_diretor, professor, coordenador, merenda, etc.) ─
  const [ceoPorPerfilRows] = await dbPool.query(
    'SELECT modulo FROM escola_perfil_modulos WHERE escola_id = ? AND perfil = ? AND ativo = 1',
    [escolaIdNum, perfilNorm]
  ).catch(() => [[]]);

  // CEO não configurou nada para este perfil → acesso zero
  if (!ceoPorPerfilRows || ceoPorPerfilRows.length === 0) {
    return [];
  }

  let ceoPorPerfil = ceoPorPerfilRows.map(r => r.modulo);

  // Retrocompatibilidade Rede Pública: se tinha 'financeiro' legado ativo sem filhos explícitos, garante PDAF + PDDE
  if (
    escolaOrigem === 'publica' &&
    ceoPorPerfil.includes('financeiro') &&
    !ceoPorPerfil.some(m => m.startsWith('financeiro.'))
  ) {
    ceoPorPerfil.push('financeiro.pdaf', 'financeiro.pdde');
  }

  // Blindagem de fronteira institucional: impede vazamento de módulos públicos em particular e vice-versa
  ceoPorPerfil = ceoPorPerfil.filter((mod) => {
    if (escolaOrigem === 'particular' && MODULOS_EXCLUSIVOS_PUBLICA.has(mod)) return false;
    if (escolaOrigem === 'publica' && MODULOS_EXCLUSIVOS_PARTICULAR.has(mod)) return false;
    return true;
  });

  // Se após filtragem 'financeiro' ficou sem filhos ativos e há estrutura granular esperada em particular, limpa órfão
  if (
    escolaOrigem === 'particular' &&
    ceoPorPerfil.includes('financeiro') &&
    !ceoPorPerfil.some(m => m.startsWith('financeiro.'))
  ) {
    ceoPorPerfil = ceoPorPerfil.filter(m => m !== 'financeiro');
  }

  return normalizarPais(ceoPorPerfil);
}


// ────────────────────────────────────────────────────────────────────────────────
// HELPER: resolveEscolaTipo — retorna o array de tipos da escola (ex: ['CCMDF'])
// ────────────────────────────────────────────────────────────────────────────────
async function resolveEscolaTipo(dbPool, escola_id) {
  const escolaIdNum = Number(escola_id);
  if (!escola_id || isNaN(escolaIdNum) || escolaIdNum <= 0) return [];
  try {
    const [[row]] = await dbPool.query(
      'SELECT tipo FROM escolas WHERE id = ? LIMIT 1',
      [escolaIdNum]
    );
    if (!row || !row.tipo) return [];
    const parsed = typeof row.tipo === 'string' ? JSON.parse(row.tipo) : row.tipo;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    console.error("❌ JWT_SECRET não configurado no ambiente.");
    throw new Error("JWT_SECRET não configurado.");
  }
  return secret;
}

/**
 * Emite JWT e payload de sessão isolado para Gestores de Coordenações Regionais (scope: "cre")
 */
async function construirSessaoCre(usuarioRow) {
  const regionalId = Number(usuarioRow?.regional_id || 0);
  if (!regionalId || Number.isNaN(regionalId) || regionalId <= 0) {
    return {
      ok: false,
      status: 403,
      message: "Sua conta não possui vínculo ativo com uma Coordenação Regional de Ensino.",
    };
  }

  let regRow = null;
  try {
    const [[row]] = await pool.query(
      "SELECT id, nome, apelido, codigo_cre, cidade, estado, status, tipo FROM regionais WHERE id = ? LIMIT 1",
      [regionalId]
    );
    regRow = row || null;
  } catch (err) {
    console.error("[AUTH/CRE] Erro ao consultar regional:", err?.message || err);
  }

  if (!regRow) {
    return {
      ok: false,
      status: 404,
      message: "Coordenação Regional vinculada não foi localizada.",
    };
  }

  const statusRegional = String(regRow.status || "ativa").toLowerCase().trim();
  if (statusRegional !== "ativa") {
    return {
      ok: false,
      status: 403,
      message: "Esta Coordenação Regional encontra-se bloqueada ou inativa.",
    };
  }

  const cargoRegional = String(usuarioRow?.cargo_regional || "coordenador_regional")
    .toLowerCase()
    .trim();
  const cargoLabel = CARGOS_CRE_LABELS[cargoRegional] || "Gestor(a) Regional";
  const perfilSessaoCre = String(usuarioRow?.perfil || "").toLowerCase().trim() === "servidor_regional"
    ? "servidor_regional"
    : "chefe_regional";
  const nomeRegional = regRow.apelido || regRow.nome || "Coordenação Regional";
  const modulosAtivos = await resolveModulosCreDinamico(pool, regRow.id, cargoRegional);
  const usuarioIdNum = Number(usuarioRow.id);

  let unidadesRegional = [];
  if (regRow.tipo) {
    try {
      const parsed = typeof regRow.tipo === "string" ? JSON.parse(regRow.tipo) : regRow.tipo;
      if (Array.isArray(parsed)) unidadesRegional = parsed;
    } catch {}
  }

  const token = jwt.sign(
    {
      scope: "cre",
      usuario_id: usuarioIdNum,
      usuarioId: usuarioIdNum,
      escola_id: null,
      regional_id: Number(regRow.id),
      codigo_cre: regRow.codigo_cre || null,
      nome_regional: nomeRegional,
      nome_escola: nomeRegional,
      perfil: perfilSessaoCre,
      cargo_regional: cargoRegional,
      cargo_label: cargoLabel,
      perfis: [cargoRegional],
      permissoes: [],
    },
    getJwtSecret(),
    { expiresIn: "8h" }
  );

  const fotoUrl = await buscarFotoUsuario(usuarioIdNum, 0);
  const cpfLimpo = String(usuarioRow?.cpf || "").replace(/\D/g, "");

  return {
    ok: true,
    session: {
      scope: "cre",
      token,
      nome: usuarioRow?.nome || "Gestor Regional",
      cpf: cpfLimpo,
      foto_url: fotoUrl,
      escola_id: null,
      regional_id: Number(regRow.id),
      codigo_cre: regRow.codigo_cre || null,
      nome_regional: nomeRegional,
      nome_escola: nomeRegional,
      perfil: perfilSessaoCre,
      cargo_regional: cargoRegional,
      cargo_label: cargoLabel,
      unidades_regional: unidadesRegional,
      perfis: [cargoRegional],
      permissoes: [],
      modulos_ativos: modulosAtivos,
      escola_tipo: [],
    },
  };
}

/**
 * Emite JWT e payload de sessão isolado para Contadores / Escritórios Contábeis Multi-Unidade (scope: "contabilidade")
 */
async function construirSessaoContabilidade(usuarioRow) {
  await ensureContabilidadeSchema(pool);
  const escritorioId = Number(usuarioRow?.escritorio_id || 0);
  if (!escritorioId || Number.isNaN(escritorioId) || escritorioId <= 0) {
    return {
      ok: false,
      status: 403,
      message: "Sua conta não possui vínculo ativo com um Escritório de Contabilidade.",
    };
  }

  let escRow = null;
  try {
    const [[row]] = await pool.query(
      `SELECT id, tipo_pessoa, nome_exibicao, razao_social, cpf_cnpj, crc_registro, crc_uf,
              ciclo_preferido, cortesia_ceo, status
         FROM escritorios_contabeis
        WHERE id = ?
        LIMIT 1`,
      [escritorioId]
    );
    escRow = row || null;
  } catch (err) {
    console.error("[AUTH/CONTABILIDADE] Erro ao consultar escritório:", err?.message || err);
  }

  if (!escRow) {
    return {
      ok: false,
      status: 404,
      message: "Escritório de Contabilidade vinculado não foi localizado.",
    };
  }

  if (String(escRow.status || "ativo").toLowerCase().trim() !== "ativo") {
    return {
      ok: false,
      status: 403,
      message: "Este Escritório de Contabilidade encontra-se bloqueado ou encerrado.",
    };
  }

  const usuarioIdNum = Number(usuarioRow.id);
  const cargoContabil = String(usuarioRow?.cargo_contabil || "titular").toLowerCase().trim();
  const cargoLabel =
    cargoContabil === "analista"
      ? "Analista Contábil • PDAF"
      : `Contador(a) Responsável${escRow.crc_registro ? ` • CRC ${escRow.crc_registro}` : ""}`;
  const nomeEscritorio = escRow.nome_exibicao || escRow.razao_social || "Escritório Contábil";
  const modulosAtivos = ["financeiro", "financeiro.pdaf"];

  const token = jwt.sign(
    {
      scope: "contabilidade",
      usuario_id: usuarioIdNum,
      usuarioId: usuarioIdNum,
      escola_id: null,
      escritorio_id: Number(escRow.id),
      nome_escritorio: nomeEscritorio,
      nome_escola: nomeEscritorio,
      perfil: "contador",
      cargo_contabil: cargoContabil,
      cargo_label: cargoLabel,
      perfis: ["contador"],
      permissoes: [],
    },
    getJwtSecret(),
    { expiresIn: "8h" }
  );

  const fotoUrl = await buscarFotoUsuario(usuarioIdNum, 0);
  const cpfLimpo = String(usuarioRow?.cpf || "").replace(/\D/g, "");

  return {
    ok: true,
    session: {
      scope: "contabilidade",
      token,
      nome: usuarioRow?.nome || "Contador",
      cpf: cpfLimpo,
      foto_url: fotoUrl,
      escola_id: null,
      escritorio_id: Number(escRow.id),
      nome_escritorio: nomeEscritorio,
      nome_escola: nomeEscritorio,
      crc_registro: escRow.crc_registro || null,
      perfil: "contador",
      cargo_contabil: cargoContabil,
      cargo_label: cargoLabel,
      perfis: ["contador"],
      permissoes: [],
      modulos_ativos: modulosAtivos,
      escola_tipo: [],
    },
  };
}

// ──────────────────────────────────────────────────────────────
// Upload de foto (professores) — seguro e simples (salva caminho no MySQL)
// ──────────────────────────────────────────────────────────────
const UPLOADS_DIR = path.join(process.cwd(), "uploads");
const UPLOADS_PROF_DIR = path.join(UPLOADS_DIR, "professores");

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR);
if (!fs.existsSync(UPLOADS_PROF_DIR)) fs.mkdirSync(UPLOADS_PROF_DIR);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_PROF_DIR),
  filename: (req, file, cb) => {
    const cpf = String(req.body?.cpf || "").replace(/\D/g, "");
    const escolaId = String(req.body?.escola_id || "");
    const ext = path.extname(file.originalname || "").toLowerCase() || ".jpg";
    const stamp = Date.now();
    cb(null, `prof_${cpf}_${escolaId}_${stamp}${ext}`);
  },
});

const uploadFoto = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB
  fileFilter: (req, file, cb) => {
    const ok = /^image\/(jpeg|png|webp)$/.test(file.mimetype);
    if (!ok) return cb(new Error("TIPO_ARQUIVO_INVALIDO"));
    cb(null, true);
  },
});


/**
 * Função utilitária para envio de e-mail com código OTP
 */
async function enviarCodigoEmail(email, codigo) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;

  // ✅ Diagnóstico explícito (evita 500 "mudo")
  if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS) {
    console.error("[AUTH/enviarCodigoEmail] SMTP não configurado:", {
      SMTP_HOST: !!SMTP_HOST,
      SMTP_PORT: !!SMTP_PORT,
      SMTP_USER: !!SMTP_USER,
      SMTP_PASS: !!SMTP_PASS,
    });
    throw new Error("SMTP_NAO_CONFIGURADO");
  }

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT),
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });

  try {
    await transporter.sendMail({
      from: `"Sistema Educacional" <${SMTP_USER}>`,
      to: email,
      subject: "Código de Confirmação",
      text: `Seu código de verificação é: ${codigo}`,
    });
  } catch (err) {
    console.error("[AUTH/enviarCodigoEmail] Falha ao enviar e-mail:", {
      email,
      smtpHost: SMTP_HOST,
      smtpPort: SMTP_PORT,
      message: err?.message,
    });
    throw err;
  }
}

/**
 * Carrega RBAC do usuário na escola:
 * - perfis: ['professor', 'diretor', ...]
 * - permissoes: ['conteudos.editar', ...]
 *
 * Obs: sem FK por enquanto (compatível com escola_id INT do usuarios).
 */
async function carregarRbac(usuarioId, escolaId) {
  const uid = Number(usuarioId);
  const eid = Number(escolaId);

  if (!uid || !eid) {
    return { perfis: [], permissoes: [] };
  }

  // 0) Perfil base do usuario (coluna usuarios.perfil) → permissoes estáticas da matriz
  const [[usuarioBase]] = await pool.query(
    "SELECT perfil FROM usuarios WHERE id = ? LIMIT 1",
    [uid]
  ).catch(() => [[null]]);

  const perfilBase = usuarioBase?.perfil || null;
  const permsMatriz = perfilBase ? getPermissoesPorPerfil(perfilBase) : [];

  // 1) Perfis do usuário na escola (tabelas RBAC dinâmicas)
  const [rowsPerfis] = await pool.query(
    `
    SELECT DISTINCT p.codigo
    FROM rbac_usuario_perfis up
    JOIN rbac_perfis p ON p.id = up.perfil_id
    WHERE up.usuario_id = ?
      AND p.escola_id = ?
      AND p.ativo = 1
    ORDER BY p.codigo
    `,
    [uid, eid]
  );

  const perfis = (rowsPerfis || []).map((r) => r.codigo).filter(Boolean);

  // 2) Permissões vindas dos perfis dinâmicos do banco
  const [rowsPermsBase] = await pool.query(
    `
    SELECT DISTINCT perm.chave
    FROM rbac_usuario_perfis up
    JOIN rbac_perfis p ON p.id = up.perfil_id
    JOIN rbac_perfil_permissoes pp ON pp.perfil_id = p.id
    JOIN rbac_permissoes perm ON perm.id = pp.permissao_id
    WHERE up.usuario_id = ?
      AND p.escola_id = ?
      AND p.ativo = 1
    ORDER BY perm.chave
    `,
    [uid, eid]
  );

  // Mescla: matriz estática (perfilBase) + permissões dinâmicas do banco
  let permissoes = new Set([
    ...permsMatriz,
    ...(rowsPermsBase || []).map((r) => r.chave).filter(Boolean),
  ]);

  // 3) Overrides por usuário (nega tem prioridade máxima)
  const [rowsOverrides] = await pool.query(
    `
    SELECT perm.chave, upm.permitido
    FROM rbac_usuario_permissoes upm
    JOIN rbac_permissoes perm ON perm.id = upm.permissao_id
    WHERE upm.usuario_id = ?
    `,
    [uid]
  );

  for (const row of rowsOverrides || []) {
    const chave = row?.chave;
    const permitido = Number(row?.permitido) === 1;
    if (!chave) continue;

    if (permitido) permissoes.add(chave);
    else permissoes.delete(chave); // nega tem prioridade
  }

  return { perfis, permissoes: Array.from(permissoes) };
}




/**
 * Busca a foto de perfil do usuário e retorna URL pública completa (Spaces CDN).
 * Usa p.foto (professores) → u.foto (usuarios).
 */
async function buscarFotoUsuario(usuarioId, escolaId) {
  try {
    const [[row]] = await pool.query(
      `SELECT COALESCE(p.foto, u.foto, '') AS foto_url
       FROM usuarios u
       LEFT JOIN professores p
         ON REPLACE(REPLACE(p.cpf,'.',''),'-','') = REPLACE(REPLACE(u.cpf,'.',''),'-','')
        AND p.escola_id = u.escola_id
       WHERE u.id = ?
       LIMIT 1`,
      [Number(usuarioId)]
    );

    let fotoUrl = row?.foto_url || '';

    // Converte path relativo (/uploads/...) → URL pública do Spaces CDN
    // Disco local é efêmero no DigitalOcean — fotos ficam SEMPRE no Spaces
    if (fotoUrl && !fotoUrl.startsWith('http')) {
      const bucket = process.env.DO_SPACES_BUCKET || process.env.SPACES_BUCKET || 'educa-melhor-uploads';
      const region = process.env.DO_SPACES_REGION || process.env.SPACES_REGION || 'nyc3';
      const key = fotoUrl.replace(/^\/+/, '');
      fotoUrl = `https://${bucket}.${region}.digitaloceanspaces.com/${key}`;
    }

    return fotoUrl;
  } catch {
    return '';
  }
}

/**
 * Helpers — Convite do Diretor (hash) + emissão de JWT escolar
 */
function hashConviteToken(token) {
  const raw = String(token || "").trim();
  if (!raw) return "";
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

async function emitirJwtEscolar({ usuarioId, escolaId, perfil, regionalId = null }) {
  let nomeInstituicao = null;
  if (Number(escolaId) > 0) {
    const [[escolaRow]] = await pool.query(
      `SELECT apelido, nome FROM escolas WHERE id = ? LIMIT 1`,
      [Number(escolaId)]
    );
    nomeInstituicao = escolaRow?.apelido || escolaRow?.nome || null;
  } else if (Number(regionalId) > 0) {
    try {
      const [[regRow]] = await pool.query(
        `SELECT apelido, nome FROM regionais WHERE id = ? LIMIT 1`,
        [Number(regionalId)]
      );
      nomeInstituicao = regRow?.apelido || regRow?.nome || null;
    } catch {}
  }

  const { perfis, permissoes } = await carregarRbac(Number(usuarioId), Number(escolaId));

  const payload = {
    scope: "escola",
    usuario_id: Number(usuarioId), // ✅ contrato novo
    usuarioId: Number(usuarioId),  // ✅ compatibilidade com front atual
    escola_id: Number(escolaId),
    regional_id: regionalId ? Number(regionalId) : undefined,
    nome_escola: nomeInstituicao,
    perfil: perfil || "diretor",
    perfis,
    permissoes,
  };

  const token = jwt.sign(payload, getJwtSecret(), { expiresIn: "8h" });

  return {
    token,
    escola_id: Number(escolaId),
    regional_id: regionalId ? Number(regionalId) : null,
    nome_escola: nomeInstituicao || "Instituição não definida",
    perfil: perfil || "diretor",
    perfis,
    permissoes,
  };
}

/**
 * 0.1) Validar Convite (pré-check) — Diretor
 * POST /api/auth/convite/validar
 */
router.post("/convite/validar", async (req, res) => {
  const convite_token = String(req.body?.convite_token || "").trim();

  if (!convite_token) {
    return res.status(400).json({ ok: false, message: "convite_token é obrigatório." });
  }

  try {
    const tokenHash = hashConviteToken(convite_token);

    const [[row]] = await pool.query(
      `
      SELECT
        uc.id         AS convite_id,
        uc.usuario_id AS usuario_id,
        uc.expira_em  AS expira_em,
        uc.usado_em   AS usado_em,
        u.id          AS id,
        u.nome        AS nome,
        u.perfil      AS perfil,
        u.escola_id   AS escola_id
      FROM usuarios_convites uc
      JOIN usuarios u ON u.id = uc.usuario_id
      WHERE uc.token_hash = ?
        AND uc.expira_em > NOW()
        AND uc.usado_em IS NULL
        AND u.perfil = 'diretor'
      LIMIT 1
      `,
      [tokenHash]
    );

    if (!row?.id) {
      return res.status(400).json({ ok: false, message: "Convite inválido, expirado ou já utilizado." });
    }

    return res.json({
      ok: true,
      usuario: {
        id: row.id,
        nome: row.nome,
        perfil: row.perfil,
        escola_id: row.escola_id,
      },
    });
  } catch (err) {
    console.error("Erro ao validar convite:", err);
    return res.status(500).json({ ok: false, message: "Erro no servidor." });
  }
});

/**
 * 0.2) Ativar Conta (criar senha) — Diretor
 * POST /api/auth/convite/ativar
 */
router.post("/convite/ativar", async (req, res) => {
  const convite_token = String(req.body?.convite_token || "").trim();
  const senha = String(req.body?.senha || "");

  // ✅ validação forte mínima (mesmo padrão usado em /cadastrar-senha)
  const senhaValida =
    typeof senha === "string" &&
    senha.length >= 6 &&
    /[A-Za-z]/.test(senha) &&
    /\d/.test(senha) &&
    /[$#@*_]/.test(senha);

  if (!convite_token) {
    return res.status(400).json({ ok: false, message: "convite_token é obrigatório." });
  }
  if (!senhaValida) {
    return res.status(400).json({
      ok: false,
      message: "Senha fraca. Use no mínimo 6 caracteres com letras, números e pelo menos 1 destes: $#@*_",
    });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const tokenHash = hashConviteToken(convite_token);

    // trava o convite (one-time) para evitar corrida
    const [[row]] = await conn.query(
      `
      SELECT
        uc.id         AS convite_id,
        uc.usuario_id AS usuario_id,
        uc.expira_em  AS expira_em,
        uc.usado_em   AS usado_em,
        u.perfil      AS perfil
      FROM usuarios_convites uc
      JOIN usuarios u ON u.id = uc.usuario_id
      WHERE uc.token_hash = ?
      LIMIT 1
      FOR UPDATE
      `,
      [tokenHash]
    );

    if (!row?.convite_id) {
      await conn.rollback();
      return res.status(400).json({ ok: false, message: "Convite inválido." });
    }

    if (row.usado_em) {
      await conn.rollback();
      return res.status(400).json({ ok: false, message: "Convite já utilizado." });
    }

    // expiração (garantida pelo próprio MySQL)
    const [[expOk]] = await conn.query(
      `SELECT 1 AS ok FROM usuarios_convites WHERE id = ? AND expira_em > NOW() LIMIT 1`,
      [row.convite_id]
    );
    if (!expOk?.ok) {
      await conn.rollback();
      return res.status(400).json({ ok: false, message: "Convite expirado." });
    }

    if (String(row.perfil || "") !== "diretor") {
      await conn.rollback();
      return res.status(400).json({ ok: false, message: "Convite não pertence a um diretor." });
    }

    const senha_hash = await bcrypt.hash(senha, 10);

    await conn.query(
      `UPDATE usuarios SET senha_hash = ?, ativo = 1 WHERE id = ? LIMIT 1`,
      [senha_hash, row.usuario_id]
    );

    await conn.query(
      `UPDATE usuarios_convites SET usado_em = NOW() WHERE id = ? LIMIT 1`,
      [row.convite_id]
    );

    await conn.commit();
    return res.json({ ok: true });
  } catch (err) {
    try { await conn.rollback(); } catch {}
    console.error("Erro ao ativar convite:", err);
    return res.status(500).json({ ok: false, message: "Erro no servidor." });
  } finally {
    conn.release();
  }
});


/**
 * 0) Status público — verifica manutenção ativa (sem autenticação)
 * GET /api/auth/status
 * Resposta: { maintenance: false } ou { maintenance: true, inicio, fim, mensagem }
 */
router.get('/status', async (req, res) => {
  try {
    const [[manut]] = await pool.query(
      `SELECT inicio, fim, mensagem FROM sistema_manutencao
       WHERE ativo = 1 AND inicio <= NOW() AND fim > NOW() LIMIT 1`
    );
    if (manut) {
      return res.json({
        maintenance: true,
        inicio: manut.inicio,
        fim: manut.fim,
        mensagem: manut.mensagem,
      });
    }
    return res.json({ maintenance: false });
  } catch {
    return res.json({ maintenance: false });
  }
});

/**
 * Isolamento de Esferas Institucionais no Login Unificado:
 * - Contas globais da Plataforma CEO (escola_id <= 0 e perfil super_admin/admin_global/admin/ceo/plataforma)
 *   autenticam exclusivamente em /api/auth-plataforma e jamais podem emitir JWT com scope: "escola".
 */
function isContaGlobalPlataforma(usuarioRow) {
  const perfilNorm = String(usuarioRow?.perfil || "").toLowerCase().trim();
  const escolaIdNum = Number(usuarioRow?.escola_id || 0);
  return (PERFIS_SUPER.has(perfilNorm) || perfilNorm === "admin") && escolaIdNum <= 0;
}

async function buscarEscolasVinculadasUsuario(dbPool, usuarioRow) {
  const cpfLimpo = String(usuarioRow?.cpf || "").replace(/\D/g, "");
  const emailLimpo = String(usuarioRow?.email || "").trim().toLowerCase();
  const celularLimpo = String(usuarioRow?.celular || "").replace(/\D/g, "");

  const [rows] = await dbPool.query(
    `
    SELECT DISTINCT
      u.escola_id AS id,
      e.nome      AS nome,
      e.apelido   AS apelido,
      COALESCE(NULLIF(LOWER(TRIM(e.origem)), ''), 'publica') AS origem,
      u.perfil    AS perfil,
      u.id        AS usuario_ctx_id,
      u.nome      AS usuario_nome
    FROM usuarios u
    INNER JOIN escolas e ON e.id = u.escola_id
    WHERE u.ativo = 1
      AND u.escola_id IS NOT NULL
      AND u.escola_id > 0
      AND (u.senha_hash IS NOT NULL AND u.senha_hash <> '')
      AND LOWER(COALESCE(u.perfil, '')) NOT IN (
        'super_admin', 'admin_global', 'admin', 'ceo', 'plataforma',
        'chefe_regional', 'coordenador_regional', 'servidor_regional', 'contador'
      )
      AND (
        (
          ? <> ''
          AND u.cpf IS NOT NULL
          AND REPLACE(REPLACE(REPLACE(u.cpf, '.', ''), '-', ''), '/', '') = ?
          AND (
            (? <> '' AND u.email IS NOT NULL AND LOWER(TRIM(u.email)) = ?)
            OR
            (? <> '' AND u.celular IS NOT NULL AND REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(u.celular,'(',''),')',''),'-',''),' ',''),'+','') = ?)
          )
        )
        OR
        (? <> '' AND u.email IS NOT NULL AND LOWER(TRIM(u.email)) = ?)
        OR
        u.id = ?
      )
    ORDER BY COALESCE(NULLIF(TRIM(e.apelido), ''), e.nome) ASC, u.perfil ASC
    `,
    [
      cpfLimpo,
      cpfLimpo,
      emailLimpo,
      emailLimpo,
      celularLimpo,
      celularLimpo,
      emailLimpo,
      emailLimpo,
      Number(usuarioRow?.id || 0),
    ]
  );

  return Array.isArray(rows) ? rows : [];
}

/**
 * 1) Login – envia código de confirmação (OTP) OU login escolar (CPF+senha)
 */
router.post("/login", async (req, res) => {
  // ── Manutenção Programada: bloqueia login escolar (CEO exempto via /api/auth-plataforma) ──
  try {
    const [[manut]] = await pool.query(
      `SELECT inicio, fim, mensagem FROM sistema_manutencao
       WHERE ativo = 1 AND inicio <= NOW() AND fim > NOW() LIMIT 1`
    );
    if (manut) {
      return res.status(503).json({
        maintenance: true,
        inicio: manut.inicio,
        fim: manut.fim,
        mensagem: manut.mensagem,
      });
    }
  } catch { /* tabela pode não existir ainda — segue normalmente */ }

  const cpf = String(req.body?.cpf || "").trim();
  const senha = String(req.body?.senha || "");
  const contextoReq = String(req.body?.contexto || "").toLowerCase().trim();

  // 🔒 PADRÃO CORPORATIVO UNIFICADO: login exclusivo por E-mail + Senha + 2FA (ou Dispositivo Confiado)
  if (cpf) {
    return res.status(400).json({
      ok: false,
      message: "O acesso ao portal utiliza exclusivamente seu e-mail cadastrado e senha.",
    });
  }

  // ✅ LOGIN UNIFICADO POR E-MAIL + SENHA => 2FA por e-mail (ou Dispositivo Confiado 90d)
  const rawLogin = String(req.body?.email || req.body?.emailOuCelular || "").trim();
  const emailNorm = rawLogin.includes("@") ? rawLogin.toLowerCase() : "";

  if (!emailNorm) {
    return res.status(400).json({ message: "Informe um endereço de e-mail válido para entrar." });
  }

  // ✅ Device token enviado pelo frontend (dispositivo confiado)
  const deviceTokenRaw = String(req.body?.device_token || "").trim();

  try {
    try { await pool.query("ALTER TABLE usuarios ADD COLUMN regional_id INT DEFAULT NULL"); } catch {}
    try { await pool.query("ALTER TABLE usuarios ADD COLUMN cargo_regional VARCHAR(60) DEFAULT NULL"); } catch {}
    await ensureContabilidadeSchema(pool);

    const [candidatosEmail] = await pool.query(
      `
      SELECT *
      FROM usuarios
      WHERE email IS NOT NULL
        AND email <> ''
        AND LOWER(TRIM(email)) = ?
      ORDER BY
        (ativo = 1) DESC,
        (senha_hash IS NOT NULL AND senha_hash <> '') DESC,
        id DESC
      `,
      [emailNorm]
    );

    if (!Array.isArray(candidatosEmail) || candidatosEmail.length === 0) {
      return res.status(404).json({ message: "Usuário não encontrado." });
    }

    const isRowPlataforma = (u) => isContaGlobalPlataforma(u);
    const isRowCre = (u) =>
      PERFIS_CRE.has(String(u?.perfil || "").toLowerCase().trim()) &&
      Number(u?.escola_id || 0) <= 0;
    const isRowContabilidade = (u) =>
      String(u?.perfil || "").toLowerCase().trim() === "contador";
    const isRowEscola = (u) =>
      !isRowPlataforma(u) &&
      !isRowCre(u) &&
      !isRowContabilidade(u) &&
      Number(u?.escola_id || 0) > 0;

    let candidatosEsfera = [];
    if (contextoReq === "cre") {
      candidatosEsfera = candidatosEmail.filter(isRowCre);
      if (candidatosEsfera.length === 0) {
        if (candidatosEmail.some(isRowContabilidade)) {
          return res.status(403).json({
            message:
              "Este e-mail pertence a um Escritório de Contabilidade. Selecione o card ESCOLA para entrar na Carteira Contábil.",
          });
        }
        if (candidatosEmail.some(isRowEscola)) {
          return res.status(403).json({
            message: "Este e-mail pertence a uma Unidade Escolar. Selecione a aba ESCOLA para entrar.",
          });
        }
        if (candidatosEmail.some(isRowPlataforma)) {
          return res.status(403).json({
            message: "Este e-mail é exclusivo da Plataforma Executiva. Selecione o card CEO para entrar.",
          });
        }
        return res.status(403).json({
          message: "Este e-mail não possui vínculo com uma Coordenação Regional.",
        });
      }
    } else {
      // Esfera ESCOLA (inclui Unidades Escolares e Escritórios de Contabilidade, excluindo sentinela global CEO e CRE)
      candidatosEsfera = candidatosEmail.filter((u) => isRowEscola(u) || isRowContabilidade(u));
      if (candidatosEsfera.length === 0) {
        if (candidatosEmail.some(isRowCre)) {
          return res.status(403).json({
            message: "Este e-mail pertence a uma Coordenação Regional. Selecione a aba CREs para entrar.",
          });
        }
        if (candidatosEmail.some(isRowPlataforma)) {
          return res.status(403).json({
            message:
              "Este e-mail é exclusivo da Plataforma Executiva. Selecione o card CEO na tela de login para entrar.",
          });
        }
        return res.status(403).json({
          message: "Nenhuma unidade escolar ativa vinculada a este e-mail.",
        });
      }
    }

    const candidatosAtivos = candidatosEsfera.filter((u) => Number(u.ativo) === 1);
    if (candidatosAtivos.length === 0) {
      return res.status(403).json({
        message: "Conta inativa ou aguardando ativação pelo link de convite.",
      });
    }

    let usuario = null;
    for (const cand of candidatosAtivos) {
      if (cand.senha_hash && (await bcrypt.compare(senha, cand.senha_hash))) {
        usuario = cand;
        break;
      }
    }
    if (!usuario) return res.status(401).json({ message: "Senha incorreta." });

    const perfilUsuarioNorm = String(usuario.perfil || "").toLowerCase().trim();
    const isChefeCre = PERFIS_CRE.has(perfilUsuarioNorm);
    const isContador = perfilUsuarioNorm === "contador";

    await ensureEscolaHorariosSchema(pool);

    if (!isContador && !isChefeCre && Number(usuario.escola_id || 0) > 0 && !PERFIS_SUPER.has(perfilUsuarioNorm)) {
      const ctxLogin = await obterContextoGovernancaEscola(pool, usuario.escola_id);
      if (ctxLogin && !ctxLogin.escolaAtiva) {
        return res.status(403).json({
          message: "Esta unidade escolar encontra-se suspensa ou bloqueada.",
        });
      }
    }

    if (isContador) {
      const escId = Number(usuario.escritorio_id || 0);
      if (!escId || escId <= 0) {
        return res.status(403).json({ message: "Conta contábil sem Escritório de Contabilidade vinculado." });
      }
      const [[escCheck]] = await pool.query(
        "SELECT id, status FROM escritorios_contabeis WHERE id = ? LIMIT 1",
        [escId]
      ).catch(() => [[null]]);
      if (!escCheck || String(escCheck.status || "ativo").toLowerCase() !== "ativo") {
        return res.status(403).json({ message: "Este Escritório de Contabilidade encontra-se bloqueado ou inativo." });
      }
    }

    // Se for conta de CRE, valida previamente se a Regional vinculada está ativa
    if (isChefeCre) {
      const rid = Number(usuario.regional_id || 0);
      if (!rid || rid <= 0) {
        return res.status(403).json({ message: "Conta regional sem Coordenação Regional vinculada." });
      }
      const [[regCheck]] = await pool.query(
        "SELECT id, status FROM regionais WHERE id = ? LIMIT 1",
        [rid]
      ).catch(() => [[null]]);
      if (!regCheck || String(regCheck.status || "ativa").toLowerCase() !== "ativa") {
        return res.status(403).json({ message: "Esta Coordenação Regional encontra-se bloqueada ou inativa." });
      }
    }

    // ✅ DISPOSITIVO CONFIADO: se o frontend enviou um device_token válido, pula o OTP
    if (deviceTokenRaw) {
      const deviceHash = createHash("sha256").update(deviceTokenRaw, "utf8").digest("hex");

      // ⚠️  IMPORTANTE: o device_token é salvo com usuario_ctx_id (linha específica do contexto),
      // não com usuario.id (linha base do login). Para multi-escola, são IDs diferentes.
      // Por isso buscamos pelo hash + CPF (via JOIN), não pelo usuario.id diretamente.
      const cpfBase = String(usuario.cpf || "").replace(/\D/g, "");
      const [[dispositivo]] = await pool.query(
        `SELECT dc.id, dc.usuario_id
         FROM dispositivos_confiados dc
         JOIN usuarios u2 ON u2.id = dc.usuario_id
         WHERE dc.token_hash = ?
           AND dc.expira_em > NOW()
           AND (
             u2.id = ?
             OR (? <> '' AND u2.cpf IS NOT NULL AND REPLACE(REPLACE(REPLACE(u2.cpf,'.',''),'-',''),'/','') = ?)
             OR (? <> '' AND u2.email IS NOT NULL AND LOWER(TRIM(u2.email)) = ?)
           )
         LIMIT 1`,
        [deviceHash, usuario.id, cpfBase, cpfBase, emailNorm, emailNorm]
      );

      if (dispositivo?.id) {
        // Atualiza último uso
        await pool.query(
          `UPDATE dispositivos_confiados SET ultimo_uso = NOW() WHERE id = ? LIMIT 1`,
          [dispositivo.id]
        );

        // ── Isolamento nativo de 3ª Esfera: Coordenações Regionais de Ensino (scope: "cre") ──
        if (isChefeCre) {
          const creResult = await construirSessaoCre(usuario);
          if (!creResult.ok) {
            return res.status(creResult.status || 403).json({ message: creResult.message });
          }

          registrarAcesso(pool, {
            usuario_id: usuario.id,
            escola_id: null,
            perfil: "chefe_regional",
            ip: req.ip || req.headers["x-forwarded-for"],
            user_agent: req.headers["user-agent"],
            action: "login_cre_dispositivo_confiado",
          });

          console.log(`[AUTH/login] Dispositivo confiado CRE OK → usuário ${usuario.id}, regional ${usuario.regional_id}`);
          return res.json({
            ok: true,
            dispositivo_confiado: true,
            ...creResult.session,
          });
        }

        // ── Isolamento nativo Contabilidade Multi-Unidade (scope: "contabilidade") ──
        if (isContador) {
          const contResult = await construirSessaoContabilidade(usuario);
          if (!contResult.ok) {
            return res.status(contResult.status || 403).json({ message: contResult.message });
          }

          registrarAcesso(pool, {
            usuario_id: usuario.id,
            escola_id: null,
            perfil: "contador",
            ip: req.ip || req.headers["x-forwarded-for"],
            user_agent: req.headers["user-agent"],
            action: "login_contabilidade_dispositivo_confiado",
          });

          return res.json({
            ok: true,
            dispositivo_confiado: true,
            ...contResult.session,
          });
        }

        // Descobre contextos escolares ativos do usuário (exclui sentinela global CEO, CRE e Contabilidade)
        const escolasVinculadas = await buscarEscolasVinculadasUsuario(pool, usuario);

        // Multi-escola: ainda precisa escolher o contexto (frontend mostrará seleção de escola)
        if (Array.isArray(escolasVinculadas) && escolasVinculadas.length > 1) {
          return res.json({
            dispositivo_confiado: true,
            multi_escola: true,
            nome: escolasVinculadas[0]?.usuario_nome || usuario.nome || "Usuário",
            perfil: escolasVinculadas[0]?.perfil || usuario.perfil || "aluno",
            escolas: escolasVinculadas,
            usuarioId: usuario.id,
          });
        }

        // Contexto único → exige escola válida (Fail-Closed contra sessão órfã/CEO no portal escolar)
        const ctx0 = escolasVinculadas?.[0] || null;
        if (!ctx0 || !(Number(ctx0.id) > 0)) {
          return res.status(403).json({
            message: isContaGlobalPlataforma(usuario)
              ? "Esta conta pertence à Plataforma Executiva. Selecione o card CEO na tela de login."
              : "Nenhuma unidade escolar ativa foi localizada para esta conta.",
          });
        }
        const usuarioIdFinal = ctx0.usuario_ctx_id;
        const escolaIdFinal  = Number(ctx0.id);
        const perfilFinal    = ctx0.perfil || usuario.perfil || "aluno";
        const nomeUsuarioDevice = ctx0.usuario_nome || usuario.nome || "Usuário";

        let nomeInstituicaoDevice = null;
        if (Number(escolaIdFinal) > 0) {
          const [[escolaRow]] = await pool.query(
            `SELECT apelido, nome FROM escolas WHERE id = ? LIMIT 1`,
            [escolaIdFinal]
          );
          nomeInstituicaoDevice = escolaRow?.apelido || escolaRow?.nome || null;
        } else if (Number(usuario?.regional_id) > 0) {
          try {
            const [[regRow]] = await pool.query(
              `SELECT apelido, nome FROM regionais WHERE id = ? LIMIT 1`,
              [Number(usuario.regional_id)]
            );
            nomeInstituicaoDevice = regRow?.apelido || regRow?.nome || null;
          } catch {}
        }

        const { perfis, permissoes } = await carregarRbac(usuarioIdFinal, escolaIdFinal);
        const escola_origem_device = await resolveEscolaOrigem(pool, escolaIdFinal);
        const ctxEscolaDevice = Number(escolaIdFinal) > 0
          ? await obterContextoGovernancaEscola(pool, escolaIdFinal)
          : null;
        if (ctxEscolaDevice && !ctxEscolaDevice.escolaAtiva && !PERFIS_SUPER.has(String(perfilFinal || "").toLowerCase())) {
          return res.status(403).json({ message: "Esta unidade escolar encontra-se suspensa ou bloqueada." });
        }

        let horariosJtiDevice = undefined;
        if (ctxEscolaDevice?.isHorariosStandalone) {
          horariosJtiDevice = randomBytes(16).toString("hex");
          const { ip: ipDev } = extrairIpClienteESubnet(req);
          await registrarSessaoUnicaHorarios(pool, {
            usuarioId: usuarioIdFinal,
            escolaId: escolaIdFinal,
            sessionJti: horariosJtiDevice,
            deviceFp: req.body?.device_fp || null,
            ipOrigem: ipDev,
          });
        }

        const token = jwt.sign(
          {
            scope: "escola",
            usuario_id: usuarioIdFinal,
            usuarioId: usuarioIdFinal,
            escola_id: escolaIdFinal,
            escola_origem: escola_origem_device,
            regional_id: usuario?.regional_id || undefined,
            nome_escola: nomeInstituicaoDevice,
            perfil: perfilFinal,
            perfis,
            permissoes,
            ...(horariosJtiDevice ? { horarios_jti: horariosJtiDevice } : {}),
          },
          getJwtSecret(),
          { expiresIn: "8h" }
        );

        registrarAcesso(pool, {
          usuario_id: usuarioIdFinal,
          escola_id: escolaIdFinal,
          perfil: perfilFinal,
          ip: req.ip || req.headers["x-forwarded-for"],
          user_agent: req.headers["user-agent"],
          action: "login_dispositivo_confiado",
        });

        const fotoUrl = await buscarFotoUsuario(usuarioIdFinal, escolaIdFinal);
        const cpfLoginLimpo = String(usuario.cpf || "").replace(/\D/g, "");

        // Buscar módulos ativos — arquitetura 3 camadas (CEO → Diretor → Perfil)
        const modulos_ativos_device = await resolveModulosAtivos(pool, escolaIdFinal, perfilFinal);

        // Buscar tipo da escola (ex: ['CCMDF'])
        const escola_tipo_device = await resolveEscolaTipo(pool, escolaIdFinal);

        console.log(`[AUTH/login] Dispositivo confiado OK → usuário ${usuarioIdFinal}, pulou OTP`);

        return res.json({
          ok: true,
          dispositivo_confiado: true,
          token,
          nome: nomeUsuarioDevice,
          cpf: cpfLoginLimpo,
          foto_url: fotoUrl,
          escola_id: escolaIdFinal,
          escola_origem: escola_origem_device,
          modo_contratacao: ctxEscolaDevice?.modo_contratacao || "ERP_COMPLETO",
          tipo_rede: ctxEscolaDevice?.tipo_rede || null,
          regional_id: usuario?.regional_id || null,
          nome_escola: nomeInstituicaoDevice || "Instituição não definida",
          perfil: perfilFinal,
          perfis,
          permissoes,
          modulos_ativos: modulos_ativos_device,
          escola_tipo: escola_tipo_device,
        });
      }
    }

    // ✅ Geração do código OTP (conta sandbox 99999 mantém código fixo após validar senha p/ revisão de lojas)
    const DEMO_USUARIO_ID = 99999;
    const codigo =
      Number(usuario.id) === DEMO_USUARIO_ID
        ? "123456"
        : String(randomInt(100000, 999999));

    const isProdEnv = String(process.env.NODE_ENV || "").toLowerCase() === "production";
    if (!isProdEnv) {
      console.log("[AUTH/login][DEV] usuario.id =", usuario.id, "codigo =", codigo);
    }

    // ✅ IMPORTANTE: expiração calculada no MySQL (mesmo relógio do NOW())
    await pool.query("DELETE FROM otp_codes WHERE usuario_id = ?", [usuario.id]);
    await pool.query(
      "INSERT INTO otp_codes (usuario_id, codigo, expira_em) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))",
      [usuario.id, codigo]
    );

    if (usuario.email) {
      try {
        await enviarCodigoEmail(usuario.email, codigo);
      } catch (smtpErr) {
        if (smtpErr.message === "SMTP_NAO_CONFIGURADO" && process.env.NODE_ENV !== "production") {
          // ✅ DEV: SMTP não configurado — código disponível no terminal
          console.warn(`\n🔑 [DEV] OTP para ${usuario.email}: *** ${codigo} *** (use este código para fazer login)\n`);
        } else {
          throw smtpErr;
        }
      }
    }

    return res.json({ message: "Código enviado para confirmação.", usuarioId: usuario.id });
  } catch (err) {
    console.error("Erro no login:", err);
    res.status(500).json({ message: "Erro no servidor." });
  }
});


/**
 * 2) Confirmar Código (login) – ajustado para incluir escola_id e nome_escola no token
 */
router.post("/confirmar", async (req, res) => {
  const { usuarioId, codigo, confiar_dispositivo } = req.body;
  const userAgent = String(req.headers["user-agent"] || "").slice(0, 200);

  try {
    if (!usuarioId || !codigo) {
      return res.status(400).json({ message: "Usuário e código são obrigatórios." });
    }

    await ensureEscolaHorariosSchema(pool);

    // Validação Zero-Trust do OTP com proteção anti-força bruta (máx. 5 tentativas após login válido, resiliente a schema legado)
    if (!globalThis._otpTentativasMem) globalThis._otpTentativasMem = new Map();
    const [[otpRow]] = await pool.query(
      "SELECT * FROM otp_codes WHERE usuario_id = ? AND expira_em > NOW() ORDER BY id DESC LIMIT 1",
      [usuarioId]
    );

    if (!otpRow) {
      return res.status(400).json({ message: "Código inválido ou expirado." });
    }

    const memCount = Number(globalThis._otpTentativasMem.get(otpRow.id) || 0);
    const tentativasAtuais = Math.max(Number(otpRow.tentativas || 0), memCount);

    if (tentativasAtuais >= 5) {
      globalThis._otpTentativasMem.delete(otpRow.id);
      await pool.query("DELETE FROM otp_codes WHERE usuario_id = ?", [usuarioId]);
      return res.status(429).json({
        message: "Limite máximo de tentativas excedido. Realize o login novamente para gerar um novo código.",
      });
    }

    if (String(otpRow.codigo || "").trim() !== String(codigo || "").trim()) {
      const novasTentativas = tentativasAtuais + 1;
      globalThis._otpTentativasMem.set(otpRow.id, novasTentativas);
      if (novasTentativas >= 5) {
        globalThis._otpTentativasMem.delete(otpRow.id);
        await pool.query("DELETE FROM otp_codes WHERE usuario_id = ?", [usuarioId]);
        return res.status(429).json({
          message: "Código invalidado após 5 tentativas incorretas. Faça login novamente.",
        });
      }
      try {
        await pool.query("UPDATE otp_codes SET tentativas = ? WHERE id = ?", [novasTentativas, otpRow.id]);
      } catch {
        // fallback em memória caso otp_codes legado não tenha recebido coluna tentativas
      }
      return res.status(400).json({ message: "Código inválido ou expirado." });
    }

    globalThis._otpTentativasMem.delete(otpRow.id);
    await pool.query("DELETE FROM otp_codes WHERE usuario_id = ?", [usuarioId]);

    // 1) Carrega o usuário base (linha atual)
    try { await pool.query("ALTER TABLE usuarios ADD COLUMN regional_id INT DEFAULT NULL"); } catch {}
    try { await pool.query("ALTER TABLE usuarios ADD COLUMN cargo_regional VARCHAR(60) DEFAULT NULL"); } catch {}
    await ensureContabilidadeSchema(pool);
    const [[usuarioBase]] = await pool.query(
      `SELECT u.id, u.nome, u.cpf, u.email, u.celular, u.escola_id, u.regional_id, u.cargo_regional,
              u.escritorio_id, u.cargo_contabil, u.perfil
       FROM usuarios u
       WHERE u.id = ?
       LIMIT 1`,
      [usuarioId]
    );

    if (!usuarioBase) {
      return res.status(404).json({ message: "Usuário não localizado para confirmação." });
    }

    // ── Isolamento nativo de 3ª Esfera: Coordenações Regionais de Ensino (scope: "cre") ──
    const isChefeCreConfirmar =
      PERFIS_CRE.has(String(usuarioBase.perfil || "").toLowerCase().trim()) &&
      Number(usuarioBase.regional_id || 0) > 0;

    if (isChefeCreConfirmar) {
      const creResult = await construirSessaoCre(usuarioBase);
      if (!creResult.ok) {
        return res.status(creResult.status || 403).json({ message: creResult.message });
      }

      registrarAcesso(pool, {
        usuario_id: usuarioBase.id,
        escola_id: null,
        perfil: "chefe_regional",
        ip: req.ip || req.headers["x-forwarded-for"],
        user_agent: req.headers["user-agent"],
        action: "login_cre",
      });

      let deviceTokenCre = null;
      if (confiar_dispositivo) {
        const rawToken = randomBytes(32).toString("hex");
        const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
        try {
          await pool.query(
            `INSERT INTO dispositivos_confiados (usuario_id, token_hash, descricao, expira_em)
             VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 90 DAY))`,
            [usuarioBase.id, tokenHash, userAgent]
          );
          deviceTokenCre = rawToken;
        } catch (e) {
          console.error("[AUTH/confirmar][CRE] Falha ao registrar dispositivo confiado:", e.message);
        }
      }

      return res.json({
        ...creResult.session,
        ...(deviceTokenCre ? { device_token: deviceTokenCre } : {}),
      });
    }

    // ── Isolamento nativo Contabilidade Multi-Unidade (scope: "contabilidade") ──
    const isContadorConfirmar =
      String(usuarioBase.perfil || "").toLowerCase().trim() === "contador" &&
      Number(usuarioBase.escritorio_id || 0) > 0;

    if (isContadorConfirmar) {
      const contResult = await construirSessaoContabilidade(usuarioBase);
      if (!contResult.ok) {
        return res.status(contResult.status || 403).json({ message: contResult.message });
      }

      registrarAcesso(pool, {
        usuario_id: usuarioBase.id,
        escola_id: null,
        perfil: "contador",
        ip: req.ip || req.headers["x-forwarded-for"],
        user_agent: req.headers["user-agent"],
        action: "login_contabilidade",
      });

      let deviceTokenCont = null;
      if (confiar_dispositivo) {
        const rawToken = randomBytes(32).toString("hex");
        const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
        try {
          await pool.query(
            `INSERT INTO dispositivos_confiados (usuario_id, token_hash, descricao, expira_em)
             VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 90 DAY))`,
            [usuarioBase.id, tokenHash, userAgent]
          );
          deviceTokenCont = rawToken;
        } catch (e) {
          console.error("[AUTH/confirmar][CONTABILIDADE] Falha ao registrar dispositivo confiado:", e.message);
        }
      }

      return res.json({
        ...contResult.session,
        ...(deviceTokenCont ? { device_token: deviceTokenCont } : {}),
      });
    }

    // ── Bloqueio Fail-Closed: conta sentinela da Plataforma CEO jamais autentica no escopo escolar ──
    if (isContaGlobalPlataforma(usuarioBase)) {
      const escolasDoMesmoEmail = await buscarEscolasVinculadasUsuario(pool, usuarioBase);
      if (!escolasDoMesmoEmail.length) {
        return res.status(403).json({
          message:
            "Esta conta é exclusiva da Plataforma Executiva. Selecione o card CEO na tela de login para entrar.",
        });
      }
    }

    // 2) Descobre todos os CONTEXTOS escolares ativos do usuário (por e-mail autenticado ou CPF, excluindo CEO/CRE/Contador)
    const escolasVinculadas = await buscarEscolasVinculadasUsuario(pool, usuarioBase);

    // 3) Se houver mais de uma escola, NÃO emite token ainda — força escolha de contexto no frontend
    if (Array.isArray(escolasVinculadas) && escolasVinculadas.length > 1) {
      let deviceTokenMulti = null;
      if (confiar_dispositivo) {
        const rawToken = randomBytes(32).toString("hex");
        const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
        try {
          await pool.query(
            `INSERT INTO dispositivos_confiados (usuario_id, token_hash, descricao, expira_em)
             VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 90 DAY))`,
            [escolasVinculadas[0].usuario_ctx_id || usuarioBase.id, tokenHash, userAgent]
          );
          deviceTokenMulti = rawToken;
        } catch (e) {
          console.error("[AUTH/confirmar][MULTI] Falha ao registrar dispositivo confiado:", e.message);
        }
      }

      return res.json({
        multi_escola: true,
        nome: escolasVinculadas[0]?.usuario_nome || usuarioBase.nome || "Usuário",
        perfil: escolasVinculadas[0]?.perfil || usuarioBase.perfil || "aluno",
        escolas: escolasVinculadas,
        ...(deviceTokenMulti ? { device_token: deviceTokenMulti } : {}),
      });
    }

    // 4) Caso padrão: 1 contexto — exige escola válida (Fail-Closed) e emite token usando a linha escolar correta
    const ctx0 = escolasVinculadas?.[0] || null;
    if (!ctx0 || !(Number(ctx0.id) > 0)) {
      return res.status(403).json({
        message: "Nenhuma unidade escolar ativa foi localizada para esta conta.",
      });
    }

    const usuarioIdFinal = ctx0.usuario_ctx_id;
    const escolaIdFinal = Number(ctx0.id);
    const perfilFinal = ctx0.perfil || usuarioBase.perfil || "aluno";
    const nomeUsuarioOtp = ctx0.usuario_nome || usuarioBase.nome || "Usuário";

    let nomeInstituicaoOtp = null;
    if (Number(escolaIdFinal) > 0) {
      const [[escolaRow]] = await pool.query(
        `SELECT apelido, nome FROM escolas WHERE id = ? LIMIT 1`,
        [escolaIdFinal]
      );
      nomeInstituicaoOtp = escolaRow?.apelido || escolaRow?.nome || null;
    } else if (Number(usuarioBase?.regional_id) > 0) {
      try {
        const [[regRow]] = await pool.query(
          `SELECT apelido, nome FROM regionais WHERE id = ? LIMIT 1`,
          [Number(usuarioBase.regional_id)]
        );
        nomeInstituicaoOtp = regRow?.apelido || regRow?.nome || null;
      } catch {}
    }

    const { perfis, permissoes } = await carregarRbac(usuarioIdFinal, escolaIdFinal);
    const escola_origem_confirmar = await resolveEscolaOrigem(pool, escolaIdFinal);
    const ctxEscolaConfirmar = Number(escolaIdFinal) > 0
      ? await obterContextoGovernancaEscola(pool, escolaIdFinal)
      : null;
    if (ctxEscolaConfirmar && !ctxEscolaConfirmar.escolaAtiva && !PERFIS_SUPER.has(String(perfilFinal || "").toLowerCase())) {
      return res.status(403).json({ message: "Esta unidade escolar encontra-se suspensa ou bloqueada." });
    }

    let horariosJtiConfirmar = undefined;
    if (ctxEscolaConfirmar?.isHorariosStandalone) {
      horariosJtiConfirmar = randomBytes(16).toString("hex");
      const { ip: ipOtp } = extrairIpClienteESubnet(req);
      await registrarSessaoUnicaHorarios(pool, {
        usuarioId: usuarioIdFinal,
        escolaId: escolaIdFinal,
        sessionJti: horariosJtiConfirmar,
        deviceFp: req.body?.device_fp || null,
        ipOrigem: ipOtp,
      });
    }

      const token = jwt.sign(
        {
          scope: "escola",
          usuario_id: usuarioIdFinal,
          usuarioId: usuarioIdFinal,
          escola_id: escolaIdFinal,
          escola_origem: escola_origem_confirmar,
          regional_id: usuarioBase?.regional_id || undefined,
          nome_escola: nomeInstituicaoOtp,
          perfil: perfilFinal, // compatibilidade
          perfis,
          permissoes,
          ...(horariosJtiConfirmar ? { horarios_jti: horariosJtiConfirmar } : {}),
        },
        getJwtSecret(),
        { expiresIn: "8h" }
      );

      // ✅ Registra acesso para Usage Insights (CEO)
      registrarAcesso(pool, {
        usuario_id: usuarioIdFinal,
        escola_id: escolaIdFinal,
        perfil: perfilFinal,
        ip: req.ip || req.headers["x-forwarded-for"],
        user_agent: req.headers["user-agent"],
        action: "login",
      });

      const fotoUrlLogin = await buscarFotoUsuario(usuarioIdFinal, escolaIdFinal);
      const cpfLoginLimpo = String(usuarioBase.cpf || "").replace(/\D/g, "");

      // ✅ DISPOSITIVO CONFIADO: grava token se o usuário optou por confiar neste aparelho
      let deviceTokenNovo = null;
      if (confiar_dispositivo) {
        const rawToken = randomBytes(32).toString("hex"); // 64 chars hex
        const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
        try {
          await pool.query(
            `INSERT INTO dispositivos_confiados (usuario_id, token_hash, descricao, expira_em)
             VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 90 DAY))`,
            [usuarioIdFinal, tokenHash, userAgent]
          );
          deviceTokenNovo = rawToken;
          console.log(`[AUTH/confirmar] Dispositivo confiado registrado para usuário ${usuarioIdFinal}`);
        } catch (e) {
          console.error("[AUTH/confirmar] Falha ao registrar dispositivo confiado:", e.message);
        }
      }

      // Buscar módulos ativos — arquitetura 3 camadas (CEO → Diretor → Perfil)
      const modulos_ativos_confirmar = await resolveModulosAtivos(pool, escolaIdFinal, perfilFinal);

      // Buscar tipo da escola (ex: ['CCMDF'])
      const escola_tipo_confirmar = await resolveEscolaTipo(pool, escolaIdFinal);

      return res.json({
        token,
        nome: nomeUsuarioOtp,
        cpf: cpfLoginLimpo,
        foto_url: fotoUrlLogin,
        escola_id: escolaIdFinal,
        escola_origem: escola_origem_confirmar,
        modo_contratacao: ctxEscolaConfirmar?.modo_contratacao || "ERP_COMPLETO",
        tipo_rede: ctxEscolaConfirmar?.tipo_rede || null,
        regional_id: usuarioBase?.regional_id || null,
        nome_escola: nomeInstituicaoOtp || "Instituição não definida",
        perfil: perfilFinal, // compatibilidade
        perfis,
        permissoes,
        modulos_ativos: modulos_ativos_confirmar,
        escola_tipo: escola_tipo_confirmar,
        ...(deviceTokenNovo ? { device_token: deviceTokenNovo } : {}),
      });
  } catch (err) {
    console.error("Erro ao confirmar código:", err);
    res.status(500).json({ message: "Erro no servidor." });
  }
});

/**
 * 3) Enviar código para cadastro novo
 */
router.post("/enviar-codigo-cadastro", async (req, res) => {
  const { email, cpf, escola_id } = req.body;

  if (!email || typeof email !== "string" || !email.includes("@")) {
    return res.status(400).json({ message: "E-mail inválido." });
  }

  const cpfLimpo = String(cpf || "").replace(/\D/g, "");
  if (!cpfLimpo || cpfLimpo.length !== 11) {
    return res.status(400).json({ message: "CPF inválido." });
  }

  if (!escola_id) {
    return res.status(400).json({ message: "Escola é obrigatória." });
  }

  try {
    // ✅ Localiza o usuário pré-cadastrado (fonte: usuarios já criado no pré-cadastro)
    const [[usuario]] = await pool.query(
      `
      SELECT id
      FROM usuarios
      WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ?
        AND escola_id = ?
      LIMIT 1
      `,
      [cpfLimpo, Number(escola_id)]
    );


    if (!usuario?.id) {
      return res.status(404).json({
        message:
          "Usuário não localizado para este CPF e escola. Procure a direção/secretaria.",
      });
    }

    // ✅ Regra multi-escola:
    // - Permite mesmo e-mail se for do MESMO CPF (mesma pessoa em outra escola)
    // - Bloqueia se o e-mail já estiver ligado a OUTRO CPF
    const [[emailEmUso]] = await pool.query(
      "SELECT id, cpf FROM usuarios WHERE email = ? LIMIT 1",
      [email]
    );

    if (emailEmUso?.id && String(emailEmUso.cpf || "").replace(/\D/g, "") !== cpfLimpo) {
      return res.status(409).json({
        message: "Este e-mail já está em uso. Informe outro e-mail para continuar.",
      });
    }


    const codigo = String(randomInt(100000, 999999));

    // 🔁 Regra: reenviar invalida códigos anteriores (para este usuário e/ou e-mail)
    await pool.query("DELETE FROM otp_codes WHERE usuario_id = ?", [usuario.id]);
    await pool.query("DELETE FROM otp_codes WHERE email = ?", [email]);

    // ✅ Agora usuario_id NUNCA é NULL
    await pool.query(
      "INSERT INTO otp_codes (usuario_id, email, codigo, expira_em) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))",
      [usuario.id, email, codigo]
    );

    await enviarCodigoEmail(email, codigo);

    return res.json({ sucesso: true });
  } catch (err) {
    console.error("Erro ao enviar código de cadastro:", err);
    return res.status(500).json({ message: "Erro no servidor." });
  }
});



/**
 * 4) Confirmar código para cadastro novo
 */
router.post("/confirmar-codigo-cadastro", async (req, res) => {
  const { email, codigo } = req.body;

  try {
    // ✅ Recupera usuario_id do OTP e puxa dados do pré-cadastro (professores OU equipe_escola)
    const [[row]] = await pool.query(
      `
      SELECT
        oc.id            AS otp_id,
        oc.usuario_id    AS usuario_id,
        u.cpf            AS cpf,
        u.escola_id      AS escola_id,
        u.perfil         AS perfil_usuario,
        u.nome           AS nome_usuario,
        p.nome           AS nome_professor,
        p.perfil         AS perfil_professor,
        eq.nome          AS nome_equipe
      FROM otp_codes oc
      JOIN usuarios u
        ON u.id = oc.usuario_id
      LEFT JOIN professores p
        ON REPLACE(REPLACE(p.cpf, '.', ''), '-', '') = REPLACE(REPLACE(u.cpf, '.', ''), '-', '')
       AND p.escola_id = u.escola_id
      LEFT JOIN equipe_escola eq
        ON eq.cpf = REPLACE(REPLACE(u.cpf, '.', ''), '-', '')
       AND eq.escola_id = u.escola_id
      WHERE oc.email = ?
        AND oc.codigo = ?
        AND oc.expira_em > NOW()
      LIMIT 1
      `,
      [email, codigo]
    );

    if (!row) {
      return res.status(400).json({ message: "Código inválido ou expirado." });
    }

    await pool.query("DELETE FROM otp_codes WHERE id = ?", [row.otp_id]);

    // Cascata de nome: professor → equipe_escola → usuarios
    const nomeFinal = row.nome_professor || row.nome_equipe || row.nome_usuario || "";
    // Cascata de perfil: professor → usuarios
    const perfilFinal = row.perfil_professor || row.perfil_usuario || "professor";

    return res.json({
      sucesso: true,
      usuario_id: row.usuario_id,
      cpf: row.cpf,
      escola_id: row.escola_id,
      nome: nomeFinal,
      perfil: perfilFinal,
    });
  } catch (err) {
    console.error("Erro ao confirmar código de cadastro:", err);
    return res.status(500).json({ message: "Erro no servidor." });
  }
});


/**
 * 5) Pré-cadastros por e-mail (PÚBLICO)
 * - Retorna as escolas onde existe pré-cadastro PENDENTE para o e-mail informado.
 * - Critério de "pendente": senha_hash ainda não definida (ajustável depois).
 */
router.get("/pre-cadastros/por-email/:email", async (req, res) => {
  const email = String(req.params?.email || "").trim().toLowerCase();

  if (!email || !email.includes("@")) {
    return res.status(400).json({ ok: false, message: "E-mail inválido." });
  }

  try {
    const [rows] = await pool.query(
      `
      SELECT DISTINCT
        u.escola_id AS id,
        e.nome      AS nome
      FROM usuarios u
      LEFT JOIN escolas e ON e.id = u.escola_id
      WHERE u.email = ?
        AND u.perfil = 'professor'
        AND (u.senha_hash IS NULL OR u.senha_hash = '')
        AND u.escola_id IS NOT NULL
      ORDER BY e.nome ASC
      `,
      [email]
    );

    if (rows.length > 0) {
      return res.json({
        ok: true,
        preCadastroValido: true,
        escolas: rows,
        message: "Pré-cadastro localizado.",
      });
    }

    // ✅ Caso 2: e-mail existe, mas já concluiu cadastro (não é pré-cadastro pendente)
    const [[jaCadastrado]] = await pool.query(
      `
      SELECT id, perfil
      FROM usuarios
      WHERE email = ?
        AND (senha_hash IS NOT NULL AND senha_hash <> '')
      LIMIT 1
      `,
      [email]
    );

    if (jaCadastrado) {
      return res.json({
        ok: true,
        preCadastroValido: false,
        escolas: [],
        jaCadastrado: true,
        message: "Cadastro já concluído para este e-mail. Faça login.",
      });
    }

    // ✅ Caso 3: nada encontrado (nem pendente, nem cadastrado)
    return res.json({
      ok: true,
      preCadastroValido: false,
      escolas: [],
      message: "Não foi possível prosseguir. Procure a direção da escola.",
    });
  } catch (err) {
    console.error("Erro ao buscar pré-cadastros por e-mail:", err);
    return res.status(500).json({ ok: false, message: "Erro no servidor." });
  }
});

/**
 * 6) Validar pré-cadastro do professor (por CPF) — mantido
 * - Agora também retorna múltiplas escolas pendentes, se existirem.
 */
router.post("/validar-professor", async (req, res) => {
  const cpf = String(req.body?.cpf || "").trim();

  if (!cpf) {
    return res.status(400).json({ ok: false, message: "CPF é obrigatório." });
  }

  try {
    const cpfLimpo = String(cpf || "").replace(/\D/g, "");
    if (!cpfLimpo || cpfLimpo.length !== 11) {
      return res.status(400).json({ ok: false, message: "CPF inválido." });
    }

    // ── Busca pré-cadastros pendentes (todos os perfis de membros da escola) ──
    const [rows] = await pool.query(
      `
      SELECT DISTINCT
        u.escola_id AS id,
        e.nome      AS nome,
        COALESCE(p.perfil, u.perfil) AS perfil,
        COALESCE(p.nome, u.nome)     AS nome_pre_cadastrado
      FROM usuarios u
      LEFT JOIN escolas e
        ON e.id = u.escola_id
      LEFT JOIN professores p
        ON REPLACE(REPLACE(p.cpf, '.', ''), '-', '') = REPLACE(REPLACE(u.cpf, '.', ''), '-', '')
       AND p.escola_id = u.escola_id
      WHERE REPLACE(REPLACE(u.cpf, '.', ''), '-', '') = ?
        AND u.perfil NOT IN ('diretor', 'diretor_disciplinar', 'aluno', 'responsavel')
        AND u.escola_id IS NOT NULL
        AND (u.senha_hash IS NULL OR u.senha_hash = '')
      ORDER BY e.nome ASC
      `,
      [cpfLimpo]
    );

    // ✅ Se encontrou pré-cadastro pendente
    if (rows.length > 0) {
      return res.json({
        ok: true,
        preCadastroValido: true,
        escolas: rows,
        jaCadastrado: false,
        message: "Pré-cadastro localizado.",
      });
    }

    // ✅ Caso 2: CPF existe, mas já concluiu cadastro (senha_hash preenchida)
    const [[jaCadastrado]] = await pool.query(
      `
      SELECT id, perfil
      FROM usuarios
      WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ?
        AND perfil NOT IN ('diretor', 'diretor_disciplinar', 'aluno', 'responsavel')
        AND (senha_hash IS NOT NULL AND senha_hash <> '')
      LIMIT 1
      `,
      [cpfLimpo]
    );

    if (jaCadastrado) {
      return res.json({
        ok: true,
        preCadastroValido: false,
        escolas: [],
        jaCadastrado: true,
        message: "Cadastro já concluído para este CPF. Faça login.",
      });
    }

    // ✅ Caso 3: nada encontrado
    return res.json({
      ok: true,
      preCadastroValido: false,
      escolas: [],
      jaCadastrado: false,
      message: "CPF não localizado no pré-cadastro. Procure a direção da escola.",
    });

  } catch (err) {
    console.error("Erro ao validar pré-cadastro:", err);
    res.status(500).json({ ok: false, message: "Erro no servidor." });
  }
});


/**
 * 6) Complementar dados do professor
 */
router.post("/complementar-professor", async (req, res) => {
  const { id, cpf, nome, data_nascimento, sexo, email, celular, escola_id, perfil } = req.body;
  const perfilFinal = perfil || "professor";

  if ((!id && !cpf) || !nome || !data_nascimento || !sexo) {
    return res.status(400).json({ message: "Campos obrigatórios." });
  }

  try {
    let escolaIdFinal = escola_id;

    if (!escola_id && cpf) {
      const cpfLimpoQuery = String(cpf || "").replace(/\D/g, "");
      const [[usuarioExistente]] = await pool.query(
        "SELECT escola_id FROM usuarios WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ? AND perfil = ?",
        [cpfLimpoQuery, perfilFinal]
      );
      escolaIdFinal = usuarioExistente?.escola_id || null;
    }

    // ✅ Descobre o usuarioId alvo (necessário para validar e-mail duplicado)
    let usuarioIdAlvo = id || null;

    if (!usuarioIdAlvo) {
      const cpfLimpo = String(cpf || "").replace(/\D/g, "");
      const [[u]] = await pool.query(
        "SELECT id FROM usuarios WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ? AND escola_id = ? AND perfil = ? LIMIT 1",
        [cpfLimpo, escolaIdFinal, perfilFinal]
      );
      usuarioIdAlvo = u?.id || null;
    }

    if (!usuarioIdAlvo) {
      return res.status(404).json({ message: "Usuário não localizado para complementar." });
    }

    // ✅ Regra multi-escola:
    // - Permite mesmo e-mail se for do MESMO CPF
    // - Bloqueia se o e-mail já estiver ligado a OUTRO CPF
    if (email && typeof email === "string" && email.includes("@")) {
      const cpfLimpoReq = String(cpf || "").replace(/\D/g, "");

      const [[emailEmUso]] = await pool.query(
        "SELECT id, cpf FROM usuarios WHERE email = ? LIMIT 1",
        [email]
      );

      if (emailEmUso?.id && String(emailEmUso.cpf || "").replace(/\D/g, "") !== cpfLimpoReq) {
        return res.status(409).json({
          message: "Este e-mail já está em uso. Informe outro e-mail para continuar.",
        });
      }
    }

    // ✅ Regra multi-escola (CELULAR):
    // - Permite mesmo celular se for do MESMO CPF (mesma pessoa em outra escola)
    // - Bloqueia se o celular já estiver ligado a OUTRO CPF
    if (celular && typeof celular === "string") {
      const cpfLimpoReq = String(cpf || "").replace(/\D/g, "");
      const celLimpoReq = String(celular || "").replace(/\D/g, "");

      // validação básica (aceita 10 ou 11 dígitos)
      if (celLimpoReq.length < 10 || celLimpoReq.length > 11) {
        return res.status(400).json({ message: "Celular inválido." });
      }

      const [rowsCel] = await pool.query(
        "SELECT id, cpf FROM usuarios WHERE celular = ?",
        [celLimpoReq]
      );

      // ✅ Só bloqueia se existir ALGUMA linha com celular igual e CPF diferente
      const existeOutroCpf = Array.isArray(rowsCel) && rowsCel.some((r) => {
        const cpfRow = String(r?.cpf || "").replace(/\D/g, "");
        return cpfRow && cpfRow !== cpfLimpoReq;
      });

      if (existeOutroCpf) {
        return res.status(409).json({
          message: "Este celular já está em uso. Informe outro celular para continuar.",
        });
      }
    }

    // ✅ Atualiza usuários e professores/equipe_disciplinar

    const celularFinal = celular ? String(celular).replace(/\D/g, "") : null;

    await pool.query(
      "UPDATE usuarios SET nome = ?, email = ?, celular = ?, escola_id = ? WHERE id = ? AND perfil = ?",
      [nome, email || null, celularFinal, escolaIdFinal, usuarioIdAlvo, perfilFinal]
    );

    const cpfLimpoFinal = String(cpf || "").replace(/\D/g, "");

    if (perfilFinal === "professor") {
      // Atualiza professores
      await pool.query(
        "UPDATE professores SET nome = ?, data_nascimento = ?, sexo = ? WHERE cpf = ? AND escola_id = ?",
        [nome, data_nascimento, sexo, cpfLimpoFinal, escolaIdFinal]
      );
    } else if (perfilFinal === "disciplinar") {
      // Atualiza equipe_escola
      await pool.query(
        "UPDATE equipe_escola SET nome = ?, email = ? WHERE cpf = ? AND escola_id = ?",
        [nome, email || null, cpfLimpoFinal, escolaIdFinal]
      );
    } else {
      // Demais perfis (coordenador, vice_diretor, supervisor, etc.) → cadastro_membros_escola
      await pool.query(
        "UPDATE cadastro_membros_escola SET nome = ? WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ? AND escola_id = ?",
        [nome, cpfLimpoFinal, escolaIdFinal]
      );
    }

    return res.json({ sucesso: true });
  } catch (err) {
    // ✅ Fallback: se ainda ocorrer duplicidade por corrida/concorrência
    if (err?.code === "ER_DUP_ENTRY" && String(err?.sqlMessage || "").includes("usuarios.email")) {
      return res.status(409).json({
        message: "Este e-mail já está em uso. Informe outro e-mail para continuar.",
      });
    }

    console.error("Erro ao complementar dados:", err);
    return res.status(500).json({ message: "Erro no servidor." });
  }
});


/**
 * 7) Cadastrar senha
 */
router.post("/cadastrar-senha", async (req, res) => {
  const { cpf, senha, perfil, email, celular } = req.body;
  const perfilFinal = perfil || "professor";

  // ✅ Validação forte (mesmas regras do front)
  const senhaValida =
    typeof senha === "string" &&
    senha.length >= 6 &&
    /[A-Za-z]/.test(senha) &&
    /\d/.test(senha) &&
    /[$#@*_]/.test(senha);

  if (!cpf || String(cpf).replace(/\D/g, "").length !== 11) {
    return res.status(400).json({ message: "CPF inválido." });
  }

  if (!senhaValida) {
    return res.status(400).json({
      message:
        "Senha fraca. Use no mínimo 6 caracteres com letras, números e pelo menos 1 destes: $#@*_",
    });
  }

  try {
    const senha_hash = await bcrypt.hash(senha, 10);

    // ✅ Fallback de segurança (CELULAR):
    // - Permite mesmo celular se for do MESMO CPF
    // - Bloqueia se o celular já estiver ligado a OUTRO CPF
    if (celular && typeof celular === "string") {
      const cpfLimpoReq = String(cpf || "").replace(/\D/g, "");
      const celLimpoReq = String(celular || "").replace(/\D/g, "");

      if (celLimpoReq.length < 10 || celLimpoReq.length > 11) {
        return res.status(400).json({ message: "Celular inválido." });
      }

      const [[celEmUso]] = await pool.query(
        "SELECT id, cpf FROM usuarios WHERE celular = ? LIMIT 1",
        [celLimpoReq]
      );

      if (celEmUso?.id && String(celEmUso.cpf || "").replace(/\D/g, "") !== cpfLimpoReq) {
        return res.status(409).json({
          message: "Este celular já está em uso. Informe outro celular para continuar.",
        });
      }
    }

    const cpfLimpoQuery = String(cpf || "").replace(/\D/g, "");
    await pool.query(
      "UPDATE usuarios SET senha_hash = ?, ativo = 1, email = COALESCE(?, email), celular = COALESCE(?, celular) WHERE REPLACE(REPLACE(cpf, '.', ''), '-', '') = ? AND perfil = ?",
      [senha_hash, email || null, celular ? String(celular).replace(/\D/g, "") : null, cpfLimpoQuery, perfilFinal]
    );


    return res.json({ sucesso: true });
  } catch (err) {
    console.error("Erro ao cadastrar senha:", err);
    return res.status(500).json({ message: "Erro no servidor." });
  }
});


/**
 * 8) Enviar código para usuários já cadastrados
 */
router.post("/enviar-codigo", async (req, res) => {
  const { email } = req.body;
  try {
    const [[usuario]] = await pool.query(
      "SELECT id, email FROM usuarios WHERE email=?",
      [email]
    );
    if (!usuario) return res.status(404).json({ message: "Usuário não encontrado." });

    // ── DEMO BYPASS ──────────────────────────────────────────────────────────
    // Conta de demonstração para revisão da Apple/Google:
    // Usa código fixo 123456, sem envio de e-mail (e-mail não existe).
    // O revisor usa o código informado nas Review Notes da App Store.
    const DEMO_EMAILS = ["demo@educamelhor.com.br"];
    const isDemoAccount = DEMO_EMAILS.includes(String(email || "").toLowerCase().trim());

    if (isDemoAccount) {
      const DEMO_CODE = "123456";
      await pool.query("DELETE FROM otp_codes WHERE usuario_id = ?", [usuario.id]);
      await pool.query(
        "INSERT INTO otp_codes (usuario_id, codigo, expira_em) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 24 HOUR))",
        [usuario.id, DEMO_CODE]
      );
      console.log(`[AUTH] Demo account OTP bypass: email=${email}, code=${DEMO_CODE}`);
      return res.json({ sucesso: true, _demo: true });
    }
    // ── FIM DEMO BYPASS ──────────────────────────────────────────────────────

    const codigo = String(randomInt(100000, 999999));

    // 🔁 Regra: reenviar invalida códigos anteriores (para este usuário)
    await pool.query("DELETE FROM otp_codes WHERE usuario_id = ?", [usuario.id]);

    // ✅ Expiração calculada no MySQL (5 minutos)
    await pool.query(
      "INSERT INTO otp_codes (usuario_id, codigo, expira_em) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))",
      [usuario.id, codigo]
    );
    await enviarCodigoEmail(usuario.email, codigo);

    res.json({ sucesso: true });
  } catch (err) {
    console.error("Erro ao enviar código:", err);
    res.status(500).json({ message: "Erro no servidor." });
  }
});



/**
 * RESET DE SENHA (usuário já cadastrado)
 * Fluxo:
 * 1) /reset-senha/enviar-codigo  -> envia OTP
 * 2) /reset-senha/confirmar-codigo -> valida OTP (não consome ainda)
 * 3) /reset-senha/alterar -> valida OTP + senha forte, atualiza senha e consome OTP
 */
router.post("/reset-senha/enviar-codigo", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();

  if (!email || !email.includes("@")) {
    return res.status(400).json({ message: "E-mail inválido." });
  }

  try {
    const [[usuario]] = await pool.query(
      `
      SELECT id, email
      FROM usuarios
      WHERE email = ?
        AND ativo = 1
        AND (senha_hash IS NOT NULL AND senha_hash <> '')
      LIMIT 1
      `,
      [email]
    );

    if (!usuario?.id) {
      return res.status(404).json({ message: "Usuário não encontrado." });
    }

    const codigo = String(randomInt(100000, 999999));

    // 🔁 Reenviar invalida códigos anteriores (por usuário e por e-mail)
    await pool.query("DELETE FROM otp_codes WHERE usuario_id = ?", [usuario.id]);
    await pool.query("DELETE FROM otp_codes WHERE email = ?", [email]);

    await pool.query(
      "INSERT INTO otp_codes (usuario_id, email, codigo, expira_em) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))",
      [usuario.id, email, codigo]
    );

    await enviarCodigoEmail(usuario.email, codigo);

    return res.json({ sucesso: true });
  } catch (err) {
    console.error("Erro ao enviar código de reset de senha:", err);
    return res.status(500).json({ message: "Erro no servidor." });
  }
});

router.post("/reset-senha/confirmar-codigo", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const codigo = String(req.body?.codigo || "").trim();

  if (!email || !email.includes("@")) {
    return res.status(400).json({ message: "E-mail inválido." });
  }
  if (!codigo || codigo.length !== 6) {
    return res.status(400).json({ message: "Código inválido." });
  }

  try {
    const [[row]] = await pool.query(
      `
      SELECT id
      FROM otp_codes
      WHERE email = ?
        AND codigo = ?
        AND expira_em > NOW()
      LIMIT 1
      `,
      [email, codigo]
    );

    if (!row?.id) {
      return res.status(400).json({ message: "Código inválido ou expirado." });
    }

    // ✅ Não consome aqui — consumimos na alteração de senha (para manter o fluxo simples no front)
    return res.json({ sucesso: true });
  } catch (err) {
    console.error("Erro ao confirmar código de reset de senha:", err);
    return res.status(500).json({ message: "Erro no servidor." });
  }
});

router.post("/reset-senha/alterar", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const codigo = String(req.body?.codigo || "").trim();
  const senha = String(req.body?.senha || "");

  // ✅ Mesmas regras do front/cadastrar-senha
  const senhaValida =
    typeof senha === "string" &&
    senha.length >= 6 &&
    /[A-Za-z]/.test(senha) &&
    /\d/.test(senha) &&
    /[$#@*_]/.test(senha);

  if (!email || !email.includes("@")) {
    return res.status(400).json({ message: "E-mail inválido." });
  }
  if (!codigo || codigo.length !== 6) {
    return res.status(400).json({ message: "Código inválido." });
  }
  if (!senhaValida) {
    return res.status(400).json({
      message:
        "Senha fraca. Use no mínimo 6 caracteres com letras, números e pelo menos 1 destes: $#@*_",
    });
  }

  try {
    // 1) valida OTP (e-mail + código + expiração)
    const [[otp]] = await pool.query(
      `
      SELECT id, usuario_id
      FROM otp_codes
      WHERE email = ?
        AND codigo = ?
        AND expira_em > NOW()
      LIMIT 1
      `,
      [email, codigo]
    );

    if (!otp?.id) {
      return res.status(400).json({ message: "Código inválido ou expirado." });
    }

    // 2) valida se usuário ativo existe (contas bloqueadas, desligadas ou aguardando convite não podem se auto-reativar via reset)
    const [[usuario]] = await pool.query(
      `
      SELECT id
      FROM usuarios
      WHERE email = ?
        AND ativo = 1
      LIMIT 1
      `,
      [email]
    );

    if (!usuario?.id) {
      return res.status(403).json({ message: "Conta inativa ou aguardando ativação pelo link de convite." });
    }

    // 3) atualiza senha apenas das contas ativas com o mesmo e-mail (cobre multi-escola sem reativar vínculos encerrados)
    const senha_hash = await bcrypt.hash(senha, 10);

    await pool.query(
      `
      UPDATE usuarios
      SET senha_hash = ?
      WHERE email = ?
        AND ativo = 1
      `,
      [senha_hash, email]
    );

    // 4) consome OTP
    await pool.query("DELETE FROM otp_codes WHERE id = ?", [otp.id]);

    return res.json({ sucesso: true });
  } catch (err) {
    console.error("Erro ao alterar senha (reset):", err);
    return res.status(500).json({ message: "Erro no servidor." });
  }
});

/**
 * 9) Confirmar código para usuário já existente
 */
router.post("/confirmar-cadastro", async (req, res) => {
  const { email, codigo } = req.body;
  try {
    const [[usuario]] = await pool.query(
      "SELECT id FROM usuarios WHERE email=?",
      [email]
    );
    if (!usuario) return res.status(404).json({ message: "Usuário não encontrado." });

    // ── DEMO BYPASS ──────────────────────────────────────────────────────────
    // Conta demo para revisao Apple/Google: aceita codigo fixo sem consultar banco.
    const DEMO_EMAILS_CONFIRMAR = ["demo@educamelhor.com.br"];
    const DEMO_CODE_CONFIRMAR   = "123456";
    if (DEMO_EMAILS_CONFIRMAR.includes(String(email || "").toLowerCase().trim()) &&
        String(codigo || "").trim() === DEMO_CODE_CONFIRMAR) {
      console.log(`[AUTH] Demo bypass /confirmar-cadastro: email=${email}`);
      return res.json({ sucesso: true });
    }
    // ── FIM DEMO BYPASS ──────────────────────────────────────────────────────

    const [[otp]] = await pool.query(
      "SELECT * FROM otp_codes WHERE usuario_id=? AND codigo=? AND expira_em > NOW()",
      [usuario.id, codigo]
    );
    if (!otp) return res.status(400).json({ message: "C\u00f3digo inv\u00e1lido ou expirado." });

    await pool.query("DELETE FROM otp_codes WHERE id = ?", [otp.id]);
    res.json({ sucesso: true });
  } catch (err) {
    console.error("Erro ao confirmar código:", err);
    res.status(500).json({ message: "Erro no servidor." });
  }
});


/**
 * 2.1) Confirmar Escola (multi-escola) — emite token com escola_id correto
 */
router.post("/confirmar-escola", async (req, res) => {
  const { usuarioId, escola_id, usuario_ctx_id } = req.body;

  try {
    const escolaId = Number(escola_id);
    if (!usuarioId || !escolaId) {
      return res.status(400).json({ message: "usuarioId e escola_id são obrigatórios." });
    }

    const [[usuarioBase]] = await pool.query(
      `SELECT id, nome, cpf, email, celular, perfil
       FROM usuarios
       WHERE id = ?
       LIMIT 1`,
      [usuarioId]
    );

    if (!usuarioBase) {
      return res.status(404).json({ message: "Usuário não localizado." });
    }

    // ✅ Valida vínculo por CONTEXTO (usuario_ctx_id) — obrigatório para multi-perfil
    const ctxId = Number(usuario_ctx_id);

    if (!ctxId) {
      return res.status(400).json({ message: "usuario_ctx_id é obrigatório para confirmar a escola." });
    }

    const cpfBaseNorm = String(usuarioBase.cpf || "").replace(/\D/g, "");
    const emailBaseNorm = String(usuarioBase.email || "").trim().toLowerCase();
    const [[usuarioEscola]] = await pool.query(
      `
      SELECT u.id, u.nome, u.cpf, u.escola_id, u.perfil, COALESCE(NULLIF(TRIM(e.apelido), ''), e.nome) AS nome_escola
      FROM usuarios u
      INNER JOIN escolas e ON e.id = u.escola_id
      WHERE u.id = ?
        AND u.ativo = 1
        AND u.escola_id = ?
        AND (u.senha_hash IS NOT NULL AND u.senha_hash <> '')
        AND LOWER(COALESCE(u.perfil, '')) NOT IN (
          'super_admin', 'admin_global', 'admin', 'ceo', 'plataforma',
          'chefe_regional', 'coordenador_regional', 'servidor_regional', 'contador'
        )
        AND (
          (? <> '' AND u.cpf IS NOT NULL AND REPLACE(REPLACE(REPLACE(u.cpf, '.', ''), '-', ''), '/', '') = ?)
          OR
          (? <> '' AND u.email IS NOT NULL AND LOWER(TRIM(u.email)) = ?)
        )
      LIMIT 1
      `,
      [ctxId, escolaId, cpfBaseNorm, cpfBaseNorm, emailBaseNorm, emailBaseNorm]
    );

    if (!usuarioEscola) {
      return res.status(403).json({ message: "Você não possui vínculo válido com esta escola." });
    }

    const { perfis, permissoes } = await carregarRbac(usuarioEscola.id, usuarioEscola.escola_id);
    const escola_origem_ce = await resolveEscolaOrigem(pool, usuarioEscola.escola_id);
    const ctxEscolaCe = await obterContextoGovernancaEscola(pool, usuarioEscola.escola_id);
    if (ctxEscolaCe && !ctxEscolaCe.escolaAtiva && !PERFIS_SUPER.has(String(usuarioEscola.perfil || "").toLowerCase())) {
      return res.status(403).json({ message: "Esta unidade escolar encontra-se suspensa ou bloqueada." });
    }

    let horariosJtiCe = undefined;
    if (ctxEscolaCe?.isHorariosStandalone) {
      horariosJtiCe = randomBytes(16).toString("hex");
      const { ip: ipCe } = extrairIpClienteESubnet(req);
      await registrarSessaoUnicaHorarios(pool, {
        usuarioId: usuarioEscola.id,
        escolaId: usuarioEscola.escola_id,
        sessionJti: horariosJtiCe,
        deviceFp: req.body?.device_fp || null,
        ipOrigem: ipCe,
      });
    }

    const token = jwt.sign(
      {
        scope: "escola",

        // ✅ compatibilidade (front antigo pode ler usuarioId; novo pode ler usuario_id)
        usuario_id: usuarioEscola.id,
        usuarioId: usuarioEscola.id, // ✅ id do contexto escolhido

        escola_id: usuarioEscola.escola_id,
        escola_origem: escola_origem_ce,
        nome_escola: usuarioEscola.nome_escola || null,
        perfil: usuarioEscola.perfil || "aluno", // ✅ perfil REAL do contexto
        perfis,
        permissoes,
        ...(horariosJtiCe ? { horarios_jti: horariosJtiCe } : {}),
      },
      getJwtSecret(),
      { expiresIn: "8h" }
    );

    const fotoUrlEscola = await buscarFotoUsuario(usuarioEscola.id, usuarioEscola.escola_id);
    const cpfEscolaLimpo = String(usuarioEscola.cpf || usuarioBase.cpf || "").replace(/\D/g, "");

    // Buscar módulos ativos + tipo da escola
    const modulos_ativos_ce = await resolveModulosAtivos(pool, usuarioEscola.escola_id, usuarioEscola.perfil);
    const escola_tipo_ce = await resolveEscolaTipo(pool, usuarioEscola.escola_id);

    return res.json({
      token,
      nome: usuarioEscola.nome || usuarioBase.nome || "Usuário",
      cpf: cpfEscolaLimpo,
      foto_url: fotoUrlEscola,
      escola_id: usuarioEscola.escola_id,
      escola_origem: escola_origem_ce,
      modo_contratacao: ctxEscolaCe?.modo_contratacao || "ERP_COMPLETO",
      tipo_rede: ctxEscolaCe?.tipo_rede || null,
      nome_escola: usuarioEscola.nome_escola || "Escola não definida",
      perfil: usuarioEscola.perfil || "aluno",
      perfis,
      permissoes,
      modulos_ativos: modulos_ativos_ce,
      escola_tipo: escola_tipo_ce,
    });
  } catch (err) {
    console.error("Erro ao confirmar escola:", err);
    res.status(500).json({ message: "Erro no servidor." });
  }
});


/**
 * 10) Upload de foto do professor (opcional)
 * - Salva arquivo em /uploads/professores
 * - Persiste o caminho em professores.foto (cpf + escola_id)
 */

router.post("/upload-foto-professor", (req, res) => {
  uploadFoto.single("foto")(req, res, async (err) => {
    try {
      // ✅ Erros do multer (tamanho/tipo/etc.)
      if (err) {
        if (err?.code === "LIMIT_FILE_SIZE") {
          return res.status(413).json({ message: "Arquivo muito grande. Limite: 2MB." });
        }

        if (err?.message === "TIPO_ARQUIVO_INVALIDO") {
          return res.status(400).json({ message: "Formato inválido. Envie JPEG, PNG ou WEBP." });
        }

        console.error("Erro no multer (upload foto):", err);
        return res.status(400).json({ message: "Falha no upload da foto." });
      }

      const cpfLimpo = String(req.body?.cpf || "").replace(/\D/g, "");
      const escolaId = Number(req.body?.escola_id);

      if (!cpfLimpo || cpfLimpo.length !== 11) {
        return res.status(400).json({ message: "CPF inválido." });
      }
      if (!escolaId) {
        return res.status(400).json({ message: "Escola é obrigatória." });
      }
      if (!req.file) {
        return res.status(400).json({ message: "Arquivo não enviado." });
      }

      // Caminho relativo salvo no banco (compatível com VARCHAR/TEXT)
      const fotoPath = `/uploads/professores/${req.file.filename}`;

      await pool.query(
        "UPDATE professores SET foto = ? WHERE cpf = ? AND escola_id = ?",
        [fotoPath, cpfLimpo, escolaId]
      );

      return res.json({ sucesso: true, foto: fotoPath });
    } catch (e) {
      console.error("Erro ao fazer upload da foto:", e);
      return res.status(500).json({ message: "Erro no servidor." });
    }
  });
});


// ─── GET /api/auth/modulos ───────────────────────────────────────────────────
// Retorna modulos_ativos atualizados para o usuário logado.
// Chamado pelo Sidebar para sincronizar sem logout/login após CEO ou Diretor
// mudarem configuração de módulos. Usa resolveModulosAtivos (mesma lógica do login).
router.get('/modulos', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.json({ ok: false, modulos_ativos: [] });

    let payload;
    try {
      payload = jwt.verify(token, getJwtSecret());
    } catch {
      return res.json({ ok: false, modulos_ativos: [] });
    }

    const { escola_id, perfil, scope, cargo_regional, regional_id } = payload;

    // ── Esfera CRE: retorna módulos exclusivos da Regional modulados pelo CEO ──
    const perfilJwtNorm = String(perfil || '').toLowerCase().trim();
    if (
      String(scope || '').toLowerCase() === 'cre' ||
      PERFIS_CRE.has(perfilJwtNorm)
    ) {
      const modulosCre = await resolveModulosCreDinamico(pool, regional_id, cargo_regional);
      return res.json({ ok: true, modulos_ativos: modulosCre, escola_origem: null });
    }

    if (String(scope || '').toLowerCase() === 'contabilidade' || perfilJwtNorm === 'contador') {
      return res.json({
        ok: true,
        modulos_ativos: ['financeiro', 'financeiro.pdaf'],
        escola_origem: 'publica',
      });
    }

    // Sem escola_id → acesso irrestrito apenas para contas globais (CEO, super_admin)
    if (!escola_id) return res.json({ ok: true, modulos_ativos: null, escola_origem: null });

    // Usa resolveModulosAtivos com perfil do JWT + resolveEscolaOrigem + contexto Dual-Mode em paralelo
    const [modulos_ativos, escola_origem, ctxGov] = await Promise.all([
      resolveModulosAtivos(pool, escola_id, perfil || 'diretor', cargo_regional, regional_id),
      resolveEscolaOrigem(pool, escola_id),
      obterContextoGovernancaEscola(pool, escola_id),
    ]);

    return res.json({
      ok: true,
      modulos_ativos,
      escola_origem,
      modo_contratacao: ctxGov?.modo_contratacao || 'ERP_COMPLETO',
      tipo_rede: ctxGov?.tipo_rede || null,
    });
  } catch (err) {
    console.error('[AUTH/modulos] erro:', err);
    return res.json({ ok: false, modulos_ativos: [] });
  }
});



export default router;
