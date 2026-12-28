// ============================================================================
// GABARITO — CRUD de Avaliações (Persistência no BD)
// ============================================================================
// Cada avaliação gerada na Etapa 1 é salva aqui. Na Etapa 2, o coordenador
// seleciona a avaliação para correção. Suporta mapeamento multidisciplinar.
//
// disciplinas_config: [
//   { disciplina_id: 21, nome: "Matemática", de: 1, ate: 15 },
//   { disciplina_id: 25, nome: "Ciências",   de: 16, ate: 25 }
// ]
// ============================================================================

import { Router } from "express";
import pool from "../db.js";
import { normalizarConfigFormato, calcularCorrecaoGabarito } from "../utils/gabaritoScoring.js";
import { saoDisciplinasEquivalentes, norm as normDisciplina } from "../utils/disciplinasHelper.js";
import {
  resolverIdentidadeCorretorLogado,
  loteVinculadoAoUsuario,
} from "../utils/gabaritoCorretorHelper.js";

const router = Router();

// ─── Helpers ─────────────────────────────────────────────────────────────────

function anoLetivoAtual() {
  const hoje = new Date();
  const mes = hoje.getMonth() + 1;
  return mes <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
}

function normalizarTurnoCanonico(str) {
  const s = String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .trim();
  if (!s) return "";
  if (s.includes("MATUTINO")) return "MATUTINO";
  if (s.includes("VESPERTINO")) return "VESPERTINO";
  if (s.includes("NOTURNO")) return "NOTURNO";
  if (s.includes("INTEGRAL")) return "INTEGRAL";
  return s;
}

function normalizarTokenTurmaPAP(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[º°ª]/g, "")
    .replace(/[^a-zA-Z0-9]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function chaveEquivalenciaSerieAnoTurma(normToken) {
  // Permite casar "1º ANO B" <-> "1ª SÉRIE B" no Ensino Médio sem colidir letras ou séries distintas
  return String(normToken || "").replace(/\b([1-3])\s+(?:ANO|SERIE)\b/g, "$1 EM_SERIE");
}

function turmasCoincidemNoPAP(paTurmasRaw, turmaAlvoNome) {
  const alvoNorm = normalizarTokenTurmaPAP(turmaAlvoNome);
  if (!alvoNorm) return false;
  const alvoEq = chaveEquivalenciaSerieAnoTurma(alvoNorm);

  const tokens = String(paTurmasRaw || "")
    .split(/[,;/|]+/)
    .map((t) => normalizarTokenTurmaPAP(t))
    .filter(Boolean);

  for (const tok of tokens) {
    if (tok === alvoNorm) return true;
    if (chaveEquivalenciaSerieAnoTurma(tok) === alvoEq) return true;
  }
  return false;
}

/**
 * Cria um resolvedor determinístico e livre de colisões por substring para localizar
 * o PAP (`planos_avaliacao` + item `fixo_direcao = 1`) exato de `(disciplina, turma, turno, bimestre, ano)`:
 *  - Usa `saoDisciplinasEquivalentes` (NUNCA `LIKE '%FÍSICA%'`, evitando colisão Física x Educação Física e PD I x II x III);
 *  - Exige correspondência exata do token da turma em `pa.turmas`;
 *  - Exige compatibilidade estrita com o `turno` real da turma (`Matutino` x `Vespertino` x `Noturno` x `Integral`);
 *  - Desempata priorizando o professor modulado na turma/disciplina, status `APROVADO` e plano mais recente.
 */
async function criarResolvedorPAPCanonico(conn, { escola_id, bimestreNum, turnoFallback = null, anoFallback = null }) {
  const anoPadrao = Number(anoFallback) || anoLetivoAtual();
  const turnoFbNorm = normalizarTurnoCanonico(turnoFallback);

  const [rawRows] = await conn.query(
    `SELECT pa.id AS plano_id, pa.disciplina, pa.turmas, pa.turno, pa.ano, pa.status, pa.usuario_id,
            ia.id AS item_id, ia.nota_total AS item_nota_total
       FROM planos_avaliacao pa
       JOIN itens_avaliacao ia ON ia.plano_id = pa.id AND ia.fixo_direcao = 1
      WHERE pa.escola_id = ?
        AND pa.bimestre LIKE ?
        AND pa.status IN ('APROVADO', 'ENVIADO')
      ORDER BY pa.id DESC, ia.id ASC`,
    [escola_id, `${bimestreNum}%`]
  );

  // Deduplicar mantendo o 1º item fixo_direcao=1 (menor ia.id) de cada plano_id
  const planosUnicos = [];
  const planosVistos = new Set();
  for (const r of rawRows) {
    const pid = Number(r.plano_id);
    if (planosVistos.has(pid)) continue;
    planosVistos.add(pid);
    planosUnicos.push(r);
  }

  // Mapa opcional de professor(es) modulados por (turma_id, disciplina_id) -> Set<usuario_id>
  const moduladosPorTurmaDisc = new Map();
  try {
    const [modRows] = await conn.query(
      `SELECT m.turma_id, m.disciplina_id, u.id AS usuario_id
         FROM modulacao m
         JOIN professores p ON p.id = m.professor_id AND p.escola_id = m.escola_id
         JOIN usuarios u
           ON u.escola_id = m.escola_id
          AND REPLACE(REPLACE(REPLACE(REPLACE(u.cpf, '.', ''), '-', ''), ' ', ''), '/', '') =
              REPLACE(REPLACE(REPLACE(REPLACE(p.cpf, '.', ''), '-', ''), ' ', ''), '/', '')
        WHERE m.escola_id = ? AND u.ativo = 1`,
      [escola_id]
    );
    for (const mr of modRows) {
      const k = `${Number(mr.turma_id)}::${Number(mr.disciplina_id)}`;
      if (!moduladosPorTurmaDisc.has(k)) moduladosPorTurmaDisc.set(k, new Set());
      moduladosPorTurmaDisc.get(k).add(Number(mr.usuario_id));
    }
  } catch {
    // fallback seguro caso modulacao não esteja populada
  }

  const cache = new Map();

  return function resolverPAP({ discObj, turmaId = null, turmaNome, turmaTurno = null, turmaAno = null }) {
    const discIdKey = Number(discObj?.id ?? discObj?.disciplinaId ?? 0);
    const discNome = String(discObj?.nome || "").trim();
    const turnoAlvoNorm = normalizarTurnoCanonico(turmaTurno) || turnoFbNorm;
    const anoAlvo = Number(turmaAno) || anoPadrao;
    const cacheKey = `${discIdKey || discNome}::${Number(turmaId) || 0}::${turmaNome}::${turnoAlvoNorm}::${anoAlvo}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);

    const discTarget = {
      id: discIdKey || undefined,
      nome: discNome,
      nome_oficial: discObj?.nome_oficial || null,
      abreviatura: discObj?.abreviatura || null,
      mesclada_em: discObj?.mesclada_em || null,
      escola_id: Number(escola_id),
    };
    const discNomeNorm = normDisciplina(discNome);
    const usersModulados =
      turmaId && discIdKey
        ? moduladosPorTurmaDisc.get(`${Number(turmaId)}::${discIdKey}`) || null
        : null;

    const candidatos = [];
    for (const pa of planosUnicos) {
      // 1) Filtro estrito de Ano Letivo (quando preenchido no plano)
      const paAno = Number(pa.ano) || 0;
      if (paAno > 0 && anoAlvo > 0 && paAno !== anoAlvo) continue;

      // 2) Filtro estrito de Turno (impede colisão Matutino/Vespertino x Noturno)
      const paTurnoNorm = normalizarTurnoCanonico(pa.turno);
      if (turnoAlvoNorm && paTurnoNorm && paTurnoNorm !== turnoAlvoNorm) continue;

      // 3) Filtro estrito de Turma (token exato em pa.turmas)
      if (!turmasCoincidemNoPAP(pa.turmas, turmaNome)) continue;

      // 4) Filtro estrito de Disciplina (equivalência canônica — NUNCA substring LIKE)
      const paDiscNorm = normDisciplina(pa.disciplina);
      const nomeExato = Boolean(discNomeNorm && paDiscNorm === discNomeNorm);
      const equivalente =
        nomeExato ||
        saoDisciplinasEquivalentes({ nome: pa.disciplina, escola_id: Number(escola_id) }, discTarget);
      if (!equivalente) continue;

      let score = 0;
      if (paAno === anoAlvo) score += 100;
      if (usersModulados && pa.usuario_id && usersModulados.has(Number(pa.usuario_id))) score += 60;
      if (nomeExato) score += 40;
      if (turnoAlvoNorm && paTurnoNorm === turnoAlvoNorm) score += 20;
      if (pa.status === "APROVADO") score += 10;

      candidatos.push({ pa, score });
    }

    candidatos.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return Number(b.pa.plano_id) - Number(a.pa.plano_id);
    });

    const winner = candidatos.length > 0
      ? { plano_id: candidatos[0].pa.plano_id, item_nota_total: candidatos[0].pa.item_nota_total }
      : null;

    cache.set(cacheKey, winner);
    return winner;
  };
}

// ─── GET /api/gabarito-avaliacoes ────────────────────────────────────────────
// Lista todas as avaliações da escola (opcionalmente filtradas por status)
// Inclui contadores agregados de lotes e vínculo server-side com o corretor logado
router.get("/", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { status, bimestre, limit } = req.query;
    const ident = await resolverIdentidadeCorretorLogado(pool, req);

    let sql = `
      SELECT ga.*,
        COALESCE(arq_agg.total_arquivos_lotes, 0) AS total_arquivos_lotes,
        COALESCE(arq_agg.total_corrigidos_lotes, 0) AS total_corrigidos_lotes,
        COALESCE(resp_agg.total_respostas, 0) AS total_respostas
      FROM gabarito_avaliacoes ga
      LEFT JOIN (
        SELECT gl.avaliacao_id,
               COUNT(garq.id) AS total_arquivos_lotes,
               SUM(CASE WHEN garq.status IN ('corrigido', 'anulado', 'ausente') THEN 1 ELSE 0 END) AS total_corrigidos_lotes
        FROM gabarito_lotes gl
        JOIN gabarito_arquivos garq ON garq.lote_id = gl.id
        WHERE gl.escola_id = ?
        GROUP BY gl.avaliacao_id
      ) arq_agg ON arq_agg.avaliacao_id = ga.id
      LEFT JOIN (
        SELECT gr.avaliacao_id, COUNT(*) AS total_respostas
        FROM gabarito_respostas gr
        WHERE gr.escola_id = ?
        GROUP BY gr.avaliacao_id
      ) resp_agg ON resp_agg.avaliacao_id = ga.id
      WHERE ga.escola_id = ?
    `;
    const params = [escola_id, escola_id, escola_id];

    if (status) {
      sql += " AND ga.status = ?";
      params.push(status);
    }
    if (bimestre) {
      sql += " AND ga.bimestre = ?";
      params.push(bimestre);
    }

    sql += " ORDER BY ga.created_at DESC, ga.id DESC";

    const limitNum = Number(limit);
    if (Number.isFinite(limitNum) && limitNum > 0) {
      sql += " LIMIT ?";
      params.push(Math.floor(limitNum));
    }

    const [rows] = await pool.query(sql, params);

    // Agregar metadados de lotes em 1 única query para eliminar N+1 chamadas na tela Corrigir
    const avIds = rows.map((r) => Number(r.id)).filter(Boolean);
    const lotesStatsByAv = new Map();
    if (avIds.length > 0) {
      const ph = avIds.map(() => "?").join(",");
      const [lotesRows] = await pool.query(
        `SELECT l.id, l.avaliacao_id, l.turma_nome, l.status, l.professor_id, l.corretor_usuario_id,
                l.liberado_correcao,
                p.id AS prof_table_id, p.cpf AS prof_cpf,
                COUNT(ga.id) AS arqs_total,
                SUM(CASE WHEN ga.status IN ('corrigido', 'anulado', 'ausente') THEN 1 ELSE 0 END) AS arqs_resolvidos,
                SUM(CASE WHEN ga.status = 'corrigido' THEN 1 ELSE 0 END) AS arqs_corrigidos
           FROM gabarito_lotes l
           LEFT JOIN professores p ON p.id = l.professor_id AND p.escola_id = l.escola_id
           LEFT JOIN gabarito_arquivos ga ON ga.lote_id = l.id
          WHERE l.escola_id = ? AND l.avaliacao_id IN (${ph})
          GROUP BY l.id`,
        [escola_id, ...avIds]
      );

      for (const lr of lotesRows) {
        const avId = Number(lr.avaliacao_id);
        if (!lotesStatsByAv.has(avId)) {
          lotesStatsByAv.set(avId, {
            total_lotes: 0,
            lotes_sem_professor: 0,
            lotes_em_aberto: 0,
            meus_lotes_count: 0,
            meus_lotes_pendentes_count: 0,
            meus_arquivos_total: 0,
            meus_arquivos_corrigidos: 0,
            tem_lote_liberado_meu: false,
            tem_lote_liberado_qualquer: false,
            turma_liberada_nome: null,
          });
        }
        const st = lotesStatsByAv.get(avId);
        const totalArqs = Number(lr.arqs_total) || 0;
        const resolvidos = Number(lr.arqs_resolvidos) || 0;
        const corrigidos = Number(lr.arqs_corrigidos) || 0;
        const emAberto = totalArqs > 0 && resolvidos < totalArqs;
        const ehMeu = loteVinculadoAoUsuario(lr, ident);

        st.total_lotes += 1;
        if (!lr.professor_id && !lr.corretor_usuario_id) st.lotes_sem_professor += 1;
        if (emAberto) st.lotes_em_aberto += 1;
        if (lr.liberado_correcao) {
          st.tem_lote_liberado_qualquer = true;
          if (!st.turma_liberada_nome) st.turma_liberada_nome = lr.turma_nome;
        }
        if (ehMeu) {
          st.meus_lotes_count += 1;
          if (emAberto) st.meus_lotes_pendentes_count += 1;
          st.meus_arquivos_total += totalArqs;
          st.meus_arquivos_corrigidos += corrigidos;
          if (lr.liberado_correcao) {
            st.tem_lote_liberado_meu = true;
            st.turma_liberada_nome = lr.turma_nome;
          }
        }
      }
    }

    // Parse JSON fields
    const parsed = rows.map((r) => {
      const st = lotesStatsByAv.get(Number(r.id)) || {
        total_lotes: 0,
        lotes_sem_professor: 0,
        lotes_em_aberto: 0,
        meus_lotes_count: 0,
        meus_lotes_pendentes_count: 0,
        meus_arquivos_total: 0,
        meus_arquivos_corrigidos: 0,
        tem_lote_liberado_meu: false,
        tem_lote_liberado_qualquer: false,
        turma_liberada_nome: null,
      };
      return {
        ...r,
        total_arquivos_lotes: Number(r.total_arquivos_lotes) || 0,
        total_corrigidos_lotes: Number(r.total_corrigidos_lotes) || 0,
        total_respostas: Number(r.total_respostas) || 0,
        total_lotes: st.total_lotes,
        lotes_sem_professor: st.lotes_sem_professor,
        lotes_em_aberto: st.lotes_em_aberto,
        meus_lotes_count: st.meus_lotes_count,
        meus_lotes_pendentes_count: st.meus_lotes_pendentes_count,
        meus_arquivos_total: st.meus_arquivos_total,
        meus_arquivos_corrigidos: st.meus_arquivos_corrigidos,
        liberado_correcao_usuario: ident.isGestao
          ? st.tem_lote_liberado_qualquer
          : st.tem_lote_liberado_meu,
        turma_liberada_nome: st.turma_liberada_nome,
        usuario_is_gestao: ident.isGestao,
        formato_questoes: r.formato_questoes || "multipla_escolha",
        questoes_ce: safeJson(r.questoes_ce),
        penalidade_ce: Number(r.penalidade_ce) ? 1 : 0,
        gabarito_oficial: safeJson(r.gabarito_oficial),
        disciplinas_config: safeJson(r.disciplinas_config),
        turmas_ids: safeJson(r.turmas_ids),
      };
    });

    res.json(parsed);
  } catch (err) {
    console.error("Erro ao listar avaliações:", err);
    res.status(500).json({ error: "Erro ao carregar avaliações." });
  }
});

// ─── GET /api/gabarito-avaliacoes/:id ────────────────────────────────────────
// Retorna uma avaliação específica
router.get("/:id", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { id } = req.params;

    const [rows] = await pool.query(
      `SELECT ga.*,
         (SELECT COUNT(*) FROM gabarito_lotes gl JOIN gabarito_arquivos garq ON garq.lote_id = gl.id WHERE gl.avaliacao_id = ga.id AND gl.escola_id = ga.escola_id) AS total_arquivos_lotes,
         (SELECT COUNT(*) FROM gabarito_respostas gr WHERE gr.avaliacao_id = ga.id AND gr.escola_id = ga.escola_id) AS total_respostas
       FROM gabarito_avaliacoes ga WHERE ga.id = ? AND ga.escola_id = ?`,
      [id, escola_id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }

    const r = rows[0];
    res.json({
      ...r,
      total_arquivos_lotes: Number(r.total_arquivos_lotes) || 0,
      total_respostas: Number(r.total_respostas) || 0,
      formato_questoes: r.formato_questoes || "multipla_escolha",
      questoes_ce: safeJson(r.questoes_ce),
      penalidade_ce: Number(r.penalidade_ce) ? 1 : 0,
      gabarito_oficial: safeJson(r.gabarito_oficial),
      disciplinas_config: safeJson(r.disciplinas_config),
      turmas_ids: safeJson(r.turmas_ids),
    });
  } catch (err) {
    console.error("Erro ao buscar avaliação:", err);
    res.status(500).json({ error: "Erro ao buscar avaliação." });
  }
});

// ─── GET /api/gabarito-avaliacoes/:id/turmas-vinculadas ─────────────────────
// Retorna os nomes das turmas vinculadas a esta avaliação
router.get("/:id/turmas-vinculadas", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { id } = req.params;

    const [rows] = await pool.query(
      `SELECT turmas_ids FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
      [id, escola_id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }

    const turmasIds = safeJson(rows[0].turmas_ids) || [];
    if (turmasIds.length === 0) {
      return res.json([]);
    }

    // Busca o nome dessas turmas
    const [turmasRows] = await pool.query(
      `SELECT id, nome FROM turmas WHERE id IN (?) AND escola_id = ? ORDER BY nome ASC`,
      [turmasIds, escola_id]
    );

    res.json(turmasRows);
  } catch (err) {
    console.error("Erro ao buscar turmas vinculadas:", err);
    res.status(500).json({ error: "Erro interno ao buscar turmas." });
  }
});

