import express from "express";
import pool from "../db.js";
import { resolverDisciplina, sincronizarDiarioParaBoletim } from "../utils/disciplinasHelper.js";
import {
  verificarEstadoBloqueioDiario,
  isPerfilDiretorOuVice,
  ensureDiarioBloqueioSchema,
} from "../utils/diarioBloqueioHelper.js";
import { resolverIdsRelacionaisPlano } from "../services/onda1Fundacao2027Service.js";

const router = express.Router();

/** Converte ISO timestamp (ex: '2026-02-23T03:00:00.000Z') para DATE 'YYYY-MM-DD' */
function toDateOnly(val) {
  if (!val) return null;
  const s = String(val).trim();
  // Já está no formato YYYY-MM-DD?
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // ISO ou datetime — extrai apenas a parte date
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function anoLetivoPadrao() {
  const hoje = new Date();
  const mes = hoje.getMonth() + 1;
  return mes <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
}

/**
 * RECALL — Verifica se há itens de avaliação sem tipo_avaliacao preenchido
 * Retorna a lista de planos afetados para que o professor atualize.
 * Rota DEVE vir antes de /:id para não ser capturada como parâmetro.
 */
router.get("/recall/check", async (req, res) => {
  try {
    const { escola_id, usuario_id } = req.user;

    const anoAtual = new Date().getFullYear();

    // Resolve CPF do professor logado (igual ao /me)
    let cpf = req.user?.cpf;
    if (!cpf && usuario_id) {
      const [urows] = await pool.query("SELECT cpf FROM usuarios WHERE id = ? LIMIT 1", [usuario_id]);
      cpf = urows?.[0]?.cpf ? String(urows[0].cpf).replace(/\D/g, '') : null;
    }

    const [pendentes] = await pool.query(
      `SELECT DISTINCT
         pa.id AS plano_id,
         pa.turmas,
         pa.disciplina,
         pa.bimestre,
         pa.status,
         COUNT(ia.id) AS itens_sem_tipo
       FROM itens_avaliacao ia
       JOIN planos_avaliacao pa ON pa.id = ia.plano_id
       WHERE pa.escola_id = ?
         AND pa.usuario_id = ?
         AND pa.ano = ?
         AND (ia.tipo_avaliacao IS NULL OR ia.tipo_avaliacao = '')
         -- ✅ Valida que (turma_id, disciplina_id) — ou fallback textual legado — existe na modulação atual do professor
         AND EXISTS (
           SELECT 1
           FROM turmas tt
           JOIN modulacao m ON m.turma_id = tt.id
           JOIN disciplinas dd ON dd.id = m.disciplina_id
           JOIN professores pp ON pp.id = m.professor_id
           WHERE tt.escola_id = pa.escola_id
             AND tt.ano = pa.ano
             AND (
               (pa.turma_id IS NOT NULL AND pa.turma_id = tt.id)
               OR (pa.turma_id IS NULL AND tt.nome COLLATE utf8mb4_general_ci = pa.turmas COLLATE utf8mb4_general_ci)
             )
             AND (
               (pa.disciplina_id IS NOT NULL AND pa.disciplina_id = COALESCE(dd.mesclada_em, dd.id))
               OR (pa.disciplina_id IS NULL AND dd.nome COLLATE utf8mb4_general_ci = pa.disciplina COLLATE utf8mb4_general_ci)
             )
             AND REPLACE(REPLACE(pp.cpf, '.', ''), '-', '') = ?
         )
       GROUP BY pa.id
       ORDER BY pa.disciplina, pa.turmas`,
      [escola_id, usuario_id, anoAtual, cpf || '']
    );

    return res.json({
      ok: true,
      pendente: pendentes.length > 0,
      total_planos: pendentes.length,
      total_itens: pendentes.reduce((acc, p) => acc + p.itens_sem_tipo, 0),
      planos: pendentes,
    });
  } catch (error) {
    console.error("Erro ao verificar recall:", error);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  }
});

/**
 * GET /api/avaliacoes/me
 * Retorna os planos de avaliação DO professor logado (por CPF do token).
 * Usa JOIN via modulação — único método confiável:
 *   planos_avaliacao.turmas → turmas.nome → modulacao.turma_id → professores.cpf
 *   planos_avaliacao.disciplina → disciplinas.nome → modulacao.disciplina_id
 * Parâmetros opcionais: ?ano=2026 &bimestre=1º Bimestre
 */
router.get("/me", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { ano, bimestre, semestre } = req.query;

    // Resolve CPF do professor logado (mesmo padrão dos outros /me endpoints)
    let cpf = req.user?.cpf;
    const userId =
      req.user?.id || req.user?.usuario_id || req.user?.userId ||
      req.user?.usuarioId || req.user?.user_id || req.user?.id_usuario;

    if (!cpf && userId) {
      const [urows] = await pool.query(
        "SELECT cpf FROM usuarios WHERE id = ? LIMIT 1", [userId]
      );
      cpf = urows?.[0]?.cpf ? String(urows[0].cpf) : null;
    }

    if (!escola_id || !cpf) {
      return res.status(400).json({ ok: false, message: "Token inválido: escola ou cpf ausente." });
    }

    const cleanCpf = String(cpf).replace(/\D/g, "");
    const anoParam = ano ? Number(ano) : new Date().getFullYear();

    // ── Passo 1: turmas e disciplinas DO professor neste ano (via modulação relacional) ───────────────────
    const [vinculos] = await pool.query(
      `SELECT DISTINCT
         t.id    AS turma_id,
         COALESCE(d.mesclada_em, d.id) AS disciplina_id,
         t.nome  AS turma_nome,
         d.nome  AS disc_nome,
         t.turno AS turno
       FROM modulacao m
       JOIN professores p  ON p.id  = m.professor_id AND p.escola_id = ?
       JOIN turmas t       ON t.id  = m.turma_id
       JOIN disciplinas d  ON d.id  = m.disciplina_id
       WHERE REPLACE(REPLACE(p.cpf, '.', ''), '-', '') = ?
         AND t.escola_id = ?
         AND t.ano       = ?`,
      [escola_id, cleanCpf, escola_id, anoParam]
    );

    if (vinculos.length === 0) {
      return res.json({ ok: true, planos: [] });
    }

    // ── Passo 2: planos da escola por identidade canônica (turma_id + disciplina_id) com fallback textual legado
    const conditions = vinculos
      .map(
        () =>
          "((turma_id = ? AND disciplina_id = ?) OR (turma_id IS NULL AND turmas = ? AND disciplina = ? AND (turno IS NULL OR TRIM(turno) = '' OR LOWER(TRIM(turno)) = LOWER(TRIM(?)))))"
      )
      .join(" OR ");

    let sql = `
      SELECT * FROM planos_avaliacao
      WHERE escola_id  = ?
        AND ano        = ?
        AND (${conditions})
    `;
    const params = [escola_id, anoParam];
    vinculos.forEach(v => {
      params.push(v.turma_id, v.disciplina_id, v.turma_nome, v.disc_nome, v.turno);
    });

    if (bimestre) {
      sql += ` AND bimestre = ?`;
      params.push(bimestre);
    }

    // Filtro por semestre: NULL = regime anual (sem filtro), 1 ou 2 = semestral
    if (semestre && ["1", "2"].includes(String(semestre))) {
      sql += ` AND semestre = ?`;
      params.push(Number(semestre));
    }

    sql += ` ORDER BY disciplina, turmas`;

    const [planos] = await pool.query(sql, params);
    await enriquecerPlanosComDisciplinaOficial(pool, escola_id, planos);
    return res.json({ ok: true, planos });

  } catch (err) {
    console.error("Erro ao buscar planos do professor (avaliacoes/me):", err);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  }
});

/**
 * Enriquecimento de planos com nome_oficial da disciplina configurado em Secretaria > Disciplinas.
 * Prioriza disciplinas ativas (mesclada_em IS NULL) e com nome_oficial preenchido, ou herda da disciplina destino.
 */
async function enriquecerPlanosComDisciplinaOficial(pool, escolaId, planos) {
  if (!Array.isArray(planos) || planos.length === 0 || !escolaId) return planos;
  try {
    const [discs] = await pool.query(
      `SELECT d.id,
              d.nome,
              COALESCE(NULLIF(TRIM(d_ativa.nome_oficial), ''), NULLIF(TRIM(d.nome_oficial), '')) AS nome_oficial,
              COALESCE(NULLIF(TRIM(d_ativa.codigo_canonico), ''), NULLIF(TRIM(d.codigo_canonico), '')) AS codigo_canonico
       FROM disciplinas d
       LEFT JOIN disciplinas d_ativa ON d_ativa.id = d.mesclada_em
       WHERE d.escola_id = ?
       ORDER BY (d.mesclada_em IS NULL) DESC, (TRIM(COALESCE(d.nome_oficial, '')) <> '') DESC, d.id DESC`,
      [escolaId]
    );
    const mapPorId = new Map();
    const mapOficial = new Map();
    const mapCanon = new Map();
    for (const row of discs) {
      mapPorId.set(Number(row.id), {
        nome_oficial: row.nome_oficial ? String(row.nome_oficial).trim() : null,
        codigo_canonico: row.codigo_canonico ? String(row.codigo_canonico).trim() : null,
      });
      const key = String(row.nome || "").trim().toUpperCase();
      if (key && !mapOficial.has(key) && row.nome_oficial) {
        mapOficial.set(key, String(row.nome_oficial).trim());
      }
      if (key && !mapCanon.has(key) && row.codigo_canonico) {
        mapCanon.set(key, String(row.codigo_canonico).trim());
      }
    }
    for (const p of planos) {
      const byId = p.disciplina_id ? mapPorId.get(Number(p.disciplina_id)) : null;
      const key = String(p.disciplina || "").trim().toUpperCase();
      p.disciplina_oficial = byId?.nome_oficial || mapOficial.get(key) || null;
      p.disciplina_codigo_canonico = byId?.codigo_canonico || mapCanon.get(key) || null;
    }
  } catch (err) {
    console.warn("Aviso ao enriquecer disciplina_oficial nos planos:", err.message);
  }
  return planos;
}

/**
 * 1) GET /api/avaliacoes
 * Busca todos os planos de avaliação de uma escola, opcionalmente filtrando por ano, disciplina, bimestre, semestre.
 */
