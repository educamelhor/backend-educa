// routes/financeiro_particular.js
// ============================================================================
// EDUCA.MELHOR — Rotas REST do Módulo Financeiro (Trilho Rede Particular)
// Montado em: /api/financeiro/particular (protegido por autenticarToken + verificarEscola)
//
// Submódulos:
//   1. financeiro.mensalidades  -> /planos
//   2. financeiro.contratos     -> /contratos
//   3. financeiro.boletos_pix   -> /config, /titulos, /titulos/:id/emitir-cobranca...
//   4. financeiro.inadimplencia -> /inadimplencia, /inadimplencia/acordos, /rematricula/elegibilidade
//   5. financeiro.caixa_dre     -> /caixa-dre, /caixa-dre/lancamentos
//   +  Portal Responsável Fin.  -> /portal-responsavel/titulos (Hard 403 p/ perfil ALUNO)
// ============================================================================

import crypto from "crypto";
import express from "express";
import pool from "../db.js";
import {
  TETO_MULTA_CDC_PERCENTUAL,
  TETO_JUROS_MENSAL_PERCENTUAL,
  PERFIS_GESTAO_FINANCEIRA_ESCOLA,
  CATEGORIAS_CAIXA_DRE,
  FinanceiroRegulatorioError,
  toCents,
  centsToDecimal,
  hojeIsoBrasilia,
  decodificarChaveAsaasEntrada,
  encryptByokSecret,
  maskByokSecret,
  isMaskedSecretInput,
  validarEncargosMoratoriosCdc,
  validarProibicaoSobretaxaInclusaoLbi,
  validarIsolamentoPedagogicoLei9870,
  garantirBloqueioExposicaoAluno,
  calcularEncargosMoraProRata,
  ensureFinanceiroParticularSchema,
  obterCredenciaisByokEscola,
  obterOuCriarSacadoAsaasByok,
  emitirCobrancaRegistradaAsaasByok,
  consultarCobrancaAsaasByok,
  cancelarCobrancaAsaasByok,
  calcularVereditoRematriculaLei9870,
  avaliarElegibilidadeFinanceiraRematricula,
  resolverCategoriaCaixaDre,
  consolidarDreCaixaParticular,
} from "../services/financeiroParticularService.js";

const router = express.Router();

function getEscolaIdReq(req) {
  return Number(
    req.escola_id ||
      req.user?.escola_id ||
      req.headers?.["x-escola-id"] ||
      0
  );
}

function getUsuarioAuditLabel(req) {
  const nome = String(req.user?.nome || "").trim();
  const perfil = String(req.user?.perfil || "").trim();
  if (nome && perfil) return `${nome} (${perfil})`;
  return nome || perfil || "gestor";
}

function parseAnoLetivo(val) {
  const n = Number(val);
  if (Number.isInteger(n) && n >= 2024 && n <= 2100) return n;
  return new Date().getFullYear();
}

