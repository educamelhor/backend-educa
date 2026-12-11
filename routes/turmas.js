// src/routes/turmas.js
import express from "express";
import pool from "../db.js";
import { resolverEtapaIdESerieOrdem } from "../services/onda1Fundacao2027Service.js";

const router = express.Router();


// Middleware para validar e forÃ§ar filtro por escola
function verificarEscola(req, res, next) {
  if (!req.user || !req.user.escola_id) {
    return res.status(403).json({ message: "Acesso negado: escola nÃ£o definida." });
  }
  next();
}




/**
 * ================================
 * LISTAR TURMAS (somente da escola)
 * GET /api/turmas
 * ================================
 */
router.get("/", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { filtro = "", ano = "" } = req.query;

    let sql = `
      SELECT
        t.id,
        t.nome AS turma,
        t.nome_oficial,
        t.etapa,
        t.etapa_id,
        t.ano,
        t.serie,
        t.serie_ordem,
        t.turno,
        COALESCE(t.regime, 'anual') AS regime,
        t.escola_id,
        e.nome AS escola
      FROM turmas t
      JOIN escolas e ON e.id = t.escola_id
      WHERE t.escola_id = ?
    `;
    const params = [escola_id];

    if (ano) {
      sql += " AND t.ano = ?";
      params.push(ano);
    }

    if (filtro) {
      sql += " AND (t.nome LIKE ? OR t.serie LIKE ? OR t.turno LIKE ?)";
      const likeFiltro = `%${filtro}%`;
      params.push(likeFiltro, likeFiltro, likeFiltro);
    }

    sql += " ORDER BY COALESCE(t.serie_ordem, 99), t.serie, t.nome";

    const [rows] = await pool.query(sql, params);
    return res.status(200).json(rows);
  } catch (err) {
    console.error("Erro ao listar turmas:", err);
    return res.status(500).json({ error: "NÃ£o foi possÃ­vel carregar as turmas" });
  }
});





/**
 * ================================
 * CRIAR TURMA (vinculada Ã  escola)
 * POST /api/turmas
 * ================================
 */
router.post("/", verificarEscola, async (req, res) => {
  try {
    const { nome, etapa, etapa_id = null, ano, serie, turno, regime = 'anual' } = req.body;
    const { escola_id } = req.user;
    const regimeValido = ['anual', 'semestral'].includes(regime) ? regime : 'anual';
    const { etapa_id: etapaIdCanon, serie_ordem: serieOrdemCanon } = await resolverEtapaIdESerieOrdem(
      pool,
      escola_id,
      { etapa, etapa_id, serie, nome }
    );

    const [result] = await pool.query(
      "INSERT INTO turmas (nome, etapa, etapa_id, ano, serie, serie_ordem, turno, regime, escola_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [nome, etapa, etapaIdCanon, ano, serie, serieOrdemCanon, turno, regimeValido, escola_id]
    );
    return res.status(201).json({ id: result.insertId, etapa_id: etapaIdCanon, serie_ordem: serieOrdemCanon });
  } catch (err) {
    console.error("Erro ao criar turma:", err);
    return res.status(500).json({ error: "Não foi possível criar a turma" });
  }
});






/**
 * ================================
 * EDITAR TURMA (somente da escola)
 * PUT /api/turmas/:id
 * ================================
 */
router.put("/:id", verificarEscola, async (req, res) => {
  try {
    const { id } = req.params;
    const { nome, etapa, etapa_id = null, ano, serie, turno, regime } = req.body;
    const { escola_id } = req.user;
    const regimeValido = ['anual', 'semestral'].includes(regime) ? regime : 'anual';
    const { etapa_id: etapaIdCanon, serie_ordem: serieOrdemCanon } = await resolverEtapaIdESerieOrdem(
      pool,
      escola_id,
      { etapa, etapa_id, serie, nome }
    );

    const [result] = await pool.query(
      "UPDATE turmas SET nome=?, etapa=?, etapa_id=?, ano=?, serie=?, serie_ordem=?, turno=?, regime=? WHERE id=? AND escola_id=?",
      [nome, etapa, etapaIdCanon, ano, serie, serieOrdemCanon, turno, regimeValido, id, escola_id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Turma nÃ£o encontrada ou nÃ£o pertence Ã  sua escola" });
    }

    // Sincroniza rótulo de turma/turno em planos_avaliacao vinculados por chave canônica turma_id
    await pool
      .query(
        "UPDATE planos_avaliacao SET turmas = ?, turno = ? WHERE escola_id = ? AND turma_id = ?",
        [nome, turno, escola_id, id]
      )
      .catch(() => {});

    return res.status(200).json({ message: "Turma atualizada com sucesso", etapa_id: etapaIdCanon, serie_ordem: serieOrdemCanon });
  } catch (err) {
    console.error("Erro ao atualizar turma:", err);
    return res.status(500).json({ error: "NÃ£o foi possÃ­vel atualizar a turma" });
  }
});





/**
 * ================================
 * EXCLUIR TURMA (somente da escola)
 * DELETE /api/turmas/:id
 * ================================
 */
router.delete("/:id", verificarEscola, async (req, res) => {
  try {
    const { id } = req.params;
    const { escola_id } = req.user;

    const [result] = await pool.query(
      "DELETE FROM turmas WHERE id=? AND escola_id=?",
      [id, escola_id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: "Turma nÃ£o encontrada ou nÃ£o pertence Ã  sua escola" });
    }

    return res.status(200).json({ message: "Turma excluÃ­da com sucesso" });
  } catch (err) {
    console.error("Erro ao excluir turma:", err);
    return res.status(500).json({ error: "NÃ£o foi possÃ­vel excluir a turma" });
  }
});