// ─── GET /api/gabarito-avaliacoes/verificar-duplicidade ──────────────────────
// Verifica se já existe avaliação similar (mesmo tipo+titulo+bimestre)
router.get("/verificar-duplicidade", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { tipo, titulo, bimestre } = req.query;

    if (!titulo) return res.json({ existe: false });

    let sql = `
      SELECT id, titulo, tipo, bimestre, status, created_at
      FROM gabarito_avaliacoes
      WHERE escola_id = ? AND LOWER(TRIM(titulo)) = LOWER(TRIM(?))
    `;
    const params = [escola_id, titulo];

    if (tipo) {
      sql += " AND tipo = ?";
      params.push(tipo);
    }
    if (bimestre) {
      sql += " AND bimestre = ?";
      params.push(bimestre);
    }

    sql += " ORDER BY created_at DESC LIMIT 1";
    const [rows] = await pool.query(sql, params);

    if (rows.length > 0) {
      return res.json({ existe: true, avaliacao: rows[0] });
    }
    res.json({ existe: false });
  } catch (err) {
    console.error("Erro ao verificar duplicidade:", err);
    res.status(500).json({ error: "Erro ao verificar duplicidade." });
  }
});

// ─── POST /api/gabarito-avaliacoes ───────────────────────────────────────────
// Cria uma nova avaliação (Etapa 1)
router.post("/", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const userId = req.user.id || req.user.userId;

    const {
      titulo,
      tipo,
      bimestre,
      num_questoes,
      num_alternativas,
      nota_total,
      modelo,
      gabarito_oficial,
      disciplinas_config,
      turmas_ids,
      turno,
      data_aplicacao,  // ← DATA DA PROVA BIMESTRAL (definida pela direção)
      formato_questoes,
      questoes_ce,
      penalidade_ce,
    } = req.body;

    // Validações
    if (!titulo || !titulo.trim()) {
      return res.status(400).json({ error: "Título é obrigatório." });
    }
    if (!bimestre || !parseBimestre(bimestre)) {
      return res.status(400).json({ error: "O campo Bimestre é obrigatório (1º ao 4º Bimestre)." });
    }
    if (!data_aplicacao) {
      return res.status(400).json({ error: "A data de aplicação da prova é obrigatória." });
    }
    const nQ = Number(num_questoes);
    if (!nQ || nQ < 1 || nQ > 100) {
      return res.status(400).json({ error: "Número de questões inválido (1-100)." });
    }

    const fmtNorm = normalizarConfigFormato({
      formato_questoes,
      questoes_ce,
      penalidade_ce,
      num_questoes: nQ,
    });

    if (fmtNorm.formato === "mista") {
      if (fmtNorm.questoesCe.length === 0) {
        return res.status(400).json({ error: "Na Prova Mista, selecione ao menos 1 questão do tipo Certo/Errado." });
      }
      if (fmtNorm.questoesCe.length >= nQ) {
        return res.status(400).json({ error: "Todas as questões foram marcadas como C/E. Use o formato 'Certo / Errado' ou mantenha ao menos 1 questão de Múltipla Escolha." });
      }
    }

    const nA = fmtNorm.formato === "certo_errado" ? 2 : Number(num_alternativas);
    if (!nA || nA < 2 || nA > 6) {
      return res.status(400).json({ error: "Alternativas inválidas (2-6)." });
    }

    // Validar disciplinas_config (se fornecido)
    if (disciplinas_config && Array.isArray(disciplinas_config)) {
      for (const dc of disciplinas_config) {
        if (!dc.disciplina_id || !dc.de || !dc.ate) {
          return res.status(400).json({ error: "Configuração de disciplinas inválida." });
        }
        if (dc.de > dc.ate || dc.de < 1 || dc.ate > nQ) {
          return res.status(400).json({
            error: `Faixa de questões inválida para ${dc.nome || "disciplina"}: ${dc.de}–${dc.ate}.`,
          });
        }
      }
    }

    // Determinar status inicial
    const status = gabarito_oficial && Array.isArray(gabarito_oficial) && gabarito_oficial.length === nQ
      ? "publicada"
      : "rascunho";

    const questoesCeJson = fmtNorm.formato === "mista"
      ? JSON.stringify(fmtNorm.questoesCe)
      : null;

    let result;
    try {
      [result] = await pool.query(
        `INSERT INTO gabarito_avaliacoes 
         (escola_id, titulo, tipo, bimestre, num_questoes, num_alternativas, nota_total, 
          modelo, formato_questoes, questoes_ce, penalidade_ce,
          gabarito_oficial, disciplinas_config, turmas_ids, turno, status, criado_por, data_aplicacao)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          escola_id,
          titulo.trim(),
          tipo || null,
          bimestre || null,
          nQ,
          nA,
          Number(nota_total) || 10,
          modelo || "padrao",
          fmtNorm.formato,
          questoesCeJson,
          fmtNorm.penalidadeAtiva ? 1 : 0,
          gabarito_oficial ? JSON.stringify(gabarito_oficial) : null,
          disciplinas_config ? JSON.stringify(disciplinas_config) : null,
          turmas_ids ? JSON.stringify(turmas_ids) : null,
          turno || null,
          status,
          userId,
          data_aplicacao || null,
        ]
      );
    } catch (insErr) {
      if (insErr.code === "ER_BAD_FIELD_ERROR") {
        [result] = await pool.query(
          `INSERT INTO gabarito_avaliacoes 
           (escola_id, titulo, tipo, bimestre, num_questoes, num_alternativas, nota_total, 
            modelo, gabarito_oficial, disciplinas_config, turmas_ids, turno, status, criado_por, data_aplicacao)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            escola_id,
            titulo.trim(),
            tipo || null,
            bimestre || null,
            nQ,
            nA,
            Number(nota_total) || 10,
            modelo || "padrao",
            gabarito_oficial ? JSON.stringify(gabarito_oficial) : null,
            disciplinas_config ? JSON.stringify(disciplinas_config) : null,
            turmas_ids ? JSON.stringify(turmas_ids) : null,
            turno || null,
            status,
            userId,
            data_aplicacao || null,
          ]
        );
      } else {
        throw insErr;
      }
    }

    // Retornar o registro criado
    const [created] = await pool.query(
      "SELECT * FROM gabarito_avaliacoes WHERE id = ?",
      [result.insertId]
    );
    const r = created[0];

    // ── PROPAGA data_aplicacao para os itens fixo_direcao do PAP ──────────────
    // Quando a direção cria um gabarito com data, essa data é automaticamente
    // preenchida no campo data_inicio do item Prova Bimestral de cada PAP
    // aprovado/enviado do mesmo bimestre na escola, MAS apenas para as disciplinas aplicáveis.
    if (data_aplicacao && bimestre) {
      try {
        let disciplinasIn = [];
        if (disciplinas_config && Array.isArray(disciplinas_config)) {
          const ids = disciplinas_config.map(d => d.disciplina_id).filter(Boolean);
          if (ids.length > 0) {
            const [rows] = await pool.query('SELECT nome FROM disciplinas WHERE id IN (?)', [ids]);
            disciplinasIn = rows.map(r => r.nome);
          }
        }

        if (disciplinasIn.length > 0) {
          const [propagado] = await pool.query(
            `UPDATE itens_avaliacao ia
             JOIN planos_avaliacao pa ON pa.id = ia.plano_id
             SET ia.data_inicio = ?, ia.data_final = ?
             WHERE pa.escola_id = ?
               AND pa.bimestre LIKE ?
               AND ia.fixo_direcao = 1
               AND pa.disciplina IN (?)`,
            [data_aplicacao, data_aplicacao, escola_id, `%${bimestre.replace(/[^\d]/g, '')}%`, disciplinasIn]
          );
          console.log(`[gabarito] Propagou data_aplicacao ${data_aplicacao} para ${propagado.affectedRows} item(ns) fixo_direcao`);
        }
      } catch (propErr) {
        console.warn('[gabarito] Propagação de data_aplicacao falhou (não crítico):', propErr.message);
      }
    }

    res.status(201).json({
      ...r,
      formato_questoes: r.formato_questoes || "multipla_escolha",
      questoes_ce: safeJson(r.questoes_ce),
      penalidade_ce: Number(r.penalidade_ce) ? 1 : 0,
      gabarito_oficial: safeJson(r.gabarito_oficial),
      disciplinas_config: safeJson(r.disciplinas_config),
      turmas_ids: safeJson(r.turmas_ids),
    });
  } catch (err) {
    console.error("Erro ao criar avaliação:", err);
    res.status(500).json({ error: "Erro ao criar avaliação." });
  }
});

