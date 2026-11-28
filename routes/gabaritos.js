// ============================================================================
// GABARITO — Correção + Resultados
// Salva na tabela nova `gabarito_respostas` (vinculada a `gabarito_avaliacoes`)
// ============================================================================

import express from "express";
import pool from "../db.js";
import { calcularCorrecaoGabarito } from "../utils/gabaritoScoring.js";

const router = express.Router();

// Middleware para verificar escola
function verificarEscola(req, res, next) {
  if (!req.user || !req.user.escola_id) {
    return res.status(403).json({ error: "Acesso negado: escola não definida." });
  }
  next();
}

// ─── POST /api/gabaritos/corrigir ────────────────────────────────────────────
// Salva o resultado da correção de um aluno na tabela gabarito_respostas
// Aceita tanto o formato novo (avaliacao_id) quanto o antigo (gabaritoOficial)
router.post("/corrigir", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;

  const {
    avaliacao_id,
    codigo_aluno,
    nome_aluno,
    turma_id,
    turma_nome,
    respostas_aluno,
    acertos,
    total_questoes,
    nota,
    acertos_por_disciplina,
    detalhes,
    avisos,
    // Campos legados (compat)
    respostasAluno,
    gabaritoOficial,
    codigoAluno,
    nome,
    turma,
    nomeGabarito,
  } = req.body;

  // ─── FORMATO NOVO (gabarito_respostas) ───
  if (avaliacao_id) {
    const codAluno = codigo_aluno || codigoAluno;
    const respostas = respostas_aluno || respostasAluno;

    if (!codAluno || !Array.isArray(respostas)) {
      return res.status(400).json({ error: "codigo_aluno e respostas_aluno são obrigatórios." });
    }

    try {
      // Recalcular no servidor com base na configuração oficial da avaliação (suporta ME, C/E, Mista e penalidade_ce)
      let acertosFinal = acertos || 0;
      let totalQuestoesFinal = total_questoes || respostas.length;
      let notaFinal = nota || 0;
      let acertosDiscFinal = acertos_por_disciplina || null;
      let detalhesFinal = detalhes || null;

      const [[av]] = await pool.query(
        `SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
        [avaliacao_id, escola_id]
      );
      if (av && av.gabarito_oficial) {
        const calc = calcularCorrecaoGabarito({
          respostasAluno: respostas,
          gabaritoOficial: safeJson(av.gabarito_oficial) || [],
          numQuestoes: av.num_questoes,
          notaTotal: av.nota_total,
          disciplinasConfig: safeJson(av.disciplinas_config) || [],
          questoesCanceladas: safeJson(av.questoes_canceladas) || [],
          formatoQuestoes: av.formato_questoes || "multipla_escolha",
          questoesCe: safeJson(av.questoes_ce),
          penalidadeCe: Number(av.penalidade_ce) ? 1 : 0,
        });
        acertosFinal = calc.acertos;
        totalQuestoesFinal = calc.numQuestoesEfetivas;
        notaFinal = calc.nota;
        acertosDiscFinal = calc.acertosPorDisciplina;
        detalhesFinal = calc.detalhes;
      }

      // UPSERT: atualiza se já existe resultado para este aluno nesta avaliação
      await pool.query(
        `INSERT INTO gabarito_respostas 
          (avaliacao_id, escola_id, codigo_aluno, nome_aluno, turma_id, turma_nome,
           respostas_aluno, acertos, total_questoes, nota, acertos_por_disciplina, detalhes, avisos, origem)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'omr')
         ON DUPLICATE KEY UPDATE
           nome_aluno = VALUES(nome_aluno),
           turma_id = VALUES(turma_id),
           turma_nome = VALUES(turma_nome),
           respostas_aluno = VALUES(respostas_aluno),
           acertos = VALUES(acertos),
           total_questoes = VALUES(total_questoes),
           nota = VALUES(nota),
           acertos_por_disciplina = VALUES(acertos_por_disciplina),
           detalhes = VALUES(detalhes),
           avisos = VALUES(avisos),
           corrigido_em = CURRENT_TIMESTAMP`,
        [
          avaliacao_id,
          escola_id,
          codAluno,
          nome_aluno || nome || null,
          turma_id || null,
          turma_nome || turma || null,
          JSON.stringify(respostas),
          acertosFinal,
          totalQuestoesFinal,
          notaFinal,
          acertosDiscFinal ? JSON.stringify(acertosDiscFinal) : null,
          detalhesFinal ? JSON.stringify(detalhesFinal) : null,
          avisos ? JSON.stringify(avisos) : null,
        ]
      );

      // Atualizar status da avaliação para "em_correcao" se ainda estiver como "publicada"
      await pool.query(
        `UPDATE gabarito_avaliacoes SET status = 'em_correcao' 
         WHERE id = ? AND escola_id = ? AND status = 'publicada'`,
        [avaliacao_id, escola_id]
      );

      return res.json({ success: true, saved: true, message: "Resultado salvo com sucesso." });
    } catch (err) {
      console.error("Erro ao salvar resultado (gabarito_respostas):", err);
      return res.status(500).json({ error: "Erro ao salvar resultado." });
    }
  }

  // ─── FORMATO LEGADO (gabaritos_corrigidos) ───
  if (Array.isArray(respostasAluno) && Array.isArray(gabaritoOficial)) {
    let notaCalc = 0;
    const correcao = respostasAluno.map((resposta, i) => {
      const correto = gabaritoOficial[i] || "-";
      const acertou = resposta === correto;
      if (acertou) notaCalc++;
      return { numero: i + 1, resposta, correto, acertou };
    });

    try {
      await pool.query(
        `INSERT INTO gabaritos_corrigidos 
          (codigo_aluno, nome_aluno, turma, respostas_aluno, gabarito_oficial, nome_gabarito, acertos, detalhes_correcao, escola_id) 
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          codigoAluno, nome, turma,
          respostasAluno.join(","), gabaritoOficial.join(","),
          nomeGabarito, notaCalc, JSON.stringify(correcao), escola_id,
        ]
      );
      return res.json({ nota: notaCalc, correcao, saved: true });
    } catch (err) {
      console.error("Erro ao salvar (legado):", err);
      return res.status(500).json({ error: "Erro ao salvar no banco." });
    }
  }

  return res.status(400).json({ error: "Formato de dados inválido." });
});

