// routes/notas.js
// ============================================================================
// Rotas de NOTAS
// - GET /alunos/:id/notas                   → lista notas do aluno (histórico + ano corrente)
// - GET /alunos/:alunoId/ranking            → ranking (ESCOLA) dinâmico por ano letivo ativo
// - GET /alunos/:alunoId/ranking-completo   → ranking ESCOLA + TURMA dinâmico por ano letivo ativo
// - GET /alunos/:alunoId/ranking-anual      → ranking ESCOLA + TURMA + SÉRIE + TURNO por ano letivo
// ============================================================================

import express from "express";
import db from "../db.js";
import {
  reconciliarNotasComModulacao,
  sincronizarDiarioParaBoletim,
  consolidarNotasDaTurma,
  saoDisciplinasEquivalentes,
  resolverIdsEquivalentes,
  calcularTotalDiarioAluno,
} from "../utils/disciplinasHelper.js";
import {
  isPerfilDiretorOuVice,
  exigirDiretorOuViceDiario,
  ensureDiarioBloqueioSchema,
  mapearBloqueiosDisciplinasTurma,
  resolverPlanoEBloqueioDisciplinaTurma,
} from "../utils/diarioBloqueioHelper.js";
import {
  anoLetivoPadrao,
  resolverPoliticaAvaliativaTurma,
} from "../utils/politicaAvaliativaService.js";
import { gerarMapaNotaPdf } from "./mapa-nota-pdf.js";
import { gerarMediaAnualPdf } from "./media-anual-pdf.js";

const router = express.Router();

/**
 * Resolve dinamicamente o ano letivo ativo para cálculos de ranking:
 *  1) Query explícita (`req.query.ano_letivo || req.query.ano`) se válida;
 *  2) Matrícula ativa mais recente do estudante (`matriculas.ano_letivo`);
 *  3) Ano da turma atual do estudante (`turmas.ano`);
 *  4) `anoLetivoPadrao()`.
 */
async function resolverAnoLetivoRanking(req, alunoId, turmaAnoHint = null) {
  const rawQuery = req.query?.ano_letivo ?? req.query?.ano;
  const parsedQuery = Number(rawQuery);
  if (Number.isInteger(parsedQuery) && parsedQuery >= 2000 && parsedQuery <= 2100) {
    return parsedQuery;
  }

  if (alunoId) {
    try {
      const [[matRow]] = await db.query(
        `SELECT m.ano_letivo
           FROM matriculas m
          WHERE m.aluno_id = ? AND m.status = 'ativo'
          ORDER BY m.ano_letivo DESC, m.id DESC
          LIMIT 1`,
        [alunoId]
      );
      const anoMat = Number(matRow?.ano_letivo);
      if (Number.isInteger(anoMat) && anoMat >= 2000 && anoMat <= 2100) {
        return anoMat;
      }
    } catch {}
  }

  const anoTurma = Number(turmaAnoHint);
  if (Number.isInteger(anoTurma) && anoTurma >= 2000 && anoTurma <= 2100) {
    return anoTurma;
  }

  return anoLetivoPadrao();
}

// ---------------------------------------------------------------------------
// Middleware anti-cache (evita 304 e "Calculando..." no front)
// Aplica-se a TODAS as rotas deste router.
// ---------------------------------------------------------------------------
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  res.set("Surrogate-Control", "no-store");
  if (typeof res.removeHeader === "function") res.removeHeader("ETag");
  next();
});

// ---------------------------------------------------------------------------
// Middleware: exige que req.user.escola_id exista (mantido para compatibilidade)
// Usado apenas na LISTAGEM de notas (não no ranking).
// ---------------------------------------------------------------------------
function verificarEscola(req, res, next) {
  if (!req.user || !req.user.escola_id) {
    return res.status(403).json({ message: "Acesso negado: escola não definida." });
  }
  next();
}

