// routes/matriculas.js
// ──────────────────────────────────────────────────────────────────────────────
// EDUCA.MELHOR — Router dedicado para Matrículas Escolares
//
// Governança & Conformidade Normativa (Orientada a Políticas Institucionais):
//   • Resolução CNE/CEB nº 2, de 09/10/2018 (STF — ADC 17 e ADPF 292):
//     Validação de corte etário nacional obrigatório em 31 de março
//     (4 anos completos até 31/03 para Pré-Escola / 1º Período; 5 anos para
//      2º Período; 6 anos completos até 31/03 para 1º Ano do Ensino Fundamental),
//     dispensada automaticamente quando houver histórico de progressão/matrícula
//     anterior comprovada ou mediante justificativa legal expressa auditada.
//   • Portaria SEEDF nº 1.389/2025 + Lei Federal nº 15.360/2026 (Art. 25-A da LDB):
//     Respeito à capacidade máxima da turma (quando definida) com redução automática
//     de lotação na presença de estudantes público-alvo da Educação Especial / AEE.
//
// Endpoints:
//   GET  /api/matriculas/anos          — anos letivos disponíveis para a escola
//   GET  /api/matriculas               — matrículas filtráveis (aluno, ano, turma)
//   POST /api/matriculas               — cria ou atualiza matrícula com validação normativa
//   PUT  /api/matriculas/:id           — atualiza status ou transfere turma de matrícula
// ──────────────────────────────────────────────────────────────────────────────

import express from "express";
import pool from "../db.js";
import matriculasProjetosRouter from "./matriculasProjetos.js";
import {
  resolverPoliticaSecretariaEscola,
  classificarModalidadeEEtapa,
  validarCorteEtario31Marco,
  avaliarLotacaoTurmaComReducaoAee,
} from "../services/politicaSecretariaService.js";

const router = express.Router();

// Submódulo PROJETOS (Novo Ensino Médio: IFA, Eletiva, PCA, Projeto de Vida, PDs, Clubes)
router.use("/projetos", matriculasProjetosRouter);

function anoLetivoPadrao() {
  const hoje = new Date();
  const mes = hoje.getMonth() + 1; // 1–12
  return mes <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
}

