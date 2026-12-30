// services/financeiroParticularService.js
// ============================================================================
// EDUCA.MELHOR — Motor Jurídico-Bancário do Trilho Particular (Rede Privada)
// Submódulos atendidos:
//   1. financeiro.mensalidades  (Planos de Anuidade, Parcelas e Bolsas)
//   2. financeiro.contratos     (Contratos Financeiros & Responsável Financeiro)
//   3. financeiro.boletos_pix   (Emissão Registrada FEBRABAN + PIX EMVCo via BYOK Asaas)
//   4. financeiro.inadimplencia (Mora Pro-Rata Die, Régua Legal e Acordos c/ Cancelamento)
//   5. financeiro.caixa_dre     (Contas a Pagar/Receber, Fluxo de Caixa e DRE Escolar)
//
// Blindagens Regulatórias & Bancárias Inegociáveis (Hard-Constraints):
//   • CDC (Lei nº 8.078/1990, Art. 52, § 1º): Multa moratória limitada a 2,00%
//     e juros moratórios limitados a 1,00% a.m. pro-rata die (HTTP 422 se exceder).
//   • LBI (Lei nº 13.146/2015, Art. 28, § 1º + ADI 5357 STF) c/c Lei nº 12.764/2012:
//     Proibição absoluta de sobretaxa, rubrica extra ou mensalidade diferenciada
//     em razão de deficiência, TEA, AEE ou monitor/acompanhante (HTTP 422).
//   • Lei nº 9.870/1999 (Art. 6º e § 1º) + CDC Art. 42:
//     Isolamento estrito Pedagógico × Financeiro (zero bloqueio de boletim, provas,
//     conteúdos ou documentos de transferência no período vigente; bloqueio restrito
//     à Rematrícula para período futuro ano_destino >= ano_atual + 1; proibição de
//     exposição de dívida/cobrança ao perfil ALUNO menor — HTTP 403).
//   • Protocolo Bancário (AGENTS.md §3):
//     BYOK AES-256-GCM (enc:v1:<iv>:<tag>:<cipher>) via SECRET_ENCRYPTION_KEY sem
//     fallback para chave mestre da plataforma; zero código de barras simulado;
//     zero auto-quitação pelo pagador; Webhooks Zero-Trust (timingSafeEqual +
//     GET /v3/payments/:id na chave BYOK + idempotência + reversão em estornos).
// ============================================================================

import crypto from "crypto";
import pool from "../db.js";

export const TETO_MULTA_CDC_PERCENTUAL = 2.0; // Art. 52, § 1º do CDC (Lei 8.078/90)
export const TETO_JUROS_MENSAL_PERCENTUAL = 1.0; // Art. 406 CC / 1,00% a.m. pro-rata die

const ENC_PREFIX = "enc:v1:";
const KDF_SALT = "educamelhor-byok-aes-256-gcm-v1";

// Perfis internos da unidade escolar autorizados a gerir o módulo Financeiro Particular
export const PERFIS_GESTAO_FINANCEIRA_ESCOLA = new Set([
  "diretor",
  "vice_diretor",
  "financeiro",
  "administrativo",
  "supervisor_administrativo",
  "admin",
]);

export const CATEGORIAS_CAIXA_DRE = Object.freeze([
  { codigo: "RECEITA_EXTRA", tipo: "RECEITA", grupo_dre: "OUTRAS_RECEITAS", label: "Outras Receitas Operacionais (Eventos / Taxas Legais / Cantina)" },
  { codigo: "PESSOAL_DOCENTES", tipo: "DESPESA", grupo_dre: "CUSTOS_PEDAGOGICOS", label: "Folha Docente e Coordenação Pedagógica" },
  { codigo: "ENCARGOS_TRIBUTOS", tipo: "DESPESA", grupo_dre: "TRIBUTOS", label: "Encargos Sociais e Tributos (ISS / Simples / Lucro Presumido)" },
  { codigo: "MATERIAL_PEDAGOGICO", tipo: "DESPESA", grupo_dre: "CUSTOS_PEDAGOGICOS", label: "Material Didático, Laboratórios e Projetos Pedagógicos" },
  { codigo: "INFRAESTRUTURA_UTILIDADES", tipo: "DESPESA", grupo_dre: "DESPESAS_OPERACIONAIS", label: "Infraestrutura, Aluguel, Energia, Água, Limpeza e Segurança" },
  { codigo: "ADMINISTRATIVO_GERAL", tipo: "DESPESA", grupo_dre: "DESPESAS_ADMINISTRATIVAS", label: "Despesas Administrativas, Contabilidade e Secretaria" },
  { codigo: "TECNOLOGIA_SISTEMAS", tipo: "DESPESA", grupo_dre: "DESPESAS_ADMINISTRATIVAS", label: "Tecnologia, Licenças de Software e Conectividade" },
  { codigo: "MARKETING_CAPTACAO", tipo: "DESPESA", grupo_dre: "DESPESAS_COMERCIAIS", label: "Captação de Alunos e Comunicação Institucional" },
  { codigo: "DESPESAS_FINANCEIRAS", tipo: "DESPESA", grupo_dre: "DESPESAS_FINANCEIRAS", label: "Tarifas Bancárias e Taxas de Liquidação (PIX / Boletos)" },
]);

const CATEGORIAS_VALIDAS_MAP = new Map(
  CATEGORIAS_CAIXA_DRE.map((c) => [c.codigo, c])
);