// ---------------------------------------------------------------------------
// GET /alunos/:id/notas
// Lista notas do aluno, apenas se ele pertencer à escola do usuário
// (RETORNA TODAS AS NOTAS – 2024 e 2025 – para manter a soma no rodapé)
// ---------------------------------------------------------------------------
router.get("/alunos/:id/notas", verificarEscola, async (req, res) => {
  try {
    const alunoId = req.params.id;
    const { escola_id } = req.user;

    const [[alRow]] = await db.query(
      `SELECT a.turma_id, t.ano AS turma_ano
       FROM alunos a
       LEFT JOIN turmas t ON t.id = a.turma_id
       WHERE a.id = ? AND a.escola_id = ?
       LIMIT 1`,
      [alunoId, escola_id]
    );
    if (alRow?.turma_id) {
      await reconciliarNotasComModulacao(db, escola_id, { turma_id: Number(alRow.turma_id) }).catch(() => {});
      await sincronizarDiarioParaBoletim(db, escola_id, { turma_id: Number(alRow.turma_id) }).catch(() => {});
    }

    const [rows] = await db.query(
      `SELECT 
         n.id          AS nota_id,
         n.escola_id   AS nota_escola_id,
         d.nome        AS disciplina,
         d.nome_oficial,
         d.abreviatura,
         d.escola_id   AS disc_escola_id,
         n.disciplina_id,
         n.ano,
         n.bimestre,
         n.nota,
         n.faltas,
         n.aluno_id
       FROM notas n
       LEFT JOIN disciplinas d ON d.id = n.disciplina_id
       LEFT JOIN alunos a ON a.id = n.aluno_id
       WHERE n.aluno_id = ? AND a.escola_id = ?
       ORDER BY n.ano, n.bimestre, d.nome`,
      [alunoId, escola_id]
    );

    if (!rows.length) {
      return res.status(200).json([]);
    }

    // Carrega disciplinas canônicas da turma/escola atual para unificar disciplinas equivalentes
    // de estudantes vindos transferidos de outra escola no mesmo ano letivo.
    let ancorasEscola = [];
    try {
      const [modTurma] = alRow?.turma_id
        ? await db.query(
            `SELECT DISTINCT d.id, d.nome, d.nome_oficial, d.abreviatura, d.escola_id
             FROM modulacao mo
             JOIN disciplinas d ON d.id = mo.disciplina_id
             WHERE mo.turma_id = ? AND mo.escola_id = ?`,
            [alRow.turma_id, escola_id]
          )
        : [[]];
      const [cargasTurma] = alRow?.turma_id
        ? await db.query(
            `SELECT DISTINCT d.id, d.nome, d.nome_oficial, d.abreviatura, d.escola_id
             FROM turma_cargas tc
             JOIN disciplinas d ON d.id = tc.disciplina_id
             WHERE tc.turma_id = ? AND d.escola_id = ?`,
            [alRow.turma_id, escola_id]
          )
        : [[]];
      const [catEscola] = await db.query(
        `SELECT id, nome, nome_oficial, abreviatura, escola_id
         FROM disciplinas
         WHERE escola_id = ?`,
        [escola_id]
      );
      for (const d of [...modTurma, ...cargasTurma, ...catEscola]) {
        if (!ancorasEscola.some((anc) => saoDisciplinasEquivalentes(d, anc))) {
          ancorasEscola.push(d);
        }
      }
    } catch {
      ancorasEscola = [];
    }

    const anoAlvo = Number(alRow?.turma_ano) || new Date().getFullYear();
    const historicoAnosAnteriores = [];
    const melhorAnoAtual = new Map();

    for (const r of rows) {
      if (Number(r.ano) !== anoAlvo || ancorasEscola.length === 0) {
        historicoAnosAnteriores.push({
          disciplina: r.disciplina,
          disciplina_id: r.disciplina_id,
          ano: r.ano,
          bimestre: r.bimestre,
          nota: r.nota,
          faltas: r.faltas,
          aluno_id: r.aluno_id,
        });
        continue;
      }

      const isMesmaEscola =
        Number(r.nota_escola_id) === Number(escola_id) &&
        Number(r.disc_escola_id) === Number(escola_id);

      const discCand = {
        id: r.disciplina_id,
        nome: r.disciplina,
        nome_oficial: r.nome_oficial || null,
        abreviatura: r.abreviatura || null,
        escola_id: r.disc_escola_id,
      };
      const ancora = ancorasEscola.find((anc) => saoDisciplinasEquivalentes(discCand, anc)) || null;

      if (!ancora && !isMesmaEscola) {
        // Ignora disciplina exclusiva de outra escola sem equivalente na escola atual
        continue;
      }

      const targetDiscId = ancora ? ancora.id : r.disciplina_id;
      const targetDiscNome = ancora ? ancora.nome : r.disciplina;
      const cellKey = `${r.ano}_${r.bimestre}_${targetDiscId}`;

      const temNota = r.nota !== null && r.nota !== undefined && r.nota !== "";
      const candidato = {
        disciplina: targetDiscNome,
        disciplina_id: targetDiscId,
        ano: r.ano,
        bimestre: r.bimestre,
        nota: r.nota,
        faltas: r.faltas,
        aluno_id: r.aluno_id,
        _pMesmaEscola: isMesmaEscola ? 1 : 0,
        _pTemNota: temNota ? 1 : 0,
        _pExata: Number(r.disciplina_id) === Number(targetDiscId) ? 1 : 0,
        _pId: Number(r.nota_id) || 0,
      };

      const atual = melhorAnoAtual.get(cellKey);
      if (!atual) {
        melhorAnoAtual.set(cellKey, candidato);
      } else {
        const ganha =
          candidato._pTemNota !== atual._pTemNota
            ? candidato._pTemNota > atual._pTemNota
            : candidato._pMesmaEscola !== atual._pMesmaEscola
            ? candidato._pMesmaEscola > atual._pMesmaEscola
            : candidato._pExata !== atual._pExata
            ? candidato._pExata > atual._pExata
            : candidato._pId > atual._pId;
        if (ganha) {
          if ((candidato.faltas === null || candidato.faltas === undefined) && atual.faltas != null) {
            candidato.faltas = atual.faltas;
          }
          melhorAnoAtual.set(cellKey, candidato);
        } else if ((atual.faltas === null || atual.faltas === undefined) && candidato.faltas != null) {
          atual.faltas = candidato.faltas;
        }
      }
    }

    const consolidadosAnoAtual = [...melhorAnoAtual.values()]
      .sort((a, b) => Number(a.bimestre) - Number(b.bimestre) || String(a.disciplina || "").localeCompare(String(b.disciplina || ""), "pt-BR"))
      .map(({ _pMesmaEscola, _pTemNota, _pExata, _pId, ...clean }) => clean);

    return res.status(200).json([...historicoAnosAnteriores, ...consolidadosAnoAtual]);
  } catch (err) {
    console.warn("Notas não encontradas ou erro:", err?.code, err?.message);
    return res.status(200).json([]);
  }
});

// ---------------------------------------------------------------------------
// GET /alunos/:alunoId/ranking
// Ranking do aluno em relação aos demais da ESCOLA no ano letivo ativo (query/matrícula/anoLetivoPadrao)
// • Mantido para compatibilidade (Boletim.jsx usa este formato simples).
// ---------------------------------------------------------------------------
router.get("/alunos/:alunoId/ranking", async (req, res) => {
  const alunoId = req.params.alunoId;

  try {
    // 1) Descobrir a escola e ano da turma do aluno
    const [alunoRes] = await db.query(
      `SELECT a.escola_id, t.ano AS turma_ano
         FROM alunos a
         LEFT JOIN turmas t ON t.id = a.turma_id
        WHERE a.id = ?`,
      [alunoId]
    );
    if (!alunoRes.length) {
      return res.status(200).json({ ranking: null, total_alunos: 0, total_notas: 0 });
    }
    const { escola_id, turma_ano } = alunoRes[0];
    const anoRanking = await resolverAnoLetivoRanking(req, alunoId, turma_ano);

    // 2) Calcular ranking no ano letivo ativo
    const [result] = await db.query(
      `
      SELECT
          t1.aluno_id,
          t1.total_notas,
          (
              SELECT COUNT(*) + 1
              FROM (
                  SELECT a.id AS aluno_id, SUM(n.nota) AS soma
                  FROM notas n
                  JOIN alunos a ON a.id = n.aluno_id
                  WHERE n.ano = ? AND a.escola_id = ?
                  GROUP BY a.id
              ) t2
              WHERE t2.soma > t1.total_notas
          ) AS ranking,
          (
              SELECT COUNT(DISTINCT a.id)
              FROM notas n
              JOIN alunos a ON a.id = n.aluno_id
              WHERE n.ano = ? AND a.escola_id = ?
          ) AS total_alunos
      FROM (
          SELECT a.id AS aluno_id, SUM(n.nota) AS total_notas
          FROM notas n
          JOIN alunos a ON a.id = n.aluno_id
          WHERE n.ano = ? AND a.escola_id = ?
          GROUP BY a.id
      ) t1
      WHERE t1.aluno_id = ?
      `,
      [
        anoRanking, escola_id,
        anoRanking, escola_id,
        anoRanking, escola_id,
        alunoId
      ]
    );

    if (result.length === 0) {
      return res.status(200).json({ ranking: null, total_alunos: 0, total_notas: 0, ano_letivo: anoRanking });
    }

    return res.json({
      ranking: result[0].ranking,
      total_alunos: result[0].total_alunos,
      total_notas: result[0].total_notas,
      ano_letivo: anoRanking,
    });
  } catch (err) {
    console.error("Erro ao calcular ranking:", err);
    return res.status(500).json({ ranking: null, total_alunos: 0, total_notas: 0 });
  }
});

