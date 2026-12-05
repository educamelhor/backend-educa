// routes/alunos_impressao.js
// ============================================================================
// Rotas relacionadas à impressão de boletins
// Agora retornando RANKING por ESCOLA e também por TURMA
// Fix (2026): usa tabela `matriculas` (igual à Fiscalização de Notas) para
// buscar alunos da turma, evitando o campo legado `alunos.turma_id` que
// aponta para turmas de anos anteriores.
// ============================================================================

import express from "express";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import pool from "../db.js";
import { reconciliarNotasComModulacao, sincronizarDiarioParaBoletim } from "../utils/disciplinasHelper.js";

const router = express.Router();

// Ano-base do ranking — usa o ano letivo atual
const ANO_RANKING = new Date().getFullYear();
const PRINT_SECRET = process.env.PRINT_SECRET || "123456";

function safeSecretEqual(recebido, esperado) {
  if (!recebido || !esperado) return false;
  const bufA = Buffer.from(String(recebido), "utf8");
  const bufB = Buffer.from(String(esperado), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Valida acesso Zero-Trust na rota de impressão:
 * exige JWT válido (com isolamento multi-tenant de escola) OU PRINT_SECRET do motor Playwright.
 */
function validarAcessoImpressao(req, res, escolaIdAlvo = null) {
  const authHeader = req.headers?.authorization || "";
  const bearerToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : (req.query?.token || null);

  if (bearerToken && process.env.JWT_SECRET) {
    try {
      const payload = jwt.verify(bearerToken, process.env.JWT_SECRET);
      const isPlataforma = payload?.scope === "plataforma" || payload?.perfil === "SUPER_ADMIN";
      const headerEscola = req.headers?.["x-escola-id"] ? Number(req.headers["x-escola-id"]) : null;
      const userEscola = payload?.escola_id ? Number(payload.escola_id) : null;

      if (!isPlataforma && escolaIdAlvo && userEscola && userEscola !== Number(escolaIdAlvo) && headerEscola !== Number(escolaIdAlvo)) {
        res.status(403).json({ error: "Acesso negado para esta escola." });
        return false;
      }
      req.user = payload;
      return true;
    } catch {
      // Se o token estiver expirado mas vier do Playwright interno com secret válido, permite fallback ao secret abaixo
    }
  }

  const secretCandidate = req.query?.secret || req.headers?.["x-print-secret"] || req.body?.secret;
  if (safeSecretEqual(secretCandidate, PRINT_SECRET)) {
    return true;
  }

  res.status(401).json({ error: "Não autorizado para emissão de boletins." });
  return false;
}

const BOLETIM_CONFIG_DEFAULTS = {
  "boletim.exibir_ano_anterior": "0",
  "boletim.exibir_media_rodape": "1",
  "boletim.exibir_faltas": "1",
  "boletim.exibir_ranking": "1",
  "boletim.exibir_media_turma": "0",
};

async function obterBoletimConfigEscola(pool, escolaId) {
  const config = { ...BOLETIM_CONFIG_DEFAULTS };
  if (!escolaId) return config;
  try {
    const [rows] = await pool.query(
      `SELECT chave, valor FROM configuracoes_escola
       WHERE escola_id = ? AND (chave LIKE 'boletim.%' OR chave LIKE 'boletim.app.%')`,
      [Number(escolaId)]
    );
    for (const r of rows) {
      config[r.chave] = String(r.valor);
    }
  } catch (err) {
    console.warn("[impressao/boletins] Aviso ao ler configuracoes_escola:", err.message);
  }
  return config;
}

// -------------------------------------------------------------------------
// POST /api/impressao/boletins
// Objetivo: receber lista de alunos (via body) e retornar seus boletins
// -------------------------------------------------------------------------
router.post("/impressao/boletins", async (req, res) => {
  try {
    if (!validarAcessoImpressao(req, res, null)) return;

    const { alunos } = req.body;

    if (!alunos || alunos.length === 0) {
      return res.status(400).json({ error: "Nenhum aluno enviado." });
    }

    // Extrair apenas os códigos dos alunos recebidos
    const codigos = alunos.map((a) => a.codigo);

    const boletins = await montaBoletins(pool, { codigos });
    res.json({ boletins, boletim_config: boletins[0]?.boletim_config || null });
  } catch (err) {
    console.error("Erro ao buscar boletins (POST):", err);
    res.status(500).json({ error: "Erro ao buscar boletins." });
  }
});

// -------------------------------------------------------------------------
// GET /api/impressao/boletins?turma_id=123
// Objetivo: buscar todos os alunos de uma turma e retornar boletins completos
// FIX 2026: usa COALESCE(m.status, a.status) e COALESCE(m.turma_id, a.turma_id)
// para garantir que alunos ativos na matriculas sejam encontrados mesmo se a.status for Inativo
// -------------------------------------------------------------------------
router.get("/impressao/boletins", async (req, res) => {
  try {
    const { turma_id, aluno_id, ano } = req.query;

    if (!turma_id) {
      return res
        .status(400)
        .json({ error: "Parâmetro turma_id é obrigatório." });
    }

    // ── Descobrir dados da turma ──
    const [[turmaInfo]] = await pool.query(
      `SELECT t.id, t.nome AS turma, t.turno, t.etapa, t.escola_id, t.regime, t.ano
         FROM turmas t
        WHERE t.id = ?`,
      [turma_id]
    );

    if (!turmaInfo) {
      if (!validarAcessoImpressao(req, res, null)) return;
      return res.json({ turma_id, total: 0, alunos: [] });
    }

    if (!validarAcessoImpressao(req, res, turmaInfo.escola_id)) return;

    const anoLetivo = ano ? Number(ano) : (turmaInfo.ano ? Number(turmaInfo.ano) : new Date().getFullYear());
    const escolaIdTurma = turmaInfo.escola_id;

    if (escolaIdTurma) {
      await reconciliarNotasComModulacao(pool, escolaIdTurma, {
        turma_id: Number(turma_id),
      }).catch(() => {});
      await sincronizarDiarioParaBoletim(pool, escolaIdTurma, {
        ano: anoLetivo,
        turma_id: Number(turma_id),
      }).catch(() => {});
    }

    // 1) Buscar alunos da turma (suporta a.turma_id ou m.turma_id)
    let alunoFilterSql = "";
    const queryParams = [
      turmaInfo.turma,
      turmaInfo.turno,
      turmaInfo.id,
      turmaInfo.etapa,
      turmaInfo.regime || null,
      anoLetivo,
      turma_id,
      turma_id,
    ];

    if (aluno_id) {
      alunoFilterSql = " AND (a.id = ? OR a.codigo = ?)";
      queryParams.push(aluno_id, aluno_id);
    }

    let [alunosDados] = await pool.query(
      `SELECT DISTINCT
         a.id,
         a.codigo,
         a.estudante AS nome,
         ? AS turma,
         ? AS turno,
         ? AS turma_id,
         COALESCE(m.status, a.status, 'ativo') AS status,
         COALESCE(a.escola_id, m.escola_id) AS escola_id,
         ? AS etapa,
         ? AS regime
       FROM alunos a
       LEFT JOIN matriculas m ON m.aluno_id = a.id AND m.ano_letivo = ?
       WHERE (m.turma_id = ? OR a.turma_id = ?)
         AND (
           COALESCE(m.status, a.status, 'ativo') IS NULL 
           OR UPPER(COALESCE(m.status, a.status, 'ativo')) NOT IN ('INATIVO', 'INATIVA', 'EXCLUIDO', 'TRANSFERIDO')
         )
         ${alunoFilterSql}
       ORDER BY a.estudante`,
      queryParams
    );

    // Fallback sem filtro estrito de m.ano_letivo na JOIN caso a matricula esteja sem ano
    if (alunosDados.length === 0) {
      const fallbackParams = [
        turmaInfo.turma,
        turmaInfo.turno,
        turmaInfo.id,
        turmaInfo.etapa,
        turmaInfo.regime || null,
        turma_id,
        turma_id,
      ];

      if (aluno_id) {
        fallbackParams.push(aluno_id, aluno_id);
      }

      [alunosDados] = await pool.query(
        `SELECT DISTINCT
           a.id,
           a.codigo,
           a.estudante AS nome,
           ? AS turma,
           ? AS turno,
           ? AS turma_id,
           COALESCE(m.status, a.status, 'ativo') AS status,
           COALESCE(a.escola_id, m.escola_id) AS escola_id,
           ? AS etapa,
           ? AS regime
         FROM alunos a
         LEFT JOIN matriculas m ON m.aluno_id = a.id
         WHERE (m.turma_id = ? OR a.turma_id = ?)
           AND (
             COALESCE(m.status, a.status, 'ativo') IS NULL 
             OR UPPER(COALESCE(m.status, a.status, 'ativo')) NOT IN ('INATIVO', 'INATIVA', 'EXCLUIDO', 'TRANSFERIDO')
           )
           ${alunoFilterSql}
         ORDER BY a.estudante`,
        fallbackParams
      );
    }

    if (alunosDados.length === 0) {
      return res.json({ turma_id, total: 0, alunos: [] });
    }

    // 2–4) Buscar notas, disciplinas da turma (incluindo semestres) e configurações de governança em paralelo
    const alunoIds = alunosDados.map((a) => a.id);
    const [
      [notas],
      [cargasRaw],
      boletimConfig,
    ] = await Promise.all([
      pool.query(
        `SELECT
           n.aluno_id,
           a.codigo AS aluno_codigo,
           d.nome AS disciplina,
           n.nota,
           n.faltas,
           n.ano,
           n.bimestre,
           d.id AS disciplina_id
         FROM notas n
         INNER JOIN disciplinas d ON n.disciplina_id = d.id
         INNER JOIN alunos a ON n.aluno_id = a.id
         WHERE n.aluno_id IN (?)
         ORDER BY n.ano, n.bimestre, d.nome`,
        [alunoIds]
      ),
      pool.query(
        `SELECT tc.disciplina_id AS id, UPPER(d.nome) AS nome, COALESCE(tc.semestre, 1) AS semestre
           FROM turma_cargas tc
           JOIN disciplinas d ON d.id = tc.disciplina_id
          WHERE tc.turma_id = ?
          ORDER BY UPPER(d.nome)`,
        [turma_id]
      ),
      obterBoletimConfigEscola(pool, escolaIdTurma),
    ]);

    const dedupDiscs = (rows) => {
      const seen = new Set();
      const out = [];
      for (const r of rows || []) {
        const key = Number(r.id);
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ id: r.id, nome: r.nome });
        }
      }
      return out;
    };

    const disciplinasSem1 = dedupDiscs((cargasRaw || []).filter((c) => Number(c.semestre) === 1));
    const disciplinasSem2 = dedupDiscs((cargasRaw || []).filter((c) => Number(c.semestre) === 2));
    let disciplinasTurma =
      String(turmaInfo.regime || "").toLowerCase() === "semestral"
        ? dedupDiscs(cargasRaw)
        : (disciplinasSem1.length > 0 ? disciplinasSem1 : dedupDiscs(cargasRaw));

    if (disciplinasTurma.length === 0 && notas.length > 0) {
      const mapDiscNotas = new Map();
      for (const n of notas) {
        if (!mapDiscNotas.has(Number(n.disciplina_id))) {
          mapDiscNotas.set(Number(n.disciplina_id), {
            id: n.disciplina_id,
            nome: String(n.disciplina || "").toUpperCase(),
          });
        }
      }
      disciplinasTurma = [...mapDiscNotas.values()].sort((a, b) =>
        a.nome.localeCompare(b.nome, "pt-BR")
      );
    }

    const deveExibirRanking = String(boletimConfig["boletim.exibir_ranking"]) !== "0";

    // 5) Buscar ranking em LOTE (2 queries totais em vez de 5 × N queries sequenciais)
    let rankings = {};
    if (deveExibirRanking) {
      rankings = await calcularRankingsEmLote(pool, {
        escolaId: escolaIdTurma,
        turmaId: Number(turma_id),
        alunosDados,
        notasTurma: notas,
        anoRanking: anoLetivo,
      });
    }

    // Pré-indexa notas por aluno_id (O(N) em vez de O(N*M))
    const notasPorAluno = new Map();
    for (const n of notas) {
      const aid = Number(n.aluno_id);
      if (!notasPorAluno.has(aid)) notasPorAluno.set(aid, []);
      notasPorAluno.get(aid).push(n);
    }

    // 6) Montar estrutura final
    const boletins = alunosDados.map((aluno) => {
      const notasDoAluno = notasPorAluno.get(Number(aluno.id)) || [];
      return {
        id: aluno.id,
        escola_id: aluno.escola_id,
        etapa: aluno.etapa,
        codigo: aluno.codigo,
        nome: aluno.nome,
        turma: aluno.turma,
        turno: aluno.turno,
        turma_id: aluno.turma_id,
        regime: aluno.regime,
        situacao: aluno.status,
        boletim_config: boletimConfig,
        ranking: deveExibirRanking ? (rankings[aluno.codigo] || null) : null,
        disciplinas: disciplinasTurma,
        disciplinas_sem1: disciplinasSem1,
        disciplinas_sem2: disciplinasSem2,
        notas: notasDoAluno.map((n) => ({
          disciplina_id: n.disciplina_id,
          disciplina: n.disciplina,
          nota: n.nota,
          faltas: n.faltas,
          ano: n.ano,
          bimestre: n.bimestre,
          estudante: aluno.nome,
          turma: aluno.turma,
          turno: aluno.turno,
        })),
      };
    });

    res.json({
      turma_id,
      total: boletins.length,
      boletim_config: boletimConfig,
      alunos: boletins,
    });
  } catch (err) {
    console.error("Erro ao buscar boletins (GET):", err);
    res.status(500).json({ error: "Erro ao buscar boletins da turma.", message: err.message });
  }
});

