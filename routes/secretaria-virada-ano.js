// routes/secretaria-virada-ano.js
// ============================================================================
// Assistente de Virada de Ano Letivo (Clonagem Estrutural Orientada a Políticas)
//  - GET  /api/secretaria/virada-ano/preview?ano_origem=2026&ano_destino=2027
//  - POST /api/secretaria/virada-ano/executar
// ============================================================================
// Clona de forma transacional, multi-tenant e 100% idempotente:
//  1) Turmas Regulares (turmas + etapa_id + serie_ordem + política temporal)
//  2) Cargas Horárias por Turma/Semestre (turma_cargas — unificando semestres 1+2 -> 1
//     nas turmas que transitam de semestral para anual, preservando 100% das disciplinas)
//  3) Turmas de Agrupamento / Eletivas / Itinerários + Componentes + Turmas-Polo (sem alunos)
//  4) Vínculos Docentes de Professores Ativos (professor_vinculos) [opcional, com anualização]
//  5) Configuração de Grade e Malha Temporal (escola_configuracao_grade,
//     grade_base e governanca_ano_letivo_horarios)
// Jamais copia alunos, matrículas, notas, faltas ou planos avaliativos.
// ============================================================================

import express from "express";
import pool from "../db.js";
import {
  ensureOnda1Schema2027,
  normalizarAnoLetivoParam,
  resolverEtapaIdESerieOrdem,
} from "../services/onda1Fundacao2027Service.js";
import {
  resolverPoliticaSecretariaEscola,
  avaliarRegimeTurmaPorPolitica,
  classificarModalidadeEEtapa,
  consolidarCargasSemestraisParaAnual,
  auditarConformidadeBnccEnsinoMedio,
} from "../services/politicaSecretariaService.js";
import { reconciliarCargasEModulacaoAnuais } from "../utils/reconciliarCargasAnuaisHelper.js";
import { getAnoLetivoAtual } from "../utils/vigenciaHorariosHelper.js";

const router = express.Router();

const PERFIS_GESTAO = new Set([
  "diretor",
  "direcao",
  "vice_diretor",
  "secretaria",
  "secretario",
  "coordenacao",
  "coordenador",
  "admin",
  "administrador",
  "super_admin",
  "admin_global",
]);

function exigirEscolaEGestao(req, res, next) {
  const escolaId = Number(req.user?.escola_id || 0);
  if (!escolaId) {
    return res
      .status(403)
      .json({ ok: false, message: "Acesso negado: unidade escolar não identificada." });
  }
  const perfil = String(req.user?.perfil || "").toLowerCase().trim();
  if (!PERFIS_GESTAO.has(perfil)) {
    return res.status(403).json({
      ok: false,
      message: "Acesso restrito à Direção, Coordenação ou Secretaria Escolar.",
    });
  }
  req.escolaId = escolaId;
  return next();
}

function chaveTurma(nome, turno) {
  return `${String(nome || "").trim().toLowerCase()}|${String(turno || "").trim().toLowerCase()}`;
}

function chaveAgrupamento(nome, turno, semestre) {
  const sem = Number(semestre ?? 0) || 0;
  return `${String(nome || "").trim().toLowerCase()}|${String(turno || "").trim().toLowerCase()}|${sem}`;
}

function chaveVinculo(professorId, disciplinaId, turno, semestre) {
  const sem = Number(semestre ?? 0) || 0;
  return `${Number(professorId)}|${Number(disciplinaId)}|${String(turno || "").trim().toLowerCase()}|${sem}`;
}