// ---------------------------------------------------------------------------
// GET /alunos/:alunoId/ranking-completo
// Ranking do aluno por ESCOLA e TURMA no ano letivo ativo (query/matrícula/anoLetivoPadrao)
// • Formato compatível com o fluxo de impressão/BoletimPrint:
//   { escola: { ranking, total_alunos, semNotas }, turma: { ... }, ano_letivo }
// ---------------------------------------------------------------------------
router.get("/alunos/:alunoId/ranking-completo", async (req, res) => {
  const alunoId = req.params.alunoId;

  try {
    // 1) Escola e turma do aluno
    const [alRes] = await db.query(
      `SELECT a.escola_id, a.turma_id, t.ano AS turma_ano
         FROM alunos a
         LEFT JOIN turmas t ON t.id = a.turma_id
        WHERE a.id = ?`,
      [alunoId]
    );
    if (!alRes.length) {
      return res.status(200).json({
        escola: { ranking: 0, total_alunos: 0, semNotas: true },
        turma:  { ranking: 0, total_alunos: 0, semNotas: true }
      });
    }
    const { escola_id, turma_id, turma_ano } = alRes[0];
    const anoRanking = await resolverAnoLetivoRanking(req, alunoId, turma_ano);

    // 2) Soma do aluno no ano letivo ativo (se não tiver, ele não entra no ranking)
    const [somaRes] = await db.query(
      "SELECT SUM(n.nota) AS soma FROM notas n WHERE n.aluno_id = ? AND n.ano = ?",
      [alunoId, anoRanking]
    );
    const somaAno = somaRes[0]?.soma;

    // 3) Totais de participantes (com notas no ano letivo ativo)
    const [[{ total: totalEscola }]] = await db.query(
      `
      SELECT COUNT(*) AS total FROM (
        SELECT a.id, SUM(n.nota) AS soma_notas
        FROM alunos a
        JOIN notas n ON n.aluno_id = a.id
        WHERE a.escola_id = ? AND n.ano = ?
        GROUP BY a.id
        HAVING soma_notas IS NOT NULL
      ) x
      `,
      [escola_id, anoRanking]
    );
    const [[{ total: totalTurma }]] = await db.query(
      `
      SELECT COUNT(*) AS total FROM (
        SELECT a.id, SUM(n.nota) AS soma_notas
        FROM alunos a
        JOIN notas n ON n.aluno_id = a.id
        WHERE a.turma_id = ? AND n.ano = ?
        GROUP BY a.id
        HAVING soma_notas IS NOT NULL
      ) x
      `,
      [turma_id, anoRanking]
    );

    // 4) Se o aluno não tem notas no ano letivo ativo, marcar semNotas
    if (!somaAno) {
      return res.json({
        ano_letivo: anoRanking,
        escola: { ranking: totalEscola || 0, total_alunos: totalEscola || 0, semNotas: true },
        turma:  { ranking: totalTurma  || 0, total_alunos: totalTurma  || 0, semNotas: true }
      });
    }

    // 5) Posições (conta quantos têm soma maior + 1)
    const [[{ posicao: posEscola }]] = await db.query(
      `
      SELECT COUNT(*) + 1 AS posicao
      FROM (
        SELECT a.id, SUM(n.nota) AS soma_notas
        FROM alunos a
        JOIN notas n ON n.aluno_id = a.id
        WHERE a.escola_id = ? AND n.ano = ?
        GROUP BY a.id
        HAVING soma_notas IS NOT NULL
      ) r
      WHERE r.soma_notas > (
        SELECT SUM(n2.nota) FROM notas n2 WHERE n2.aluno_id = ? AND n2.ano = ?
      )
      `,
      [escola_id, anoRanking, alunoId, anoRanking]
    );

    const [[{ posicao: posTurma }]] = await db.query(
      `
      SELECT COUNT(*) + 1 AS posicao
      FROM (
        SELECT a.id, SUM(n.nota) AS soma_notas
        FROM alunos a
        JOIN notas n ON n.aluno_id = a.id
        WHERE a.turma_id = ? AND n.ano = ?
        GROUP BY a.id
        HAVING soma_notas IS NOT NULL
      ) r
      WHERE r.soma_notas > (
        SELECT SUM(n2.nota) FROM notas n2 WHERE n2.aluno_id = ? AND n2.ano = ?
      )
      `,
      [turma_id, anoRanking, alunoId, anoRanking]
    );

    return res.json({
      ano_letivo: anoRanking,
      escola: { ranking: posEscola || 1, total_alunos: totalEscola || 0, semNotas: false },
      turma:  { ranking: posTurma  || 1, total_alunos: totalTurma  || 0, semNotas: false }
    });
  } catch (err) {
    console.error("Erro ao calcular ranking-completo:", err);
    return res.status(500).json({
      escola: { ranking: 0, total_alunos: 0, semNotas: true },
      turma:  { ranking: 0, total_alunos: 0, semNotas: true }
    });
  }
});

// ---------------------------------------------------------------------------
// GET /alunos/:alunoId/ranking-anual
// Ranking expandido para o Boletim Anual (ano letivo dinâmico):
//   → Escola, Turma, Série e Turno
// Formato:
//   { ano_letivo, escola: {...}, turma: {...}, serie: {...}, turno: {...} }
// ---------------------------------------------------------------------------
router.get("/alunos/:alunoId/ranking-anual", async (req, res) => {
  const alunoId = req.params.alunoId;

  const semNotasObj = { ranking: 0, total_alunos: 0, semNotas: true };
  const emptyRes = { escola: semNotasObj, turma: semNotasObj, serie: semNotasObj, turno: semNotasObj };

  try {
    // 1) Dados do aluno: escola_id, turma_id + serie, turno e ano via turmas
    const [alRes] = await db.query(
      `SELECT a.escola_id, a.turma_id, t.serie, t.turno, t.ano AS turma_ano
       FROM alunos a
       LEFT JOIN turmas t ON t.id = a.turma_id
       WHERE a.id = ?`,
      [alunoId]
    );
    if (!alRes.length) return res.json(emptyRes);

    const { escola_id, turma_id, serie, turno, turma_ano } = alRes[0];
    const anoRef = await resolverAnoLetivoRanking(req, alunoId, turma_ano);

    // 2) Soma do aluno no ano
    const [somaRes] = await db.query(
      "SELECT SUM(n.nota) AS soma FROM notas n WHERE n.aluno_id = ? AND n.ano = ?",
      [alunoId, anoRef]
    );
    const somaAluno = somaRes[0]?.soma;

    // Helper: calcula ranking em um escopo (WHERE clause fragment)
    async function calcRanking(whereClause, params) {
      // Total de participantes
      const [[{ total }]] = await db.query(
        `SELECT COUNT(*) AS total FROM (
          SELECT a2.id, SUM(n2.nota) AS soma_notas
          FROM alunos a2
          JOIN notas n2 ON n2.aluno_id = a2.id
          LEFT JOIN turmas t2 ON t2.id = a2.turma_id
          WHERE n2.ano = ? ${whereClause}
          GROUP BY a2.id
          HAVING soma_notas IS NOT NULL
        ) x`,
        [anoRef, ...params]
      );

      if (!somaAluno) {
        return { ranking: total || 0, total_alunos: total || 0, semNotas: true };
      }

      // Posição
      const [[{ posicao }]] = await db.query(
        `SELECT COUNT(*) + 1 AS posicao FROM (
          SELECT a2.id, SUM(n2.nota) AS soma_notas
          FROM alunos a2
          JOIN notas n2 ON n2.aluno_id = a2.id
          LEFT JOIN turmas t2 ON t2.id = a2.turma_id
          WHERE n2.ano = ? ${whereClause}
          GROUP BY a2.id
          HAVING soma_notas IS NOT NULL
        ) r
        WHERE r.soma_notas > (
          SELECT SUM(n3.nota) FROM notas n3 WHERE n3.aluno_id = ? AND n3.ano = ?
        )`,
        [anoRef, ...params, alunoId, anoRef]
      );

      return { ranking: posicao || 1, total_alunos: total || 0, semNotas: false };
    }

    // 3) Calcular os 4 rankings
    const [rkEscola, rkTurma, rkSerie, rkTurno] = await Promise.all([
      calcRanking("AND a2.escola_id = ?", [escola_id]),
      calcRanking("AND a2.turma_id = ?", [turma_id]),
      serie
        ? calcRanking("AND a2.escola_id = ? AND t2.serie = ?", [escola_id, serie])
        : Promise.resolve(semNotasObj),
      turno
        ? calcRanking("AND a2.escola_id = ? AND t2.turno = ?", [escola_id, turno])
        : Promise.resolve(semNotasObj),
    ]);

    return res.json({
      ano_letivo: anoRef,
      escola: rkEscola,
      turma: rkTurma,
      serie: rkSerie,
      turno: rkTurno,
    });
  } catch (err) {
    console.error("Erro ao calcular ranking-anual:", err);
    return res.status(500).json(emptyRes);
  }
});