router.get("/", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { ano, disciplina, bimestre, semestre, turno } = req.query;

    let sql = `SELECT * FROM planos_avaliacao WHERE escola_id = ?`;
    const params = [escola_id];

    if (ano) {
      sql += ` AND ano = ?`;
      params.push(ano);
    }
    if (disciplina) {
      sql += ` AND disciplina = ?`;
      params.push(disciplina);
    }
    if (bimestre) {
      sql += ` AND bimestre = ?`;
      params.push(bimestre);
    }
    if (turno && String(turno).trim()) {
      sql += ` AND (turno IS NULL OR TRIM(turno) = '' OR LOWER(TRIM(turno)) = LOWER(TRIM(?)))`;
      params.push(String(turno).trim());
    }

    // Filtro por semestre (NULL = anual, 1 ou 2 = semestral)
    if (semestre && ["1", "2"].includes(String(semestre))) {
      sql += ` AND semestre = ?`;
      params.push(Number(semestre));
    }

    const [planos] = await pool.query(sql, params);
    await enriquecerPlanosComDisciplinaOficial(pool, escola_id, planos);
    return res.json(planos);
  } catch (error) {
    console.error("Erro ao listar planos:", error);
    return res.status(500).json({ error: "Erro interno do servidor." });
  }
});

/**
 * 2) GET /api/avaliacoes/solicitacoes/pendentes
 * Lista todos os PAPs com status ENVIADO (pendentes de aprovação pela Direção)
 * IMPORTANTE: esta rota DEVE vir antes de /:id para não ser capturada como parâmetro
 */
router.get("/solicitacoes/pendentes", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const ano = req.query.ano || new Date().getFullYear();

    const [planos] = await pool.query(
      `SELECT
         pa.id,
         pa.disciplina,
         pa.bimestre,
         pa.turmas,
         pa.turno,
         pa.ano,
         pa.status,
         pa.nome_codigo,
         pa.usuario_id,
         pa.motivo_devolucao,
         pa.created_at,
         pa.updated_at,
         u.nome AS professor_nome,
         (SELECT p.foto FROM professores p
          WHERE p.cpf = u.cpf AND p.escola_id = pa.escola_id
          LIMIT 1) AS professor_foto
       FROM planos_avaliacao pa
       LEFT JOIN usuarios u ON u.id = pa.usuario_id
       WHERE pa.escola_id = ?
         AND pa.ano = ?
         AND pa.status IN ('ENVIADO', 'LIBERACAO_SOLICITADA')
       ORDER BY pa.updated_at DESC`,
      [escola_id, ano]
    );

    return res.json({ ok: true, solicitacoes: planos });
  } catch (error) {
    console.error("Erro ao listar solicitações pendentes:", error);
    return res.status(500).json({ ok: false, error: "Erro interno do servidor." });
  }
});

/**
 * SOLICITAR LIBERAÇÃO — Professor solicita desbloqueio de um PAP aprovado
 * Muda status de APROVADO -> LIBERACAO_SOLICITADA para a Direção ver
 */
router.post("/solicitar-liberacao/:id", async (req, res) => {
  try {
    const { escola_id, usuario_id } = req.user;
    const { id } = req.params;
    const { motivo } = req.body;

    const [[plano]] = await pool.query(
      `SELECT id, status FROM planos_avaliacao WHERE id = ? AND escola_id = ?`,
      [id, escola_id]
    );

    if (!plano) {
      return res.status(404).json({ ok: false, error: "Plano não encontrado." });
    }

    if (plano.status !== "APROVADO") {
      return res.status(400).json({ ok: false, error: `Apenas planos APROVADOS podem solicitar liberação. Status atual: ${plano.status}` });
    }

    await pool.query(
      `UPDATE planos_avaliacao SET status = 'LIBERACAO_SOLICITADA', motivo_devolucao = ?, updated_at = NOW() WHERE id = ?`,
      [motivo || "Professor solicitou liberação para edição.", id]
    );

    return res.json({ ok: true, message: "Solicitação de liberação registrada com sucesso." });
  } catch (error) {
    console.error("Erro ao solicitar liberação:", error);
    return res.status(500).json({ ok: false, error: "Erro interno do servidor." });
  }
});