function parseJsonSafe(raw, fallback = null) {
  if (raw == null) return fallback;
  if (typeof raw === "object" && !Buffer.isBuffer(raw)) return raw;
  try {
    const s = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
}

async function tabelaExiste(executor, tableName) {
  const [rows] = await executor.query(
    `SELECT 1
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
      LIMIT 1`,
    [tableName]
  );
  return rows.length > 0;
}

/**
 * Determina se um agrupamento pertence à EJA ou a um turno estritamente semestral no destino,
 * preservando sua semestralidade (1 e 2) mesmo quando o Ensino Médio Regular é anualizado.
 */
function agrupamentoPermaneceSemestral({
  agrupamento,
  etapasEjaIdsSet,
  turnosComTurmaAnualSet,
  turnosComTurmaSemestralSet,
}) {
  if (agrupamento?.etapa_id && etapasEjaIdsSet.has(Number(agrupamento.etapa_id))) {
    return true;
  }
  const classifNome = classificarModalidadeEEtapa({
    nome: agrupamento?.nome || "",
    etapa: agrupamento?.etapa_nome || "",
  });
  if (classifNome.isEja || classifNome.isTecnicoModularSemestral) {
    return true;
  }
  const turnoKey = String(agrupamento?.turno || "").trim().toLowerCase();
  if (
    turnoKey &&
    turnosComTurmaSemestralSet.has(turnoKey) &&
    !turnosComTurmaAnualSet.has(turnoKey)
  ) {
    return true;
  }
  return false;
}

/**
 * Consolida vínculos docentes por `(professor_id, disciplina_id, turno, semestre_efetivo)`:
 * - Nos turnos anualizados (sem turmas semestrais remanescentes no ano_destino),
 *   unifica `semestre = 1` e `semestre = 2` em `semestre = 0` (ANUAL) usando `MAX(aulas)`
 *   para evitar duplicar a carga semanal do professor.
 * - Nos turnos que mantêm turmas semestrais (ex.: EJA Noturno), preserva `semestre = 1/2`.
 */
function planejarVinculosDocentesDestino({
  vincOrigem = [],
  anualizarAtivo = false,
  turnosComTurmaSemestralSet = new Set(),
}) {
  const consolidadoMap = new Map();
  let convertidosParaAnual = 0;

  for (const vo of vincOrigem || []) {
    const profId = Number(vo.professor_id);
    const discId = Number(vo.disciplina_id);
    const turnoRaw = String(vo.turno || "").trim();
    const turnoKey = turnoRaw.toLowerCase();
    const semOrig = Number(vo.semestre ?? 0) || 0;
    const aulasNum = Math.max(0, Number(vo.aulas) || 0);

    const deveAnualizarTurno =
      anualizarAtivo && semOrig > 0 && !turnosComTurmaSemestralSet.has(turnoKey);
    const semDestino = deveAnualizarTurno ? 0 : semOrig;
    if (deveAnualizarTurno) convertidosParaAnual++;

    const vk = chaveVinculo(profId, discId, turnoRaw, semDestino);
    const prev = consolidadoMap.get(vk);
    if (!prev) {
      consolidadoMap.set(vk, {
        professor_id: profId,
        disciplina_id: discId,
        turno: turnoRaw,
        semestre: semDestino,
        aulas: aulasNum,
      });
    } else {
      // Se havia vínculo em sem=1 (ex.: 20h) e sem=2 (ex.: 20h), a carga semanal real é MAX(20, 20) = 20h
      prev.aulas = Math.max(prev.aulas, aulasNum);
    }
  }

  return {
    itens: Array.from(consolidadoMap.values()),
    vinculos_anualizados_origem: convertidosParaAnual,
  };
}

// ----------------------------------------------------------------------------
// GET /api/secretaria/virada-ano/preview?ano_origem=2026&ano_destino=2027
// ----------------------------------------------------------------------------
router.get("/preview", exigirEscolaEGestao, async (req, res) => {
  try {
    await ensureOnda1Schema2027(pool);
    const escolaId = req.escolaId;
    const anoPadrao = getAnoLetivoAtual();
    const anoOrigem = normalizarAnoLetivoParam(req.query.ano_origem, anoPadrao);
    const anoDestino = normalizarAnoLetivoParam(req.query.ano_destino, anoOrigem + 1);

    if (anoOrigem === anoDestino) {
      return res.status(400).json({
        ok: false,
        message: "O ano de origem e o ano de destino devem ser diferentes.",
      });
    }

    const politica = await resolverPoliticaSecretariaEscola(pool, escolaId, anoDestino);
    const anualizarOfertasEm = Boolean(politica?.em_regular?.forcar_anual);

    const [[turmasOrigem], [turmasDestino], [etapasRows]] = await Promise.all([
      pool.query(
        `SELECT id, nome, nome_oficial, turno, etapa, etapa_id, serie, serie_ordem,
                COALESCE(regime, 'anual') AS regime
           FROM turmas
          WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?
          ORDER BY COALESCE(serie_ordem, 99), nome`,
        [escolaId, anoOrigem]
      ),
      pool.query(
        `SELECT id, nome, turno, COALESCE(regime, 'anual') AS regime
           FROM turmas
          WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?`,
        [escolaId, anoDestino]
      ),
      pool
        .query(`SELECT id, nome, sigla FROM etapas WHERE escola_id = ?`, [escolaId])
        .catch(() => [[]]),
    ]);

    const etapasEjaIdsSet = new Set(
      (etapasRows || [])
        .filter((e) => classificarModalidadeEEtapa({ etapa: e.nome || e.sigla || "" }).isEja)
        .map((e) => Number(e.id))
    );

    const turmasDestMap = new Map();
    for (const td of turmasDestino || []) {
      turmasDestMap.set(chaveTurma(td.nome, td.turno), td);
    }

    // Carrega todas as cargas de origem para simular a unificação semestral -> anual e validar BNCC
    const origemIds = (turmasOrigem || []).map((t) => Number(t.id)).filter(Boolean);
    const [cargasOrigemRows] = origemIds.length
      ? await pool.query(
          `SELECT tc.turma_id,
                  tc.disciplina_id,
                  COALESCE(tc.semestre, 1) AS semestre,
                  tc.carga,
                  d.nome AS disciplina_nome,
                  d.nome_oficial,
                  d.codigo_canonico,
                  d.tipo,
                  d.modo_oferta
             FROM turma_cargas tc
             JOIN disciplinas d ON d.id = tc.disciplina_id AND d.escola_id = tc.escola_id
            WHERE tc.escola_id = ? AND tc.turma_id IN (?)`,
          [escolaId, origemIds]
        )
      : [[]];

    const cargasPorTurmaOrigem = new Map();
    for (const c of cargasOrigemRows || []) {
      const tid = Number(c.turma_id);
      if (!cargasPorTurmaOrigem.has(tid)) cargasPorTurmaOrigem.set(tid, []);
      cargasPorTurmaOrigem.get(tid).push(c);
    }

    let turmasNovasCount = 0;
    let turmasJaExistentesCount = 0;
    const porTurno = {};
    const turnosComTurmaAnualSet = new Set();
    const turnosComTurmaSemestralSet = new Set();
    const turmasConvertidasAnualRevisar = [];
    const turmasEmRegularParaAuditoria = [];
    const cargasProjetadasDestinoMap = new Map();

    for (const to of turmasOrigem || []) {
      const k = chaveTurma(to.nome, to.turno);
      const turnoLabel = String(to.turno || "Sem turno").trim();
      const turnoKey = turnoLabel.toLowerCase();
      porTurno[turnoLabel] = (porTurno[turnoLabel] || 0) + 1;

      const destExist = turmasDestMap.get(k);
      if (destExist) turmasJaExistentesCount++;
      else turmasNovasCount++;

      const aval = avaliarRegimeTurmaPorPolitica({
        politica,
        turmaInput: to,
        regimeSolicitado: to.regime,
      });
      const regimeOrigem = to.regime === "semestral" ? "semestral" : "anual";
      const regimeDestino = aval.regime_efetivo;

      if (regimeDestino === "semestral") turnosComTurmaSemestralSet.add(turnoKey);
      else turnosComTurmaAnualSet.add(turnoKey);

      const cargasOrigDaTurma = cargasPorTurmaOrigem.get(Number(to.id)) || [];
      let itensProjetados = cargasOrigDaTurma;

      if (regimeDestino === "anual") {
        const consolidado = consolidarCargasSemestraisParaAnual(cargasOrigDaTurma);
        itensProjetados = consolidado.itens_unificados;

        if (
          regimeOrigem === "semestral" ||
          (destExist && String(destExist.regime || "").toLowerCase() === "semestral")
        ) {
          turmasConvertidasAnualRevisar.push({
            turma_origem_id: Number(to.id),
            turma_destino_id: destExist ? Number(destExist.id) : null,
            nome: to.nome,
            serie: to.serie || null,
            turno: to.turno || null,
            regime_origem: "semestral",
            regime_destino: "anual",
            total_componentes_unificados: consolidado.itens_unificados.length,
            componentes_apenas_sem1_count: consolidado.componentes_apenas_sem1.length,
            componentes_resgatados_sem2_count: consolidado.componentes_resgatados_sem2.length,
            componentes_apenas_sem1: consolidado.componentes_apenas_sem1,
            componentes_resgatados_sem2: consolidado.componentes_resgatados_sem2,
            carga_semanal_sem1_origem: consolidado.carga_semanal_sem1_original,
            carga_semanal_sem2_origem: consolidado.carga_semanal_sem2_original,
            carga_semanal_unificada_bruta: consolidado.carga_semanal_unificada,
            requer_revisao_aulas_dobradas_bloco:
              consolidado.possui_blocos_distintos || consolidado.carga_semanal_unificada > 35,
            orientacao:
              "Componentes de 1º e 2º semestres serão unificados no regime anual (semestre=1). Revise em Cargas Horárias as aulas semanais que estavam dobradas em bloco semestral.",
          });
        }
      }

      if (aval.classificacao.isEnsinoMedioRegular) {
        turmasEmRegularParaAuditoria.push({ ...to, regime: regimeDestino });
        cargasProjetadasDestinoMap.set(Number(to.id), itensProjetados);
      }
    }

    // Cargas Horárias existentes no destino
    const [[[cargasOrigRow]], [[cargasDestRow]]] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS total_itens, COUNT(DISTINCT tc.turma_id) AS turmas_com_carga
           FROM turma_cargas tc
           JOIN turmas t ON t.id = tc.turma_id AND t.escola_id = tc.escola_id
          WHERE tc.escola_id = ? AND CAST(t.ano AS UNSIGNED) = ?`,
        [escolaId, anoOrigem]
      ),
      pool.query(
        `SELECT COUNT(*) AS total_itens
           FROM turma_cargas tc
           JOIN turmas t ON t.id = tc.turma_id AND t.escola_id = tc.escola_id
          WHERE tc.escola_id = ? AND CAST(t.ano AS UNSIGNED) = ?`,
        [escolaId, anoDestino]
      ),
    ]);

    // Agrupamentos (IFA / Eletivas / Projetos)
    let agrupamentosPreview = {
      origem_total: 0,
      destino_existentes: 0,
      novos_a_criar: 0,
      anualizados_previstos: 0,
      componentes_origem: 0,
    };
    const agrupamentosIfaComponentesParaAuditoria = [];

    if (await tabelaExiste(pool, "agrupamentos")) {
      const [[agrOrigem], [agrDestino]] = await Promise.all([
        pool.query(
          `SELECT id, nome, turno, etapa_id, COALESCE(semestre, 0) AS semestre
             FROM agrupamentos
            WHERE escola_id = ? AND ano_letivo = ? AND COALESCE(status, 'ABERTO') <> 'ENCERRADO'`,
          [escolaId, anoOrigem]
        ),
        pool.query(
          `SELECT id, nome, turno, COALESCE(semestre, 0) AS semestre
             FROM agrupamentos
            WHERE escola_id = ? AND ano_letivo = ?`,
          [escolaId, anoDestino]
        ),
      ]);

      const agrDestSet = new Set(
        (agrDestino || []).map((a) => chaveAgrupamento(a.nome, a.turno, a.semestre))
      );
      const chavesPlanejadasPreview = new Set(agrDestSet);
      let novosAgr = 0;
      let anualizadosAgr = 0;
      const turnoPorAgrId = new Map();

      for (const a of agrOrigem || []) {
        turnoPorAgrId.set(Number(a.id), a.turno);
        const mantemSem = agrupamentoPermaneceSemestral({
          agrupamento: a,
          etapasEjaIdsSet,
          turnosComTurmaAnualSet,
          turnosComTurmaSemestralSet,
        });
        const semOrig = Number(a.semestre ?? 0) || 0;
        const semAlvo = anualizarOfertasEm && !mantemSem ? 0 : semOrig;
        if (anualizarOfertasEm && !mantemSem && semOrig > 0) anualizadosAgr++;
        const ck = chaveAgrupamento(a.nome, a.turno, semAlvo);
        if (!chavesPlanejadasPreview.has(ck)) {
          chavesPlanejadasPreview.add(ck);
          novosAgr++;
        }
      }

      let compOrig = 0;
      if ((agrOrigem || []).length > 0 && (await tabelaExiste(pool, "agrupamento_componentes"))) {
        const ids = agrOrigem.map((a) => Number(a.id));
        const [cRows] = await pool.query(
          `SELECT agrupamento_id, disciplina_id, carga_semanal
             FROM agrupamento_componentes
            WHERE escola_id = ? AND agrupamento_id IN (?)`,
          [escolaId, ids]
        );
        compOrig = (cRows || []).length;
        for (const cr of cRows || []) {
          agrupamentosIfaComponentesParaAuditoria.push({
            turno: turnoPorAgrId.get(Number(cr.agrupamento_id)) || "GERAL",
            disciplina_id: Number(cr.disciplina_id),
            carga_semanal: Number(cr.carga_semanal) || 0,
          });
        }
      }

      agrupamentosPreview = {
        origem_total: (agrOrigem || []).length,
        destino_existentes: (agrDestino || []).length,
        novos_a_criar: novosAgr,
        anualizados_previstos: anualizadosAgr,
        componentes_origem: compOrig,
      };
    }

    // Vínculos Docentes (somente professores ativos)
    const [[vincOrigem], [vincDestino]] = await Promise.all([
      pool.query(
        `SELECT pv.professor_id, pv.disciplina_id, pv.turno, pv.aulas, COALESCE(pv.semestre, 0) AS semestre
           FROM professor_vinculos pv
           JOIN professores p ON p.id = pv.professor_id AND p.escola_id = pv.escola_id
          WHERE pv.escola_id = ? AND pv.ano_letivo = ? AND COALESCE(p.status, 'ativo') <> 'inativo'`,
        [escolaId, anoOrigem]
      ),
      pool.query(
        `SELECT professor_id, disciplina_id, turno, COALESCE(semestre, 0) AS semestre
           FROM professor_vinculos
          WHERE escola_id = ? AND ano_letivo = ?`,
        [escolaId, anoDestino]
      ),
    ]);

    const vincDestSet = new Set(
      (vincDestino || []).map((v) =>
        chaveVinculo(v.professor_id, v.disciplina_id, v.turno, v.semestre)
      )
    );
    const planoVinc = planejarVinculosDocentesDestino({
      vincOrigem,
      anualizarAtivo: anualizarOfertasEm,
      turnosComTurmaSemestralSet,
    });

    const profsAtivosSet = new Set((vincOrigem || []).map((v) => Number(v.professor_id)));
    let vincNovos = 0;
    for (const vp of planoVinc.itens) {
      if (!vincDestSet.has(chaveVinculo(vp.professor_id, vp.disciplina_id, vp.turno, vp.semestre))) {
        vincNovos++;
      }
    }

    // Configurações de Grade & Malha de Horários
    const [[[cfgOrig]], [[cfgDest]], [[gbOrig]], [[gbDest]]] = await Promise.all([
      pool.query(
        `SELECT id FROM escola_configuracao_grade WHERE escola_id = ? AND ano_letivo = ? LIMIT 1`,
        [escolaId, anoOrigem]
      ),
      pool.query(
        `SELECT id FROM escola_configuracao_grade WHERE escola_id = ? AND ano_letivo = ? LIMIT 1`,
        [escolaId, anoDestino]
      ),
      pool.query(
        `SELECT COUNT(*) AS total FROM grade_base WHERE escola_id = ? AND ano_letivo = ?`,
        [escolaId, anoOrigem]
      ),
      pool.query(
        `SELECT COUNT(*) AS total FROM grade_base WHERE escola_id = ? AND ano_letivo = ?`,
        [escolaId, anoDestino]
      ),
    ]);

    let govHorOrig = 0;
    let govHorDest = 0;
    if (await tabelaExiste(pool, "governanca_ano_letivo_horarios")) {
      const [[[go]], [[gd]]] = await Promise.all([
        pool.query(
          `SELECT COUNT(*) AS total FROM governanca_ano_letivo_horarios WHERE escola_id = ? AND ano_letivo = ?`,
          [escolaId, anoOrigem]
        ),
        pool.query(
          `SELECT COUNT(*) AS total FROM governanca_ano_letivo_horarios WHERE escola_id = ? AND ano_letivo = ?`,
          [escolaId, anoDestino]
        ),
      ]);
      govHorOrig = Number(go?.total || 0);
      govHorDest = Number(gd?.total || 0);
    }

    const validacaoBnccEm = auditarConformidadeBnccEnsinoMedio({
      turmasEmRegular: turmasEmRegularParaAuditoria,
      cargasPorTurmaMap: cargasProjetadasDestinoMap,
      agrupamentosIfaComponentes: agrupamentosIfaComponentesParaAuditoria,
      politica,
    });

    return res.json({
      ok: true,
      ano_origem: anoOrigem,
      ano_destino: anoDestino,
      politica_aplicada: {
        tipo_rede: politica.tipo_rede,
        em_regular_regime_obrigatorio: politica.em_regular.regime_obrigatorio,
        forcar_anual_em_regular: politica.em_regular.forcar_anual,
        eja_permanece_semestral: politica.em_regular.eja_permanece_semestral,
        fundamento_legal: politica.em_regular.fundamento_legal,
      },
      resumo: {
        turmas: {
          origem_total: (turmasOrigem || []).length,
          destino_total_atual: (turmasDestino || []).length,
          ja_existentes_no_destino: turmasJaExistentesCount,
          novos_a_criar: turmasNovasCount,
          convertidas_semestral_para_anual: turmasConvertidasAnualRevisar.length,
          por_turno: porTurno,
        },
        cargas_horarias: {
          origem_total: Number(cargasOrigRow?.total_itens || 0),
          turmas_com_carga_origem: Number(cargasOrigRow?.turmas_com_carga || 0),
          destino_existentes: Number(cargasDestRow?.total_itens || 0),
        },
        agrupamentos: agrupamentosPreview,
        vinculos_docentes: {
          origem_total: (vincOrigem || []).length,
          professores_ativos_origem: profsAtivosSet.size,
          destino_existentes: (vincDestino || []).length,
          novos_a_criar: vincNovos,
          anualizados_previstos: planoVinc.vinculos_anualizados_origem,
        },
        config_horarios: {
          possui_config_grade_origem: Boolean(cfgOrig?.id),
          possui_config_grade_destino: Boolean(cfgDest?.id),
          malha_grade_base_origem: Number(gbOrig?.total || 0),
          malha_grade_base_destino: Number(gbDest?.total || 0),
          horarios_governanca_origem: govHorOrig,
          horarios_governanca_destino: govHorDest,
        },
        turmas_convertidas_anual_revisar_carga_semanal: turmasConvertidasAnualRevisar,
        validacao_bncc_ensino_medio: validacaoBnccEm,
      },
    });
  } catch (err) {
    console.error("[GET /api/secretaria/virada-ano/preview] Erro:", err);
    return res.status(500).json({
      ok: false,
      message: "Não foi possível gerar a prévia de clonagem do ano letivo.",
    });
  }
});

// ----------------------------------------------------------------------------
// POST /api/secretaria/virada-ano/executar
// ----------------------------------------------------------------------------
router.post("/executar", exigirEscolaEGestao, async (req, res) => {
  await ensureOnda1Schema2027(pool);
  const escolaId = req.escolaId;
  const body = req.body || {};
  const anoPadrao = getAnoLetivoAtual();
  const anoOrigem = normalizarAnoLetivoParam(body.ano_origem, anoPadrao);
  const anoDestino = normalizarAnoLetivoParam(body.ano_destino, anoOrigem + 1);

  if (anoOrigem === anoDestino) {
    return res.status(400).json({
      ok: false,
      message: "O ano de origem e o ano de destino devem ser diferentes.",
    });
  }

  const clonarTurmas = body.clonar_turmas !== false;
  const clonarCargas = body.clonar_cargas !== false;
  const clonarAgrupamentos = body.clonar_agrupamentos !== false;
  const clonarVinculosDocentes = Boolean(body.clonar_vinculos_docentes);
  const clonarConfigGrade = body.clonar_config_grade !== false;

  let conn = null;
  let inTransaction = false;

  try {
    conn = await pool.getConnection();
    const politica = await resolverPoliticaSecretariaEscola(conn, escolaId, anoDestino);
    const anualizarOfertasEm =
      body.anualizar_semestres_em !== undefined
        ? Boolean(body.anualizar_semestres_em)
        : Boolean(politica?.em_regular?.forcar_anual);

    await conn.beginTransaction();
    inTransaction = true;

    const relatorio = {
      turmas_criadas: 0,
      turmas_reaproveitadas: 0,
      turmas_regime_convertido_anual: 0,
      cargas_criadas: 0,
      cargas_unificadas_de_semestre2: 0,
      cargas_ignoradas_existentes: 0,
      agrupamentos_criados: 0,
      agrupamentos_reaproveitados: 0,
      agrupamentos_anualizados: 0,
      agrupamento_componentes_criados: 0,
      agrupamento_turmas_vinculadas: 0,
      vinculos_docentes_criados: 0,
      vinculos_docentes_anualizados: 0,
      vinculos_docentes_ignorados: 0,
      config_grade_copiada: false,
      grade_base_copiados: 0,
      horarios_governanca_copiados: 0,
      turmas_convertidas_anual_revisar_carga_semanal: [],
      validacao_bncc_ensino_medio: null,
    };

    const [etapasRows] = await conn
      .query(`SELECT id, nome, sigla FROM etapas WHERE escola_id = ?`, [escolaId])
      .catch(() => [[]]);
    const etapasEjaIdsSet = new Set(
      (etapasRows || [])
        .filter((e) => classificarModalidadeEEtapa({ etapa: e.nome || e.sigla || "" }).isEja)
        .map((e) => Number(e.id))
    );

    // 1) TURMAS REGULARES (sempre monta o mapa origem -> destino + metadados de regime resolvido por política)
    const [turmasOrigem] = await conn.query(
      `SELECT id, nome, nome_oficial, etapa, etapa_id, serie, serie_ordem, turno, COALESCE(regime, 'anual') AS regime
         FROM turmas
        WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?
        ORDER BY COALESCE(serie_ordem, 99), id ASC`,
      [escolaId, anoOrigem]
    );
    const [turmasDestino] = await conn.query(
      `SELECT id, nome, turno, COALESCE(regime, 'anual') AS regime
         FROM turmas
        WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?`,
      [escolaId, anoDestino]
    );

    const destTurmaByKey = new Map();
    for (const td of turmasDestino || []) {
      destTurmaByKey.set(chaveTurma(td.nome, td.turno), {
        id: Number(td.id),
        regime: String(td.regime || "anual").toLowerCase(),
      });
    }

    const turmaIdOrigemParaDestino = new Map();
    const metaTurmaPorOrigemId = new Map();
    const turnosComTurmaAnualSet = new Set();
    const turnosComTurmaSemestralSet = new Set();

    for (const to of turmasOrigem || []) {
      const key = chaveTurma(to.nome, to.turno);
      const turnoKey = String(to.turno || "").trim().toLowerCase();
      const regimeOrigem = to.regime === "semestral" ? "semestral" : "anual";

      const avalRegime = avaliarRegimeTurmaPorPolitica({
        politica,
        turmaInput: to,
        regimeSolicitado: regimeOrigem,
      });
      const regimeDestino = avalRegime.regime_efetivo;

      if (regimeDestino === "semestral") turnosComTurmaSemestralSet.add(turnoKey);
      else turnosComTurmaAnualSet.add(turnoKey);

      const destExist = destTurmaByKey.get(key);
      if (destExist) {
        let converteuExistente = false;
        if (
          avalRegime.forcar_anual &&
          destExist.regime === "semestral" &&
          (clonarTurmas || clonarCargas)
        ) {
          await conn.query(
            `UPDATE turmas SET regime = 'anual' WHERE id = ? AND escola_id = ?`,
            [destExist.id, escolaId]
          );
          destExist.regime = "anual";
          converteuExistente = true;
          relatorio.turmas_regime_convertido_anual++;
        }

        turmaIdOrigemParaDestino.set(Number(to.id), destExist.id);
        metaTurmaPorOrigemId.set(Number(to.id), {
          turmaOrigem: to,
          destTurmaId: destExist.id,
          regimeOrigem,
          regimeDestino: destExist.regime === "semestral" ? "semestral" : "anual",
          converteuParaAnual:
            (regimeOrigem === "semestral" && regimeDestino === "anual") || converteuExistente,
          classificacao: avalRegime.classificacao,
        });
        relatorio.turmas_reaproveitadas++;
        continue;
      }

      if (!clonarTurmas) continue;

      const { etapa_id: etapaIdCanon, serie_ordem: serieOrdemCanon } =
        await resolverEtapaIdESerieOrdem(conn, escolaId, {
          etapa: to.etapa,
          etapa_id: to.etapa_id,
          serie: to.serie,
          nome: to.nome,
        });

      const nomeOficialLimpo =
        to.nome_oficial && !String(to.nome_oficial).includes(String(anoOrigem))
          ? String(to.nome_oficial).trim()
          : null;

      const [insT] = await conn.query(
        `INSERT INTO turmas
           (nome, nome_oficial, etapa, etapa_id, ano, serie, serie_ordem, turno, regime, escola_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          to.nome,
          nomeOficialLimpo,
          to.etapa,
          etapaIdCanon,
          String(anoDestino),
          to.serie,
          serieOrdemCanon ?? to.serie_ordem ?? null,
          to.turno,
          regimeDestino,
          escolaId,
        ]
      );
      const novoId = Number(insT.insertId);
      const converteuNova = regimeOrigem === "semestral" && regimeDestino === "anual";
      if (converteuNova) {
        relatorio.turmas_regime_convertido_anual++;
      }

      destTurmaByKey.set(key, { id: novoId, regime: regimeDestino });
      turmaIdOrigemParaDestino.set(Number(to.id), novoId);
      metaTurmaPorOrigemId.set(Number(to.id), {
        turmaOrigem: to,
        destTurmaId: novoId,
        regimeOrigem,
        regimeDestino,
        converteuParaAnual: converteuNova,
        classificacao: avalRegime.classificacao,
      });
      relatorio.turmas_criadas++;
    }

    // 2) CARGAS HORÁRIAS (turma_cargas — unificando semestres 1 e 2 -> 1 nas turmas anuais)
    if (clonarCargas && turmaIdOrigemParaDestino.size > 0) {
      const origemIds = Array.from(turmaIdOrigemParaDestino.keys());
      const destinoIds = Array.from(new Set(turmaIdOrigemParaDestino.values()));

      const [cargasOrigem] = await conn.query(
        `SELECT tc.turma_id,
                tc.disciplina_id,
                COALESCE(tc.semestre, 1) AS semestre,
                tc.carga,
                d.nome AS disciplina_nome,
                d.nome_oficial,
                d.codigo_canonico,
                d.tipo,
                d.modo_oferta
           FROM turma_cargas tc
           JOIN disciplinas d ON d.id = tc.disciplina_id AND d.escola_id = tc.escola_id
          WHERE tc.escola_id = ? AND tc.turma_id IN (?)`,
        [escolaId, origemIds]
      );

      // Se alguma turma destino convertida para anual já tinha linhas `semestre = 2` órfãs de clone anterior,
      // migra os componentes faltantes para `semestre = 1` e limpa `semestre = 2` para impedir perda ou duplicação.
      const destinoAnuaisIds = Array.from(metaTurmaPorOrigemId.values())
        .filter((m) => m.regimeDestino === "anual")
        .map((m) => Number(m.destTurmaId))
        .filter(Boolean);

      if (destinoAnuaisIds.length > 0) {
        const [destSem2Orfas] = await conn.query(
          `SELECT turma_id, disciplina_id, carga
             FROM turma_cargas
            WHERE escola_id = ? AND turma_id IN (?) AND semestre = 2`,
          [escolaId, destinoAnuaisIds]
        );
        if ((destSem2Orfas || []).length > 0) {
          const [destSem1Atuais] = await conn.query(
            `SELECT turma_id, disciplina_id
               FROM turma_cargas
              WHERE escola_id = ? AND turma_id IN (?) AND (semestre IN (0, 1) OR semestre IS NULL)`,
            [escolaId, destinoAnuaisIds]
          );
          const setSem1Dest = new Set(
            (destSem1Atuais || []).map((r) => `${Number(r.turma_id)}|${Number(r.disciplina_id)}`)
          );
          const resgateDest = [];
          for (const orfa of destSem2Orfas) {
            const pk = `${Number(orfa.turma_id)}|${Number(orfa.disciplina_id)}`;
            if (!setSem1Dest.has(pk)) {
              setSem1Dest.add(pk);
              resgateDest.push([
                escolaId,
                Number(orfa.turma_id),
                Number(orfa.disciplina_id),
                1,
                Math.max(1, Number(orfa.carga) || 1),
              ]);
            }
          }
          if (resgateDest.length > 0) {
            await conn.query(
              `INSERT INTO turma_cargas (escola_id, turma_id, disciplina_id, semestre, carga) VALUES ?`,
              [resgateDest]
            );
            relatorio.cargas_unificadas_de_semestre2 += resgateDest.length;
          }
          await conn.query(
            `DELETE FROM turma_cargas WHERE escola_id = ? AND turma_id IN (?) AND semestre = 2`,
            [escolaId, destinoAnuaisIds]
          );
        }
      }

      const [cargasDestExist] = destinoIds.length
        ? await conn.query(
            `SELECT turma_id, disciplina_id, COALESCE(semestre, 1) AS semestre
               FROM turma_cargas
              WHERE escola_id = ? AND turma_id IN (?)`,
            [escolaId, destinoIds]
          )
        : [[]];

      const existCargaSet = new Set(
        (cargasDestExist || []).map((c) => {
          const semNorm = Number(c.semestre) === 2 ? 2 : 1;
          return `${Number(c.turma_id)}|${Number(c.disciplina_id)}|${semNorm}`;
        })
      );

      const cargasOrigPorTurma = new Map();
      for (const co of cargasOrigem || []) {
        const tidOrig = Number(co.turma_id);
        if (!cargasOrigPorTurma.has(tidOrig)) cargasOrigPorTurma.set(tidOrig, []);
        cargasOrigPorTurma.get(tidOrig).push(co);
      }

      const valoresInserir = [];

      for (const [tidOrig, meta] of metaTurmaPorOrigemId.entries()) {
        const destTurmaId = Number(meta.destTurmaId);
        const listaOrig = cargasOrigPorTurma.get(tidOrig) || [];

        if (meta.regimeDestino === "anual") {
          const consolidado = consolidarCargasSemestraisParaAnual(listaOrig);

          if (meta.converteuParaAnual) {
            relatorio.turmas_convertidas_anual_revisar_carga_semanal.push({
              turma_origem_id: tidOrig,
              turma_destino_id: destTurmaId,
              nome: meta.turmaOrigem.nome,
              serie: meta.turmaOrigem.serie || null,
              turno: meta.turmaOrigem.turno || null,
              regime_origem: "semestral",
              regime_destino: "anual",
              total_componentes_unificados: consolidado.itens_unificados.length,
              componentes_apenas_sem1_count: consolidado.componentes_apenas_sem1.length,
              componentes_resgatados_sem2_count: consolidado.componentes_resgatados_sem2.length,
              componentes_apenas_sem1: consolidado.componentes_apenas_sem1,
              componentes_resgatados_sem2: consolidado.componentes_resgatados_sem2,
              carga_semanal_sem1_origem: consolidado.carga_semanal_sem1_original,
              carga_semanal_sem2_origem: consolidado.carga_semanal_sem2_original,
              carga_semanal_unificada_bruta: consolidado.carga_semanal_unificada,
              requer_revisao_aulas_dobradas_bloco:
                consolidado.possui_blocos_distintos || consolidado.carga_semanal_unificada > 35,
              orientacao:
                "Componentes do 1º e 2º semestres foram unificados no semestre=1 (padrão anual). Revise em Cargas Horárias as disciplinas que estavam com aulas semanais dobradas em bloco semestral.",
            });
          }

          for (const item of consolidado.itens_unificados) {
            const ck = `${destTurmaId}|${Number(item.disciplina_id)}|1`;
            if (existCargaSet.has(ck)) {
              relatorio.cargas_ignoradas_existentes++;
              continue;
            }
            existCargaSet.add(ck);
            if (item.origem_semestre === "APENAS_SEM2") {
              relatorio.cargas_unificadas_de_semestre2++;
            }
            valoresInserir.push([
              escolaId,
              destTurmaId,
              Number(item.disciplina_id),
              1,
              Math.max(1, Number(item.carga) || 1),
            ]);
          }
        } else {
          // Turma permanece semestral (ex.: EJA ou escola com política semestral): preserva semestre 1 e 2
          for (const co of listaOrig) {
            const sem = Number(co.semestre) === 2 ? 2 : 1;
            const ck = `${destTurmaId}|${Number(co.disciplina_id)}|${sem}`;
            if (existCargaSet.has(ck)) {
              relatorio.cargas_ignoradas_existentes++;
              continue;
            }
            existCargaSet.add(ck);
            valoresInserir.push([
              escolaId,
              destTurmaId,
              Number(co.disciplina_id),
              sem,
              Math.max(1, Number(co.carga) || 1),
            ]);
          }
        }
      }

      const CHUNK = 400;
      for (let i = 0; i < valoresInserir.length; i += CHUNK) {
        const slice = valoresInserir.slice(i, i + CHUNK);
        await conn.query(
          `INSERT INTO turma_cargas (escola_id, turma_id, disciplina_id, semestre, carga) VALUES ?`,
          [slice]
        );
        relatorio.cargas_criadas += slice.length;
      }

      await reconciliarCargasEModulacaoAnuais(conn, escolaId, { force: true });
    }

    // 3) AGRUPAMENTOS + COMPONENTES + TURMAS DO BLOCO SIMULTÂNEO (sem alunos/modulação)
    if (clonarAgrupamentos && (await tabelaExiste(conn, "agrupamentos"))) {
      const [agrCols] = await conn.query(
        `SELECT COLUMN_NAME
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'agrupamentos'`
      );
      const hasOrigemLegadaCol = (agrCols || []).some(
        (c) => c.COLUMN_NAME === "origem_disciplina_legada_id"
      );

      const [agrOrigem] = await conn.query(
        `SELECT id, COALESCE(semestre, 0) AS semestre, nome, tipo, etapa_id, turno, capacidade${
          hasOrigemLegadaCol ? ", origem_disciplina_legada_id" : ""
        }
           FROM agrupamentos
          WHERE escola_id = ? AND ano_letivo = ? AND COALESCE(status, 'ABERTO') <> 'ENCERRADO'
          ORDER BY id ASC`,
        [escolaId, anoOrigem]
      );
      const [agrDestino] = await conn.query(
        `SELECT id, nome, turno, COALESCE(semestre, 0) AS semestre
           FROM agrupamentos
          WHERE escola_id = ? AND ano_letivo = ?`,
        [escolaId, anoDestino]
      );

      const destAgrByKey = new Map();
      for (const ad of agrDestino || []) {
        destAgrByKey.set(chaveAgrupamento(ad.nome, ad.turno, ad.semestre), Number(ad.id));
      }

      const agrOrigemParaDestino = new Map();
      for (const ao of agrOrigem || []) {
        const mantemSem = agrupamentoPermaneceSemestral({
          agrupamento: ao,
          etapasEjaIdsSet,
          turnosComTurmaAnualSet,
          turnosComTurmaSemestralSet,
        });
        const semOrig = Number(ao.semestre ?? 0) || 0;
        const semAlvo = anualizarOfertasEm && !mantemSem ? 0 : semOrig;

        const k = chaveAgrupamento(ao.nome, ao.turno, semAlvo);
        const existId = destAgrByKey.get(k);
        if (existId) {
          agrOrigemParaDestino.set(Number(ao.id), existId);
          relatorio.agrupamentos_reaproveitados++;
          continue;
        }

        let insAgr = null;
        if (hasOrigemLegadaCol) {
          [insAgr] = await conn.query(
            `INSERT INTO agrupamentos
               (escola_id, ano_letivo, semestre, nome, tipo, etapa_id, turno, capacidade, status, origem_disciplina_legada_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ABERTO', ?)`,
            [
              escolaId,
              anoDestino,
              semAlvo,
              ao.nome,
              ao.tipo || "IFA",
              ao.etapa_id || null,
              ao.turno,
              ao.capacidade ?? null,
              ao.origem_disciplina_legada_id || null,
            ]
          );
        } else {
          [insAgr] = await conn.query(
            `INSERT INTO agrupamentos
               (escola_id, ano_letivo, semestre, nome, tipo, etapa_id, turno, capacidade, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ABERTO')`,
            [
              escolaId,
              anoDestino,
              semAlvo,
              ao.nome,
              ao.tipo || "IFA",
              ao.etapa_id || null,
              ao.turno,
              ao.capacidade ?? null,
            ]
          );
        }

        const novoAgrId = Number(insAgr.insertId);
        if (anualizarOfertasEm && !mantemSem && semOrig > 0) {
          relatorio.agrupamentos_anualizados++;
        }
        destAgrByKey.set(k, novoAgrId);
        agrOrigemParaDestino.set(Number(ao.id), novoAgrId);
        relatorio.agrupamentos_criados++;
      }

      if (agrOrigemParaDestino.size > 0 && (await tabelaExiste(conn, "agrupamento_componentes"))) {
        const origAgrIds = Array.from(agrOrigemParaDestino.keys());
        const destAgrIds = Array.from(new Set(agrOrigemParaDestino.values()));

        const [compOrig] = await conn.query(
          `SELECT agrupamento_id, disciplina_id, carga_semanal
             FROM agrupamento_componentes
            WHERE escola_id = ? AND agrupamento_id IN (?)`,
          [escolaId, origAgrIds]
        );
        const [compDest] = destAgrIds.length
          ? await conn.query(
              `SELECT agrupamento_id, disciplina_id
                 FROM agrupamento_componentes
                WHERE escola_id = ? AND agrupamento_id IN (?)`,
              [escolaId, destAgrIds]
            )
          : [[]];

        const existCompSet = new Set(
          (compDest || []).map((c) => `${Number(c.agrupamento_id)}|${Number(c.disciplina_id)}`)
        );

        for (const co of compOrig || []) {
          const destAgrId = agrOrigemParaDestino.get(Number(co.agrupamento_id));
          if (!destAgrId) continue;
          const ck = `${destAgrId}|${Number(co.disciplina_id)}`;
          if (existCompSet.has(ck)) continue;
          existCompSet.add(ck);
          await conn.query(
            `INSERT INTO agrupamento_componentes (escola_id, agrupamento_id, disciplina_id, carga_semanal)
             VALUES (?, ?, ?, ?)`,
            [escolaId, destAgrId, Number(co.disciplina_id), Number(co.carga_semanal) || 1]
          );
          relatorio.agrupamento_componentes_criados++;
        }
      }

      // Remapeia vínculos estruturais de turmas-polo (agrupamento_turmas) para os novos turma_id do ano_destino
      if (
        agrOrigemParaDestino.size > 0 &&
        turmaIdOrigemParaDestino.size > 0 &&
        (await tabelaExiste(conn, "agrupamento_turmas"))
      ) {
        const origAgrIds = Array.from(agrOrigemParaDestino.keys());
        const [atOrig] = await conn.query(
          `SELECT agrupamento_id, turma_id
             FROM agrupamento_turmas
            WHERE escola_id = ? AND agrupamento_id IN (?)`,
          [escolaId, origAgrIds]
        );
        for (const rowAt of atOrig || []) {
          const destAgrId = agrOrigemParaDestino.get(Number(rowAt.agrupamento_id));
          const destTid = turmaIdOrigemParaDestino.get(Number(rowAt.turma_id));
          if (!destAgrId || !destTid) continue;
          const [insAt] = await conn.query(
            `INSERT IGNORE INTO agrupamento_turmas (escola_id, agrupamento_id, turma_id)
             VALUES (?, ?, ?)`,
            [escolaId, destAgrId, destTid]
          );
          relatorio.agrupamento_turmas_vinculadas += Number(insAt?.affectedRows || 0);
        }
      }
    }

    // 4) VÍNCULOS DOCENTES DE PROFESSORES ATIVOS (professor_vinculos — com anualização segura por MAX)
    if (clonarVinculosDocentes) {
      const [vincOrig] = await conn.query(
        `SELECT pv.professor_id, pv.disciplina_id, pv.turno, pv.aulas, COALESCE(pv.semestre, 0) AS semestre
           FROM professor_vinculos pv
           JOIN professores p ON p.id = pv.professor_id AND p.escola_id = pv.escola_id
           JOIN disciplinas d ON d.id = pv.disciplina_id AND d.escola_id = pv.escola_id
          WHERE pv.escola_id = ?
            AND pv.ano_letivo = ?
            AND COALESCE(p.status, 'ativo') <> 'inativo'`,
        [escolaId, anoOrigem]
      );
      const [vincDest] = await conn.query(
        `SELECT professor_id, disciplina_id, turno, COALESCE(semestre, 0) AS semestre
           FROM professor_vinculos
          WHERE escola_id = ? AND ano_letivo = ?`,
        [escolaId, anoDestino]
      );
      const existVincSet = new Set(
        (vincDest || []).map((v) =>
          chaveVinculo(v.professor_id, v.disciplina_id, v.turno, v.semestre)
        )
      );

      const planoVinc = planejarVinculosDocentesDestino({
        vincOrigem: vincOrig,
        anualizarAtivo: anualizarOfertasEm,
        turnosComTurmaSemestralSet,
      });
      relatorio.vinculos_docentes_anualizados = planoVinc.vinculos_anualizados_origem;

      for (const vo of planoVinc.itens) {
        const vk = chaveVinculo(vo.professor_id, vo.disciplina_id, vo.turno, vo.semestre);
        if (existVincSet.has(vk)) {
          relatorio.vinculos_docentes_ignorados++;
          continue;
        }
        existVincSet.add(vk);
        await conn.query(
          `INSERT INTO professor_vinculos
             (professor_id, disciplina_id, turno, aulas, semestre, ano_letivo, escola_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            Number(vo.professor_id),
            Number(vo.disciplina_id),
            vo.turno,
            Number(vo.aulas) || 0,
            Number(vo.semestre) || 0,
            anoDestino,
            escolaId,
          ]
        );
        relatorio.vinculos_docentes_criados++;
      }
    }

    // 5) CONFIGURAÇÃO DE GRADE & MALHA DE HORÁRIOS
    if (clonarConfigGrade) {
      const [[cfgDestExist]] = await conn.query(
        `SELECT id FROM escola_configuracao_grade WHERE escola_id = ? AND ano_letivo = ? LIMIT 1`,
        [escolaId, anoDestino]
      );
      if (!cfgDestExist?.id) {
        const [[cfgOrigRow]] = await conn.query(
          `SELECT turnos, dias_semana, periodos
             FROM escola_configuracao_grade
            WHERE escola_id = ? AND ano_letivo = ?
            LIMIT 1`,
          [escolaId, anoOrigem]
        );
        if (cfgOrigRow) {
          const turnosJson = JSON.stringify(parseJsonSafe(cfgOrigRow.turnos, []));
          const diasJson = JSON.stringify(parseJsonSafe(cfgOrigRow.dias_semana, [1, 2, 3, 4, 5]));
          const perObj = parseJsonSafe(cfgOrigRow.periodos, {}) || {};

          if (perObj._regras_gerais && Array.isArray(perObj._regras_gerais.blocos_simultaneos)) {
            const remappedBlocos = [];
            for (const b of perObj._regras_gerais.blocos_simultaneos) {
              if (!b || typeof b !== "object") continue;
              const newTurmaIds = Array.isArray(b.turma_ids)
                ? b.turma_ids
                    .map((id) => turmaIdOrigemParaDestino.get(Number(id)))
                    .filter((id) => Number(id) > 0)
                : [];
              const newItens = Array.isArray(b.itens)
                ? b.itens
                    .map((it) => {
                      const mappedTid = turmaIdOrigemParaDestino.get(Number(it?.turma_id));
                      return mappedTid ? { ...it, turma_id: mappedTid } : null;
                    })
                    .filter(Boolean)
                : [];
              const distinctCount = new Set([
                ...newTurmaIds,
                ...newItens.map((it) => Number(it.turma_id)),
              ]).size;
              if (distinctCount >= 2) {
                remappedBlocos.push({
                  ...b,
                  turma_ids: newTurmaIds,
                  ...(Array.isArray(b.itens) ? { itens: newItens } : {}),
                });
              }
            }
            perObj._regras_gerais = {
              ...perObj._regras_gerais,
              blocos_simultaneos: remappedBlocos,
            };
          }

          await conn.query(
            `INSERT INTO escola_configuracao_grade (escola_id, ano_letivo, turnos, dias_semana, periodos)
             VALUES (?, ?, CAST(? AS JSON), CAST(? AS JSON), CAST(? AS JSON))`,
            [escolaId, anoDestino, turnosJson, diasJson, JSON.stringify(perObj)]
          );
          relatorio.config_grade_copiada = true;
        }
      }

      const [[gbDestCnt]] = await conn.query(
        `SELECT COUNT(*) AS total FROM grade_base WHERE escola_id = ? AND ano_letivo = ?`,
        [escolaId, anoDestino]
      );
      if (Number(gbDestCnt?.total || 0) === 0) {
        const [insGb] = await conn.query(
          `INSERT IGNORE INTO grade_base
             (escola_id, ano_letivo, turno, dia_semana, periodo_ordem, hora_inicio, hora_fim)
           SELECT escola_id, ?, turno, dia_semana, periodo_ordem, hora_inicio, hora_fim
             FROM grade_base
            WHERE escola_id = ? AND ano_letivo = ?`,
          [anoDestino, escolaId, anoOrigem]
        );
        relatorio.grade_base_copiados = Number(insGb?.affectedRows || 0);
      }

      if (await tabelaExiste(conn, "governanca_ano_letivo_horarios")) {
        const [govOrigRows] = await conn.query(
          `SELECT turno, quantidade_aulas, aulas_json
             FROM governanca_ano_letivo_horarios
            WHERE escola_id = ? AND ano_letivo = ?`,
          [escolaId, anoOrigem]
        );
        const [govDestRows] = await conn.query(
          `SELECT LOWER(TRIM(turno)) AS turno_norm
             FROM governanca_ano_letivo_horarios
            WHERE escola_id = ? AND ano_letivo = ?`,
          [escolaId, anoDestino]
        );
        const destTurnosGov = new Set((govDestRows || []).map((r) => r.turno_norm));
        for (const go of govOrigRows || []) {
          const tNorm = String(go.turno || "").trim().toLowerCase();
          if (!tNorm || destTurnosGov.has(tNorm)) continue;
          destTurnosGov.add(tNorm);
          const aulasStr =
            typeof go.aulas_json === "string"
              ? go.aulas_json
              : JSON.stringify(parseJsonSafe(go.aulas_json, []));
          await conn.query(
            `INSERT INTO governanca_ano_letivo_horarios
               (escola_id, ano_letivo, turno, quantidade_aulas, aulas_json)
             VALUES (?, ?, ?, ?, ?)`,
            [escolaId, anoDestino, go.turno, Number(go.quantidade_aulas) || 5, aulasStr]
          );
          relatorio.horarios_governanca_copiados++;
        }
      }
    }

    // 6) AUDITORIA FINAL DA MATRIZ DO ENSINO MÉDIO NO ANO DESTINO (Lei nº 14.945/2024: FGB >= 2.400h + IFA >= 600h)
    const [turmasDestFinal] = await conn.query(
      `SELECT id, nome, nome_oficial, etapa, etapa_id, serie, serie_ordem, turno, COALESCE(regime, 'anual') AS regime
         FROM turmas
        WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?`,
      [escolaId, anoDestino]
    );
    const turmasEmDestFinal = (turmasDestFinal || []).filter(
      (t) => classificarModalidadeEEtapa(t).isEnsinoMedioRegular
    );

    const cargasDestFinalMap = new Map();
    if (turmasEmDestFinal.length > 0) {
      const emDestIds = turmasEmDestFinal.map((t) => Number(t.id));
      const [cargasEmDest] = await conn.query(
        `SELECT tc.turma_id,
                tc.disciplina_id,
                COALESCE(tc.semestre, 1) AS semestre,
                tc.carga,
                d.nome AS disciplina_nome,
                d.nome_oficial,
                d.codigo_canonico,
                d.tipo,
                d.modo_oferta
           FROM turma_cargas tc
           JOIN disciplinas d ON d.id = tc.disciplina_id AND d.escola_id = tc.escola_id
          WHERE tc.escola_id = ? AND tc.turma_id IN (?)
            AND (tc.semestre IN (0, 1) OR tc.semestre IS NULL)`,
        [escolaId, emDestIds]
      );
      for (const cd of cargasEmDest || []) {
        const tid = Number(cd.turma_id);
        if (!cargasDestFinalMap.has(tid)) cargasDestFinalMap.set(tid, []);
        cargasDestFinalMap.get(tid).push(cd);
      }
    }

    const agrCompDestFinal = [];
    if (
      turmasEmDestFinal.length > 0 &&
      (await tabelaExiste(conn, "agrupamentos")) &&
      (await tabelaExiste(conn, "agrupamento_componentes"))
    ) {
      const [agrRowsDest] = await conn.query(
        `SELECT g.turno, ac.disciplina_id, ac.carga_semanal
           FROM agrupamento_componentes ac
           JOIN agrupamentos g ON g.id = ac.agrupamento_id AND g.escola_id = ac.escola_id
          WHERE g.escola_id = ? AND g.ano_letivo = ? AND COALESCE(g.status, 'ABERTO') <> 'ENCERRADO'`,
        [escolaId, anoDestino]
      );
      for (const ar of agrRowsDest || []) {
        agrCompDestFinal.push({
          turno: ar.turno,
          disciplina_id: Number(ar.disciplina_id),
          carga_semanal: Number(ar.carga_semanal) || 0,
        });
      }
    }

    relatorio.validacao_bncc_ensino_medio = auditarConformidadeBnccEnsinoMedio({
      turmasEmRegular: turmasEmDestFinal,
      cargasPorTurmaMap: cargasDestFinalMap,
      agrupamentosIfaComponentes: agrCompDestFinal,
      politica,
    });

    await conn.commit();
    inTransaction = false;

    const sufixoAvisoConversao =
      relatorio.turmas_convertidas_anual_revisar_carga_semanal.length > 0
        ? ` Atenção: ${relatorio.turmas_convertidas_anual_revisar_carga_semanal.length} turma(s) de Ensino Médio Regular foram convertidas de semestral para anual com unificação dos componentes de 1º e 2º semestres — revise as aulas semanais que estavam dobradas em bloco.`
        : "";

    return res.json({
      ok: true,
      ano_origem: anoOrigem,
      ano_destino: anoDestino,
      politica_aplicada: {
        tipo_rede: politica.tipo_rede,
        em_regular_regime_obrigatorio: politica.em_regular.regime_obrigatorio,
        forcar_anual_em_regular: politica.em_regular.forcar_anual,
        eja_permanece_semestral: politica.em_regular.eja_permanece_semestral,
        fundamento_legal: politica.em_regular.fundamento_legal,
      },
      relatorio,
      message: `Estrutura clonada de ${anoOrigem} para ${anoDestino} com sucesso (${relatorio.turmas_criadas} turma(s) nova(s), ${relatorio.cargas_criadas} carga(s) horária(s) e ${relatorio.agrupamentos_criados} agrupamento(s)).${sufixoAvisoConversao}`,
    });
  } catch (err) {
    if (conn && inTransaction) {
      try {
        await conn.rollback();
      } catch {
        // rollback silencioso
      }
    }
    console.error("[POST /api/secretaria/virada-ano/executar] Erro:", err);
    return res.status(500).json({
      ok: false,
      message:
        "Falha ao executar a clonagem estrutural do ano letivo. Nenhuma alteração parcial foi gravada.",
    });
  } finally {
    if (conn) {
      conn.release();
    }
  }
});

export default router;
