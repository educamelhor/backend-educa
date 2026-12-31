// routes/app_aluno_projetos.js
// ============================================================================
// EDUCA.MELHOR — Ponte API Mobile (Educa Mobile: Estudante & Responsável)
// Submódulo: PROJETOS DO ENSINO MÉDIO (Oferta Anual ou Semestral por Política)
// ----------------------------------------------------------------------------
// Base URL montada em server.js (ANTES do catch-all autenticarToken):
//   • /api/app-pais/aluno/projetos
//
// Governança Multi-Rede & Temporal (Policy-Driven):
//   • Respeita `turmas.regime` ('anual' | 'semestral'), a política institucional
//     da escola/ano (`resolverContextoRegimeProjetos` — ex.: Ensino Médio Regular
//     PUBLICA_SEEDF anual a partir de 2027 conforme Deliberação CEDF Dez/2026 e
//     Res. CEDF nº 1/2026, mantendo EJA semestral) e `em_eixos.regime_oferta`.
//   • Quando a turma regular do estudante ou o eixo/projeto opera em regime ANUAL,
//     agrupamentos anuais (`semestre IN (0, 1)`) permanecem disponíveis durante
//     todo o ano letivo (inclusive nos meses >= 7), sem queda no 2º semestre.
// ============================================================================

import express from "express";
import pool from "../db.js";
import {
  CATEGORIAS_EM,
  ensureMatriculasProjetosSchema,
  obterEixosEscola,
  resolverContextoRegimeProjetos,
} from "./matriculasProjetos.js";
import { classificarModalidadeEEtapa } from "../services/politicaSecretariaService.js";
import { verificarJwtMobile } from "../utils/appMobileAuth.js";

const router = express.Router();

function anoLetivoPadrao() {
  const hoje = new Date();
  const mes = hoje.getMonth() + 1;
  return mes <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
}

function hojeBrasilIso() {
  const br = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return br.toISOString().slice(0, 10);
}

function toIsoDateOnly(val) {
  if (!val) return null;
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const dt = new Date(s);
  if (!Number.isNaN(dt.getTime())) return dt.toISOString().slice(0, 10);
  return null;
}

/**
 * Resolve o semestre vigente (1 ou 2) apenas para ofertas semestrais, priorizando
 * o calendário oficial da escola (`governanca_ano_letivo_periodos`) antes do fallback mensal.
 */
async function resolverSemestreVigenteCalendario(
  escolaId,
  anoLetivo,
  executor = pool
) {
  const hojeIso = hojeBrasilIso();
  const mesFallback = Number(hojeIso.slice(5, 7)) <= 6 ? 1 : 2;

  try {
    const [rows] = await executor.query(
      `SELECT tipo, numero, data_inicio, data_fim
         FROM governanca_ano_letivo_periodos
        WHERE escola_id = ? AND ano_letivo = ?
        ORDER BY tipo ASC, numero ASC`,
      [escolaId, anoLetivo]
    );
    if (!rows || rows.length === 0) return mesFallback;

    const semestres = [];
    const bimestres = [];
    for (const r of rows) {
      const dataInicio = toIsoDateOnly(r.data_inicio);
      const dataFim = toIsoDateOnly(r.data_fim);
      if (!dataInicio || !dataFim) continue;
      const item = { numero: Number(r.numero), dataInicio, dataFim };
      if (r.tipo === "semestre") semestres.push(item);
      else if (r.tipo === "bimestre") bimestres.push(item);
    }

    if (semestres.length > 0) {
      for (const s of semestres) {
        if (
          (s.numero === 1 || s.numero === 2) &&
          hojeIso >= s.dataInicio &&
          hojeIso <= s.dataFim
        ) {
          return s.numero;
        }
      }
      const s2 = semestres.find((s) => s.numero === 2);
      const s1 = semestres.find((s) => s.numero === 1);
      if (s2?.dataInicio && hojeIso >= s2.dataInicio) return 2;
      if (s1?.dataFim && hojeIso <= s1.dataFim) return 1;
    }

    if (bimestres.length > 0) {
      const b3 = bimestres.find((b) => b.numero === 3);
      const b2 = bimestres.find((b) => b.numero === 2);
      if (b3?.dataInicio && hojeIso >= b3.dataInicio) return 2;
      if (b2?.dataFim && hojeIso > b2.dataFim) return 2;
      return 1;
    }
  } catch {
    // fallback silencioso caso a tabela de períodos não esteja populada
  }

  return mesFallback;
}

const toInt = (v, fallback = null) => {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  return Number.isInteger(n) ? n : fallback;
};

const falha = (status, message, extra = {}) =>
  Object.assign(new Error(message), { status, extra });

/**
 * Resolve o ano letivo efetivo da consulta: respeita `?ano_letivo=` quando informado
 * e, quando omitido (ex.: em janeiro logo após a Virada de Ano Letivo 2026 -> 2027),
 * considera a matrícula ativa mais recente do estudante para não prendê-lo ao ano anterior.
 */
async function resolverAnoLetivoEstudante(
  alunoId,
  queryAnoLetivo,
  executor = pool
) {
  const anoExplicito = toInt(queryAnoLetivo, null);
  if (anoExplicito && anoExplicito >= 2020 && anoExplicito <= 2100) {
    return anoExplicito;
  }

  const padrao = anoLetivoPadrao();
  try {
    const [[row]] = await executor.query(
      `SELECT MAX(m.ano_letivo) AS max_ano
         FROM matriculas m
         JOIN alunos a ON a.id = m.aluno_id
        WHERE m.aluno_id = ?
          AND m.escola_id = a.escola_id
          AND m.status IN ('ativo', 'matriculado')`,
      [alunoId]
    );
    const maxAno = Number(row?.max_ano || 0);
    if (Number.isInteger(maxAno) && maxAno > padrao && maxAno <= 2100) {
      return maxAno;
    }
  } catch {
    // fallback para anoLetivoPadrao
  }
  return padrao;
}