// ─── GET /api/gabaritos/resultados?avaliacao_id=X ────────────────────────────
// Retorna todos os resultados de uma avaliação específica
router.get("/resultados", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const { avaliacao_id } = req.query;

  if (!avaliacao_id) {
    return res.status(400).json({ error: "avaliacao_id é obrigatório." });
  }

  try {
    const [rows] = await pool.query(
      `SELECT r.*, a.titulo as avaliacao_titulo, a.num_questoes, a.nota_total,
              a.gabarito_oficial, a.disciplinas_config,
              a.formato_questoes, a.questoes_ce, a.penalidade_ce
       FROM gabarito_respostas r
       JOIN gabarito_avaliacoes a ON a.id = r.avaliacao_id
       WHERE r.avaliacao_id = ? AND r.escola_id = ?
       ORDER BY r.nota DESC, r.acertos DESC`,
      [avaliacao_id, escola_id]
    );

    // Parse JSON fields
    const parsed = rows.map(r => ({
      ...r,
      respostas_aluno: safeJson(r.respostas_aluno),
      acertos_por_disciplina: safeJson(r.acertos_por_disciplina),
      detalhes: safeJson(r.detalhes),
      avisos: safeJson(r.avisos),
      gabarito_oficial: safeJson(r.gabarito_oficial),
      disciplinas_config: safeJson(r.disciplinas_config),
      questoes_ce: safeJson(r.questoes_ce),
    }));

    res.json(parsed);
  } catch (err) {
    console.error("Erro ao buscar resultados:", err);
    res.status(500).json({ error: "Erro ao buscar resultados." });
  }
});