/**
 * ================================
 * LISTAR ALUNOS DE UMA TURMA
 * GET /api/turmas/:id/alunos
 * ================================
 * Busca alunos matriculados em uma turma especÃ­fica (ano letivo atual).
 * Fonte canÃ´nica: tabela `matriculas`.
 */
router.get("/:id/alunos", verificarEscola, async (req, res) => {
  try {
    const { id } = req.params;
    const { escola_id } = req.user;
    // Aceita 'ano' OU 'ano_letivo' (frontend pode enviar qualquer um dos dois)
    const anoLetivo = req.query.ano || req.query.ano_letivo || new Date().getFullYear();

    const rawIsAgr = req.query.is_agrupamento;
    const forceAgrupamento = rawIsAgr === "1" || rawIsAgr === "true" || rawIsAgr === true;
    const forceRegular = rawIsAgr === "0" || rawIsAgr === "false" || rawIsAgr === false;

    // 1) Verifica se o ID pertence a uma turma de agrupamento (respeitando ?is_agrupamento para evitar colisão de ID com turmas)
    if (!forceRegular) {
      try {
        let deveConsultarAgrupamento = forceAgrupamento;
        if (!deveConsultarAgrupamento) {
          const [[turmaExiste]] = await pool.query(
            "SELECT id FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
            [id, escola_id]
          );
          if (!turmaExiste) deveConsultarAgrupamento = true;
        }

        if (deveConsultarAgrupamento) {
          const [[agr]] = await pool.query(
            "SELECT id, nome, ano_letivo FROM agrupamentos WHERE id = ? AND escola_id = ?",
            [id, escola_id]
          );

          if (agr) {
            const [rowsAgr] = await pool.query(
              `
              SELECT
                a.id,
                a.estudante AS nome,
                a.codigo    AS matricula,
                a.atendimento_diferencial,
                a.foto,
                aa.turma_origem_id,
                t_origem.nome AS turma_origem_nome,
                COALESCE((SELECT MAX(CASE WHEN ra.consentimento_imagem = 1 AND ra.ativo = 1 THEN 1 ELSE 0 END) FROM responsaveis_alunos ra WHERE ra.aluno_id = a.id AND ra.escola_id = a.escola_id), 0) AS consentimento_imagem
              FROM agrupamento_alunos aa
              JOIN alunos a ON a.id = aa.aluno_id
              LEFT JOIN turmas t_origem ON t_origem.id = aa.turma_origem_id
              WHERE aa.agrupamento_id = ?
                AND aa.escola_id = ?
                AND aa.status = 'ativo'
                AND (a.status = 'ativo' OR a.status IS NULL)
              ORDER BY t_origem.nome ASC, a.estudante ASC
              `,
              [id, escola_id]
            );

            const aplicarLGPD = (lista) => lista.map(al => {
              const ok = Number(al.consentimento_imagem) === 1;
              return { ...al, foto: ok ? al.foto : null };
            });

            return res.json({ ok: true, alunos: aplicarLGPD(rowsAgr), is_agrupamento: true });
          }
        }
      } catch (agrErr) {
        console.warn("[turmas/:id/alunos] Fallback agrupamentos:", agrErr.message);
      }
    }

    // Query principal: status 'ativo' OU 'matriculado'
    const [rows] = await pool.query(
      `
      SELECT
        a.id,
        a.estudante AS nome,
        a.codigo    AS matricula,
        a.atendimento_diferencial,
        a.foto,
        COALESCE((SELECT MAX(CASE WHEN ra.consentimento_imagem = 1 AND ra.ativo = 1 THEN 1 ELSE 0 END) FROM responsaveis_alunos ra WHERE ra.aluno_id = a.id AND ra.escola_id = a.escola_id), 0) AS consentimento_imagem
      FROM matriculas m
      INNER JOIN alunos a ON a.id = m.aluno_id
      WHERE m.turma_id   = ?
        AND m.escola_id  = ?
        AND m.ano_letivo = ?
        AND m.status IN ('ativo', 'matriculado')
        AND (a.status = 'ativo' OR a.status IS NULL)
      ORDER BY a.estudante ASC
      `,
      [id, escola_id, anoLetivo]
    );

    const aplicarLGPD = (lista) => lista.map(al => {
      const ok = Number(al.consentimento_imagem) === 1;
      return { ...al, foto: ok ? al.foto : null };
    });

    if (rows.length > 0) {
      return res.json({ ok: true, alunos: aplicarLGPD(rows) });
    }

    // Fallback: se a query principal retornou vazio, tenta SEM filtro de status
    // (cobre casos onde o status foi gravado com valor diferente do esperado)
      const [rowsFallback] = await pool.query(
        `
        SELECT
          a.id,
          a.estudante AS nome,
          a.codigo    AS matricula,
          a.atendimento_diferencial,
          a.foto,
          COALESCE((SELECT MAX(CASE WHEN ra.consentimento_imagem = 1 AND ra.ativo = 1 THEN 1 ELSE 0 END) FROM responsaveis_alunos ra WHERE ra.aluno_id = a.id AND ra.escola_id = a.escola_id), 0) AS consentimento_imagem
        FROM matriculas m
        INNER JOIN alunos a ON a.id = m.aluno_id
        WHERE m.turma_id   = ?
          AND m.escola_id  = ?
          AND m.ano_letivo = ?
          AND (a.status = 'ativo' OR a.status IS NULL)
        ORDER BY a.estudante ASC
        `,
        [id, escola_id, anoLetivo]
      );
      if (rowsFallback.length > 0) {
        return res.json({ ok: true, alunos: aplicarLGPD(rowsFallback), fallback: "sem-status" });
      }

    // === Fallback 3: por NOME da turma ===
    // Cobre o caso onde o aluno foi matriculado com id de uma turma diferente
    // mas com o mesmo nome (ex: dois registros de "7 ANO A" na tabela turmas).
    // Isso acontece quando a secretaria usa um turma_id e a modulacao usa outro.
    const [[turmaNomeRow]] = await pool.query(
      "SELECT nome FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escola_id]
    );
    if (turmaNomeRow?.nome) {
      const [rowsByNome] = await pool.query(
        `SELECT DISTINCT a.id, a.estudante AS nome, a.codigo AS matricula, a.atendimento_diferencial, a.foto, COALESCE((SELECT MAX(CASE WHEN ra.consentimento_imagem = 1 AND ra.ativo = 1 THEN 1 ELSE 0 END) FROM responsaveis_alunos ra WHERE ra.aluno_id = a.id AND ra.escola_id = a.escola_id), 0) AS consentimento_imagem
         FROM matriculas m
         INNER JOIN alunos a ON a.id = m.aluno_id
         INNER JOIN turmas t ON t.id = m.turma_id
         WHERE t.nome       = ?
           AND m.escola_id  = ?
           AND m.ano_letivo = ?
           AND (a.status = 'ativo' OR a.status IS NULL)
         ORDER BY a.estudante ASC`,
        [turmaNomeRow.nome, escola_id, anoLetivo]
      );
      return res.json({ ok: true, alunos: aplicarLGPD(rowsByNome), fallback: "nome-turma" });
    }

    return res.json({ ok: true, alunos: [] });
  } catch (err) {
    console.error("Erro ao listar alunos da turma:", err);
    return res.status(500).json({ ok: false, error: "NÃ£o foi possÃ­vel carregar os alunos da turma." });
  }
});

