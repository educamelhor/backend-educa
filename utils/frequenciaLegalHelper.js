// utils/frequenciaLegalHelper.js
// ============================================================================
// Motor Legal de Frequência Escolar, Gatilhos do Conselho Tutelar e Pé-de-Meia
//
// Base Legal:
// 1. Lei Federal nº 15.231, de 06/10/2025 (nova redação do Art. 12, VIII da LDB
//    — Lei nº 9.394/1996) c/c Arts. 56, II e 245 do ECA (Lei nº 8.069/1990):
//    - Ensino Fundamental e Ensino Médio (limite legal de faltas = 25%, Art. 24, VI):
//      gatilho obrigatório ao Conselho Tutelar em > 7,5% da carga horária anual
//      (30% de 25% = 7,5%).
//    - Educação Infantil — Pré-Escola (frequência mínima = 60%, limite = 40%, Art. 31, IV):
//      gatilho obrigatório ao Conselho Tutelar em > 12,0% da carga horária anual
//      (30% de 40% = 12,0%).
//    - Notificação obrigatória de violência escolar, automutilação e risco à saúde
//      mental (sob sigilo estrito — Arts. 11 e 14 da LGPD, Lei nº 13.709/2018).
// 2. Lei Federal nº 14.818, de 16/01/2024 + Decreto nº 11.901/2024 (Pé-de-Meia):
//    - Frequência mensal mínima de 80% para estudantes do Ensino Médio de redes
//      públicas (PUBLICA_*).
// ============================================================================

import pool from "../db.js";
import { obterContextoGovernancaEscola } from "../services/escolaHorariosSchemaService.js";

export const SEMANAS_LETIVAS_PADRAO = 40;

export const FUNDAMENTO_LEGAL_OFICIO_CT =
  "Fundamento Legal: Art. 12, inciso VIII da Lei nº 9.394/1996 (redação dada pela Lei nº 15.231/2025) c/c Art. 56 do ECA (Lei nº 8.069/1990)";

export const TIPOS_NOTIFICACAO_CT = Object.freeze([
  "INFREQUENCIA_LDB_30PCT",
  "EVASAO_ECA",
  "VIOLENCIA_ESCOLAR",
  "PROTECAO_SAUDE_MENTAL_AUTOMUTILACAO",
]);

export const TIPOS_NOTIFICACAO_CT_SET = new Set(TIPOS_NOTIFICACAO_CT);

// RBAC + Sigilo LGPD Arts. 11 e 14: perfis autorizados a registrar/visualizar
// notificações sensíveis de saúde mental e automutilação.
export const PERFIS_SIGILO_SAUDE_MENTAL_SET = new Set([
  "diretor",
  "vice_diretor",
  "orientador",
  "psicologo",
]);

export function podeAcessarSigiloSaudeMental(perfil) {
  const p = String(perfil || "").toLowerCase().trim();
  return PERFIS_SIGILO_SAUDE_MENTAL_SET.has(p);
}

function normAscii(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Z0-9\s]/gi, " ")
    .replace(/\s+/g, " ")
    .toUpperCase()
    .trim();
}

function obterAnoMesAtualBrasil() {
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
      year: "numeric",
      month: "2-digit",
    });
    const parts = fmt.formatToParts(new Date());
    const y = Number(parts.find((p) => p.type === "year")?.value);
    const m = Number(parts.find((p) => p.type === "month")?.value);
    if (y > 2000 && m >= 1 && m <= 12) {
      return { ano: y, mes: m };
    }
  } catch (_) {}
  const now = new Date();
  return { ano: now.getFullYear(), mes: now.getMonth() + 1 };
}

let _ctSchemaReady = false;

/**
 * Garante de forma idempotente a tabela `frequencia_encaminhamentos_ct` com
 * suporte ao ENUM `tipo_notificacao` e flag `sigiloso` (LGPD Arts. 11 e 14).
 */
