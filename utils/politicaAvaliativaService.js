// utils/politicaAvaliativaService.js
// ============================================================================
// Motor Multi-Rede de Política Avaliativa, Temporal e de Progressão (CEDF/LDB)
// ----------------------------------------------------------------------------
// Base Legal & Arquitetural:
//   • Resolução nº 2/2023–CEDF (c/c Res. nº 1/2025 e Res. nº 4/2025–CEDF —
//     prazo legal de adequação até 30/12/2026): avaliação, recuperação contínua,
//     progressão parcial (dependência), classificação/reclassificação e ata
//     soberana do Conselho de Classe para redes pública e particular do DF.
//   • Portaria SEEDF nº 180/2019 (Regimento Escolar SEEDF) + Portaria SEEDF
//     nº 38/2020 (Diretrizes de Avaliação): Ciclos para as Aprendizagens no EF
//     da rede PUBLICA_SEEDF (1º Ciclo/BIA: 1º–3º; 2º Ciclo: 4º–5º; 3º Ciclo:
//     blocos 6º/7º e 8º/9º — vedada retenção por rendimento nos anos
//     intermediários do bloco, admitida apenas por infrequência > 25% ou ao
//     final do bloco/ciclo).
//   • Art. 31, I e IV da LDB (Lei nº 9.394/1996): Educação Infantil avaliada
//     exclusivamente mediante acompanhamento e Relatórios Descritivos, sem
//     objetivo de promoção ou retenção, mesmo para acesso ao Ensino Fundamental.
//   • AGENTS.md §4.1 e §4.2: Core orientado a políticas por (escola_id,
//     ano_letivo, etapa_id) — 100% white-label para escolas particulares
//     (BIMESTRAL/TRIMESTRAL/SEMESTRAL/ANUAL, média 6,0/7,0, zero jargão SEEDF).
// ============================================================================

import pool from "../db.js";
import { inferirSerieOrdem } from "../services/onda1Fundacao2027Service.js";
import { inferirPerfilInstitucionalEscola } from "../services/politicaSecretariaService.js";

export const ETAPAS_POLITICA_CANONICAS = Object.freeze([
  {
    chave: "EDUCACAO_INFANTIL",
    ordem: 1,
    rotulo: "Educação Infantil (Creche e Pré-Escola)",
  },
  {
    chave: "EF_ANOS_INICIAIS",
    ordem: 2,
    rotulo: "Ensino Fundamental — Anos Iniciais (1º ao 5º Ano)",
  },
  {
    chave: "EF_ANOS_FINAIS",
    ordem: 3,
    rotulo: "Ensino Fundamental — Anos Finais (6º ao 9º Ano)",
  },
  {
    chave: "ENSINO_MEDIO",
    ordem: 4,
    rotulo: "Ensino Médio (1ª à 3ª Série)",
  },
  {
    chave: "EJA",
    ordem: 5,
    rotulo: "Educação de Jovens e Adultos (EJA)",
  },
]);

export const REGIMES_TEMPORAIS_VALIDOS = new Set([
  "BIMESTRAL",
  "TRIMESTRAL",
  "SEMESTRAL",
  "ANUAL",
  "ETAPAS_CUSTOMIZADAS",
]);

export const FORMULAS_CALCULO_VALIDAS = new Set([
  "MEDIA_ARITMETICA",
  "MEDIA_PONDERADA",
  "SOMA",
  "DESCRITIVA",
]);

export const REGIMES_PROGRESSAO_VALIDOS = new Set([
  "SERIADO",
  "CICLOS",
  "RELATORIO_DESCRITIVO",
]);

export const DELIBERACOES_CONSELHO_VALIDAS = new Set([
  "APROVADO",
  "APROVADO_CONSELHO",
  "PROGRESSAO_CONTINUADA_CICLO",
  "APROVADO_COM_DEPENDENCIA",
  "RETIDO_RENDIMENTO",
  "RETIDO_INFREQUENCIA",
  "PROMOVIDO_RELATORIO_DESCRITIVO",
  "RECLASSIFICADO",
]);

export function anoLetivoPadrao() {
  const hoje = new Date();
  const mes = hoje.getMonth() + 1;
  return mes <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
}

function normAscii(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[º°ª]/g, " ")
    .replace(/[^A-Z0-9\s_-]/gi, " ")
    .replace(/\s+/g, " ")
    .toUpperCase()
    .trim();
}

function round2(v) {
  return Math.round((Number(v) + Number.EPSILON) * 100) / 100;
}

let _politicaSchemaReady = false;

/**
 * Garante de forma idempotente:
 *  1) Tabela `governanca_politicas_avaliativas` por (escola_id, ano_letivo, etapa_chave/etapa_id);
 *  2) Expansão dos ENUMs `tipo` em `governanca_ano_letivo_periodos` e
 *     `governanca_ano_letivo_excecoes` para suportar `'trimestre'`, `'anual'` e
 *     `'etapa_customizada'`, além de `rotulo` e `peso` nos períodos.
 */