// ---------------------------------------------------------------------------
// GET /turmas/:turmaId/mapa-nota/pdf?bimestre=2&ano=2026
// Gera PDF institucional A4 Paisagem do Mapa de Nota da turma
// ---------------------------------------------------------------------------
router.get("/turmas/:turmaId/mapa-nota/pdf", verificarEscola, gerarMapaNotaPdf);

// ---------------------------------------------------------------------------
// GET /turmas/:turmaId/mapa-nota?bimestre=2&ano=2026
// Retorna o mapa de notas de todos os alunos da turma por disciplina.
// Também retorna os flags de "não destaque" (amarelo) do professor logado.
// ---------------------------------------------------------------------------
router.get("/turmas/:turmaId/mapa-nota", verificarEscola, async (req, res) => {
  try {
    const escola_id = req.user?.escola_id;
    // JWT usa 'usuario_id' (vários aliases por compatibilidade)
    const usuario_id =
      req.user?.usuario_id ||
      req.user?.usuarioId ||
      req.user?.id ||
      req.user?.user_id ||
      req.user?.id_usuario;
    const { turmaId } = req.params;
    const bimestre = parseInt(req.query.bimestre) || 1;
    const ano = parseInt(req.query.ano) || new Date().getFullYear();

    console.log(`[mapa-nota] usuario_id=${usuario_id}, escola_id=${escola_id}, turmaId=${turmaId}, bimestre=${bimestre}, ano=${ano}`);

    // Reconcilia notas x modulação da turma e sincroniza notas completas do Diário para o Boletim
    await reconciliarNotasComModulacao(db, escola_id, { turma_id: Number(turmaId) }).catch(() => {});
    await sincronizarDiarioParaBoletim(db, escola_id, { turma_id: Number(turmaId), ano, bimestre }).catch(() => {});

    // 1) Alunos matriculados na turma (ordenados por nome)
    const [alunos] = await db.query(
      `SELECT DISTINCT a.id, a.estudante AS nome, a.codigo
       FROM matriculas m
       JOIN alunos a ON a.id = m.aluno_id
       WHERE m.turma_id = ? AND m.escola_id = ? AND m.ano_letivo = ?
       ORDER BY a.estudante`,
      [turmaId, escola_id, ano]
    );

    const alunoIds = alunos.map(a => a.id);
    if (alunoIds.length === 0) {
      return res.json({ ok: true, alunos: [], disciplinas: [], notas: {}, flags: [] });
    }

    // 2) Flags de "não destaque" do professor logado
    const [flagsRows] = await db.query(
      `SELECT aluno_id, disciplina_id
       FROM mapa_nota_flags
       WHERE escola_id = ? AND usuario_id = ? AND bimestre = ? AND ano = ? AND flagged = 1`,
      [escola_id, usuario_id, bimestre, ano]
    );

    // 3) Disciplina(s) que o professor logado leciona para essa turma
    const semestreBim = bimestre <= 2 ? 1 : 2;
    let discsProfessor = new Set();
    try {
      const [discProfRows] = await db.query(
        `SELECT DISTINCT mo.disciplina_id
         FROM usuarios u
         JOIN professores p
           ON REPLACE(REPLACE(p.cpf, '.', ''), '-', '') = REPLACE(REPLACE(u.cpf, '.', ''), '-', '')
          AND p.escola_id = u.escola_id
         JOIN modulacao mo ON mo.professor_id = p.id AND mo.turma_id = ?
         LEFT JOIN turmas t ON t.id = mo.turma_id
         WHERE u.id = ?
           AND mo.escola_id = ?
           AND (LOWER(COALESCE(t.regime, 'anual')) <> 'semestral' OR mo.semestre IS NULL OR mo.semestre = 0 OR mo.semestre = ?)`,
        [turmaId, usuario_id, escola_id, semestreBim]
      );
      discsProfessor = new Set(discProfRows.map(r => r.disciplina_id));
      console.log(`[mapa-nota] usuario_id=${usuario_id} → discsProfessor na turma ${turmaId} (bimestre ${bimestre}, semestre ${semestreBim}):`, [...discsProfessor]);
    } catch (discErr) {
      console.warn("[mapa-nota] Erro ao buscar disciplinas do professor:", discErr.message);
    }

    // 4) Consolidação canônica de disciplinas e notas da turma (elimina colunas duplicadas de alunos transferidos)
    const { disciplinas, notasMap, flags } = await consolidarNotasDaTurma(db, {
      escola_id,
      turma_id: Number(turmaId),
      alunoIds,
      ano,
      bimestre,
      flagsRows,
      discsProfessor,
      incluirModulacaoSemNota: false,
    });

    const podeEditarConselho = isPerfilDiretorOuVice(req);
    const bloqueiosDisciplinas = await mapearBloqueiosDisciplinasTurma(db, {
      escolaId: escola_id,
      turmaId: Number(turmaId),
      ano,
      bimestre,
      disciplinas,
    });

    return res.json({
      ok: true,
      alunos,
      disciplinas,
      notas: notasMap,
      flags,
      pode_editar_conselho: podeEditarConselho,
      bloqueios_disciplinas: bloqueiosDisciplinas,
    });
  } catch (err) {
    console.error("[mapa-nota] Erro:", err.message);
    return res.status(500).json({ ok: false, error: "Erro ao carregar mapa de notas." });
  }
});

// ---------------------------------------------------------------------------
// GET /turmas/:turmaId/media-anual/pdf?ano=2026&modo=media|faltantes
// Gera PDF institucional A4 Paisagem da Média Anual ou Pontos Faltantes
// ---------------------------------------------------------------------------
router.get("/turmas/:turmaId/media-anual/pdf", verificarEscola, gerarMediaAnualPdf);