// ─── GET /api/gabaritos/resultados/resumo ────────────────────────────────────
// Retorna um resumo de todas as avaliações que possuem resultados
router.get("/resultados/resumo", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;

  try {
    const [rows] = await pool.query(
      `SELECT 
         a.id, a.titulo, a.bimestre, a.num_questoes, a.nota_total,
         a.disciplinas_config, a.turno, a.status, a.created_at,
         COUNT(r.id) as total_correcoes,
         ROUND(AVG(r.acertos), 1) as media_acertos,
         ROUND(AVG(r.nota), 2) as media_nota,
         MAX(r.nota) as melhor_nota,
         MIN(r.nota) as pior_nota,
         MAX(r.acertos) as max_acertos,
         MIN(r.acertos) as min_acertos
       FROM gabarito_avaliacoes a
       LEFT JOIN gabarito_respostas r ON r.avaliacao_id = a.id AND r.escola_id = a.escola_id
       WHERE a.escola_id = ? AND a.gabarito_oficial IS NOT NULL
       GROUP BY a.id
       ORDER BY a.created_at DESC`,
      [escola_id]
    );

    const parsed = rows.map(r => ({
      ...r,
      disciplinas_config: safeJson(r.disciplinas_config),
    }));

    res.json(parsed);
  } catch (err) {
    console.error("Erro ao buscar resumo:", err);
    res.status(500).json({ error: "Erro ao buscar resumo de resultados." });
  }
});

// ─── PATCH /api/gabaritos/respostas/:id/nota ──────────────────────────────────
// Edição manual de nota por coordenador/direção
// Atualiza nota + acertos proporcionais + justificativa
router.patch("/respostas/:id/nota", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const { id } = req.params;
  const { nota, justificativa } = req.body;

  if (nota === undefined || nota === null || isNaN(Number(nota))) {
    return res.status(400).json({ error: "nota é obrigatória e deve ser numérica." });
  }

  const notaNum = parseFloat(Number(nota).toFixed(2));

  try {
    // Buscar registro + avaliação para validar limites
    const [[row]] = await pool.query(
      `SELECT r.id, r.total_questoes, a.nota_total
       FROM gabarito_respostas r
       JOIN gabarito_avaliacoes a ON a.id = r.avaliacao_id
       WHERE r.id = ? AND r.escola_id = ?`,
      [id, escola_id]
    );
    if (!row) {
      return res.status(404).json({ error: "Resultado não encontrado." });
    }
    if (notaNum < 0 || notaNum > Number(row.nota_total)) {
      return res.status(400).json({ error: `Nota deve estar entre 0 e ${row.nota_total}.` });
    }

    // Recalcular acertos proporcionalmente
    const acertosEst = Math.round((notaNum / Number(row.nota_total)) * Number(row.total_questoes));

    await pool.query(
      `UPDATE gabarito_respostas
       SET nota = ?, acertos = ?, nota_manual = 1, nota_manual_justificativa = ?, corrigido_em = NOW()
       WHERE id = ? AND escola_id = ?`,
      [notaNum, acertosEst, justificativa || null, id, escola_id]
    );

    res.json({ ok: true, nota: notaNum, acertos: acertosEst });
  } catch (err) {
    console.error("Erro ao editar nota:", err);
    res.status(500).json({ error: "Erro ao salvar nota manual." });
  }
});

// ─── GET /api/gabaritos/respostas/:id/arquivo-gabarito ────────────────────────
// Retorna o arquivo_id do gabarito escaneado de um aluno para renderização
// Busca via codigo_aluno + avaliacao_id na tabela gabarito_arquivos
router.get("/respostas/:id/arquivo-gabarito", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const { id } = req.params;

  try {
    // Buscar resposta para obter codigo_aluno + avaliacao_id
    const [[resp]] = await pool.query(
      `SELECT r.codigo_aluno, r.avaliacao_id
       FROM gabarito_respostas r
       WHERE r.id = ? AND r.escola_id = ?`,
      [id, escola_id]
    );
    if (!resp) {
      return res.status(404).json({ error: "Resultado não encontrado." });
    }

    // Buscar arquivo correspondente
    const [[arq]] = await pool.query(
      `SELECT a.id AS arquivo_id, a.arquivo_nome
       FROM gabarito_arquivos a
       JOIN gabarito_lotes l ON l.id = a.lote_id
       WHERE l.avaliacao_id = ? AND a.escola_id = ? AND a.codigo_aluno = ?
       LIMIT 1`,
      [resp.avaliacao_id, escola_id, resp.codigo_aluno]
    );

    if (!arq) {
      return res.status(404).json({ error: "Arquivo de gabarito não encontrado para este aluno." });
    }

    res.json({ arquivo_id: arq.arquivo_id, arquivo_nome: arq.arquivo_nome });
  } catch (err) {
    console.error("Erro ao buscar arquivo de gabarito:", err);
    res.status(500).json({ error: "Erro ao buscar arquivo." });
  }
});