// ─────────────────────────────────────────────────────────────────────────────
// GET /solicitacoes-reabertura
// Coordenacao/Direcao busca TODAS as solicitacoes de reabertura de diario
// da sua escola. Retorna status PENDENTE por padrao (query ?status=PENDENTE|APROVADA|NEGADA|todas)
// ─────────────────────────────────────────────────────────────────────────────
router.get("/solicitacoes-reabertura", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const statusFiltro = req.query.status || "PENDENTE";

    // Garante tabela existe
    await pool.query(`
      CREATE TABLE IF NOT EXISTS solicitacoes_reabertura_diario (
        id                INT AUTO_INCREMENT PRIMARY KEY,
        plano_id          INT NOT NULL,
        turma_id          INT NOT NULL,
        escola_id         INT,
        professor_id      INT,
        aluno_id          INT,
        aluno_nome        VARCHAR(255),
        motivo            TEXT NOT NULL,
        status            ENUM('PENDENTE','APROVADA','NEGADA') NOT NULL DEFAULT 'PENDENTE',
        resposta_pedagogico TEXT,
        respondido_por    INT,
        respondido_em     DATETIME,
        criado_em         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_plano_turma (plano_id, turma_id),
        INDEX idx_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    // Backfill retroativo e idempotente para solicitações antigas gravadas com professor_id NULL
    await pool.query(
      `UPDATE solicitacoes_reabertura_diario s
       LEFT JOIN diario_fechamento df
         ON df.plano_id = s.plano_id AND df.turma_id = s.turma_id
       LEFT JOIN planos_avaliacao av
         ON av.id = s.plano_id
       SET s.professor_id = COALESCE(NULLIF(df.fechado_por, 0), NULLIF(av.usuario_id, 0))
       WHERE s.escola_id = ?
         AND (s.professor_id IS NULL OR s.professor_id = 0)
         AND COALESCE(NULLIF(df.fechado_por, 0), NULLIF(av.usuario_id, 0)) IS NOT NULL`,
      [escola_id]
    ).catch(() => {});

    const whereStatus = statusFiltro === "todas" ? "" : "AND s.status = ?";
    const params = statusFiltro === "todas"
      ? [escola_id]
      : [escola_id, statusFiltro];

    const [rows] = await pool.query(`
      SELECT
        s.id, s.plano_id, s.turma_id, s.escola_id, s.professor_id,
        s.aluno_id, s.aluno_nome, s.motivo, s.status,
        s.resposta_pedagogico, s.respondido_em, s.criado_em,
        COALESCE(
          NULLIF(TRIM(u.nome), ''),
          (SELECT pf.nome
             FROM professores pf
            WHERE pf.escola_id = s.escola_id
              AND REPLACE(REPLACE(COALESCE(pf.cpf, ''), '.', ''), '-', '') =
                  REPLACE(REPLACE(COALESCE(u.cpf, ''), '.', ''), '-', '')
              AND TRIM(COALESCE(u.cpf, '')) <> ''
            LIMIT 1),
          (SELECT pf2.nome
             FROM professores pf2
            WHERE pf2.id = s.professor_id
              AND pf2.escola_id = s.escola_id
            LIMIT 1)
        ) AS professor_nome,
        COALESCE(
          (SELECT NULLIF(TRIM(pf.foto), '')
             FROM professores pf
            WHERE pf.escola_id = s.escola_id
              AND REPLACE(REPLACE(COALESCE(pf.cpf, ''), '.', ''), '-', '') =
                  REPLACE(REPLACE(COALESCE(u.cpf, ''), '.', ''), '-', '')
              AND TRIM(COALESCE(u.cpf, '')) <> ''
            LIMIT 1),
          NULLIF(TRIM(u.foto), '')
        ) AS professor_foto,
        COALESCE(t.nome, av.turmas) AS turma_nome,
        av.disciplina,
        av.bimestre
      FROM solicitacoes_reabertura_diario s
      LEFT JOIN planos_avaliacao av ON av.id = s.plano_id
      LEFT JOIN usuarios u ON u.id = COALESCE(
        NULLIF(s.professor_id, 0),
        (SELECT NULLIF(df.fechado_por, 0)
           FROM diario_fechamento df
          WHERE df.plano_id = s.plano_id AND df.turma_id = s.turma_id
          ORDER BY df.id DESC
          LIMIT 1),
        NULLIF(av.usuario_id, 0)
      )
      LEFT JOIN turmas t ON t.id = s.turma_id
      WHERE s.escola_id = ? ${whereStatus}
      ORDER BY s.criado_em DESC
    `, params);

    // Fallback adicional via modulação da turma caso alguma solicitação histórica ainda esteja sem professor_nome
    const semNome = rows.filter((r) => !r.professor_nome && r.turma_id && r.disciplina);
    if (semNome.length > 0) {
      try {
        const [modsEscola] = await pool.query(
          `SELECT mo.turma_id, mo.semestre, d.id AS disc_id, d.nome, d.nome_oficial, d.abreviatura,
                  pr.nome AS prof_nome, pr.foto AS prof_foto
             FROM modulacao mo
             JOIN disciplinas d ON d.id = mo.disciplina_id
             JOIN professores pr ON pr.id = mo.professor_id
            WHERE mo.escola_id = ?`,
          [escola_id]
        );
        for (const r of semNome) {
          const bimNum = parseBimestre(r.bimestre);
          const semAlvo = bimNum && bimNum > 2 ? 2 : 1;
          const candidatos = modsEscola.filter((m) => Number(m.turma_id) === Number(r.turma_id));
          if (!candidatos.length) continue;
          const discMatch = resolverDisciplina(r.disciplina, candidatos);
          if (!discMatch) continue;
          const modFinal =
            candidatos.find(
              (m) => Number(m.disc_id) === Number(discMatch.disc_id) && Number(m.semestre) === semAlvo
            ) || candidatos.find((m) => Number(m.disc_id) === Number(discMatch.disc_id));
          if (modFinal?.prof_nome) {
            r.professor_nome = modFinal.prof_nome;
            if (!r.professor_foto && modFinal.prof_foto) {
              r.professor_foto = modFinal.prof_foto;
            }
          }
        }
      } catch (_) {}
    }

    return res.json({ ok: true, solicitacoes: rows });
  } catch (err) {
    console.error("Erro ao buscar solicitacoes de reabertura:", err);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /solicitacoes-reabertura/:solicitacaoId
// Pedagogico responde (APROVADA ou NEGADA) a uma solicitacao de reabertura.
// Se APROVADA: remove o registro de diario_fechamento para reabrir o diario.
// ─────────────────────────────────────────────────────────────────────────────
router.patch("/solicitacoes-reabertura/:solicitacaoId", async (req, res) => {
  const { solicitacaoId } = req.params;
  const { status, resposta } = req.body;
  const escola_id = req.user?.escola_id || req.headers["x-escola-id"] || null;
  const respondido_por =
    req.user?.usuario_id ||
    req.user?.id ||
    req.user?.userId ||
    req.user?.usuarioId ||
    req.user?.user_id ||
    req.user?.id_usuario ||
    null;

  if (!["APROVADA", "NEGADA"].includes(status)) {
    return res.status(400).json({ ok: false, error: "Status invalido. Use APROVADA ou NEGADA." });
  }

  const conn = await pool.getConnection();
  let inTransaction = false;
  try {
    await conn.beginTransaction();
    inTransaction = true;

    // Buscar solicitacao escopada à escola
    const [[sol]] = await conn.query(
      "SELECT * FROM solicitacoes_reabertura_diario WHERE id = ? AND (? IS NULL OR escola_id = ?)",
      [solicitacaoId, escola_id, escola_id]
    );
    if (!sol) {
      await conn.rollback();
      inTransaction = false;
      return res.status(404).json({ ok: false, error: "Solicitacao nao encontrada." });
    }
    if (sol.status !== "PENDENTE") {
      await conn.rollback();
      inTransaction = false;
      return res.status(409).json({ ok: false, error: `Solicitacao ja foi respondida (${sol.status}).` });
    }

    // Impede que o Pedagógico destranque um diário bloqueado institucionalmente pela Direção
    if (status === "APROVADA" && !isPerfilDiretorOuVice(req)) {
      const estBloq = await verificarEstadoBloqueioDiario(conn, {
        escolaId: sol.escola_id || escola_id,
        planoId: sol.plano_id,
        turmaId: sol.turma_id,
      });
      if (estBloq.bloqueado_pela_direcao) {
        await conn.rollback();
        inTransaction = false;
        return res.status(403).json({
          ok: false,
          error: "Este diário foi bloqueado pela Direção. Somente o Diretor ou Vice-Diretor pode desbloqueá-lo em Secretaria > Diários.",
        });
      }
    }

    // Atualizar solicitacao
    await conn.query(
      `UPDATE solicitacoes_reabertura_diario
       SET status = ?, resposta_pedagogico = ?, respondido_por = ?, respondido_em = NOW()
       WHERE id = ?`,
      [status, resposta || null, respondido_por, solicitacaoId]
    );

    // Se APROVADA: remover fechamento do diario para reabri-lo
    if (status === "APROVADA") {
      await conn.query(
        "DELETE FROM diario_fechamento WHERE plano_id = ? AND turma_id = ? AND (? IS NULL OR escola_id = ?)",
        [sol.plano_id, sol.turma_id, sol.escola_id || escola_id, sol.escola_id || escola_id]
      );
    }

    await conn.commit();
    inTransaction = false;

    return res.json({
      ok: true,
      message: status === "APROVADA"
        ? "Diario reaberto com sucesso. O professor ja pode realizar edicoes."
        : "Solicitacao negada. O professor sera notificado.",
    });
  } catch (err) {
    if (inTransaction) {
      try { await conn.rollback(); } catch (_) {}
    }
    console.error("Erro ao responder solicitacao de reabertura:", err);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  } finally {
    conn.release();
  }
});

/**
 * 3) GET /api/avaliacoes/:id
 * Busca um plano específico e seus itens
 */
router.get("/:id", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { id } = req.params;

    const [[plano]] = await pool.query(
      `SELECT * FROM planos_avaliacao WHERE id = ? AND escola_id = ?`,
      [id, escola_id]
    );

    if (!plano) {
      return res.status(404).json({ error: "Plano não encontrado." });
    }

    const [itens] = await pool.query(
      `SELECT * FROM itens_avaliacao WHERE plano_id = ?`,
      [id]
    );

    plano.itens = itens;

    // --- BLOCO DE FALLBACK DA PROVA BIMESTRAL ---
    // A prova bimestral (fixo_direcao = 1) não permite edição de data pelo professor.
    // Buscamos a data da agenda_pedagogica (Semana de Prova) ou gabarito_avaliacoes.
    for (let item of plano.itens) {
      if (item.fixo_direcao === 1 && !item.data_inicio) {
        let fallbackDate = null;

        try {
          // 1. Tentar Agenda Pedagógica
          const [agendaRows] = await pool.query(
            "SELECT data_inicio FROM agenda_pedagogica WHERE escola_id = ? AND tema = 'semana_prova' AND bimestre = ? LIMIT 1",
            [escola_id, plano.bimestre]
          );
          if (agendaRows.length > 0 && agendaRows[0].data_inicio) {
            fallbackDate = toDateOnly(agendaRows[0].data_inicio);
          }
          
          // 2. Tentar Gabarito (prova padronizada)
          if (!fallbackDate) {
            const [gabaritoRows] = await pool.query(
              "SELECT data_aplicacao FROM gabarito_avaliacoes WHERE escola_id = ? AND tipo = 'prova_padronizada' AND bimestre = ? ORDER BY id DESC LIMIT 1",
              [escola_id, plano.bimestre]
            );
            if (gabaritoRows.length > 0 && gabaritoRows[0].data_aplicacao) {
              fallbackDate = toDateOnly(gabaritoRows[0].data_aplicacao);
            }
          }
        } catch (e) {
          console.error("Erro no fallback de data da Prova Bimestral:", e);
        }

        if (fallbackDate) {
          item.data_inicio = fallbackDate;
          item.data_final = fallbackDate;
          item.data_fallback = true; // flag para o frontend saber
        }
      }
    }
    // ---------------------------------------------

    // Desserializa JSON de stats da exportação de notas (para o polling path no frontend)
    if (plano.agente_notas_resultado_json) {
      try {
        plano.agente_notas_resultado = JSON.parse(plano.agente_notas_resultado_json);
      } catch { plano.agente_notas_resultado = null; }
    }

    return res.json(plano);
  } catch (error) {
    console.error("Erro ao buscar plano:", error);
    return res.status(500).json({ error: "Erro interno do servidor." });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// Exclusão de Plano de Avaliação
// ────────────────────────────────────────────────────────────────────────────
router.delete("/:id", async (req, res) => {
  const { id } = req.params;
  const conn = await pool.getConnection();
  let inTransaction = false;

  try {
    // 1) Verificar se o plano existe na escola
    const escolaIdReq = req.user?.escola_id;
    const [[plano]] = await conn.query(
      "SELECT * FROM planos_avaliacao WHERE id = ? AND (? IS NULL OR escola_id = ?)",
      [id, escolaIdReq || null, escolaIdReq || null]
    );
    if (!plano) {
      return res.status(404).json({ success: false, message: "Plano não encontrado." });
    }

    // 1.1) Se não for Diretor/Vice-Diretor, impede excluir plano cujo diário esteja bloqueado
    if (!isPerfilDiretorOuVice(req) && plano.escola_id && plano.turmas) {
      const turmasVinculadas = plano.turma_id
        ? (await conn.query("SELECT id, nome FROM turmas WHERE id = ? AND escola_id = ?", [plano.turma_id, plano.escola_id]))[0]
        : (
            await conn.query(
              `SELECT id, nome FROM turmas
                WHERE escola_id = ? AND ano = ?
                  AND CONVERT(nome USING utf8mb4) COLLATE utf8mb4_unicode_ci
                      = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci`,
              [plano.escola_id, plano.ano, plano.turmas]
            )
          )[0];
      for (const tv of turmasVinculadas) {
        const est = await verificarEstadoBloqueioDiario(conn, {
          escolaId: plano.escola_id,
          planoId: plano.id,
          turmaId: tv.id,
          anoPlano: plano.ano,
          bimestrePlano: plano.bimestre,
        });
        if (est.fechado) {
          return res.status(403).json({
            success: false,
            message: est.bloqueado_pela_direcao
              ? `Edição bloqueada pela Direção para a turma ${tv.nome}. Não é possível excluir este plano.`
              : `O diário da turma ${tv.nome} está fechado. Não é possível excluir este plano.`,
          });
        }
      }
    }

    // 2) Verificar se existem notas lançadas para os itens deste plano
    const [[{ total_notas }]] = await conn.query(
      `SELECT COUNT(*) as total_notas FROM notas_diario WHERE plano_id = ?`,
      [id]
    );

    if (total_notas > 0) {
      return res.status(400).json({
        success: false,
        message: "Não é possível excluir o plano, pois já existem notas lançadas. Remova as notas primeiro."
      });
    }

    // 3) Excluir plano (itens_avaliacao serão deletados por ON DELETE CASCADE se configurado, 
    // mas forçaremos o delete para segurança)
    await conn.beginTransaction();
    inTransaction = true;
    await conn.query("DELETE FROM itens_avaliacao WHERE plano_id = ?", [id]);
    await conn.query("DELETE FROM planos_avaliacao WHERE id = ?", [id]);
    await conn.commit();
    inTransaction = false;

    return res.json({ success: true, message: "Plano excluído com sucesso." });
  } catch (err) {
    if (conn && inTransaction) {
      try { await conn.rollback(); } catch (_) {}
    }
    console.error("[DELETE /avaliacoes/:id]", err);
    return res.status(500).json({ success: false, message: "Erro interno ao excluir plano." });
  } finally {
    if (conn) conn.release();
  }
});

/**
 * 3) POST /api/avaliacoes
 * Cria ou atualiza (Upsert) um Plano e seus respectivos Itens
 *
 * ── PROTEÇÃO DE DADOS ───────────────────────────────────────────────────────
 * Se o plano já possui notas lançadas no diário (notas_diario), usamos modo
 * PROTEGIDO: UPSERT por nome de atividade preservando os IDs dos itens.
 * Isso garante que os item_idx referenciados em notas_diario permaneçam
 * válidos e que nenhuma nota seja corrompida ou perdida.
 *
 * Se não há notas, usa o comportamento clássico (DELETE + INSERT).
 * ────────────────────────────────────────────────────────────────────────────
 */
router.post("/", async (req, res) => {
  const conn = await pool.getConnection();
  let inTransaction = false;
  try {
    await conn.beginTransaction();
    inTransaction = true;
    const { escola_id, usuario_id } = req.user;
    const {
      disciplina,
      disciplina_id = null,
      bimestre,
      turmas,
      turmas_detalhes = null,
      turno = null,
      ano = anoLetivoPadrao(),
      nome_codigo,
      status = "RASCUNHO",
      semestre = null,
      itens = []
    } = req.body;

    // Normaliza semestre: apenas 1 ou 2 são válidos para turmas semestrais;
    // NULL indica regime anual (compatível com dados existentes).
    const semestreNorm = [1, 2].includes(Number(semestre)) ? Number(semestre) : null;

    // Vai desmembrar as turmas em planos individuais preservando o turno e turma_id individual de cada turma
    const alvosTurmas = Array.isArray(turmas_detalhes) && turmas_detalhes.length > 0
      ? turmas_detalhes.map((td) => ({
          nome: String(td?.nome || td || "").trim(),
          turno: td?.turno ? String(td.turno).trim() : "",
          turma_id: td?.turma_id ? Number(td.turma_id) : null,
        })).filter((td) => td.nome)
      : (Array.isArray(turmas) ? turmas : String(turmas || "").split("-"))
          .map((nm) => String(nm || "").trim())
          .filter(Boolean)
          .map((nm, _, arr) => ({
            nome: nm,
            // Em lote sem turmas_detalhes, resolve o turno por turma no banco para não contaminar turnos distintos
            turno: arr.length === 1 && turno ? String(turno).trim() : "",
            turma_id: null,
          }));

    const planoIds = [];
    let disciplinaIdGlobalResolvido = disciplina_id ? Number(disciplina_id) : null;

    for (const alvoTurma of alvosTurmas) {
      const turmaUnica = alvoTurma.nome;
      let planoId;

      const relIds = await resolverIdsRelacionaisPlano(conn, {
        escolaId: escola_id,
        ano,
        turmaNome: turmaUnica,
        turno: alvoTurma.turno || turno || "",
        turmaId: alvoTurma.turma_id,
        disciplinaNome: disciplina,
        disciplinaId: disciplinaIdGlobalResolvido,
        usuarioId: usuario_id,
      });
      const turmaIdResolvido = relIds.turma_id;
      const disciplinaIdResolvido = relIds.disciplina_id;
      if (!disciplinaIdGlobalResolvido && disciplinaIdResolvido) {
        disciplinaIdGlobalResolvido = disciplinaIdResolvido;
      }

      // Resolve turno efetivo da turma (caso não enviado, infere da chave relacional ou modulação do professor)
      let turnoEfetivo = relIds.turno_efetivo || alvoTurma.turno || "";
      if (!turnoEfetivo && turno) {
        turnoEfetivo = String(turno).trim();
      }

      // Busca primeiro por chave relacional imutável (turma_id + disciplina_id), com fallback para uni_plano textual
      const [[existente]] = await conn.query(
        `SELECT id, turno FROM planos_avaliacao 
         WHERE escola_id = ? AND ano = ? AND bimestre = ?
           AND (
             (? IS NOT NULL AND ? IS NOT NULL AND turma_id = ? AND disciplina_id = ?)
             OR (
               disciplina = ? AND turmas = ?
               AND (LOWER(TRIM(COALESCE(turno, ''))) = LOWER(TRIM(?)) OR TRIM(COALESCE(turno, '')) = '')
             )
           )
         ORDER BY (? IS NOT NULL AND turma_id = ?) DESC,
                  (LOWER(TRIM(COALESCE(turno, ''))) = LOWER(TRIM(?))) DESC,
                  id ASC
         LIMIT 1`,
        [
          escola_id,
          ano,
          bimestre,
          turmaIdResolvido,
          disciplinaIdResolvido,
          turmaIdResolvido,
          disciplinaIdResolvido,
          disciplina,
          turmaUnica,
          turnoEfetivo,
          turmaIdResolvido,
          turmaIdResolvido,
          turnoEfetivo,
        ]
      );

      // Cada turma recebe um nome de código individual
      const sufixoTurnoCod = turnoEfetivo ? `-${turnoEfetivo.slice(0, 3).toUpperCase()}` : "";
      const nomeCodigoIndividual =
        nome_codigo.replace(/-[UP]-/, `-U-`).replace("-BIM-P-", "-BIM-U-") + "-" + turmaUnica + sufixoTurnoCod;

      if (existente) {
        planoId = existente.id;

        // Zero-Trust: se o diário deste plano/turma estiver bloqueado e quem salva não for Diretor/Vice,
        // impede alterar os itens/pesos de um plano já existente.
        if (!isPerfilDiretorOuVice(req)) {
          const turmasCheck = turmaIdResolvido
            ? [{ id: turmaIdResolvido, nome: turmaUnica }]
            : (
                await conn.query(
                  `SELECT id, nome FROM turmas
                    WHERE escola_id = ? AND ano = ?
                      AND CONVERT(nome USING utf8mb4) COLLATE utf8mb4_unicode_ci
                          = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
                      AND (? = '' OR CONVERT(turno USING utf8mb4) COLLATE utf8mb4_unicode_ci = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci)`,
                  [escola_id, ano, turmaUnica, turnoEfetivo, turnoEfetivo]
                )
              )[0];
          for (const tc of turmasCheck) {
            const estBloq = await verificarEstadoBloqueioDiario(conn, {
              escolaId: escola_id,
              planoId,
              turmaId: tc.id,
              anoPlano: ano,
              bimestrePlano: bimestre,
            });
            if (estBloq.fechado) {
              await conn.rollback();
              inTransaction = false;
              return res.status(403).json({
                ok: false,
                error: estBloq.bloqueado_pela_direcao
                  ? `A edição do diário/plano da turma ${tc.nome} está bloqueada pela Direção.`
                  : `O diário da turma ${tc.nome} já está fechado e não permite alterar o plano.`,
              });
            }
          }
        }

        await conn.query(
          `UPDATE planos_avaliacao 
           SET status = ?, 
               nome_codigo = ?, 
               usuario_id = ?, 
               turma_id = COALESCE(?, turma_id),
               disciplina_id = COALESCE(?, disciplina_id),
               turno = CASE WHEN ? <> '' THEN ? ELSE COALESCE(turno, '') END, 
               semestre = COALESCE(?, semestre), 
               updated_at = NOW() 
           WHERE id = ?`,
          [
            status,
            nomeCodigoIndividual,
            usuario_id,
            turmaIdResolvido,
            disciplinaIdResolvido,
            turnoEfetivo,
            turnoEfetivo,
            semestreNorm,
            planoId,
          ]
        );
      } else {
        const [result] = await conn.query(
          `INSERT INTO planos_avaliacao 
            (escola_id, disciplina, disciplina_id, bimestre, semestre, turmas, turma_id, turno, ano, status, nome_codigo, usuario_id) 
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE 
             status = VALUES(status),
             nome_codigo = VALUES(nome_codigo),
             usuario_id = VALUES(usuario_id),
             turma_id = COALESCE(VALUES(turma_id), turma_id),
             disciplina_id = COALESCE(VALUES(disciplina_id), disciplina_id),
             turno = CASE WHEN VALUES(turno) <> '' THEN VALUES(turno) ELSE turno END,
             semestre = COALESCE(VALUES(semestre), semestre),
             updated_at = NOW()`,
          [
            escola_id,
            disciplina,
            disciplinaIdResolvido,
            bimestre,
            semestreNorm,
            turmaUnica,
            turmaIdResolvido,
            turnoEfetivo,
            ano,
            status,
            nomeCodigoIndividual,
            usuario_id,
          ]
        );
        planoId = result.insertId;
        if (!planoId) {
          const [[recuperado]] = await conn.query(
            `SELECT id FROM planos_avaliacao 
             WHERE escola_id = ? AND ano = ? AND bimestre = ? AND disciplina = ? AND turmas = ?
               AND LOWER(TRIM(COALESCE(turno, ''))) = LOWER(TRIM(?))
             LIMIT 1`,
            [escola_id, ano, bimestre, disciplina, turmaUnica, turnoEfetivo]
          );
          planoId = recuperado?.id;
        }
      }

      planoIds.push(planoId);

      // ═══════════════════════════════════════════════════════════════
      // PROTEÇÃO DE DADOS: verificar se há notas já lançadas no diário
      // Se houver, usamos UPSERT por atividade (preserva IDs e notas).
      // Se não houver, o comportamento clássico DELETE+INSERT é seguro.
      // ═══════════════════════════════════════════════════════════════
      const [[{ total_notas }]] = await conn.query(
        `SELECT COUNT(*) AS total_notas FROM notas_diario WHERE plano_id = ?`,
        [planoId]
      );

      if (total_notas > 0) {
        // ── Modo PROTEGIDO: há notas lançadas ──────────────────────
        // Busca os itens atuais do plano com seus IDs (ordenados por id = ordem original)
        const [itensAtuais] = await conn.query(
          `SELECT id, atividade FROM itens_avaliacao WHERE plano_id = ? ORDER BY id ASC`,
          [planoId]
        );

        // Mapa: id atual -> atividade
        const mapaAtual = {};
        for (const ia of itensAtuais) {
          mapaAtual[ia.id] = ia.atividade;
        }

        // IDs e Nomes dos itens que vêm do frontend
        const idsFrontend = new Set(itens.filter(i => i.id).map(i => i.id));
        const atividadesFrontend = new Set(itens.map(i => (i.atividade || '').trim().toLowerCase()));

        // Itens do banco que o professor quer remover
        const itensParaRemover = itensAtuais.filter(ia => {
          if (idsFrontend.has(ia.id)) return false;
          if (atividadesFrontend.has((ia.atividade || '').trim().toLowerCase())) return false;
          return true;
        });

        // Bloqueia remoção de itens que já têm notas lançadas
        for (const itemRemover of itensParaRemover) {
          const idx = itensAtuais.indexOf(itemRemover);
          const [[{ count_notas }]] = await conn.query(
            `SELECT COUNT(*) AS count_notas FROM notas_diario WHERE plano_id = ? AND item_idx = ?`,
            [planoId, idx]
          );
          if (count_notas > 0) {
            await conn.rollback();
            inTransaction = false;
            return res.status(409).json({
              ok: false,
              error: `Não é possível remover a atividade "${itemRemover.atividade}" pois ela já possui ${count_notas} nota(s) lançada(s).`,
              item_bloqueado: itemRemover.atividade,
            });
          }
        }

        // Remove apenas os itens SEM notas
        for (const itemRemover of itensParaRemover) {
          await conn.query(`DELETE FROM itens_avaliacao WHERE id = ?`, [itemRemover.id]);
        }

        // UPSERT: atualiza existentes, insere novos
        for (const item of itens) {
          const itemNome = (item.atividade || '').trim().toLowerCase();
          const itemBanco = itensAtuais.find(ia => 
            ia.id === item.id || 
            (ia.atividade || '').trim().toLowerCase() === itemNome
          );

          if (itemBanco) {
            // Atualiza o item existente (preserva ID => preserva integridade das notas)
            await conn.query(
              `UPDATE itens_avaliacao
               SET atividade      = ?,
                   tipo_avaliacao = ?,
                   data_inicio    = ?,
                   data_final     = ?,
                   nota_total     = ?,
                   oportunidades  = ?,
                   nota_invertida = ?,
                   descricao      = ?,
                   fixo_direcao   = ?
               WHERE id = ?`,
              [
                item.atividade,
                item.tipo_avaliacao || null,
                toDateOnly(item.data || item.data_inicio),
                toDateOnly(item.data_final || item.data || item.data_inicio),
                item.nota_total || 0,
                item.oportunidades || 1,
                item.nota_invertida || 0,
                item.descricao || null,
                item.fixo_direcao ? 1 : 0,
                itemBanco.id,
              ]
            );
          } else {
            // Insere novo item (não havia antes, sem notas associadas)
            await conn.query(
              `INSERT INTO itens_avaliacao
               (plano_id, atividade, tipo_avaliacao, data_inicio, data_final, nota_total, oportunidades, nota_invertida, descricao, fixo_direcao)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                planoId,
                item.atividade,
                item.tipo_avaliacao || null,
                toDateOnly(item.data || item.data_inicio),
                toDateOnly(item.data_final || item.data || item.data_inicio),
                item.nota_total || 0,
                item.oportunidades || 1,
                item.nota_invertida || 0,
                item.descricao || null,
                item.fixo_direcao ? 1 : 0,
              ]
            );
          }
        }
      } else {
        // ── Modo CLÁSSICO: sem notas lançadas — DELETE + INSERT seguro ──
        await conn.query(`DELETE FROM itens_avaliacao WHERE plano_id = ?`, [planoId]);

        if (itens && itens.length > 0) {
          const insertData = itens.map(i => [
            planoId,
            i.atividade,
            i.tipo_avaliacao || null,
            toDateOnly(i.data || i.data_inicio),
            toDateOnly(i.data_final || i.data || i.data_inicio),
            i.nota_total || 0,
            i.oportunidades || 1,
            i.nota_invertida || 0,
            i.descricao || null,
            i.fixo_direcao ? 1 : 0
          ]);

          await conn.query(
            `INSERT INTO itens_avaliacao 
             (plano_id, atividade, tipo_avaliacao, data_inicio, data_final, nota_total, oportunidades, nota_invertida, descricao, fixo_direcao)
             VALUES ?`,
            [insertData]
          );
        }
      }
    }

    // ════════════════════════════════════════════════════════════════════
    // AUTO-ITEM: Prova Bimestral padronizada (com Governança de Exceções)
    // Se a escola adota avaliação bimestral padronizada (governança) e a
    // disciplina NÃO é uma exceção configurada pela direção, garante que
    // cada plano tenha um item fixo_direcao=1 com atividade='Prova Bimestral'
    // e tipo_avaliacao='PROVA'.
    // Caso contrário (desativada ou exceção), removemos o item de forma segura.
    // ════════════════════════════════════════════════════════════════════
    try {
      const [[config]] = await conn.query(
        `SELECT valor FROM configuracoes_escola
         WHERE escola_id = ? AND chave = 'escola.avaliacao_padrao_bimestral' LIMIT 1`,
        [escola_id]
      );

      const [[configExc]] = await conn.query(
        `SELECT valor FROM configuracoes_escola
         WHERE escola_id = ? AND chave = 'escola.avaliacao_padrao_bimestral.excecoes' LIMIT 1`,
        [escola_id]
      );

      let isException = false;
      if (config?.valor === '1' && configExc?.valor) {
        try {
          const excIds = JSON.parse(configExc.valor);
          if (Array.isArray(excIds) && excIds.length > 0) {
            if (disciplinaIdGlobalResolvido && excIds.map(Number).includes(Number(disciplinaIdGlobalResolvido))) {
              isException = true;
            } else {
              const [rowsExcNames] = await conn.query(
                `SELECT nome FROM disciplinas WHERE escola_id = ? AND id IN (?)`,
                [escola_id, excIds]
              );
              const excNames = rowsExcNames.map(r => String(r.nome).trim().toLowerCase());
              if (excNames.includes(String(disciplina).trim().toLowerCase())) {
                isException = true;
              }
            }
          }
        } catch (excErr) {
          console.warn('[avaliacoes] Erro ao verificar exceções de disciplinas:', excErr.message);
        }
      }

      if (config?.valor === '1' && !isException) {
        for (const planoId of planoIds) {
          // Verifica se já existe item fixo_direcao nesse plano
          const [[jaExiste]] = await conn.query(
            `SELECT id FROM itens_avaliacao WHERE plano_id = ? AND fixo_direcao = 1 LIMIT 1`,
            [planoId]
          );

          if (!jaExiste) {
            // Busca a data de criacao do plano para usar como fallback da data_inicio
            const [[planoInfo]] = await conn.query(
              `SELECT DATE(criado_em) as data_criacao FROM planos_avaliacao WHERE id = ?`,
              [planoId]
            );
            const fallbackData = planoInfo && planoInfo.data_criacao ? planoInfo.data_criacao : new Date();

            await conn.query(
              `INSERT INTO itens_avaliacao
                (plano_id, atividade, tipo_avaliacao, data_inicio, data_final,
                 nota_total, oportunidades, nota_invertida, descricao, fixo_direcao)
               VALUES (?, 'Prova Bimestral', 'PROVA', ?, NULL, 5, 1, 0, NULL, 1)`,
              [planoId, fallbackData]
            );
            console.log(`[avaliacoes] Auto-item Prova Bimestral inserido no plano ${planoId}`);
          } else {
            // Já existe — garante que tipo_avaliacao está correto (PROVA)
            await conn.query(
              `UPDATE itens_avaliacao
               SET atividade = 'Prova Bimestral', tipo_avaliacao = 'PROVA'
               WHERE plano_id = ? AND fixo_direcao = 1`,
              [planoId]
            );
          }
        }
      } else {
        // Se a escola não adota ou se a disciplina é exceção, removemos a Prova Bimestral (fixo_direcao = 1) de forma segura
        for (const planoId of planoIds) {
          const [[jaExiste]] = await conn.query(
            `SELECT id FROM itens_avaliacao WHERE plano_id = ? AND fixo_direcao = 1 LIMIT 1`,
            [planoId]
          );
          if (jaExiste) {
            // Verifica se tem notas no diário para esse item específico
            const [itensAtuais] = await conn.query(
              `SELECT id FROM itens_avaliacao WHERE plano_id = ? ORDER BY id ASC`,
              [planoId]
            );
            const idx = itensAtuais.findIndex(i => i.id === jaExiste.id);
            if (idx !== -1) {
              const [[{ count_notas }]] = await conn.query(
                `SELECT COUNT(*) AS count_notas FROM notas_diario WHERE plano_id = ? AND item_idx = ?`,
                [planoId, idx]
              );
              if (count_notas === 0) {
                await conn.query(
                  `DELETE FROM itens_avaliacao WHERE id = ?`,
                  [jaExiste.id]
                );
                console.log(`[avaliacoes] Auto-item Prova Bimestral removido com segurança do plano ${planoId} (disciplina de exceção ou desativada)`);
              }
            }
          }
        }
      }
    } catch (govErr) {
      // Não bloqueia o salvamento do plano se a verificação de governança falhar
      console.warn('[avaliacoes] Auto-item Prova Bimestral ignorado:', govErr.message);
    }

    await conn.commit();
    inTransaction = false;
    return res.json({ success: true, plano_ids: planoIds });
  } catch (error) {
    if (inTransaction) {
      try { await conn.rollback(); } catch (_) {}
    }
    console.error('[avaliacoes POST] Erro ao salvar plano:', {
      message: error.message,
      code: error.code,
      sqlState: error.sqlState,
      sqlMessage: error.sqlMessage,
      sql: error.sql?.substring(0, 300),
      stack: error.stack?.split('\n').slice(0,5).join(' | ')
    });
    return res.status(500).json({ error: "Erro ao salvar plano de avaliação.", detalhe: error.message });
  } finally {
    conn.release();
  }
});

