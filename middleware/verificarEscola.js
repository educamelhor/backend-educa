import pool from "../db.js";
import { validarAcessoContabilUnidade } from "../services/contabilidadeSchemaService.js";
import {
  obterContextoGovernancaEscola,
  validarSessaoUnicaHorarios,
  avaliarMutacaoDnaEstruturalHorarios,
  verificarOuAutorizarDispositivoHorarios,
  extrairIpClienteESubnet,
} from "../services/escolaHorariosSchemaService.js";

const PREFIXOS_AUTORIZADOS_HORARIOS_STANDALONE = [
  "/api/etapas",
  "/api/turnos",
  "/api/disciplinas",
  "/api/turmas",
  "/api/agrupamentos",
  "/api/cargas-horarias",
  "/api/professores",
  "/api/modulacao",
  "/api/grade",
  "/api/disponibilidades",
  "/api/preferencias",
  "/api/escola/configuracao-grade",
  "/api/config-pedagogica",
  "/api/horarios-assinatura",
  "/api/escolas",
  "/api/escola-logos",
  "/api/suporte",
  "/api/usuarios",
  "/api/secretaria/virada-ano",
];

function rotaPermitidaHorariosStandalone(fullPath) {
  const p = String(fullPath || "").toLowerCase();
  const matchBase = PREFIXOS_AUTORIZADOS_HORARIOS_STANDALONE.some(
    (pref) => p === pref || p.startsWith(`${pref}/`)
  );
  if (!matchBase) return false;

  // Bloqueia sub-rotas exclusivas do ERP/EDUCADF dentro de /api/professores e /api/turmas
  if (p.startsWith("/api/professores/")) {
    if (/\/(chamada|educadf|notas|boletim|diario|avaliacoes|planos)/i.test(p)) {
      return false;
    }
  }
  if (p.startsWith("/api/turmas/") && /\/alunos\b/i.test(p)) {
    return false;
  }
  return true;
}