// ─── PATCH /api/gabaritos/respostas/:id/anular ─────────────────────────────
// Anula o gabarito do aluno pego colando ou cometendo infração
// Zera a nota para 0.00 e preserva a nota original para permitir reversão
router.patch("/respostas/:id/anular", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const { id } = req.params;
  const {
    motivo = "Cola / Fraude durante a prova",
    observacao = "",
    criar_ocorrencia = false,
    tipo_ocorrencia = "Fraude / Desonestidade Acadêmica",
    convocar_responsavel = false,
  } = req.body;

  try {
    const [[resp]] = await pool.query(
      `SELECT r.*, a.titulo AS avaliacao_titulo
       FROM gabarito_respostas r
       JOIN gabarito_avaliacoes a ON a.id = r.avaliacao_id
       WHERE r.id = ? AND r.escola_id = ?`,
      [id, escola_id]
    );

    if (!resp) {
      return res.status(404).json({ error: "Resultado não encontrado." });
    }

    if (resp.status === "anulado") {
      return res.status(400).json({ error: "Este gabarito já está anulado." });
    }

    const notaOrig = resp.nota_original != null ? resp.nota_original : resp.nota;
    const acertosOrig = resp.acertos_original != null ? resp.acertos_original : resp.acertos;
    const usuarioId = req.user.id || null;
    const usuarioNome = req.user.nome || req.user.name || req.user.email || "Coordenação";

    // 1. Atualizar gabarito_respostas
    try {
      await pool.query(
        `UPDATE gabarito_respostas
         SET status = 'anulado',
             nota = 0.00,
             acertos = 0,
             motivo_anulacao = ?,
             anulado_em = NOW(),
             anulado_por = ?,
             anulado_por_nome = ?,
             anulado_observacao = ?,
             nota_original = ?,
             acertos_original = ?
         WHERE id = ? AND escola_id = ?`,
        [motivo, usuarioId, usuarioNome, observacao || null, notaOrig, acertosOrig, id, escola_id]
      );
    } catch (uErr) {
      if (uErr.code === 'ER_BAD_FIELD_ERROR') {
        await pool.query(
          `UPDATE gabarito_respostas SET nota = 0.00, acertos = 0 WHERE id = ? AND escola_id = ?`,
          [id, escola_id]
        );
      } else {
        throw uErr;
      }
    }

    // 2. Sincronizar gabarito_arquivos e status do lote se existir
    try {
      await pool.query(
        `UPDATE gabarito_arquivos a
         JOIN gabarito_lotes l ON l.id = a.lote_id
         SET a.status = 'anulado',
             a.nota = 0,
             a.acertos = 0,
             a.motivo_anulacao = ?,
             a.anulado_em = NOW(),
             a.anulado_por = ?,
             a.anulado_por_nome = ?,
             a.anulado_observacao = ?
         WHERE l.avaliacao_id = ? AND a.escola_id = ? AND a.codigo_aluno = ?`,
        [motivo, usuarioId, usuarioNome, observacao || null, resp.avaliacao_id, escola_id, resp.codigo_aluno]
      );
    } catch (syncErr) {
      if (syncErr.code === 'ER_BAD_FIELD_ERROR') {
        try {
          await pool.query(
            `UPDATE gabarito_arquivos a
             JOIN gabarito_lotes l ON l.id = a.lote_id
             SET a.status = 'anulado', a.nota = 0, a.acertos = 0
             WHERE l.avaliacao_id = ? AND a.escola_id = ? AND a.codigo_aluno = ?`,
            [resp.avaliacao_id, escola_id, resp.codigo_aluno]
          );
        } catch (_) {}
      } else {
        console.warn("[ANULAR] Erro ao sincronizar gabarito_arquivos (não crítico):", syncErr.message);
      }
    }

    try {
      await pool.query(
        `UPDATE gabarito_lotes gl
         SET gl.total_corrigidos = (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id AND ga.status = 'corrigido'),
             gl.status = CASE
               WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id) = 0 THEN 'pendente'
               WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id AND ga.status NOT IN ('corrigido', 'anulado', 'ausente')) = 0 THEN 'finalizado'
               ELSE 'em_correcao'
             END,
             gl.updated_at = CURRENT_TIMESTAMP
         WHERE gl.avaliacao_id = ? AND gl.escola_id = ?`,
        [resp.avaliacao_id, escola_id]
      );
    } catch (_) {}

    // 3. Criar ocorrência disciplinar se solicitado
    let ocorrenciaCriada = false;
    if (criar_ocorrencia) {
      try {
        let alunoId = resp.aluno_id;
        if (!alunoId) {
          const [[alunoRow]] = await pool.query(
            `SELECT id FROM alunos WHERE escola_id = ? AND (codigo = ? OR id = ?) LIMIT 1`,
            [escola_id, resp.codigo_aluno, Number(resp.codigo_aluno) || 0]
          );
          if (alunoRow) alunoId = alunoRow.id;
        }

        if (alunoId) {
          const descFinal = observacao
            ? `Anulação de gabarito na avaliação: "${resp.avaliacao_titulo || 'Avaliação'}". Motivo: ${motivo}. Obs: ${observacao}`
            : `Anulação de gabarito na avaliação: "${resp.avaliacao_titulo || 'Avaliação'}". Motivo: ${motivo}.`;

          try {
            await pool.query(
              `INSERT INTO ocorrencias_disciplinares
                 (aluno_id, escola_id, data_ocorrencia, motivo, tipo_ocorrencia, descricao, registro_interno, convocar_responsavel, usuario_registro_id)
               VALUES (?, ?, CURDATE(), ?, ?, ?, 1, ?, ?)`,
              [
                alunoId,
                escola_id,
                motivo,
                tipo_ocorrencia || "Fraude / Desonestidade Acadêmica",
                descFinal,
                convocar_responsavel ? 1 : 0,
                usuarioId,
              ]
            );
          } catch (insErr) {
            if (insErr.code === 'ER_BAD_FIELD_ERROR') {
              await pool.query(
                `INSERT INTO ocorrencias_disciplinares
                   (aluno_id, escola_id, data_ocorrencia, motivo, tipo_ocorrencia, descricao, convocar_responsavel)
                 VALUES (?, ?, CURDATE(), ?, ?, ?, ?)`,
                [
                  alunoId,
                  escola_id,
                  motivo,
                  tipo_ocorrencia || "Fraude / Desonestidade Acadêmica",
                  descFinal,
                  convocar_responsavel ? 1 : 0,
                ]
              );
            } else {
              throw insErr;
            }
          }
          ocorrenciaCriada = true;
        }
      } catch (ocErr) {
        console.warn("[ANULAR] Erro ao criar ocorrência disciplinar (não crítico):", ocErr.message);
      }
    }

    res.json({
      ok: true,
      status: "anulado",
      motivo_anulacao: motivo,
      nota_original: notaOrig,
      acertos_original: acertosOrig,
      ocorrenciaCriada,
      message: "Gabarito anulado com sucesso.",
    });
  } catch (err) {
    console.error("Erro ao anular gabarito:", err);
    res.status(500).json({ error: "Erro ao anular gabarito." });
  }
});