export async function ensurePoliticaAvaliativaSchema(dbConn = pool) {
  if (_politicaSchemaReady) return;
  const db = dbConn || pool;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS governanca_politicas_avaliativas (
        id INT AUTO_INCREMENT PRIMARY KEY,
        escola_id INT NOT NULL,
        ano_letivo INT NOT NULL,
        etapa_id INT DEFAULT NULL,
        etapa_chave VARCHAR(40) NOT NULL DEFAULT 'GERAL',
        regime_temporal ENUM('BIMESTRAL','TRIMESTRAL','SEMESTRAL','ANUAL','ETAPAS_CUSTOMIZADAS') NOT NULL DEFAULT 'BIMESTRAL',
        quantidade_periodos TINYINT UNSIGNED NOT NULL DEFAULT 4,
        escala_maxima DECIMAL(5,2) NOT NULL DEFAULT 10.00,
        media_aprovacao DECIMAL(5,2) NOT NULL DEFAULT 5.00,
        media_destaque DECIMAL(5,2) NOT NULL DEFAULT 7.00,
        formula_calculo ENUM('MEDIA_ARITMETICA','MEDIA_PONDERADA','SOMA','DESCRITIVA') NOT NULL DEFAULT 'MEDIA_ARITMETICA',
        pesos_periodos_json JSON DEFAULT NULL,
        arredondamento_casas TINYINT UNSIGNED NOT NULL DEFAULT 2,
        regime_progressao ENUM('SERIADO','CICLOS','RELATORIO_DESCRITIVO') NOT NULL DEFAULT 'SERIADO',
        regras_ciclos_json JSON DEFAULT NULL,
        permite_progressao_parcial TINYINT(1) NOT NULL DEFAULT 0,
        max_dependencias TINYINT UNSIGNED NOT NULL DEFAULT 0,
        limite_infrequencia_pct DECIMAL(5,2) NOT NULL DEFAULT 25.00,
        recuperacao_final_ativa TINYINT(1) NOT NULL DEFAULT 0,
        atualizado_por_id INT DEFAULT NULL,
        atualizado_por_nome VARCHAR(200) DEFAULT NULL,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_pol_aval_escola_ano_etapa (escola_id, ano_letivo, etapa_chave),
        KEY idx_pol_aval_etapa_id (escola_id, ano_letivo, etapa_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // Evolui idempotentemente governanca_ano_letivo_periodos e governanca_ano_letivo_excecoes
    const [colsPeriodos] = await db.query(
      `SELECT COLUMN_NAME, COLUMN_TYPE
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'governanca_ano_letivo_periodos'`
    );
    if (Array.isArray(colsPeriodos) && colsPeriodos.length > 0) {
      const colMap = new Map(
        colsPeriodos.map((c) => [String(c.COLUMN_NAME).toLowerCase(), String(c.COLUMN_TYPE || "").toLowerCase()])
      );
      const tipoDef = colMap.get("tipo") || "";
      if (tipoDef && (!tipoDef.includes("trimestre") || !tipoDef.includes("etapa_customizada"))) {
        await db.query(`
          ALTER TABLE governanca_ano_letivo_periodos
          MODIFY COLUMN tipo ENUM('bimestre', 'trimestre', 'semestre', 'anual', 'etapa_customizada') NOT NULL
        `);
      }
      if (!colMap.has("rotulo")) {
        await db.query(`
          ALTER TABLE governanca_ano_letivo_periodos
          ADD COLUMN rotulo VARCHAR(80) DEFAULT NULL AFTER numero
        `);
      }
      if (!colMap.has("peso")) {
        await db.query(`
          ALTER TABLE governanca_ano_letivo_periodos
          ADD COLUMN peso DECIMAL(5,2) NOT NULL DEFAULT 1.00 AFTER rotulo
        `);
      }
    }

    const [colsExcecoes] = await db.query(
      `SELECT COLUMN_NAME, COLUMN_TYPE
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'governanca_ano_letivo_excecoes'
          AND COLUMN_NAME = 'tipo'`
    );
    if (Array.isArray(colsExcecoes) && colsExcecoes.length > 0) {
      const tipoExcDef = String(colsExcecoes[0]?.COLUMN_TYPE || "").toLowerCase();
      if (tipoExcDef && (!tipoExcDef.includes("trimestre") || !tipoExcDef.includes("etapa_customizada"))) {
        await db.query(`
          ALTER TABLE governanca_ano_letivo_excecoes
          MODIFY COLUMN tipo ENUM('bimestre', 'trimestre', 'semestre', 'anual', 'etapa_customizada') NOT NULL
        `);
      }
    }

    _politicaSchemaReady = true;
  } catch (err) {
    console.warn("[POLITICA_AVALIATIVA][SCHEMA] Aviso na migração idempotente:", err?.message);
  }
}

/**
 * Resolve o perfil institucional da escola (`PUBLICA_SEEDF`, `PRIVADA`, `PUBLICA_ESTADUAL`, `PUBLICA_MUNICIPAL`)
 * sem acoplamento estático.
 */
export async function obterPerfilRedeEscola(dbConn, escolaId) {
  const db = dbConn || pool;
  const escId = Number(escolaId) || 0;
  let escolaRow = { id: escId };
  const configsMap = new Map();

  if (escId > 0) {
    try {
      const [[rowJoin]] = await db.query(
        `SELECT e.*,
                emc.modo_contratacao AS emc_modo_contratacao,
                emc.tipo_rede AS emc_tipo_rede
           FROM escolas e
           LEFT JOIN escolas_modo_contratacao emc ON emc.escola_id = e.id
          WHERE e.id = ?
          LIMIT 1`,
        [escId]
      );
      if (rowJoin) escolaRow = rowJoin;
    } catch {
      try {
        const [[rowSimple]] = await db.query("SELECT * FROM escolas WHERE id = ? LIMIT 1", [escId]);
        if (rowSimple) escolaRow = rowSimple;
      } catch {}
    }

    try {
      const [cfgRows] = await db.query(
        `SELECT chave, valor
           FROM configuracoes_escola
          WHERE escola_id = ?
            AND (chave LIKE 'institucional.%' OR chave LIKE 'avaliacao.%' OR chave LIKE 'ano_letivo.%')`,
        [escId]
      );
      for (const r of cfgRows || []) {
        if (r?.chave) configsMap.set(String(r.chave), String(r.valor ?? ""));
      }
    } catch {}
  }

  const perfil = inferirPerfilInstitucionalEscola(escolaRow, configsMap);
  return {
    ...perfil,
    nome: escolaRow?.nome || "",
    apelido: escolaRow?.apelido || "",
    cidade: escolaRow?.cidade || "",
    endereco: escolaRow?.endereco || "",
    inep: escolaRow?.inep || escolaRow?.codigo_inep || null,
    configsMap,
  };
}

/**
 * Classifica uma turma em uma das 5 etapas canônicas de política avaliativa
 * e identifica a posição no bloco/ciclo quando aplicável.
 */
export function classificarEtapaPoliticaTurma(turma = {}) {
  const etapaStr = String(turma?.etapa || "");
  const serieStr = String(turma?.serie || "");
  const nomeStr = String(turma?.nome || turma?.turma || "");
  const oficialStr = String(turma?.nome_oficial || "");
  const comb = normAscii(`${etapaStr} | ${serieStr} | ${nomeStr} | ${oficialStr}`);

  const serieOrdem =
    turma?.serie_ordem !== null && turma?.serie_ordem !== undefined && Number(turma.serie_ordem) > 0
      ? Number(turma.serie_ordem)
      : inferirSerieOrdem({ etapa: etapaStr, serie: serieStr, nome: nomeStr });

  const isEja =
    /\bEJA\b/.test(comb) ||
    /\bJOVENS\s+E\s+ADULTOS\b/.test(comb) ||
    /\bSEGMENTO\b/.test(comb) ||
    (serieOrdem >= 31 && serieOrdem <= 39);

  const isInfantil =
    !isEja &&
    (serieOrdem === 1 ||
      serieOrdem === 2 ||
      /\b(?:INFANTIL|CRECHE|BERCARIO|MATERNAL|PRE\s*ESCOLA|JARDIM)\b/.test(comb) ||
      /\b[12]\s*PERIODO\b/.test(comb));

  const isEnsinoMedio =
    !isEja &&
    !isInfantil &&
    ((serieOrdem >= 21 && serieOrdem <= 29) ||
      /\bMEDIO\b/.test(comb) ||
      /\b[123]\s*SERIE\b/.test(comb) ||
      /\bEMI?_[123]\b/.test(comb) ||
      /^EMI?\s+[123]\b/.test(normAscii(nomeStr)));

  const isEfIniciais =
    !isEja &&
    !isInfantil &&
    !isEnsinoMedio &&
    ((serieOrdem >= 11 && serieOrdem <= 15) ||
      /\bINICIAIS\b/.test(comb) ||
      /\b[1-5]\s*ANO\b/.test(comb));

  let etapa_chave = "EF_ANOS_FINAIS";
  if (isInfantil) etapa_chave = "EDUCACAO_INFANTIL";
  else if (isEja) etapa_chave = "EJA";
  else if (isEnsinoMedio) etapa_chave = "ENSINO_MEDIO";
  else if (isEfIniciais) etapa_chave = "EF_ANOS_INICIAIS";

  const isSemestralTurma =
    String(turma?.regime || "").toLowerCase().trim() === "semestral" || isEja;

  return {
    etapa_chave,
    serie_ordem: serieOrdem,
    isInfantil,
    isEfIniciais,
    isEfFinais: etapa_chave === "EF_ANOS_FINAIS",
    isEnsinoMedio,
    isEja,
    isSemestralTurma,
  };
}

export function obterQuantidadePeriodosPadrao(regimeTemporal, fallback = 4) {
  const reg = String(regimeTemporal || "BIMESTRAL").toUpperCase().trim();
  if (reg === "TRIMESTRAL") return 3;
  if (reg === "SEMESTRAL") return 2;
  if (reg === "ANUAL") return 1;
  if (reg === "BIMESTRAL") return 4;
  return Math.max(1, Math.min(12, Number(fallback) || 4));
}

export function obterRotulosPeriodo(regimeTemporal) {
  const reg = String(regimeTemporal || "BIMESTRAL").toUpperCase().trim();
  if (reg === "TRIMESTRAL") {
    return { tipo_calendario: "trimestre", singular: "Trimestre", plural: "Trimestres", abrev: "Trim" };
  }
  if (reg === "SEMESTRAL") {
    return { tipo_calendario: "semestre", singular: "Semestre", plural: "Semestres", abrev: "Sem" };
  }
  if (reg === "ANUAL") {
    return { tipo_calendario: "anual", singular: "Período Anual", plural: "Períodos Anuais", abrev: "Ano" };
  }
  if (reg === "ETAPAS_CUSTOMIZADAS") {
    return { tipo_calendario: "etapa_customizada", singular: "Etapa", plural: "Etapas", abrev: "Etapa" };
  }
  return { tipo_calendario: "bimestre", singular: "Bimestre", plural: "Bimestres", abrev: "Bim" };
}

/**
 * Gera os defaults legais e pedagógicos por `tipo_rede` e `etapa_chave`:
 *   • PUBLICA_SEEDF: BIMESTRAL (EJA: SEMESTRAL), média 5.0, Ciclos no EF
 *     (1º–3º, 4º–5º, 6º–7º, 8º–9º) e Seriado com até 2 dependências no EM.
 *   • PRIVADA (e demais redes): 100% white-label (zero vocabulário BIA/SEEDF),
 *     configurável BIMESTRAL/TRIMESTRAL, média 6.0 default (editável p/ 7.0 etc.),
 *     Seriado com até 2 dependências a partir dos Anos Finais/EM.
 *   • EDUCACAO_INFANTIL (todas as redes): Relatório Descritivo sem nota reprovativa
 *     (Art. 31, I da LDB + Res. nº 2/2023–CEDF).
 */
export function construirDefaultPoliticaEtapa({
  tipoRede = "PUBLICA_SEEDF",
  etapaChave = "EF_ANOS_FINAIS",
  anoLetivo = anoLetivoPadrao(),
  organizacaoTrimestralAtiva = false,
} = {}) {
  const rede = String(tipoRede || "PUBLICA_SEEDF").toUpperCase().trim();
  const ehSeedf = rede === "PUBLICA_SEEDF";
  const ehPrivada = rede === "PRIVADA";

  if (etapaChave === "EDUCACAO_INFANTIL") {
    const regTempInf = !ehSeedf && organizacaoTrimestralAtiva ? "TRIMESTRAL" : "BIMESTRAL";
    return {
      etapa_chave: "EDUCACAO_INFANTIL",
      ano_letivo: Number(anoLetivo) || anoLetivoPadrao(),
      regime_temporal: regTempInf,
      quantidade_periodos: obterQuantidadePeriodosPadrao(regTempInf),
      escala_maxima: 10.0,
      media_aprovacao: 0.0,
      media_destaque: 0.0,
      formula_calculo: "DESCRITIVA",
      pesos_periodos: null,
      arredondamento_casas: 2,
      regime_progressao: "RELATORIO_DESCRITIVO",
      regras_ciclos: null,
      permite_progressao_parcial: false,
      max_dependencias: 0,
      limite_infrequencia_pct: 40.0, // Art. 31, IV LDB (60% freq. mínima, sem retenção)
      recuperacao_final_ativa: false,
      origem_politica: "DEFAULT_REDE",
    };
  }

  if (ehSeedf) {
    if (etapaChave === "EF_ANOS_INICIAIS") {
      return {
        etapa_chave: etapaChave,
        ano_letivo: Number(anoLetivo) || anoLetivoPadrao(),
        regime_temporal: "BIMESTRAL",
        quantidade_periodos: 4,
        escala_maxima: 10.0,
        media_aprovacao: 5.0,
        media_destaque: 7.0,
        formula_calculo: "MEDIA_ARITMETICA",
        pesos_periodos: [1, 1, 1, 1],
        arredondamento_casas: 2,
        regime_progressao: "CICLOS",
        regras_ciclos: {
          anos_terminais_serie_ordem: [13, 15], // 3º Ano (fim 1º Ciclo/BIA) e 5º Ano (fim 2º Ciclo)
          blocos: [
            { codigo: "CICLO_1_BIA", rotulo: "1º Ciclo — BIA (1º ao 3º Ano)", series_ordem: [11, 12, 13], terminal: 13 },
            { codigo: "CICLO_2", rotulo: "2º Ciclo (4º e 5º Anos)", series_ordem: [14, 15], terminal: 15 },
          ],
          retencao_intermediaria_rendimento: false,
        },
        permite_progressao_parcial: false,
        max_dependencias: 0,
        limite_infrequencia_pct: 25.0,
        recuperacao_final_ativa: false,
        origem_politica: "DEFAULT_REDE",
      };
    }

    if (etapaChave === "EF_ANOS_FINAIS") {
      return {
        etapa_chave: etapaChave,
        ano_letivo: Number(anoLetivo) || anoLetivoPadrao(),
        regime_temporal: "BIMESTRAL",
        quantidade_periodos: 4,
        escala_maxima: 10.0,
        media_aprovacao: 5.0,
        media_destaque: 7.0,
        formula_calculo: "MEDIA_ARITMETICA",
        pesos_periodos: [1, 1, 1, 1],
        arredondamento_casas: 2,
        regime_progressao: "CICLOS",
        regras_ciclos: {
          anos_terminais_serie_ordem: [17, 19], // 7º Ano (fim Bloco I) e 9º Ano (fim Bloco II)
          blocos: [
            { codigo: "CICLO_3_BLOCO_1", rotulo: "3º Ciclo — 1º Bloco (6º e 7º Anos)", series_ordem: [16, 17], terminal: 17 },
            { codigo: "CICLO_3_BLOCO_2", rotulo: "3º Ciclo — 2º Bloco (8º e 9º Anos)", series_ordem: [18, 19], terminal: 19 },
          ],
          retencao_intermediaria_rendimento: false,
        },
        permite_progressao_parcial: false,
        max_dependencias: 0,
        limite_infrequencia_pct: 25.0,
        recuperacao_final_ativa: false,
        origem_politica: "DEFAULT_REDE",
      };
    }

    if (etapaChave === "EJA") {
      return {
        etapa_chave: etapaChave,
        ano_letivo: Number(anoLetivo) || anoLetivoPadrao(),
        regime_temporal: "SEMESTRAL",
        quantidade_periodos: 2,
        escala_maxima: 10.0,
        media_aprovacao: 5.0,
        media_destaque: 7.0,
        formula_calculo: "MEDIA_ARITMETICA",
        pesos_periodos: [1, 1],
        arredondamento_casas: 2,
        regime_progressao: "SERIADO",
        regras_ciclos: null,
        permite_progressao_parcial: true,
        max_dependencias: 2,
        limite_infrequencia_pct: 25.0,
        recuperacao_final_ativa: false,
        origem_politica: "DEFAULT_REDE",
      };
    }

    // ENSINO_MEDIO (PUBLICA_SEEDF): Seriado Anual (>=2027) / Bimestral, média 5.0, até 2 dependências
    return {
      etapa_chave: "ENSINO_MEDIO",
      ano_letivo: Number(anoLetivo) || anoLetivoPadrao(),
      regime_temporal: "BIMESTRAL",
      quantidade_periodos: 4,
      escala_maxima: 10.0,
      media_aprovacao: 5.0,
      media_destaque: 7.0,
      formula_calculo: "MEDIA_ARITMETICA",
      pesos_periodos: [1, 1, 1, 1],
      arredondamento_casas: 2,
      regime_progressao: "SERIADO",
      regras_ciclos: null,
      permite_progressao_parcial: true,
      max_dependencias: 2,
      limite_infrequencia_pct: 25.0,
      recuperacao_final_ativa: false,
      origem_politica: "DEFAULT_REDE",
    };
  }

  // ── PRIVADA / PUBLICA_ESTADUAL / PUBLICA_MUNICIPAL (100% White-Label) ─────
  const regPadrao =
    etapaChave === "EJA"
      ? "SEMESTRAL"
      : organizacaoTrimestralAtiva
      ? "TRIMESTRAL"
      : "BIMESTRAL";
  const qtdPadrao = obterQuantidadePeriodosPadrao(regPadrao);
  const mediaPadrao = ehPrivada ? 6.0 : 5.0;
  const destaquePadrao = ehPrivada ? 8.0 : 7.0;
  const permiteDep = etapaChave === "EF_ANOS_FINAIS" || etapaChave === "ENSINO_MEDIO";

  return {
    etapa_chave: etapaChave,
    ano_letivo: Number(anoLetivo) || anoLetivoPadrao(),
    regime_temporal: regPadrao,
    quantidade_periodos: qtdPadrao,
    escala_maxima: 10.0,
    media_aprovacao: mediaPadrao,
    media_destaque: destaquePadrao,
    formula_calculo: "MEDIA_ARITMETICA",
    pesos_periodos: Array(qtdPadrao).fill(1),
    arredondamento_casas: 2,
    regime_progressao: "SERIADO",
    regras_ciclos: null,
    permite_progressao_parcial: permiteDep,
    max_dependencias: permiteDep ? 2 : 0,
    limite_infrequencia_pct: 25.0,
    recuperacao_final_ativa: ehPrivada,
    origem_politica: "DEFAULT_REDE",
  };
}

function parseJsonSafe(val, fallback = null) {
  if (!val) return fallback;
  if (typeof val === "object") return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function hidratarLinhaPoliticaBanco(row, defaultBase) {
  if (!row) return defaultBase;
  const regimeTemporal = REGIMES_TEMPORAIS_VALIDOS.has(String(row.regime_temporal || "").toUpperCase())
    ? String(row.regime_temporal).toUpperCase()
    : defaultBase.regime_temporal;
  const qtdPeriodos = Math.max(
    1,
    Math.min(12, Number(row.quantidade_periodos) || obterQuantidadePeriodosPadrao(regimeTemporal))
  );
  const formulaCalculo =
    defaultBase.etapa_chave === "EDUCACAO_INFANTIL"
      ? "DESCRITIVA"
      : FORMULAS_CALCULO_VALIDAS.has(String(row.formula_calculo || "").toUpperCase())
      ? String(row.formula_calculo).toUpperCase()
      : defaultBase.formula_calculo;
  const regimeProgressao =
    defaultBase.etapa_chave === "EDUCACAO_INFANTIL"
      ? "RELATORIO_DESCRITIVO"
      : REGIMES_PROGRESSAO_VALIDOS.has(String(row.regime_progressao || "").toUpperCase())
      ? String(row.regime_progressao).toUpperCase()
      : defaultBase.regime_progressao;

  return {
    id: Number(row.id) || null,
    etapa_id: row.etapa_id ? Number(row.etapa_id) : null,
    etapa_chave: String(row.etapa_chave || defaultBase.etapa_chave),
    ano_letivo: Number(row.ano_letivo) || defaultBase.ano_letivo,
    regime_temporal: regimeTemporal,
    quantidade_periodos: qtdPeriodos,
    escala_maxima: Number(row.escala_maxima) > 0 ? Number(row.escala_maxima) : defaultBase.escala_maxima,
    media_aprovacao:
      regimeProgressao === "RELATORIO_DESCRITIVO"
        ? 0.0
        : row.media_aprovacao !== null && row.media_aprovacao !== undefined
        ? Number(row.media_aprovacao)
        : defaultBase.media_aprovacao,
    media_destaque:
      regimeProgressao === "RELATORIO_DESCRITIVO"
        ? 0.0
        : row.media_destaque !== null && row.media_destaque !== undefined
        ? Number(row.media_destaque)
        : defaultBase.media_destaque,
    formula_calculo: formulaCalculo,
    pesos_periodos: parseJsonSafe(row.pesos_periodos_json, defaultBase.pesos_periodos),
    arredondamento_casas:
      row.arredondamento_casas !== null && row.arredondamento_casas !== undefined
        ? Math.max(0, Math.min(2, Number(row.arredondamento_casas)))
        : defaultBase.arredondamento_casas,
    regime_progressao: regimeProgressao,
    regras_ciclos: parseJsonSafe(row.regras_ciclos_json, defaultBase.regras_ciclos),
    permite_progressao_parcial:
      regimeProgressao === "RELATORIO_DESCRITIVO" ? false : Boolean(Number(row.permite_progressao_parcial)),
    max_dependencias:
      regimeProgressao === "RELATORIO_DESCRITIVO" || !Number(row.permite_progressao_parcial)
        ? 0
        : Math.max(0, Math.min(10, Number(row.max_dependencias) || 0)),
    limite_infrequencia_pct:
      defaultBase.etapa_chave === "EDUCACAO_INFANTIL"
        ? 40.0
        : Number(row.limite_infrequencia_pct) > 0
        ? Number(row.limite_infrequencia_pct)
        : 25.0,
    recuperacao_final_ativa: Boolean(Number(row.recuperacao_final_ativa)),
    atualizado_por_nome: row.atualizado_por_nome || null,
    atualizado_em: row.atualizado_em || null,
    origem_politica: "CUSTOM_ESCOLA",
  };
}

/**
 * Lista as políticas avaliativas das 5 etapas canônicas para `(escolaId, anoLetivo)`
 * mesclando eventuais sobrescritas gravadas pelo Diretor em `governanca_politicas_avaliativas`.
 */
export async function listarPoliticasAvaliativasEscola(
  dbConn,
  escolaId,
  anoLetivo = anoLetivoPadrao()
) {
  const db = dbConn || pool;
  await ensurePoliticaAvaliativaSchema(db);
  const escId = Number(escolaId) || 0;
  const anoNum = Number(anoLetivo) || anoLetivoPadrao();

  const perfilRede = await obterPerfilRedeEscola(db, escId);
  const orgTrimestralAtiva =
    String(perfilRede.configsMap?.get("ano_letivo.organizacao_trimestral") || "0") === "1";

  let rowsBanco = [];
  let etapasCadastro = [];
  if (escId > 0) {
    try {
      const [rPol] = await db.query(
        `SELECT *
           FROM governanca_politicas_avaliativas
          WHERE escola_id = ? AND ano_letivo = ?`,
        [escId, anoNum]
      );
      rowsBanco = rPol || [];
    } catch {}

    try {
      const [rEtapas] = await db.query(
        `SELECT id, nome, sigla, ordem
           FROM etapas
          WHERE escola_id = ? AND (ativa = 1 OR ativa IS NULL)
          ORDER BY ordem ASC, id ASC`,
        [escId]
      );
      etapasCadastro = rEtapas || [];
    } catch {}
  }

  const porChaveMap = new Map();
  const porEtapaIdMap = new Map();
  for (const r of rowsBanco) {
    if (r.etapa_chave) porChaveMap.set(String(r.etapa_chave).toUpperCase(), r);
    if (r.etapa_id) porEtapaIdMap.set(Number(r.etapa_id), r);
  }

  const rowGeral = porChaveMap.get("GERAL") || null;

  const politicas_por_etapa = {};
  for (const et of ETAPAS_POLITICA_CANONICAS) {
    const def = construirDefaultPoliticaEtapa({
      tipoRede: perfilRede.tipo_rede,
      etapaChave: et.chave,
      anoLetivo: anoNum,
      organizacaoTrimestralAtiva: orgTrimestralAtiva,
    });
    const rowEspecifica = porChaveMap.get(et.chave) || (et.chave !== "EDUCACAO_INFANTIL" ? rowGeral : null);
    const pol = hidratarLinhaPoliticaBanco(rowEspecifica, def);
    const rotulosPeriodo = obterRotulosPeriodo(pol.regime_temporal);
    const metaPontos =
      pol.formula_calculo === "SOMA"
        ? round2(pol.media_aprovacao)
        : pol.formula_calculo === "DESCRITIVA"
        ? 0
        : round2(pol.media_aprovacao * pol.quantidade_periodos);

    politicas_por_etapa[et.chave] = {
      ...pol,
      rotulo_etapa: et.rotulo,
      rotulos_periodo: rotulosPeriodo,
      meta_pontos_anual: metaPontos,
    };
  }

  return {
    escola_id: escId,
    ano_letivo: anoNum,
    tipo_rede: perfilRede.tipo_rede,
    eh_publica_seedf: perfilRede.eh_publica_seedf,
    eh_privada: perfilRede.eh_privada,
    escola: {
      id: escId,
      nome: perfilRede.nome,
      apelido: perfilRede.apelido,
      cidade: perfilRede.cidade,
      endereco: perfilRede.endereco,
      inep: perfilRede.inep,
      tipo_rede: perfilRede.tipo_rede,
    },
    etapas_cadastro: etapasCadastro,
    politicas_por_etapa,
    porEtapaIdMap,
  };
}

/**
 * Monta as opções de deliberação final do Conselho de Classe permitidas para a turma,
 * com rótulos 100% white-label para `PRIVADA` e aderentes à Res. nº 2/2023–CEDF +
 * Portarias SEEDF nº 180/2019 e 38/2020 para `PUBLICA_SEEDF`.
 */
export function construirOpcoesDeliberacaoTurma({
  politicaEtapa,
  classifTurma,
  ehPublicaSeedf = false,
}) {
  const serieOrdem = Number(classifTurma?.serie_ordem || 99);
  const regimeProg = politicaEtapa.regime_progressao;

  // 1) Educação Infantil (Art. 31, I da LDB — vedada retenção)
  if (regimeProg === "RELATORIO_DESCRITIVO" || classifTurma?.isInfantil) {
    return {
      ano_intermediario_ciclo: false,
      bloco_ciclo_rotulo: null,
      permite_retencao_rendimento: false,
      permite_retencao_infrequencia: false,
      opcoes: [
        {
          codigo: "PROMOVIDO_RELATORIO_DESCRITIVO",
          rotulo: "Promovido — Avaliação por Relatório Descritivo (Art. 31, I LDB)",
          cor: "green",
          exige_fundamentacao: false,
        },
        {
          codigo: "RECLASSIFICADO",
          rotulo: "Reclassificado (Res. nº 2/2023–CEDF)",
          cor: "blue",
          exige_fundamentacao: true,
        },
      ],
    };
  }

  // 2) Regime de Ciclos (EF PUBLICA_SEEDF ou escola que adotar Ciclos)
  let anoIntermediarioCiclo = false;
  let blocoCicloRotulo = null;

  if (regimeProg === "CICLOS") {
    const padraoTerminais = [13, 15, 17, 19]; // 3º, 5º, 7º e 9º anos
    const terminais = Array.isArray(politicaEtapa.regras_ciclos?.anos_terminais_serie_ordem)
      ? politicaEtapa.regras_ciclos.anos_terminais_serie_ordem.map(Number)
      : padraoTerminais;

    if (serieOrdem >= 11 && serieOrdem <= 19) {
      anoIntermediarioCiclo = !terminais.includes(serieOrdem);
    }

    if (ehPublicaSeedf) {
      if (serieOrdem >= 11 && serieOrdem <= 13) {
        blocoCicloRotulo = `1º Ciclo (BIA — 1º ao 3º Ano) · ${anoIntermediarioCiclo ? "Ano Intermediário (sem retenção por rendimento)" : "Final do 1º Ciclo"}`;
      } else if (serieOrdem >= 14 && serieOrdem <= 15) {
        blocoCicloRotulo = `2º Ciclo (4º e 5º Anos) · ${anoIntermediarioCiclo ? "Ano Intermediário (sem retenção por rendimento)" : "Final do 2º Ciclo"}`;
      } else if (serieOrdem >= 16 && serieOrdem <= 17) {
        blocoCicloRotulo = `3º Ciclo — 1º Bloco (6º e 7º Anos) · ${anoIntermediarioCiclo ? "Ano Intermediário (sem retenção por rendimento)" : "Final do Bloco"}`;
      } else if (serieOrdem >= 18 && serieOrdem <= 19) {
        blocoCicloRotulo = `3º Ciclo — 2º Bloco (8º e 9º Anos) · ${anoIntermediarioCiclo ? "Ano Intermediário (sem retenção por rendimento)" : "Final do Ciclo"}`;
      }
    } else {
      blocoCicloRotulo = anoIntermediarioCiclo
        ? "Regime de Ciclos — Etapa Intermediária (Progressão Continuada)"
        : "Regime de Ciclos — Etapa Terminal do Ciclo";
    }
  }

  const permiteRetencaoRendimento = !(regimeProg === "CICLOS" && anoIntermediarioCiclo);

  const opcoes = [
    {
      codigo: "APROVADO",
      rotulo: "Aprovado",
      cor: "green",
      exige_fundamentacao: false,
    },
    {
      codigo: "APROVADO_CONSELHO",
      rotulo: "Aprovado pelo Conselho de Classe",
      cor: "emerald",
      exige_fundamentacao: true,
    },
  ];

  if (regimeProg === "CICLOS") {
    opcoes.push({
      codigo: "PROGRESSAO_CONTINUADA_CICLO",
      rotulo: ehPublicaSeedf
        ? "Progressão Continuada no Bloco/Ciclo"
        : "Progressão Continuada no Ciclo",
      cor: "teal",
      exige_fundamentacao: false,
    });
  }

  if (politicaEtapa.permite_progressao_parcial && politicaEtapa.max_dependencias > 0) {
    opcoes.push({
      codigo: "APROVADO_COM_DEPENDENCIA",
      rotulo: `Aprovado em Progressão Parcial / Dependência (até ${politicaEtapa.max_dependencias})`,
      cor: "amber",
      exige_fundamentacao: true,
      exige_disciplinas_dependencia: true,
    });
  }

  if (permiteRetencaoRendimento) {
    opcoes.push({
      codigo: "RETIDO_RENDIMENTO",
      rotulo: "Retido por Rendimento",
      cor: "red",
      exige_fundamentacao: true,
    });
  }

  opcoes.push(
    {
      codigo: "RETIDO_INFREQUENCIA",
      rotulo: `Retido por Infrequência (> ${politicaEtapa.limite_infrequencia_pct}% de faltas)`,
      cor: "rose",
      exige_fundamentacao: true,
    },
    {
      codigo: "RECLASSIFICADO",
      rotulo: "Reclassificado (Res. nº 2/2023–CEDF)",
      cor: "blue",
      exige_fundamentacao: true,
    }
  );

  return {
    ano_intermediario_ciclo: anoIntermediarioCiclo,
    bloco_ciclo_rotulo: blocoCicloRotulo,
    permite_retencao_rendimento: permiteRetencaoRendimento,
    permite_retencao_infrequencia: true,
    opcoes,
  };
}

/**
 * Resolve a política avaliativa completa para uma turma específica (ou etapa).
 */
export async function resolverPoliticaAvaliativaTurma(
  dbConn,
  { escolaId, anoLetivo = anoLetivoPadrao(), turmaId = null, turmaObj = null, etapaChave = null } = {}
) {
  const db = dbConn || pool;
  const anoNum = Number(anoLetivo) || anoLetivoPadrao();
  const visaoEscola = await listarPoliticasAvaliativasEscola(db, escolaId, anoNum);

  let turma = turmaObj;
  if (!turma && turmaId) {
    try {
      const [[tRow]] = await db.query(
        `SELECT id, nome, nome_oficial, serie, etapa, etapa_id, serie_ordem, turno, regime, ano
           FROM turmas
          WHERE id = ? AND escola_id = ?
          LIMIT 1`,
        [Number(turmaId), Number(escolaId)]
      );
      turma = tRow || null;
    } catch {
      try {
        const [[tBasic]] = await db.query(
          `SELECT id, nome, serie, turno, ano FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1`,
          [Number(turmaId), Number(escolaId)]
        );
        turma = tBasic || null;
      } catch {}
    }
  }

  const classif = turma
    ? classificarEtapaPoliticaTurma(turma)
    : {
        etapa_chave: ETAPAS_POLITICA_CANONICAS.some((e) => e.chave === etapaChave)
          ? etapaChave
          : "EF_ANOS_FINAIS",
        serie_ordem: 99,
        isInfantil: etapaChave === "EDUCACAO_INFANTIL",
        isSemestralTurma: etapaChave === "EJA",
      };

  let polBase = visaoEscola.politicas_por_etapa[classif.etapa_chave] || visaoEscola.politicas_por_etapa.EF_ANOS_FINAIS;

  // Se houver política específica gravada por etapa_id da turma, prioriza
  if (turma?.etapa_id && visaoEscola.porEtapaIdMap.has(Number(turma.etapa_id))) {
    const rowEtapaId = visaoEscola.porEtapaIdMap.get(Number(turma.etapa_id));
    polBase = {
      ...polBase,
      ...hidratarLinhaPoliticaBanco(rowEtapaId, polBase),
    };
  }

  // Ajuste automático de divisor quando a turma individual opera em regime semestral (ex.: EM semestral legado <=2026 ou EJA)
  let quantidadePeriodosEfetiva = polBase.quantidade_periodos;
  if (classif.isSemestralTurma && polBase.regime_temporal === "BIMESTRAL" && polBase.origem_politica === "DEFAULT_REDE") {
    quantidadePeriodosEfetiva = 2;
  }

  const rotulosPeriodo = obterRotulosPeriodo(polBase.regime_temporal);
  const metaPontosAnual =
    polBase.formula_calculo === "SOMA"
      ? round2(polBase.media_aprovacao)
      : polBase.formula_calculo === "DESCRITIVA"
      ? 0
      : round2(polBase.media_aprovacao * quantidadePeriodosEfetiva);

  const delibInfo = construirOpcoesDeliberacaoTurma({
    politicaEtapa: polBase,
    classifTurma: classif,
    ehPublicaSeedf: visaoEscola.eh_publica_seedf,
  });

  return {
    ...polBase,
    quantidade_periodos: quantidadePeriodosEfetiva,
    meta_pontos_anual: metaPontosAnual,
    rotulos_periodo: rotulosPeriodo,
    tipo_rede: visaoEscola.tipo_rede,
    eh_publica_seedf: visaoEscola.eh_publica_seedf,
    eh_privada: visaoEscola.eh_privada,
    escola: visaoEscola.escola,
    classificacao_turma: classif,
    ano_intermediario_ciclo: delibInfo.ano_intermediario_ciclo,
    bloco_ciclo_rotulo: delibInfo.bloco_ciclo_rotulo,
    permite_retencao_rendimento: delibInfo.permite_retencao_rendimento,
    permite_retencao_infrequencia: delibInfo.permite_retencao_infrequencia,
    opcoes_deliberacao: delibInfo.opcoes,
  };
}

/**
 * Valida em modo Fail-Closed uma deliberação do Conselho de Classe contra a
 * política legal da etapa/turma (Res. nº 2/2023–CEDF + Portarias SEEDF 180/2019 e 38/2020 + LDB Art. 31, I).
 */
export function validarDeliberacaoConselho({
  deliberacaoStatus,
  disciplinasDependencia = [],
  fundamentacao = "",
  politicaResolvida,
}) {
  const status = String(deliberacaoStatus || "").trim().toUpperCase();
  if (!DELIBERACOES_CONSELHO_VALIDAS.has(status)) {
    return {
      ok: false,
      codigo: "STATUS_DELIBERACAO_INVALIDO",
      error: `Status de deliberação inválido: "${deliberacaoStatus}".`,
    };
  }

  const pol = politicaResolvida;
  if (!pol) {
    return { ok: false, codigo: "POLITICA_AUSENTE", error: "Política avaliativa não resolvida." };
  }

  // 1) Educação Infantil — Art. 31, I da LDB + Res. nº 2/2023–CEDF
  if (pol.regime_progressao === "RELATORIO_DESCRITIVO" || pol.classificacao_turma?.isInfantil) {
    if (
      status === "RETIDO_RENDIMENTO" ||
      status === "RETIDO_INFREQUENCIA" ||
      status === "APROVADO_COM_DEPENDENCIA"
    ) {
      return {
        ok: false,
        codigo: "VEDADA_RETENCAO_EDUCACAO_INFANTIL",
        error:
          "Bloqueio Legal (Art. 31, I da LDB e Res. nº 2/2023–CEDF): na Educação Infantil a avaliação ocorre exclusivamente por Relatórios Descritivos, sendo vedada retenção ou dependência.",
      };
    }
  }

  // 2) Anos intermediários de Ciclo — vedada retenção por rendimento
  if (status === "RETIDO_RENDIMENTO" && !pol.permite_retencao_rendimento) {
    const baseLegal = pol.eh_publica_seedf
      ? "Portarias SEEDF nº 180/2019 e nº 38/2020 c/c Res. nº 2/2023–CEDF"
      : "Política Institucional de Ciclos c/c Res. nº 2/2023–CEDF";
    return {
      ok: false,
      codigo: "VEDADA_RETENCAO_RENDIMENTO_INTERMEDIARIO_CICLO",
      error: `Bloqueio Legal (${baseLegal}): esta turma encontra-se em ano intermediário do ciclo (${pol.bloco_ciclo_rotulo || "Progressão Continuada"}), onde não há retenção por rendimento/nota — utilize Progressão Continuada no Ciclo (retenção admitida apenas por infrequência > ${pol.limite_infrequencia_pct}%).`,
    };
  }

  // 3) Progressão Continuada de Ciclo não se aplica a etapas estritamente Seriadas
  if (status === "PROGRESSAO_CONTINUADA_CICLO" && pol.regime_progressao !== "CICLOS") {
    return {
      ok: false,
      codigo: "CICLO_NAO_APLICAVEL_REGIME_SERIADO",
      error: "A deliberação de Progressão Continuada em Ciclo só é permitida para etapas configuradas em Regime de Ciclos.",
    };
  }

  // 4) Progressão Parcial / Dependência — Res. nº 2/2023–CEDF
  const depsLimpos = Array.isArray(disciplinasDependencia)
    ? disciplinasDependencia.filter((d) => d && (d.disciplina_id || d.id || d.nome))
    : [];

  if (status === "APROVADO_COM_DEPENDENCIA") {
    if (!pol.permite_progressao_parcial || Number(pol.max_dependencias) <= 0) {
      return {
        ok: false,
        codigo: "DEPENDENCIA_NAO_HABILITADA_NA_ETAPA",
        error: "A Progressão Parcial (Dependência) não está habilitada na política avaliativa desta etapa.",
      };
    }
    if (depsLimpos.length === 0) {
      return {
        ok: false,
        codigo: "DEPENDENCIA_SEM_DISCIPLINAS",
        error: "Selecione ao menos 1 componente curricular em dependência para registrar Progressão Parcial.",
      };
    }
    if (depsLimpos.length > Number(pol.max_dependencias)) {
      return {
        ok: false,
        codigo: "LIMITE_DEPENDENCIAS_EXCEDIDO",
        error: `Limite de Progressão Parcial excedido (Res. nº 2/2023–CEDF): esta etapa permite no máximo ${pol.max_dependencias} dependência(s), mas foram informadas ${depsLimpos.length}.`,
      };
    }
  }

  // 5) Exigência de fundamentação em Ata para decisões soberanas excepcionais
  const statusExigemFundamentacao = new Set([
    "APROVADO_CONSELHO",
    "RECEBIDO_RECLASSIFICACAO",
    "RECLASSIFICADO",
  ]);
  if (statusExigemFundamentacao.has(status) && !String(fundamentacao || "").trim()) {
    return {
      ok: false,
      codigo: "FUNDAMENTACAO_ATA_OBRIGATORIA",
      error: "Informe a fundamentação pedagógica para registro na Ata do Conselho de Classe.",
    };
  }

  return {
    ok: true,
    status_normalizado: status,
    disciplinas_dependencia_normalizadas:
      status === "APROVADO_COM_DEPENDENCIA"
        ? depsLimpos.map((d) => ({
            disciplina_id: Number(d.disciplina_id || d.id) || null,
            nome: String(d.nome || "").trim(),
          }))
        : [],
  };
}

/**
 * Sugere automaticamente o status inicial de deliberação do estudante a partir
 * das médias anuais consolidadas por disciplina e da política avaliativa da turma.
 * O Conselho de Classe permanece soberano para ratificar ou alterar (ex.: APROVADO_CONSELHO).
 */
export function sugerirDeliberacaoEstudante({
  disciplinas = [],
  mediasAlunoPorDiscId = {},
  politicaResolvida,
}) {
  const pol = politicaResolvida;
  if (!pol) {
    return { status_sugerido: "APROVADO", disciplinas_abaixo_media: [] };
  }

  if (pol.regime_progressao === "RELATORIO_DESCRITIVO" || pol.classificacao_turma?.isInfantil) {
    return {
      status_sugerido: "PROMOVIDO_RELATORIO_DESCRITIVO",
      disciplinas_abaixo_media: [],
    };
  }

  const mediaMinima = Number(pol.media_aprovacao) || 5.0;
  const abaixo = [];

  for (const d of disciplinas) {
    const val = mediasAlunoPorDiscId[d.id];
    if (val === null || val === undefined || Number.isNaN(Number(val))) continue;
    if (round2(val) < mediaMinima) {
      abaixo.push({
        disciplina_id: Number(d.id),
        nome: d.nome,
        media: round2(val),
      });
    }
  }

  if (abaixo.length === 0) {
    return { status_sugerido: "APROVADO", disciplinas_abaixo_media: [] };
  }

  if (pol.regime_progressao === "CICLOS" && pol.ano_intermediario_ciclo) {
    return {
      status_sugerido: "PROGRESSAO_CONTINUADA_CICLO",
      disciplinas_abaixo_media: abaixo,
    };
  }

  if (
    pol.permite_progressao_parcial &&
    Number(pol.max_dependencias) > 0 &&
    abaixo.length <= Number(pol.max_dependencias)
  ) {
    return {
      status_sugerido: "APROVADO_COM_DEPENDENCIA",
      disciplinas_abaixo_media: abaixo,
    };
  }

  return {
    status_sugerido: "RETIDO_RENDIMENTO",
    disciplinas_abaixo_media: abaixo,
  };
}