// ---------------------------------------------------------------------------
// GET /turmas/:turmaId/media-anual?ano=2026
// Retorna a média anual acumulada de todos os alunos da turma por disciplina.
// Regra: soma de todas as notas lançadas no ano dividida por 4 (disciplinas anuais).
// ---------------------------------------------------------------------------
router.get("/turmas/:turmaId/media-anual", verificarEscola, async (req, res) => {
  try {
    const escola_id = req.user?.escola_id;
    const { turmaId } = req.params;
    const ano = parseInt(req.query.ano_letivo || req.query.ano, 10) || anoLetivoPadrao();

    console.log(`[media-anual] escola_id=${escola_id}, turmaId=${turmaId}, ano=${ano}`);

    await reconciliarNotasComModulacao(db, escola_id, { turma_id: Number(turmaId) }).catch(() => {});
    await sincronizarDiarioParaBoletim(db, escola_id, { turma_id: Number(turmaId), ano }).catch(() => {});

    const politica = await resolverPoliticaAvaliativaTurma(db, {
      escolaId: escola_id,
      anoLetivo: ano,
      turmaId: Number(turmaId),
    });

    const politicaPayload = {
      tipo_rede: politica.tipo_rede,
      etapa_chave: politica.etapa_chave,
      regime_temporal: politica.regime_temporal,
      quantidade_periodos: politica.quantidade_periodos,
      media_aprovacao: politica.media_aprovacao,
      media_destaque: politica.media_destaque,
      formula_calculo: politica.formula_calculo,
      meta_pontos_anual: politica.meta_pontos_anual,
      regime_progressao: politica.regime_progressao,
      rotulos_periodo: politica.rotulos_periodo,
    };

    // 1) Alunos matriculados na turma (ordenados por nome)
    const [alunos] = await db.query(
      `SELECT DISTINCT a.id, a.estudante AS nome, a.codigo
       FROM matriculas m
       JOIN alunos a ON a.id = m.aluno_id
       WHERE m.turma_id = ? AND m.escola_id = ? AND m.ano_letivo = ?
       ORDER BY a.estudante`,
      [turmaId, escola_id, ano]
    );

    const alunoIds = alunos.map(a => a.id);
    if (alunoIds.length === 0) {
      return res.json({
        ok: true,
        alunos: [],
        disciplinas: [],
        medias: {},
        somas: {},
        politica_avaliativa: politicaPayload,
      });
    }

    // 2) Consolidação canônica por (aluno_id, disciplina_canonica, período) respeitando política avaliativa
    const { disciplinas, mediasMap, somasMap } = await consolidarNotasDaTurma(db, {
      escola_id,
      turma_id: Number(turmaId),
      alunoIds,
      ano,
      incluirModulacaoSemNota: false,
      politicaAvaliativa: politica,
    });

    return res.json({
      ok: true,
      alunos,
      disciplinas,
      medias: mediasMap,
      somas: somasMap,
      politica_avaliativa: politicaPayload,
    });
  } catch (err) {
    console.error("[media-anual] Erro:", err.message);
    return res.status(500).json({ ok: false, error: "Erro ao carregar média anual." });
  }
});

// ---------------------------------------------------------------------------
// POST /mapa-nota/flag
// Toggle de flag amarelo (não destaque) por professor/aluno/disciplina/bimestre/ano.
// O professor só pode flagear disciplinas que ele próprio leciona na turma.
// ---------------------------------------------------------------------------
router.post("/mapa-nota/flag", verificarEscola, async (req, res) => {
  try {
    const escola_id = req.user?.escola_id;
    const usuario_id =
      req.user?.usuario_id ||
      req.user?.usuarioId ||
      req.user?.id ||
      req.user?.user_id ||
      req.user?.id_usuario;
    const { aluno_id, disciplina_id, bimestre, ano, turma_id } = req.body;

    if (!aluno_id || !disciplina_id || !bimestre || !ano) {
      return res.status(400).json({ ok: false, error: "Parâmetros insuficientes." });
    }

    // Verificar se o professor leciona essa disciplina na turma (via professores + modulacao)
    if (turma_id) {
      let autorizado = false;
      const semestreBim = Number(bimestre) <= 2 ? 1 : 2;
      try {
        const [[uRow]] = await db.query(
          `SELECT cpf FROM usuarios WHERE id = ? LIMIT 1`,
          [usuario_id]
        );
        if (uRow?.cpf) {
          const cpfLimpo = String(uRow.cpf).replace(/\D/g, "");
          const [check] = await db.query(
            `SELECT mo.id FROM professores p
             JOIN modulacao mo ON mo.professor_id = p.id
             LEFT JOIN turmas t ON t.id = mo.turma_id
             WHERE p.escola_id = ?
               AND REPLACE(REPLACE(p.cpf, '.', ''), '-', '') = ?
               AND mo.turma_id = ?
               AND mo.disciplina_id = ?
               AND (LOWER(COALESCE(t.regime, 'anual')) <> 'semestral' OR mo.semestre IS NULL OR mo.semestre = 0 OR mo.semestre = ?)
             LIMIT 1`,
            [escola_id, cpfLimpo, turma_id, disciplina_id, semestreBim]
          );
          autorizado = check.length > 0;
        }
      } catch (checkErr) {
        console.warn("[mapa-nota/flag] Erro ao verificar vinculo professor:", checkErr.message);
        // Em caso de erro na verificacao, negar por seguranca
        return res.status(403).json({ ok: false, error: "Não foi possível verificar permissão." });
      }
      if (!autorizado) {
        return res.status(403).json({ ok: false, error: "Você não pode sinalizar esta disciplina." });
      }
    }

    // Toggle: INSERT ON DUPLICATE KEY UPDATE flagged = 1 - flagged
    await db.query(
      `INSERT INTO mapa_nota_flags
         (escola_id, usuario_id, aluno_id, disciplina_id, bimestre, ano, flagged)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE flagged = 1 - flagged, updated_at = NOW()`,
      [escola_id, usuario_id, aluno_id, disciplina_id, bimestre, ano]
    );

    // Retornar estado atual do flag
    const [[flag]] = await db.query(
      `SELECT flagged FROM mapa_nota_flags
       WHERE escola_id = ? AND usuario_id = ? AND aluno_id = ? AND disciplina_id = ? AND bimestre = ? AND ano = ?`,
      [escola_id, usuario_id, aluno_id, disciplina_id, bimestre, ano]
    );

    return res.json({ ok: true, flagged: flag?.flagged === 1 });
  } catch (err) {
    console.error("[mapa-nota/flag] Erro:", err.message);
    return res.status(500).json({ ok: false, error: "Erro ao salvar flag." });
  }
});