function parseSeriesJson(raw) {
  if (!raw) return ["1ª Série", "2ª Série", "3ª Série"];
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s).trim()).filter(Boolean);
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.map((s) => String(s).trim()).filter(Boolean);
    }
  } catch {
    // fallback CSV
  }
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Middleware de autenticação para Estudante ou Responsável no Educa Mobile.
 */
async function autenticarMobileProjetos(req, res, next) {
  try {
    await ensureMatriculasProjetosSchema();

    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : null;
    if (!token) {
      return res
        .status(401)
        .json({ ok: false, message: "Token de autenticação ausente." });
    }

    let decoded;
    try {
      decoded = verificarJwtMobile(token);
    } catch {
      return res
        .status(401)
        .json({ ok: false, message: "Sessão expirada. Faça login novamente." });
    }

    if (decoded?.tipo === "ALUNO" && decoded?.aluno_id) {
      req.mobileAuth = {
        tipo: "ALUNO",
        aluno_id: Number(decoded.aluno_id),
        somente_leitura: false,
      };
      return next();
    }

    if (decoded?.tipo === "RESPONSAVEL" && decoded?.responsavel_id) {
      const alunoIdQuery = toInt(req.query?.aluno_id ?? req.body?.aluno_id);
      if (!alunoIdQuery) {
        return res.status(400).json({
          ok: false,
          message:
            "Informe aluno_id para consultar os projetos do estudante vinculado.",
        });
      }

      const [[vinculo]] = await pool.query(
        `SELECT id FROM responsaveis_alunos
          WHERE responsavel_id = ? AND aluno_id = ? AND ativo = 1
          LIMIT 1`,
        [Number(decoded.responsavel_id), alunoIdQuery]
      );
      if (!vinculo) {
        return res.status(403).json({
          ok: false,
          message: "Estudante não vinculado a este responsável.",
        });
      }

      req.mobileAuth = {
        tipo: "RESPONSAVEL",
        responsavel_id: Number(decoded.responsavel_id),
        aluno_id: alunoIdQuery,
        somente_leitura: true,
      };
      return next();
    }

    return res
      .status(403)
      .json({ ok: false, message: "Perfil de token não autorizado." });
  } catch (err) {
    console.error("[app_aluno_projetos] Erro de autenticação:", err);
    return res
      .status(500)
      .json({ ok: false, message: "Erro interno ao validar sessão." });
  }
}

/**
 * Identifica se a turma/série do estudante pertence ao Ensino Médio (1ª, 2ª ou 3ª Série),
 * cobrindo nomenclaturas convencionais, serie_ordem (21..23) e códigos EM_ / EMI_.
 */