// ── Erro Regulatório / Bancário Tipado (HTTP 422 / 403 / 502) ───────────────
export class FinanceiroRegulatorioError extends Error {
  constructor(message, { status = 422, code = "VIOLACAO_REGULATORIA", details = null } = {}) {
    super(message);
    this.name = "FinanceiroRegulatorioError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ── Utilitários Monetários em Centavos Inteiros ──────────────────────────────
export function toCents(val) {
  const n = Number(val || 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export function centsToDecimal(cents) {
  return Number((Number(cents || 0) / 100).toFixed(2));
}

export function hojeIsoBrasilia() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  }).format(new Date());
}

function normalizarTextoAudit(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

// ══════════════════════════════════════════════════════════════════════════════
// 1. CRIPTOGRAFIA BYOK AES-256-GCM (enc:v1:<iv>:<tag>:<cipher>) — ZERO FALLBACK
// ══════════════════════════════════════════════════════════════════════════════

function obterSegredoMestreCriptografia({ exigirConfiguradoEmProd = true } = {}) {
  const rawKey = String(process.env.SECRET_ENCRYPTION_KEY || "").trim();
  if (rawKey.length >= 16) {
    return rawKey;
  }
  const isProd = String(process.env.NODE_ENV || "").toLowerCase() === "production";
  if (isProd && exigirConfiguradoEmProd) {
    throw new FinanceiroRegulatorioError(
      "SECRET_ENCRYPTION_KEY (256 bits) não está configurada no servidor de produção. Operação BYOK abortada por segurança (Fail-Closed).",
      { status: 503, code: "SECRET_ENCRYPTION_KEY_AUSENTE" }
    );
  }
  // Exclusivo para testes locais / ambiente DEV fora de produção
  const devFallback = String(process.env.JWT_SECRET || "dev-only-secret-encryption-key-32b");
  return devFallback;
}

function derivarChaveAes256(secret) {
  // Se for hex exato de 64 caracteres (256 bits puros), usa diretamente; senão deriva 32 bytes via scrypt
  if (/^[0-9a-fA-F]{64}$/.test(secret)) {
    return Buffer.from(secret, "hex");
  }
  return crypto.scryptSync(secret, KDF_SALT, 32);
}

export function decodificarChaveAsaasEntrada(inputKey, inputBase64) {
  const b64 = String(inputBase64 || "").trim();
  if (b64) {
    try {
      const dec = Buffer.from(b64, "base64").toString("utf8").trim();
      if (dec) return dec;
    } catch {
      throw new FinanceiroRegulatorioError(
        "O campo asaas_api_key_base64 informado não é um Base64 válido.",
        { status: 422, code: "BYOK_BASE64_INVALIDO" }
      );
    }
  }
  return String(inputKey || "").trim();
}

export function encryptByokSecret(plainText) {
  const clean = String(plainText || "").trim();
  if (!clean) return "";
  if (clean.startsWith(ENC_PREFIX)) return clean;

  const secret = obterSegredoMestreCriptografia({ exigirConfiguradoEmProd: true });
  const key = derivarChaveAes256(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENC_PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptByokSecret(storedValue) {
  const raw = String(storedValue || "").trim();
  if (!raw) return "";
  if (!raw.startsWith(ENC_PREFIX)) {
    throw new FinanceiroRegulatorioError(
      "Credencial BYOK armazenada em formato inválido (exigido AES-256-GCM enc:v1).",
      { status: 500, code: "BYOK_FORMATO_CRIPTOGRAFIA_INVALIDO" }
    );
  }

  const parts = raw.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) return "";
  const [ivHex, tagHex, cipherHex] = parts;

  try {
    const secret = obterSegredoMestreCriptografia({ exigirConfiguradoEmProd: true });
    const key = derivarChaveAes256(secret);
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(ivHex, "hex")
    );
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(cipherHex, "hex")),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch (err) {
    if (err instanceof FinanceiroRegulatorioError) throw err;
    throw new FinanceiroRegulatorioError(
      "Não foi possível descriptografar a credencial BYOK desta escola (chave de criptografia divergente ou rotacionada). Regrave a chave no painel de configuração bancária.",
      { status: 422, code: "BYOK_FALHA_DESCRIPTOGRAFIA" }
    );
  }
}

export function maskByokSecret(plainOrEncrypted) {
  if (!plainOrEncrypted) return "";
  let plain = "";
  try {
    plain = String(plainOrEncrypted).startsWith(ENC_PREFIX)
      ? decryptByokSecret(plainOrEncrypted)
      : String(plainOrEncrypted);
  } catch {
    return "•••• (chave requer atualização)";
  }
  if (!plain) return "";
  if (plain.length <= 12) return "••••••••";
  const prefix = plain.startsWith("$aact_prod_")
    ? "$aact_prod_"
    : plain.startsWith("$aact_hmlg_")
    ? "$aact_hmlg_"
    : plain.startsWith("$aact_")
    ? "$aact_"
    : plain.slice(0, 6);
  const suffix = plain.slice(-4);
  return `${prefix}••••••••••••••••${suffix}`;
}

export function isMaskedSecretInput(val) {
  const v = String(val || "").trim();
  return v.includes("••••") || v.includes("****");
}

export function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ══════════════════════════════════════════════════════════════════════════════
// 2. VALIDADORES JURÍDICOS HARD-CONSTRAINT (HTTP 422 / 403)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * CDC — Lei nº 8.078/1990, Art. 52, § 1º + Código Civil Art. 406:
 * Multa moratória limitada ao teto absoluto de 2,00% e juros moratórios a 1,00% a.m.
 */
export function validarEncargosMoratoriosCdc({
  multa_percentual = 2.0,
  juros_mensal_percentual = 1.0,
} = {}) {
  const multa = Number(multa_percentual ?? 2.0);
  const juros = Number(juros_mensal_percentual ?? 1.0);

  if (!Number.isFinite(multa) || multa < 0) {
    throw new FinanceiroRegulatorioError(
      "O percentual de multa moratória deve ser um número entre 0,00% e 2,00%.",
      { status: 422, code: "CDC_MULTA_INVALIDA" }
    );
  }
  if (multa > TETO_MULTA_CDC_PERCENTUAL + 1e-6) {
    throw new FinanceiroRegulatorioError(
      `Bloqueio Legal (CDC — Lei nº 8.078/1990, Art. 52, § 1º): a multa moratória informada (${multa
        .toFixed(2)
        .replace(".", ",")}%) excede o teto legal absoluto de 2,00% permitido em contratos educacionais.`,
      {
        status: 422,
        code: "CDC_TETO_MULTA_EXCEDIDO",
        details: { informado: multa, teto_maximo_legal: TETO_MULTA_CDC_PERCENTUAL },
      }
    );
  }

  if (!Number.isFinite(juros) || juros < 0) {
    throw new FinanceiroRegulatorioError(
      "O percentual de juros moratórios mensais deve ser um número entre 0,00% e 1,00%.",
      { status: 422, code: "JUROS_MORATORIOS_INVALIDOS" }
    );
  }
  if (juros > TETO_JUROS_MENSAL_PERCENTUAL + 1e-6) {
    throw new FinanceiroRegulatorioError(
      `Bloqueio Legal (Art. 406 do Código Civil / CDC): os juros moratórios informados (${juros
        .toFixed(2)
        .replace(".", ",")}% a.m.) excedem o limite legal de 1,00% ao mês (0,0333% pro-rata die).`,
      {
        status: 422,
        code: "TETO_JUROS_MORATORIOS_EXCEDIDO",
        details: { informado: juros, teto_maximo_legal: TETO_JUROS_MENSAL_PERCENTUAL },
      }
    );
  }

  return {
    multa_percentual: Number(multa.toFixed(2)),
    juros_mensal_percentual: Number(juros.toFixed(2)),
  };
}

// Campos e padrões textuais que caracterizam cobrança discriminatória por deficiência/TEA/AEE
const CAMPOS_PROIBIDOS_LBI = [
  "taxa_aee",
  "adicional_aee",
  "valor_aee",
  "sobretaxa_aee",
  "taxa_inclusao",
  "adicional_inclusao",
  "taxa_monitor",
  "adicional_monitor",
  "taxa_acompanhante",
  "adicional_tea",
  "taxa_atendimento_diferencial",
  "cobrar_atendimento_diferencial",
  "vinculado_atendimento_diferencial",
];

const REGEX_RUBRICA_DISCRIMINATORIA_LBI =
  /\b(sobretaxa|adicional|taxa\s+extra|acrescimo|cobranca\s+extra|custo\s+extra|mensalidade\s+diferenciada)\b[\s\S]{0,60}\b(aee|tea|autism\w*|deficien\w*|inclusao|atendimento\s+educacional\s+especializado|atendimento\s+diferencial|monitor\w*|acompanhant\w*|mediador\w*|laudo|neurodiverg\w*|tdah|down|libras)\b|\b(taxa|adicional|mensalidade)\s+(de\s+|para\s+)?(aee|tea|autism\w*|inclusao|monitor\s+exclusivo|acompanhante\s+terapeutico|mediador\s+escolar|atendimento\s+diferencial)\b/i;

/**
 * LBI — Lei Federal nº 13.146/2015 (Art. 28, § 1º + ADI 5357 STF) c/c Lei nº 12.764/2012:
 * Proíbe qualquer sobretaxa, adicional de monitor/acompanhante ou rubrica vinculada a AEE/TEA/deficiência.
 */
export function validarProibicaoSobretaxaInclusaoLbi(payload = {}) {
  if (!payload || typeof payload !== "object") return;

  for (const campo of CAMPOS_PROIBIDOS_LBI) {
    const val = payload[campo];
    if (val !== undefined && val !== null && val !== false && val !== 0 && val !== "0" && val !== "") {
      throw new FinanceiroRegulatorioError(
        "Bloqueio Constitucional (Lei nº 13.146/2015 — LBI, Art. 28, § 1º; ADI 5357 STF; Lei nº 12.764/2012): é terminantemente proibido cadastrar sobretaxa, adicional de monitor/acompanhante ou cobrança vinculada a Atendimento Educacional Especializado (AEE), deficiência ou TEA.",
        {
          status: 422,
          code: "VIOLACAO_LBI_ADI5357_SOBRETAXA_INCLUSAO",
          details: { campo_rejeitado: campo },
        }
      );
    }
  }

  const tipoRubrica = normalizarTextoAudit(
    payload.tipo_rubrica || payload.categoria_rubrica || payload.vinculo_condicao || ""
  );
  if (
    /\b(aee|tea|autism|deficien|atendimento_diferencial|atendimento diferencial|monitor_inclusao|acompanhante_especializado)\b/.test(
      tipoRubrica
    )
  ) {
    throw new FinanceiroRegulatorioError(
      "Bloqueio Constitucional (LBI, Art. 28, § 1º e ADI 5357 STF): rubricas financeiras não podem ser vinculadas a AEE, atendimento diferencial, deficiência ou TEA.",
      {
        status: 422,
        code: "VIOLACAO_LBI_ADI5357_RUBRICA_AEE",
        details: { tipo_rubrica: payload.tipo_rubrica || payload.categoria_rubrica },
      }
    );
  }

  const textosAuditados = [
    payload.nome_plano,
    payload.descricao,
    payload.observacoes,
    payload.rubrica_extra_descricao,
    ...(Array.isArray(payload.rubricas)
      ? payload.rubricas.map((r) => `${r?.nome || ""} ${r?.descricao || ""} ${r?.tipo || ""}`)
      : []),
  ]
    .map((t) => normalizarTextoAudit(t))
    .filter(Boolean);

  for (const txt of textosAuditados) {
    if (REGEX_RUBRICA_DISCRIMINATORIA_LBI.test(txt)) {
      throw new FinanceiroRegulatorioError(
        "Bloqueio Constitucional (Lei nº 13.146/2015 — LBI, Art. 28, § 1º; ADI 5357 STF; Lei nº 12.764/2012): é ilícito instituir sobretaxa, adicional de monitor/mediador ou mensalidade diferenciada em razão de deficiência, AEE ou TEA.",
        {
          status: 422,
          code: "VIOLACAO_LBI_ADI5357_SOBRETAXA_INCLUSAO",
        }
      );
    }
  }
}

/**
 * Lei Federal nº 9.870/1999, Art. 6º e § 1º + Art. 42 do CDC:
 * Rejeita qualquer tentativa de ativar bloqueio pedagógico, retenção documental ou exposição de cobrança ao aluno.
 */
export function validarIsolamentoPedagogicoLei9870(payload = {}) {
  if (!payload || typeof payload !== "object") return;
  const FLAGS_ILEGAIS_LEI_9870 = [
    "bloquear_boletim_inadimplente",
    "bloquear_boletim",
    "bloquear_provas",
    "suspender_provas",
    "bloquear_conteudos",
    "reter_historico_escolar",
    "reter_declaracao_transferencia",
    "bloquear_documentos_transferencia",
    "expor_cobranca_perfil_aluno",
    "notificar_cobranca_aluno",
  ];

  for (const flag of FLAGS_ILEGAIS_LEI_9870) {
    const v = payload[flag];
    if (v === true || v === 1 || v === "1" || String(v || "").toLowerCase() === "true") {
      throw new FinanceiroRegulatorioError(
        "Bloqueio Legal (Lei Federal nº 9.870/1999, Art. 6º e Art. 42 do CDC): são proibidas a suspensão de provas, o bloqueio de boletim/conteúdos, a retenção de documentos de transferência e a exposição de cobrança ao estudante por motivo de inadimplemento.",
        {
          status: 422,
          code: "VIOLACAO_LEI_9870_ART6_SANCAO_PEDAGOGICA",
          details: { flag_rejeitada: flag },
        }
      );
    }
  }
}

/**
 * Valida se o usuário autenticado NÃO é estudante menor/perfil ALUNO (Lei 9.870/99 Art. 6º + CDC Art. 42).
 */
export function garantirBloqueioExposicaoAluno(user = {}) {
  const perfil = String(user?.perfil || user?.tipo || user?.role || "")
    .toLowerCase()
    .trim();
  const scope = String(user?.scope || "").toLowerCase().trim();
  if (
    perfil === "aluno" ||
    perfil === "estudante" ||
    scope === "aluno" ||
    Boolean(user?.aluno_id && !user?.responsavel_id && !PERFIS_GESTAO_FINANCEIRA_ESCOLA.has(perfil))
  ) {
    throw new FinanceiroRegulatorioError(
      "Acesso vedado (Lei nº 9.870/1999, Art. 6º e Art. 42 do CDC): informações de cobrança, boletos e inadimplência são restritas exclusivamente ao Responsável Financeiro e à gestão financeira da instituição, jamais sendo expostas ao perfil do estudante.",
      { status: 403, code: "VEDADO_EXPOSICAO_COBRANCA_ALUNO_LEI_9870_CDC_42" }
    );
  }
}

/**
 * Calcula encargos moratórios pro-rata die sempre que data_vencimento < dataReferencia
 * e o título estiver em aberto (PENDENTE / VENCIDO / AGUARDANDO_CONFIRMACAO).
 */
export function calcularEncargosMoraProRata({
  valorLiquidoBase,
  dataVencimentoIso,
  multaPercentual = 2.0,
  jurosMensalPercentual = 1.0,
  status = "PENDENTE",
  dataReferenciaIso = null,
}) {
  const baseCents = Math.max(0, toCents(valorLiquidoBase));
  const st = String(status || "PENDENTE").toUpperCase().trim();
  const refIso = String(dataReferenciaIso || hojeIsoBrasilia()).slice(0, 10);
  const vencIso = String(dataVencimentoIso || "").slice(0, 10);

  const statusQuitadoOuInativo = new Set([
    "PAGO",
    "CANCELADO",
    "SUBSTITUIDO_ACORDO",
    "ISENTO",
  ]);

  if (
    baseCents === 0 ||
    statusQuitadoOuInativo.has(st) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(vencIso) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(refIso) ||
    vencIso >= refIso
  ) {
    return {
      vencido: false,
      dias_atraso: 0,
      valor_base: centsToDecimal(baseCents),
      multa_percentual_aplicada: 0,
      juros_mensal_aplicado: 0,
      valor_multa: 0,
      valor_juros: 0,
      valor_atualizado: centsToDecimal(baseCents),
    };
  }

  const dtVencUtc = Date.UTC(
    Number(vencIso.slice(0, 4)),
    Number(vencIso.slice(5, 7)) - 1,
    Number(vencIso.slice(8, 10))
  );
  const dtRefUtc = Date.UTC(
    Number(refIso.slice(0, 4)),
    Number(refIso.slice(5, 7)) - 1,
    Number(refIso.slice(8, 10))
  );
  const diasAtraso = Math.max(0, Math.round((dtRefUtc - dtVencUtc) / 86_400_000));
  if (diasAtraso <= 0) {
    return {
      vencido: false,
      dias_atraso: 0,
      valor_base: centsToDecimal(baseCents),
      multa_percentual_aplicada: 0,
      juros_mensal_aplicado: 0,
      valor_multa: 0,
      valor_juros: 0,
      valor_atualizado: centsToDecimal(baseCents),
    };
  }

  // Garante teto legal do CDC mesmo em registros históricos
  const multaPctEfetiva = Math.min(
    TETO_MULTA_CDC_PERCENTUAL,
    Math.max(0, Number(multaPercentual ?? 2.0))
  );
  const jurosMensalEfetivo = Math.min(
    TETO_JUROS_MENSAL_PERCENTUAL,
    Math.max(0, Number(jurosMensalPercentual ?? 1.0))
  );

  const multaCents = Math.round(baseCents * (multaPctEfetiva / 100));
  // Pro-rata die linear: (juros_mensal / 30) * dias_atraso
  const taxaDiaria = jurosMensalEfetivo / 100 / 30;
  const jurosCents = Math.round(baseCents * taxaDiaria * diasAtraso);
  const totalCents = baseCents + multaCents + jurosCents;

  return {
    vencido: true,
    dias_atraso: diasAtraso,
    valor_base: centsToDecimal(baseCents),
    multa_percentual_aplicada: multaPctEfetiva,
    juros_mensal_aplicado: jurosMensalEfetivo,
    valor_multa: centsToDecimal(multaCents),
    valor_juros: centsToDecimal(jurosCents),
    valor_atualizado: centsToDecimal(totalCents),
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// 3. SCHEMA IDEMPOTENTE DO TRILHO PARTICULAR (FAST-PATH INFORMATION_SCHEMA)
// ══════════════════════════════════════════════════════════════════════════════

let _partSchemaReady = false;
let _partSchemaPromise = null;

const TABELAS_FINANCEIRO_PARTICULAR = [
  "financeiro_part_config",
  "financeiro_part_planos",
  "financeiro_part_contratos",
  "financeiro_part_acordos",
  "financeiro_part_titulos",
  "financeiro_part_lancamentos_caixa",
  "financeiro_part_webhook_events_log",
];

export async function ensureFinanceiroParticularSchema(dbConn = pool) {
  if (_partSchemaReady) return;
  if (_partSchemaPromise) return _partSchemaPromise;

  _partSchemaPromise = (async () => {
    try {
      const [rows] = await dbConn.query(
        `SELECT DISTINCT TABLE_NAME
           FROM INFORMATION_SCHEMA.TABLES
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME IN (${TABELAS_FINANCEIRO_PARTICULAR.map(() => "?").join(",")})`,
        TABELAS_FINANCEIRO_PARTICULAR
      );
      const existentes = new Set((rows || []).map((r) => String(r.TABLE_NAME || "")));
      if (TABELAS_FINANCEIRO_PARTICULAR.every((t) => existentes.has(t))) {
        _partSchemaReady = true;
        return;
      }

      // 1) Configuração Bancária BYOK da Escola Particular (AES-256-GCM; zero fallback p/ chave mestre)
      await dbConn.query(`
        CREATE TABLE IF NOT EXISTS financeiro_part_config (
          escola_id                  INT NOT NULL,
          modo_cobranca              ENUM('ASAAS_BYOK', 'DIRETO_MANUAL') NOT NULL DEFAULT 'ASAAS_BYOK',
          asaas_ambiente             ENUM('PRODUCTION', 'SANDBOX') NOT NULL DEFAULT 'PRODUCTION',
          asaas_api_key_enc          TEXT DEFAULT NULL COMMENT 'AES-256-GCM enc:v1:<iv>:<tag>:<cipher>',
          asaas_webhook_token_enc    TEXT DEFAULT NULL COMMENT 'AES-256-GCM enc:v1:<iv>:<tag>:<cipher>',
          multa_padrao_percentual    DECIMAL(5,2) NOT NULL DEFAULT 2.00 COMMENT 'Teto CDC Art. 52 §1º = 2.00%',
          juros_padrao_mensal_pct    DECIMAL(5,2) NOT NULL DEFAULT 1.00 COMMENT 'Teto legal = 1.00% a.m. pro-rata die',
          instrucoes_boleto          VARCHAR(255) DEFAULT NULL,
          atualizado_por             VARCHAR(180) DEFAULT NULL,
          atualizado_em              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (escola_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // 2) Planos de Anuidade & Mensalidades por Etapa (financeiro.mensalidades)
      await dbConn.query(`
        CREATE TABLE IF NOT EXISTS financeiro_part_planos (
          id                                INT UNSIGNED NOT NULL AUTO_INCREMENT,
          escola_id                         INT NOT NULL,
          ano_letivo                        SMALLINT UNSIGNED NOT NULL,
          etapa_id                          INT DEFAULT NULL COMMENT 'FK canônica etapas.id',
          turno                             VARCHAR(40) DEFAULT NULL,
          nome_plano                        VARCHAR(160) NOT NULL,
          regime_periodo                    ENUM('ANUAL', 'SEMESTRAL') NOT NULL DEFAULT 'ANUAL',
          quantidade_parcelas               TINYINT UNSIGNED NOT NULL DEFAULT 12,
          valor_anuidade                    DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          valor_mensalidade                 DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          dia_vencimento_padrao             TINYINT UNSIGNED NOT NULL DEFAULT 10,
          desconto_pontualidade_percentual  DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          desconto_irmaos_percentual        DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          multa_percentual                  DECIMAL(5,2) NOT NULL DEFAULT 2.00,
          juros_mensal_percentual           DECIMAL(5,2) NOT NULL DEFAULT 1.00,
          observacoes                       VARCHAR(400) DEFAULT NULL,
          ativo                             TINYINT(1) NOT NULL DEFAULT 1,
          criado_por                        VARCHAR(180) DEFAULT NULL,
          criado_em                         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          atualizado_em                     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          INDEX idx_fp_planos_escola_ano (escola_id, ano_letivo, ativo),
          INDEX idx_fp_planos_etapa (escola_id, etapa_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // 3) Contratos Financeiros de Prestação de Serviços Educacionais (financeiro.contratos)
      await dbConn.query(`
        CREATE TABLE IF NOT EXISTS financeiro_part_contratos (
          id                          INT UNSIGNED NOT NULL AUTO_INCREMENT,
          escola_id                   INT NOT NULL,
          ano_letivo                  SMALLINT UNSIGNED NOT NULL,
          semestre                    TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '0 = Anual; 1 ou 2 = Semestral',
          numero_contrato             VARCHAR(50) NOT NULL,
          aluno_id                    INT NOT NULL,
          matricula_id                INT DEFAULT NULL,
          turma_id                    INT DEFAULT NULL,
          responsavel_financeiro_id   INT NOT NULL,
          plano_id                    INT UNSIGNED NOT NULL,
          quantidade_parcelas         TINYINT UNSIGNED NOT NULL DEFAULT 12,
          dia_vencimento              TINYINT UNSIGNED NOT NULL DEFAULT 10,
          mes_primeira_parcela        TINYINT UNSIGNED NOT NULL DEFAULT 1,
          valor_mensalidade_bruto     DECIMAL(12,2) NOT NULL,
          bolsa_desconto_percentual   DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          desconto_fixo_valor         DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          motivo_desconto             VARCHAR(200) DEFAULT NULL,
          valor_mensalidade_liquido   DECIMAL(12,2) NOT NULL,
          multa_percentual            DECIMAL(5,2) NOT NULL DEFAULT 2.00,
          juros_mensal_percentual     DECIMAL(5,2) NOT NULL DEFAULT 1.00,
          asaas_customer_id           VARCHAR(80) DEFAULT NULL,
          status                      ENUM('ATIVO', 'QUITADO', 'RESCINDIDO', 'CANCELADO') NOT NULL DEFAULT 'ATIVO',
          observacoes                 TEXT DEFAULT NULL,
          criado_por                  VARCHAR(180) DEFAULT NULL,
          criado_em                   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          atualizado_em               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_fp_contrato_num (escola_id, numero_contrato),
          INDEX idx_fp_contratos_escola_ano (escola_id, ano_letivo, status),
          INDEX idx_fp_contratos_aluno (escola_id, aluno_id, ano_letivo),
          INDEX idx_fp_contratos_resp (escola_id, responsavel_financeiro_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // 4) Acordos e Renegociações de Inadimplência (financeiro.inadimplencia)
      await dbConn.query(`
        CREATE TABLE IF NOT EXISTS financeiro_part_acordos (
          id                          INT UNSIGNED NOT NULL AUTO_INCREMENT,
          escola_id                   INT NOT NULL,
          contrato_id                 INT UNSIGNED NOT NULL,
          aluno_id                    INT NOT NULL,
          responsavel_financeiro_id   INT NOT NULL,
          valor_principal_original    DECIMAL(12,2) NOT NULL,
          valor_multa_calculada       DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          valor_juros_calculados      DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          desconto_concedido          DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          valor_total_acordado        DECIMAL(12,2) NOT NULL,
          quantidade_parcelas         TINYINT UNSIGNED NOT NULL DEFAULT 1,
          primeiro_vencimento         DATE NOT NULL,
          multa_percentual            DECIMAL(5,2) NOT NULL DEFAULT 2.00,
          juros_mensal_percentual     DECIMAL(5,2) NOT NULL DEFAULT 1.00,
          titulos_origem_ids_json     JSON NOT NULL,
          boletos_asaas_cancelados    INT UNSIGNED NOT NULL DEFAULT 0,
          status                      ENUM('ATIVO', 'QUITADO', 'QUEBRADO', 'CANCELADO') NOT NULL DEFAULT 'ATIVO',
          observacoes                 VARCHAR(400) DEFAULT NULL,
          criado_por                  VARCHAR(180) DEFAULT NULL,
          criado_em                   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          atualizado_em               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          INDEX idx_fp_acordos_escola (escola_id, status),
          INDEX idx_fp_acordos_resp (escola_id, responsavel_financeiro_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // 5) Títulos / Mensalidades / Boletos & PIX (financeiro.boletos_pix & financeiro.inadimplencia)
      await dbConn.query(`
        CREATE TABLE IF NOT EXISTS financeiro_part_titulos (
          id                          INT UNSIGNED NOT NULL AUTO_INCREMENT,
          escola_id                   INT NOT NULL,
          ano_letivo                  SMALLINT UNSIGNED NOT NULL,
          contrato_id                 INT UNSIGNED NOT NULL,
          acordo_id                   INT UNSIGNED DEFAULT NULL COMMENT 'Preenchido quando o título nasce de um Acordo',
          substituido_por_acordo_id   INT UNSIGNED DEFAULT NULL COMMENT 'Preenchido quando substituído em renegociação',
          aluno_id                    INT NOT NULL,
          responsavel_financeiro_id   INT NOT NULL,
          origem_titulo               ENUM('MENSALIDADE', 'MATRICULA', 'ACORDO') NOT NULL DEFAULT 'MENSALIDADE',
          numero_parcela              TINYINT UNSIGNED NOT NULL DEFAULT 1,
          total_parcelas              TINYINT UNSIGNED NOT NULL DEFAULT 12,
          competencia                 CHAR(7) NOT NULL COMMENT 'YYYY-MM',
          descricao                   VARCHAR(220) NOT NULL,
          data_vencimento             DATE NOT NULL,
          valor_bruto                 DECIMAL(12,2) NOT NULL,
          valor_desconto              DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          valor_liquido               DECIMAL(12,2) NOT NULL,
          multa_percentual            DECIMAL(5,2) NOT NULL DEFAULT 2.00,
          juros_mensal_percentual     DECIMAL(5,2) NOT NULL DEFAULT 1.00,
          status                      ENUM('PENDENTE', 'VENCIDO', 'AGUARDANDO_CONFIRMACAO', 'PAGO', 'CANCELADO', 'SUBSTITUIDO_ACORDO', 'ESTORNADO') NOT NULL DEFAULT 'PENDENTE',
          gateway_provider            ENUM('NENHUM', 'ASAAS_BYOK', 'DIRETO_MANUAL') NOT NULL DEFAULT 'NENHUM',
          gateway_customer_id         VARCHAR(80) DEFAULT NULL,
          gateway_charge_id           VARCHAR(80) DEFAULT NULL,
          external_reference          VARCHAR(120) DEFAULT NULL,
          invoice_url                 VARCHAR(500) DEFAULT NULL,
          boleto_url                  VARCHAR(500) DEFAULT NULL,
          boleto_linha_digitavel      VARCHAR(140) DEFAULT NULL COMMENT 'Exclusivamente FEBRABAN real — proibido simular',
          pix_qrcode_base64           LONGTEXT DEFAULT NULL,
          pix_copia_cola              TEXT DEFAULT NULL COMMENT 'Exclusivamente EMVCo oficial BACEN',
          pagamento_informado_em      DATETIME DEFAULT NULL,
          pagamento_informado_obs     VARCHAR(255) DEFAULT NULL,
          data_pagamento              DATE DEFAULT NULL,
          valor_pago                  DECIMAL(12,2) DEFAULT NULL,
          meio_liquidacao             VARCHAR(40) DEFAULT NULL COMMENT 'WEBHOOK_ASAAS | PIX_MANUAL_AUDITADO | TRANSFERENCIA_AUDITADA',
          comprovante_referencia      VARCHAR(180) DEFAULT NULL,
          baixado_por                 VARCHAR(180) DEFAULT NULL,
          criado_em                   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          atualizado_em               DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          INDEX idx_fp_titulos_escola_ano (escola_id, ano_letivo, status, data_vencimento),
          INDEX idx_fp_titulos_aluno (escola_id, aluno_id, status, data_vencimento),
          INDEX idx_fp_titulos_resp (escola_id, responsavel_financeiro_id, status),
          INDEX idx_fp_titulos_charge (escola_id, gateway_charge_id),
          INDEX idx_fp_titulos_comp (escola_id, competencia)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // 6) Lançamentos de Fluxo de Caixa & Despesas Operacionais para DRE (financeiro.caixa_dre)
      await dbConn.query(`
        CREATE TABLE IF NOT EXISTS financeiro_part_lancamentos_caixa (
          id                  INT UNSIGNED NOT NULL AUTO_INCREMENT,
          escola_id           INT NOT NULL,
          ano_letivo          SMALLINT UNSIGNED NOT NULL,
          competencia         CHAR(7) NOT NULL COMMENT 'YYYY-MM',
          data_lancamento     DATE NOT NULL,
          tipo                ENUM('RECEITA', 'DESPESA') NOT NULL,
          categoria_codigo    VARCHAR(50) NOT NULL,
          grupo_dre           VARCHAR(50) NOT NULL,
          descricao           VARCHAR(240) NOT NULL,
          favorecido_pagador  VARCHAR(180) DEFAULT NULL,
          documento_ref       VARCHAR(80) DEFAULT NULL,
          valor               DECIMAL(12,2) NOT NULL,
          status              ENUM('PREVISTO', 'REALIZADO', 'CANCELADO') NOT NULL DEFAULT 'REALIZADO',
          observacoes         VARCHAR(400) DEFAULT NULL,
          criado_por          VARCHAR(180) DEFAULT NULL,
          criado_em           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          atualizado_em       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          INDEX idx_fp_caixa_escola_comp (escola_id, ano_letivo, competencia, status),
          INDEX idx_fp_caixa_tipo (escola_id, tipo, grupo_dre)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // 7) Log Atômico de Idempotência de Webhooks BYOK por Escola
      await dbConn.query(`
        CREATE TABLE IF NOT EXISTS financeiro_part_webhook_events_log (
          id                      BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          escola_id               INT NOT NULL,
          event_key               VARCHAR(190) NOT NULL,
          event_type              VARCHAR(80) NOT NULL,
          gateway_charge_id       VARCHAR(80) NOT NULL,
          titulo_id               INT UNSIGNED DEFAULT NULL,
          status_verificado_api   VARCHAR(50) DEFAULT NULL,
          processed_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uk_fp_wh_event_key (event_key),
          INDEX idx_fp_wh_escola_charge (escola_id, gateway_charge_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      _partSchemaReady = true;
    } catch (err) {
      console.error("[FINANCEIRO_PARTICULAR][SCHEMA] Erro:", err?.message || err);
    } finally {
      _partSchemaPromise = null;
    }
  })();

  return _partSchemaPromise;
}

// ══════════════════════════════════════════════════════════════════════════════
// 4. CLIENTE ASAAS BYOK POR ESCOLA — ZERO FALLBACK PARA CHAVE MESTRE
// ══════════════════════════════════════════════════════════════════════════════

export async function obterCredenciaisByokEscola(db, escolaId, { exigirChaveAtiva = true } = {}) {
  const escId = Number(escolaId);
  const [[cfg]] = await db.query(
    `SELECT escola_id, modo_cobranca, asaas_ambiente, asaas_api_key_enc,
            asaas_webhook_token_enc, multa_padrao_percentual, juros_padrao_mensal_pct,
            instrucoes_boleto, atualizado_por, atualizado_em
       FROM financeiro_part_config
      WHERE escola_id = ?
      LIMIT 1`,
    [escId]
  );

  if (!cfg) {
    if (exigirChaveAtiva) {
      throw new FinanceiroRegulatorioError(
        "Gateway BYOK não configurado para esta instituição. Configure a chave Asaas própria da escola (AES-256-GCM) antes de emitir boletos registrados ou PIX — proibido fallback para chave mestre da plataforma.",
        { status: 422, code: "BYOK_ASAAS_NAO_CONFIGURADO" }
      );
    }
    return null;
  }

  const modo = String(cfg.modo_cobranca || "ASAAS_BYOK").toUpperCase();
  if (exigirChaveAtiva && modo !== "ASAAS_BYOK") {
    throw new FinanceiroRegulatorioError(
      "Esta instituição está configurada no modo DIRETO_MANUAL. Para emitir boletos registrados FEBRABAN e QR Code PIX automático, ative o modo ASAAS_BYOK com a chave própria da escola.",
      { status: 422, code: "BYOK_MODO_DIRETO_ATIVO" }
    );
  }

  let apiKeyPlain = "";
  if (cfg.asaas_api_key_enc) {
    apiKeyPlain = decryptByokSecret(cfg.asaas_api_key_enc);
  }

  if (exigirChaveAtiva && (!apiKeyPlain || apiKeyPlain.length < 16)) {
    // REGRA INEGOCIÁVEL AGENTS.md §3.3: JAMAIS fazer fallback para process.env.ASAAS_API_KEY!
    throw new FinanceiroRegulatorioError(
      "Chave Asaas BYOK ausente ou inválida para esta escola. Operação abortada (Zero Fallback Cruzado com a conta mestre da plataforma).",
      { status: 422, code: "BYOK_ASAAS_CHAVE_AUSENTE_OU_INVALIDA" }
    );
  }

  let webhookTokenPlain = "";
  if (cfg.asaas_webhook_token_enc) {
    try {
      webhookTokenPlain = decryptByokSecret(cfg.asaas_webhook_token_enc);
    } catch {
      webhookTokenPlain = "";
    }
  }

  const ambienteInferido = apiKeyPlain.startsWith("$aact_prod_")
    ? "PRODUCTION"
    : apiKeyPlain.startsWith("$aact_hmlg_")
    ? "SANDBOX"
    : String(cfg.asaas_ambiente || "PRODUCTION").toUpperCase();

  const baseUrl =
    ambienteInferido === "PRODUCTION"
      ? "https://api.asaas.com/v3"
      : "https://api-sandbox.asaas.com/v3";

  return {
    escola_id: escId,
    modo_cobranca: modo,
    ambiente: ambienteInferido,
    baseUrl,
    apiKey: apiKeyPlain,
    webhookToken: webhookTokenPlain,
    multa_padrao_percentual: Math.min(
      TETO_MULTA_CDC_PERCENTUAL,
      Number(cfg.multa_padrao_percentual ?? 2.0)
    ),
    juros_padrao_mensal_pct: Math.min(
      TETO_JUROS_MENSAL_PERCENTUAL,
      Number(cfg.juros_padrao_mensal_pct ?? 1.0)
    ),
    instrucoes_boleto: cfg.instrucoes_boleto || null,
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "EducaMelhor-EscolaByok/1.0",
      access_token: apiKeyPlain,
    },
  };
}

export async function obterOuCriarSacadoAsaasByok(
  cred,
  { nome, cpfCnpj, email, telefone, fetchImpl = fetch }
) {
  const cleanDoc = String(cpfCnpj || "").replace(/\D/g, "");
  const cleanPhone = String(telefone || "").replace(/\D/g, "");
  if (cleanDoc.length !== 11 && cleanDoc.length !== 14) {
    throw new FinanceiroRegulatorioError(
      "O Responsável Financeiro precisa ter um CPF (11 dígitos) ou CNPJ (14 dígitos) válido para emissão de boleto registrado FEBRABAN / PIX.",
      { status: 422, code: "RESPONSAVEL_FINANCEIRO_CPF_INVALIDO" }
    );
  }

  const searchRes = await fetchImpl(
    `${cred.baseUrl}/customers?cpfCnpj=${encodeURIComponent(cleanDoc)}`,
    { headers: cred.headers }
  );
  if (searchRes.status === 401 || searchRes.status === 403) {
    throw new FinanceiroRegulatorioError(
      "A chave Asaas BYOK cadastrada pela escola foi recusada pela API do Asaas (HTTP 401/403). Verifique a chave e o ambiente (Produção vs Sandbox). Nenhum fallback foi executado.",
      { status: 502, code: "BYOK_ASAAS_CREDENCIAIS_RECUSADAS" }
    );
  }
  const searchData = await searchRes.json().catch(() => ({}));
  if (Array.isArray(searchData?.data) && searchData.data.length > 0) {
    return searchData.data[0].id;
  }

  const createRes = await fetchImpl(`${cred.baseUrl}/customers`, {
    method: "POST",
    headers: cred.headers,
    body: JSON.stringify({
      name: String(nome || "Responsável Financeiro").slice(0, 120),
      cpfCnpj: cleanDoc,
      email: email && String(email).includes("@") ? String(email).trim() : undefined,
      mobilePhone: cleanPhone.length >= 10 ? cleanPhone : undefined,
      notificationDisabled: false,
    }),
  });
  const createData = await createRes.json().catch(() => ({}));
  if (!createRes.ok || !createData?.id) {
    const desc =
      createData?.errors?.[0]?.description ||
      "Falha ao cadastrar o Responsável Financeiro no gateway Asaas BYOK da escola.";
    throw new FinanceiroRegulatorioError(desc, {
      status: 502,
      code: "BYOK_ASAAS_ERRO_CRIAR_SACADO",
    });
  }
  return createData.id;
}

export async function emitirCobrancaRegistradaAsaasByok(
  cred,
  {
    customerId,
    escolaId,
    tituloId,
    valorLiquido,
    vencimentoIso,
    descricao,
    multaPercentual,
    jurosMensalPercentual,
    fetchImpl = fetch,
  }
) {
  // Valida teto legal CDC antes de enviar fine/interest ao banco liquidante
  const encargosValidos = validarEncargosMoratoriosCdc({
    multa_percentual: multaPercentual,
    juros_mensal_percentual: jurosMensalPercentual,
  });

  const externalReference = `EDUCA_PART_ESC_${Number(escolaId)}_TIT_${Number(tituloId)}`;
  const valorNum = Number(Number(valorLiquido || 0).toFixed(2));
  if (valorNum <= 0) {
    throw new FinanceiroRegulatorioError(
      "O valor líquido do título deve ser maior que R$ 0,00 para emissão bancária.",
      { status: 422, code: "TITULO_VALOR_INVALIDO" }
    );
  }

  const bodyAsaas = {
    customer: customerId,
    billingType: "UNDEFINED", // Habilita simultaneamente Boleto Registrado FEBRABAN + PIX EMVCo
    value: valorNum,
    dueDate: String(vencimentoIso).slice(0, 10),
    description: String(descricao || `Mensalidade Escolar — Título #${tituloId}`).slice(0, 450),
    externalReference,
    fine: {
      value: encargosValidos.multa_percentual,
      type: "PERCENTAGE",
    },
    interest: {
      value: encargosValidos.juros_mensal_percentual,
    },
  };

  const payRes = await fetchImpl(`${cred.baseUrl}/payments`, {
    method: "POST",
    headers: cred.headers,
    body: JSON.stringify(bodyAsaas),
  });
  if (payRes.status === 401 || payRes.status === 403) {
    throw new FinanceiroRegulatorioError(
      "Chave Asaas BYOK da escola recusada pela API oficial do Asaas. Zero fallback aplicado.",
      { status: 502, code: "BYOK_ASAAS_CREDENCIAIS_RECUSADAS" }
    );
  }

  const payData = await payRes.json().catch(() => ({}));
  if (!payRes.ok || !payData?.id) {
    const msg =
      payData?.errors?.[0]?.description ||
      "Falha ao registrar cobrança no gateway Asaas BYOK da escola.";
    throw new FinanceiroRegulatorioError(msg, {
      status: 502,
      code: "BYOK_ASAAS_ERRO_EMISSAO",
    });
  }

  const chargeId = String(payData.id).trim();
  let pixQrCodeBase64 = null;
  let pixCopiaCola = null;
  let linhaDigitavelReal = null;

  // Obtém QR Code PIX EMVCo oficial do BACEN (jamais simulado)
  try {
    const pixRes = await fetchImpl(
      `${cred.baseUrl}/payments/${encodeURIComponent(chargeId)}/pixQrCode`,
      { headers: cred.headers }
    );
    if (pixRes.ok) {
      const pixData = await pixRes.json().catch(() => ({}));
      pixQrCodeBase64 = pixData?.encodedImage || null;
      pixCopiaCola = pixData?.payload || null;
    }
  } catch {}

  // Obtém linha digitável FEBRABAN registrada real (jamais gera 47 dígitos fictícios)
  try {
    const bolRes = await fetchImpl(
      `${cred.baseUrl}/payments/${encodeURIComponent(chargeId)}/identificationField`,
      { headers: cred.headers }
    );
    if (bolRes.ok) {
      const bolData = await bolRes.json().catch(() => ({}));
      if (bolData?.identificationField) {
        linhaDigitavelReal = String(bolData.identificationField).trim();
      }
    }
  } catch {}

  return {
    gateway_provider: "ASAAS_BYOK",
    gateway_customer_id: customerId,
    gateway_charge_id: chargeId,
    external_reference: externalReference,
    invoice_url: payData.invoiceUrl || null,
    boleto_url: payData.bankSlipUrl || payData.invoiceUrl || null,
    boleto_linha_digitavel: linhaDigitavelReal,
    pix_qrcode_base64: pixQrCodeBase64,
    pix_copia_cola: pixCopiaCola,
  };
}

export async function consultarCobrancaAsaasByok(cred, chargeId, { fetchImpl = fetch } = {}) {
  if (!cred?.apiKey || !chargeId) return null;
  const res = await fetchImpl(
    `${cred.baseUrl}/payments/${encodeURIComponent(String(chargeId).trim())}`,
    { headers: cred.headers }
  );
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

export async function cancelarCobrancaAsaasByok(cred, chargeId, { fetchImpl = fetch } = {}) {
  if (!cred?.apiKey || !chargeId) return false;
  const res = await fetchImpl(
    `${cred.baseUrl}/payments/${encodeURIComponent(String(chargeId).trim())}`,
    { method: "DELETE", headers: cred.headers }
  );
  return res.ok;
}

// ══════════════════════════════════════════════════════════════════════════════
// 5. MOTOR DE ISOLAMENTO PEDAGÓGICO × ELEGIBILIDADE DE REMATRÍCULA (LEI 9.870/99)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Avalia em memória (determinístico e testável) a elegibilidade financeira segundo a
 * Lei Federal nº 9.870/1999 (Art. 5º e Art. 6º, § 1º):
 *  - Durante o período letivo vigente (anoDestino <= anoAtualVigente e semestreDestino <= semestreAtual):
 *    JAMAIS bloqueia matrícula, remanejamento de turma, boletim, provas ou transferência!
 *  - Exclusivamente na Rematrícula para próximo período letivo (anoDestino >= anoAtualVigente + 1
 *    ou semestreDestino > semestreAtual em regime SEMESTRAL):
 *    sinaliza impedimento de renovação contratual caso existam títulos vencidos e não quitados
 *    (incluindo AGUARDANDO_CONFIRMACAO, que mantém trava até baixa bancária efetiva).
 */
export function calcularVereditoRematriculaLei9870({
  anoAtualVigente,
  anoDestino,
  regimePeriodo = "ANUAL",
  semestreAtual = 0,
  semestreDestino = 0,
  titulosAbertosAluno = [],
  dataReferenciaIso = null,
}) {
  const anoAtual = Number(anoAtualVigente || new Date().getFullYear());
  const anoAlvo = Number(anoDestino || anoAtual);
  const regime = String(regimePeriodo || "ANUAL").toUpperCase();
  const refIso = String(dataReferenciaIso || hojeIsoBrasilia()).slice(0, 10);

  const ehProximoPeriodoLetivo =
    anoAlvo > anoAtual ||
    (regime === "SEMESTRAL" &&
      anoAlvo === anoAtual &&
      Number(semestreDestino) > Number(semestreAtual) &&
      Number(semestreAtual) > 0);

  // PROTEÇÃO ABSOLUTA DO PERÍODO LETIVO VIGENTE (Art. 6º da Lei 9.870/1999)
  if (!ehProximoPeriodoLetivo) {
    return {
      escopo_avaliado: "PERIODO_LETIVO_VIGENTE",
      apto_operacao: true,
      apto_rematricula: true,
      bloqueado_inadimplencia: false,
      direitos_pedagogicos_protegidos: {
        boletim_liberado: true,
        provas_avaliacoes_liberadas: true,
        conteudos_liberados: true,
        historico_e_transferencia_liberados: true,
      },
      base_legal:
        "Lei Federal nº 9.870/1999, Art. 6º: vedada qualquer penalidade pedagógica ou retenção de documentos escolares durante o período letivo vigente.",
      qtd_titulos_vencidos: 0,
      total_principal_vencido: 0,
      total_atualizado_vencido: 0,
      titulos_impeditivos: [],
    };
  }

  // REMATRÍCULA PARA O PRÓXIMO PERÍODO LETIVO (Art. 5º c/c Art. 6º, § 1º da Lei 9.870/1999)
  const STATUS_EM_ABERTO_TRAVA = new Set([
    "PENDENTE",
    "VENCIDO",
    "AGUARDANDO_CONFIRMACAO", // Zero auto-quitação: mantém trava até liquidação confirmada
    "ESTORNADO",
  ]);

  let principalCents = 0;
  let atualizadoCents = 0;
  const impeditivos = [];

  for (const t of titulosAbertosAluno || []) {
    const st = String(t?.status || "").toUpperCase();
    const venc = String(t?.data_vencimento || "").slice(0, 10);
    if (!STATUS_EM_ABERTO_TRAVA.has(st)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(venc) || venc >= refIso) continue;
    if (Number(t?.ano_letivo || anoAtual) >= anoAlvo && !(regime === "SEMESTRAL" && anoAlvo === anoAtual)) {
      continue;
    }

    const mora = calcularEncargosMoraProRata({
      valorLiquidoBase: t.valor_liquido,
      dataVencimentoIso: venc,
      multaPercentual: t.multa_percentual,
      jurosMensalPercentual: t.juros_mensal_percentual,
      status: st,
      dataReferenciaIso: refIso,
    });

    principalCents += toCents(t.valor_liquido);
    atualizadoCents += toCents(mora.valor_atualizado);
    impeditivos.push({
      titulo_id: Number(t.id),
      competencia: t.competencia,
      descricao: t.descricao,
      data_vencimento: venc,
      status: st,
      dias_atraso: mora.dias_atraso,
      valor_principal: centsToDecimal(toCents(t.valor_liquido)),
      valor_atualizado: mora.valor_atualizado,
    });
  }

  const bloqueado = impeditivos.length > 0;
  return {
    escopo_avaliado: "REMATRICULA_PROXIMO_PERIODO_LETIVO",
    ano_atual_vigente: anoAtual,
    ano_destino: anoAlvo,
    apto_operacao: !bloqueado,
    apto_rematricula: !bloqueado,
    bloqueado_inadimplencia: bloqueado,
    // Mesmo inadimplente para o próximo ano, documentos de transferência e boletim do ano cursado seguem 100% livres!
    direitos_pedagogicos_protegidos: {
      boletim_liberado: true,
      provas_avaliacoes_liberadas: true,
      conteudos_liberados: true,
      historico_e_transferencia_liberados: true,
    },
    base_legal:
      "Lei Federal nº 9.870/1999, Art. 5º e Art. 6º, § 1º: a instituição particular pode recusar exclusivamente a renovação de matrícula (rematrícula) para o período letivo seguinte em caso de inadimplência de parcelas vencidas, permanecendo obrigatória a emissão imediata de histórico e declaração de transferência a qualquer tempo.",
    qtd_titulos_vencidos: impeditivos.length,
    total_principal_vencido: centsToDecimal(principalCents),
    total_atualizado_vencido: centsToDecimal(atualizadoCents),
    titulos_impeditivos: impeditivos,
  };
}

export async function avaliarElegibilidadeFinanceiraRematricula(
  db,
  { escolaId, alunoId, anoLetivoAtual = null, anoLetivoDestino, semestreAtual = 0, semestreDestino = 0 }
) {
  await ensureFinanceiroParticularSchema(db);
  const escId = Number(escolaId);
  const aluId = Number(alunoId);

  let anoBase = Number(anoLetivoAtual || 0);
  if (!anoBase) {
    const [[matAtiva]] = await db.query(
      `SELECT MAX(ano_letivo) AS max_ano
         FROM matriculas
        WHERE escola_id = ? AND aluno_id = ?
          AND LOWER(COALESCE(status, 'ativo')) NOT IN ('cancelado', 'cancelada', 'excluido', 'inativo')`,
      [escId, aluId]
    );
    anoBase = Number(matAtiva?.max_ano || new Date().getFullYear());
  }

  const [titulosRows] = await db.query(
    `SELECT t.id, t.ano_letivo, t.competencia, t.descricao,
            DATE_FORMAT(t.data_vencimento, '%Y-%m-%d') AS data_vencimento,
            t.valor_liquido, t.multa_percentual, t.juros_mensal_percentual, t.status,
            p.regime_periodo
       FROM financeiro_part_titulos t
       LEFT JOIN financeiro_part_contratos c ON c.id = t.contrato_id
       LEFT JOIN financeiro_part_planos p ON p.id = c.plano_id
      WHERE t.escola_id = ?
        AND t.aluno_id = ?
        AND t.status IN ('PENDENTE', 'VENCIDO', 'AGUARDANDO_CONFIRMACAO', 'ESTORNADO')
      ORDER BY t.data_vencimento ASC, t.id ASC`,
    [escId, aluId]
  );

  const regime = titulosRows?.[0]?.regime_periodo || "ANUAL";
  return calcularVereditoRematriculaLei9870({
    anoAtualVigente: anoBase,
    anoDestino: Number(anoLetivoDestino || anoBase + 1),
    regimePeriodo: regime,
    semestreAtual,
    semestreDestino,
    titulosAbertosAluno: titulosRows || [],
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// 6. VALIDAÇÃO DE CATEGORIA DE CAIXA & CONSOLIDAÇÃO DRE ESCOLAR
// ══════════════════════════════════════════════════════════════════════════════

export function resolverCategoriaCaixaDre(categoriaCodigo) {
  const cod = String(categoriaCodigo || "").toUpperCase().trim();
  const cat = CATEGORIAS_VALIDAS_MAP.get(cod);
  if (!cat) {
    throw new FinanceiroRegulatorioError(
      `Categoria contábil inválida ('${cod}'). Utilize uma categoria padronizada da DRE Escolar.`,
      { status: 422, code: "CATEGORIA_DRE_INVALIDA" }
    );
  }
  return cat;
}

export function consolidarDreCaixaParticular({
  anoLetivo,
  competenciaFiltro = null, // ex: '2026-05' ou null p/ consolidado anual
  titulosAno = [],
  lancamentosCaixaAno = [],
  dataReferenciaIso = null,
}) {
  const refIso = String(dataReferenciaIso || hojeIsoBrasilia()).slice(0, 10);
  const filtroMes = competenciaFiltro && /^\d{4}-\d{2}$/.test(competenciaFiltro)
    ? competenciaFiltro
    : null;

  let receitaBrutaMensalidadesPagasCents = 0;
  let descontosBolsasConcedidosPagosCents = 0;
  let receitaLiquidaMensalidadesPagasCents = 0;
  let encargosMoraRecebidosCents = 0;

  let carteiraPrevistaLiquidaCents = 0;
  let carteiraEmAbertoVencidaPrincipalCents = 0;
  let carteiraEmAbertoVencidaAtualizadaCents = 0;
  let qtdTitulosVencidos = 0;

  for (const t of titulosAno || []) {
    const st = String(t.status || "").toUpperCase();
    if (st === "CANCELADO" || st === "SUBSTITUIDO_ACORDO") continue;

    const compPagtoOuVenc =
      st === "PAGO" && t.data_pagamento
        ? String(t.data_pagamento).slice(0, 7)
        : String(t.competencia || String(t.data_vencimento || "").slice(0, 7));

    if (filtroMes && compPagtoOuVenc !== filtroMes) continue;

    const brutoCents = Math.max(0, toCents(t.valor_bruto));
    const descCents = Math.max(0, toCents(t.valor_desconto));
    const liqCents = Math.max(0, toCents(t.valor_liquido));
    carteiraPrevistaLiquidaCents += liqCents;

    if (st === "PAGO") {
      const pagoEfetivoCents = Math.max(liqCents, toCents(t.valor_pago || t.valor_liquido));
      receitaBrutaMensalidadesPagasCents += brutoCents;
      descontosBolsasConcedidosPagosCents += descCents;
      receitaLiquidaMensalidadesPagasCents += liqCents;
      if (pagoEfetivoCents > liqCents) {
        encargosMoraRecebidosCents += pagoEfetivoCents - liqCents;
      }
    } else {
      const venc = String(t.data_vencimento || "").slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(venc) && venc < refIso) {
        const mora = calcularEncargosMoraProRata({
          valorLiquidoBase: t.valor_liquido,
          dataVencimentoIso: venc,
          multaPercentual: t.multa_percentual,
          jurosMensalPercentual: t.juros_mensal_percentual,
          status: st,
          dataReferenciaIso: refIso,
        });
        qtdTitulosVencidos += 1;
        carteiraEmAbertoVencidaPrincipalCents += liqCents;
        carteiraEmAbertoVencidaAtualizadaCents += toCents(mora.valor_atualizado);
      }
    }
  }

  const gruposDreCents = {
    OUTRAS_RECEITAS: 0,
    CUSTOS_PEDAGOGICOS: 0,
    DESPESAS_OPERACIONAIS: 0,
    DESPESAS_ADMINISTRATIVAS: 0,
    DESPESAS_COMERCIAIS: 0,
    TRIBUTOS: 0,
    DESPESAS_FINANCEIRAS: 0,
  };
  let despesasPrevistasPendentesCents = 0;

  for (const lc of lancamentosCaixaAno || []) {
    const stLc = String(lc.status || "REALIZADO").toUpperCase();
    if (stLc === "CANCELADO") continue;
    const compLc = String(lc.competencia || String(lc.data_lancamento || "").slice(0, 7));
    if (filtroMes && compLc !== filtroMes) continue;

    const valCents = Math.max(0, toCents(lc.valor));
    if (stLc === "PREVISTO") {
      if (String(lc.tipo || "").toUpperCase() === "DESPESA") {
        despesasPrevistasPendentesCents += valCents;
      }
      continue;
    }

    const grp = String(lc.grupo_dre || "DESPESAS_ADMINISTRATIVAS").toUpperCase();
    if (String(lc.tipo || "").toUpperCase() === "RECEITA") {
      gruposDreCents.OUTRAS_RECEITAS += valCents;
    } else if (gruposDreCents[grp] !== undefined) {
      gruposDreCents[grp] += valCents;
    } else {
      gruposDreCents.DESPESAS_ADMINISTRATIVAS += valCents;
    }
  }

  const receitaOperacionalBrutaTotalCents =
    receitaBrutaMensalidadesPagasCents +
    encargosMoraRecebidosCents +
    gruposDreCents.OUTRAS_RECEITAS;

  const deducoesReceitaCents =
    descontosBolsasConcedidosPagosCents + gruposDreCents.TRIBUTOS;

  const receitaOperacionalLiquidaCents =
    receitaOperacionalBrutaTotalCents - deducoesReceitaCents;

  const margemBrutaEducacionalCents =
    receitaOperacionalLiquidaCents - gruposDreCents.CUSTOS_PEDAGOGICOS;

  const despesasOperacionaisGeraisCents =
    gruposDreCents.DESPESAS_OPERACIONAIS +
    gruposDreCents.DESPESAS_ADMINISTRATIVAS +
    gruposDreCents.DESPESAS_COMERCIAIS;

  const ebitdaEscolarCents =
    margemBrutaEducacionalCents - despesasOperacionaisGeraisCents;

  const resultadoLiquidoExercicioCents =
    ebitdaEscolarCents - gruposDreCents.DESPESAS_FINANCEIRAS;

  const totalSaidasRealizadasCents =
    gruposDreCents.CUSTOS_PEDAGOGICOS +
    despesasOperacionaisGeraisCents +
    gruposDreCents.TRIBUTOS +
    gruposDreCents.DESPESAS_FINANCEIRAS;

  const totalEntradasRealizadasCents =
    receitaLiquidaMensalidadesPagasCents +
    encargosMoraRecebidosCents +
    gruposDreCents.OUTRAS_RECEITAS;

  const indiceInadimplenciaPct =
    carteiraPrevistaLiquidaCents > 0
      ? Number(
          (
            (carteiraEmAbertoVencidaPrincipalCents / carteiraPrevistaLiquidaCents) *
            100
          ).toFixed(2)
        )
      : 0;

  return {
    ano_letivo: Number(anoLetivo),
    competencia: filtroMes || "ANUAL",
    fluxo_caixa: {
      entradas_realizadas: centsToDecimal(totalEntradasRealizadasCents),
      saidas_realizadas: centsToDecimal(totalSaidasRealizadasCents),
      saldo_caixa_periodo: centsToDecimal(
        totalEntradasRealizadasCents - totalSaidasRealizadasCents
      ),
      contas_a_pagar_previstas: centsToDecimal(despesasPrevistasPendentesCents),
      inadimplencia_principal_em_aberto: centsToDecimal(
        carteiraEmAbertoVencidaPrincipalCents
      ),
      inadimplencia_atualizada_pro_rata: centsToDecimal(
        carteiraEmAbertoVencidaAtualizadaCents
      ),
      qtd_titulos_vencidos: qtdTitulosVencidos,
      indice_inadimplencia_percentual: indiceInadimplenciaPct,
    },
    dre: {
      receita_bruta_mensalidades: centsToDecimal(receitaBrutaMensalidadesPagasCents),
      encargos_mora_recebidos: centsToDecimal(encargosMoraRecebidosCents),
      outras_receitas_operacionais: centsToDecimal(gruposDreCents.OUTRAS_RECEITAS),
      receita_operacional_bruta_total: centsToDecimal(
        receitaOperacionalBrutaTotalCents
      ),
      bolsas_e_descontos_concedidos: centsToDecimal(
        descontosBolsasConcedidosPagosCents
      ),
      tributos_sobre_receita: centsToDecimal(gruposDreCents.TRIBUTOS),
      receita_operacional_liquida: centsToDecimal(receitaOperacionalLiquidaCents),
      custos_pedagogicos_e_docentes: centsToDecimal(
        gruposDreCents.CUSTOS_PEDAGOGICOS
      ),
      margem_bruta_educacional: centsToDecimal(margemBrutaEducacionalCents),
      despesas_infraestrutura_operacionais: centsToDecimal(
        gruposDreCents.DESPESAS_OPERACIONAIS
      ),
      despesas_administrativas_e_ti: centsToDecimal(
        gruposDreCents.DESPESAS_ADMINISTRATIVAS
      ),
      despesas_comerciais_captacao: centsToDecimal(
        gruposDreCents.DESPESAS_COMERCIAIS
      ),
      ebitda_escolar: centsToDecimal(ebitdaEscolarCents),
      despesas_financeiras_bancarias: centsToDecimal(
        gruposDreCents.DESPESAS_FINANCEIRAS
      ),
      resultado_liquido_periodo: centsToDecimal(resultadoLiquidoExercicioCents),
      margem_liquida_percentual:
        receitaOperacionalLiquidaCents > 0
          ? Number(
              (
                (resultadoLiquidoExercicioCents / receitaOperacionalLiquidaCents) *
                100
              ).toFixed(2)
            )
          : 0,
    },
  };
}