// ─── PUT /api/gabarito-avaliacoes/:id ────────────────────────────────────────
// Atualiza avaliação (ex: marcar gabarito oficial, alterar status)
router.put("/:id", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { id } = req.params;

    // Verificar se existe
    const [existing] = await pool.query(
      "SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );
    if (existing.length === 0) {
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }
    const atual = existing[0];

    // Verificar se já existem arquivos em lotes ou respostas corrigidas
    const [[contagem]] = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM gabarito_lotes gl JOIN gabarito_arquivos garq ON garq.lote_id = gl.id WHERE gl.avaliacao_id = ? AND gl.escola_id = ?) AS total_arquivos,
         (SELECT COUNT(*) FROM gabarito_respostas gr WHERE gr.avaliacao_id = ? AND gr.escola_id = ?) AS total_respostas,
         (SELECT COUNT(*) FROM gabarito_lotes gl2 WHERE gl2.avaliacao_id = ? AND gl2.escola_id = ? AND gl2.liberado_correcao = 1) AS lotes_liberados`,
      [id, escola_id, id, escola_id, id, escola_id]
    );
    const totalArquivosExistentes = Number(contagem?.total_arquivos) || 0;
    const totalRespostasExistentes = Number(contagem?.total_respostas) || 0;
    const possuiVinculosOMR = totalArquivosExistentes > 0 || totalRespostasExistentes > 0;
    const temLoteLiberado = (Number(contagem?.lotes_liberados) || 0) > 0;

    const confirmarReabertura = Boolean(req.body?.confirmar_reabertura);
    const exigirNovaCorrecao = req.body?.exigir_nova_correcao !== false;
    const estornarDiario = req.body?.estornar_diario !== false;

    // Bloquear edição após exportação das notas, EXCETO quando o gestor confirmar explicitamente a reabertura governada
    // (ou quando uma turma específica foi liberada para re-correção)
    if (atual.status === "notas_importadas" && !temLoteLiberado && !confirmarReabertura) {
      return res.status(409).json({
        error: "As notas desta avaliação já foram exportadas para o Diário dos Professores.",
        codigo: "NOTAS_JA_EXPORTADAS",
        detalhe: "Para alterar disciplinas, nota total ou gabarito oficial de uma avaliação já exportada, confirme a reabertura da avaliação (com estorno automático no Diário e novo ciclo de correção/exportação).",
        total_arquivos: totalArquivosExistentes,
        total_respostas: totalRespostasExistentes,
        disciplinas_atuais: safeJson(atual.disciplinas_config) || [],
      });
    }

    const {
      titulo,
      bimestre,
      num_questoes,
      num_alternativas,
      nota_total,
      modelo,
      formato_questoes,
      questoes_ce,
      penalidade_ce,
      gabarito_oficial,
      disciplinas_config,
      turmas_ids,
      turno,
      status,
    } = req.body;

    if (titulo !== undefined && !String(titulo).trim()) {
      return res.status(400).json({ error: "O título da avaliação não pode ficar vazio." });
    }
    if (bimestre !== undefined && (!bimestre || !parseBimestre(bimestre))) {
      return res.status(400).json({ error: "Selecione um Bimestre válido (1º ao 4º Bimestre)." });
    }

    // Proteger geometria física da folha OMR caso já existam arquivos escaneados ou respostas
    const mudouNumQ = num_questoes !== undefined && Number(num_questoes) !== Number(atual.num_questoes);
    const nAEfetivoNovo = (formato_questoes || atual.formato_questoes) === "certo_errado" ? 2 : Number(num_alternativas ?? atual.num_alternativas);
    const mudouNumA = num_alternativas !== undefined && nAEfetivoNovo !== Number(atual.num_alternativas);
    const mudouFormato = formato_questoes !== undefined && (formato_questoes || "multipla_escolha") !== (atual.formato_questoes || "multipla_escolha");
    const questoesCeAtuais = safeJson(atual.questoes_ce) || [];
    const questoesCeNovas = Array.isArray(questoes_ce) ? questoes_ce.map(Number).sort((a, b) => a - b) : [];
    const mudouMapaCe = questoes_ce !== undefined && JSON.stringify(questoesCeNovas) !== JSON.stringify([...questoesCeAtuais].map(Number).sort((a, b) => a - b));

    if (possuiVinculosOMR && (mudouNumQ || mudouNumA || mudouFormato || mudouMapaCe)) {
      return res.status(409).json({
        error: "Não é possível alterar Nº de Questões, Alternativas ou Formato porque esta avaliação já possui gabaritos escaneados/corrigidos. Campos como Bimestre, Título, Tipo, Data, Nota Total e Disciplinas podem ser editados normalmente.",
      });
    }

    const nQFinal = Number(num_questoes || atual.num_questoes || 10);
    if (disciplinas_config && Array.isArray(disciplinas_config)) {
      for (const dc of disciplinas_config) {
        if (!dc.disciplina_id || !dc.de || !dc.ate) {
          return res.status(400).json({ error: "Configuração de disciplinas inválida." });
        }
        if (dc.de > dc.ate || dc.de < 1 || dc.ate > nQFinal) {
          return res.status(400).json({
            error: `Faixa de questões inválida para ${dc.nome || "disciplina"}: ${dc.de}–${dc.ate}.`,
          });
        }
      }
    }

    // Build dynamic SET clause
    const sets = [];
    const params = [];

    if (titulo !== undefined) { sets.push("titulo = ?"); params.push(titulo.trim()); }
    if (req.body.tipo !== undefined) { sets.push("tipo = ?"); params.push(req.body.tipo); }
    if (bimestre !== undefined) { sets.push("bimestre = ?"); params.push(bimestre); }
    if (num_questoes !== undefined) { sets.push("num_questoes = ?"); params.push(nQFinal); }
    if (num_alternativas !== undefined || formato_questoes === "certo_errado") {
      sets.push("num_alternativas = ?");
      params.push(nAEfetivoNovo);
    }
    if (nota_total !== undefined) { sets.push("nota_total = ?"); params.push(Number(nota_total)); }
    if (modelo !== undefined) { sets.push("modelo = ?"); params.push(modelo); }
    if (formato_questoes !== undefined || questoes_ce !== undefined || penalidade_ce !== undefined) {
      const fmtNorm = normalizarConfigFormato({
        formato_questoes: formato_questoes !== undefined ? formato_questoes : atual.formato_questoes,
        questoes_ce: questoes_ce !== undefined ? questoes_ce : safeJson(atual.questoes_ce),
        penalidade_ce: penalidade_ce !== undefined ? penalidade_ce : atual.penalidade_ce,
        num_questoes: nQFinal,
      });
      if (fmtNorm.formato === "mista") {
        if (fmtNorm.questoesCe.length === 0 || fmtNorm.questoesCe.length >= nQFinal) {
          return res.status(400).json({
            error: "Na Prova Mista, defina ao menos 1 questão Certo/Errado e mantenha ao menos 1 de Múltipla Escolha.",
          });
        }
      }
      sets.push("formato_questoes = ?");
      params.push(fmtNorm.formato);
      sets.push("questoes_ce = ?");
      params.push(fmtNorm.formato === "mista" ? JSON.stringify(fmtNorm.questoesCe) : null);
      sets.push("penalidade_ce = ?");
      params.push(fmtNorm.penalidadeAtiva ? 1 : 0);
    }

    // Se mudou geometria (antes de haver respostas) e já tinha gabarito_oficial incompatível, reseta p/ rascunho
    if (!possuiVinculosOMR && (mudouNumQ || mudouNumA || mudouFormato || mudouMapaCe) && gabarito_oficial === undefined && atual.gabarito_oficial) {
      sets.push("gabarito_oficial = NULL");
      if (!status) {
        sets.push("status = ?");
        params.push("rascunho");
      }
    }

    if (gabarito_oficial !== undefined) {
      sets.push("gabarito_oficial = ?");
      params.push(gabarito_oficial ? JSON.stringify(gabarito_oficial) : null);
    }
    if (disciplinas_config !== undefined) {
      sets.push("disciplinas_config = ?");
      params.push(disciplinas_config ? JSON.stringify(disciplinas_config) : null);
    }
    if (turmas_ids !== undefined) {
      sets.push("turmas_ids = ?");
      params.push(turmas_ids ? JSON.stringify(turmas_ids) : null);
    }
    if (turno !== undefined) { sets.push("turno = ?"); params.push(turno); }
    if (req.body.data_aplicacao !== undefined) {
      sets.push("data_aplicacao = ?");
      params.push(req.body.data_aplicacao || null);
    }

    // Determinar se haverá gabarito oficial preenchido após esta edição
    const gabFinalCheck = gabarito_oficial !== undefined ? gabarito_oficial : safeJson(atual.gabarito_oficial);
    const temGabOficialFinal = Array.isArray(gabFinalCheck) && gabFinalCheck.length > 0;

    if (confirmarReabertura && atual.status === "notas_importadas") {
      // Ao reabrir uma avaliação exportada, retorna o status para 'publicada' (visível p/ correção e nova exportação)
      sets.push("status = ?");
      params.push(temGabOficialFinal ? "publicada" : "rascunho");
    } else if (status !== undefined) {
      sets.push("status = ?");
      params.push(status);
    } else if (gabarito_oficial && atual.status === "rascunho" && temGabOficialFinal) {
      // Auto-update status when gabarito_oficial is set
      sets.push("status = ?");
      params.push("publicada");
    }

    if (sets.length === 0) {
      return res.status(400).json({ error: "Nenhum campo para atualizar." });
    }

    const precisaRecalcularNotas = totalRespostasExistentes > 0 && (
      nota_total !== undefined ||
      disciplinas_config !== undefined ||
      penalidade_ce !== undefined ||
      gabarito_oficial !== undefined
    );

    let resumoEstorno = null;
    let totalArquivosReabertos = 0;

    const conn = await pool.getConnection();
    let inTransaction = false;
    try {
      await conn.beginTransaction();
      inTransaction = true;

      // 1) Se estava com notas exportadas e o gestor confirmou reabertura, estornar/restaurar notas antigas no Diário ANTES de gravar a nova disciplina
      if (atual.status === "notas_importadas" && confirmarReabertura && estornarDiario) {
        resumoEstorno = await estornarNotasDiarioDaAvaliacao(conn, atual, escola_id);
        console.log(
          `[gabarito] PUT #${id} (reabertura): estorno no Diário concluído -> ` +
          `${resumoEstorno.removidas} nota(s) removida(s), ${resumoEstorno.restauradas} restaurada(s) de outra avaliação.`
        );
      }

      // 2) Atualizar dados da avaliação
      params.push(id, escola_id);
      await conn.query(
        `UPDATE gabarito_avaliacoes SET ${sets.join(", ")} WHERE id = ? AND escola_id = ?`,
        params
      );

      // 3) Se o gestor optou por exigir nova correção (padrão na reabertura pós-erro), preserva 100% das folhas escaneadas
      //    e alunos identificados, voltando folhas 'corrigido' -> 'identificado' e limpando gabarito_respostas p/ novo ciclo limpo
      if (confirmarReabertura && exigirNovaCorrecao && possuiVinculosOMR) {
        const [updArqs] = await conn.query(
          `UPDATE gabarito_arquivos ga
           JOIN gabarito_lotes gl ON gl.id = ga.lote_id
           SET ga.status = 'identificado',
               ga.acertos = NULL,
               ga.nota = NULL,
               ga.corrigido_em = NULL,
               ga.corrigido_por = NULL
           WHERE gl.avaliacao_id = ? AND gl.escola_id = ? AND ga.status = 'corrigido'`,
          [id, escola_id]
        );
        totalArquivosReabertos = updArqs.affectedRows || 0;

        // Remover respostas regulares antigas (mantendo apenas eventuais registros 'anulado' por cola com nota 0)
        try {
          await conn.query(
            `DELETE FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ? AND (status IS NULL OR status != 'anulado')`,
            [id, escola_id]
          );
        } catch {
          await conn.query(
            `DELETE FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ?`,
            [id, escola_id]
          );
        }

        // Sincronizar lotes para 'em_correcao' (ou 'finalizado' apenas se 100% anulados/ausentes) e limpar trava liberado_correcao
        await conn.query(
          `UPDATE gabarito_lotes gl
           SET gl.total_corrigidos = 0,
               gl.liberado_correcao = 0,
               gl.status = CASE
                 WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id) = 0 THEN 'pendente'
                 WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id AND ga.status NOT IN ('corrigido', 'anulado', 'ausente')) = 0 THEN 'finalizado'
                 ELSE 'em_correcao'
               END,
               gl.updated_at = CURRENT_TIMESTAMP
           WHERE gl.avaliacao_id = ? AND gl.escola_id = ?`,
          [id, escola_id]
        );
        console.log(`[gabarito] PUT #${id}: ${totalArquivosReabertos} gabarito(s) reaberto(s) para nova correção e nova exportação.`);
      } else if (precisaRecalcularNotas || (confirmarReabertura && !exigirNovaCorrecao && totalRespostasExistentes > 0)) {
        const rec = await recalcularRespostasEmLote(conn, id, escola_id);
        if (confirmarReabertura) {
          await conn.query(
            `UPDATE gabarito_lotes SET liberado_correcao = 0 WHERE avaliacao_id = ? AND escola_id = ?`,
            [id, escola_id]
          );
        }
        console.log(`[gabarito] PUT #${id}: recalculou ${rec.totalAtualizados} resposta(s) após edição.`);
      }

      await conn.commit();
      inTransaction = false;
    } catch (txErr) {
      if (inTransaction) {
        try { await conn.rollback(); } catch (_) {}
      }
      throw txErr;
    } finally {
      conn.release();
    }

    // Return updated record
    const [updated] = await pool.query(
      `SELECT ga.*,
         (SELECT COUNT(*) FROM gabarito_lotes gl JOIN gabarito_arquivos garq ON garq.lote_id = gl.id WHERE gl.avaliacao_id = ga.id AND gl.escola_id = ga.escola_id) AS total_arquivos_lotes,
         (SELECT COUNT(*) FROM gabarito_respostas gr WHERE gr.avaliacao_id = ga.id AND gr.escola_id = ga.escola_id) AS total_respostas
       FROM gabarito_avaliacoes ga WHERE ga.id = ?`,
      [id]
    );
    const r = updated[0];

    // ── PROPAGA data_aplicacao na EDIÇÃO (se data, bimestre ou disciplinas mudaram) ──
    if (req.body.data_aplicacao !== undefined || bimestre !== undefined || disciplinas_config !== undefined) {
       if (r.data_aplicacao && r.bimestre) {
         try {
           let disciplinasIn = [];
           const dConfig = typeof r.disciplinas_config === 'string' ? JSON.parse(r.disciplinas_config) : r.disciplinas_config;
           if (dConfig && Array.isArray(dConfig)) {
             const ids = dConfig.map(d => d.disciplina_id).filter(Boolean);
             if (ids.length > 0) {
               const [rows] = await pool.query('SELECT nome FROM disciplinas WHERE id IN (?)', [ids]);
               disciplinasIn = rows.map(row => row.nome);
             }
           }
           if (disciplinasIn.length > 0) {
             const [propagado] = await pool.query(
               `UPDATE itens_avaliacao ia
                JOIN planos_avaliacao pa ON pa.id = ia.plano_id
                SET ia.data_inicio = ?, ia.data_final = ?
                WHERE pa.escola_id = ?
                  AND pa.bimestre LIKE ?
                  AND ia.fixo_direcao = 1
                  AND pa.disciplina IN (?)`,
               [r.data_aplicacao, r.data_aplicacao, escola_id, `%${r.bimestre.replace(/[^\d]/g, '')}%`, disciplinasIn]
             );
             console.log(`[gabarito] EDIÇÃO: Propagou data_aplicacao ${r.data_aplicacao} para ${propagado.affectedRows} item(ns) fixo_direcao`);
           }
         } catch (propErr) {
           console.warn('[gabarito] Propagação de data_aplicacao (edição) falhou:', propErr.message);
         }
       }
    }
    res.json({
      ...r,
      total_arquivos_lotes: Number(r.total_arquivos_lotes) || 0,
      total_respostas: Number(r.total_respostas) || 0,
      formato_questoes: r.formato_questoes || "multipla_escolha",
      questoes_ce: safeJson(r.questoes_ce),
      penalidade_ce: Number(r.penalidade_ce) ? 1 : 0,
      gabarito_oficial: safeJson(r.gabarito_oficial),
      disciplinas_config: safeJson(r.disciplinas_config),
      turmas_ids: safeJson(r.turmas_ids),
      resumo_reabertura: confirmarReabertura
        ? {
            reaberta: true,
            exigiu_nova_correcao: exigirNovaCorrecao,
            arquivos_reabertos: totalArquivosReabertos,
            estorno_diario: resumoEstorno,
          }
        : undefined,
    });
  } catch (err) {
    console.error("Erro ao atualizar avaliação:", err);
    res.status(500).json({ error: "Erro ao atualizar avaliação." });
  }
});