// ---------------------------------------------------------------------------
// GET /turmas/:turmaId/conselho-celula
// Carrega os detalhes granulares do Diário (colunas avaliativas + notas atuais)
// ou fallback direto para edição em Conselho de Classe pela Direção.
// Zero-Trust: exclusivo `diretor` / `vice_diretor` E exige diário bloqueado.
// ---------------------------------------------------------------------------
router.get(
  "/turmas/:turmaId/conselho-celula",
  verificarEscola,
  exigirDiretorOuViceDiario,
  async (req, res) => {
    try {
      await ensureDiarioBloqueioSchema();
      const escola_id = Number(req.user.escola_id);
      const turmaId = Number(req.params.turmaId);
      const alunoId = Number(req.query.aluno_id);
      const disciplinaId = Number(req.query.disciplina_id);
      const bimestre = parseInt(req.query.bimestre, 10) || 1;
      const ano = parseInt(req.query.ano, 10) || new Date().getFullYear();

      if (!turmaId || !alunoId || !disciplinaId || bimestre < 1 || bimestre > 4) {
        return res.status(400).json({ ok: false, error: "Parâmetros inválidos para consulta da célula." });
      }

      const [[[turmaRow]], [[alunoRow]], [[discRow]], [catalogoEscola]] = await Promise.all([
        db.query(`SELECT id, nome, turno, ano FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1`, [turmaId, escola_id]),
        db.query(`SELECT id, estudante AS nome, codigo FROM alunos WHERE id = ? AND escola_id = ? LIMIT 1`, [alunoId, escola_id]),
        db.query(
          `SELECT id, nome, nome_oficial, abreviatura, escola_id FROM disciplinas WHERE id = ? AND escola_id = ? LIMIT 1`,
          [disciplinaId, escola_id]
        ),
        db.query(`SELECT id, nome, nome_oficial, abreviatura, escola_id FROM disciplinas WHERE escola_id = ?`, [escola_id]),
      ]);

      if (!turmaRow) return res.status(404).json({ ok: false, error: "Turma não encontrada nesta escola." });
      if (!alunoRow) return res.status(404).json({ ok: false, error: "Estudante não encontrado nesta escola." });
      if (!discRow) return res.status(404).json({ ok: false, error: "Disciplina não encontrada nesta escola." });

      const estBloq = await resolverPlanoEBloqueioDisciplinaTurma(db, {
        escolaId: escola_id,
        turmaId,
        disciplinaId,
        discObj: discRow,
        ano,
        bimestre,
      });

      if (!estBloq.bloqueado) {
        return res.status(403).json({
          ok: false,
          codigo: "DIARIO_ABERTO",
          error:
            "A edição pelo Conselho de Classe só é liberada quando o diário desta disciplina/turma estiver bloqueado.",
        });
      }

      const eqDiscIds = resolverIdsEquivalentes(discRow, catalogoEscola);
      const idsConsulta = eqDiscIds.length > 0 ? eqDiscIds : [disciplinaId];

      const [[[notaAtualRow]], [historicoRows]] = await Promise.all([
        db.query(
          `SELECT id, disciplina_id, nota, faltas, data_lancamento
             FROM notas
            WHERE escola_id = ? AND aluno_id = ? AND ano = ? AND bimestre = ?
              AND disciplina_id IN (?)
              AND nota IS NOT NULL
            ORDER BY (disciplina_id = ?) DESC, data_lancamento DESC, id DESC
            LIMIT 1`,
          [escola_id, alunoId, ano, bimestre, idsConsulta, disciplinaId]
        ),
        db.query(
          `SELECT id, modo, nota_anterior, nota_nova, observacao, usuario_nome, usuario_perfil,
                  DATE_FORMAT(created_at, '%d/%m/%Y %H:%i') AS data_fmt
             FROM conselho_notas_audit_log
            WHERE escola_id = ? AND turma_id = ? AND aluno_id = ? AND ano_letivo = ? AND bimestre = ?
              AND disciplina_id IN (?)
            ORDER BY id DESC
            LIMIT 5`,
          [escola_id, turmaId, alunoId, ano, bimestre, idsConsulta]
        ),
      ]);

      const notaBoletimAtual =
        notaAtualRow && notaAtualRow.nota !== null && notaAtualRow.nota !== undefined
          ? Number(notaAtualRow.nota)
          : null;

      if (estBloq.plano) {
        const [itensRaw] = await db.query(
          `SELECT * FROM itens_avaliacao WHERE plano_id = ? ORDER BY id ASC`,
          [estBloq.plano.id]
        );

        if (Array.isArray(itensRaw) && itensRaw.length > 0) {
          const [[ndRows], [profRows]] = await Promise.all([
            db.query(
              `SELECT item_idx, oportunidade_idx, nota, cor
                 FROM notas_diario
                WHERE plano_id = ? AND turma_id = ? AND aluno_id = ? AND escola_id = ?`,
              [estBloq.plano.id, turmaId, alunoId, escola_id]
            ),
            db.query(
              `SELECT p.nome AS professor_nome
                 FROM modulacao mo
                 JOIN professores p ON p.id = mo.professor_id
                WHERE mo.turma_id = ? AND mo.escola_id = ? AND mo.disciplina_id IN (?)
                LIMIT 1`,
              [turmaId, escola_id, idsConsulta]
            ),
          ]);

          const notasDiario = {};
          const coresDiario = {};
          const mapaCalc = {};
          for (const r of ndRows) {
            const k = `${r.item_idx}_${r.oportunidade_idx}`;
            notasDiario[k] = Number(r.nota);
            if (r.cor) coresDiario[k] = r.cor;
            mapaCalc[k] = { nota: Number(r.nota), cor: r.cor };
          }

          const { total } = calcularTotalDiarioAluno(itensRaw, mapaCalc);

          const itensNormalizados = itensRaw.map((it, idx) => {
            const freq = Math.max(1, Number(it.oportunidades) || 1);
            const isExtra =
              Boolean(it.ponto_extra) ||
              Boolean(it.eh_ponto_extra) ||
              it.tipo_avaliacao === "Ponto Extra";
            const isFixo = Boolean(it.fixo_direcao);
            const notaTotal = Number(it.nota_total || 0);
            const maxPorOportunidade =
              isFixo || isExtra ? notaTotal : Math.round((notaTotal / freq) * 100) / 100;

            return {
              id: it.id,
              item_idx: idx,
              atividade: it.atividade || it.tipo_avaliacao || `Avaliação ${idx + 1}`,
              tipo_avaliacao: it.tipo_avaliacao || null,
              nota_total: notaTotal,
              oportunidades: freq,
              max_por_oportunidade: maxPorOportunidade,
              fixo_direcao: isFixo,
              ponto_extra: isExtra,
            };
          });

          return res.json({
            ok: true,
            modo: "DIARIO_SINCRONIZADO",
            aluno: alunoRow,
            turma: turmaRow,
            disciplina: {
              id: discRow.id,
              nome: discRow.nome,
              abreviatura: discRow.abreviatura,
            },
            bimestre,
            ano,
            plano: {
              id: estBloq.plano.id,
              disciplina: estBloq.plano.disciplina,
              bimestre: estBloq.plano.bimestre,
              professor_nome: profRows[0]?.professor_nome || null,
            },
            itens: itensNormalizados,
            notas_diario: notasDiario,
            cores_diario: coresDiario,
            total_diario_calculado: total,
            nota_boletim_atual: notaBoletimAtual,
            historico_ajustes: historicoRows,
          });
        }
      }

      // Fallback: sem plano/itens avaliativos no diário (ex.: aluno transferido com nota avulsa)
      return res.json({
        ok: true,
        modo: "DIRETO_BOLETIM",
        aluno: alunoRow,
        turma: turmaRow,
        disciplina: {
          id: discRow.id,
          nome: discRow.nome,
          abreviatura: discRow.abreviatura,
        },
        bimestre,
        ano,
        plano: null,
        itens: [],
        notas_diario: {},
        cores_diario: {},
        total_diario_calculado: null,
        nota_boletim_atual: notaBoletimAtual,
        historico_ajustes: historicoRows,
      });
    } catch (err) {
      console.error("[conselho-celula][GET] Erro:", err);
      return res.status(500).json({ ok: false, error: "Erro ao carregar dados da nota para o Conselho." });
    }
  }
);