function construirDataVencimentoIso(ano, mes1a12, dia1a28) {
  const y = Number(ano);
  const m = Number(mes1a12);
  const ultimoDiaMes = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const d = Math.min(Math.max(1, Number(dia1a28 || 10)), ultimoDiaMes);
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function resolverWebhookPublicBaseUrl(req) {
  const envUrl = String(
    process.env.PUBLIC_API_URL || process.env.API_BASE_URL || ""
  )
    .trim()
    .replace(/\/+$/, "");
  if (envUrl) return envUrl;
  const proto = String(req.headers?.["x-forwarded-proto"] || req.protocol || "https")
    .split(",")[0]
    .trim();
  const host = String(req.headers?.["x-forwarded-host"] || req.headers?.host || "api.sistemaeducamelhor.com.br")
    .split(",")[0]
    .trim();
  return `${proto}://${host}`;
}

function responderErroFinanceiro(res, err, fallbackMsg = "Erro interno no módulo financeiro particular.") {
  if (err instanceof FinanceiroRegulatorioError) {
    return res.status(err.status || 422).json({
      ok: false,
      code: err.code || "VIOLACAO_REGULATORIA",
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  console.error("[FINANCEIRO_PARTICULAR]", err);
  return res.status(500).json({ ok: false, message: fallbackMsg });
}

// ── Guard Global Anti-Constrangimento de Estudante Menor (Lei 9.870/99 Art. 6º + CDC Art. 42) ──
router.use((req, res, next) => {
  try {
    garantirBloqueioExposicaoAluno(req.user);
    return next();
  } catch (err) {
    return responderErroFinanceiro(res, err);
  }
});

// ── RBAC Estrito + Governança CEO para Rotas de Gestão Interna da Instituição Particular ──
const PERFIS_SUPER_PARTICULAR = new Set([
  "super_admin",
  "admin_global",
  "ceo",
  "plataforma",
]);

function normalizarPerfilGovParticular(raw) {
  const p = String(raw || "").toLowerCase().trim();
  if (p === "secretario") return "secretaria";
  if (p === "coordenador") return "coordenacao";
  if (p === "supervisor") return "supervisor_pedagogico";
  return p;
}

async function requireGestaoFinanceiraEscola(req, res, next) {
  try {
    if (req.method === "OPTIONS") return next();
    const escolaId = getEscolaIdReq(req);
    if (!escolaId || escolaId <= 0) {
      return res.status(400).json({
        ok: false,
        code: "ESCOLA_ID_OBRIGATORIO",
        message: "Contexto de unidade escolar não identificado no token autenticado.",
      });
    }

    const scope = String(req.user?.scope || "escola").toLowerCase().trim();
    const perfil = normalizarPerfilGovParticular(req.user?.perfil);

    if (scope === "contabilidade" || PERFIS_SUPER_PARTICULAR.has(perfil)) {
      req.escola_id_particular = escolaId;
      return next();
    }

    if (!PERFIS_GESTAO_FINANCEIRA_ESCOLA.has(perfil)) {
      return res.status(403).json({
        ok: false,
        code: "RBAC_GESTAO_FINANCEIRA_NEGADA",
        message:
          "Acesso restrito aos perfis de Direção e Gestão Financeira/Administrativa da instituição.",
      });
    }

    const db = req.db || pool;
    const [[liberado]] = await db.query(
      `SELECT 1 AS ok
         FROM escola_perfil_modulos
        WHERE escola_id = ?
          AND perfil = ?
          AND ativo = 1
          AND (
            modulo = 'financeiro'
            OR modulo IN (
              'financeiro.mensalidades',
              'financeiro.boletos_pix',
              'financeiro.contratos',
              'financeiro.inadimplencia',
              'financeiro.caixa_dre'
            )
          )
        LIMIT 1`,
      [escolaId, perfil]
    );

    if (!liberado) {
      return res.status(403).json({
        ok: false,
        code: "MODULO_FINANCEIRO_PARTICULAR_NAO_LIBERADO_CEO",
        message:
          "O Módulo Financeiro (Rede Particular) não está habilitado para este perfil na governança central.",
      });
    }

    req.escola_id_particular = escolaId;
    return next();
  } catch (err) {
    console.error("[FINANCEIRO_PARTICULAR][RBAC]", err?.message || err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao validar permissão de acesso ao Módulo Financeiro Particular.",
    });
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// 0. PORTAL EXCLUSIVO DO RESPONSÁVEL FINANCEIRO (ANTI-IDOR & ZERO EXPOSIÇÃO AO ALUNO)
// ══════════════════════════════════════════════════════════════════════════════

router.get("/portal-responsavel/titulos", async (req, res) => {
  const db = req.db || pool;
  try {
    garantirBloqueioExposicaoAluno(req.user);
    const escolaId = getEscolaIdReq(req);
    const responsavelId = Number(req.user?.responsavel_id || 0);
    if (!escolaId || !responsavelId) {
      return res.status(403).json({
        ok: false,
        code: "ACESSO_RESTRITO_RESPONSAVEL_FINANCEIRO",
        message:
          "Consulta permitida exclusivamente ao Responsável Financeiro autenticado no vínculo contratual.",
      });
    }

    await ensureFinanceiroParticularSchema(db);
    const [rows] = await db.query(
      `SELECT
         t.id, t.ano_letivo, t.contrato_id, t.aluno_id,
         a.estudante AS aluno_nome,
         c.numero_contrato,
         t.origem_titulo, t.numero_parcela, t.total_parcelas,
         t.competencia, t.descricao,
         DATE_FORMAT(t.data_vencimento, '%Y-%m-%d') AS data_vencimento,
         t.valor_bruto, t.valor_desconto, t.valor_liquido,
         t.multa_percentual, t.juros_mensal_percentual, t.status,
         t.invoice_url, t.boleto_url, t.boleto_linha_digitavel,
         t.pix_qrcode_base64, t.pix_copia_cola,
         DATE_FORMAT(t.data_pagamento, '%Y-%m-%d') AS data_pagamento,
         t.valor_pago
       FROM financeiro_part_titulos t
       INNER JOIN financeiro_part_contratos c
         ON c.id = t.contrato_id AND c.escola_id = t.escola_id
       LEFT JOIN alunos a
         ON a.id = t.aluno_id AND a.escola_id = t.escola_id
       WHERE t.escola_id = ?
         AND t.responsavel_financeiro_id = ?
         AND t.status NOT IN ('CANCELADO', 'SUBSTITUIDO_ACORDO')
       ORDER BY t.data_vencimento ASC, t.id ASC`,
      [escolaId, responsavelId]
    );

    const titulos = (rows || []).map((r) => {
      const mora = calcularEncargosMoraProRata({
        valorLiquidoBase: r.valor_liquido,
        dataVencimentoIso: r.data_vencimento,
        multaPercentual: r.multa_percentual,
        jurosMensalPercentual: r.juros_mensal_percentual,
        status: r.status,
      });
      return {
        ...r,
        status_efetivo:
          r.status === "PENDENTE" && mora.vencido ? "VENCIDO" : r.status,
        encargos_mora: mora,
      };
    });

    return res.json({ ok: true, titulos });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao consultar títulos do responsável financeiro.");
  }
});

// Zero Auto-Quitação: ação do pagador grava APENAS AGUARDANDO_CONFIRMACAO (mantém travas até baixa bancária)
router.post("/portal-responsavel/titulos/:id/informar-pagamento", async (req, res) => {
  const db = req.db || pool;
  try {
    garantirBloqueioExposicaoAluno(req.user);
    const escolaId = getEscolaIdReq(req);
    const responsavelId = Number(req.user?.responsavel_id || 0);
    const tituloId = Number(req.params.id);
    if (!escolaId || !responsavelId || !tituloId) {
      return res.status(403).json({
        ok: false,
        code: "ACESSO_RESTRITO_RESPONSAVEL_FINANCEIRO",
        message: "Operação restrita ao Responsável Financeiro titular do contrato.",
      });
    }

    await ensureFinanceiroParticularSchema(db);
    const [[tit]] = await db.query(
      `SELECT id, status
         FROM financeiro_part_titulos
        WHERE id = ? AND escola_id = ? AND responsavel_financeiro_id = ?
        LIMIT 1`,
      [tituloId, escolaId, responsavelId]
    );
    if (!tit) {
      return res.status(404).json({ ok: false, message: "Título não encontrado para este responsável." });
    }
    if (tit.status === "PAGO") {
      return res.status(409).json({ ok: false, message: "Este título já consta como liquidado." });
    }
    if (!["PENDENTE", "VENCIDO", "AGUARDANDO_CONFIRMACAO"].includes(tit.status)) {
      return res.status(409).json({ ok: false, message: "Este título não aceita informe de pagamento." });
    }

    const obs = String(req.body?.observacao || "Informe de pagamento enviado pelo responsável financeiro").slice(0, 240);
    await db.query(
      `UPDATE financeiro_part_titulos
          SET status = 'AGUARDANDO_CONFIRMACAO',
              pagamento_informado_em = NOW(),
              pagamento_informado_obs = ?
        WHERE id = ? AND escola_id = ? AND responsavel_financeiro_id = ?`,
      [obs, tituloId, escolaId, responsavelId]
    );

    return res.json({
      ok: true,
      status: "AGUARDANDO_CONFIRMACAO",
      message:
        "Informe registrado como AGUARDANDO_CONFIRMACAO. A baixa definitiva ocorre exclusivamente após confirmação bancária/gestor.",
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao registrar informe de pagamento.");
  }
});

// ── A partir daqui, todas as rotas exigem perfil de Gestão Financeira / Direção ──
router.use(requireGestaoFinanceiraEscola);

// ══════════════════════════════════════════════════════════════════════════════
// 1. RESUMO EXECUTIVO & CONFIGURAÇÃO BANCÁRIA BYOK (AES-256-GCM)
// ══════════════════════════════════════════════════════════════════════════════

async function montarPayloadConfigMascarada(db, req, escolaId) {
  const [[cfg]] = await db.query(
    `SELECT escola_id, modo_cobranca, asaas_ambiente, asaas_api_key_enc,
            asaas_webhook_token_enc, multa_padrao_percentual, juros_padrao_mensal_pct,
            instrucoes_boleto, atualizado_por, atualizado_em
       FROM financeiro_part_config
      WHERE escola_id = ?
      LIMIT 1`,
    [escolaId]
  );

  const baseUrl = resolverWebhookPublicBaseUrl(req);
  const webhookUrl = `${baseUrl}/api/webhooks/asaas-educa/escola/${escolaId}`;

  return {
    escola_id: escolaId,
    configurada: Boolean(cfg),
    modo_cobranca: cfg?.modo_cobranca || "ASAAS_BYOK",
    asaas_ambiente: cfg?.asaas_ambiente || "PRODUCTION",
    tem_chave_byok: Boolean(cfg?.asaas_api_key_enc),
    asaas_api_key_masked: cfg?.asaas_api_key_enc
      ? maskByokSecret(cfg.asaas_api_key_enc)
      : "",
    tem_webhook_token: Boolean(cfg?.asaas_webhook_token_enc),
    asaas_webhook_token_masked: cfg?.asaas_webhook_token_enc
      ? maskByokSecret(cfg.asaas_webhook_token_enc)
      : "",
    webhook_url: webhookUrl,
    multa_padrao_percentual: Number(cfg?.multa_padrao_percentual ?? 2.0),
    juros_padrao_mensal_pct: Number(cfg?.juros_padrao_mensal_pct ?? 1.0),
    instrucoes_boleto: cfg?.instrucoes_boleto || "",
    atualizado_por: cfg?.atualizado_por || null,
    atualizado_em: cfg?.atualizado_em || null,
  };
}

router.get("/resumo", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const anoLetivo = parseAnoLetivo(req.query?.ano_letivo);
  const competencia = req.query?.competencia ? String(req.query.competencia).trim() : null;

  try {
    await ensureFinanceiroParticularSchema(db);

    const [
      config,
      [[planosStats]],
      [[contratosStats]],
      [titulosAno],
      [lancamentosAno],
      [etapasRows],
      [turmasRows],
      [alunosRows],
      [responsaveisRows],
    ] = await Promise.all([
      montarPayloadConfigMascarada(db, req, escolaId),
      db.query(
        `SELECT COUNT(*) AS total_ativos
           FROM financeiro_part_planos
          WHERE escola_id = ? AND ano_letivo = ? AND ativo = 1`,
        [escolaId, anoLetivo]
      ),
      db.query(
        `SELECT COUNT(*) AS total_ativos
           FROM financeiro_part_contratos
          WHERE escola_id = ? AND ano_letivo = ? AND status = 'ATIVO'`,
        [escolaId, anoLetivo]
      ),
      db.query(
        `SELECT id, competencia,
                DATE_FORMAT(data_vencimento, '%Y-%m-%d') AS data_vencimento,
                DATE_FORMAT(data_pagamento, '%Y-%m-%d') AS data_pagamento,
                valor_bruto, valor_desconto, valor_liquido, valor_pago,
                multa_percentual, juros_mensal_percentual, status
           FROM financeiro_part_titulos
          WHERE escola_id = ? AND ano_letivo = ?`,
        [escolaId, anoLetivo]
      ),
      db.query(
        `SELECT id, competencia,
                DATE_FORMAT(data_lancamento, '%Y-%m-%d') AS data_lancamento,
                tipo, categoria_codigo, grupo_dre, valor, status
           FROM financeiro_part_lancamentos_caixa
          WHERE escola_id = ? AND ano_letivo = ?`,
        [escolaId, anoLetivo]
      ),
      db
        .query(
          `SELECT id, nome, sigla
             FROM etapas
            WHERE escola_id = ? AND COALESCE(ativa, 1) = 1
            ORDER BY ordem ASC, nome ASC`,
          [escolaId]
        )
        .catch(() => [[]]),
      db
        .query(
          `SELECT id, nome, serie, turno, etapa_id
             FROM turmas
            WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?
            ORDER BY nome ASC`,
          [escolaId, anoLetivo]
        )
        .catch(() => [[]]),
      // Nota LBI: JAMAIS projeta atendimento_diferencial ou anees no módulo financeiro!
      db
        .query(
          `SELECT a.id AS aluno_id, a.codigo, a.estudante AS nome,
                  m.id AS matricula_id, m.turma_id, t.nome AS turma_nome, t.turno, t.etapa_id
             FROM alunos a
             LEFT JOIN matriculas m
               ON m.aluno_id = a.id AND m.escola_id = a.escola_id
              AND m.ano_letivo = ?
              AND LOWER(COALESCE(m.status, 'ativo')) NOT IN ('cancelado', 'cancelada', 'excluido', 'inativo')
             LEFT JOIN turmas t ON t.id = m.turma_id
            WHERE a.escola_id = ?
              AND LOWER(COALESCE(a.status, 'ativo')) NOT IN ('inativo', 'excluido')
            ORDER BY a.estudante ASC
            LIMIT 1500`,
          [anoLetivo, escolaId]
        )
        .catch(() => [[]]),
      db
        .query(
          `SELECT r.id AS responsavel_id, r.nome, r.cpf, r.email, r.telefone_celular,
                  ra.aluno_id, ra.principal
             FROM responsaveis_alunos ra
             INNER JOIN responsaveis r ON r.id = ra.responsavel_id
            WHERE ra.escola_id = ? AND COALESCE(ra.ativo, 1) = 1
            ORDER BY ra.principal DESC, r.nome ASC`,
          [escolaId]
        )
        .catch(() => [[]]),
    ]);

    const consolidado = consolidarDreCaixaParticular({
      anoLetivo,
      competenciaFiltro: competencia,
      titulosAno: titulosAno || [],
      lancamentosCaixaAno: lancamentosAno || [],
    });

    const aguardandoConfirmacao = (titulosAno || []).filter(
      (t) => t.status === "AGUARDANDO_CONFIRMACAO"
    ).length;

    return res.json({
      ok: true,
      ano_letivo: anoLetivo,
      config,
      kpis: {
        planos_ativos: Number(planosStats?.total_ativos || 0),
        contratos_ativos: Number(contratosStats?.total_ativos || 0),
        aguardando_confirmacao: aguardandoConfirmacao,
        ...consolidado.fluxo_caixa,
        receita_operacional_liquida: consolidado.dre.receita_operacional_liquida,
        ebitda_escolar: consolidado.dre.ebitda_escolar,
        resultado_liquido_periodo: consolidado.dre.resultado_liquido_periodo,
      },
      consolidado,
      cadastros_apoio: {
        etapas: etapasRows || [],
        turmas: turmasRows || [],
        alunos: alunosRows || [],
        responsaveis_vinculos: responsaveisRows || [],
        categorias_dre: CATEGORIAS_CAIXA_DRE,
      },
      conformidade_legal: {
        cdc_teto_multa_percentual: TETO_MULTA_CDC_PERCENTUAL,
        teto_juros_mensal_percentual: TETO_JUROS_MENSAL_PERCENTUAL,
        lbi_adi5357_sobretaxa_bloqueada: true,
        lei_9870_isolamento_pedagogico_ativo: true,
        byok_aes_256_gcm_zero_fallback: true,
      },
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao carregar resumo financeiro da rede particular.");
  }
});

router.put("/config", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;

  try {
    await ensureFinanceiroParticularSchema(db);
    validarIsolamentoPedagogicoLei9870(req.body);

    const encargos = validarEncargosMoratoriosCdc({
      multa_percentual: req.body?.multa_padrao_percentual ?? 2.0,
      juros_mensal_percentual: req.body?.juros_padrao_mensal_pct ?? 1.0,
    });

    const modoCobranca =
      String(req.body?.modo_cobranca || "ASAAS_BYOK").toUpperCase() === "DIRETO_MANUAL"
        ? "DIRETO_MANUAL"
        : "ASAAS_BYOK";
    const asaasAmbiente =
      String(req.body?.asaas_ambiente || "PRODUCTION").toUpperCase() === "SANDBOX"
        ? "SANDBOX"
        : "PRODUCTION";
    const instrucoes = req.body?.instrucoes_boleto
      ? String(req.body.instrucoes_boleto).trim().slice(0, 250)
      : null;

    const [[atual]] = await db.query(
      "SELECT asaas_api_key_enc, asaas_webhook_token_enc FROM financeiro_part_config WHERE escola_id = ? LIMIT 1",
      [escolaId]
    );

    const inputChave = decodificarChaveAsaasEntrada(
      req.body?.asaas_api_key,
      req.body?.asaas_api_key_base64
    );

    let apiKeyEncFinal = atual?.asaas_api_key_enc || null;
    if (req.body?.remover_chave_byok === true) {
      apiKeyEncFinal = null;
    } else if (inputChave && !isMaskedSecretInput(inputChave)) {
      if (inputChave.length < 16) {
        throw new FinanceiroRegulatorioError(
          "A chave de API do Asaas informada é curta demais. Cole a chave completa ($aact_prod_... ou $aact_hmlg_...) ou envie em Base64.",
          { status: 422, code: "BYOK_ASAAS_FORMATO_INVALIDO" }
        );
      }
      apiKeyEncFinal = encryptByokSecret(inputChave);
    }

    let webhookTokenGeradoAgora = null;
    let webhookTokenEncFinal = atual?.asaas_webhook_token_enc || null;
    if (!webhookTokenEncFinal) {
      webhookTokenGeradoAgora = `whk_part_${crypto.randomBytes(24).toString("hex")}`;
      webhookTokenEncFinal = encryptByokSecret(webhookTokenGeradoAgora);
    }

    const autor = getUsuarioAuditLabel(req);
    await db.query(
      `INSERT INTO financeiro_part_config
        (escola_id, modo_cobranca, asaas_ambiente, asaas_api_key_enc, asaas_webhook_token_enc,
         multa_padrao_percentual, juros_padrao_mensal_pct, instrucoes_boleto, atualizado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         modo_cobranca = VALUES(modo_cobranca),
         asaas_ambiente = VALUES(asaas_ambiente),
         asaas_api_key_enc = VALUES(asaas_api_key_enc),
         asaas_webhook_token_enc = VALUES(asaas_webhook_token_enc),
         multa_padrao_percentual = VALUES(multa_padrao_percentual),
         juros_padrao_mensal_pct = VALUES(juros_padrao_mensal_pct),
         instrucoes_boleto = VALUES(instrucoes_boleto),
         atualizado_por = VALUES(atualizado_por)`,
      [
        escolaId,
        modoCobranca,
        asaasAmbiente,
        apiKeyEncFinal,
        webhookTokenEncFinal,
        encargos.multa_percentual,
        encargos.juros_mensal_percentual,
        instrucoes,
        autor,
      ]
    );

    const configMascarada = await montarPayloadConfigMascarada(db, req, escolaId);
    return res.json({
      ok: true,
      message: "Configuração bancária e parâmetros legais atualizados com criptografia AES-256-GCM.",
      config: configMascarada,
      ...(webhookTokenGeradoAgora
        ? { webhook_token_exibicao_unica: webhookTokenGeradoAgora }
        : {}),
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao salvar configuração bancária BYOK.");
  }
});

router.post("/config/rotacionar-webhook", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;

  try {
    await ensureFinanceiroParticularSchema(db);
    const novoToken = `whk_part_${crypto.randomBytes(24).toString("hex")}`;
    const enc = encryptByokSecret(novoToken);
    const autor = getUsuarioAuditLabel(req);

    await db.query(
      `INSERT INTO financeiro_part_config (escola_id, asaas_webhook_token_enc, atualizado_por)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         asaas_webhook_token_enc = VALUES(asaas_webhook_token_enc),
         atualizado_por = VALUES(atualizado_por)`,
      [escolaId, enc, autor]
    );

    const configMascarada = await montarPayloadConfigMascarada(db, req, escolaId);
    return res.json({
      ok: true,
      message:
        "Novo token de Webhook gerado e criptografado com AES-256-GCM. Copie-o agora para o painel do Asaas da escola (exibição única).",
      webhook_token_exibicao_unica: novoToken,
      config: configMascarada,
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao rotacionar token de Webhook BYOK.");
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 2. SUBMÓDULO 1: MENSALIDADES & PLANOS ESCOLARES (financeiro.mensalidades)
// ══════════════════════════════════════════════════════════════════════════════

router.get("/planos", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const anoLetivo = parseAnoLetivo(req.query?.ano_letivo);

  try {
    await ensureFinanceiroParticularSchema(db);
    const [rows] = await db.query(
      `SELECT p.*,
              e.nome AS etapa_nome,
              (SELECT COUNT(*) FROM financeiro_part_contratos c
                WHERE c.escola_id = p.escola_id AND c.plano_id = p.id AND c.status <> 'CANCELADO') AS contratos_count
         FROM financeiro_part_planos p
         LEFT JOIN etapas e ON e.id = p.etapa_id AND e.escola_id = p.escola_id
        WHERE p.escola_id = ? AND p.ano_letivo = ?
        ORDER BY p.ativo DESC, p.nome_plano ASC, p.id DESC`,
      [escolaId, anoLetivo]
    );
    return res.json({ ok: true, planos: rows || [] });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao listar planos de mensalidade.");
  }
});

router.post("/planos", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;

  try {
    await ensureFinanceiroParticularSchema(db);

    // Hard-Constraints Jurídicos P0 (LBI/ADI 5357 + CDC Art. 52 §1º + Lei 9.870/99)
    validarProibicaoSobretaxaInclusaoLbi(req.body);
    validarIsolamentoPedagogicoLei9870(req.body);
    const encargos = validarEncargosMoratoriosCdc({
      multa_percentual: req.body?.multa_percentual ?? 2.0,
      juros_mensal_percentual: req.body?.juros_mensal_percentual ?? 1.0,
    });

    const anoLetivo = parseAnoLetivo(req.body?.ano_letivo);
    const nomePlano = String(req.body?.nome_plano || "").trim();
    if (nomePlano.length < 3) {
      throw new FinanceiroRegulatorioError("Informe o nome do plano escolar (mínimo 3 caracteres).", {
        status: 422,
        code: "NOME_PLANO_OBRIGATORIO",
      });
    }

    const regimePeriodo =
      String(req.body?.regime_periodo || "ANUAL").toUpperCase() === "SEMESTRAL"
        ? "SEMESTRAL"
        : "ANUAL";
    const qtdParcelas = Math.min(24, Math.max(1, Number(req.body?.quantidade_parcelas || (regimePeriodo === "SEMESTRAL" ? 6 : 12))));
    const valorMensalidadeCents = toCents(req.body?.valor_mensalidade);
    const valorAnuidadeInformadaCents = toCents(req.body?.valor_anuidade);

    if (valorMensalidadeCents <= 0 && valorAnuidadeInformadaCents <= 0) {
      throw new FinanceiroRegulatorioError("Informe um valor de mensalidade ou anuidade maior que R$ 0,00.", {
        status: 422,
        code: "VALOR_PLANO_OBRIGATORIO",
      });
    }

    const mensFinalCents =
      valorMensalidadeCents > 0
        ? valorMensalidadeCents
        : Math.round(valorAnuidadeInformadaCents / qtdParcelas);
    const anuidadeFinalCents =
      valorAnuidadeInformadaCents > 0
        ? valorAnuidadeInformadaCents
        : mensFinalCents * qtdParcelas;

    const diaVenc = Math.min(28, Math.max(1, Number(req.body?.dia_vencimento_padrao || 10)));
    const descPont = Math.min(100, Math.max(0, Number(req.body?.desconto_pontualidade_percentual || 0)));
    const descIrmaos = Math.min(100, Math.max(0, Number(req.body?.desconto_irmaos_percentual || 0)));

    let etapaId = req.body?.etapa_id ? Number(req.body.etapa_id) : null;
    if (etapaId) {
      const [[etRow]] = await db.query(
        "SELECT id FROM etapas WHERE id = ? AND escola_id = ? LIMIT 1",
        [etapaId, escolaId]
      );
      if (!etRow) {
        throw new FinanceiroRegulatorioError("A etapa selecionada não pertence a esta instituição.", {
          status: 422,
          code: "ETAPA_INVALIDA_TENANT",
        });
      }
    }

    const turno = req.body?.turno ? String(req.body.turno).trim().slice(0, 40) : null;
    const observacoes = req.body?.observacoes ? String(req.body.observacoes).trim().slice(0, 400) : null;
    const autor = getUsuarioAuditLabel(req);

    const [ins] = await db.query(
      `INSERT INTO financeiro_part_planos
        (escola_id, ano_letivo, etapa_id, turno, nome_plano, regime_periodo, quantidade_parcelas,
         valor_anuidade, valor_mensalidade, dia_vencimento_padrao,
         desconto_pontualidade_percentual, desconto_irmaos_percentual,
         multa_percentual, juros_mensal_percentual, observacoes, ativo, criado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        escolaId,
        anoLetivo,
        etapaId,
        turno,
        nomePlano.slice(0, 160),
        regimePeriodo,
        qtdParcelas,
        centsToDecimal(anuidadeFinalCents),
        centsToDecimal(mensFinalCents),
        diaVenc,
        Number(descPont.toFixed(2)),
        Number(descIrmaos.toFixed(2)),
        encargos.multa_percentual,
        encargos.juros_mensal_percentual,
        observacoes,
        autor,
      ]
    );

    return res.status(201).json({
      ok: true,
      id: ins.insertId,
      message: "Plano escolar cadastrado com validação CDC (multa <= 2%) e LBI.",
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao cadastrar plano escolar.");
  }
});

router.put("/planos/:id", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const planoId = Number(req.params.id);

  try {
    await ensureFinanceiroParticularSchema(db);
    validarProibicaoSobretaxaInclusaoLbi(req.body);
    validarIsolamentoPedagogicoLei9870(req.body);
    const encargos = validarEncargosMoratoriosCdc({
      multa_percentual: req.body?.multa_percentual ?? 2.0,
      juros_mensal_percentual: req.body?.juros_mensal_percentual ?? 1.0,
    });

    const [[atual]] = await db.query(
      "SELECT id FROM financeiro_part_planos WHERE id = ? AND escola_id = ? LIMIT 1",
      [planoId, escolaId]
    );
    if (!atual) {
      return res.status(404).json({ ok: false, message: "Plano não encontrado nesta instituição." });
    }

    const nomePlano = String(req.body?.nome_plano || "").trim();
    if (nomePlano.length < 3) {
      throw new FinanceiroRegulatorioError("Informe o nome do plano escolar.", {
        status: 422,
        code: "NOME_PLANO_OBRIGATORIO",
      });
    }

    const regimePeriodo =
      String(req.body?.regime_periodo || "ANUAL").toUpperCase() === "SEMESTRAL"
        ? "SEMESTRAL"
        : "ANUAL";
    const qtdParcelas = Math.min(24, Math.max(1, Number(req.body?.quantidade_parcelas || 12)));
    const mensCents = toCents(req.body?.valor_mensalidade);
    if (mensCents <= 0) {
      throw new FinanceiroRegulatorioError("O valor da mensalidade deve ser maior que R$ 0,00.", {
        status: 422,
        code: "VALOR_PLANO_OBRIGATORIO",
      });
    }
    const anuidadeCents =
      toCents(req.body?.valor_anuidade) > 0
        ? toCents(req.body.valor_anuidade)
        : mensCents * qtdParcelas;

    const diaVenc = Math.min(28, Math.max(1, Number(req.body?.dia_vencimento_padrao || 10)));
    const descPont = Math.min(100, Math.max(0, Number(req.body?.desconto_pontualidade_percentual || 0)));
    const descIrmaos = Math.min(100, Math.max(0, Number(req.body?.desconto_irmaos_percentual || 0)));
    const ativo = req.body?.ativo === undefined ? 1 : Number(Boolean(req.body.ativo));

    let etapaId = req.body?.etapa_id ? Number(req.body.etapa_id) : null;
    if (etapaId) {
      const [[etRow]] = await db.query(
        "SELECT id FROM etapas WHERE id = ? AND escola_id = ? LIMIT 1",
        [etapaId, escolaId]
      );
      if (!etRow) etapaId = null;
    }

    await db.query(
      `UPDATE financeiro_part_planos
          SET etapa_id = ?,
              turno = ?,
              nome_plano = ?,
              regime_periodo = ?,
              quantidade_parcelas = ?,
              valor_anuidade = ?,
              valor_mensalidade = ?,
              dia_vencimento_padrao = ?,
              desconto_pontualidade_percentual = ?,
              desconto_irmaos_percentual = ?,
              multa_percentual = ?,
              juros_mensal_percentual = ?,
              observacoes = ?,
              ativo = ?
        WHERE id = ? AND escola_id = ?`,
      [
        etapaId,
        req.body?.turno ? String(req.body.turno).trim().slice(0, 40) : null,
        nomePlano.slice(0, 160),
        regimePeriodo,
        qtdParcelas,
        centsToDecimal(anuidadeCents),
        centsToDecimal(mensCents),
        diaVenc,
        Number(descPont.toFixed(2)),
        Number(descIrmaos.toFixed(2)),
        encargos.multa_percentual,
        encargos.juros_mensal_percentual,
        req.body?.observacoes ? String(req.body.observacoes).trim().slice(0, 400) : null,
        ativo,
        planoId,
        escolaId,
      ]
    );

    return res.json({ ok: true, message: "Plano escolar atualizado com sucesso." });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao atualizar plano escolar.");
  }
});

router.delete("/planos/:id", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const planoId = Number(req.params.id);

  try {
    await ensureFinanceiroParticularSchema(db);
    const [[vinc]] = await db.query(
      "SELECT COUNT(*) AS qtd FROM financeiro_part_contratos WHERE escola_id = ? AND plano_id = ?",
      [escolaId, planoId]
    );
    if (Number(vinc?.qtd || 0) > 0) {
      await db.query(
        "UPDATE financeiro_part_planos SET ativo = 0 WHERE id = ? AND escola_id = ?",
        [planoId, escolaId]
      );
      return res.json({
        ok: true,
        inativado: true,
        message: "Plano possui contratos vinculados e foi marcado como inativo para preservar histórico.",
      });
    }
    await db.query("DELETE FROM financeiro_part_planos WHERE id = ? AND escola_id = ?", [
      planoId,
      escolaId,
    ]);
    return res.json({ ok: true, message: "Plano removido com sucesso." });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao remover plano escolar.");
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 3. SUBMÓDULO 3: CONTRATOS FINANCEIROS & RESPONSÁVEL FINANCEIRO (financeiro.contratos)
// ══════════════════════════════════════════════════════════════════════════════

router.get("/contratos", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const anoLetivo = parseAnoLetivo(req.query?.ano_letivo);

  try {
    await ensureFinanceiroParticularSchema(db);
    const [rows] = await db.query(
      `SELECT
         c.*,
         a.estudante AS aluno_nome,
         a.codigo AS aluno_codigo,
         t.nome AS turma_nome,
         t.turno AS turma_turno,
         r.nome AS responsavel_nome,
         r.cpf AS responsavel_cpf,
         r.email AS responsavel_email,
         r.telefone_celular AS responsavel_telefone,
         p.nome_plano,
         p.regime_periodo,
         (SELECT COUNT(*) FROM financeiro_part_titulos ti
           WHERE ti.escola_id = c.escola_id AND ti.contrato_id = c.id AND ti.status = 'PAGO') AS parcelas_pagas,
         (SELECT COUNT(*) FROM financeiro_part_titulos ti
           WHERE ti.escola_id = c.escola_id AND ti.contrato_id = c.id
             AND ti.status IN ('PENDENTE', 'VENCIDO', 'AGUARDANDO_CONFIRMACAO', 'ESTORNADO')
             AND ti.data_vencimento < CURDATE()) AS parcelas_vencidas
       FROM financeiro_part_contratos c
       LEFT JOIN alunos a ON a.id = c.aluno_id AND a.escola_id = c.escola_id
       LEFT JOIN turmas t ON t.id = c.turma_id AND t.escola_id = c.escola_id
       LEFT JOIN responsaveis r ON r.id = c.responsavel_financeiro_id
       LEFT JOIN financeiro_part_planos p ON p.id = c.plano_id AND p.escola_id = c.escola_id
       WHERE c.escola_id = ? AND c.ano_letivo = ?
       ORDER BY c.id DESC`,
      [escolaId, anoLetivo]
    );

    return res.json({ ok: true, contratos: rows || [] });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao listar contratos financeiros.");
  }
});

router.post("/contratos", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;

  // Escopo seguro pré-push (AGENTS.md §2.2): conn e inTransaction declarados FORA do try!
  let conn = null;
  let inTransaction = false;

  try {
    await ensureFinanceiroParticularSchema(db);

    // 1) Travas legais obrigatórias
    validarProibicaoSobretaxaInclusaoLbi(req.body);
    validarIsolamentoPedagogicoLei9870(req.body);

    const anoLetivo = parseAnoLetivo(req.body?.ano_letivo);
    const alunoId = Number(req.body?.aluno_id || 0);
    const responsavelId = Number(req.body?.responsavel_financeiro_id || 0);
    const planoId = Number(req.body?.plano_id || 0);

    if (!alunoId || !responsavelId || !planoId) {
      throw new FinanceiroRegulatorioError(
        "Selecione o Estudante, o Responsável Financeiro (CPF) e o Plano Escolar para celebrar o contrato.",
        { status: 422, code: "DADOS_CONTRATO_INCOMPLETOS" }
      );
    }

    // 2) Se for Rematrícula para próximo período letivo e não vier flag de acordo concomitante,
    //    verifica elegibilidade financeira (Lei 9.870/99 Art. 5º e Art. 6º §1º)
    if (req.body?.validar_rematricula_lei9870 !== false) {
      const veredito = await avaliarElegibilidadeFinanceiraRematricula(db, {
        escolaId,
        alunoId,
        anoLetivoDestino: anoLetivo,
        semestreDestino: Number(req.body?.semestre || 0),
      });
      if (veredito.bloqueado_inadimplencia && !req.body?.autorizar_com_acordo_direcao) {
        throw new FinanceiroRegulatorioError(
          `Rematrícula para ${anoLetivo} bloqueada por inadimplência em período anterior (${veredito.qtd_titulos_vencidos} parcela(s) vencida(s), total atualizado R$ ${veredito.total_atualizado_vencido
            .toFixed(2)
            .replace(".", ",")}) conforme Art. 5º e Art. 6º, § 1º da Lei nº 9.870/1999. Regularize ou formalize um Acordo em Gestão de Inadimplência.`,
          {
            status: 422,
            code: "REMATRICULA_BLOQUEADA_INADIMPLENCIA_LEI_9870",
            details: veredito,
          }
        );
      }
    }

    conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
    await conn.query("START TRANSACTION");
    inTransaction = true;

    // 3) Validação Anti-IDOR Multi-Tenant dos vínculos (Aluno, Plano e Responsável pertencem à escola)
    const [[alunoRow]] = await conn.query(
      `SELECT a.id, a.estudante, m.id AS matricula_id, m.turma_id
         FROM alunos a
         LEFT JOIN matriculas m
           ON m.aluno_id = a.id AND m.escola_id = a.escola_id
          AND m.ano_letivo = ?
          AND LOWER(COALESCE(m.status, 'ativo')) NOT IN ('cancelado', 'cancelada', 'excluido', 'inativo')
        WHERE a.id = ? AND a.escola_id = ?
        LIMIT 1`,
      [anoLetivo, alunoId, escolaId]
    );
    if (!alunoRow) {
      throw new FinanceiroRegulatorioError("Estudante não encontrado nesta instituição.", {
        status: 404,
        code: "ALUNO_NAO_ENCONTRADO_TENANT",
      });
    }

    const [[planoRow]] = await conn.query(
      "SELECT * FROM financeiro_part_planos WHERE id = ? AND escola_id = ? LIMIT 1",
      [planoId, escolaId]
    );
    if (!planoRow) {
      throw new FinanceiroRegulatorioError("Plano escolar não encontrado nesta instituição.", {
        status: 404,
        code: "PLANO_NAO_ENCONTRADO_TENANT",
      });
    }

    const [[respRow]] = await conn.query(
      `SELECT r.id, r.nome, r.cpf, r.email
         FROM responsaveis r
         INNER JOIN responsaveis_alunos ra ON ra.responsavel_id = r.id
        WHERE r.id = ? AND ra.escola_id = ? AND ra.aluno_id = ?
        LIMIT 1`,
      [responsavelId, escolaId, alunoId]
    );
    if (!respRow) {
      throw new FinanceiroRegulatorioError(
        "O Responsável Financeiro selecionado precisa estar formalmente vinculado a este estudante na instituição.",
        { status: 422, code: "RESPONSAVEL_SEM_VINCULO_ALUNO" }
      );
    }

    const cpfDigits = String(respRow.cpf || "").replace(/\D/g, "");
    if (cpfDigits.length !== 11 && cpfDigits.length !== 14) {
      throw new FinanceiroRegulatorioError(
        "O Responsável Financeiro vinculado está sem CPF/CNPJ válido no cadastro. Atualize o CPF antes de gerar o contrato.",
        { status: 422, code: "RESPONSAVEL_CPF_OBRIGATORIO" }
      );
    }

    // Evita contrato ativo duplicado para o mesmo aluno/ano/semestre
    const semestre = planoRow.regime_periodo === "SEMESTRAL"
      ? Math.min(2, Math.max(1, Number(req.body?.semestre || 1)))
      : 0;
    const [[contratoDup]] = await conn.query(
      `SELECT id, numero_contrato
         FROM financeiro_part_contratos
        WHERE escola_id = ? AND aluno_id = ? AND ano_letivo = ? AND semestre = ?
          AND status = 'ATIVO'
        LIMIT 1`,
      [escolaId, alunoId, anoLetivo, semestre]
    );
    if (contratoDup) {
      throw new FinanceiroRegulatorioError(
        `Este estudante já possui um contrato ativo (${contratoDup.numero_contrato}) neste período letivo.`,
        { status: 409, code: "CONTRATO_ATIVO_DUPLICADO" }
      );
    }

    const encargos = validarEncargosMoratoriosCdc({
      multa_percentual: req.body?.multa_percentual ?? planoRow.multa_percentual ?? 2.0,
      juros_mensal_percentual:
        req.body?.juros_mensal_percentual ?? planoRow.juros_mensal_percentual ?? 1.0,
    });

    const tabelaMensCents = toCents(planoRow.valor_mensalidade);
    const brutoInformadoCents =
      req.body?.valor_mensalidade_bruto !== undefined &&
      req.body?.valor_mensalidade_bruto !== null &&
      req.body?.valor_mensalidade_bruto !== ""
        ? toCents(req.body.valor_mensalidade_bruto)
        : tabelaMensCents;

    // Trava Anti-Sobretaxa LBI / Isonomia Contratual: impede cobrar acima do valor de tabela do plano!
    if (brutoInformadoCents > tabelaMensCents) {
      throw new FinanceiroRegulatorioError(
        `Bloqueio Legal (Isonomia Contratual / LBI — Lei nº 13.146/2015 e ADI 5357 STF): o valor bruto mensal do contrato (R$ ${centsToDecimal(
          brutoInformadoCents
        )
          .toFixed(2)
          .replace(".", ",")}) não pode superar o valor de tabela publicado no Plano '${
          planoRow.nome_plano
        }' (R$ ${centsToDecimal(tabelaMensCents).toFixed(2).replace(".", ",")}).`,
        { status: 422, code: "VIOLACAO_LBI_MENSALIDADE_ACIMA_TABELA" }
      );
    }

    const bolsaPct = Math.min(
      100,
      Math.max(0, Number(req.body?.bolsa_desconto_percentual || 0))
    );
    const descFixoCents = Math.max(0, toCents(req.body?.desconto_fixo_valor || 0));
    const descPctCents = Math.round(brutoInformadoCents * (bolsaPct / 100));
    const descontoTotalCents = Math.min(brutoInformadoCents, descPctCents + descFixoCents);
    const liquidoMensalCents = Math.max(0, brutoInformadoCents - descontoTotalCents);

    const qtdParcelas = Math.min(
      24,
      Math.max(1, Number(req.body?.quantidade_parcelas || planoRow.quantidade_parcelas || 12))
    );
    const diaVenc = Math.min(
      28,
      Math.max(1, Number(req.body?.dia_vencimento || planoRow.dia_vencimento_padrao || 10))
    );
    const mesInicio = Math.min(
      12,
      Math.max(1, Number(req.body?.mes_primeira_parcela || (semestre === 2 ? 7 : 1)))
    );

    const [[seqRow]] = await conn.query(
      "SELECT COUNT(*) AS total FROM financeiro_part_contratos WHERE escola_id = ? AND ano_letivo = ?",
      [escolaId, anoLetivo]
    );
    const seq = Number(seqRow?.total || 0) + 1;
    const numeroContrato = `CTR-${anoLetivo}-${String(seq).padStart(4, "0")}-${crypto
      .randomBytes(2)
      .toString("hex")
      .toUpperCase()}`;

    const autor = getUsuarioAuditLabel(req);
    const [insContrato] = await conn.query(
      `INSERT INTO financeiro_part_contratos
        (escola_id, ano_letivo, semestre, numero_contrato, aluno_id, matricula_id, turma_id,
         responsavel_financeiro_id, plano_id, quantidade_parcelas, dia_vencimento, mes_primeira_parcela,
         valor_mensalidade_bruto, bolsa_desconto_percentual, desconto_fixo_valor, motivo_desconto,
         valor_mensalidade_liquido, multa_percentual, juros_mensal_percentual, status, observacoes, criado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ATIVO', ?, ?)`,
      [
        escolaId,
        anoLetivo,
        semestre,
        numeroContrato,
        alunoId,
        alunoRow.matricula_id || null,
        alunoRow.turma_id || (req.body?.turma_id ? Number(req.body.turma_id) : null),
        responsavelId,
        planoId,
        qtdParcelas,
        diaVenc,
        mesInicio,
        centsToDecimal(brutoInformadoCents),
        Number(bolsaPct.toFixed(2)),
        centsToDecimal(descFixoCents),
        req.body?.motivo_desconto ? String(req.body.motivo_desconto).trim().slice(0, 200) : null,
        centsToDecimal(liquidoMensalCents),
        encargos.multa_percentual,
        encargos.juros_mensal_percentual,
        req.body?.observacoes ? String(req.body.observacoes).trim() : null,
        autor,
      ]
    );

    const contratoId = insContrato.insertId;
    let parcelasGeradas = 0;

    if (liquidoMensalCents > 0) {
      for (let i = 0; i < qtdParcelas; i++) {
        const offsetMes = mesInicio - 1 + i;
        const anoParc = anoLetivo + Math.floor(offsetMes / 12);
        const mesParc = (offsetMes % 12) + 1;
        const compStr = `${String(anoParc).padStart(4, "0")}-${String(mesParc).padStart(2, "0")}`;
        const vencIso = construirDataVencimentoIso(anoParc, mesParc, diaVenc);
        const numParc = i + 1;
        const descParc = `Mensalidade ${String(numParc).padStart(2, "0")}/${String(
          qtdParcelas
        ).padStart(2, "0")} (${compStr}) — ${planoRow.nome_plano}`;

        await conn.query(
          `INSERT INTO financeiro_part_titulos
            (escola_id, ano_letivo, contrato_id, aluno_id, responsavel_financeiro_id,
             origem_titulo, numero_parcela, total_parcelas, competencia, descricao, data_vencimento,
             valor_bruto, valor_desconto, valor_liquido, multa_percentual, juros_mensal_percentual, status)
           VALUES (?, ?, ?, ?, ?, 'MENSALIDADE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDENTE')`,
          [
            escolaId,
            anoLetivo,
            contratoId,
            alunoId,
            responsavelId,
            numParc,
            qtdParcelas,
            compStr,
            descParc.slice(0, 220),
            vencIso,
            centsToDecimal(brutoInformadoCents),
            centsToDecimal(descontoTotalCents),
            centsToDecimal(liquidoMensalCents),
            encargos.multa_percentual,
            encargos.juros_mensal_percentual,
          ]
        );
        parcelasGeradas += 1;
      }
    }

    await conn.query("COMMIT");
    inTransaction = false;

    return res.status(201).json({
      ok: true,
      contrato_id: contratoId,
      numero_contrato: numeroContrato,
      parcelas_geradas: parcelasGeradas,
      message: `Contrato ${numeroContrato} firmado com sucesso (${parcelasGeradas} parcela(s) gerada(s)).`,
    });
  } catch (err) {
    if (inTransaction && conn) {
      await conn.query("ROLLBACK").catch(() => {});
    }
    return responderErroFinanceiro(res, err, "Erro ao gerar contrato financeiro.");
  } finally {
    if (conn && conn !== db && typeof conn.release === "function") {
      conn.release();
    }
  }
});

router.put("/contratos/:id/status", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const contratoId = Number(req.params.id);
  const novoStatus = String(req.body?.status || "").toUpperCase().trim();

  if (!["ATIVO", "RESCINDIDO", "CANCELADO", "QUITADO"].includes(novoStatus)) {
    return res.status(422).json({ ok: false, message: "Status de contrato inválido." });
  }

  let conn = null;
  let inTransaction = false;
  try {
    await ensureFinanceiroParticularSchema(db);
    conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
    await conn.query("START TRANSACTION");
    inTransaction = true;

    const [[ctr]] = await conn.query(
      "SELECT id, status FROM financeiro_part_contratos WHERE id = ? AND escola_id = ? FOR UPDATE",
      [contratoId, escolaId]
    );
    if (!ctr) {
      await conn.query("ROLLBACK");
      inTransaction = false;
      return res.status(404).json({ ok: false, message: "Contrato não encontrado." });
    }

    await conn.query(
      "UPDATE financeiro_part_contratos SET status = ? WHERE id = ? AND escola_id = ?",
      [novoStatus, contratoId, escolaId]
    );

    let boletosCanceladosAsaas = 0;
    if (novoStatus === "RESCINDIDO" || novoStatus === "CANCELADO") {
      const hoje = hojeIsoBrasilia();
      const [abertosFuturos] = await conn.query(
        `SELECT id, gateway_charge_id
           FROM financeiro_part_titulos
          WHERE escola_id = ? AND contrato_id = ?
            AND status IN ('PENDENTE', 'AGUARDANDO_CONFIRMACAO')
            AND (? = 'CANCELADO' OR data_vencimento >= ?)`,
        [escolaId, contratoId, novoStatus, hoje]
      );

      let cred = null;
      if ((abertosFuturos || []).some((x) => x.gateway_charge_id)) {
        cred = await obterCredenciaisByokEscola(conn, escolaId, {
          exigirChaveAtiva: false,
        }).catch(() => null);
      }

      for (const tit of abertosFuturos || []) {
        if (tit.gateway_charge_id && cred?.apiKey) {
          const okDel = await cancelarCobrancaAsaasByok(cred, tit.gateway_charge_id).catch(
            () => false
          );
          if (okDel) boletosCanceladosAsaas += 1;
        }
        await conn.query(
          "UPDATE financeiro_part_titulos SET status = 'CANCELADO' WHERE id = ? AND escola_id = ?",
          [tit.id, escolaId]
        );
      }
    }

    await conn.query("COMMIT");
    inTransaction = false;
    return res.json({
      ok: true,
      boletos_asaas_cancelados: boletosCanceladosAsaas,
      message: `Status do contrato atualizado para ${novoStatus}.`,
    });
  } catch (err) {
    if (inTransaction && conn) {
      await conn.query("ROLLBACK").catch(() => {});
    }
    return responderErroFinanceiro(res, err, "Erro ao atualizar status do contrato.");
  } finally {
    if (conn && conn !== db && typeof conn.release === "function") {
      conn.release();
    }
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 4. SUBMÓDULO 2: BOLETOS REGISTRADOS FEBRABAN & PIX EMVCo (financeiro.boletos_pix)
// ══════════════════════════════════════════════════════════════════════════════

router.get("/titulos", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const anoLetivo = parseAnoLetivo(req.query?.ano_letivo);
  const competencia = req.query?.competencia ? String(req.query.competencia).trim() : "";
  const statusFiltro = req.query?.status ? String(req.query.status).toUpperCase().trim() : "";
  const busca = req.query?.busca ? String(req.query.busca).trim() : "";

  try {
    await ensureFinanceiroParticularSchema(db);
    const where = ["t.escola_id = ?", "t.ano_letivo = ?"];
    const params = [escolaId, anoLetivo];

    if (/^\d{4}-\d{2}$/.test(competencia)) {
      where.push("t.competencia = ?");
      params.push(competencia);
    }
    if (busca) {
      const f = `%${busca}%`;
      where.push("(a.estudante LIKE ? OR r.nome LIKE ? OR r.cpf LIKE ? OR c.numero_contrato LIKE ?)");
      params.push(f, f, f, f);
    }

    const [rows] = await db.query(
      `SELECT
         t.id, t.escola_id, t.ano_letivo, t.contrato_id, t.acordo_id, t.substituido_por_acordo_id,
         t.aluno_id, a.estudante AS aluno_nome, a.codigo AS aluno_codigo,
         tu.nome AS turma_nome,
         t.responsavel_financeiro_id, r.nome AS responsavel_nome, r.cpf AS responsavel_cpf,
         r.email AS responsavel_email, r.telefone_celular AS responsavel_telefone,
         c.numero_contrato,
         t.origem_titulo, t.numero_parcela, t.total_parcelas, t.competencia, t.descricao,
         DATE_FORMAT(t.data_vencimento, '%Y-%m-%d') AS data_vencimento,
         t.valor_bruto, t.valor_desconto, t.valor_liquido,
         t.multa_percentual, t.juros_mensal_percentual, t.status,
         t.gateway_provider, t.gateway_charge_id, t.external_reference,
         t.invoice_url, t.boleto_url, t.boleto_linha_digitavel,
         t.pix_qrcode_base64, t.pix_copia_cola,
         t.pagamento_informado_em, t.pagamento_informado_obs,
         DATE_FORMAT(t.data_pagamento, '%Y-%m-%d') AS data_pagamento,
         t.valor_pago, t.meio_liquidacao, t.comprovante_referencia, t.baixado_por
       FROM financeiro_part_titulos t
       LEFT JOIN financeiro_part_contratos c ON c.id = t.contrato_id AND c.escola_id = t.escola_id
       LEFT JOIN alunos a ON a.id = t.aluno_id AND a.escola_id = t.escola_id
       LEFT JOIN turmas tu ON tu.id = c.turma_id AND tu.escola_id = t.escola_id
       LEFT JOIN responsaveis r ON r.id = t.responsavel_financeiro_id
       WHERE ${where.join(" AND ")}
       ORDER BY t.data_vencimento ASC, t.id ASC`,
      params
    );

    let enriquecidos = (rows || []).map((r) => {
      const mora = calcularEncargosMoraProRata({
        valorLiquidoBase: r.valor_liquido,
        dataVencimentoIso: r.data_vencimento,
        multaPercentual: r.multa_percentual,
        jurosMensalPercentual: r.juros_mensal_percentual,
        status: r.status,
      });
      const statusEfetivo =
        r.status === "PENDENTE" && mora.vencido ? "VENCIDO" : r.status;
      return {
        ...r,
        status_efetivo: statusEfetivo,
        encargos_mora: mora,
      };
    });

    if (statusFiltro && statusFiltro !== "TODOS") {
      enriquecidos = enriquecidos.filter((x) => x.status_efetivo === statusFiltro);
    }

    return res.json({ ok: true, titulos: enriquecidos });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao listar títulos financeiros.");
  }
});

async function emitirTituloUnicoByok(db, escolaId, tituloId, cred) {
  const [[tit]] = await db.query(
    `SELECT t.*,
            DATE_FORMAT(t.data_vencimento, '%Y-%m-%d') AS venc_iso,
            c.asaas_customer_id AS contrato_customer_id,
            r.nome AS responsavel_nome, r.cpf AS responsavel_cpf,
            r.email AS responsavel_email, r.telefone_celular AS responsavel_telefone,
            a.estudante AS aluno_nome
       FROM financeiro_part_titulos t
       INNER JOIN financeiro_part_contratos c ON c.id = t.contrato_id AND c.escola_id = t.escola_id
       INNER JOIN responsaveis r ON r.id = t.responsavel_financeiro_id
       LEFT JOIN alunos a ON a.id = t.aluno_id AND a.escola_id = t.escola_id
      WHERE t.id = ? AND t.escola_id = ?
      LIMIT 1`,
    [tituloId, escolaId]
  );

  if (!tit) {
    throw new FinanceiroRegulatorioError("Título não encontrado nesta instituição.", {
      status: 404,
      code: "TITULO_NAO_ENCONTRADO",
    });
  }
  if (tit.status === "PAGO" || tit.status === "CANCELADO" || tit.status === "SUBSTITUIDO_ACORDO") {
    throw new FinanceiroRegulatorioError(
      `Não é possível emitir cobrança bancária para título com status ${tit.status}.`,
      { status: 409, code: "TITULO_STATUS_NAO_EMISSIVEL" }
    );
  }
  if (tit.gateway_charge_id) {
    return { ja_emitido: true, titulo_id: tit.id, gateway_charge_id: tit.gateway_charge_id };
  }

  // Se o título já venceu antes da emissão, Asaas exige data de vencimento >= hoje para registrar novo boleto
  const hoje = hojeIsoBrasilia();
  let vencEnvio = tit.venc_iso;
  let valorEnvio = Number(tit.valor_liquido || 0);
  if (vencEnvio < hoje) {
    const mora = calcularEncargosMoraProRata({
      valorLiquidoBase: tit.valor_liquido,
      dataVencimentoIso: vencEnvio,
      multaPercentual: tit.multa_percentual,
      jurosMensalPercentual: tit.juros_mensal_percentual,
      status: tit.status,
      dataReferenciaIso: hoje,
    });
    vencEnvio = hoje;
    valorEnvio = mora.valor_atualizado;
  }

  const customerId =
    tit.contrato_customer_id ||
    (await obterOuCriarSacadoAsaasByok(cred, {
      nome: tit.responsavel_nome,
      cpfCnpj: tit.responsavel_cpf,
      email: tit.responsavel_email,
      telefone: tit.responsavel_telefone,
    }));

  if (!tit.contrato_customer_id && customerId) {
    await db.query(
      "UPDATE financeiro_part_contratos SET asaas_customer_id = ? WHERE id = ? AND escola_id = ?",
      [customerId, tit.contrato_id, escolaId]
    );
  }

  const emitido = await emitirCobrancaRegistradaAsaasByok(cred, {
    customerId,
    escolaId,
    tituloId: tit.id,
    valorLiquido: valorEnvio,
    vencimentoIso: vencEnvio,
    descricao: `${tit.descricao} — Estudante: ${tit.aluno_nome || `#${tit.aluno_id}`}`,
    multaPercentual: tit.multa_percentual,
    jurosMensalPercentual: tit.juros_mensal_percentual,
  });

  await db.query(
    `UPDATE financeiro_part_titulos
        SET gateway_provider = 'ASAAS_BYOK',
            gateway_customer_id = ?,
            gateway_charge_id = ?,
            external_reference = ?,
            invoice_url = ?,
            boleto_url = ?,
            boleto_linha_digitavel = ?,
            pix_qrcode_base64 = ?,
            pix_copia_cola = ?
      WHERE id = ? AND escola_id = ?`,
    [
      emitido.gateway_customer_id,
      emitido.gateway_charge_id,
      emitido.external_reference,
      emitido.invoice_url,
      emitido.boleto_url,
      emitido.boleto_linha_digitavel,
      emitido.pix_qrcode_base64,
      emitido.pix_copia_cola,
      tit.id,
      escolaId,
    ]
  );

  return { ja_emitido: false, titulo_id: tit.id, ...emitido };
}

router.post("/titulos/:id/emitir-cobranca", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const tituloId = Number(req.params.id);

  try {
    await ensureFinanceiroParticularSchema(db);
    // Exige chave BYOK própria da escola — zero fallback para chave mestre!
    const cred = await obterCredenciaisByokEscola(db, escolaId, { exigirChaveAtiva: true });
    const resultado = await emitirTituloUnicoByok(db, escolaId, tituloId, cred);
    return res.json({
      ok: true,
      ...resultado,
      message: resultado.ja_emitido
        ? "Cobrança bancária já estava registrada no Asaas BYOK."
        : "Boleto registrado FEBRABAN e QR Code PIX EMVCo emitidos com sucesso na conta Asaas BYOK da escola.",
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Falha ao emitir cobrança registrada BYOK.");
  }
});

router.post("/titulos/emitir-lote", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const anoLetivo = parseAnoLetivo(req.body?.ano_letivo);
  const competencia = String(req.body?.competencia || "").trim();

  try {
    await ensureFinanceiroParticularSchema(db);
    if (!/^\d{4}-\d{2}$/.test(competencia)) {
      throw new FinanceiroRegulatorioError("Informe a competência (YYYY-MM) para emissão em lote.", {
        status: 422,
        code: "COMPETENCIA_INVALIDA",
      });
    }
    const cred = await obterCredenciaisByokEscola(db, escolaId, { exigirChaveAtiva: true });
    const [pendentes] = await db.query(
      `SELECT id
         FROM financeiro_part_titulos
        WHERE escola_id = ? AND ano_letivo = ? AND competencia = ?
          AND status IN ('PENDENTE', 'VENCIDO')
          AND (gateway_charge_id IS NULL OR gateway_charge_id = '')
        ORDER BY id ASC
        LIMIT 80`,
      [escolaId, anoLetivo, competencia]
    );

    let emitidos = 0;
    const falhas = [];
    for (const row of pendentes || []) {
      try {
        const r = await emitirTituloUnicoByok(db, escolaId, row.id, cred);
        if (!r.ja_emitido) emitidos += 1;
      } catch (e) {
        falhas.push({ titulo_id: row.id, erro: e?.message || "Erro na emissão" });
      }
    }

    return res.json({
      ok: true,
      total_candidatos: (pendentes || []).length,
      emitidos,
      falhas,
      message: `${emitidos} cobrança(s) registrada(s) emitida(s) na competência ${competencia}.`,
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro na emissão em lote via Asaas BYOK.");
  }
});

// Zero Auto-Quitação: marca AGUARDANDO_CONFIRMACAO quando o pagador apresenta comprovante
router.post("/titulos/:id/informar-pagamento", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const tituloId = Number(req.params.id);

  try {
    await ensureFinanceiroParticularSchema(db);
    const [[tit]] = await db.query(
      "SELECT id, status FROM financeiro_part_titulos WHERE id = ? AND escola_id = ? LIMIT 1",
      [tituloId, escolaId]
    );
    if (!tit) {
      return res.status(404).json({ ok: false, message: "Título não encontrado." });
    }
    if (tit.status === "PAGO") {
      return res.status(409).json({ ok: false, message: "Título já liquidado." });
    }

    const obs = String(req.body?.observacao || "Comprovante apresentado à tesouraria — aguardando conciliação").slice(0, 240);
    await db.query(
      `UPDATE financeiro_part_titulos
          SET status = 'AGUARDANDO_CONFIRMACAO',
              pagamento_informado_em = NOW(),
              pagamento_informado_obs = ?
        WHERE id = ? AND escola_id = ?`,
      [obs, tituloId, escolaId]
    );

    return res.json({
      ok: true,
      status: "AGUARDANDO_CONFIRMACAO",
      message: "Título marcado como AGUARDANDO_CONFIRMACAO (mantém trava de inadimplência até confirmação bancária).",
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao registrar informe de pagamento.");
  }
});

// Baixa auditada pelo Gestor Financeiro / Diretor (exige verificação ao vivo se for boleto Asaas BYOK ou justificativa formal c/ comprovante)
router.post("/titulos/:id/confirmar-liquidacao", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const tituloId = Number(req.params.id);

  try {
    await ensureFinanceiroParticularSchema(db);
    const [[tit]] = await db.query(
      `SELECT id, status, valor_liquido, multa_percentual, juros_mensal_percentual,
              DATE_FORMAT(data_vencimento, '%Y-%m-%d') AS data_vencimento,
              gateway_provider, gateway_charge_id
         FROM financeiro_part_titulos
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [tituloId, escolaId]
    );
    if (!tit) {
      return res.status(404).json({ ok: false, message: "Título não encontrado." });
    }
    if (tit.status === "PAGO") {
      return res.status(409).json({ ok: false, message: "Título já está liquidado." });
    }
    if (["CANCELADO", "SUBSTITUIDO_ACORDO"].includes(tit.status)) {
      return res.status(409).json({ ok: false, message: `Título não pode ser baixado (${tit.status}).` });
    }

    const dataPagto = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.data_pagamento || ""))
      ? String(req.body.data_pagamento).slice(0, 10)
      : hojeIsoBrasilia();
    const comprovanteRef = String(req.body?.comprovante_referencia || "").trim();

    let meioLiquidacao = String(req.body?.meio_liquidacao || "PIX_DIRETO_TESOURARIA")
      .toUpperCase()
      .trim()
      .slice(0, 40);
    let valorPagoFinal = Number(req.body?.valor_pago || 0);

    // Se o título possui cobrança registrada no Asaas BYOK, consulta a API oficial primeiro!
    if (tit.gateway_charge_id) {
      const cred = await obterCredenciaisByokEscola(db, escolaId, { exigirChaveAtiva: false });
      if (cred?.apiKey) {
        const cobrancaReal = await consultarCobrancaAsaasByok(cred, tit.gateway_charge_id);
        const stReal = String(cobrancaReal?.status || "").toUpperCase();
        if (["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(stReal)) {
          meioLiquidacao = "CONCILIACAO_API_ASAAS_BYOK";
          valorPagoFinal = Number(cobrancaReal.value || tit.valor_liquido);
        } else if (!comprovanteRef || comprovanteRef.length < 4) {
          throw new FinanceiroRegulatorioError(
            `A cobrança ${tit.gateway_charge_id} ainda consta como '${stReal || "PENDENTE"}' na API do Asaas. Para baixar manualmente por recebimento externo direto na tesouraria, informe obrigatoriamente o Nº de Autenticação/Comprovante Bancário (a cobrança aberta no Asaas será cancelada para evitar pagamento em duplicidade).`,
            { status: 422, code: "COMPROVANTE_OBRIGATORIO_BAIXA_EXTERNA" }
          );
        } else {
          // Recebido diretamente na escola: cancela o boleto antigo no Asaas p/ evitar dupla cobrança
          await cancelarCobrancaAsaasByok(cred, tit.gateway_charge_id).catch(() => false);
        }
      }
    } else if (!comprovanteRef || comprovanteRef.length < 3) {
      throw new FinanceiroRegulatorioError(
        "Informe a referência do comprovante bancário / NSU PIX para confirmar a liquidação manual na tesouraria.",
        { status: 422, code: "COMPROVANTE_OBRIGATORIO_BAIXA_MANUAL" }
      );
    }

    if (valorPagoFinal <= 0) {
      const moraNaData = calcularEncargosMoraProRata({
        valorLiquidoBase: tit.valor_liquido,
        dataVencimentoIso: tit.data_vencimento,
        multaPercentual: tit.multa_percentual,
        jurosMensalPercentual: tit.juros_mensal_percentual,
        status: tit.status,
        dataReferenciaIso: dataPagto,
      });
      valorPagoFinal = moraNaData.valor_atualizado;
    }

    const autor = getUsuarioAuditLabel(req);
    await db.query(
      `UPDATE financeiro_part_titulos
          SET status = 'PAGO',
              data_pagamento = ?,
              valor_pago = ?,
              meio_liquidacao = ?,
              comprovante_referencia = ?,
              baixado_por = ?
        WHERE id = ? AND escola_id = ?`,
      [
        dataPagto,
        centsToDecimal(toCents(valorPagoFinal)),
        meioLiquidacao,
        comprovanteRef.slice(0, 180) || null,
        autor,
        tituloId,
        escolaId,
      ]
    );

    return res.json({
      ok: true,
      message: "Liquidação confirmada e auditada com sucesso.",
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao confirmar liquidação do título.");
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 5. SUBMÓDULO 4: GESTÃO DE INADIMPLÊNCIA, MORA PRO-RATA & ACORDOS (financeiro.inadimplencia)
// ══════════════════════════════════════════════════════════════════════════════

router.get("/inadimplencia", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const anoLetivo = parseAnoLetivo(req.query?.ano_letivo);
  const hoje = hojeIsoBrasilia();

  try {
    await ensureFinanceiroParticularSchema(db);
    const [vencidosRows] = await db.query(
      `SELECT
         t.id, t.ano_letivo, t.contrato_id, t.aluno_id,
         a.estudante AS aluno_nome, a.codigo AS aluno_codigo,
         tu.nome AS turma_nome,
         t.responsavel_financeiro_id,
         r.nome AS responsavel_nome, r.cpf AS responsavel_cpf,
         r.email AS responsavel_email, r.telefone_celular AS responsavel_telefone,
         c.numero_contrato,
         t.competencia, t.descricao, t.numero_parcela, t.total_parcelas,
         DATE_FORMAT(t.data_vencimento, '%Y-%m-%d') AS data_vencimento,
         t.valor_liquido, t.multa_percentual, t.juros_mensal_percentual,
         t.status, t.gateway_charge_id
       FROM financeiro_part_titulos t
       INNER JOIN financeiro_part_contratos c ON c.id = t.contrato_id AND c.escola_id = t.escola_id
       LEFT JOIN alunos a ON a.id = t.aluno_id AND a.escola_id = t.escola_id
       LEFT JOIN turmas tu ON tu.id = c.turma_id AND tu.escola_id = t.escola_id
       LEFT JOIN responsaveis r ON r.id = t.responsavel_financeiro_id
       WHERE t.escola_id = ?
         AND t.ano_letivo <= ?
         AND t.status IN ('PENDENTE', 'VENCIDO', 'AGUARDANDO_CONFIRMACAO', 'ESTORNADO')
         AND t.data_vencimento < ?
       ORDER BY t.data_vencimento ASC, t.id ASC`,
      [escolaId, anoLetivo, hoje]
    );

    const porContratoAlunoMap = new Map();
    let totalPrincipalCents = 0;
    let totalMultaCents = 0;
    let totalJurosCents = 0;
    let totalAtualizadoCents = 0;

    for (const r of vencidosRows || []) {
      const mora = calcularEncargosMoraProRata({
        valorLiquidoBase: r.valor_liquido,
        dataVencimentoIso: r.data_vencimento,
        multaPercentual: r.multa_percentual,
        jurosMensalPercentual: r.juros_mensal_percentual,
        status: r.status,
        dataReferenciaIso: hoje,
      });

      const pCents = toCents(r.valor_liquido);
      const mCents = toCents(mora.valor_multa);
      const jCents = toCents(mora.valor_juros);
      const aCents = toCents(mora.valor_atualizado);

      totalPrincipalCents += pCents;
      totalMultaCents += mCents;
      totalJurosCents += jCents;
      totalAtualizadoCents += aCents;

      const chave = `${r.contrato_id}_${r.aluno_id}`;
      let grp = porContratoAlunoMap.get(chave);
      if (!grp) {
        grp = {
          contrato_id: r.contrato_id,
          numero_contrato: r.numero_contrato,
          aluno_id: r.aluno_id,
          aluno_nome: r.aluno_nome,
          aluno_codigo: r.aluno_codigo,
          turma_nome: r.turma_nome,
          responsavel_financeiro_id: r.responsavel_financeiro_id,
          responsavel_nome: r.responsavel_nome,
          responsavel_cpf: r.responsavel_cpf,
          responsavel_email: r.responsavel_email,
          responsavel_telefone: r.responsavel_telefone,
          maior_atraso_dias: 0,
          principal_cents: 0,
          multa_cents: 0,
          juros_cents: 0,
          atualizado_cents: 0,
          titulos: [],
        };
        porContratoAlunoMap.set(chave, grp);
      }

      if (mora.dias_atraso > grp.maior_atraso_dias) {
        grp.maior_atraso_dias = mora.dias_atraso;
      }
      grp.principal_cents += pCents;
      grp.multa_cents += mCents;
      grp.juros_cents += jCents;
      grp.atualizado_cents += aCents;
      grp.titulos.push({
        ...r,
        encargos_mora: mora,
      });
    }

    const devedores = Array.from(porContratoAlunoMap.values())
      .map((g) => ({
        contrato_id: g.contrato_id,
        numero_contrato: g.numero_contrato,
        aluno_id: g.aluno_id,
        aluno_nome: g.aluno_nome,
        aluno_codigo: g.aluno_codigo,
        turma_nome: g.turma_nome,
        responsavel_financeiro_id: g.responsavel_financeiro_id,
        responsavel_nome: g.responsavel_nome,
        responsavel_cpf: g.responsavel_cpf,
        responsavel_email: g.responsavel_email,
        responsavel_telefone: g.responsavel_telefone,
        qtd_parcelas_vencidas: g.titulos.length,
        maior_atraso_dias: g.maior_atraso_dias,
        total_principal: centsToDecimal(g.principal_cents),
        total_multa: centsToDecimal(g.multa_cents),
        total_juros_pro_rata: centsToDecimal(g.juros_cents),
        total_atualizado: centsToDecimal(g.atualizado_cents),
        // Isolamento estrito Lei 9.870/99 Art. 6º
        impacto_regulamentado: {
          periodo_vigente_pedagogico: "100% LIBERADO (Boletim, Provas, Conteúdos e Transferência)",
          exposicao_perfil_aluno: "BLOQUEADA (Visível apenas ao Responsável Financeiro)",
          rematricula_proximo_ano: `IMPEDIDA P/ ${anoLetivo + 1} ATÉ REGULARIZAÇÃO/ACORDO`,
        },
        titulos: g.titulos,
      }))
      .sort((a, b) => b.maior_atraso_dias - a.maior_atraso_dias);

    const [acordosRows] = await db.query(
      `SELECT ac.*,
              a.estudante AS aluno_nome,
              r.nome AS responsavel_nome,
              c.numero_contrato
         FROM financeiro_part_acordos ac
         LEFT JOIN alunos a ON a.id = ac.aluno_id AND a.escola_id = ac.escola_id
         LEFT JOIN responsaveis r ON r.id = ac.responsavel_financeiro_id
         LEFT JOIN financeiro_part_contratos c ON c.id = ac.contrato_id AND c.escola_id = ac.escola_id
        WHERE ac.escola_id = ?
        ORDER BY ac.id DESC
        LIMIT 50`,
      [escolaId]
    );

    return res.json({
      ok: true,
      data_calculo_pro_rata: hoje,
      resumo: {
        qtd_contratos_inadimplentes: devedores.length,
        qtd_titulos_vencidos: (vencidosRows || []).length,
        total_principal: centsToDecimal(totalPrincipalCents),
        total_multa_cdc: centsToDecimal(totalMultaCents),
        total_juros_pro_rata: centsToDecimal(totalJurosCents),
        total_atualizado: centsToDecimal(totalAtualizadoCents),
      },
      devedores,
      acordos: acordosRows || [],
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao apurar carteira de inadimplência.");
  }
});

// Formalização de Acordo: calcula mora pro-rata, cancela boletos antigos no Asaas (DELETE /payments/:id)
// e substitui por novas parcelas do acordo!
router.post("/inadimplencia/acordos", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;

  let conn = null;
  let inTransaction = false;

  try {
    await ensureFinanceiroParticularSchema(db);
    validarIsolamentoPedagogicoLei9870(req.body);
    const encargosNovasParcelas = validarEncargosMoratoriosCdc({
      multa_percentual: req.body?.multa_percentual ?? 2.0,
      juros_mensal_percentual: req.body?.juros_mensal_percentual ?? 1.0,
    });

    const tituloIds = Array.isArray(req.body?.titulo_ids)
      ? Array.from(new Set(req.body.titulo_ids.map((x) => Number(x)).filter((x) => x > 0)))
      : [];
    if (tituloIds.length === 0) {
      throw new FinanceiroRegulatorioError(
        "Selecione ao menos uma parcela vencida para formalizar o acordo.",
        { status: 422, code: "ACORDO_SEM_TITULOS" }
      );
    }

    const qtdParcelasAcordo = Math.min(24, Math.max(1, Number(req.body?.quantidade_parcelas || 1)));
    const primeiroVencimento = String(req.body?.primeiro_vencimento || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(primeiroVencimento)) {
      throw new FinanceiroRegulatorioError(
        "Informe uma data válida para o 1º vencimento do acordo (YYYY-MM-DD).",
        { status: 422, code: "ACORDO_DATA_INVALIDA" }
      );
    }

    conn = typeof db.getConnection === "function" ? await db.getConnection() : db;
    await conn.query("START TRANSACTION");
    inTransaction = true;

    const ph = tituloIds.map(() => "?").join(",");
    const [originais] = await conn.query(
      `SELECT id, ano_letivo, contrato_id, aluno_id, responsavel_financeiro_id,
              DATE_FORMAT(data_vencimento, '%Y-%m-%d') AS data_vencimento,
              valor_liquido, multa_percentual, juros_mensal_percentual,
              status, gateway_charge_id
         FROM financeiro_part_titulos
        WHERE escola_id = ? AND id IN (${ph})
        FOR UPDATE`,
      [escolaId, ...tituloIds]
    );

    if (!originais || originais.length !== tituloIds.length) {
      throw new FinanceiroRegulatorioError(
        "Um ou mais títulos selecionados não pertencem a esta instituição.",
        { status: 404, code: "ACORDO_TITULO_NAO_ENCONTRADO" }
      );
    }

    const contratosDistintos = new Set(originais.map((o) => Number(o.contrato_id)));
    if (contratosDistintos.size > 1) {
      throw new FinanceiroRegulatorioError(
        "Formalize o acordo agrupando parcelas do mesmo contrato financeiro.",
        { status: 422, code: "ACORDO_MULTIPLOS_CONTRATOS" }
      );
    }

    for (const o of originais) {
      if (!["PENDENTE", "VENCIDO", "AGUARDANDO_CONFIRMACAO", "ESTORNADO"].includes(o.status)) {
        throw new FinanceiroRegulatorioError(
          `O título #${o.id} possui status '${o.status}' e não pode compor renegociação.`,
          { status: 409, code: "ACORDO_TITULO_INDISPONIVEL" }
        );
      }
    }

    const hoje = hojeIsoBrasilia();
    let somaPrincipalCents = 0;
    let somaMultaCents = 0;
    let somaJurosCents = 0;

    for (const o of originais) {
      const mora = calcularEncargosMoraProRata({
        valorLiquidoBase: o.valor_liquido,
        dataVencimentoIso: o.data_vencimento,
        multaPercentual: o.multa_percentual,
        jurosMensalPercentual: o.juros_mensal_percentual,
        status: o.status,
        dataReferenciaIso: hoje,
      });
      somaPrincipalCents += toCents(o.valor_liquido);
      somaMultaCents += toCents(mora.valor_multa);
      somaJurosCents += toCents(mora.valor_juros);
    }

    const dividaAtualizadaCents = somaPrincipalCents + somaMultaCents + somaJurosCents;
    const descontoConcedidoCents = Math.min(
      dividaAtualizadaCents - 100, // mantém no mínimo R$ 1,00
      Math.max(0, toCents(req.body?.desconto_concedido || 0))
    );
    const totalAcordadoCents = dividaAtualizadaCents - descontoConcedidoCents;
    if (totalAcordadoCents <= 0) {
      throw new FinanceiroRegulatorioError("O valor total do acordo deve ser maior que zero.", {
        status: 422,
        code: "ACORDO_VALOR_INVALIDO",
      });
    }

    // Cancela boletos registrados antigos no Asaas BYOK (AGENTS.md §3.5: DELETE /payments/:id)
    const chargesParaCancelar = originais
      .map((o) => o.gateway_charge_id)
      .filter(Boolean);
    let boletosAsaasCancelados = 0;

    if (chargesParaCancelar.length > 0) {
      const cred = await obterCredenciaisByokEscola(conn, escolaId, {
        exigirChaveAtiva: false,
      }).catch(() => null);
      if (cred?.apiKey) {
        for (const chId of chargesParaCancelar) {
          const okCancel = await cancelarCobrancaAsaasByok(cred, chId).catch(() => false);
          if (okCancel) boletosAsaasCancelados += 1;
        }
      }
    }

    const refBase = originais[0];
    const autor = getUsuarioAuditLabel(req);
    const [insAcordo] = await conn.query(
      `INSERT INTO financeiro_part_acordos
        (escola_id, contrato_id, aluno_id, responsavel_financeiro_id,
         valor_principal_original, valor_multa_calculada, valor_juros_calculados,
         desconto_concedido, valor_total_acordado, quantidade_parcelas, primeiro_vencimento,
         multa_percentual, juros_mensal_percentual, titulos_origem_ids_json,
         boletos_asaas_cancelados, status, observacoes, criado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ATIVO', ?, ?)`,
      [
        escolaId,
        refBase.contrato_id,
        refBase.aluno_id,
        refBase.responsavel_financeiro_id,
        centsToDecimal(somaPrincipalCents),
        centsToDecimal(somaMultaCents),
        centsToDecimal(somaJurosCents),
        centsToDecimal(descontoConcedidoCents),
        centsToDecimal(totalAcordadoCents),
        qtdParcelasAcordo,
        primeiroVencimento,
        encargosNovasParcelas.multa_percentual,
        encargosNovasParcelas.juros_mensal_percentual,
        JSON.stringify(tituloIds),
        boletosAsaasCancelados,
        req.body?.observacoes ? String(req.body.observacoes).trim().slice(0, 400) : null,
        autor,
      ]
    );
    const acordoId = insAcordo.insertId;

    // Marca títulos antigos como SUBSTITUIDO_ACORDO
    await conn.query(
      `UPDATE financeiro_part_titulos
          SET status = 'SUBSTITUIDO_ACORDO',
              substituido_por_acordo_id = ?
        WHERE escola_id = ? AND id IN (${ph})`,
      [acordoId, escolaId, ...tituloIds]
    );

    // Gera as novas parcelas do acordo com rateio exato de centavos
    const valorBaseParcelaCents = Math.floor(totalAcordadoCents / qtdParcelasAcordo);
    const restoCents = totalAcordadoCents - valorBaseParcelaCents * qtdParcelasAcordo;

    const anoVenc1 = Number(primeiroVencimento.slice(0, 4));
    const mesVenc1 = Number(primeiroVencimento.slice(5, 7));
    const diaVenc1 = Number(primeiroVencimento.slice(8, 10));

    for (let i = 0; i < qtdParcelasAcordo; i++) {
      const parcCents = valorBaseParcelaCents + (i === 0 ? restoCents : 0);
      const offsetMes = mesVenc1 - 1 + i;
      const yP = anoVenc1 + Math.floor(offsetMes / 12);
      const mP = (offsetMes % 12) + 1;
      const vencParc =
        i === 0 ? primeiroVencimento : construirDataVencimentoIso(yP, mP, diaVenc1);
      const compParc = vencParc.slice(0, 7);

      await conn.query(
        `INSERT INTO financeiro_part_titulos
          (escola_id, ano_letivo, contrato_id, acordo_id, aluno_id, responsavel_financeiro_id,
           origem_titulo, numero_parcela, total_parcelas, competencia, descricao, data_vencimento,
           valor_bruto, valor_desconto, valor_liquido, multa_percentual, juros_mensal_percentual, status)
         VALUES (?, ?, ?, ?, ?, ?, 'ACORDO', ?, ?, ?, ?, ?, ?, 0.00, ?, ?, ?, 'PENDENTE')`,
        [
          escolaId,
          refBase.ano_letivo,
          refBase.contrato_id,
          acordoId,
          refBase.aluno_id,
          refBase.responsavel_financeiro_id,
          i + 1,
          qtdParcelasAcordo,
          compParc,
          `Acordo #${acordoId} — Parcela ${i + 1}/${qtdParcelasAcordo}`,
          vencParc,
          centsToDecimal(parcCents),
          centsToDecimal(parcCents),
          encargosNovasParcelas.multa_percentual,
          encargosNovasParcelas.juros_mensal_percentual,
        ]
      );
    }

    await conn.query("COMMIT");
    inTransaction = false;

    return res.status(201).json({
      ok: true,
      acordo_id: acordoId,
      boletos_asaas_cancelados: boletosAsaasCancelados,
      valor_total_acordado: centsToDecimal(totalAcordadoCents),
      message: `Acordo #${acordoId} formalizado com sucesso (${qtdParcelasAcordo} parcela(s); ${boletosAsaasCancelados} boleto(s) antigo(s) cancelado(s) no Asaas).`,
    });
  } catch (err) {
    if (inTransaction && conn) {
      await conn.query("ROLLBACK").catch(() => {});
    }
    return responderErroFinanceiro(res, err, "Erro ao formalizar acordo de renegociação.");
  } finally {
    if (conn && conn !== db && typeof conn.release === "function") {
      conn.release();
    }
  }
});

// Endpoint Oficial de Verificação de Elegibilidade de Rematrícula (Lei 9.870/1999 Art. 5º e Art. 6º §1º)
router.get("/rematricula/elegibilidade", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const alunoId = Number(req.query?.aluno_id || 0);

  if (!alunoId) {
    return res.status(400).json({ ok: false, message: "Informe aluno_id para avaliar elegibilidade." });
  }

  try {
    const veredito = await avaliarElegibilidadeFinanceiraRematricula(db, {
      escolaId,
      alunoId,
      anoLetivoAtual: req.query?.ano_atual ? Number(req.query.ano_atual) : null,
      anoLetivoDestino: req.query?.ano_destino ? Number(req.query.ano_destino) : null,
      semestreAtual: Number(req.query?.semestre_atual || 0),
      semestreDestino: Number(req.query?.semestre_destino || 0),
    });
    return res.json({ ok: true, veredito });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao avaliar elegibilidade de rematrícula.");
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// 6. SUBMÓDULO 5: FLUXO DE CAIXA & DRE ESCOLAR (financeiro.caixa_dre)
// ══════════════════════════════════════════════════════════════════════════════

router.get("/caixa-dre", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const anoLetivo = parseAnoLetivo(req.query?.ano_letivo);
  const competencia = req.query?.competencia ? String(req.query.competencia).trim() : null;

  try {
    await ensureFinanceiroParticularSchema(db);
    const [[titulosAno], [lancamentosRows]] = await Promise.all([
      db.query(
        `SELECT id, competencia,
                DATE_FORMAT(data_vencimento, '%Y-%m-%d') AS data_vencimento,
                DATE_FORMAT(data_pagamento, '%Y-%m-%d') AS data_pagamento,
                valor_bruto, valor_desconto, valor_liquido, valor_pago,
                multa_percentual, juros_mensal_percentual, status
           FROM financeiro_part_titulos
          WHERE escola_id = ? AND ano_letivo = ?`,
        [escolaId, anoLetivo]
      ),
      db.query(
        `SELECT id, escola_id, ano_letivo, competencia,
                DATE_FORMAT(data_lancamento, '%Y-%m-%d') AS data_lancamento,
                tipo, categoria_codigo, grupo_dre, descricao, favorecido_pagador,
                documento_ref, valor, status, observacoes, criado_por
           FROM financeiro_part_lancamentos_caixa
          WHERE escola_id = ? AND ano_letivo = ?
          ORDER BY data_lancamento DESC, id DESC`,
        [escolaId, anoLetivo]
      ),
    ]);

    const relatorio = consolidarDreCaixaParticular({
      anoLetivo,
      competenciaFiltro: competencia,
      titulosAno: titulosAno || [],
      lancamentosCaixaAno: lancamentosRows || [],
    });

    const lancamentosFiltrados =
      competencia && /^\d{4}-\d{2}$/.test(competencia)
        ? (lancamentosRows || []).filter((l) => l.competencia === competencia)
        : lancamentosRows || [];

    return res.json({
      ok: true,
      categorias_dre: CATEGORIAS_CAIXA_DRE,
      relatorio,
      lancamentos: lancamentosFiltrados,
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao consolidar Fluxo de Caixa e DRE.");
  }
});

router.post("/caixa-dre/lancamentos", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;

  try {
    await ensureFinanceiroParticularSchema(db);
    validarProibicaoSobretaxaInclusaoLbi(req.body);

    const cat = resolverCategoriaCaixaDre(req.body?.categoria_codigo);
    const dataLanc = String(req.body?.data_lancamento || hojeIsoBrasilia()).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dataLanc)) {
      throw new FinanceiroRegulatorioError("Informe uma data de lançamento válida (YYYY-MM-DD).", {
        status: 422,
        code: "DATA_LANCAMENTO_INVALIDA",
      });
    }

    const valorCents = toCents(req.body?.valor);
    if (valorCents <= 0) {
      throw new FinanceiroRegulatorioError("O valor do lançamento deve ser maior que R$ 0,00.", {
        status: 422,
        code: "VALOR_LANCAMENTO_INVALIDO",
      });
    }

    const descricao = String(req.body?.descricao || "").trim();
    if (descricao.length < 3) {
      throw new FinanceiroRegulatorioError("Informe a descrição do lançamento.", {
        status: 422,
        code: "DESCRICAO_OBRIGATORIA",
      });
    }

    const anoLetivo = Number(dataLanc.slice(0, 4));
    const competencia = dataLanc.slice(0, 7);
    const status =
      String(req.body?.status || "REALIZADO").toUpperCase() === "PREVISTO"
        ? "PREVISTO"
        : "REALIZADO";
    const autor = getUsuarioAuditLabel(req);

    const [ins] = await db.query(
      `INSERT INTO financeiro_part_lancamentos_caixa
        (escola_id, ano_letivo, competencia, data_lancamento, tipo, categoria_codigo, grupo_dre,
         descricao, favorecido_pagador, documento_ref, valor, status, observacoes, criado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        escolaId,
        anoLetivo,
        competencia,
        dataLanc,
        cat.tipo,
        cat.codigo,
        cat.grupo_dre,
        descricao.slice(0, 240),
        req.body?.favorecido_pagador ? String(req.body.favorecido_pagador).trim().slice(0, 180) : null,
        req.body?.documento_ref ? String(req.body.documento_ref).trim().slice(0, 80) : null,
        centsToDecimal(valorCents),
        status,
        req.body?.observacoes ? String(req.body.observacoes).trim().slice(0, 400) : null,
        autor,
      ]
    );

    return res.status(201).json({
      ok: true,
      id: ins.insertId,
      message: "Lançamento registrado no Fluxo de Caixa / DRE.",
    });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao salvar lançamento de caixa.");
  }
});

router.put("/caixa-dre/lancamentos/:id/liquidar", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const id = Number(req.params.id);

  try {
    await ensureFinanceiroParticularSchema(db);
    const [upd] = await db.query(
      `UPDATE financeiro_part_lancamentos_caixa
          SET status = 'REALIZADO'
        WHERE id = ? AND escola_id = ? AND status = 'PREVISTO'`,
      [id, escolaId]
    );
    if (!upd?.affectedRows) {
      return res.status(404).json({ ok: false, message: "Lançamento previsto não encontrado." });
    }
    return res.json({ ok: true, message: "Conta prevista baixada como REALIZADA no caixa." });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao efetivar lançamento no caixa.");
  }
});

router.delete("/caixa-dre/lancamentos/:id", async (req, res) => {
  const db = req.db || pool;
  const escolaId = req.escola_id_particular;
  const id = Number(req.params.id);

  try {
    await ensureFinanceiroParticularSchema(db);
    const [del] = await db.query(
      "DELETE FROM financeiro_part_lancamentos_caixa WHERE id = ? AND escola_id = ?",
      [id, escolaId]
    );
    if (!del?.affectedRows) {
      return res.status(404).json({ ok: false, message: "Lançamento não encontrado." });
    }
    return res.json({ ok: true, message: "Lançamento removido do caixa." });
  } catch (err) {
    return responderErroFinanceiro(res, err, "Erro ao remover lançamento de caixa.");
  }
});

export default router;
