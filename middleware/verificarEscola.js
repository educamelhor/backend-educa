import pool from "../db.js";
import { validarAcessoContabilUnidade } from "../services/contabilidadeSchemaService.js";

export async function verificarEscola(req, res, next) {
  try {
    // ── CORS preflight: OPTIONS passa direto ──────────────────────────────────
    if (req.method === "OPTIONS") return next();

    const scope = String(req.user?.scope || "escola").toLowerCase().trim();

    // 🔒 Governança de escopo: tokens de plataforma ou CRE NÃO podem acessar rotas exclusivas de escola
    if (scope === "plataforma") {
      return res.status(403).json({
        ok: false,
        message: "Token de plataforma não pode acessar contexto escolar.",
      });
    }
    if (scope === "cre") {
      return res.status(403).json({
        ok: false,
        message:
          "Token de Coordenação Regional (CRE) não pode acessar contexto exclusivo de unidade escolar.",
      });
    }

    const fromHeader = req.headers?.["x-escola-id"];
    const fromQuery = req.query?.escola_id;
    const fromBody = req.body?.escola_id;

    // ── Escopo CONTABILIDADE (Multi-Unidade: Escolas UExL + Regionais UExR) ──
    if (scope === "contabilidade") {
      const fullPath = String(req.originalUrl || req.baseUrl || req.url || "")
        .split("?")[0]
        .toLowerCase();

      // Isolamento estrito LGPD: contador externo JAMAIS acessa rotas pedagógicas, alunos, notas ou ocorrências
      const rotaFinanceiraAutorizada =
        fullPath.startsWith("/api/financeiro") || fullPath.startsWith("/financeiro");

      if (!rotaFinanceiraAutorizada) {
        return res.status(403).json({
          ok: false,
          code: "ESCOPO_CONTABIL_RESTRITO_LGPD",
          message:
            "Acesso restrito (LGPD): o perfil Contabilidade possui escopo exclusivo para Prestação de Contas Financeira (PDAF).",
        });
      }

      const targetRaw = fromHeader ?? fromQuery ?? fromBody;
      const targetEscolaId = Number(targetRaw);
      if (!targetRaw || Number.isNaN(targetEscolaId) || targetEscolaId <= 0) {
        return res.status(400).json({
          ok: false,
          code: "UNIDADE_NAO_SELECIONADA",
          message:
            "Selecione uma Unidade Executora (Escola ou Regional) ativa na sua carteira contábil.",
        });
      }

      const escritorioId = Number(req.user?.escritorio_id || 0);
      const validacao = await validarAcessoContabilUnidade(pool, escritorioId, targetEscolaId);
      if (!validacao.ok) {
        return res.status(validacao.status || 403).json({
          ok: false,
          code: validacao.code || "ACESSO_CONTABIL_NEGADO",
          message: validacao.message || "Sem vínculo contábil ativo para esta unidade.",
        });
      }

      // Régua de inadimplência: bloqueia mutações e exportação oficial SEI após vencimento + tolerância
      if (validacao.somenteLeitura) {
        const metodoMutacao = req.method !== "GET" && req.method !== "HEAD";
        const rotaExportacaoOficial = /\/(espelho|pdf|xlsx|export|enviar)/i.test(fullPath);
        if (metodoMutacao || rotaExportacaoOficial) {
          return res.status(402).json({
            ok: false,
            code: "ASSINATURA_UNIDADE_VENCIDA",
            message:
              validacao.motivoSomenteLeitura ||
              "Assinatura vencida para esta unidade. Renove na sua Carteira Contábil para continuar lançando ou exportar o Espelho SEI.",
          });
        }
      }

      req.escola_id = targetEscolaId;
      req.vinculo_contabil = validacao.vinculo;
      if (req.user) {
        req.user.escola_id = targetEscolaId;
      }
      return next();
    }

    // ── Escopo ESCOLA (Usuários internos da unidade escolar) — Blindagem Anti-IDOR ──
    const fromToken =
      req.user?.escola_id ??
      req.user?.escolaId ??
      req.user?.school_id ??
      req.user?.schoolId;

    const tokenEscolaId = Number(fromToken);
    const clientSentRaw = fromHeader ?? fromQuery ?? fromBody;
    const clientEscolaId =
      clientSentRaw !== undefined && clientSentRaw !== null && String(clientSentRaw).trim() !== ""
        ? Number(clientSentRaw)
        : null;

    if (tokenEscolaId && !Number.isNaN(tokenEscolaId) && tokenEscolaId > 0) {
      // Bloqueia tentativa de IDOR horizontal (enviar x-escola-id de outra escola)
      if (
        clientEscolaId !== null &&
        !Number.isNaN(clientEscolaId) &&
        clientEscolaId > 0 &&
        clientEscolaId !== tokenEscolaId
      ) {
        return res.status(403).json({
          ok: false,
          code: "IDOR_ESCOLA_BLOQUEADO",
          message:
            "Acesso negado: sua credencial pertence exclusivamente à sua unidade escolar de origem.",
        });
      }

      req.escola_id = tokenEscolaId;
      if (req.user) req.user.escola_id = tokenEscolaId;
      return next();
    }

    // Fallback estrito apenas para tokens legados sem escola_id embutido (se houver)
    const fallbackId = Number(clientEscolaId);
    if (!fallbackId || Number.isNaN(fallbackId) || fallbackId <= 0) {
      return res.status(400).json({
        ok: false,
        message: "Escola não informada ou sessão escolar inválida.",
      });
    }

    req.escola_id = fallbackId;
    if (req.user && req.user.escola_id == null) {
      req.user.escola_id = fallbackId;
    }

    return next();
  } catch (err) {
    console.error("❌ Erro ao verificar escola:", err?.message || err);
    return res.status(500).json({ ok: false, message: "Erro ao verificar escola." });
  }
}