export async function ensureFrequenciaCtSchema(dbConn = pool) {
  if (_ctSchemaReady) return;
  try {
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS frequencia_encaminhamentos_ct (
        id INT AUTO_INCREMENT PRIMARY KEY,
        escola_id INT NOT NULL,
        turma_id INT DEFAULT NULL,
        aluno_id INT NOT NULL,
        tipo_notificacao ENUM(
          'INFREQUENCIA_LDB_30PCT',
          'EVASAO_ECA',
          'VIOLENCIA_ESCOLAR',
          'PROTECAO_SAUDE_MENTAL_AUTOMUTILACAO'
        ) NOT NULL DEFAULT 'INFREQUENCIA_LDB_30PCT',
        sigiloso TINYINT(1) NOT NULL DEFAULT 0,
        motivo TEXT DEFAULT NULL,
        registrado_por INT DEFAULT NULL,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_fec_escola_criado (escola_id, criado_em),
        INDEX idx_fec_aluno (escola_id, aluno_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const [cols] = await dbConn.query(
      `SELECT COLUMN_NAME, COLUMN_TYPE
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'frequencia_encaminhamentos_ct'
          AND COLUMN_NAME IN ('tipo_notificacao', 'sigiloso')`
    );

    const colMap = new Map((cols || []).map((c) => [String(c.COLUMN_NAME).toLowerCase(), String(c.COLUMN_TYPE || "")]));

    if (!colMap.has("tipo_notificacao")) {
      await dbConn.query(`
        ALTER TABLE frequencia_encaminhamentos_ct
        ADD COLUMN tipo_notificacao ENUM(
          'INFREQUENCIA_LDB_30PCT',
          'EVASAO_ECA',
          'VIOLENCIA_ESCOLAR',
          'PROTECAO_SAUDE_MENTAL_AUTOMUTILACAO'
        ) NOT NULL DEFAULT 'INFREQUENCIA_LDB_30PCT' AFTER aluno_id
      `);
    } else {
      const colType = colMap.get("tipo_notificacao") || "";
      if (!colType.includes("PROTECAO_SAUDE_MENTAL_AUTOMUTILACAO")) {
        await dbConn.query(`
          ALTER TABLE frequencia_encaminhamentos_ct
          MODIFY COLUMN tipo_notificacao ENUM(
            'INFREQUENCIA_LDB_30PCT',
            'EVASAO_ECA',
            'VIOLENCIA_ESCOLAR',
            'PROTECAO_SAUDE_MENTAL_AUTOMUTILACAO'
          ) NOT NULL DEFAULT 'INFREQUENCIA_LDB_30PCT'
        `);
      }
    }

    if (!colMap.has("sigiloso")) {
      await dbConn.query(`
        ALTER TABLE frequencia_encaminhamentos_ct
        ADD COLUMN sigiloso TINYINT(1) NOT NULL DEFAULT 0 AFTER tipo_notificacao
      `);
    }

    _ctSchemaReady = true;
  } catch (err) {
    console.warn("[FREQUENCIA_LEGAL][SCHEMA] Aviso ao migrar frequencia_encaminhamentos_ct:", err?.message);
  }
}

/**
 * Classifica etapa, turno, limiares legais (Lei nº 15.231/2025 + LDB) e
 * carga anual fallback da turma.
 */
export function classificarEtapaTurma({
  etapa = "",
  serie = "",
  nome = "",
  turno = "",
  serie_ordem = null,
} = {}) {
  const etp = normAscii(etapa);
  const ser = normAscii(serie);
  const nm = normAscii(nome);
  const trn = normAscii(turno);
  const combinado = `${etp} ${ser} ${nm}`.trim();
  const ordemNum = serie_ordem !== null && serie_ordem !== undefined && serie_ordem !== "" ? Number(serie_ordem) : null;

  const isEja =
    etp.includes("EJA") ||
    ser.includes("EJA") ||
    nm.includes("EJA") ||
    combinado.includes("SEGMENTO");

  const isPreEscola =
    !isEja &&
    (ordemNum === 1 ||
      ordemNum === 2 ||
      etp.includes("INFANTIL") ||
      etp.includes("PRE ESCOLA") ||
      etp.includes("CRECHE") ||
      /\b(?:INFANTIL|MATERNAL|BERCARIO|PRE\s*ESCOLA|JARDIM)\b/.test(combinado) ||
      /\b[12]\s*PERIODO\b/.test(combinado));

  const isEnsinoMedio =
    !isPreEscola &&
    ((ordemNum !== null && ordemNum >= 21 && ordemNum <= 29) ||
      etp.includes("MEDIO") ||
      /\bENSINO\s+MEDIO\b/.test(combinado) ||
      /\b[123]\s*SERIE\b/.test(combinado) ||
      /\b[123]\s*EM\b/.test(combinado) ||
      /^EM[I]?\b/.test(nm) ||
      (isEja && /\b3\s*SEGMENTO\b/.test(combinado)));

  const isEfIniciais =
    !isPreEscola &&
    !isEnsinoMedio &&
    !isEja &&
    ((ordemNum !== null && ordemNum >= 11 && ordemNum <= 15) ||
      etp.includes("INICIAIS") ||
      /\b[1-5]\s*ANO\b/.test(`${ser} ${nm}`) ||
      /^[1-5]\s*[A-Z]$/.test(nm));

  const isIntegral =
    trn.includes("INTEGRAL") ||
    /\bINTEGRAL\b/.test(combinado) ||
    /\bEMI\b/.test(combinado);

  // Limites LDB + Lei nº 15.231/2025:
  // - Pré-Escola (Art. 31, IV LDB): freq. mín. 60% -> máx. faltas 40% -> gatilho CT 30% de 40% = 12,0%
  // - EF / EM / EJA (Art. 24, VI LDB): freq. mín. 75% -> máx. faltas 25% -> gatilho CT 30% de 25% = 7,5%
  const limite_reprovacao_percentual = isPreEscola ? 40.0 : 25.0;
  const limiar_ct_percentual = isPreEscola ? 12.0 : 7.5;

  // Fallback parametrizado por etapa/turno (Lei nº 14.640/2023 p/ Tempo Integral >= 1.400h)
  let carga_fallback_aulas = 1000;
  if (isIntegral) {
    carga_fallback_aulas = 1400;
  } else if (isPreEscola || isEfIniciais) {
    carga_fallback_aulas = 800;
  }

  let categoria_etapa = "EF_ANOS_FINAIS";
  if (isPreEscola) categoria_etapa = "PRE_ESCOLA";
  else if (isEnsinoMedio) categoria_etapa = "ENSINO_MEDIO";
  else if (isEfIniciais) categoria_etapa = "EF_ANOS_INICIAIS";
  else if (isEja) categoria_etapa = "EJA";

  return {
    categoria_etapa,
    is_pre_escola: isPreEscola,
    is_ensino_medio: isEnsinoMedio,
    is_ef_iniciais: isEfIniciais,
    is_integral: isIntegral,
    limiar_ct_percentual,
    limite_reprovacao_percentual,
    carga_fallback_aulas,
  };
}

/**
 * Calcula `carga_anual_referencia_aulas` a partir das linhas de `turma_cargas` da turma,
 * multiplicando `SUM(turma_cargas.carga) * semanas_letivas` (padrão 40 semanas),
 * respeitando turmas anuais e semestrais e aplicando fallback parametrizado por etapa.
 */
export function resolverCargaAnualTurma({
  turma = {},
  cargasRows = [],
  semanasLetivas = SEMANAS_LETIVAS_PADRAO,
} = {}) {
  const classif = classificarEtapaTurma(turma);
  const regime = String(turma?.regime || "anual").toLowerCase().trim();

  let cargaDinamica = 0;

  if (Array.isArray(cargasRows) && cargasRows.length > 0) {
    if (regime === "semestral") {
      const mapS1 = new Map();
      const mapS2 = new Map();
      for (const r of cargasRows) {
        const dId = Number(r.disciplina_id);
        const c = Number(r.carga || 0);
        const sem = Number(r.semestre ?? 1);
        if (!dId || c <= 0) continue;
        if (sem === 2) {
          mapS2.set(dId, c);
        } else {
          // Prefere semestre = 1 sobre legado 0/NULL
          if (!mapS1.has(dId) || sem === 1) {
            mapS1.set(dId, c);
          }
        }
      }
      const somaS1 = Array.from(mapS1.values()).reduce((a, b) => a + b, 0);
      const somaS2 = Array.from(mapS2.values()).reduce((a, b) => a + b, 0);
      if (somaS1 > 0 && somaS2 > 0) {
        const somaTotal = somaS1 + somaS2;
        cargaDinamica =
          somaTotal <= 240
            ? Math.round(somaTotal * (semanasLetivas / 2))
            : Math.round(somaTotal);
      } else if (somaS1 > 0 || somaS2 > 0) {
        const sUnico = somaS1 > 0 ? somaS1 : somaS2;
        cargaDinamica =
          sUnico <= 120 ? Math.round(sUnico * semanasLetivas) : Math.round(sUnico);
      }
    } else {
      const mapAnual = new Map();
      for (const r of cargasRows) {
        const dId = Number(r.disciplina_id);
        const c = Number(r.carga || 0);
        const sem = Number(r.semestre ?? 1);
        if (!dId || c <= 0) continue;
        if (sem === 0 || sem === 1) {
          if (!mapAnual.has(dId) || sem === 1) {
            mapAnual.set(dId, c);
          }
        }
      }
      // Fallback caso só existam registros no semestre 2 em turma marcada como anual
      if (mapAnual.size === 0) {
        for (const r of cargasRows) {
          const dId = Number(r.disciplina_id);
          const c = Number(r.carga || 0);
          if (dId && c > 0 && !mapAnual.has(dId)) mapAnual.set(dId, c);
        }
      }
      const somaSemanal = Array.from(mapAnual.values()).reduce((a, b) => a + b, 0);
      if (somaSemanal > 0) {
        cargaDinamica =
          somaSemanal <= 120
            ? Math.round(somaSemanal * semanasLetivas)
            : Math.round(somaSemanal);
      }
    }
  }

  const usarDinamica = cargaDinamica > 0;
  const carga_anual_referencia_aulas = usarDinamica
    ? cargaDinamica
    : classif.carga_fallback_aulas;

  const aulas_por_dia_referencia = Math.max(
    4,
    Math.min(10, Math.round(carga_anual_referencia_aulas / 200))
  );

  return {
    ...classif,
    carga_anual_referencia_aulas,
    origem_carga_referencia: usarDinamica ? "turma_cargas" : "fallback_etapa",
    aulas_por_dia_referencia,
  };
}

/**
 * Carrega em lote o mapa `turma_id -> dados de referência legal e carga horária anual`
 * para as turmas informadas (ou todas as turmas da escola no ano letivo).
 */
export async function carregarMapaReferenciaLegalTurmas(
  dbConn = pool,
  { escola_id, ano_letivo, turma_ids = null, semanasLetivas = SEMANAS_LETIVAS_PADRAO } = {}
) {
  const mapa = new Map();
  const escolaIdNum = Number(escola_id);
  if (!escolaIdNum) return mapa;

  let sqlTurmas = `
    SELECT id, nome, etapa, serie, serie_ordem, turno, COALESCE(regime, 'anual') AS regime
      FROM turmas
     WHERE escola_id = ?
  `;
  const paramsTurmas = [escolaIdNum];

  const idsLimpos = Array.isArray(turma_ids)
    ? [...new Set(turma_ids.map(Number).filter((n) => n > 0))]
    : null;

  if (idsLimpos && idsLimpos.length > 0) {
    sqlTurmas += ` AND id IN (?)`;
    paramsTurmas.push(idsLimpos);
  } else if (ano_letivo) {
    sqlTurmas += ` AND ano = ?`;
    paramsTurmas.push(Number(ano_letivo));
  }

  const [turmasRows] = await dbConn.query(sqlTurmas, paramsTurmas);
  if (!turmasRows || turmasRows.length === 0) return mapa;

  const todosTurmaIds = turmasRows.map((t) => Number(t.id));
  let cargasPorTurma = new Map();

  try {
    const [cargasRows] = await dbConn.query(
      `SELECT turma_id, disciplina_id, COALESCE(semestre, 1) AS semestre, COALESCE(carga, 0) AS carga
         FROM turma_cargas
        WHERE escola_id = ?
          AND turma_id IN (?)`,
      [escolaIdNum, todosTurmaIds]
    );
    for (const r of cargasRows || []) {
      const tId = Number(r.turma_id);
      if (!cargasPorTurma.has(tId)) cargasPorTurma.set(tId, []);
      cargasPorTurma.get(tId).push(r);
    }
  } catch (_) {
    cargasPorTurma = new Map();
  }

  for (const t of turmasRows) {
    const tId = Number(t.id);
    const ref = resolverCargaAnualTurma({
      turma: t,
      cargasRows: cargasPorTurma.get(tId) || [],
      semanasLetivas,
    });
    mapa.set(tId, {
      turma_id: tId,
      turma_nome: t.nome,
      ...ref,
    });
  }

  return mapa;
}

/**
 * Resolve o `tipo_rede` canônico da escola (ex.: PUBLICA_SEEDF, PUBLICA_ESTADUAL, PRIVADA).
 */
export async function obterTipoRedeEscola(dbConn = pool, escola_id) {
  const escolaIdNum = Number(escola_id);
  if (!escolaIdNum) return "PUBLICA_ESTADUAL";
  try {
    const ctx = await obterContextoGovernancaEscola(dbConn, escolaIdNum);
    if (ctx?.tipo_rede) return String(ctx.tipo_rede).trim().toUpperCase();
  } catch (_) {}

  try {
    const [[row]] = await dbConn.query(
      "SELECT origem FROM escolas WHERE id = ? LIMIT 1",
      [escolaIdNum]
    );
    const orig = String(row?.origem || "").trim().toLowerCase();
    return orig === "particular" ? "PRIVADA" : "PUBLICA_ESTADUAL";
  } catch {
    return "PUBLICA_ESTADUAL";
  }
}

/**
 * Calcula indicadores anuais da Lei nº 15.231/2025 e LDB para um estudante.
 */
export function calcularIndicadoresLegaisFrequenciaAluno({
  total_faltas_ano = 0,
  faltas_nao_justificadas_ano = null,
  dias_justificados_ano = 0,
  referenciaTurma = null,
  peDeMeia = null,
} = {}) {
  const ref = referenciaTurma || resolverCargaAnualTurma({ turma: {}, cargasRows: [] });
  const cargaAnual = Math.max(1, Number(ref.carga_anual_referencia_aulas || 1000));
  const totalFaltasAnoNum = Math.max(0, Number(total_faltas_ano || 0));

  let naoJustAnoNum;
  if (faltas_nao_justificadas_ano !== null && faltas_nao_justificadas_ano !== undefined) {
    naoJustAnoNum = Math.max(0, Number(faltas_nao_justificadas_ano));
  } else {
    const aulasJustEstimadas = Math.min(
      totalFaltasAnoNum,
      Math.max(0, Number(dias_justificados_ano || 0)) * Number(ref.aulas_por_dia_referencia || 5)
    );
    naoJustAnoNum = Math.max(0, totalFaltasAnoNum - aulasJustEstimadas);
  }

  const percFaltasNaoJustAno = Number(
    Math.min(100, Math.max(0, (naoJustAnoNum / cargaAnual) * 100)).toFixed(2)
  );
  const percFrequenciaAno = Number(
    Math.min(100, Math.max(0, ((cargaAnual - naoJustAnoNum) / cargaAnual) * 100)).toFixed(1)
  );

  const limiarCt = Number(ref.limiar_ct_percentual || 7.5);
  const limiteReprov = Number(ref.limite_reprovacao_percentual || 25.0);

  const alertaCt = percFaltasNaoJustAno > limiarCt;
  const riscoReprov = percFaltasNaoJustAno > limiteReprov;

  const elegivelPeDeMeia = Boolean(peDeMeia?.elegivel_pe_de_meia);
  const freqMesAtual =
    elegivelPeDeMeia && typeof peDeMeia?.frequencia_mes_atual_percentual === "number"
      ? peDeMeia.frequencia_mes_atual_percentual
      : null;
  const alertaPeDeMeia =
    elegivelPeDeMeia && typeof freqMesAtual === "number" ? freqMesAtual < 80.0 : false;

  return {
    carga_anual_referencia_aulas: cargaAnual,
    origem_carga_referencia: ref.origem_carga_referencia || "fallback_etapa",
    categoria_etapa: ref.categoria_etapa || "EF_ANOS_FINAIS",
    faltas_nao_justificadas_ano: naoJustAnoNum,
    percentual_frequencia_ano: percFrequenciaAno,
    percentual_faltas_nao_justificadas_ano: percFaltasNaoJustAno,
    limiar_ct_percentual: limiarCt,
    limite_reprovacao_percentual: limiteReprov,
    alerta_conselho_tutelar_obrigatorio: alertaCt,
    gatilho_ct_lei_15231: alertaCt,
    risco_reprovacao_infrequencia: riscoReprov,
    elegivel_pe_de_meia: elegivelPeDeMeia,
    frequencia_mes_atual_percentual: freqMesAtual,
    alerta_pe_de_meia_abaixo_80: alertaPeDeMeia,
  };
}

/**
 * Calcula em lote a frequência mensal do Programa Pé-de-Meia (Lei nº 14.818/2024 + Decreto nº 11.901/2024)
 * via `professores_chamada_aulas` (descontando dias cobertos por `frequencia_justificativas`)
 * exclusivamente para estudantes de Ensino Médio em escolas `PUBLICA_*`.
 *
 * @param {object} dbConn Pool/conexão MySQL
 * @param {object} opts
 * @param {number} opts.escola_id
 * @param {number} opts.ano_letivo
 * @param {string} opts.tipo_rede Ex.: 'PUBLICA_SEEDF' | 'PRIVADA'
 * @param {Array<{aluno_id:number, turma_id:number, is_agrupamento?:boolean, is_ensino_medio?:boolean}>} opts.vinculosAlunos
 * @param {string|null} [opts.mes_referencia] Opcional 'YYYY-MM'
 */
export async function calcularFrequenciaMensalPeDeMeiaLote(
  dbConn = pool,
  {
    escola_id,
    ano_letivo,
    tipo_rede = "",
    vinculosAlunos = [],
    mes_referencia = null,
  } = {}
) {
  const resultadoPorAluno = new Map();
  const isEscolaPublica = String(tipo_rede || "").trim().toUpperCase().startsWith("PUBLICA_");

  let anoRef;
  let mesRef;
  const matchMes = String(mes_referencia || "").trim().match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  if (matchMes) {
    anoRef = Number(matchMes[1]);
    mesRef = Number(matchMes[2]);
  } else {
    const hojeBr = obterAnoMesAtualBrasil();
    const anoLetivoNum = Number(ano_letivo) || hojeBr.ano;
    anoRef = anoLetivoNum;
    mesRef = anoLetivoNum === hojeBr.ano ? hojeBr.mes : 12;
  }
  const mesRefIso = `${anoRef}-${String(mesRef).padStart(2, "0")}`;

  if (!isEscolaPublica || !Array.isArray(vinculosAlunos) || vinculosAlunos.length === 0) {
    for (const v of vinculosAlunos || []) {
      resultadoPorAluno.set(Number(v.aluno_id), {
        elegivel_pe_de_meia: false,
        frequencia_mes_atual_percentual: null,
        alerta_pe_de_meia_abaixo_80: false,
        mes_referencia: mesRefIso,
        aulas_mes: 0,
      });
    }
    return {
      is_escola_publica: isEscolaPublica,
      mes_referencia: mesRefIso,
      por_aluno: resultadoPorAluno,
    };
  }

  const elegiveis = [];
  for (const v of vinculosAlunos) {
    const aId = Number(v.aluno_id);
    const tId = Number(v.turma_id);
    const elegivel = Boolean(v.is_ensino_medio) && tId > 0;
    if (!elegivel) {
      resultadoPorAluno.set(aId, {
        elegivel_pe_de_meia: false,
        frequencia_mes_atual_percentual: null,
        alerta_pe_de_meia_abaixo_80: false,
        mes_referencia: mesRefIso,
        aulas_mes: 0,
      });
    } else {
      elegiveis.push({
        aluno_id: aId,
        turma_id: tId,
        is_agrupamento: v.is_agrupamento ? 1 : 0,
      });
    }
  }

  if (elegiveis.length === 0) {
    return {
      is_escola_publica: isEscolaPublica,
      mes_referencia: mesRefIso,
      por_aluno: resultadoPorAluno,
    };
  }

  const turmaIdsEm = [...new Set(elegiveis.map((e) => e.turma_id))];
  const alunoIdsEm = [...new Set(elegiveis.map((e) => e.aluno_id))];

  // 1) Aulas confirmadas no mês em `professores_chamada_aulas`
  const aulasPorChaveTurma = new Map(); // `${turma_id}:${is_agrupamento}` -> Array<{ data_iso, faltasSet }>
  try {
    const [aulasRows] = await dbConn.query(
      `SELECT turma_id,
              COALESCE(is_agrupamento, 0) AS is_agrupamento,
              DATE_FORMAT(data_aula, '%Y-%m-%d') AS data_iso,
              faltas_json
         FROM professores_chamada_aulas
        WHERE escola_id = ?
          AND ano_letivo = ?
          AND turma_id IN (?)
          AND YEAR(data_aula) = ?
          AND MONTH(data_aula) = ?
          AND confirmada = 1`,
      [Number(escola_id), Number(ano_letivo) || anoRef, turmaIdsEm, anoRef, mesRef]
    );

    for (const r of aulasRows || []) {
      const chave = `${Number(r.turma_id)}:${Number(r.is_agrupamento) ? 1 : 0}`;
      let listaIds = [];
      try {
        listaIds =
          typeof r.faltas_json === "string"
            ? JSON.parse(r.faltas_json)
            : Array.isArray(r.faltas_json)
            ? r.faltas_json
            : [];
      } catch {
        listaIds = [];
      }
      const faltasSet = new Set(
        Array.isArray(listaIds) ? listaIds.map((id) => String(id)) : []
      );
      if (!aulasPorChaveTurma.has(chave)) aulasPorChaveTurma.set(chave, []);
      aulasPorChaveTurma.get(chave).push({
        data_iso: r.data_iso || "",
        faltasSet,
      });
    }
  } catch (_) {
    // Tabela ainda não criada ou indisponível: mantém fail-safe (frequencia_mes_atual_percentual = null)
  }

  // 2) Períodos justificados por atestado no mês para não penalizar o estudante no Pé-de-Meia
  const intervalosJustPorAluno = new Map(); // aluno_id -> Array<{ ini, fim }>
  if (aulasPorChaveTurma.size > 0 && alunoIdsEm.length > 0) {
    const iniMesIso = `${mesRefIso}-01`;
    const fimMesIso = `${mesRefIso}-31`;
    try {
      const [justRows] = await dbConn.query(
        `SELECT aluno_id,
                DATE_FORMAT(data_inicio, '%Y-%m-%d') AS ini,
                DATE_FORMAT(data_fim, '%Y-%m-%d') AS fim
           FROM frequencia_justificativas
          WHERE escola_id = ?
            AND aluno_id IN (?)
            AND data_inicio <= ?
            AND data_fim >= ?`,
        [Number(escola_id), alunoIdsEm, fimMesIso, iniMesIso]
      );
      for (const j of justRows || []) {
        const aId = Number(j.aluno_id);
        if (!intervalosJustPorAluno.has(aId)) intervalosJustPorAluno.set(aId, []);
        intervalosJustPorAluno.get(aId).push({ ini: j.ini, fim: j.fim });
      }
    } catch (_) {}
  }

  const isDataCobertaPorAtestado = (alunoId, dataIso) => {
    if (!dataIso) return false;
    const lista = intervalosJustPorAluno.get(alunoId);
    if (!lista || lista.length === 0) return false;
    return lista.some((iv) => iv.ini && iv.fim && dataIso >= iv.ini && dataIso <= iv.fim);
  };

  for (const e of elegiveis) {
    const chave = `${e.turma_id}:${e.is_agrupamento}`;
    const aulasMes = aulasPorChaveTurma.get(chave) || [];
    const totalAulasMes = aulasMes.length;

    if (totalAulasMes === 0) {
      resultadoPorAluno.set(e.aluno_id, {
        elegivel_pe_de_meia: true,
        frequencia_mes_atual_percentual: null,
        alerta_pe_de_meia_abaixo_80: false,
        mes_referencia: mesRefIso,
        aulas_mes: 0,
      });
      continue;
    }

    let faltasNaoJustMes = 0;
    const keyAluno = String(e.aluno_id);
    for (const aula of aulasMes) {
      if (aula.faltasSet.has(keyAluno) && !isDataCobertaPorAtestado(e.aluno_id, aula.data_iso)) {
        faltasNaoJustMes += 1;
      }
    }

    const presencasMes = Math.max(0, totalAulasMes - faltasNaoJustMes);
    const freqPct = Number(((presencasMes / totalAulasMes) * 100).toFixed(1));

    resultadoPorAluno.set(e.aluno_id, {
      elegivel_pe_de_meia: true,
      frequencia_mes_atual_percentual: freqPct,
      alerta_pe_de_meia_abaixo_80: freqPct < 80.0,
      mes_referencia: mesRefIso,
      aulas_mes: totalAulasMes,
      faltas_nao_justificadas_mes: faltasNaoJustMes,
    });
  }

  return {
    is_escola_publica: isEscolaPublica,
    mes_referencia: mesRefIso,
    por_aluno: resultadoPorAluno,
  };
}