// ─── PATCH /api/gabaritos/respostas/:id/desfazer-anulacao ──────────────────
// Restaura a nota e status originais do gabarito
router.patch("/respostas/:id/desfazer-anulacao", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  const { id } = req.params;

  try {
    const [[resp]] = await pool.query(
      `SELECT r.*
       FROM gabarito_respostas r
       WHERE r.id = ? AND r.escola_id = ?`,
      [id, escola_id]
    );

    if (!resp) {
      return res.status(404).json({ error: "Resultado não encontrado." });
    }

    if (resp.status !== "anulado") {
      return res.status(400).json({ error: "Este gabarito não está anulado." });
    }

    const notaRestaurada = resp.nota_original != null ? Number(resp.nota_original) : 0.00;
    const acertosRestaurados = resp.acertos_original != null ? Number(resp.acertos_original) : 0;

    // 1. Restaurar gabarito_respostas
    await pool.query(
      `UPDATE gabarito_respostas
       SET status = 'regular',
           nota = ?,
           acertos = ?,
           motivo_anulacao = NULL,
           anulado_em = NULL,
           anulado_por = NULL,
           anulado_por_nome = NULL,
           anulado_observacao = NULL,
           nota_original = NULL,
           acertos_original = NULL
       WHERE id = ? AND escola_id = ?`,
      [notaRestaurada, acertosRestaurados, id, escola_id]
    );

    // 2. Sincronizar gabarito_arquivos e status do lote se existir
    try {
      await pool.query(
        `UPDATE gabarito_arquivos a
         JOIN gabarito_lotes l ON l.id = a.lote_id
         SET a.status = IF(a.corrigido_em IS NOT NULL, 'corrigido', 'identificado'),
             a.nota = ?,
             a.acertos = ?,
             a.motivo_anulacao = NULL,
             a.anulado_em = NULL,
             a.anulado_por = NULL,
             a.anulado_por_nome = NULL,
             a.anulado_observacao = NULL
         WHERE l.avaliacao_id = ? AND a.escola_id = ? AND a.codigo_aluno = ?`,
        [notaRestaurada, acertosRestaurados, resp.avaliacao_id, escola_id, resp.codigo_aluno]
      );
      await pool.query(
        `UPDATE gabarito_lotes gl
         SET gl.total_corrigidos = (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id AND ga.status = 'corrigido'),
             gl.status = CASE
               WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id) = 0 THEN 'pendente'
               WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id AND ga.status NOT IN ('corrigido', 'anulado', 'ausente')) = 0 THEN 'finalizado'
               ELSE 'em_correcao'
             END,
             gl.updated_at = CURRENT_TIMESTAMP
         WHERE gl.avaliacao_id = ? AND gl.escola_id = ?`,
        [resp.avaliacao_id, escola_id]
      );
    } catch (syncErr) {
      console.warn("[DESFAZER-ANULAR] Erro ao sincronizar gabarito_arquivos:", syncErr.message);
    }

    res.json({
      ok: true,
      status: "regular",
      nota: notaRestaurada,
      acertos: acertosRestaurados,
      message: "Anulação revertida com sucesso. Nota original restaurada.",
    });
  } catch (err) {
    console.error("Erro ao desfazer anulação:", err);
    res.status(500).json({ error: "Erro ao desfazer anulação." });
  }
});

// ─── GET /api/gabaritos/nome-unicos ──────────────────────────────────────────
// Compat: lista nomes únicos da tabela legada
router.get("/nome-unicos", verificarEscola, async (req, res) => {
  const { escola_id } = req.user;
  try {
    const [rows] = await pool.query(
      `SELECT DISTINCT nome_gabarito 
         FROM gabaritos_corrigidos 
         WHERE nome_gabarito IS NOT NULL 
           AND escola_id = ?`,
      [escola_id]
    );
    const nomes = rows.map(r => r.nome_gabarito).filter(Boolean);
    res.json(nomes);
  } catch (err) {
    console.error("Erro ao buscar nomes:", err);
    res.status(500).json({ error: "Erro ao buscar nomes de gabaritos." });
  }
});

// ─── Helpers ─────────────────────────────────────────────────────────────────
function safeJson(val) {
  if (!val) return null;
  if (typeof val === "object") return val;
  try { return JSON.parse(val); } catch { return null; }
}

export default router;