export default router;

// ============================================================================
// Função auxiliar: monta boletins a partir de lista de códigos de alunos
// Agora também busca ranking de cada aluno a nível de escola e turma (2025)
// ============================================================================
async function montaBoletins(pool, { codigos }) {
  // Consulta principal para buscar dados dos alunos + turma
  const [alunosDados] = await pool.query(
    `
    SELECT 
      a.id,
      a.codigo,
      a.estudante AS nome,
      t.nome AS turma,
      t.turno,
      t.id AS turma_id,
      a.status,
      a.escola_id,
      t.etapa,
      t.regime
    FROM alunos a
    INNER JOIN turmas t ON a.turma_id = t.id
    WHERE a.codigo IN (?)
    `,
    [codigos]
  );

  // Consulta para buscar as notas de cada aluno filtrando por n.escola_id
  // (espelha exatamente o critério da Fiscalização de Notas)
  const alunoIds = alunosDados.map((a) => a.id);
  const escolaId = alunosDados[0]?.escola_id;
  if (escolaId && alunoIds.length > 0) {
    const turmaIdsUnicos = [...new Set(alunosDados.map((a) => a.turma_id).filter(Boolean))];
    for (const tId of turmaIdsUnicos) {
      await reconciliarNotasComModulacao(pool, escolaId, { turma_id: Number(tId) }).catch(() => {});
      await sincronizarDiarioParaBoletim(pool, escolaId, { turma_id: Number(tId) }).catch(() => {});
    }
  }
  const [notas] = await pool.query(
    `
    SELECT 
      n.aluno_id,
      a.codigo AS aluno_codigo,
      d.nome AS disciplina,
      n.nota,
      n.faltas,
      n.ano,
      n.bimestre,
      d.id AS disciplina_id
    FROM notas n
    INNER JOIN disciplinas d ON n.disciplina_id = d.id
    INNER JOIN alunos a ON n.aluno_id = a.id
    WHERE n.aluno_id IN (?)
      AND n.escola_id = ?
    ORDER BY n.ano, n.bimestre, d.nome
    `,
    [alunoIds, escolaId]
  );

  const boletimConfig = await obterBoletimConfigEscola(pool, escolaId);
  const deveExibirRanking = String(boletimConfig["boletim.exibir_ranking"]) !== "0";

  // Buscar rankings em lote por turma — somente se habilitado na Governança da escola
  const rankings = {};
  if (deveExibirRanking && alunosDados.length > 0) {
    const porTurma = new Map();
    for (const al of alunosDados) {
      const tid = Number(al.turma_id || 0);
      if (!porTurma.has(tid)) porTurma.set(tid, []);
      porTurma.get(tid).push(al);
    }
    for (const [tid, grupoAlunos] of porTurma.entries()) {
      const lote = await calcularRankingsEmLote(pool, {
        escolaId,
        turmaId: tid,
        alunosDados: grupoAlunos,
        notasTurma: notas,
        anoRanking: ANO_RANKING,
      });
      Object.assign(rankings, lote);
    }
  }

  // Montar estrutura final de resposta
  return alunosDados.map((aluno) => {
    return {
      id: aluno.id,
      codigo: aluno.codigo,
      escola_id: aluno.escola_id,
      etapa: aluno.etapa,
      regime: aluno.regime,
      turma_id: aluno.turma_id,
      nome: aluno.nome,
      turma: aluno.turma,
      turno: aluno.turno,
      situacao: aluno.status,
      boletim_config: boletimConfig,
      ranking: deveExibirRanking ? (rankings[aluno.codigo] || null) : null,
      notas: notas
        // Filtra por aluno_id (número) — garante match correto
        .filter((n) => Number(n.aluno_id) === Number(aluno.id))
        .map((n) => ({
          disciplina_id: n.disciplina_id,
          disciplina: n.disciplina,
          nota: n.nota,
          faltas: n.faltas,
          ano: n.ano,
          bimestre: n.bimestre,
          estudante: aluno.nome,
          turma: aluno.turma,
          turno: aluno.turno,
        })),
    };
  });
}

