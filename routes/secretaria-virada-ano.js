// routes/secretaria-virada-ano.js
// ============================================================================
// Assistente de Virada de Ano Letivo (Clonagem Estrutural Agnóstica)
//  - GET  /api/secretaria/virada-ano/preview?ano_origem=2026&ano_destino=2027
//  - POST /api/secretaria/virada-ano/executar
// ============================================================================
// Clona de forma transacional, multi-tenant e 100% idempotente:
//  1) Turmas Regulares (turmas + etapa_id + serie_ordem)
//  2) Cargas Horárias por Turma/Semestre (turma_cargas)
//  3) Turmas de Agrupamento / Eletivas / Itinerários + Componentes (sem alunos)
//  4) Vínculos Docentes de Professores Ativos (professor_vinculos) [opcional]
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
    return res.status(403).json({ ok: false, message: "Acesso negado: unidade escolar não identificada." });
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
  const sem = Number(semestre ?? 1) || 0;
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

    const [[turmasOrigem], [turmasDestino]] = await Promise.all([
      pool.query(
        `SELECT id, nome, turno, etapa, serie, COALESCE(regime, 'anual') AS regime
           FROM turmas
          WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?
          ORDER BY COALESCE(serie_ordem, 99), nome`,
        [escolaId, anoOrigem]
      ),
      pool.query(
        `SELECT id, nome, turno
           FROM turmas
          WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?`,
        [escolaId, anoDestino]
      ),
    ]);

    const turmasDestMap = new Map();
    for (const td of turmasDestino || []) {
      turmasDestMap.set(chaveTurma(td.nome, td.turno), Number(td.id));
    }

    let turmasNovasCount = 0;
    let turmasJaExistentesCount = 0;
    const porTurno = {};
    for (const to of turmasOrigem || []) {
      const k = chaveTurma(to.nome, to.turno);
      const turnoLabel = String(to.turno || "Sem turno").trim();
      porTurno[turnoLabel] = (porTurno[turnoLabel] || 0) + 1;
      if (turmasDestMap.has(k)) turmasJaExistentesCount++;
      else turmasNovasCount++;
    }

    // Cargas Horárias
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
      componentes_origem: 0,
    };
    if (await tabelaExiste(pool, "agrupamentos")) {
      const [[agrOrigem], [agrDestino]] = await Promise.all([
        pool.query(
          `SELECT id, nome, turno, COALESCE(semestre, 1) AS semestre
             FROM agrupamentos
            WHERE escola_id = ? AND ano_letivo = ? AND COALESCE(status, 'ABERTO') <> 'ENCERRADO'`,
          [escolaId, anoOrigem]
        ),
        pool.query(
          `SELECT id, nome, turno, COALESCE(semestre, 1) AS semestre
             FROM agrupamentos
            WHERE escola_id = ? AND ano_letivo = ?`,
          [escolaId, anoDestino]
        ),
      ]);
      const agrDestSet = new Set(
        (agrDestino || []).map((a) => chaveAgrupamento(a.nome, a.turno, a.semestre))
      );
      let novosAgr = 0;
      for (const a of agrOrigem || []) {
        if (!agrDestSet.has(chaveAgrupamento(a.nome, a.turno, a.semestre))) novosAgr++;
      }
      let compOrig = 0;
      if ((agrOrigem || []).length > 0 && (await tabelaExiste(pool, "agrupamento_componentes"))) {
        const ids = agrOrigem.map((a) => Number(a.id));
        const [[cRow]] = await pool.query(
          `SELECT COUNT(*) AS total FROM agrupamento_componentes WHERE escola_id = ? AND agrupamento_id IN (?)`,
          [escolaId, ids]
        );
        compOrig = Number(cRow?.total || 0);
      }
      agrupamentosPreview = {
        origem_total: (agrOrigem || []).length,
        destino_existentes: (agrDestino || []).length,
        novos_a_criar: novosAgr,
        componentes_origem: compOrig,
      };
    }

    // Vínculos Docentes (somente professores ativos)
    const [[vincOrigem], [vincDestino]] = await Promise.all([
      pool.query(
        `SELECT pv.professor_id, pv.disciplina_id, pv.turno, COALESCE(pv.semestre, 0) AS semestre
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
    let vincNovos = 0;
    const profsAtivosSet = new Set();
    for (const v of vincOrigem || []) {
      profsAtivosSet.add(Number(v.professor_id));
      if (!vincDestSet.has(chaveVinculo(v.professor_id, v.disciplina_id, v.turno, v.semestre))) {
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

    return res.json({
      ok: true,
      ano_origem: anoOrigem,
      ano_destino: anoDestino,
      resumo: {
        turmas: {
          origem_total: (turmasOrigem || []).length,
          destino_total_atual: (turmasDestino || []).length,
          ja_existentes_no_destino: turmasJaExistentesCount,
          novos_a_criar: turmasNovasCount,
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
        },
        config_horarios: {
          possui_config_grade_origem: Boolean(cfgOrig?.id),
          possui_config_grade_destino: Boolean(cfgDest?.id),
          malha_grade_base_origem: Number(gbOrig?.total || 0),
          malha_grade_base_destino: Number(gbDest?.total || 0),
          horarios_governanca_origem: govHorOrig,
          horarios_governanca_destino: govHorDest,
        },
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

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const relatorio = {
      turmas_criadas: 0,
      turmas_reaproveitadas: 0,
      cargas_criadas: 0,
      cargas_ignoradas_existentes: 0,
      agrupamentos_criados: 0,
      agrupamentos_reaproveitados: 0,
      agrupamento_componentes_criados: 0,
      vinculos_docentes_criados: 0,
      vinculos_docentes_ignorados: 0,
      config_grade_copiada: false,
      grade_base_copiados: 0,
      horarios_governanca_copiados: 0,
    };

    // 1) TURMAS REGULARES (sempre monta o mapa origem -> destino para permitir clonar cargas com segurança)
    const [turmasOrigem] = await conn.query(
      `SELECT id, nome, nome_oficial, etapa, etapa_id, serie, serie_ordem, turno, COALESCE(regime, 'anual') AS regime
         FROM turmas
        WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?
        ORDER BY COALESCE(serie_ordem, 99), id ASC`,
      [escolaId, anoOrigem]
    );
    const [turmasDestino] = await conn.query(
      `SELECT id, nome, turno
         FROM turmas
        WHERE escola_id = ? AND CAST(ano AS UNSIGNED) = ?`,
      [escolaId, anoDestino]
    );

    const destTurmaByKey = new Map();
    for (const td of turmasDestino || []) {
      destTurmaByKey.set(chaveTurma(td.nome, td.turno), Number(td.id));
    }

    const turmaIdOrigemParaDestino = new Map();

    for (const to of turmasOrigem || []) {
      const key = chaveTurma(to.nome, to.turno);
      const jaExisteId = destTurmaByKey.get(key);
      if (jaExisteId) {
        turmaIdOrigemParaDestino.set(Number(to.id), jaExisteId);
        relatorio.turmas_reaproveitadas++;
        continue;
      }

      if (!clonarTurmas) continue;

      const { etapa_id: etapaIdCanon, serie_ordem: serieOrdemCanon } = await resolverEtapaIdESerieOrdem(
        conn,
        escolaId,
        {
          etapa: to.etapa,
          etapa_id: to.etapa_id,
          serie: to.serie,
          nome: to.nome,
        }
      );

      // Preserva nome_oficial apenas quando for código estrutural sem ano chumbado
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
          to.regime === "semestral" ? "semestral" : "anual",
          escolaId,
        ]
      );
      const novoId = Number(insT.insertId);
      destTurmaByKey.set(key, novoId);
      turmaIdOrigemParaDestino.set(Number(to.id), novoId);
      relatorio.turmas_criadas++;
    }

    // 2) CARGAS HORÁRIAS (turma_cargas)
    if (clonarCargas && turmaIdOrigemParaDestino.size > 0) {
      const origemIds = Array.from(turmaIdOrigemParaDestino.keys());
      const destinoIds = Array.from(new Set(turmaIdOrigemParaDestino.values()));

      const [cargasOrigem] = await conn.query(
        `SELECT tc.turma_id, tc.disciplina_id, COALESCE(tc.semestre, 1) AS semestre, tc.carga
           FROM turma_cargas tc
           JOIN disciplinas d ON d.id = tc.disciplina_id AND d.escola_id = tc.escola_id
          WHERE tc.escola_id = ? AND tc.turma_id IN (?)`,
        [escolaId, origemIds]
      );

      const [cargasDestExist] = destinoIds.length
        ? await conn.query(
            `SELECT turma_id, disciplina_id, COALESCE(semestre, 1) AS semestre
               FROM turma_cargas
              WHERE escola_id = ? AND turma_id IN (?)`,
            [escolaId, destinoIds]
          )
        : [[]];

      const existCargaSet = new Set(
        (cargasDestExist || []).map(
          (c) => `${Number(c.turma_id)}|${Number(c.disciplina_id)}|${Number(c.semestre || 1)}`
        )
      );

      const valoresInserir = [];
      for (const co of cargasOrigem || []) {
        const destTurmaId = turmaIdOrigemParaDestino.get(Number(co.turma_id));
        if (!destTurmaId) continue;
        const sem = Number(co.semestre) === 2 ? 2 : 1;
        const ck = `${destTurmaId}|${Number(co.disciplina_id)}|${sem}`;
        if (existCargaSet.has(ck)) {
          relatorio.cargas_ignoradas_existentes++;
          continue;
        }
        existCargaSet.add(ck);
        valoresInserir.push([escolaId, destTurmaId, Number(co.disciplina_id), sem, Number(co.carga) || 1]);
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
    }

    // 3) AGRUPAMENTOS + COMPONENTES (IFA / Eletivas / Projetos — sem alunos/modulação)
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
        `SELECT id, semestre, nome, tipo, etapa_id, turno, capacidade${
          hasOrigemLegadaCol ? ", origem_disciplina_legada_id" : ""
        }
           FROM agrupamentos
          WHERE escola_id = ? AND ano_letivo = ? AND COALESCE(status, 'ABERTO') <> 'ENCERRADO'
          ORDER BY id ASC`,
        [escolaId, anoOrigem]
      );
      const [agrDestino] = await conn.query(
        `SELECT id, nome, turno, COALESCE(semestre, 1) AS semestre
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
        const k = chaveAgrupamento(ao.nome, ao.turno, ao.semestre);
        const existId = destAgrByKey.get(k);
        if (existId) {
          agrOrigemParaDestino.set(Number(ao.id), existId);
          relatorio.agrupamentos_reaproveitados++;
          continue;
        }

        let insAgr;
        if (hasOrigemLegadaCol) {
          [insAgr] = await conn.query(
            `INSERT INTO agrupamentos
               (escola_id, ano_letivo, semestre, nome, tipo, etapa_id, turno, capacidade, status, origem_disciplina_legada_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ABERTO', ?)`,
            [
              escolaId,
              anoDestino,
              Number(ao.semestre ?? 1),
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
              Number(ao.semestre ?? 1),
              ao.nome,
              ao.tipo || "IFA",
              ao.etapa_id || null,
              ao.turno,
              ao.capacidade ?? null,
            ]
          );
        }

        const novoAgrId = Number(insAgr.insertId);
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
    }

    // 4) VÍNCULOS DOCENTES DE PROFESSORES ATIVOS (professor_vinculos)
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

      for (const vo of vincOrig || []) {
        const sem = Number(vo.semestre ?? 0) || 0;
        const vk = chaveVinculo(vo.professor_id, vo.disciplina_id, vo.turno, sem);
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
            sem,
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

          // Remapeia blocos_simultaneos para os novos turma_id do ano_destino (descartando IDs órfãos do ano_origem)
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

      // Malha grade_base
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

      // Horários oficiais da Governança (governanca_ano_letivo_horarios)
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

    await conn.commit();
    return res.json({
      ok: true,
      ano_origem: anoOrigem,
      ano_destino: anoDestino,
      relatorio,
      message: `Estrutura clonada de ${anoOrigem} para ${anoDestino} com sucesso (${relatorio.turmas_criadas} turma(s) nova(s), ${relatorio.cargas_criadas} carga(s) horária(s) e ${relatorio.agrupamentos_criados} agrupamento(s)).`,
    });
  } catch (err) {
    try {
      await conn.rollback();
    } catch {}
    console.error("[POST /api/secretaria/virada-ano/executar] Erro:", err);
    return res.status(500).json({
      ok: false,
      message: "Falha ao executar a clonagem estrutural do ano letivo. Nenhuma alteração parcial foi gravada.",
    });
  } finally {
    conn.release();
  }
});

export default router;