/**
 * ==========================================
 * ATUALIZAR NOME OFICIAL DA TURMA (Mapeamento)
 * PATCH /api/turmas/:id/nome-oficial
 * ==========================================
 */
router.patch("/:id/nome-oficial", verificarEscola, async (req, res) => {
  try {
    const { id } = req.params;
    const { nome_oficial } = req.body;
    const { escola_id } = req.user;

    await pool.query(
      "UPDATE turmas SET nome_oficial = ? WHERE id = ? AND escola_id = ?",
      [nome_oficial, id, escola_id]
    );

    return res.status(200).json({ success: true, message: "Nome oficial da turma atualizado com sucesso." });
  } catch (err) {
    console.error("Erro ao atualizar nome oficial da turma:", err);
    return res.status(500).json({ error: "NÃ£o foi possÃ­vel atualizar o nome oficial da turma." });
  }
});


/**
 * DIAGNOSTICO TEMPORARIO — GET /api/turmas/diagnostico/aluno?codigo=488943
 * Remove apos resolver o bug.
 */
router.get("/diagnostico/aluno", verificarEscola, async (req, res) => {
  try {
    const { codigo } = req.query;
    const { escola_id } = req.user;
    if (!codigo) return res.status(400).json({ error: "Informe o codigo." });
    const [[aluno]] = await pool.query(
      "SELECT id, codigo, estudante, turma_id AS turma_id_alunos, status FROM alunos WHERE codigo = ? AND escola_id = ?",
      [codigo, escola_id]
    );
    if (!aluno) return res.json({ ok: false, msg: "Aluno nao encontrado." });
    const [matriculas] = await pool.query(
      "SELECT m.id, m.turma_id, m.ano_letivo, m.status, t.nome AS turma_nome, t.turno FROM matriculas m LEFT JOIN turmas t ON t.id = m.turma_id WHERE m.aluno_id = ? AND m.escola_id = ? ORDER BY m.ano_letivo DESC",
      [aluno.id, escola_id]
    );
    return res.json({ ok: true, aluno, matriculas });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;