// ─── DELETE /api/gabarito-avaliacoes/:id ──────────────────────────────────────
router.delete("/:id", async (req, res) => {
  const conn = await pool.getConnection();
  let inTransaction = false;
  try {
    await conn.beginTransaction();
    inTransaction = true;
    const { escola_id } = req.user;
    const { id } = req.params;
    const confirmarEstorno =
      req.query?.confirmar_estorno === "1" ||
      req.query?.confirmar_estorno === "true" ||
      Boolean(req.body?.confirmar_estorno);

    // Verificar se a avaliação existe + obter status e disciplinas p/ governança
    const [existing] = await conn.query(
      "SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );
    if (existing.length === 0) {
      await conn.rollback();
      inTransaction = false;
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }
    const av = existing[0];

    // 1. Buscar lotes vinculados e contadores
    const [lotes] = await conn.query(
      "SELECT id FROM gabarito_lotes WHERE avaliacao_id = ? AND escola_id = ?",
      [id, escola_id]
    );
    const loteIds = lotes.map((l) => l.id);

    let arquivosDoLote = [];
    if (loteIds.length > 0) {
      const [arqs] = await conn.query(
        `SELECT id, arquivo_path FROM gabarito_arquivos WHERE lote_id IN (${loteIds.map(() => "?").join(",")})`,
        loteIds
      );
      arquivosDoLote = arqs;
    }

    const [[{ total_respostas: totalRespostas }]] = await conn.query(
      "SELECT COUNT(*) AS total_respostas FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ?",
      [id, escola_id]
    );

    // Governança: se as notas já foram exportadas ao Diário, bloquear exclusão direta sem confirmação explícita de estorno
    if (av.status === "notas_importadas" && !confirmarEstorno) {
      await conn.rollback();
      inTransaction = false;
      return res.status(409).json({
        error: "Exclusão bloqueada: as notas desta avaliação já foram exportadas para o Diário dos Professores.",
        codigo: "EXCLUSAO_BLOQUEADA_NOTAS_EXPORTADAS",
        detalhe:
          "Recomendado: clique em 'Carregar / Editar' para corrigir a disciplina ou configuração e reprocessar sem perder os gabaritos escaneados. Caso deseje realmente excluir tudo, confirme o estorno automático das notas no Diário.",
        total_arquivos: arquivosDoLote.length,
        total_respostas: Number(totalRespostas) || 0,
        disciplinas_atuais: safeJson(av.disciplinas_config) || [],
      });
    }

    // Se estava exportada e o gestor confirmou o estorno + exclusão, limpar/restaurar notas_diario antes de apagar
    let resumoEstorno = null;
    if (av.status === "notas_importadas" && confirmarEstorno) {
      resumoEstorno = await estornarNotasDiarioDaAvaliacao(conn, av, escola_id);
      console.log(
        `[gabarito] DELETE #${id}: estorno pré-exclusão no Diário -> ` +
        `${resumoEstorno.removidas} nota(s) removida(s), ${resumoEstorno.restauradas} restaurada(s).`
      );
    }

    // 2. Excluir ajustes manuais e arquivos dos lotes (tabela real: gabarito_arquivos)
    if (arquivosDoLote.length > 0) {
      const arqIds = arquivosDoLote.map((a) => a.id);
      await conn.query(
        `DELETE FROM gabarito_ajustes_manuais WHERE arquivo_id IN (${arqIds.map(() => "?").join(",")})`,
        arqIds
      );
    }
    if (loteIds.length > 0) {
      await conn.query(
        `DELETE FROM gabarito_arquivos WHERE lote_id IN (${loteIds.map(() => "?").join(",")})`,
        loteIds
      );
    }

    // 3. Excluir lotes
    await conn.query(
      "DELETE FROM gabarito_lotes WHERE avaliacao_id = ? AND escola_id = ?",
      [id, escola_id]
    );

    // 4. Excluir respostas (gabarito_respostas)
    await conn.query(
      "DELETE FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ?",
      [id, escola_id]
    );

    // 5. Excluir a avaliação
    await conn.query(
      "DELETE FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );

    await conn.commit();
    inTransaction = false;

    // 6. Limpeza assíncrona não-bloqueante dos objetos no DigitalOcean Spaces
    if (arquivosDoLote.length > 0) {
      (async () => {
        try {
          const { deleteObjectFromSpaces } = await import("../storage/spacesUpload.js");
          for (const arq of arquivosDoLote) {
            if (arq.arquivo_path && (arq.arquivo_path.startsWith("uploads/") || arq.arquivo_path.includes("/gabaritos/"))) {
              await deleteObjectFromSpaces(arq.arquivo_path).catch(() => {});
            }
          }
        } catch { /* limpeza best-effort */ }
      })();
    }

    res.json({
      ok: true,
      message: resumoEstorno
        ? `Avaliação excluída e ${resumoEstorno.removidas + resumoEstorno.restauradas} lançamento(s) estornado(s) do Diário.`
        : "Avaliação excluída com sucesso.",
      estorno_diario: resumoEstorno,
    });
  } catch (err) {
    if (inTransaction) {
      try { await conn.rollback(); } catch (_) {}
    }
    console.error("Erro ao excluir avaliação:", err);
    res.status(500).json({ error: `Erro ao excluir avaliação: ${err?.message || "falha interna"}` });
  } finally {
    conn.release();
  }
});

// ─── GET /api/gabarito-avaliacoes/:id/status-importacao ──────────────────────
// Verifica se todos os lotes estão finalizados e se já houve importação
router.get("/:id/status-importacao", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { id } = req.params;

    // Buscar avaliação
    const [avRows] = await pool.query(
      "SELECT id, tipo, bimestre, status, disciplinas_config, nota_total FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );
    if (avRows.length === 0) {
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }
    const av = avRows[0];
    const discConfig = safeJson(av.disciplinas_config);

    // Verificar se é prova padronizada
    const isPadronizada = av.tipo === "prova_padronizada";

    // Auto-sincronizar status de lotes da avaliação (garante que lotes com alunos 'anulado'/'ausente' fechem como 'finalizado')
    await pool.query(
      `UPDATE gabarito_lotes gl
       SET gl.status = CASE
         WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id) = 0 THEN 'pendente'
         WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id AND ga.status NOT IN ('corrigido', 'anulado', 'ausente')) = 0 THEN 'finalizado'
         ELSE 'em_correcao'
       END
       WHERE gl.avaliacao_id = ? AND gl.escola_id = ?`,
      [id, escola_id]
    );

    // Buscar lotes vinculados a esta avaliação
    const [lotes] = await pool.query(
      "SELECT id, turma_nome, status, total_arquivos, total_corrigidos FROM gabarito_lotes WHERE avaliacao_id = ? AND escola_id = ?",
      [id, escola_id]
    );

    const totalLotes = lotes.length;
    const lotesFinalizados = lotes.filter(l => l.status === "finalizado").length;
    const todosFinalizados = totalLotes > 0 && lotesFinalizados === totalLotes;

    // Contar respostas disponíveis
    const [[{ total_respostas }]] = await pool.query(
      "SELECT COUNT(*) AS total_respostas FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ?",
      [id, escola_id]
    );

    // Verificar se já importou (status da avaliação)
    const jaImportou = av.status === "notas_importadas";

    res.json({
      pronta: isPadronizada && todosFinalizados && !jaImportou && totalLotes > 0,
      isPadronizada,
      totalLotes,
      lotesFinalizados,
      todosFinalizados,
      totalRespostas: total_respostas,
      jaImportou,
      temDisciplinas: Array.isArray(discConfig) && discConfig.length > 0,
      disciplinas: discConfig || [],
      bimestre: av.bimestre,
      notaTotal: av.nota_total,
    });
  } catch (err) {
    console.error("Erro ao verificar status de importação:", err);
    res.status(500).json({ error: "Erro ao verificar status de importação." });
  }
});

// ─── POST /api/gabarito-avaliacoes/:id/importar-notas ────────────────────────
// Importa notas do Provão Bimestral para a tabela `notas_diario` (diário do professor)
// - Nome da disciplina SEMPRE vem da tabela `disciplinas` (padrão do secretário)
// - Escreve na coluna Provão Bimestral (fixo_direcao=1, item_idx=0) do PAP de cada professor
// - NÃO escreve em `notas` — boletim será alimentado quando o professor fechar o diário
// - Nota é escalada: (nota_gabarito / nota_max_gabarito) × nota_total_item_PAP
router.post("/:id/importar-notas", async (req, res) => {
  const conn = await pool.getConnection();
  let inTransaction = false;
  try {
    await conn.beginTransaction();
    inTransaction = true;

    const { escola_id } = req.user;
    const { id } = req.params;

    // ── 1. Buscar avaliação ────────────────────────────────────────────────
    const [avRows] = await conn.query(
      "SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );
    if (avRows.length === 0) {
      await conn.rollback();
      inTransaction = false;
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }
    const av = avRows[0];
    const notaMaxGabarito = Number(av.nota_total) || 10;

    // ── 2. Validar tipo ────────────────────────────────────────────────────
    if (av.tipo !== "prova_padronizada") {
      await conn.rollback();
      inTransaction = false;
      return res.status(400).json({ error: "Apenas avaliações do tipo 'Prova Padronizada' podem ter notas importadas para o diário." });
    }

    // ── 3. Enriquecer disciplinas_config — nome SEMPRE da tabela disciplinas ─
    const discConfigRaw = safeJson(av.disciplinas_config);
    if (!Array.isArray(discConfigRaw) || discConfigRaw.length === 0) {
      await conn.rollback();
      inTransaction = false;
      return res.status(400).json({ error: "Esta avaliação não possui disciplinas configuradas." });
    }

    const discConfig = [];
    for (const dc of discConfigRaw) {
      if (!dc.disciplina_id) continue;
      let discRow = null;
      try {
        const [[dFull]] = await conn.query(
          "SELECT id, nome, nome_oficial, abreviatura, mesclada_em FROM disciplinas WHERE id = ? AND escola_id = ?",
          [dc.disciplina_id, escola_id]
        );
        discRow = dFull || null;
      } catch {
        const [[dBasic]] = await conn.query(
          "SELECT id, nome FROM disciplinas WHERE id = ? AND escola_id = ?",
          [dc.disciplina_id, escola_id]
        );
        discRow = dBasic || null;
      }
      if (!discRow) {
        await conn.rollback();
        inTransaction = false;
        return res.status(400).json({ error: `Disciplina ID ${dc.disciplina_id} não encontrada na tabela de disciplinas. Verifique o cadastro com o secretário.` });
      }
      discConfig.push({
        ...dc,
        id: Number(discRow.id),
        disciplinaId: Number(discRow.id),
        nome: discRow.nome,
        nome_oficial: discRow.nome_oficial || null,
        abreviatura: discRow.abreviatura || null,
        mesclada_em: discRow.mesclada_em || null,
      });
    }

    // ── 4. Converter bimestre ──────────────────────────────────────────────
    const bimestreNum = parseBimestre(av.bimestre);
    if (!bimestreNum) {
      await conn.rollback();
      inTransaction = false;
      return res.status(400).json({ error: `Bimestre inválido: "${av.bimestre}".` });
    }

    // ── 5. Auto-sincronizar e verificar lotes finalizados ──────────────────
    await conn.query(
      `UPDATE gabarito_lotes gl
       SET gl.status = CASE
         WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id) = 0 THEN 'pendente'
         WHEN (SELECT COUNT(*) FROM gabarito_arquivos ga WHERE ga.lote_id = gl.id AND ga.status NOT IN ('corrigido', 'anulado', 'ausente')) = 0 THEN 'finalizado'
         ELSE 'em_correcao'
       END
       WHERE gl.avaliacao_id = ? AND gl.escola_id = ?`,
      [id, escola_id]
    );

    const [lotes] = await conn.query(
      "SELECT id, status, turma_nome FROM gabarito_lotes WHERE avaliacao_id = ? AND escola_id = ?",
      [id, escola_id]
    );
    if (lotes.length === 0) {
      await conn.rollback();
      inTransaction = false;
      return res.status(400).json({ error: "Nenhum lote encontrado para esta avaliação." });
    }
    const lotesNaoFinalizados = lotes.filter(l => l.status !== "finalizado");
    if (lotesNaoFinalizados.length > 0) {
      const turmasNomes = lotesNaoFinalizados.map(l => l.turma_nome).join(", ");
      await conn.rollback();
      inTransaction = false;
      return res.status(400).json({ error: `Os seguintes lotes ainda não foram finalizados: ${turmasNomes}. Finalize a correção antes de importar.` });
    }

    // ── 6. Buscar respostas corrigidas ─────────────────────────────────────
    const [respostas] = await conn.query(
      "SELECT codigo_aluno, nome_aluno, nota, turma_id, turma_nome FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ?",
      [id, escola_id]
    );
    if (respostas.length === 0) {
      await conn.rollback();
      inTransaction = false;
      return res.status(400).json({ error: "Nenhuma resposta de aluno encontrada para esta avaliação." });
    }

    // ── 7. Cache: turma_id numérico + nome/turno canônicos da turma ──
    const [todasTurmasEscola] = await conn.query(
      "SELECT id, nome, turno, ano FROM turmas WHERE escola_id = ? ORDER BY ano DESC, id DESC",
      [escola_id]
    );
    const turmaPorIdMap = new Map(todasTurmasEscola.map((t) => [Number(t.id), t]));
    const turmasVinculadasSet = new Set((safeJson(av.turmas_ids) || []).map(Number).filter(Boolean));
    const tituloAvUpper = String(av.titulo || "").toUpperCase();
    const turnoDetectadoTitulo =
      tituloAvUpper.includes("MATUTINO") ? "Matutino" :
      tituloAvUpper.includes("VESPERTINO") ? "Vespertino" :
      tituloAvUpper.includes("NOTURNO") ? "Noturno" :
      tituloAvUpper.includes("INTEGRAL") ? "Integral" : null;
    const turnoPreferencial = turnoDetectadoTitulo || av.turno || null;
    const anoCorrente = anoLetivoAtual();

    // ── 8. Resolvedor Canônico de PAP (zero colisão por substring e com trava estrita de turno) ──
    const resolverPAP = await criarResolvedorPAPCanonico(conn, {
      escola_id,
      bimestreNum,
      turnoFallback: turnoPreferencial,
      anoFallback: anoCorrente,
    });

    function normalizarChaveTurmaImport(str) {
      return String(str || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[º°ª]/g, "")
        .replace(/[^a-zA-Z0-9]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .toUpperCase();
    }

    const turmaIdCache = new Map();
    async function resolverTurmaId(resp) {
      const numId = Number(resp.turma_id);
      if (numId && numId > 0 && turmaPorIdMap.has(numId)) return numId; // valid FK of this school

      const chaveNome = normalizarChaveTurmaImport(resp.turma_nome);
      if (!chaveNome) return null;
      if (turmaIdCache.has(chaveNome)) return turmaIdCache.get(chaveNome);

      const candidatas = todasTurmasEscola.filter(
        (t) => normalizarChaveTurmaImport(t.nome) === chaveNome
      );
      candidatas.sort((a, b) => {
        const vincA = turmasVinculadasSet.has(Number(a.id)) ? 100 : 0;
        const vincB = turmasVinculadasSet.has(Number(b.id)) ? 100 : 0;
        const anoA = Number(a.ano) === Number(anoCorrente) ? 20 : 0;
        const anoB = Number(b.ano) === Number(anoCorrente) ? 20 : 0;
        const turnoA = turnoPreferencial && String(a.turno || "").toLowerCase() === String(turnoPreferencial).toLowerCase() ? 10 : 0;
        const turnoB = turnoPreferencial && String(b.turno || "").toLowerCase() === String(turnoPreferencial).toLowerCase() ? 10 : 0;
        return (vincB + anoB + turnoB) - (vincA + anoA + turnoA);
      });

      const resolved = candidatas[0]?.id || null;
      turmaIdCache.set(chaveNome, resolved);
      return resolved;
    }

    // ── 9. Processar cada aluno ────────────────────────────────────────────
    let totalInseridos = 0;
    let totalAtualizados = 0;
    const erros = [];
    const avisos = [];
    const alunosProcessados = [];

    for (const resp of respostas) {
      if (!resp.codigo_aluno || resp.codigo_aluno.startsWith("ARQ_")) {
        erros.push({ codigo: resp.codigo_aluno, motivo: "Aluno não identificado (sem QR Code)" });
        continue;
      }

      const [[alunoRow]] = await conn.query(
        "SELECT id, estudante FROM alunos WHERE codigo = ? AND escola_id = ?",
        [resp.codigo_aluno, escola_id]
      );
      if (!alunoRow) {
        erros.push({ codigo: resp.codigo_aluno, nome: resp.nome_aluno, motivo: "Aluno não encontrado na base de dados" });
        continue;
      }

      const alunoId = alunoRow.id;
      const notaGabarito = Number(resp.nota) || 0;

      const turmaNumericalId = await resolverTurmaId(resp);
      if (!turmaNumericalId) {
        erros.push({ codigo: resp.codigo_aluno, nome: resp.nome_aluno, motivo: `Turma "${resp.turma_nome}" não encontrada` });
        continue;
      }

      const turmaMeta = turmaPorIdMap.get(Number(turmaNumericalId)) || null;
      const nomeTurmaCanonicaPAP = turmaMeta?.nome || resp.turma_nome;
      const turnoTurmaPAP = turmaMeta?.turno || turnoPreferencial;
      const anoTurmaPAP = turmaMeta?.ano || anoCorrente;
      let alunoImportou = false;

      for (const dc of discConfig) {
        const pap = resolverPAP({
          discObj: dc,
          turmaId: turmaNumericalId,
          turmaNome: nomeTurmaCanonicaPAP,
          turmaTurno: turnoTurmaPAP,
          turmaAno: anoTurmaPAP,
        });

        if (!pap) {
          const avisoKey = `${dc.nome}::${nomeTurmaCanonicaPAP}::${turnoTurmaPAP || ""}`;
          if (!avisos.find(a => a.chave === avisoKey)) {
            avisos.push({
              chave: avisoKey,
              disciplina: dc.nome,
              turma: nomeTurmaCanonicaPAP,
              turno: turnoTurmaPAP || null,
              motivo: `PAP não encontrado para ${dc.nome} / ${nomeTurmaCanonicaPAP}${turnoTurmaPAP ? ` (${turnoTurmaPAP})` : ""} / ${av.bimestre} (status APROVADO ou ENVIADO)`,
            });
          }
          continue;
        }

        // Escalar nota: aluno tirou X/nota_max_gabarito → converte para escala do PAP
        // Ex: 7/10 no gabarito, PAP Provão vale 5.0 → nota_diario = (7/10) × 5 = 3.50
        const notaItemPAP = Number(pap.item_nota_total) || 5;
        const notaEscalada = parseFloat(((notaGabarito / notaMaxGabarito) * notaItemPAP).toFixed(2));

        // item_idx=0 (Provão Bimestral é sempre o 1º item do PAP — confirmado via BD)
        // oportunidade_idx=0 (única oportunidade do Provão)
        const [result] = await conn.query(
          `INSERT INTO notas_diario
             (escola_id, plano_id, turma_id, aluno_id, item_idx, oportunidade_idx, nota, cor, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, ?, NULL, NOW())
           ON DUPLICATE KEY UPDATE nota = VALUES(nota), cor = NULL, updated_at = NOW()`,
          [escola_id, pap.plano_id, turmaNumericalId, alunoId, notaEscalada]
        );

        if (result.affectedRows === 1) totalInseridos++;
        else if (result.affectedRows === 2) totalAtualizados++;
        alunoImportou = true;
      }

      if (alunoImportou) {
        alunosProcessados.push({
          codigo: resp.codigo_aluno,
          nome: resp.nome_aluno || alunoRow.estudante,
          nota: notaGabarito,
          turma: resp.turma_nome,
        });
      }
    }

    // ── 10. Atualizar status da avaliação + bloquear todos os lotes ───────────
    await conn.query(
      "UPDATE gabarito_avaliacoes SET status = 'notas_importadas' WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );
    // Garante que todas as turmas voltam ao bloqueio (inclusive as liberadas para re-correção)
    await conn.query(
      "UPDATE gabarito_lotes SET liberado_correcao = 0 WHERE avaliacao_id = ? AND escola_id = ?",
      [id, escola_id]
    );

    await conn.commit();
    inTransaction = false;

    console.log(`[importar-notas] Avaliação #${id}: ${alunosProcessados.length} alunos, ${totalInseridos} inseridas, ${totalAtualizados} atualizadas, ${avisos.length} avisos, ${erros.length} erros`);

    const discNomes = discConfig.map(dc => dc.nome).join(", ");
    const temErros  = erros.length > 0;
    const temAvisos = avisos.length > 0;

    // Mensagem reflete o estado real: sucesso total, parcial ou com avisos
    let message;
    if (!temErros && !temAvisos) {
      message = `✅ Importação concluída! ${alunosProcessados.length} aluno(s) importado(s) para ${discConfig.length} disciplina(s) no diário.`;
    } else if (temErros && alunosProcessados.length === 0) {
      message = `⚠️ Nenhum aluno foi importado. Verifique os erros abaixo.`;
    } else {
      const partes = [];
      if (alunosProcessados.length > 0) partes.push(`${alunosProcessados.length} aluno(s) importado(s)`);
      if (temErros)  partes.push(`${erros.length} não importado(s) — sem identificação QR`);
      if (temAvisos) partes.push(`${avisos.length} combinação(ões) disciplina/turma sem PAP`);
      message = `⚠️ Importação parcial: ${partes.join(" · ")}.`;
    }

    res.json({
      success: true,
      parcial: temErros || temAvisos,   // flag explícita para o frontend exibir alerta
      message,
      resumo: {
        totalAlunos: respostas.length,
        alunosImportados: alunosProcessados.length,
        totalNotas: totalInseridos + totalAtualizados,
        notasInseridas: totalInseridos,
        notasAtualizadas: totalAtualizados,
        disciplinas: discNomes,
        bimestre: av.bimestre,
        erros: erros.length,
        avisos: avisos.length,
        detalheErros: erros,
        detalheAvisos: avisos,
      },
    });
  } catch (err) {
    if (inTransaction) {
      try { await conn.rollback(); } catch (_) {}
    }
    console.error("Erro ao importar notas para o diário:", err);
    res.status(500).json({ error: "Erro ao importar notas para o diário. A operação foi revertida." });
  } finally {
    conn.release();
  }
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Converte texto de bimestre para número
 * "1º Bimestre" → 1, "2º Bimestre" → 2, etc.
 */
function parseBimestre(bimestreStr) {
  if (!bimestreStr) return null;
  const match = bimestreStr.match(/(\d)/);
  if (match) {
    const num = parseInt(match[1], 10);
    if (num >= 1 && num <= 4) return num;
  }
  return null;
}

function safeJson(val) {
  if (!val) return null;
  if (typeof val === "object") return val;
  try {
    return JSON.parse(val);
  } catch {
    return null;
  }
}

/**
 * Estorna (ou restaura de outra avaliação ativa do mesmo bimestre, ex: 1º Dia do Provão)
 * os lançamentos feitos em `notas_diario` (item_idx = 0, oportunidade_idx = 0) por uma avaliação
 * que está sendo reaberta para edição de disciplinas/gabarito ou excluída.
 */
async function estornarNotasDiarioDaAvaliacao(conn, av, escola_id) {
  const resumo = { removidas: 0, restauradas: 0, disciplinasAfetadas: [] };
  if (!av || av.tipo !== "prova_padronizada") return resumo;

  const bimestreNum = parseBimestre(av.bimestre);
  if (!bimestreNum) return resumo;

  const discConfigRaw = safeJson(av.disciplinas_config);
  if (!Array.isArray(discConfigRaw) || discConfigRaw.length === 0) return resumo;

  const discConfig = [];
  for (const dc of discConfigRaw) {
    if (!dc?.disciplina_id) continue;
    let discRow = null;
    try {
      const [[dFull]] = await conn.query(
        "SELECT id, nome, nome_oficial, abreviatura, mesclada_em FROM disciplinas WHERE id = ? AND escola_id = ?",
        [dc.disciplina_id, escola_id]
      );
      discRow = dFull || null;
    } catch {
      const [[dBasic]] = await conn.query(
        "SELECT id, nome FROM disciplinas WHERE id = ? AND escola_id = ?",
        [dc.disciplina_id, escola_id]
      );
      discRow = dBasic || null;
    }
    if (discRow) {
      discConfig.push({
        id: Number(discRow.id),
        disciplinaId: Number(discRow.id),
        nome: discRow.nome,
        nome_oficial: discRow.nome_oficial || null,
        abreviatura: discRow.abreviatura || null,
        mesclada_em: discRow.mesclada_em || null,
      });
    }
  }
  if (discConfig.length === 0) return resumo;

  const [respostas] = await conn.query(
    "SELECT codigo_aluno, nota, turma_id, turma_nome FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ?",
    [av.id, escola_id]
  );
  if (respostas.length === 0) return resumo;

  // Verificar se existem OUTRAS avaliações já exportadas do mesmo bimestre (ex: outro dia do Provão que realmente continha Geografia)
  const [outrasAvs] = await conn.query(
    `SELECT id, nota_total, disciplinas_config
     FROM gabarito_avaliacoes
     WHERE escola_id = ? AND id != ? AND status = 'notas_importadas' AND tipo = 'prova_padronizada' AND bimestre = ?
     ORDER BY id DESC`,
    [escola_id, av.id, av.bimestre]
  );
  const outrasPorDiscId = new Map();
  for (const oAv of outrasAvs) {
    const oDiscs = safeJson(oAv.disciplinas_config) || [];
    for (const odc of oDiscs) {
      const did = Number(odc?.disciplina_id);
      if (!did) continue;
      if (!outrasPorDiscId.has(did)) outrasPorDiscId.set(did, []);
      outrasPorDiscId.get(did).push(oAv);
    }
  }

  const [todasTurmasEscola] = await conn.query(
    "SELECT id, nome, turno, ano FROM turmas WHERE escola_id = ? ORDER BY ano DESC, id DESC",
    [escola_id]
  );
  const turmaPorIdMap = new Map(todasTurmasEscola.map((t) => [Number(t.id), t]));
  const turmasVinculadasSet = new Set((safeJson(av.turmas_ids) || []).map(Number).filter(Boolean));
  const tituloAvUpper = String(av.titulo || "").toUpperCase();
  const turnoDetectadoTitulo =
    tituloAvUpper.includes("MATUTINO") ? "Matutino" :
    tituloAvUpper.includes("VESPERTINO") ? "Vespertino" :
    tituloAvUpper.includes("NOTURNO") ? "Noturno" :
    tituloAvUpper.includes("INTEGRAL") ? "Integral" : null;
  const turnoPreferencial = turnoDetectadoTitulo || av.turno || null;
  const anoCorrente = anoLetivoAtual();

  const normTurma = (str) =>
    String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[º°ª]/g, "")
      .replace(/[^a-zA-Z0-9]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toUpperCase();

  const turmaIdCache = new Map();
  function resolverTurmaIdLocal(resp) {
    const numId = Number(resp.turma_id);
    if (numId && numId > 0 && turmaPorIdMap.has(numId)) return numId;
    const chaveNome = normTurma(resp.turma_nome);
    if (!chaveNome) return null;
    if (turmaIdCache.has(chaveNome)) return turmaIdCache.get(chaveNome);
    const candidatas = todasTurmasEscola.filter((t) => normTurma(t.nome) === chaveNome);
    candidatas.sort((a, b) => {
      const vincA = turmasVinculadasSet.has(Number(a.id)) ? 100 : 0;
      const vincB = turmasVinculadasSet.has(Number(b.id)) ? 100 : 0;
      const anoA = Number(a.ano) === Number(anoCorrente) ? 20 : 0;
      const anoB = Number(b.ano) === Number(anoCorrente) ? 20 : 0;
      const turnoA = turnoPreferencial && String(a.turno || "").toLowerCase() === String(turnoPreferencial).toLowerCase() ? 10 : 0;
      const turnoB = turnoPreferencial && String(b.turno || "").toLowerCase() === String(turnoPreferencial).toLowerCase() ? 10 : 0;
      return (vincB + anoB + turnoB) - (vincA + anoA + turnoA);
    });
    const resolved = candidatas[0]?.id || null;
    turmaIdCache.set(chaveNome, resolved);
    return resolved;
  }

  const resolverPAPLocal = await criarResolvedorPAPCanonico(conn, {
    escola_id,
    bimestreNum,
    turnoFallback: turnoPreferencial,
    anoFallback: anoCorrente,
  });

  const discAfetadasSet = new Set();

  for (const resp of respostas) {
    if (!resp.codigo_aluno || String(resp.codigo_aluno).startsWith("ARQ_")) continue;
    const [[alunoRow]] = await conn.query(
      "SELECT id FROM alunos WHERE codigo = ? AND escola_id = ? LIMIT 1",
      [resp.codigo_aluno, escola_id]
    );
    if (!alunoRow) continue;

    const turmaNumericalId = resolverTurmaIdLocal(resp);
    if (!turmaNumericalId) continue;
    const turmaMeta = turmaPorIdMap.get(Number(turmaNumericalId)) || null;
    const nomeTurmaCanonicaPAP = turmaMeta?.nome || resp.turma_nome;
    const turnoTurmaPAP = turmaMeta?.turno || turnoPreferencial;
    const anoTurmaPAP = turmaMeta?.ano || anoCorrente;

    for (const dc of discConfig) {
      const pap = resolverPAPLocal({
        discObj: dc,
        turmaId: turmaNumericalId,
        turmaNome: nomeTurmaCanonicaPAP,
        turmaTurno: turnoTurmaPAP,
        turmaAno: anoTurmaPAP,
      });
      if (!pap) continue;

      // Checar se outra avaliação legítima do mesmo bimestre tem nota deste aluno para esta disciplina
      let notaLegitimaOutra = null;
      const candidatasOutras = outrasPorDiscId.get(dc.disciplinaId) || [];
      for (const oAv of candidatasOutras) {
        const [[oResp]] = await conn.query(
          "SELECT nota FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ? AND codigo_aluno = ? LIMIT 1",
          [oAv.id, escola_id, resp.codigo_aluno]
        );
        if (oResp && oResp.nota != null) {
          const notaItemPAP = Number(pap.item_nota_total) || 5;
          const notaMaxOutra = Number(oAv.nota_total) || 10;
          notaLegitimaOutra = parseFloat(((Number(oResp.nota) / notaMaxOutra) * notaItemPAP).toFixed(2));
          break;
        }
      }

      if (notaLegitimaOutra !== null) {
        const [upd] = await conn.query(
          `UPDATE notas_diario
           SET nota = ?, cor = NULL, updated_at = NOW()
           WHERE escola_id = ? AND plano_id = ? AND turma_id = ? AND aluno_id = ? AND item_idx = 0 AND oportunidade_idx = 0`,
          [notaLegitimaOutra, escola_id, pap.plano_id, turmaNumericalId, alunoRow.id]
        );
        if (upd.affectedRows > 0) {
          resumo.restauradas++;
          discAfetadasSet.add(dc.nome);
        }
      } else {
        const [del] = await conn.query(
          `DELETE FROM notas_diario
           WHERE escola_id = ? AND plano_id = ? AND turma_id = ? AND aluno_id = ? AND item_idx = 0 AND oportunidade_idx = 0`,
          [escola_id, pap.plano_id, turmaNumericalId, alunoRow.id]
        );
        if (del.affectedRows > 0) {
          resumo.removidas++;
          discAfetadasSet.add(dc.nome);
        }
      }
    }
  }

  resumo.disciplinasAfetadas = [...discAfetadasSet];
  return resumo;
}

/**
 * Recalcula em lote todas as respostas de uma avaliação aplicando as questões canceladas.
 * Deve ser chamado dentro de uma transação existente (conn).
 *
 * Modos:
 *   "bonificar"     → todos ganham o ponto desta questão
 *   "desconsiderar" → questão excluída do total (nota / N-1 questões)
 */
async function recalcularRespostasEmLote(conn, avaliacaoId, escola_id) {
  // Buscar avaliação com gabarito oficial + questões canceladas + formato C/E
  const [[av]] = await conn.query(
    `SELECT * FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?`,
    [avaliacaoId, escola_id]
  );
  if (!av) throw new Error("Avaliação não encontrada no recálculo.");

  const gabOficial        = safeJson(av.gabarito_oficial) || [];
  const numQuestoes       = av.num_questoes || gabOficial.length;
  const notaTotal         = Number(av.nota_total) || 10;
  const disciplinasConfig = safeJson(av.disciplinas_config) || [];
  const canceladas        = safeJson(av.questoes_canceladas) || [];
  const formatoQuestoes   = av.formato_questoes || "multipla_escolha";
  const questoesCe        = safeJson(av.questoes_ce);
  const penalidadeCe      = Number(av.penalidade_ce) ? 1 : 0;

  const numDesconsideradas = canceladas.filter(c => c.modo === "desconsiderar").length;
  const numQuestoesEfetivas = Math.max(1, numQuestoes - numDesconsideradas);

  // Buscar respostas regulares (preservando nota = 0.00 de gabaritos anulados por cola)
  let respostas;
  try {
    [respostas] = await conn.query(
      `SELECT id, codigo_aluno, respostas_aluno
       FROM gabarito_respostas
       WHERE avaliacao_id = ? AND escola_id = ? AND (status IS NULL OR status != 'anulado')`,
      [avaliacaoId, escola_id]
    );
  } catch {
    [respostas] = await conn.query(
      `SELECT id, codigo_aluno, respostas_aluno
       FROM gabarito_respostas WHERE avaliacao_id = ? AND escola_id = ?`,
      [avaliacaoId, escola_id]
    );
  }

  let totalAtualizados = 0;

  for (const resp of respostas) {
    const respostasAluno = safeJson(resp.respostas_aluno) || [];
    const calc = calcularCorrecaoGabarito({
      respostasAluno,
      gabaritoOficial: gabOficial,
      numQuestoes,
      notaTotal,
      disciplinasConfig,
      questoesCanceladas: canceladas,
      formatoQuestoes,
      questoesCe,
      penalidadeCe,
    });

    await conn.query(
      `UPDATE gabarito_respostas
       SET acertos = ?, total_questoes = ?, nota = ?, detalhes = ?, acertos_por_disciplina = ?
       WHERE id = ?`,
      [
        calc.acertos,
        calc.numQuestoesEfetivas,
        calc.nota,
        JSON.stringify(calc.detalhes),
        calc.acertosPorDisciplina ? JSON.stringify(calc.acertosPorDisciplina) : null,
        resp.id,
      ]
    );
    totalAtualizados++;
  }

  // Atualizar gabarito_arquivos também (para nota exibida no lote do professor)
  // Faz JOIN via lote para garantir escola correta
  await conn.query(
    `UPDATE gabarito_arquivos ga
     JOIN gabarito_lotes gl ON gl.id = ga.lote_id
     SET ga.nota = (
       SELECT gr.nota FROM gabarito_respostas gr
       WHERE gr.avaliacao_id = gl.avaliacao_id
         AND gr.codigo_aluno COLLATE utf8mb4_unicode_ci = ga.codigo_aluno COLLATE utf8mb4_unicode_ci
         AND gr.escola_id = ?
       LIMIT 1
     )
     WHERE gl.avaliacao_id = ? AND ga.status = 'corrigido'`,
    [escola_id, avaliacaoId]
  );

  return { totalAtualizados, numQuestoesEfetivas, canceladas };
}

// ─── PUT /api/gabarito-avaliacoes/:id/cancelar-questao ────────────────────────
// Registra o cancelamento de uma questão e recalcula TODAS as notas em lote.
// Governança: apenas coordenador, diretor, vice_diretor, supervisor
router.put("/:id/cancelar-questao", async (req, res) => {
  // Verificar perfil (governança)
  const perfilUsuario = (req.user?.perfil || "").toLowerCase();
  const perfisPermitidos = ["coordenador", "diretor", "vice_diretor", "supervisor", "admin"];
  if (!perfisPermitidos.includes(perfilUsuario)) {
    return res.status(403).json({
      error: "Apenas coordenador, diretor ou supervisor podem cancelar questões.",
    });
  }

  const conn = await pool.getConnection();
  let inTransaction = false;
  try {
    await conn.beginTransaction();
    inTransaction = true;

    const { escola_id } = req.user;
    const userId = req.user.id || req.user.userId;
    const { id } = req.params;
    const { numero, modo, motivo } = req.body;

    // Validações
    const numQ = Number(numero);
    if (!numQ || numQ < 1) {
      await conn.rollback();
      inTransaction = false;
      return res.status(400).json({ error: "Número da questão inválido." });
    }
    if (!["bonificar", "desconsiderar"].includes(modo)) {
      await conn.rollback();
      inTransaction = false;
      return res.status(400).json({ error: "Modo deve ser 'bonificar' ou 'desconsiderar'." });
    }

    // Verificar avaliação
    const [[av]] = await conn.query(
      "SELECT id, num_questoes, questoes_canceladas, status FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );
    if (!av) {
      await conn.rollback();
      inTransaction = false;
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }
    if (numQ > av.num_questoes) {
      await conn.rollback();
      inTransaction = false;
      return res.status(400).json({ error: `Questão ${numQ} não existe (avaliação tem ${av.num_questoes} questões).` });
    }

    // Montar array de cancelamentos (merge com existentes)
    const canceladas = safeJson(av.questoes_canceladas) || [];
    const idx = canceladas.findIndex(c => c.numero === numQ);

    const novoItem = {
      numero: numQ,
      modo,
      motivo: motivo?.trim() || null,
      cancelado_em: new Date().toISOString(),
      cancelado_por: userId,
    };

    if (idx >= 0) {
      canceladas[idx] = novoItem; // atualiza existente
    } else {
      canceladas.push(novoItem);
    }
    canceladas.sort((a, b) => a.numero - b.numero);

    // Gravar no BD
    await conn.query(
      "UPDATE gabarito_avaliacoes SET questoes_canceladas = ? WHERE id = ? AND escola_id = ?",
      [JSON.stringify(canceladas), id, escola_id]
    );

    // Recalcular todas as respostas em lote
    const resultado = await recalcularRespostasEmLote(conn, id, escola_id);

    await conn.commit();
    inTransaction = false;

    console.log(
      `[cancelar-questao] Avaliação #${id}: questão ${numQ} (${modo}). ` +
      `${resultado.totalAtualizados} alunos recalculados. Total efetivo: ${resultado.numQuestoesEfetivas} questões.`
    );

    res.json({
      ok: true,
      questao_cancelada: novoItem,
      questoes_canceladas: canceladas,
      total_recalculados: resultado.totalAtualizados,
      num_questoes_efetivas: resultado.numQuestoesEfetivas,
    });
  } catch (err) {
    if (inTransaction) {
      try { await conn.rollback(); } catch (_) {}
    }
    console.error("Erro ao cancelar questão:", err);
    res.status(500).json({ error: "Erro ao cancelar questão. A operação foi revertida." });
  } finally {
    conn.release();
  }
});

// ─── GET /api/gabarito-avaliacoes/:id/questoes-canceladas ─────────────────────
// Lista as questões canceladas de uma avaliação
router.get("/:id/questoes-canceladas", async (req, res) => {
  try {
    const { escola_id } = req.user;
    const { id } = req.params;

    const [[av]] = await pool.query(
      "SELECT id, num_questoes, nota_total, questoes_canceladas FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );
    if (!av) return res.status(404).json({ error: "Avaliação não encontrada." });

    const canceladas = safeJson(av.questoes_canceladas) || [];

    // Enriquecer com nome do usuário que cancelou
    const enriquecidas = [];
    for (const c of canceladas) {
      let cancelado_por_nome = null;
      if (c.cancelado_por) {
        const [[u]] = await pool.query("SELECT nome FROM usuarios WHERE id = ?", [c.cancelado_por]);
        cancelado_por_nome = u?.nome || null;
      }
      enriquecidas.push({ ...c, cancelado_por_nome });
    }

    const numDesconsideradas = canceladas.filter(c => c.modo === "desconsiderar").length;

    res.json({
      avaliacao_id: av.id,
      num_questoes_original: av.num_questoes,
      num_questoes_efetivas: Math.max(1, av.num_questoes - numDesconsideradas),
      nota_total: av.nota_total,
      questoes_canceladas: enriquecidas,
    });
  } catch (err) {
    console.error("Erro ao listar questões canceladas:", err);
    res.status(500).json({ error: "Erro ao listar questões canceladas." });
  }
});

// ─── DELETE /api/gabarito-avaliacoes/:id/cancelar-questao/:numero ─────────────
// Reverte o cancelamento de uma questão e recalcula todas as notas em lote.
// Governança: apenas coordenador, diretor, vice_diretor, supervisor
router.delete("/:id/cancelar-questao/:numero", async (req, res) => {
  // Verificar perfil (governança)
  const perfilUsuario = (req.user?.perfil || "").toLowerCase();
  const perfisPermitidos = ["coordenador", "diretor", "vice_diretor", "supervisor", "admin"];
  if (!perfisPermitidos.includes(perfilUsuario)) {
    return res.status(403).json({
      error: "Apenas coordenador, diretor ou supervisor podem reverter cancelamentos.",
    });
  }

  const conn = await pool.getConnection();
  let inTransaction = false;
  try {
    await conn.beginTransaction();
    inTransaction = true;

    const { escola_id } = req.user;
    const { id, numero } = req.params;
    const numQ = Number(numero);

    const [[av]] = await conn.query(
      "SELECT id, num_questoes, questoes_canceladas FROM gabarito_avaliacoes WHERE id = ? AND escola_id = ?",
      [id, escola_id]
    );
    if (!av) {
      await conn.rollback();
      inTransaction = false;
      return res.status(404).json({ error: "Avaliação não encontrada." });
    }

    const canceladas = safeJson(av.questoes_canceladas) || [];
    const novaLista = canceladas.filter(c => c.numero !== numQ);

    if (novaLista.length === canceladas.length) {
      await conn.rollback();
      inTransaction = false;
      return res.status(404).json({ error: `Questão ${numQ} não está cancelada.` });
    }

    // Gravar lista atualizada
    await conn.query(
      "UPDATE gabarito_avaliacoes SET questoes_canceladas = ? WHERE id = ? AND escola_id = ?",
      [novaLista.length > 0 ? JSON.stringify(novaLista) : null, id, escola_id]
    );

    // Recalcular todas as respostas em lote (sem o cancelamento revertido)
    const resultado = await recalcularRespostasEmLote(conn, id, escola_id);

    await conn.commit();
    inTransaction = false;

    console.log(
      `[cancelar-questao] Avaliação #${id}: cancelamento da questão ${numQ} REVERTIDO. ` +
      `${resultado.totalAtualizados} alunos recalculados.`
    );

    res.json({
      ok: true,
      questao_revertida: numQ,
      questoes_canceladas: novaLista,
      total_recalculados: resultado.totalAtualizados,
      num_questoes_efetivas: resultado.numQuestoesEfetivas,
    });
  } catch (err) {
    if (inTransaction) {
      try { await conn.rollback(); } catch (_) {}
    }
    console.error("Erro ao reverter cancelamento:", err);
    res.status(500).json({ error: "Erro ao reverter cancelamento. A operação foi revertida." });
  } finally {
    conn.release();
  }
});

export default router;