// ============================================================================
// Função auxiliar: calcula ranking ESCOLA e TURMA em LOTE (2 queries totais)
// ============================================================================
async function calcularRankingsEmLote(
  poolDb,
  { escolaId, turmaId, alunosDados = [], notasTurma = [], anoRanking = ANO_RANKING }
) {
  const resultado = {};
  if (!alunosDados || alunosDados.length === 0) return resultado;

  try {
    // Executa as 2 agregações (Escola e Turma) em paralelo usando índices compostos
    const [[rowsEscola], [rowsTurma]] = await Promise.all([
      poolDb.query(
        `SELECT n.aluno_id, SUM(n.nota) AS soma_notas
           FROM notas n
           INNER JOIN alunos a ON a.id = n.aluno_id
          WHERE n.escola_id = ?
            AND a.escola_id = ?
            AND n.ano = ?
          GROUP BY n.aluno_id
         HAVING soma_notas IS NOT NULL`,
        [escolaId || 0, escolaId || 0, anoRanking]
      ),
      poolDb.query(
        `SELECT n.aluno_id, SUM(n.nota) AS soma_notas
           FROM matriculas m
           INNER JOIN alunos a ON a.id = m.aluno_id
           INNER JOIN notas n ON n.aluno_id = a.id
          WHERE m.turma_id = ?
            AND m.ano_letivo = ?
            AND m.status = 'ativo'
            AND n.ano = ?
          GROUP BY n.aluno_id
         HAVING soma_notas IS NOT NULL`,
        [turmaId || 0, anoRanking, anoRanking]
      ),
    ]);

    const somasEscolaMap = new Map();
    const listaSomasEscola = [];
    for (const r of rowsEscola || []) {
      const val = Number(r.soma_notas);
      if (!Number.isNaN(val)) {
        somasEscolaMap.set(Number(r.aluno_id), val);
        listaSomasEscola.push(val);
      }
    }
    listaSomasEscola.sort((a, b) => b - a);

    const somasTurmaMap = new Map();
    const listaSomasTurma = [];
    for (const r of rowsTurma || []) {
      const val = Number(r.soma_notas);
      if (!Number.isNaN(val)) {
        somasTurmaMap.set(Number(r.aluno_id), val);
        listaSomasTurma.push(val);
      }
    }
    listaSomasTurma.sort((a, b) => b - a);

    // Soma própria do aluno no ano (cobre inclusive notas trazidas de transferência)
    const somaPropriaPorAluno = new Map();
    for (const n of notasTurma || []) {
      if (Number(n.ano) !== Number(anoRanking)) continue;
      if (n.nota === null || n.nota === undefined || n.nota === "") continue;
      const aid = Number(n.aluno_id);
      somaPropriaPorAluno.set(aid, (somaPropriaPorAluno.get(aid) || 0) + Number(n.nota));
    }

    const totalEscola = listaSomasEscola.length;
    const totalTurma = listaSomasTurma.length;

    const contarMaiores = (listaOrdenadaDesc, valorAlvo) => {
      // Busca linear rápida com early-break (lista já está ordenada DESC)
      let count = 0;
      for (let i = 0; i < listaOrdenadaDesc.length; i++) {
        if (listaOrdenadaDesc[i] > valorAlvo + 1e-6) {
          count++;
        } else {
          break;
        }
      }
      return count + 1;
    };

    for (const aluno of alunosDados) {
      const aid = Number(aluno.id);
      const somaAluno = somasEscolaMap.has(aid)
        ? somasEscolaMap.get(aid)
        : (somasTurmaMap.has(aid) ? somasTurmaMap.get(aid) : somaPropriaPorAluno.get(aid));

      if (!somaAluno) {
        resultado[aluno.codigo] = {
          escola: {
            ranking: totalEscola,
            total_alunos: totalEscola,
            semNotas: true,
          },
          turma: {
            ranking: totalTurma,
            total_alunos: totalTurma,
            semNotas: true,
          },
        };
      } else {
        resultado[aluno.codigo] = {
          escola: {
            ranking: contarMaiores(listaSomasEscola, somaAluno),
            total_alunos: totalEscola,
            semNotas: false,
          },
          turma: {
            ranking: contarMaiores(listaSomasTurma, somaAluno),
            total_alunos: totalTurma,
            semNotas: false,
          },
        };
      }
    }

    return resultado;
  } catch (err) {
    console.error("[calcularRankingsEmLote] Erro ao calcular ranking em lote:", err.message);
    for (const aluno of alunosDados) {
      resultado[aluno.codigo] = {
        escola: { ranking: 1, total_alunos: 0, semNotas: true },
        turma: { ranking: 1, total_alunos: 0, semNotas: true },
      };
    }
    return resultado;
  }
}