// ---------------------------------------------------------------------------
// PUT /turmas/:turmaId/conselho-celula
// Salva atomicamente o ajuste de nota autorizado em Conselho de Classe pela Direção:
//  • Modo DIARIO_SINCRONIZADO: atualiza `notas_diario` (mantendo Diário e Agente EDUCADF
//    100% fiéis) + recalcula e grava em `notas` + registra auditoria.
//  • Modo DIRETO_BOLETIM (fallback sem plano): grava em `notas` (`editado_conselho = 1`)
//    + registra auditoria.
// Zero-Trust: exclusivo `diretor` / `vice_diretor` E exige diário bloqueado.
// ---------------------------------------------------------------------------
router.put(
  "/turmas/:turmaId/conselho-celula",
  verificarEscola,
  exigirDiretorOuViceDiario,
  async (req, res) => {
    const conn = await db.getConnection();
    let inTx = false;
    try {
      await ensureDiarioBloqueioSchema();
      const escola_id = Number(req.user.escola_id);
      const userId =
        Number(
          req.user?.usuario_id ||
            req.user?.id ||
            req.user?.userId ||
            req.user?.user_id ||
            0
        ) || null;
      const perfilUsuario = String(req.user?.perfil || "").toLowerCase().trim() || null;
      const ipOrigem =
        String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "")
          .split(",")[0]
          .trim()
          .slice(0, 64) || null;

      const turmaId = Number(req.params.turmaId);
      const {
        aluno_id,
        disciplina_id,
        bimestre,
        ano,
        notas_diario,
        cores_diario,
        nota_direta,
        observacao,
      } = req.body || {};

      const alunoId = Number(aluno_id);
      const disciplinaId = Number(disciplina_id);
      const bimNum = parseInt(bimestre, 10) || 0;
      const anoNum = parseInt(ano, 10) || new Date().getFullYear();
      const obsLimpa = observacao ? String(observacao).trim().slice(0, 255) : null;

      if (!turmaId || !alunoId || !disciplinaId || bimNum < 1 || bimNum > 4) {
        return res.status(400).json({ ok: false, error: "Parâmetros inválidos para salvar ajuste do Conselho." });
      }

      const [[turmaRow]] = await conn.query(
        `SELECT id, nome, turno FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1`,
        [turmaId, escola_id]
      );
      if (!turmaRow) {
        return res.status(404).json({ ok: false, error: "Turma não encontrada nesta escola." });
      }

      const [[alunoRow]] = await conn.query(
        `SELECT id, estudante AS nome FROM alunos WHERE id = ? AND escola_id = ? LIMIT 1`,
        [alunoId, escola_id]
      );
      if (!alunoRow) {
        return res.status(404).json({ ok: false, error: "Estudante não encontrado nesta escola." });
      }

      const [[discRow]] = await conn.query(
        `SELECT id, nome, nome_oficial, abreviatura, escola_id
           FROM disciplinas
          WHERE id = ? AND escola_id = ?
          LIMIT 1`,
        [disciplinaId, escola_id]
      );
      if (!discRow) {
        return res.status(404).json({ ok: false, error: "Disciplina não encontrada nesta escola." });
      }

      const estBloq = await resolverPlanoEBloqueioDisciplinaTurma(conn, {
        escolaId: escola_id,
        turmaId,
        disciplinaId,
        discObj: discRow,
        ano: anoNum,
        bimestre: bimNum,
      });

      if (!estBloq.bloqueado) {
        return res.status(403).json({
          ok: false,
          codigo: "DIARIO_ABERTO",
          error:
            "A edição pelo Conselho de Classe só é permitida quando o diário desta disciplina/turma estiver bloqueado.",
        });
      }

      // Resolve nome do diretor/vice para auditoria
      let usuarioNome = req.user?.nome || null;
      if (!usuarioNome && userId) {
        const [[uRow]] = await conn.query(`SELECT nome FROM usuarios WHERE id = ? LIMIT 1`, [userId]);
        usuarioNome = uRow?.nome || null;
      }

      // Resolve IDs equivalentes da disciplina e a disciplina canônica modulada na turma
      const [catalogoEscola] = await conn.query(
        `SELECT id, nome, nome_oficial, abreviatura, escola_id FROM disciplinas WHERE escola_id = ?`,
        [escola_id]
      );
      const eqDiscIds = resolverIdsEquivalentes(discRow, catalogoEscola);
      const idsEquiv = eqDiscIds.length > 0 ? eqDiscIds : [disciplinaId];

      let targetDiscId = disciplinaId;
      const [modRows] = await conn.query(
        `SELECT disciplina_id
           FROM modulacao
          WHERE escola_id = ? AND turma_id = ? AND disciplina_id IN (?)
          LIMIT 1`,
        [escola_id, turmaId, idsEquiv]
      );
      if (modRows.length > 0 && modRows[0].disciplina_id) {
        targetDiscId = Number(modRows[0].disciplina_id);
      }

      // Lê nota anterior e eventuais faltas já registradas em `notas`
      const [notasExistentes] = await conn.query(
        `SELECT id, disciplina_id, nota, faltas
           FROM notas
          WHERE escola_id = ? AND aluno_id = ? AND ano = ? AND bimestre = ?
            AND disciplina_id IN (?)
          ORDER BY (disciplina_id = ?) DESC, (nota IS NOT NULL) DESC, id DESC`,
        [escola_id, alunoId, anoNum, bimNum, idsEquiv, targetDiscId]
      );
      const notaAnterior =
        notasExistentes.length > 0 && notasExistentes[0].nota !== null && notasExistentes[0].nota !== undefined
          ? Number(notasExistentes[0].nota)
          : null;
      const faltasPreservadas =
        notasExistentes.find((n) => n.faltas !== null && n.faltas !== undefined)?.faltas ?? null;

      // Verifica se há plano com itens para operar em modo DIARIO_SINCRONIZADO
      let itensPlano = [];
      if (estBloq.plano) {
        const [iRows] = await conn.query(
          `SELECT * FROM itens_avaliacao WHERE plano_id = ? ORDER BY id ASC`,
          [estBloq.plano.id]
        );
        itensPlano = iRows || [];
      }

      let notaFinal = 0;
      let modoEfetivo = "DIRETO_BOLETIM";
      let detalheAudit = {};

      if (estBloq.plano && itensPlano.length > 0) {
        modoEfetivo = "DIARIO_SINCRONIZADO";
        if (!notas_diario || typeof notas_diario !== "object") {
          return res.status(400).json({
            ok: false,
            error: "Informe as notas das colunas avaliativas do diário.",
          });
        }

        const [ndAntigosRows] = await conn.query(
          `SELECT id, item_idx, oportunidade_idx, nota, cor
             FROM notas_diario
            WHERE plano_id = ? AND turma_id = ? AND aluno_id = ? AND escola_id = ?`,
          [estBloq.plano.id, turmaId, alunoId, escola_id]
        );
        const snapshotAntes = {};
        for (const r of ndAntigosRows) {
          snapshotAntes[`${r.item_idx}_${r.oportunidade_idx}`] = {
            nota: Number(r.nota),
            cor: r.cor || null,
          };
        }

        const valuesUpsert = [];
        const keysNovas = new Set();
        const mapaNotasNovo = {};
        const snapshotDepois = {};

        for (const [rawKey, rawVal] of Object.entries(notas_diario)) {
          if (rawVal === "" || rawVal === null || rawVal === undefined) continue;
          const parts = String(rawKey).split("_");
          if (parts.length < 2) continue;

          const itemIdx = parseInt(parts[0], 10);
          const opIdx = parseInt(parts[1], 10);
          if (Number.isNaN(itemIdx) || Number.isNaN(opIdx)) continue;
          if (itemIdx < 0 || itemIdx >= itensPlano.length) {
            return res.status(400).json({ ok: false, error: `Coluna de avaliação inválida (${itemIdx}).` });
          }

          const itemDef = itensPlano[itemIdx];
          const freq = Math.max(1, Number(itemDef.oportunidades) || 1);
          const isExtra =
            Boolean(itemDef.ponto_extra) ||
            Boolean(itemDef.eh_ponto_extra) ||
            itemDef.tipo_avaliacao === "Ponto Extra";
          const isFixo = Boolean(itemDef.fixo_direcao);
          const notaTotal = Number(itemDef.nota_total || 0);
          const maxOcorrencia = isFixo || isExtra ? notaTotal : notaTotal / freq;

          let numVal = parseFloat(String(rawVal).replace(",", "."));
          if (Number.isNaN(numVal) || numVal < 0) {
            return res.status(400).json({
              ok: false,
              error: `Valor inválido na atividade "${itemDef.atividade}".`,
            });
          }
          if (numVal > maxOcorrencia + 0.01) {
            return res.status(400).json({
              ok: false,
              error: `A nota informada em "${itemDef.atividade}" excede o máximo permitido (${maxOcorrencia
                .toFixed(2)
                .replace(".", ",")} pts).`,
            });
          }
          numVal = Math.min(maxOcorrencia, Math.max(0, Math.round(numVal * 100) / 100));

          const k = `${itemIdx}_${opIdx}`;
          const corVal = cores_diario?.[k] || null;

          valuesUpsert.push([
            escola_id,
            estBloq.plano.id,
            turmaId,
            alunoId,
            itemIdx,
            opIdx,
            numVal,
            corVal,
          ]);
          keysNovas.add(k);
          mapaNotasNovo[k] = { nota: numVal, cor: corVal };
          snapshotDepois[k] = { nota: numVal, cor: corVal };
        }

        if (keysNovas.size === 0) {
          return res.status(400).json({
            ok: false,
            error: "Preencha ao menos uma coluna de avaliação antes de salvar.",
          });
        }

        const { total } = calcularTotalDiarioAluno(itensPlano, mapaNotasNovo);
        notaFinal = Math.min(10, Math.max(0, Math.round(total * 100) / 100));

        const idsDeletarNd = ndAntigosRows
          .filter((r) => !keysNovas.has(`${r.item_idx}_${r.oportunidade_idx}`))
          .map((r) => r.id);

        detalheAudit = {
          plano_id: estBloq.plano.id,
          antes: snapshotAntes,
          depois: snapshotDepois,
        };

        await conn.beginTransaction();
        inTx = true;

        if (idsDeletarNd.length > 0) {
          await conn.query(`DELETE FROM notas_diario WHERE id IN (?)`, [idsDeletarNd]);
        }

        if (valuesUpsert.length > 0) {
          await conn.query(
            `INSERT INTO notas_diario
               (escola_id, plano_id, turma_id, aluno_id, item_idx, oportunidade_idx, nota, cor)
             VALUES ?
             ON DUPLICATE KEY UPDATE
               nota = VALUES(nota),
               cor = VALUES(cor),
               updated_at = NOW()`,
            [valuesUpsert]
          );
        }
      } else {
        // Fallback: modo DIRETO_BOLETIM (sem plano/itens avaliativos)
        if (nota_direta === "" || nota_direta === null || nota_direta === undefined) {
          return res.status(400).json({ ok: false, error: "Informe a nota final entre 0,0 e 10,0." });
        }
        const parsed = parseFloat(String(nota_direta).replace(",", "."));
        if (Number.isNaN(parsed) || parsed < 0 || parsed > 10) {
          return res.status(400).json({
            ok: false,
            error: "A nota final deve estar entre 0,0 e 10,0.",
          });
        }
        notaFinal = Math.round(parsed * 100) / 100;
        detalheAudit = { nota_direta: notaFinal };

        await conn.beginTransaction();
        inTx = true;
      }

      // Upsert consolidado na tabela `notas` preservando faltas e marcando `editado_conselho = 1`
      await conn.query(
        `INSERT INTO notas
           (escola_id, aluno_id, ano, bimestre, disciplina_id, nota, faltas, editado_conselho, data_lancamento)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW())
         ON DUPLICATE KEY UPDATE
           nota = VALUES(nota),
           faltas = COALESCE(notas.faltas, VALUES(faltas)),
           editado_conselho = 1,
           data_lancamento = NOW()`,
        [
          escola_id,
          alunoId,
          anoNum,
          bimNum,
          targetDiscId,
          notaFinal.toFixed(2),
          faltasPreservadas,
        ]
      );

      // Remove eventuais linhas duplicadas em IDs equivalentes da mesma escola no mesmo bimestre
      const idsSecundarios = idsEquiv.filter((id) => Number(id) !== Number(targetDiscId));
      if (idsSecundarios.length > 0) {
        await conn.query(
          `DELETE FROM notas
            WHERE escola_id = ? AND aluno_id = ? AND ano = ? AND bimestre = ?
              AND disciplina_id IN (?)`,
          [escola_id, alunoId, anoNum, bimNum, idsSecundarios]
        );
      }

      // Registra log de auditoria imutável do Conselho de Classe
      await conn.query(
        `INSERT INTO conselho_notas_audit_log
           (escola_id, ano_letivo, bimestre, turma_id, aluno_id, disciplina_id, plano_id,
            modo, nota_anterior, nota_nova, detalhe_json, observacao,
            usuario_id, usuario_nome, usuario_perfil, ip_origem)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          escola_id,
          anoNum,
          bimNum,
          turmaId,
          alunoId,
          targetDiscId,
          estBloq.plano?.id || null,
          modoEfetivo,
          notaAnterior !== null ? notaAnterior.toFixed(2) : null,
          notaFinal.toFixed(2),
          JSON.stringify(detalheAudit),
          obsLimpa,
          userId,
          usuarioNome,
          perfilUsuario,
          ipOrigem,
        ]
      );

      await conn.commit();
      inTx = false;

      const notaExibicao = Math.round((notaFinal + Number.EPSILON) * 10) / 10;

      return res.json({
        ok: true,
        modo: modoEfetivo,
        aluno_id: alunoId,
        disciplina_id: disciplinaId,
        nota_anterior: notaAnterior,
        nota_nova: notaExibicao,
        nota_nova_exata: notaFinal,
        message:
          modoEfetivo === "DIARIO_SINCRONIZADO"
            ? `Nota atualizada com sucesso no Diário e no Boletim (${notaExibicao.toFixed(1).replace(".", ",")}).`
            : `Nota atualizada com sucesso no Boletim (${notaExibicao.toFixed(1).replace(".", ",")}).`,
      });
    } catch (err) {
      if (inTx) {
        try {
          await conn.rollback();
        } catch {}
      }
      console.error("[conselho-celula][PUT] Erro:", err);
      return res.status(500).json({ ok: false, error: "Erro interno ao salvar ajuste de nota do Conselho." });
    } finally {
      conn.release();
    }
  }
);

export default router;