/**
 * PATCH /api/avaliacoes/:id/item/:itemId/data
 * Professor atualiza a data_inicio de um item específico do PAP.
 * Bloqueado para itens fixo_direcao (Prova Bimestral — gerenciado pela direção).
 * body: { data_inicio: "YYYY-MM-DD" }
 */
router.patch("/:id/item/:itemId/data", async (req, res) => {
  try {
    const { escola_id, usuario_id } = req.user;
    const { id: planoId, itemId } = req.params;
    const { data_inicio } = req.body;

    // Verifica se o plano pertence à escola
    const [[plano]] = await pool.query(
      `SELECT id, status, ano, bimestre, turmas, turno FROM planos_avaliacao WHERE id = ? AND escola_id = ?`,
      [planoId, escola_id]
    );
    if (!plano) {
      return res.status(404).json({ ok: false, error: "Plano não encontrado ou sem permissão." });
    }

    if (!isPerfilDiretorOuVice(req) && plano.turmas) {
      const [turmasCheck] = await pool.query(
        `SELECT id, nome FROM turmas
          WHERE escola_id = ? AND ano = ?
            AND CONVERT(nome USING utf8mb4) COLLATE utf8mb4_unicode_ci
                = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci
            AND (? IS NULL OR CONVERT(turno USING utf8mb4) COLLATE utf8mb4_unicode_ci = CONVERT(? USING utf8mb4) COLLATE utf8mb4_unicode_ci)`,
        [escola_id, plano.ano, plano.turmas, plano.turno || null, plano.turno || null]
      );
      for (const tc of turmasCheck) {
        const estBloq = await verificarEstadoBloqueioDiario(pool, {
          escolaId: escola_id,
          planoId: plano.id,
          turmaId: tc.id,
          anoPlano: plano.ano,
          bimestrePlano: plano.bimestre,
        });
        if (estBloq.fechado) {
          return res.status(403).json({
            ok: false,
            error: estBloq.bloqueado_pela_direcao
              ? "Edição bloqueada pela Direção para esta turma/disciplina."
              : "Diário fechado. Não é possível alterar a data da avaliação.",
          });
        }
      }
    }

    // Verifica se o item existe
    const [[item]] = await pool.query(
      `SELECT id FROM itens_avaliacao WHERE id = ? AND plano_id = ?`,
      [itemId, planoId]
    );
    if (!item) {
      return res.status(404).json({ ok: false, error: "Item não encontrado." });
    }

    const dataFormatada = toDateOnly(data_inicio);
    await pool.query(
      `UPDATE itens_avaliacao SET data_inicio = ?, data_final = ?, updated_at = NOW() WHERE id = ?`,
      [dataFormatada, dataFormatada, itemId]
    );

    return res.json({ ok: true, data_inicio: dataFormatada });
  } catch (error) {
    console.error("Erro ao atualizar data do item:", error);
    return res.status(500).json({ ok: false, error: "Erro interno." });
  }
});