export async function verificarEscola(req, res, next) {
  try {
    // ── CORS preflight: OPTIONS passa direto ──────────────────────────────────
    if (req.method === "OPTIONS") return next();

    const scope = String(req.user?.scope || "escola").toLowerCase().trim();
    const fullPath = String(req.originalUrl || req.baseUrl || req.url || "")
      .split("?")[0]
      .toLowerCase();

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

    let resolvedEscolaId = null;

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
      resolvedEscolaId = tokenEscolaId;
    } else {
      // Fallback estrito apenas para rotas públicas pré-login ou tokens legados sem escola_id embutido
      const fallbackId = Number(clientEscolaId);
      if (!fallbackId || Number.isNaN(fallbackId) || fallbackId <= 0) {
        return res.status(400).json({
          ok: false,
          message: "Escola não informada ou sessão escolar inválida.",
        });
      }
      resolvedEscolaId = fallbackId;
    }

    // 🔒 Governança Zero-Trust da Unidade Escolar (Status + Isolamento Dual-Mode Horários)
    const perfilUsuario = String(req.user?.perfil || "").toLowerCase().trim();
    const isSuperAdmin = ["super_admin", "admin_global", "ceo", "plataforma"].includes(
      perfilUsuario
    );

    if (!isSuperAdmin) {
      const ctx = await obterContextoGovernancaEscola(pool, resolvedEscolaId);
      if (!ctx) {
        return res.status(404).json({
          ok: false,
          code: "ESCOLA_NAO_ENCONTRADA",
          message: "Unidade escolar não encontrada.",
        });
      }

      if (!ctx.escolaAtiva) {
        return res.status(403).json({
          ok: false,
          code: "ESCOLA_SUSPENSA",
          message:
            "Esta unidade escolar encontra-se suspensa ou inativa. Entre em contato com o suporte Educa.Melhor.",
        });
      }

      req.escola_contexto = ctx;

      if (ctx.isHorariosStandalone) {
        if (!rotaPermitidaHorariosStandalone(fullPath)) {
          return res.status(403).json({
            ok: false,
            code: "ESCOPO_HORARIOS_STANDALONE",
            message:
              "Esta unidade possui assinatura exclusiva do módulo Educa Horários. Para contratar o sistema acadêmico completo, acesse Assinatura & Faturas.",
          });
        }

        // Anti-compartilhamento de login entre múltiplas escolas/computadores simultâneos
        const uidSessao = Number(req.user?.usuario_id || req.user?.usuarioId || req.user?.id || 0);
        if (uidSessao > 0) {
          const sessaoValida = await validarSessaoUnicaHorarios(
            pool,
            uidSessao,
            req.user?.horarios_jti || null
          );
          if (!sessaoValida) {
            return res.status(401).json({
              ok: false,
              code: "SESSAO_SIMULTANEA_ENCERRADA",
              message:
                "Sua sessão foi encerrada porque este login foi conectado em outro computador ou navegador.",
            });
          }
        }

        const isRotaBilling = fullPath.startsWith("/api/horarios-assinatura");
        if (!isRotaBilling) {
          // 1) Assinatura vencida além da tolerância OU período de avaliação gratuita (7 dias) expirado -> somente leitura
          if (ctx.somenteLeitura && req.method !== "GET" && req.method !== "HEAD") {
            return res.status(402).json({
              ok: false,
              code: ctx.trialExpirado ? "TRIAL_HORARIOS_EXPIRADO" : "ASSINATURA_HORARIOS_VENCIDA",
              message: ctx.trialExpirado
                ? "Seu período gratuito de avaliação (7 dias) encerrou. Ative sua Licença Anual em Assinatura & Faturas para continuar editando, publicando e imprimindo seus horários."
                : "Sua licença anual do Educa Horários venceu. Renove em Assinatura & Faturas para editar ou publicar grades.",
            });
          }

          // 2) Modo Avaliação/Trial -> permite montar toda a estrutura e gerar rascunhos na tela,
          //    mas exige assinatura ativa para Publicar Oficialmente (direto ou via cenários)
          const tentaPublicarDiretoCenario =
            /^\/api\/grade\/cenarios\/\d+\/aplicar\b/i.test(fullPath) &&
            Boolean(req.body?.publicar_direto);
          if (
            !ctx.liberadoPublicarExportar &&
            (/^\/api\/grade\/(publish|publicar)\b/i.test(fullPath) || tentaPublicarDiretoCenario)
          ) {
            return res.status(402).json({
              ok: false,
              code: "PAYWALL_ASSINATURA_HORARIOS",
              message:
                "Ative sua Licença Anual do Educa Horários em Assinatura & Faturas para publicar oficialmente e liberar a impressão e exportação completa.",
            });
          }

          // 3) Cota de 3 Computadores Autorizados (via query param CORS-safe `_eh_fp`, body `device_fp` ou header)
          const fpHeader = String(
            req.query?._eh_fp || req.body?.device_fp || req.headers?.["x-horarios-device-fp"] || ""
          ).trim();
          if (ctx.liberadoPublicarExportar && fpHeader.length >= 10 && req.method !== "GET" && req.method !== "HEAD") {
            const { ip: ipDevReq, subnet: subDevReq } = extrairIpClienteESubnet(req);
            const checkDisp = await verificarOuAutorizarDispositivoHorarios(pool, {
              escolaId: resolvedEscolaId,
              deviceFp: fpHeader,
              userAgent: String(req.headers?.["user-agent"] || ""),
              ipOrigem: ipDevReq,
              ipSubnet: subDevReq,
              autoRegistrarSlotsIniciais: true,
            });
            if (!checkDisp.ok) {
              return res.status(checkDisp.status || 403).json(checkDisp);
            }
          }

          // 4) Proteção Anti-Rateio do DNA Estrutural (impede apagar/substituir escola inteira ou enfiar outra escola após 1º PDF/Excel)
          if (ctx.liberadoPublicarExportar && req.method !== "GET" && req.method !== "HEAD") {
            const checkDna = await avaliarMutacaoDnaEstruturalHorarios(pool, {
              escolaId: resolvedEscolaId,
              usuarioId: uidSessao || null,
              ctx,
              method: req.method,
              fullPath,
              body: req.body || {},
              req,
            });
            if (!checkDna.ok) {
              return res.status(checkDna.status || 403).json(checkDna);
            }
          }
        }
      }
    }

    req.escola_id = resolvedEscolaId;
    if (req.user) {
      req.user.escola_id = resolvedEscolaId;
    }

    return next();
  } catch (err) {
    console.error("❌ Erro ao verificar escola:", err?.message || err);
    return res.status(500).json({ ok: false, message: "Erro ao verificar escola." });
  }
}