function detectarElegibilidadeEnsinoMedio({
  etapa,
  serie,
  turmaNome,
  nomeOficial,
  serieOrdem = null,
}) {
  const txtEtapa = String(etapa || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();
  const txtSerie = String(serie || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();
  const txtTurma = String(turmaNome || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();
  const txtOficial = String(nomeOficial || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();

  const combinado = `${txtEtapa} | ${txtSerie} | ${txtTurma} | ${txtOficial}`;

  const matchCodigoSeedf = combinado.match(/\bEMI?_([123])_/);
  if (matchCodigoSeedf) {
    return {
      elegivel_ensino_medio: true,
      serie_detectada: `${matchCodigoSeedf[1]}ª Série`,
    };
  }

  const sOrd = Number(serieOrdem || 0);
  if (sOrd >= 21 && sOrd <= 23) {
    return {
      elegivel_ensino_medio: true,
      serie_detectada: `${sOrd - 20}ª Série`,
    };
  }

  const mencionaMedio =
    txtEtapa.includes("MEDIO") ||
    combinado.includes("ENSINO MEDIO") ||
    combinado.includes("MEDIO INTEGRAL") ||
    /\b[123]\s*(A|ª|O|º)?\s*SERIE\b/.test(combinado) ||
    /\b[123]\s*(O|º|A|ª)?\s*EM\b/.test(combinado);

  if (!mencionaMedio) {
    return { elegivel_ensino_medio: false, serie_detectada: null };
  }

  const matchNum =
    txtSerie.match(/\b([123])\b/) ||
    txtTurma.match(/(?:^|\D)([123])(?:\D|$)/);
  const num = matchNum ? matchNum[1] : null;

  return {
    elegivel_ensino_medio: true,
    serie_detectada: num ? `${num}ª Série` : null,
  };
}

/**
 * Carrega dados escolares, matrícula regular ativa e regime ('anual' | 'semestral') da turma.
 */
async function carregarContextoEstudante(alunoId, anoLetivo, executor = pool) {
  const [[aluno]] = await executor.query(
    `SELECT a.id, a.codigo, a.estudante AS nome, a.escola_id,
            a.serie AS serie_cadastro, a.turma_id AS turma_cadastro_id
       FROM alunos a
      WHERE a.id = ? AND (a.status = 'ativo' OR a.status IS NULL)
      LIMIT 1`,
    [alunoId]
  );
  if (!aluno) {
    throw falha(404, "Cadastro do estudante não encontrado ou inativo.");
  }

  const [[mat]] = await executor.query(
    `SELECT m.id AS matricula_id, m.turma_id, t.nome AS turma_nome, t.nome_oficial,
            t.turno, t.etapa, t.serie, t.serie_ordem,
            LOWER(COALESCE(t.regime, 'anual')) AS regime
       FROM matriculas m
       JOIN turmas t ON t.id = m.turma_id
      WHERE m.escola_id = ?
        AND m.aluno_id = ?
        AND m.ano_letivo = ?
        AND m.status IN ('ativo', 'matriculado')
      ORDER BY m.id DESC
      LIMIT 1`,
    [aluno.escola_id, aluno.id, anoLetivo]
  );

  let turmaFallback = null;
  if (!mat && aluno.turma_cadastro_id) {
    const [[tf]] = await executor.query(
      `SELECT id AS turma_id, nome AS turma_nome, nome_oficial,
              turno, etapa, serie, serie_ordem,
              LOWER(COALESCE(regime, 'anual')) AS regime
         FROM turmas
        WHERE id = ? AND escola_id = ?
        LIMIT 1`,
      [aluno.turma_cadastro_id, aluno.escola_id]
    );
    turmaFallback = tf || null;
  }

  const turmaRef = mat || turmaFallback || {};
  const modalidade = classificarModalidadeEEtapa({
    etapa: turmaRef.etapa,
    serie: turmaRef.serie || aluno.serie_cadastro,
    nome: turmaRef.turma_nome,
    nome_oficial: turmaRef.nome_oficial,
    serie_ordem: turmaRef.serie_ordem,
  });

  const deteccao = detectarElegibilidadeEnsinoMedio({
    etapa: turmaRef.etapa,
    serie: turmaRef.serie || aluno.serie_cadastro,
    turmaNome: turmaRef.turma_nome,
    nomeOficial: turmaRef.nome_oficial,
    serieOrdem: modalidade.serie_ordem,
  });

  const regimeTurma =
    turmaRef.regime === "semestral"
      ? "semestral"
      : turmaRef.regime === "anual"
      ? "anual"
      : null;

  return {
    id: aluno.id,
    codigo: aluno.codigo,
    nome: aluno.nome,
    escola_id: aluno.escola_id,
    ano_letivo: anoLetivo,
    possui_matricula_regular_ano: Boolean(mat?.matricula_id),
    matricula_id: mat?.matricula_id || null,
    turma_origem_id: turmaRef.turma_id || null,
    turma_origem_nome: turmaRef.turma_nome || aluno.serie_cadastro || "",
    turno: turmaRef.turno || null,
    etapa: turmaRef.etapa || null,
    regime_turma: regimeTurma,
    eh_eja: Boolean(modalidade.isEja),
    eh_tecnico_modular_semestral: Boolean(
      modalidade.isTecnicoModularSemestral
    ),
    serie_detectada: deteccao.serie_detectada,
    elegivel_ensino_medio:
      deteccao.elegivel_ensino_medio || Boolean(modalidade.isEnsinoMedio),
  };
}

/**
 * Resolve o regime efetivo ('ANUAL' | 'SEMESTRAL') aplicável ao estudante no ano letivo:
 *   • EJA e cursos técnicos modulares permanecem SEMESTRAL;
 *   • Ensino Médio Regular sob política `forcar_anual_em_regular` (ex.: PUBLICA_SEEDF >= 2027)
 *     ou turma regular com `regime = 'anual'` opera em regime ANUAL;
 *   • Turma regular com `regime = 'semestral'` opera em SEMESTRAL (salvo se todos os eixos
 *     ativos da escola estiverem configurados como ANUAL).
 */
function resolverRegimeEfetivoEstudante(est, ctxRegime, eixosAtivos = []) {
  if (est.eh_eja || est.eh_tecnico_modular_semestral) {
    return "SEMESTRAL";
  }
  if (ctxRegime?.forcar_anual_em_regular) {
    return "ANUAL";
  }
  if (est.regime_turma === "anual") {
    return "ANUAL";
  }
  if (est.regime_turma === "semestral") {
    if (
      Array.isArray(eixosAtivos) &&
      eixosAtivos.length > 0 &&
      eixosAtivos.every((e) => String(e.regime_oferta).toUpperCase() === "ANUAL")
    ) {
      return "ANUAL";
    }
    return "SEMESTRAL";
  }
  return String(ctxRegime?.regime_oferta || "SEMESTRAL").toUpperCase() ===
    "ANUAL"
    ? "ANUAL"
    : "SEMESTRAL";
}

/**
 * Determina se um projeto específico opera em regime ANUAL ou SEMESTRAL,
 * respeitando `em_projetos.regime_oferta`, `em_projetos.semestre`, `em_eixos.regime_oferta`
 * e o regime efetivo da turma/escola.
 */
function resolverRegimeOfertaProjeto(p, eixoInfo, regimeEfetivoEstudante) {
  const semNum = Number(p?.semestre);
  const regProj = String(p?.regime_oferta || "")
    .trim()
    .toUpperCase();
  const regEixo = String(eixoInfo?.regime_oferta || "")
    .trim()
    .toUpperCase();

  if (semNum === 0 || regProj === "ANUAL") return "ANUAL";
  if (regProj === "SEMESTRAL" || semNum === 2) return "SEMESTRAL";
  if (regEixo === "ANUAL") return "ANUAL";
  if (regEixo === "SEMESTRAL") return "SEMESTRAL";
  return String(regimeEfetivoEstudante || "SEMESTRAL").toUpperCase() === "ANUAL"
    ? "ANUAL"
    : "SEMESTRAL";
}

function turnosCompativeis(turnoEstudante, turnoProjeto) {
  if (!turnoEstudante || !turnoProjeto) return true;
  const te = String(turnoEstudante).trim().toLowerCase();
  const tp = String(turnoProjeto).trim().toLowerCase();
  if (te === "integral" || tp === "integral") return true;
  return te === tp;
}

// ===========================================================================
// Handler: GET /
// Lista inscrições atuais do estudante + vitrine de projetos disponíveis
// ===========================================================================
async function handleListarProjetosAluno(req, res) {
  try {
    const {
      aluno_id: alunoId,
      tipo: perfilToken,
      somente_leitura,
    } = req.mobileAuth;

    const anoLetivo = await resolverAnoLetivoEstudante(
      alunoId,
      req.query.ano_letivo,
      pool
    );
    const semestreFiltro =
      req.query.semestre !== undefined &&
      req.query.semestre !== "" &&
      req.query.semestre !== "TODOS"
        ? toInt(req.query.semestre, null)
        : null;

    const est = await carregarContextoEstudante(alunoId, anoLetivo);
    const ctxRegime = await resolverContextoRegimeProjetos(
      est.escola_id,
      anoLetivo,
      pool
    );

    const regimePreliminar = resolverRegimeEfetivoEstudante(est, ctxRegime);
    const eixosEscola = await obterEixosEscola(est.escola_id, pool, {
      anoLetivo,
      regimeOferta: regimePreliminar,
    });
    const eixosMap = new Map(eixosEscola.map((e) => [e.codigo, e]));
    const eixosAtivos = eixosEscola.filter((e) => e.ativo === true);
    const eixosAtivosSet = new Set(eixosAtivos.map((e) => e.codigo));

    const regimeEfetivoEstudante = resolverRegimeEfetivoEstudante(
      est,
      ctxRegime,
      eixosAtivos
    );
    const ehRegimeAnual = regimeEfetivoEstudante === "ANUAL";
    const semestreSugerido = ehRegimeAnual
      ? 0
      : await resolverSemestreVigenteCalendario(est.escola_id, anoLetivo, pool);

    // 1. Busca todas as inscrições ativas do estudante em projetos neste ano letivo
    const [inscricoesRows] = await pool.query(
      `SELECT
         aa.id AS vinculo_id,
         aa.agrupamento_id,
         aa.entrada_em,
         g.nome AS turma_nome,
         g.apelido_turma,
         g.turno,
         g.semestre,
         g.capacidade,
         g.projeto_id,
         p.nome AS projeto_nome,
         p.categoria,
         p.regime_oferta AS projeto_regime_oferta,
         p.abreviatura,
         p.sinopse,
         p.professor_idealizador,
         p.carga_semanal,
         p.inscricao_aberta,
         COALESCE(p.ativo_mobile, 1) AS ativo_mobile,
         p.status AS projeto_status
       FROM agrupamento_alunos aa
       JOIN agrupamentos g ON g.id = aa.agrupamento_id
       JOIN em_projetos p ON p.id = g.projeto_id
       WHERE aa.escola_id = ?
         AND aa.aluno_id = ?
         AND aa.status = 'ativo'
         AND g.ano_letivo = ?
       ORDER BY g.semestre ASC, p.nome ASC`,
      [est.escola_id, est.id, anoLetivo]
    );

    const minhasInscricoes = inscricoesRows.map((r) => {
      const catInfo =
        eixosMap.get(r.categoria) ||
        CATEGORIAS_EM[r.categoria] ||
        CATEGORIAS_EM.PROJETO;
      const eixoEstaAtivo = eixosAtivosSet.has(r.categoria);
      const regOfertaInsc = resolverRegimeOfertaProjeto(
        { semestre: r.semestre, regime_oferta: r.projeto_regime_oferta },
        catInfo,
        regimeEfetivoEstudante
      );
      return {
        vinculo_id: r.vinculo_id,
        projeto_id: r.projeto_id,
        projeto_nome: r.projeto_nome,
        abreviatura: r.abreviatura,
        categoria: r.categoria,
        categoria_info: catInfo,
        regime_oferta: regOfertaInsc,
        eh_anual: regOfertaInsc === "ANUAL",
        sinopse: r.sinopse || "",
        professor_idealizador: r.professor_idealizador || "",
        carga_semanal: Number(r.carga_semanal || 2),
        semestre: Number(r.semestre),
        turno: r.turno,
        agrupamento_id: r.agrupamento_id,
        apelido_turma: r.apelido_turma || r.turma_nome,
        turma_nome: r.turma_nome,
        entrada_em: r.entrada_em,
        pode_cancelar_ou_trocar:
          !somente_leitura &&
          eixoEstaAtivo &&
          Number(r.ativo_mobile) === 1 &&
          Number(r.inscricao_aberta) === 1 &&
          r.projeto_status === "ABERTO",
      };
    });

    if (minhasInscricoes.length > 0) {
      est.elegivel_ensino_medio = true;
    }

    const formatarCardsMobile = (listaProjetosDisp = []) =>
      eixosAtivos.map((e) => {
        const qtdDisp = listaProjetosDisp.filter(
          (p) =>
            p.categoria === e.codigo &&
            Array.isArray(p.turmas) &&
            p.turmas.length > 0
        ).length;
        const regEixo =
          String(e.regime_oferta || regimeEfetivoEstudante).toUpperCase() ===
          "ANUAL"
            ? "ANUAL"
            : "SEMESTRAL";
        return {
          id: e.card_id_mobile,
          codigo: e.codigo,
          label: e.label_mobile || e.sigla,
          sigla: e.sigla,
          titulo: e.titulo,
          subtitulo: e.subtitulo,
          descricao_curta: e.descricao_curta,
          regime_oferta: regEixo,
          eh_anual: regEixo === "ANUAL",
          icon: e.icone_mobile || "school-outline",
          icone_emoji: e.icone_emoji,
          cor_tema: e.cor_tema,
          ativo: true,
          padrao_sistema: e.padrao_sistema,
          ordem: e.ordem,
          total_projetos_disponiveis: qtdDisp,
        };
      });

    // 2. Se não for Ensino Médio e não tiver inscrição, retorna vitrine vazia limpa
    if (!est.elegivel_ensino_medio) {
      return res.json({
        ok: true,
        ano_letivo: anoLetivo,
        regime: ehRegimeAnual ? "anual" : "semestral",
        regime_oferta: regimeEfetivoEstudante,
        perfil_token: perfilToken,
        somente_leitura,
        exibir_card_mobile: false,
        semestre_sugerido: semestreSugerido,
        estudante: est,
        cards_mobile: [],
        categorias_catalogo: [],
        minhas_inscricoes: [],
        projetos_disponiveis: [],
      });
    }

    // 3. Busca todos os projetos abertos e ativos no mobile da escola no ano letivo
    const [projetosRows] = await pool.query(
      `SELECT p.*
         FROM em_projetos p
        WHERE p.escola_id = ?
          AND p.ano_letivo = ?
          AND p.status = 'ABERTO'
          AND COALESCE(p.ativo_mobile, 1) = 1
        ORDER BY p.semestre ASC, p.categoria ASC, p.nome ASC`,
      [est.escola_id, anoLetivo]
    );

    const projetosInscritosSet = new Set(
      minhasInscricoes.map((i) => i.projeto_id)
    );
    const mapaMinhaPorProjeto = new Map(
      minhasInscricoes.map((m) => [m.projeto_id, m])
    );

    // 4. Filtra projetos elegíveis respeitando regime ANUAL (semestre IN (0, 1) o ano todo) vs SEMESTRAL
    const projetosElegiveisRows = projetosRows.filter((p) => {
      if (!eixosAtivosSet.has(p.categoria)) return false;

      const eixoInfo = eixosMap.get(p.categoria);
      const regimeProj = resolverRegimeOfertaProjeto(
        p,
        eixoInfo,
        regimeEfetivoEstudante
      );
      const projEhAnual = regimeProj === "ANUAL";
      const semProj = Number(p.semestre);
      const jaInscritoNeste = projetosInscritosSet.has(p.id);

      if (!jaInscritoNeste) {
        if (projEhAnual) {
          // Projetos anuais (semestre 0 ou 1) valem durante os 12 meses do ano letivo,
          // independentemente de o mês corrente ser >= 7 ou de semestreFiltro === 2
          if (![0, 1].includes(semProj)) return false;
        } else if (semestreFiltro !== null && [0, 1, 2].includes(semestreFiltro)) {
          if (semestreFiltro === 0) return false;
          if (semProj !== semestreFiltro && semProj !== 0) return false;
        }
      }

      if (jaInscritoNeste) return true;
      if (!turnosCompativeis(est.turno, p.turno)) return false;
      const seriesProj = parseSeriesJson(p.series_json);
      if (est.serie_detectada && seriesProj.length > 0) {
        if (!seriesProj.includes(est.serie_detectada)) return false;
      }
      return true;
    });

    let projetosDisponiveis = [];
    if (projetosElegiveisRows.length > 0) {
      const projIds = projetosElegiveisRows.map((p) => p.id);
      const [turmasRows] = await pool.query(
        `SELECT
           g.id,
           g.projeto_id,
           g.nome,
           g.apelido_turma,
           g.turno,
           g.semestre,
           g.capacidade,
           g.status,
           (SELECT COUNT(*)
              FROM agrupamento_alunos aa
             WHERE aa.agrupamento_id = g.id AND aa.status = 'ativo') AS matriculados
         FROM agrupamentos g
         WHERE g.escola_id = ?
           AND g.ano_letivo = ?
           AND g.projeto_id IN (?)
         ORDER BY g.id ASC`,
        [est.escola_id, anoLetivo, projIds]
      );

      const agrIds = turmasRows.map((t) => t.id);
      const profsMap = new Map();
      if (agrIds.length > 0) {
        const [modRows] = await pool.query(
          `SELECT m.agrupamento_id, p.nome AS professor_nome
             FROM agrupamento_modulacao m
             JOIN professores p ON p.id = m.professor_id
            WHERE m.escola_id = ? AND m.agrupamento_id IN (?)
            ORDER BY p.nome ASC`,
          [est.escola_id, agrIds]
        );
        for (const mr of modRows) {
          const list = profsMap.get(mr.agrupamento_id) || [];
          list.push(mr.professor_nome);
          profsMap.set(mr.agrupamento_id, list);
        }
      }

      const regimePorProjetoId = new Map(
        projetosElegiveisRows.map((p) => [
          p.id,
          resolverRegimeOfertaProjeto(
            p,
            eixosMap.get(p.categoria),
            regimeEfetivoEstudante
          ),
        ])
      );

      const turmasPorProj = new Map();
      for (const t of turmasRows) {
        const regProj = regimePorProjetoId.get(t.projeto_id) || "SEMESTRAL";
        const projEhAnual = regProj === "ANUAL";
        const minha = mapaMinhaPorProjeto.get(t.projeto_id) || null;
        const ehMinhaTurma =
          minha && Number(minha.agrupamento_id) === Number(t.id);

        if (
          !ehMinhaTurma &&
          t.status &&
          String(t.status).toUpperCase() !== "ABERTO"
        ) {
          continue;
        }

        const semAgr = Number(t.semestre);
        if (!ehMinhaTurma) {
          if (projEhAnual) {
            // Agrupamentos anuais (semestre IN (0, 1)) permanecem vigentes no ano inteiro (mesmo após julho)
            if (![0, 1].includes(semAgr)) continue;
          } else if (
            semestreFiltro !== null &&
            [1, 2].includes(semestreFiltro) &&
            semAgr !== semestreFiltro &&
            semAgr !== 0
          ) {
            continue;
          }
        }

        const cap = t.capacidade !== null ? Number(t.capacidade) : null;
        const mat = Number(t.matriculados || 0);
        const vagasRestantes = cap !== null ? Math.max(0, cap - mat) : null;
        const list = turmasPorProj.get(t.projeto_id) || [];
        const idx = list.length + 1;
        list.push({
          id: t.id,
          apelido_turma:
            t.apelido_turma || `Turma ${String(idx).padStart(2, "0")}`,
          nome: t.nome,
          turno: t.turno,
          semestre: semAgr,
          regime_oferta: regProj,
          eh_anual: projEhAnual,
          capacidade: cap,
          matriculados: mat,
          vagas_restantes: vagasRestantes,
          lotada: cap !== null && mat >= cap,
          status: t.status,
          professores: profsMap.get(t.id) || [],
        });
        turmasPorProj.set(t.projeto_id, list);
      }

      projetosDisponiveis = projetosElegiveisRows.map((p) => {
        const turmas = turmasPorProj.get(p.id) || [];
        const vagasTotais = turmas.reduce(
          (acc, t) => acc + Number(t.capacidade || 0),
          0
        );
        const matriculadosTotal = turmas.reduce(
          (acc, t) => acc + Number(t.matriculados || 0),
          0
        );
        const vagasRestantesTotal = Math.max(
          0,
          vagasTotais - matriculadosTotal
        );
        const minha = mapaMinhaPorProjeto.get(p.id) || null;
        const regProj = regimePorProjetoId.get(p.id) || "SEMESTRAL";

        return {
          id: p.id,
          categoria: p.categoria,
          categoria_info:
            eixosMap.get(p.categoria) ||
            CATEGORIAS_EM[p.categoria] ||
            CATEGORIAS_EM.PROJETO,
          regime_oferta: regProj,
          eh_anual: regProj === "ANUAL",
          nome: p.nome,
          abreviatura: p.abreviatura,
          sinopse: p.sinopse || "",
          professor_idealizador: p.professor_idealizador || "",
          turno: p.turno,
          semestre: Number(p.semestre),
          series: parseSeriesJson(p.series_json),
          carga_semanal: Number(p.carga_semanal || 2),
          inscricao_aberta: Number(p.inscricao_aberta) === 1,
          ja_inscrito: Boolean(minha),
          minha_turma_id: minha?.agrupamento_id || null,
          minha_turma_apelido: minha?.apelido_turma || null,
          resumo_vagas: {
            total_turmas: turmas.length,
            vagas_totais: vagasTotais,
            matriculados: matriculadosTotal,
            vagas_restantes: vagasRestantesTotal,
            lotado: vagasTotais > 0 && vagasRestantesTotal === 0,
          },
          turmas,
        };
      });
    }

    const cardsMobile = formatarCardsMobile(projetosDisponiveis);

    return res.json({
      ok: true,
      ano_letivo: anoLetivo,
      regime: ehRegimeAnual ? "anual" : "semestral",
      regime_oferta: regimeEfetivoEstudante,
      perfil_token: perfilToken,
      somente_leitura,
      exibir_card_mobile:
        est.elegivel_ensino_medio &&
        (cardsMobile.length > 0 || minhasInscricoes.length > 0),
      semestre_sugerido: semestreSugerido,
      estudante: est,
      cards_mobile: cardsMobile,
      categorias_catalogo: cardsMobile,
      minhas_inscricoes: minhasInscricoes,
      projetos_disponiveis: projetosDisponiveis,
    });
  } catch (err) {
    if (err?.status) {
      return res
        .status(err.status)
        .json({ ok: false, message: err.message, ...err.extra });
    }
    console.error("[app_aluno_projetos] Erro no GET /:", err);
    return res
      .status(500)
      .json({ ok: false, message: "Erro ao carregar projetos disponíveis." });
  }
}

// ===========================================================================
// Handler: POST /inscrever
// Estudante escolhe a turma de um projeto (com lock pessimista anti-overbooking)
// ===========================================================================
async function handleInscreverAlunoProjeto(req, res) {
  let conn = null;
  let inTransaction = false;
  try {
    if (req.mobileAuth?.tipo !== "ALUNO") {
      throw falha(
        403,
        "A escolha e confirmação de matrícula no projeto deve ser realizada pelo perfil do Estudante."
      );
    }

    const alunoId = req.mobileAuth.aluno_id;
    const agrupamentoId = toInt(req.body?.agrupamento_id);
    if (!agrupamentoId) {
      throw falha(
        400,
        "Selecione a turma do projeto em que deseja se inscrever."
      );
    }

    conn = await pool.getConnection();
    await conn.beginTransaction();
    inTransaction = true;

    // 1. Carrega e trava a linha da turma (`FOR UPDATE`) + dados do projeto
    const [[alvo]] = await conn.query(
      `SELECT
         g.id AS agrupamento_id,
         g.escola_id,
         g.ano_letivo,
         g.semestre,
         g.turno,
         g.nome AS turma_nome,
         g.apelido_turma,
         g.capacidade,
         g.status AS turma_status,
         g.projeto_id,
         p.categoria AS projeto_categoria,
         p.nome AS projeto_nome,
         p.series_json,
         p.inscricao_aberta,
         COALESCE(p.ativo_mobile, 1) AS projeto_ativo_mobile,
         p.status AS projeto_status
       FROM agrupamentos g
       JOIN em_projetos p ON p.id = g.projeto_id
       WHERE g.id = ?
       FOR UPDATE`,
      [agrupamentoId]
    );

    if (!alvo) {
      throw falha(404, "Turma de projeto não encontrada.");
    }

    // 2. Verifica contexto do estudante na mesma escola e ano letivo
    const est = await carregarContextoEstudante(
      alunoId,
      Number(alvo.ano_letivo),
      conn
    );
    if (est.escola_id !== alvo.escola_id) {
      throw falha(403, "Este projeto pertence a outra unidade escolar.");
    }
    if (!est.possui_matricula_regular_ano || !est.matricula_id) {
      throw falha(
        409,
        "Sua matrícula regular no ano letivo atual ainda não consta ativa na Secretaria."
      );
    }

    // Verifica se o Eixo e o Projeto estão ATIVOS no Educa Mobile
    const eixosEscolaInscricao = await obterEixosEscola(alvo.escola_id, conn, {
      anoLetivo: Number(alvo.ano_letivo),
    });
    const eixoDoProjeto = eixosEscolaInscricao.find(
      (e) => e.codigo === alvo.projeto_categoria
    );
    if (!eixoDoProjeto || !eixoDoProjeto.ativo) {
      throw falha(
        403,
        "Este eixo curricular está desativado pela gestão escolar no aplicativo."
      );
    }
    if (Number(alvo.projeto_ativo_mobile) !== 1) {
      throw falha(
        403,
        "Este projeto está desativado pela Secretaria Escolar no aplicativo."
      );
    }
    if (alvo.projeto_status !== "ABERTO" || alvo.turma_status !== "ABERTO") {
      throw falha(
        409,
        "Este projeto ou turma não está aberto para matrículas."
      );
    }
    if (Number(alvo.inscricao_aberta) !== 1) {
      throw falha(
        403,
        "O período de escolha pelos estudantes para este projeto está encerrado pela Secretaria."
      );
    }

    // 3. Verifica compatibilidade de Turno e Série do Ensino Médio
    if (!turnosCompativeis(est.turno, alvo.turno)) {
      throw falha(
        403,
        `Este projeto é ofertado no turno ${alvo.turno}, incompatível com o seu turno (${est.turno}).`
      );
    }
    const seriesPermitidas = parseSeriesJson(alvo.series_json);
    if (est.serie_detectada && seriesPermitidas.length > 0) {
      if (!seriesPermitidas.includes(est.serie_detectada)) {
        throw falha(
          403,
          `Este projeto é destinado a: ${seriesPermitidas.join(
            ", "
          )} (sua série atual: ${est.serie_detectada}).`
        );
      }
    }

    // 4. Verifica se o estudante já está inscrito neste mesmo projeto
    const [jaNoProjeto] = await conn.query(
      `SELECT aa.id, aa.agrupamento_id, g.apelido_turma
         FROM agrupamento_alunos aa
         JOIN agrupamentos g ON g.id = aa.agrupamento_id
        WHERE aa.escola_id = ?
          AND aa.aluno_id = ?
          AND aa.status = 'ativo'
          AND g.projeto_id = ?
        FOR UPDATE`,
      [est.escola_id, est.id, alvo.projeto_id]
    );

    const mesmaTurma = jaNoProjeto.find(
      (r) => r.agrupamento_id === alvo.agrupamento_id
    );
    if (mesmaTurma) {
      await conn.commit();
      inTransaction = false;
      return res.json({
        ok: true,
        ja_inscrito: true,
        message: `Você já está matriculado(a) na ${
          alvo.apelido_turma || alvo.turma_nome
        } de "${alvo.projeto_nome}".`,
      });
    }

    // 5. Verifica vagas restantes na turma de destino
    const [[{ ocupadas }]] = await conn.query(
      `SELECT COUNT(*) AS ocupadas
         FROM agrupamento_alunos
        WHERE escola_id = ? AND agrupamento_id = ? AND status = 'ativo'`,
      [est.escola_id, alvo.agrupamento_id]
    );

    if (
      alvo.capacidade !== null &&
      Number(ocupadas) >= Number(alvo.capacidade)
    ) {
      throw falha(
        409,
        `A ${
          alvo.apelido_turma || alvo.turma_nome
        } acabou de atingir a lotação máxima (${
          alvo.capacidade
        } vagas). Selecione outra turma com vagas disponíveis.`,
        { lotada: true, vagas_restantes: 0 }
      );
    }

    let trocouDeTurma = false;
    if (jaNoProjeto.length > 0) {
      trocouDeTurma = true;
      const idsAntigos = jaNoProjeto.map((r) => r.id);
      await conn.query(
        `UPDATE agrupamento_alunos
            SET status = 'inativo', saida_em = CURDATE()
          WHERE escola_id = ? AND id IN (?)`,
        [est.escola_id, idsAntigos]
      );
    }

    // 6. Efetiva matrícula do estudante na turma escolhida
    const hojeIso = hojeBrasilIso();
    await conn.query(
      `INSERT INTO agrupamento_alunos
         (escola_id, agrupamento_id, aluno_id, matricula_id, turma_origem_id, status, entrada_em)
       VALUES (?, ?, ?, ?, ?, 'ativo', ?)
       ON DUPLICATE KEY UPDATE
         status = 'ativo',
         saida_em = NULL,
         matricula_id = VALUES(matricula_id),
         turma_origem_id = VALUES(turma_origem_id),
         entrada_em = CURDATE()`,
      [
        est.escola_id,
        alvo.agrupamento_id,
        est.id,
        est.matricula_id,
        est.turma_origem_id,
        hojeIso,
      ]
    );

    await conn.commit();
    inTransaction = false;

    const novoOcupadas = Number(ocupadas) + 1;
    const vagasRestantes =
      alvo.capacidade !== null
        ? Math.max(0, Number(alvo.capacidade) - novoOcupadas)
        : null;

    return res.status(201).json({
      ok: true,
      trocou_de_turma: trocouDeTurma,
      message: trocouDeTurma
        ? `Turma alterada com sucesso para ${
            alvo.apelido_turma || alvo.turma_nome
          } em "${alvo.projeto_nome}"!`
        : `Inscrição confirmada na ${
            alvo.apelido_turma || alvo.turma_nome
          } do projeto "${alvo.projeto_nome}"!`,
      inscricao: {
        projeto_id: alvo.projeto_id,
        projeto_nome: alvo.projeto_nome,
        agrupamento_id: alvo.agrupamento_id,
        apelido_turma: alvo.apelido_turma || alvo.turma_nome,
        vagas_restantes: vagasRestantes,
      },
    });
  } catch (err) {
    if (inTransaction && conn) {
      await conn.rollback().catch(() => {});
    }
    if (err?.status) {
      return res
        .status(err.status)
        .json({ ok: false, message: err.message, ...err.extra });
    }
    console.error("[app_aluno_projetos] Erro no POST /inscrever:", err);
    return res.status(500).json({
      ok: false,
      message: "Não foi possível concluir sua inscrição.",
    });
  } finally {
    if (conn) conn.release();
  }
}

// ===========================================================================
// Handler: POST /cancelar
// Permite ao estudante cancelar sua inscrição enquanto `inscricao_aberta = 1`
// ===========================================================================
async function handleCancelarInscricaoProjeto(req, res) {
  let conn = null;
  let inTransaction = false;
  try {
    if (req.mobileAuth?.tipo !== "ALUNO") {
      throw falha(
        403,
        "Apenas o estudante pode cancelar sua escolha pelo aplicativo."
      );
    }

    const alunoId = req.mobileAuth.aluno_id;
    const agrupamentoId = toInt(req.body?.agrupamento_id);
    if (!agrupamentoId) {
      throw falha(400, "Informe agrupamento_id para cancelar a inscrição.");
    }

    conn = await pool.getConnection();
    await conn.beginTransaction();
    inTransaction = true;

    const [[vinculo]] = await conn.query(
      `SELECT
         aa.id,
         aa.escola_id,
         g.apelido_turma,
         g.nome AS turma_nome,
         p.nome AS projeto_nome,
         p.inscricao_aberta,
         p.status AS projeto_status
       FROM agrupamento_alunos aa
       JOIN agrupamentos g ON g.id = aa.agrupamento_id
       JOIN em_projetos p ON p.id = g.projeto_id
       WHERE aa.aluno_id = ?
         AND aa.agrupamento_id = ?
         AND aa.status = 'ativo'
       FOR UPDATE`,
      [alunoId, agrupamentoId]
    );

    if (!vinculo) {
      throw falha(404, "Você não possui inscrição ativa nesta turma.");
    }

    if (
      Number(vinculo.inscricao_aberta) !== 1 ||
      vinculo.projeto_status !== "ABERTO"
    ) {
      throw falha(
        403,
        "O prazo de alteração pelo aplicativo foi encerrado pela Secretaria. Procure a Secretaria Escolar caso precise de remanejamento."
      );
    }

    await conn.query(
      `UPDATE agrupamento_alunos
          SET status = 'inativo', saida_em = CURDATE()
        WHERE id = ? AND escola_id = ?`,
      [vinculo.id, vinculo.escola_id]
    );

    await conn.commit();
    inTransaction = false;

    return res.json({
      ok: true,
      message: `Sua inscrição em "${vinculo.projeto_nome}" (${
        vinculo.apelido_turma || vinculo.turma_nome
      }) foi cancelada.`,
    });
  } catch (err) {
    if (inTransaction && conn) {
      await conn.rollback().catch(() => {});
    }
    if (err?.status) {
      return res
        .status(err.status)
        .json({ ok: false, message: err.message, ...err.extra });
    }
    console.error("[app_aluno_projetos] Erro no POST /cancelar:", err);
    return res
      .status(500)
      .json({ ok: false, message: "Não foi possível cancelar a inscrição." });
  } finally {
    if (conn) conn.release();
  }
}

router.get("/", autenticarMobileProjetos, handleListarProjetosAluno);
router.post("/inscrever", autenticarMobileProjetos, handleInscreverAlunoProjeto);
router.post("/cancelar", autenticarMobileProjetos, handleCancelarInscricaoProjeto);

export function mountAppAlunoProjetosToApp(
  app,
  basePath = "/api/app-pais/aluno/projetos"
) {
  app.get(basePath, autenticarMobileProjetos, handleListarProjetosAluno);
  app.post(
    `${basePath}/inscrever`,
    autenticarMobileProjetos,
    handleInscreverAlunoProjeto
  );
  app.post(
    `${basePath}/cancelar`,
    autenticarMobileProjetos,
    handleCancelarInscricaoProjeto
  );
}

export default router;