/**
 * 5) PATCH /api/avaliacoes/:id/status
 * A Direção/Coordenação altera o status de um PAP (APROVAR, DEVOLVER, etc.)
 * body: { status: "APROVADO" | "DEVOLVIDO" | "RASCUNHO", motivo?: string }
 */
router.patch("/:id/status", async (req, res) => {

  try {
    const { escola_id } = req.user;
    const { id } = req.params;
    const { status, motivo } = req.body;

    const statusPermitidos = ["APROVADO", "DEVOLVIDO", "RASCUNHO", "LIBERADO", "LIBERACAO_SOLICITADA"];
    if (!status || !statusPermitidos.includes(status)) {
      return res.status(400).json({ error: `Status inválido. Permitidos: ${statusPermitidos.join(", ")}` });
    }

    // Motivo é obrigatório quando devolve
    if (status === "DEVOLVIDO" && (!motivo || !motivo.trim())) {
      return res.status(400).json({ error: "O motivo da devolução é obrigatório." });
    }

    // Verifica se o plano pertence à escola
    const [[plano]] = await pool.query(
      `SELECT id, status AS status_atual FROM planos_avaliacao WHERE id = ? AND escola_id = ?`,
      [id, escola_id]
    );

    if (!plano) {
      return res.status(404).json({ error: "Plano não encontrado." });
    }

    // Se aprovado → limpa motivo_devolucao; se devolvido → salva motivo
    const motivoValue = status === "DEVOLVIDO" ? motivo.trim() : null;

    await pool.query(
      `UPDATE planos_avaliacao SET status = ?, motivo_devolucao = ?, updated_at = NOW() WHERE id = ?`,
      [status, motivoValue, id]
    );

    return res.json({ ok: true, message: `Status alterado para ${status}.` });
  } catch (error) {
    console.error("Erro ao alterar status do plano:", error);
    return res.status(500).json({ ok: false, error: "Erro interno do servidor." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/avaliacoes/:id/salvar-notas
// Salva as notas granulares do diário (por item do PAP) na tabela notas_diario
// ═══════════════════════════════════════════════════════════════════════════
router.post("/:id/salvar-notas", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const planoId = req.params.id;
    const { turma_id, notas, cores } = req.body;
    // notas = { "alunoId_itemIdx_opIdx": valor, ... }
    // cores = { "alunoId_itemIdx_opIdx": "red"|"yellow"|"green"|null, ... }

    if (!turma_id || !notas || typeof notas !== "object") {
      return res.status(400).json({ error: "turma_id e notas são obrigatórios." });
    }

    // Verificar se o plano pertence a essa escola
    const [[plano]] = await pool.query(
      "SELECT id, status, disciplina, bimestre, ano FROM planos_avaliacao WHERE id = ? AND escola_id = ?",
      [planoId, escola_id]
    );
    if (!plano) {
      return res.status(404).json({ error: "Plano não encontrado." });
    }

    // Verificar Zero-Trust se o diário está fechado ou bloqueado pela Direção (individual ou por turma)
    const estadoBloqueio = await verificarEstadoBloqueioDiario(pool, {
      escolaId: escola_id,
      planoId,
      turmaId: turma_id,
      anoPlano: plano.ano,
      bimestrePlano: plano.bimestre,
    });
    if (estadoBloqueio.fechado) {
      return res.status(403).json({
        error: estadoBloqueio.bloqueado_pela_direcao
          ? "Edição bloqueada pela Direção para esta turma/disciplina. Não é possível alterar notas em nenhuma coluna do diário."
          : "Diário já fechado para esta turma. Não é possível editar.",
        bloqueado_pela_direcao: estadoBloqueio.bloqueado_pela_direcao,
      });
    }

    // 1) Obter itens do plano para identificar itens fixo_direcao (Prova Bimestral da Direção)
    const [itensPlano] = await pool.query(
      "SELECT id, fixo_direcao FROM itens_avaliacao WHERE plano_id = ? ORDER BY id ASC",
      [planoId]
    );
    const fixoDirecaoItemIndices = new Set();
    itensPlano.forEach((item, idx) => {
      if (item.fixo_direcao === 1 || item.fixo_direcao === true) {
        fixoDirecaoItemIndices.add(idx);
      }
    });

    // 2) Detectar alunos com notas importadas do Gabarito Oficial (para proteger contra exclusão indevida)
    let alunosComGabarito = new Set();
    try {
      if (plano.disciplina && plano.bimestre) {
        const bimestreNum = String(plano.bimestre).replace(/\D/g, "");
        const [gabsRows] = await pool.query(
          `SELECT DISTINCT ga.id
           FROM gabarito_avaliacoes ga
           WHERE ga.escola_id = ?
             AND ga.bimestre LIKE ?
             AND JSON_CONTAINS(
               CONVERT(ga.disciplinas_config USING utf8mb4) COLLATE utf8mb4_unicode_ci,
               JSON_OBJECT('nome', CONVERT(? USING utf8mb4)) COLLATE utf8mb4_unicode_ci
             )`,
          [escola_id, `%${bimestreNum}%`, plano.disciplina]
        );
        if (gabsRows.length > 0) {
          const gabIds = gabsRows.map(g => g.id);
          const placeholders = gabIds.map(() => "?").join(",");
          const [alunosGabRows] = await pool.query(
            `SELECT DISTINCT a.id AS aluno_id
             FROM gabarito_respostas gr
             JOIN alunos a
               ON CONVERT(a.codigo USING utf8mb4) COLLATE utf8mb4_unicode_ci
                  = CONVERT(gr.codigo_aluno USING utf8mb4) COLLATE utf8mb4_unicode_ci
              AND a.escola_id = ?
             JOIN matriculas m ON m.aluno_id = a.id AND m.turma_id = ? AND m.escola_id = ?
             WHERE gr.avaliacao_id IN (${placeholders})
               AND gr.escola_id = ?`,
            [escola_id, turma_id, escola_id, ...gabIds, escola_id]
          );
          alunosComGabarito = new Set(alunosGabRows.map(r => r.aluno_id));
        }
      }
    } catch (gabErr) {
      console.warn("[salvar-notas] Aviso ao checar alunosComGabarito:", gabErr.message);
    }

    // 3) Preparar batch de notas válidas e mapear chaves presentes
    const values = [];
    const keysPresentes = new Set();
    const entries = Object.entries(notas);

    for (const [key, rawVal] of entries) {
      if (rawVal === "" || rawVal === null || rawVal === undefined) continue;
      const parts = key.split("_");
      if (parts.length < 3) continue;
      const alunoId = parseInt(parts[0], 10);
      const itemIdx = parseInt(parts[1], 10);
      const opIdx = parseInt(parts[2], 10);
      if (isNaN(alunoId) || isNaN(itemIdx) || isNaN(opIdx)) continue;

      const numVal = parseFloat(String(rawVal));
      if (isNaN(numVal)) continue;

      const cor = cores?.[key] || null;
      values.push([escola_id, planoId, turma_id, alunoId, itemIdx, opIdx, numVal, cor]);
      keysPresentes.add(`${alunoId}_${itemIdx}_${opIdx}`);
    }

    // 4) Identificar notas existentes no banco que foram apagadas pelo professor
    const [rowsExistentes] = await pool.query(
      `SELECT id, aluno_id, item_idx, oportunidade_idx
       FROM notas_diario
       WHERE plano_id = ? AND turma_id = ? AND escola_id = ?`,
      [planoId, turma_id, escola_id]
    );

    const idsParaDeletar = [];
    for (const row of rowsExistentes) {
      const rowKey = `${row.aluno_id}_${row.item_idx}_${row.oportunidade_idx}`;
      if (!keysPresentes.has(rowKey)) {
        idsParaDeletar.push(row.id);
      }
    }

    // 5) Executar exclusão e upsert dentro de transação atômica
    if (idsParaDeletar.length > 0 || values.length > 0) {
      const conn = await pool.getConnection();
      let inTransaction = false;
      try {
        await conn.beginTransaction();
        inTransaction = true;

        if (idsParaDeletar.length > 0) {
          await conn.query(
            `DELETE FROM notas_diario WHERE id IN (?)`,
            [idsParaDeletar]
          );
        }

        if (values.length > 0) {
          await conn.query(
            `INSERT INTO notas_diario (escola_id, plano_id, turma_id, aluno_id, item_idx, oportunidade_idx, nota, cor)
             VALUES ?
             ON DUPLICATE KEY UPDATE nota = VALUES(nota), cor = VALUES(cor), updated_at = NOW()`,
            [values]
          );
        }

        await conn.commit();
        inTransaction = false;
      } catch (dbErr) {
        if (inTransaction) {
          try { await conn.rollback(); } catch (_) {}
        }
        throw dbErr;
      } finally {
        conn.release();
      }
    }

    // Sincroniza automaticamente as notas completas deste plano/turma com o boletim (`notas`),
    // garantindo que edições feitas pelo professor no diário já reflitam no Boletim sem exigir nova exportação manual.
    await sincronizarDiarioParaBoletim(pool, escola_id, {
      turma_id: Number(turma_id),
      plano_id: Number(planoId),
    }).catch((syncErr) => {
      console.warn("[salvar-notas] Aviso ao sincronizar diário com boletim:", syncErr.message);
    });

    let message = "Diário salvo com sucesso!";
    if (values.length > 0 && idsParaDeletar.length > 0) {
      message = `Diário salvo com sucesso! (${values.length} nota(s) salva(s), ${idsParaDeletar.length} apagada(s))`;
    } else if (values.length > 0) {
      message = `Diário salvo com sucesso! (${values.length} nota(s) salva(s))`;
    } else if (idsParaDeletar.length > 0) {
      message = `Diário salvo com sucesso! (${idsParaDeletar.length} nota(s) apagada(s))`;
    } else {
      message = "Diário atualizado com sucesso.";
    }

    return res.json({
      ok: true,
      message,
      total: values.length,
      deletadas: idsParaDeletar.length,
    });
  } catch (err) {
    console.error("Erro ao salvar notas do diário:", err);
    return res.status(500).json({ error: "Erro ao salvar notas." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/avaliacoes/:id/notas-diario
// Carrega as notas granulares do diário para uma turma específica.
// Também retorna `alunosComGabarito`: array de aluno_ids cuja nota fixo_direcao
// foi importada pelo módulo de Gabarito (e não digitada manualmente).
// ═══════════════════════════════════════════════════════════════════════════
router.get("/:id/notas-diario", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const planoId = req.params.id;
    const turmaId = req.query.turma_id;

    if (!turmaId) {
      return res.status(400).json({ error: "turma_id é obrigatório." });
    }

    // ── 1. Notas granulares do diário ──────────────────────────────────────
    const [rows] = await pool.query(
      `SELECT aluno_id, item_idx, oportunidade_idx, nota, cor
       FROM notas_diario
       WHERE plano_id = ? AND turma_id = ? AND escola_id = ?`,
      [planoId, turmaId, escola_id]
    );

    const notas = {};
    const cores = {};
    for (const row of rows) {
      const key = `${row.aluno_id}_${row.item_idx}_${row.oportunidade_idx}`;
      notas[key] = Number(row.nota);
      if (row.cor) cores[key] = row.cor;
    }

    // ── 2. Detectar quais alunos têm nota originada do Gabarito ────────────
    // Busca o plano para obter disciplina + bimestre, depois cruza com
    // gabarito_avaliacoes e gabarito_respostas para determinar com precisao
    // quais alunos tiveram a Prova Bimestral preenchida via gabarito.
    let alunosComGabarito = [];
    try {
      const [[plano]] = await pool.query(
        `SELECT disciplina, bimestre FROM planos_avaliacao WHERE id = ? AND escola_id = ?`,
        [planoId, escola_id]
      );

      if (plano) {
        const bimestreNum = String(plano.bimestre).replace(/\D/g, ""); // "2º Bimestre" → "2"

        // Gabaritos da mesma escola/disciplina/bimestre
        const [gabsRows] = await pool.query(
          `SELECT DISTINCT ga.id
           FROM gabarito_avaliacoes ga
           WHERE ga.escola_id = ?
             AND ga.bimestre LIKE ?
             AND JSON_CONTAINS(
               CONVERT(ga.disciplinas_config USING utf8mb4) COLLATE utf8mb4_unicode_ci,
               JSON_OBJECT('nome', CONVERT(? USING utf8mb4)) COLLATE utf8mb4_unicode_ci
             )`,
          [escola_id, `%${bimestreNum}%`, plano.disciplina]
        );

        if (gabsRows.length > 0) {
          const gabIds = gabsRows.map(g => g.id);
          const placeholders = gabIds.map(() => "?").join(",");

          // Alunos da turma que têm respostas nesse(s) gabarito(s)
          const [alunosGabRows] = await pool.query(
            `SELECT DISTINCT a.id AS aluno_id
             FROM gabarito_respostas gr
             JOIN alunos a
               ON CONVERT(a.codigo USING utf8mb4) COLLATE utf8mb4_unicode_ci
                  = CONVERT(gr.codigo_aluno USING utf8mb4) COLLATE utf8mb4_unicode_ci
              AND a.escola_id = ?
             JOIN matriculas m ON m.aluno_id = a.id AND m.turma_id = ? AND m.escola_id = ?
             WHERE gr.avaliacao_id IN (${placeholders})
               AND gr.escola_id = ?`,
            [escola_id, turmaId, escola_id, ...gabIds, escola_id]
          );

          alunosComGabarito = alunosGabRows.map(r => r.aluno_id);
        }
      }
    } catch (gabErr) {
      // Nao critico: sem esse dado o frontend simplesmente nao exibe o aviso de gabarito
      console.warn("[notas-diario] Erro ao detectar alunosComGabarito (nao critico):", gabErr.message);
    }

    return res.json({ ok: true, notas, cores, alunosComGabarito });
  } catch (err) {
    console.error("Erro ao carregar notas do diário:", err);
    return res.status(500).json({ error: "Erro ao carregar notas." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/avaliacoes/:id/status-diario
// Verifica se o diário está fechado para uma turma
// ═══════════════════════════════════════════════════════════════════════════
router.get("/:id/status-diario", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const planoId = req.params.id;
    const turmaId = req.query.turma_id;

    if (!turmaId) {
      return res.status(400).json({ error: "turma_id é obrigatório." });
    }

    const estadoBloqueio = await verificarEstadoBloqueioDiario(pool, {
      escolaId: escola_id,
      planoId,
      turmaId,
    });

    return res.json({
      ok: true,
      fechado: estadoBloqueio.fechado,
      bloqueado_pela_direcao: estadoBloqueio.bloqueado_pela_direcao,
      turma_bloqueada: estadoBloqueio.turma_bloqueada,
      fechamento: estadoBloqueio.fechamento,
    });
  } catch (err) {
    console.error("Erro ao verificar status do diário:", err);
    return res.status(500).json({ error: "Erro ao verificar status." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/avaliacoes/:id/exportar-boletim
// Exporta os TOTAIs do diário para a tabela notas (boletim).
// fechar_diario = false/omitido → exporta sem fechar (professor pode atualizar depois)
// fechar_diario = true          → exporta E fecha o diário definitivamente
// ═══════════════════════════════════════════════════════════════════════════
router.post("/:id/exportar-boletim", async (req, res) => {
  const conn = await pool.getConnection();
  let inTransaction = false;
  try {
    const { escola_id } = req.user;
    const userId = req.user?.id || req.user?.usuario_id;
    const planoId = req.params.id;
    const { turma_id, fechar_diario } = req.body;

    if (!turma_id) {
      return res.status(400).json({ error: "turma_id é obrigatório." });
    }

    // 1) Buscar o plano
    const [[plano]] = await conn.query(
      "SELECT id, disciplina, bimestre, ano, escola_id, status FROM planos_avaliacao WHERE id = ? AND escola_id = ?",
      [planoId, escola_id]
    );
    if (!plano) {
      return res.status(404).json({ error: "Plano não encontrado." });
    }

    // Buscar os itens de avaliação do plano (ordenados por id ASC para corresponder a item_idx)
    const [itensPlano] = await conn.query(
      "SELECT * FROM itens_avaliacao WHERE plano_id = ? ORDER BY id ASC",
      [planoId]
    );
    const arrItens = itensPlano || [];

    // 2) Se o diário já está fechado ou bloqueado pela Direção, bloquear qualquer operação
    const estadoBloqueio = await verificarEstadoBloqueioDiario(conn, {
      escolaId: escola_id,
      planoId,
      turmaId: turma_id,
      anoPlano: plano.ano,
      bimestrePlano: plano.bimestre,
    });
    if (estadoBloqueio.fechado) {
      return res.status(403).json({
        error: estadoBloqueio.bloqueado_pela_direcao
          ? "Edição bloqueada pela Direção para esta turma/disciplina."
          : "Diário já está fechado. Solicite a reabertura caso precise alterar.",
        bloqueado_pela_direcao: estadoBloqueio.bloqueado_pela_direcao,
      });
    }

    // 3) Resolver disciplina_id priorizando a modulação da turma (evita pegar ID de outra etapa com mesmo nome)
    const [turmaDiscs] = await conn.query(
      `SELECT DISTINCT d.id, d.nome, d.nome_oficial, d.abreviatura
       FROM disciplinas d
       JOIN modulacao m ON m.disciplina_id = d.id
       WHERE d.escola_id = ?
         AND m.turma_id = ?`,
      [escola_id, turma_id]
    );
    let discObj = resolverDisciplina(plano.disciplina, turmaDiscs);
    if (!discObj) {
      const [allDiscs] = await conn.query(
        "SELECT id, nome, nome_oficial, abreviatura FROM disciplinas WHERE escola_id = ?",
        [escola_id]
      );
      discObj = resolverDisciplina(plano.disciplina, allDiscs);
    }
    if (!discObj) {
      return res.status(400).json({ error: `Disciplina '${plano.disciplina}' não encontrada.` });
    }
    const disciplinaId = discObj.id;

    // 4) Resolver bimestre numérico
    const bimestreNum = parseBimestre(plano.bimestre);
    if (!bimestreNum) {
      return res.status(400).json({ error: `Bimestre '${plano.bimestre}' inválido.` });
    }

    const ano = plano.ano || new Date().getFullYear();

    // 5) Buscar totais por aluno a partir de notas_diario (calcula somatória de todas as subdivisões e maior nota entre original e RC/RCp)
    const [rowsNotas] = await conn.query(
      `SELECT aluno_id, item_idx, oportunidade_idx, nota, cor
       FROM notas_diario
       WHERE plano_id = ? AND turma_id = ? AND escola_id = ?`,
      [planoId, turma_id, escola_id]
    );

    if (rowsNotas.length === 0) {
      return res.status(400).json({ error: "Nenhuma nota encontrada no diário para exportar." });
    }

    const notasPorAluno = {};
    for (const r of rowsNotas) {
      if (!notasPorAluno[r.aluno_id]) notasPorAluno[r.aluno_id] = {};
      notasPorAluno[r.aluno_id][`${r.item_idx}_${r.oportunidade_idx}`] = {
        nota: Number(r.nota),
        cor: r.cor
      };
    }

    const totais = [];
    if (arrItens.length === 0) {
      // Fallback de segurança se itens_avaliacao não tiver registros
      for (const [alunoIdStr, mapaNotas] of Object.entries(notasPorAluno)) {
        const aluno_id = parseInt(alunoIdStr, 10);
        let total = 0;
        for (const entry of Object.values(mapaNotas)) {
          if (entry && !isNaN(entry.nota) && entry.cor !== 'ausente') {
            total += entry.nota;
          }
        }
        totais.push({ aluno_id, total: Math.min(10, total) });
      }
    } else {
      for (const [alunoIdStr, mapaNotas] of Object.entries(notasPorAluno)) {
        const aluno_id = parseInt(alunoIdStr, 10);
        let totalRegular = 0;
        let totalExtra = 0;

        arrItens.forEach((item, itemIdx) => {
          const isExtra = !!item.ponto_extra || !!item.eh_ponto_extra || item.tipo_avaliacao === "Ponto Extra";
          const isFixo = !!item.fixo_direcao;

          if (isFixo) {
            const entry = mapaNotas[`${itemIdx}_0`];
            if (entry && !isNaN(entry.nota)) {
              totalRegular += entry.nota;
            }
            return;
          }

          if (isExtra) {
            const entry = mapaNotas[`${itemIdx}_0`];
            if (entry && !isNaN(entry.nota)) {
              totalExtra += entry.nota;
            }
            return;
          }

          const freq = Number(item.oportunidades) || 1;
          for (let opIdx = 0; opIdx < freq; opIdx++) {
            const entryOrig = mapaNotas[`${itemIdx}_${opIdx}`];
            const isAusente = entryOrig?.cor === "ausente";
            const numOrig = (!isAusente && entryOrig && entryOrig.nota !== null && !isNaN(entryOrig.nota)) ? entryOrig.nota : null;

            const rcOpIdx = freq > 1 ? 100 + opIdx : 1;
            const entryRC = mapaNotas[`${itemIdx}_${rcOpIdx}`] || (freq === 1 ? mapaNotas[`${itemIdx}_100`] : null);
            const numRC = (entryRC && entryRC.nota !== null && !isNaN(entryRC.nota)) ? entryRC.nota : null;

            const rcpOpIdx = freq > 1 ? 200 + opIdx : 2;
            const entryRCp = mapaNotas[`${itemIdx}_${rcpOpIdx}`] || (freq === 1 ? mapaNotas[`${itemIdx}_200`] : null);
            const numRCp = (entryRCp && entryRCp.nota !== null && !isNaN(entryRCp.nota)) ? entryRCp.nota : null;

            if (isAusente) {
              if (numRCp !== null) {
                totalRegular += numRCp;
              }
              continue;
            }

            const candidatos = [numOrig, numRC, numRCp].filter(n => n !== null);
            if (candidatos.length > 0) {
              totalRegular += Math.max(...candidatos);
            }
          }
        });

        let totalFinal = totalRegular + totalExtra;
        if (totalFinal > 10) totalFinal = 10;
        totais.push({ aluno_id, total: totalFinal });
      }
    }

    if (totais.length === 0) {
      return res.status(400).json({ error: "Nenhuma nota encontrada no diário para exportar." });
    }

    await ensureDiarioBloqueioSchema();

    // 6) Transação: UPSERT nas notas + registrar fechamento
    await conn.beginTransaction();
    inTransaction = true;

    let inseridas = 0;
    let atualizadas = 0;

    for (const row of totais) {
      const nota = Math.min(10, Math.max(0, Number(row.total))).toFixed(2);
      const [result] = await conn.query(
        `INSERT INTO notas (escola_id, aluno_id, ano, bimestre, disciplina_id, nota, editado_conselho, data_lancamento)
         VALUES (?, ?, ?, ?, ?, ?, 0, NOW())
         ON DUPLICATE KEY UPDATE nota = VALUES(nota), editado_conselho = 0, data_lancamento = NOW()`,
        [escola_id, row.aluno_id, ano, bimestreNum, disciplinaId, nota]
      );
      if (result.insertId > 0) inseridas++;
      else atualizadas++;
    }

    // 7) Registrar fechamento SOMENTE se o professor decidiu fechar
    if (fechar_diario) {
      await conn.query(
        `INSERT INTO diario_fechamento (escola_id, plano_id, turma_id, fechado_por, total_alunos, total_notas_exportadas, bloqueado_pela_direcao)
         VALUES (?, ?, ?, ?, ?, ?, 0)
         ON DUPLICATE KEY UPDATE
           fechado_por = VALUES(fechado_por),
           total_alunos = VALUES(total_alunos),
           total_notas_exportadas = VALUES(total_notas_exportadas)`,
        [escola_id, planoId, turma_id, userId, totais.length, inseridas + atualizadas]
      );
    }

    await conn.commit();
    inTransaction = false;

    return res.json({
      ok: true,
      message: fechar_diario
        ? `Diário fechado! ${totais.length} aluno(s) exportado(s) para o boletim.`
        : `Notas exportadas! ${totais.length} aluno(s) processado(s). Diário permanece aberto.`,
      diario_fechado: !!fechar_diario,
      resumo: {
        totalAlunos: totais.length,
        notasInseridas: inseridas,
        notasAtualizadas: atualizadas,
        disciplina: plano.disciplina,
        bimestre: plano.bimestre,
        ano,
      },
    });
  } catch (err) {
    if (inTransaction) {
      try { await conn.rollback(); } catch (_) {}
    }
    console.error("Erro ao exportar notas para boletim:", err);
    return res.status(500).json({ error: "Erro ao exportar notas para o boletim.", detalhe: err.message });
  } finally {
    conn.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /:id/solicitar-reabertura-diario
// Professor solicita reabertura do diario fechado.
// Cria registro em solicitacoes_reabertura_diario (status: PENDENTE).
// PASSO 3 (Pedagogico) devera aprovar/negar via rota separada.
// ─────────────────────────────────────────────────────────────────────────────
router.post("/:id/solicitar-reabertura-diario", async (req, res) => {
  const planoId = req.params.id;
  const { turma_id, motivo, aluno_id, aluno_nome } = req.body;
  const professor_id =
    req.user?.usuario_id ||
    req.user?.id ||
    req.user?.userId ||
    req.user?.usuarioId ||
    req.user?.user_id ||
    req.user?.id_usuario ||
    req.headers["x-professor-id"] ||
    null;
  const escola_id = req.user?.escola_id || req.headers["x-escola-id"] || null;

  if (!turma_id || !motivo?.trim()) {
    return res.status(400).json({ ok: false, error: "turma_id e motivo sao obrigatorios." });
  }

  try {
    // 1) Garantir que a tabela existe (idempotente)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS solicitacoes_reabertura_diario (
        id                INT AUTO_INCREMENT PRIMARY KEY,
        plano_id          INT NOT NULL,
        turma_id          INT NOT NULL,
        escola_id         INT,
        professor_id      INT,
        aluno_id          INT,
        aluno_nome        VARCHAR(255),
        motivo            TEXT NOT NULL,
        status            ENUM('PENDENTE','APROVADA','NEGADA') NOT NULL DEFAULT 'PENDENTE',
        resposta_pedagogico TEXT,
        respondido_por    INT,
        respondido_em     DATETIME,
        criado_em         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_plano_turma (plano_id, turma_id),
        INDEX idx_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    // 2) Verificar se o diario esta de fato fechado e se nao foi bloqueado pela Direcao
    const estadoBloqueio = await verificarEstadoBloqueioDiario(pool, {
      escolaId: escola_id,
      planoId,
      turmaId: turma_id,
    });
    if (!estadoBloqueio.fechado) {
      return res.status(400).json({ ok: false, error: "O diario nao esta fechado." });
    }
    if (estadoBloqueio.bloqueado_pela_direcao) {
      return res.status(403).json({
        ok: false,
        error: "Este diário está bloqueado institucionalmente pela Direção. Somente o Diretor ou Vice-Diretor pode desbloqueá-lo.",
      });
    }

    // 3) Verificar se ja existe solicitacao PENDENTE
    const [[pendente]] = await pool.query(
      "SELECT id FROM solicitacoes_reabertura_diario WHERE plano_id = ? AND turma_id = ? AND status = 'PENDENTE'",
      [planoId, turma_id]
    );
    if (pendente) {
      return res.status(409).json({ ok: false, error: "Ja existe uma solicitacao de reabertura pendente para este diario." });
    }

    // 4) Inserir solicitacao
    const [result] = await pool.query(
      `INSERT INTO solicitacoes_reabertura_diario
         (plano_id, turma_id, escola_id, professor_id, aluno_id, aluno_nome, motivo)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [planoId, turma_id, escola_id, professor_id, aluno_id || null, aluno_nome || null, motivo.trim()]
    );

    return res.json({
      ok: true,
      id: result.insertId,
      message: "Solicitacao de reabertura enviada. Aguarde a aprovacao do Pedagogico.",
    });
  } catch (err) {
    console.error("Erro ao solicitar reabertura de diario:", err);
    return res.status(500).json({ ok: false, error: "Erro interno ao processar a solicitacao." });
  }
});


// ─── Helpers ─────────────────────────────────────────────────────────────────

function parseBimestre(bimestreStr) {
  if (!bimestreStr) return null;
  const match = String(bimestreStr).match(/(\d)/);
  if (match) {
    const num = parseInt(match[1], 10);
    if (num >= 1 && num <= 4) return num;
  }
  return null;
}

export default router;