let _auditoriaExcecoesReady = false;
async function ensureMatriculasAuditoriaTable(executor = pool) {
  if (_auditoriaExcecoesReady) return;
  try {
    await executor.query(`
      CREATE TABLE IF NOT EXISTS matriculas_excecoes_auditoria (
        id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        escola_id     INT NOT NULL,
        matricula_id  BIGINT UNSIGNED NULL DEFAULT NULL,
        aluno_id      BIGINT UNSIGNED NOT NULL,
        turma_id      INT NOT NULL,
        ano_letivo    SMALLINT UNSIGNED NOT NULL,
        regra_codigo  VARCHAR(60) NOT NULL,
        tipo_excecao  VARCHAR(40) NOT NULL DEFAULT 'AMPARO_NORMATIVO',
        justificativa VARCHAR(600) NOT NULL,
        detalhes_json JSON NULL DEFAULT NULL,
        usuario_id    INT NULL DEFAULT NULL,
        created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_mea_escola_ano (escola_id, ano_letivo),
        INDEX idx_mea_aluno (aluno_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    _auditoriaExcecoesReady = true;
  } catch (err) {
    console.warn("[matriculas] Aviso ao garantir matriculas_excecoes_auditoria:", err?.message);
  }
}

function extrairCapacidadeTurmaRow(turmaRow = {}) {
  const candidatos = [
    turmaRow?.capacidade,
    turmaRow?.capacidade_maxima,
    turmaRow?.limite_vagas,
    turmaRow?.vagas,
  ];
  for (const val of candidatos) {
    if (val !== null && val !== undefined && val !== "" && Number(val) > 0) {
      return Number(val);
    }
  }
  return null;
}

function estudantePossuiIndicadorAee(alunoRow = {}) {
  if (Number(alunoRow?.atendimento_diferencial) === 1) return true;
  const aneesTxt = String(alunoRow?.anees || "").trim();
  return aneesTxt.length > 0;
}

/**
 * Verifica no histórico relacional (`matriculas`) se o estudante já possui
 * progressão escolar anterior ou matrícula ativa equivalente no mesmo ano
 * (ex.: remanejamento interno entre 1º Ano A -> 1º Ano B).
 */
async function verificarHistoricoProgressaoEstudante(
  executor,
  { alunoId, anoLetivoAlvo, turmaDestino }
) {
  const [histRows] = await executor.query(
    `SELECT m.id, m.escola_id, m.turma_id, m.ano_letivo, m.status,
            t.etapa, t.serie, t.serie_ordem, t.nome
       FROM matriculas m
       LEFT JOIN turmas t ON t.id = m.turma_id
      WHERE m.aluno_id = ?
        AND LOWER(COALESCE(m.status, 'ativo')) NOT IN ('cancelado', 'cancelada', 'excluido', 'inativo')`,
    [Number(alunoId)]
  );

  if (!histRows || histRows.length === 0) {
    return false;
  }

  const classifDestino = classificarModalidadeEEtapa(turmaDestino);

  for (const h of histRows) {
    const anoHist = Number(h.ano_letivo);
    // 1) Possui matrícula válida em ano letivo anterior (progressão / continuidade escolar)
    if (anoHist > 0 && anoHist < Number(anoLetivoAlvo)) {
      return true;
    }
    // 2) Remanejamento dentro do mesmo ano letivo e da mesma etapa/série já admitida
    if (
      anoHist === Number(anoLetivoAlvo) &&
      Number(h.turma_id) !== Number(turmaDestino?.id)
    ) {
      const classifHist = classificarModalidadeEEtapa(h);
      if (
        classifDestino.corteEtarioAlvo &&
        classifHist.corteEtarioAlvo &&
        classifDestino.corteEtarioAlvo.codigo === classifHist.corteEtarioAlvo.codigo
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Executa a validação normativa completa (Corte Etário 31/03 + Lotação com Redução AEE)
 * sob lock transacional da turma de destino.
 */
async function validarRequisitosNormativosMatricula(
  conn,
  {
    escolaId,
    alunoId,
    turmaId,
    anoLetivo,
    body = {},
  }
) {
  const [[turma]] = await conn.query(
    `SELECT *
       FROM turmas
      WHERE id = ? AND escola_id = ?
      LIMIT 1
      FOR UPDATE`,
    [Number(turmaId), Number(escolaId)]
  );
  if (!turma) {
    return {
      ok: false,
      status: 404,
      payload: { ok: false, message: "Turma selecionada não encontrada nesta unidade escolar." },
    };
  }

  const [[aluno]] = await conn.query(
    `SELECT id,
            codigo,
            estudante,
            escola_id,
            DATE_FORMAT(data_nascimento, '%Y-%m-%d') AS data_nascimento_iso,
            atendimento_diferencial,
            anees
       FROM alunos
      WHERE id = ?
      LIMIT 1`,
    [Number(alunoId)]
  );
  if (!aluno) {
    return {
      ok: false,
      status: 404,
      payload: { ok: false, message: "Estudante não encontrado." },
    };
  }

  if (
    aluno.escola_id &&
    Number(aluno.escola_id) !== Number(escolaId) &&
    body.permitir_transferencia_externa !== true
  ) {
    return {
      ok: false,
      status: 403,
      payload: {
        ok: false,
        message: "O estudante informado pertence a outra unidade escolar.",
      },
    };
  }

  const politica = await resolverPoliticaSecretariaEscola(conn, escolaId, anoLetivo);

  // 1) Validação de Corte Etário Nacional (31 de março — Res. CNE/CEB nº 2/2018)
  const possuiHistorico = await verificarHistoricoProgressaoEstudante(conn, {
    alunoId,
    anoLetivoAlvo: anoLetivo,
    turmaDestino: turma,
  });

  const justificativaCorte =
    body.justificativa_corte_etario ??
    body.justificativa_legal ??
    body.motivo_excecao_corte_etario ??
    "";
  const tipoExcecaoCorte =
    body.tipo_excecao_corte_etario ?? body.tipo_excecao_legal ?? null;

  const dataNascEfetiva =
    aluno.data_nascimento_iso && !String(aluno.data_nascimento_iso).startsWith("0000")
      ? aluno.data_nascimento_iso
      : body.data_nascimento
      ? String(body.data_nascimento).trim().slice(0, 10)
      : null;

  const corteCheck = validarCorteEtario31Marco({
    turma,
    anoLetivo,
    dataNascimentoIso: dataNascEfetiva,
    possuiHistoricoAnterior: possuiHistorico,
    justificativaLegal: justificativaCorte,
    tipoExcecao: tipoExcecaoCorte,
    politica,
  });

  if (!corteCheck.ok) {
    return {
      ok: false,
      status: corteCheck.status || 422,
      payload: {
        ok: false,
        code: corteCheck.code,
        requer_justificativa_legal: Boolean(corteCheck.requer_justificativa_legal),
        message: corteCheck.message,
        detalhes: corteCheck.detalhes,
      },
    };
  }

  // 2) Validação de Capacidade Máxima da Turma e Redução Automática por AEE
  const [ocupacaoRows] = await conn.query(
    `SELECT m.aluno_id,
            a.atendimento_diferencial,
            a.anees
       FROM matriculas m
       JOIN alunos a ON a.id = m.aluno_id
      WHERE m.escola_id = ?
        AND m.turma_id = ?
        AND m.ano_letivo = ?
        AND LOWER(COALESCE(m.status, 'ativo')) IN ('ativo', 'matriculado')
        AND (a.status = 'ativo' OR a.status IS NULL)
        AND m.aluno_id <> ?`,
    [Number(escolaId), Number(turmaId), Number(anoLetivo), Number(alunoId)]
  );

  const matriculadosAtivos = (ocupacaoRows || []).length;
  const estudantesAeeAtivos = (ocupacaoRows || []).filter(estudantePossuiIndicadorAee).length;
  const alunoNovoEhAee = estudantePossuiIndicadorAee(aluno);
  const capacidadeBase = extrairCapacidadeTurmaRow(turma);

  const lotacaoCheck = avaliarLotacaoTurmaComReducaoAee({
    capacidadeBase,
    matriculadosAtivos,
    estudantesAeeAtivos,
    alunoNovoEhAee,
    justificativaLotacao: body.justificativa_lotacao || "",
    politica,
  });

  if (!lotacaoCheck.ok) {
    return {
      ok: false,
      status: lotacaoCheck.status || 409,
      payload: {
        ok: false,
        code: lotacaoCheck.code,
        requer_justificativa_legal: Boolean(lotacaoCheck.requer_justificativa_legal),
        message: lotacaoCheck.message,
        lotacao: lotacaoCheck.lotacao,
      },
    };
  }

  return {
    ok: true,
    turma,
    aluno,
    politica,
    corteCheck,
    lotacaoCheck,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/matriculas/anos
// Retorna lista de anos letivos disponíveis para a escola (para popular filtros UI)
// ─────────────────────────────────────────────────────────────────────────────
router.get("/anos", async (req, res) => {
  try {
    const escola_id = Number(req.user?.escola_id || 0);
    if (!escola_id) {
      return res.status(403).json({ message: "Acesso negado: escola não definida." });
    }
    const [[matRows], [turmaRows], [agrRows]] = await Promise.all([
      pool.query(
        `SELECT DISTINCT ano_letivo AS ano FROM matriculas WHERE escola_id = ? AND ano_letivo IS NOT NULL`,
        [escola_id]
      ),
      pool
        .query(
          `SELECT DISTINCT CAST(ano AS UNSIGNED) AS ano FROM turmas WHERE escola_id = ? AND ano IS NOT NULL`,
          [escola_id]
        )
        .catch(() => [[]]),
      pool
        .query(
          `SELECT DISTINCT ano_letivo AS ano FROM agrupamentos WHERE escola_id = ? AND ano_letivo IS NOT NULL`,
          [escola_id]
        )
        .catch(() => [[]]),
    ]);

    const padrao = anoLetivoPadrao();
    const proximoAno = padrao + 1;
    const anosSet = new Set([padrao, proximoAno]);

    for (const r of [...(matRows || []), ...(turmaRows || []), ...(agrRows || [])]) {
      const n = Number(r?.ano);
      if (Number.isInteger(n) && n >= 2020 && n <= 2100) {
        anosSet.add(n);
      }
    }

    const anos = Array.from(anosSet).sort((a, b) => b - a);
    return res.json(anos);
  } catch (err) {
    console.error("[matriculas] Erro ao listar anos:", err);
    return res.status(500).json({ message: "Erro ao buscar anos letivos." });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/matriculas?aluno_id=&ano_letivo=&turma_id=
// Histórico de matrículas (filtrável). Usado para exibir histórico de um aluno.
// ─────────────────────────────────────────────────────────────────────────────
router.get("/", async (req, res) => {
  try {
    const escola_id = Number(req.user?.escola_id || 0);
    if (!escola_id) {
      return res.status(403).json({ message: "Acesso negado: escola não definida." });
    }
    const { aluno_id, ano_letivo, turma_id } = req.query;

    const where = ["m.escola_id = ?"];
    const params = [escola_id];

    if (aluno_id) {
      where.push("m.aluno_id = ?");
      params.push(Number(aluno_id));
    }
    if (turma_id) {
      where.push("m.turma_id = ?");
      params.push(Number(turma_id));
    }
    if (ano_letivo) {
      where.push("m.ano_letivo = ?");
      params.push(Number(ano_letivo));
    }

    const [rows] = await pool.query(
      `SELECT
         m.id,
         m.aluno_id,
         m.turma_id,
         m.ano_letivo,
         m.status,
         m.created_at,
         a.codigo       AS aluno_codigo,
         a.estudante    AS aluno_nome,
         t.nome         AS turma_nome,
         t.turno        AS turma_turno,
         t.serie        AS turma_serie
       FROM matriculas m
       JOIN alunos  a ON a.id = m.aluno_id
       JOIN turmas  t ON t.id = m.turma_id
       WHERE ${where.join(" AND ")}
       ORDER BY m.ano_letivo DESC, a.estudante`,
      params
    );
    return res.json(rows);
  } catch (err) {
    console.error("[matriculas] Erro ao listar:", err);
    return res.status(500).json({ message: "Erro ao buscar matrículas." });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/matriculas
// Body: { aluno_id, turma_id, ano_letivo?, status?, justificativa_corte_etario?,
//         tipo_excecao_corte_etario?, justificativa_lotacao? }
// Cria nova matrícula ou atualiza caso já exista (idempotente via ON DUPLICATE KEY)
// ─────────────────────────────────────────────────────────────────────────────
router.post("/", async (req, res) => {
  const escola_id = Number(req.user?.escola_id || 0);
  if (!escola_id) {
    return res.status(403).json({ message: "Acesso negado: escola não definida." });
  }

  const body = req.body || {};
  const {
    aluno_id,
    turma_id,
    ano_letivo = anoLetivoPadrao(),
    status = "ativo",
  } = body;

  if (!aluno_id || !turma_id) {
    return res
      .status(400)
      .json({ message: "aluno_id e turma_id são obrigatórios." });
  }

  const anoNum = Number(ano_letivo) || anoLetivoPadrao();
  const statusNorm = String(status || "ativo").trim();
  const ehMatriculaAtiva = ["ativo", "matriculado"].includes(statusNorm.toLowerCase());

  let conn = null;
  let inTransaction = false;

  try {
    await ensureMatriculasAuditoriaTable(pool);
    conn = await pool.getConnection();
    await conn.beginTransaction();
    inTransaction = true;

    let validacao = null;
    if (ehMatriculaAtiva) {
      validacao = await validarRequisitosNormativosMatricula(conn, {
        escolaId: escola_id,
        alunoId: Number(aluno_id),
        turmaId: Number(turma_id),
        anoLetivo: anoNum,
        body,
      });

      if (!validacao.ok) {
        await conn.rollback();
        inTransaction = false;
        return res.status(validacao.status).json(validacao.payload);
      }
    }

    const [result] = await conn.query(
      `INSERT INTO matriculas (escola_id, aluno_id, turma_id, ano_letivo, status)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         id         = LAST_INSERT_ID(id),
         status     = VALUES(status),
         updated_at = CURRENT_TIMESTAMP`,
      [escola_id, Number(aluno_id), Number(turma_id), anoNum, statusNorm]
    );

    const matriculaId = result.insertId || null;
    const usuarioId = Number(req.user?.usuario_id ?? req.user?.id ?? 0) || null;

    if (validacao?.corteCheck?.excecao_aplicada) {
      await conn.query(
        `INSERT INTO matriculas_excecoes_auditoria
           (escola_id, matricula_id, aluno_id, turma_id, ano_letivo, regra_codigo, tipo_excecao, justificativa, detalhes_json, usuario_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?)`,
        [
          escola_id,
          matriculaId,
          Number(aluno_id),
          Number(turma_id),
          anoNum,
          validacao.corteCheck.detalhes?.regra_codigo || "CORTE_ETARIO_31_MARCO",
          validacao.corteCheck.tipo_excecao || "AMPARO_NORMATIVO",
          String(validacao.corteCheck.justificativa).slice(0, 600),
          JSON.stringify(validacao.corteCheck.detalhes || {}),
          usuarioId,
        ]
      );
    }

    if (validacao?.lotacaoCheck?.excecao_lotacao_aplicada) {
      await conn.query(
        `INSERT INTO matriculas_excecoes_auditoria
           (escola_id, matricula_id, aluno_id, turma_id, ano_letivo, regra_codigo, tipo_excecao, justificativa, detalhes_json, usuario_id)
         VALUES (?, ?, ?, ?, ?, 'CAPACIDADE_TURMA_AEE', 'AMPARO_NORMATIVO', ?, CAST(? AS JSON), ?)`,
        [
          escola_id,
          matriculaId,
          Number(aluno_id),
          Number(turma_id),
          anoNum,
          String(validacao.lotacaoCheck.justificativa).slice(0, 600),
          JSON.stringify(validacao.lotacaoCheck.lotacao || {}),
          usuarioId,
        ]
      );
    }

    await conn.commit();
    inTransaction = false;

    return res.status(201).json({
      ok: true,
      message: "Matrícula registrada com sucesso.",
      id: matriculaId,
      aluno_id: Number(aluno_id),
      turma_id: Number(turma_id),
      ano_letivo: anoNum,
      status: statusNorm,
      ...(validacao?.corteCheck?.aplicavel
        ? {
            corte_etario: {
              aplicavel: true,
              dispensado_por_historico: Boolean(validacao.corteCheck.dispensado_por_historico),
              excecao_aplicada: Boolean(validacao.corteCheck.excecao_aplicada),
            },
          }
        : {}),
      ...(validacao?.lotacaoCheck?.lotacao
        ? { lotacao_turma: validacao.lotacaoCheck.lotacao }
        : {}),
    });
  } catch (err) {
    if (conn && inTransaction) {
      try {
        await conn.rollback();
      } catch {
        // rollback silencioso
      }
    }
    console.error("[matriculas] Erro ao criar:", err);
    return res.status(500).json({ message: "Erro ao registrar matrícula." });
  } finally {
    if (conn) {
      conn.release();
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /api/matriculas/:id
// Body: { status?, turma_id?, justificativa_corte_etario?, justificativa_lotacao? }
// Atualiza campos de uma matrícula existente (troca de turma, mudança de status)
// ─────────────────────────────────────────────────────────────────────────────
router.put("/:id", async (req, res) => {
  const escola_id = Number(req.user?.escola_id || 0);
  if (!escola_id) {
    return res.status(403).json({ message: "Acesso negado: escola não definida." });
  }

  const { id } = req.params;
  const body = req.body || {};
  const { status, turma_id } = body;

  const campos = [];
  const valores = [];

  if (typeof status !== "undefined") {
    campos.push("status = ?");
    valores.push(status);
  }
  if (typeof turma_id !== "undefined") {
    campos.push("turma_id = ?");
    valores.push(Number(turma_id));
  }

  if (campos.length === 0) {
    return res.status(400).json({ message: "Nenhum campo para atualizar." });
  }

  let conn = null;
  let inTransaction = false;

  try {
    await ensureMatriculasAuditoriaTable(pool);
    conn = await pool.getConnection();
    await conn.beginTransaction();
    inTransaction = true;

    const [[atual]] = await conn.query(
      `SELECT id, aluno_id, turma_id, ano_letivo, status
         FROM matriculas
        WHERE id = ? AND escola_id = ?
        LIMIT 1
        FOR UPDATE`,
      [Number(id), escola_id]
    );

    if (!atual) {
      await conn.rollback();
      inTransaction = false;
      return res.status(404).json({ message: "Matrícula não encontrada." });
    }

    const novoStatus = typeof status !== "undefined" ? String(status).trim() : String(atual.status || "ativo");
    const novaTurmaId = typeof turma_id !== "undefined" ? Number(turma_id) : Number(atual.turma_id);
    const mudandoDeTurma = typeof turma_id !== "undefined" && novaTurmaId !== Number(atual.turma_id);
    const reativando =
      !["ativo", "matriculado"].includes(String(atual.status || "").toLowerCase()) &&
      ["ativo", "matriculado"].includes(novoStatus.toLowerCase());

    if (
      (mudandoDeTurma || reativando) &&
      ["ativo", "matriculado"].includes(novoStatus.toLowerCase())
    ) {
      const validacao = await validarRequisitosNormativosMatricula(conn, {
        escolaId: escola_id,
        alunoId: Number(atual.aluno_id),
        turmaId: novaTurmaId,
        anoLetivo: Number(atual.ano_letivo),
        body,
      });

      if (!validacao.ok) {
        await conn.rollback();
        inTransaction = false;
        return res.status(validacao.status).json(validacao.payload);
      }

      const usuarioId = Number(req.user?.usuario_id ?? req.user?.id ?? 0) || null;
      if (validacao.corteCheck?.excecao_aplicada) {
        await conn.query(
          `INSERT INTO matriculas_excecoes_auditoria
             (escola_id, matricula_id, aluno_id, turma_id, ano_letivo, regra_codigo, tipo_excecao, justificativa, detalhes_json, usuario_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?)`,
          [
            escola_id,
            Number(atual.id),
            Number(atual.aluno_id),
            novaTurmaId,
            Number(atual.ano_letivo),
            validacao.corteCheck.detalhes?.regra_codigo || "CORTE_ETARIO_31_MARCO",
            validacao.corteCheck.tipo_excecao || "AMPARO_NORMATIVO",
            String(validacao.corteCheck.justificativa).slice(0, 600),
            JSON.stringify(validacao.corteCheck.detalhes || {}),
            usuarioId,
          ]
        );
      }
      if (validacao.lotacaoCheck?.excecao_lotacao_aplicada) {
        await conn.query(
          `INSERT INTO matriculas_excecoes_auditoria
             (escola_id, matricula_id, aluno_id, turma_id, ano_letivo, regra_codigo, tipo_excecao, justificativa, detalhes_json, usuario_id)
           VALUES (?, ?, ?, ?, ?, 'CAPACIDADE_TURMA_AEE', 'AMPARO_NORMATIVO', ?, CAST(? AS JSON), ?)`,
          [
            escola_id,
            Number(atual.id),
            Number(atual.aluno_id),
            novaTurmaId,
            Number(atual.ano_letivo),
            String(validacao.lotacaoCheck.justificativa).slice(0, 600),
            JSON.stringify(validacao.lotacaoCheck.lotacao || {}),
            usuarioId,
          ]
        );
      }
    }

    const paramsUpdate = [...valores, Number(id), escola_id];
    await conn.query(
      `UPDATE matriculas
          SET ${campos.join(", ")}, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND escola_id = ?`,
      paramsUpdate
    );

    await conn.commit();
    inTransaction = false;

    return res.json({ ok: true, message: "Matrícula atualizada com sucesso." });
  } catch (err) {
    if (conn && inTransaction) {
      try {
        await conn.rollback();
      } catch {
        // rollback silencioso
      }
    }
    console.error("[matriculas] Erro ao atualizar:", err);
    return res.status(500).json({ message: "Erro ao atualizar matrícula." });
  } finally {
    if (conn) {
      conn.release();
    }
  }
});

export default router;
