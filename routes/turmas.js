// src/routes/turmas.js
import express from "express";
import pool from "../db.js";
import { resolverEtapaIdESerieOrdem } from "../services/onda1Fundacao2027Service.js";
import { validarLimiteTurmasStandalone } from "../services/escolaHorariosSchemaService.js";
import {
  resolverPoliticaSecretariaEscola,
  avaliarRegimeTurmaPorPolitica,
} from "../services/politicaSecretariaService.js";
import { reconciliarCargasEModulacaoAnuais } from "../utils/reconciliarCargasAnuaisHelper.js";

const router = express.Router();

/**
 * Normaliza chave de turma para comparação anti-duplicidade dentro de (escola_id, ano, turno).
 */
export function normalizarChaveTurmaComparacao(str = "") {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

/**
 * Extrai de forma inteligente o prefixo base do lote sem duplicar a letra final
 * caso o usuário tenha digitado "8º ANO A" em vez de "8º ANO" (preservando algarismos
 * romanos de séries como "INFANTIL I", "1º SEGMENTO", etc.).
 */
export function extrairPrefixoBaseTurmaLote(nomeBruto = "", serieBruta = "") {
  const raw = String(nomeBruto || "").replace(/\s+/g, " ").trim().toUpperCase();
  const ser = String(serieBruta || "").replace(/\s+/g, " ").trim().toUpperCase();

  if (!raw) {
    return { prefixo: ser, letraDetectada: null };
  }

  // Caso 1: começa exatamente com a série selecionada seguida de letra única A-Z (ex.: "8º ANO A", "INFANTIL I - B")
  if (ser) {
    const serNorm = normalizarChaveTurmaComparacao(ser);
    const mComSerie = raw.match(/^(.+?)[\s\-–]+([A-Z])$/);
    if (mComSerie && normalizarChaveTurmaComparacao(mComSerie[1]) === serNorm) {
      return { prefixo: mComSerie[1].trim(), letraDetectada: mComSerie[2] };
    }
  }

  // Caso 2: padrão clássico escolar ("8º ANO A", "1ª SÉRIE C", "2º PERÍODO B", "INFANTIL II A", "TURMA A")
  const mPadrao = raw.match(
    /^(.+?(?:\bANO|\bS[EÉ]RIE|\bPER[IÍ]ODO|\bSEGMENTO|\bETAPA|\bINFANTIL\s+(?:I{1,3}|IV|V)|\bTURMA\s*\d*))[\s\-–]+([A-Z])$/i
  );
  if (mPadrao) {
    return { prefixo: mPadrao[1].trim(), letraDetectada: mPadrao[2].toUpperCase() };
  }

  // Caso 3: 2+ palavras terminando em letra única A-Z, exceto algarismos romanos de etapa ("INFANTIL I", "ETAPA V")
  const mGenerico = raw.match(/^(.+?)[\s\-–]+([A-Z])$/);
  if (mGenerico) {
    const base = mGenerico[1].trim();
    const letra = mGenerico[2].toUpperCase();
    const ehRomanoDeSerie =
      (letra === "I" || letra === "V") &&
      /\b(?:INFANTIL|MATERNAL|BERCARIO|BERÇÁRIO|SEGMENTO|ETAPA|CICLO|MODULO|MÓDULO)$/i.test(base);
    if (!ehRomanoDeSerie) {
      return { prefixo: base, letraDetectada: letra };
    }
  }

  return { prefixo: raw, letraDetectada: null };
}

/**
 * Gera e valida a sequência determinística de nomes de turmas em lote (A..Z).
 */
export function gerarNomesLoteTurmas({
  nomeBase = "",
  serie = "",
  letraInicial = "A",
  quantidade = 1,
} = {}) {
  const { prefixo } = extrairPrefixoBaseTurmaLote(nomeBase, serie);
  if (!prefixo) {
    return { ok: false, error: "Informe o nome base ou selecione a série da turma." };
  }

  const letra = String(letraInicial || "").trim().toUpperCase();
  if (!/^[A-Z]$/.test(letra)) {
    return { ok: false, error: "A letra inicial deve ser uma letra válida de A até Z." };
  }

  const qtd = Number(quantidade);
  if (!Number.isInteger(qtd) || qtd < 1) {
    return { ok: false, error: "A quantidade de turmas deve ser um número inteiro maior ou igual a 1." };
  }

  const codigoInicial = letra.charCodeAt(0);
  const maxPermitido = 90 - codigoInicial + 1; // 'Z' = 90
  if (qtd > maxPermitido) {
    const letraFinalMax = "Z";
    return {
      ok: false,
      error: `Começando pela letra ${letra}, é possível criar no máximo ${maxPermitido} turma(s) (de ${letra} até ${letraFinalMax}).`,
    };
  }

  const nomes = [];
  for (let i = 0; i < qtd; i++) {
    const letraAtual = String.fromCharCode(codigoInicial + i);
    nomes.push(`${prefixo} ${letraAtual}`);
  }

  return {
    ok: true,
    prefixo,
    letraInicial: letra,
    letraFinal: String.fromCharCode(codigoInicial + qtd - 1),
    quantidade: qtd,
    nomes,
  };
}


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
        t.nome,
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
 * CONSULTAR POLÍTICA DE REGIME POR ANO LETIVO
 * GET /api/turmas/politica?ano=2027
 * ================================
 */
router.get("/politica", verificarEscola, async (req, res) => {
  try {
    const { escola_id } = req.user;
    const ano = req.query.ano || new Date().getFullYear();
    const politica = await resolverPoliticaSecretariaEscola(pool, escola_id, ano);
    return res.status(200).json({ ok: true, politica });
  } catch (err) {
    console.error("Erro ao consultar política de turmas:", err);
    return res.status(500).json({ ok: false, error: "Não foi possível consultar a política de regime." });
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

    const checkPorte = await validarLimiteTurmasStandalone(pool, escola_id, 1, ano);
    if (!checkPorte.ok) {
      return res.status(checkPorte.status || 402).json({
        ok: false,
        code: checkPorte.code,
        error: checkPorte.message,
        message: checkPorte.message,
      });
    }

    const regimeSolicitado = ['anual', 'semestral'].includes(String(regime || '').toLowerCase())
      ? String(regime).toLowerCase()
      : 'anual';
    const politica = await resolverPoliticaSecretariaEscola(pool, escola_id, ano);
    const avalRegime = avaliarRegimeTurmaPorPolitica({
      politica,
      turmaInput: { etapa, serie, nome },
      regimeSolicitado,
    });
    const regimeValido = avalRegime.regime_efetivo;

    const { etapa_id: etapaIdCanon, serie_ordem: serieOrdemCanon } = await resolverEtapaIdESerieOrdem(
      pool,
      escola_id,
      { etapa, etapa_id, serie, nome }
    );

    const [result] = await pool.query(
      "INSERT INTO turmas (nome, etapa, etapa_id, ano, serie, serie_ordem, turno, regime, escola_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [nome, etapa, etapaIdCanon, ano, serie, serieOrdemCanon, turno, regimeValido, escola_id]
    );
    return res.status(201).json({
      id: result.insertId,
      etapa_id: etapaIdCanon,
      serie_ordem: serieOrdemCanon,
      regime: regimeValido,
      regime_ajustado_por_politica: avalRegime.ajustado_por_politica,
      motivo_politica: avalRegime.motivo_politica,
    });
  } catch (err) {
    console.error("Erro ao criar turma:", err);
    return res.status(500).json({ error: "Não foi possível criar a turma" });
  }
});

/**
 * ================================
 * CRIAR TURMAS EM LOTE (Transacional + Anti-Duplicidade)
 * POST /api/turmas/lote
 * ================================
 */
router.post("/lote", verificarEscola, async (req, res) => {
  const {
    nome = "",
    prefixo = "",
    letra_inicial = "A",
    quantidade = 1,
    etapa = "",
    etapa_id = null,
    ano = "",
    serie = "",
    turno = "",
    regime = "anual",
  } = req.body || {};
  const { escola_id } = req.user;

  const etapaLimpa = String(etapa || "").trim().toUpperCase();
  const turnoLimpo = String(turno || "").trim().toUpperCase();
  const serieLimpa = String(serie || "").trim().toUpperCase();
  const anoLimpo = String(ano || "").trim();
  const regimeValido = ["anual", "semestral"].includes(String(regime || "").toLowerCase())
    ? String(regime).toLowerCase()
    : "anual";

  if (!etapaLimpa || !turnoLimpo || !serieLimpa || !anoLimpo) {
    return res.status(400).json({
      ok: false,
      error: "Etapa, turno, ano letivo e série são obrigatórios para criação em lote.",
    });
  }

  const planoLote = gerarNomesLoteTurmas({
    nomeBase: prefixo || nome,
    serie: serieLimpa,
    letraInicial: letra_inicial,
    quantidade,
  });

  if (!planoLote.ok) {
    return res.status(400).json({ ok: false, error: planoLote.error });
  }

  let conn = null;
  let inTransaction = false;
  try {
    conn = await pool.getConnection();
    const politica = await resolverPoliticaSecretariaEscola(conn, escola_id, anoLimpo);
    const avalRegime = avaliarRegimeTurmaPorPolitica({
      politica,
      turmaInput: { etapa: etapaLimpa, serie: serieLimpa, nome: planoLote.nomes[0] },
      regimeSolicitado: regimeValido,
    });
    const regimeEfetivoLote = avalRegime.regime_efetivo;

    await conn.beginTransaction();
    inTransaction = true;

    // Consulta turmas já existentes na escola no mesmo ano letivo e turno
    const [existentesRows] = await conn.query(
      "SELECT id, nome FROM turmas WHERE escola_id = ? AND CAST(ano AS CHAR) = ? AND UPPER(TRIM(turno)) = ?",
      [escola_id, anoLimpo, turnoLimpo]
    );
    const mapaExistentes = new Map();
    for (const row of existentesRows || []) {
      mapaExistentes.set(normalizarChaveTurmaComparacao(row.nome), row);
    }

    const novasNomesCount = planoLote.nomes.filter(
      (n) => !mapaExistentes.has(normalizarChaveTurmaComparacao(n))
    ).length;

    if (novasNomesCount > 0) {
      const checkPorteLote = await validarLimiteTurmasStandalone(
        conn,
        escola_id,
        novasNomesCount,
        anoLimpo
      );
      if (!checkPorteLote.ok) {
        await conn.rollback();
        inTransaction = false;
        return res.status(checkPorteLote.status || 402).json({
          ok: false,
          code: checkPorteLote.code,
          error: checkPorteLote.message,
          message: checkPorteLote.message,
        });
      }
    }

    const { etapa_id: etapaIdCanon, serie_ordem: serieOrdemCanon } = await resolverEtapaIdESerieOrdem(
      conn,
      escola_id,
      { etapa: etapaLimpa, etapa_id, serie: serieLimpa, nome: planoLote.nomes[0] }
    );

    const criadas = [];
    const ignoradas = [];

    for (const nomeTurma of planoLote.nomes) {
      const chave = normalizarChaveTurmaComparacao(nomeTurma);
      if (mapaExistentes.has(chave)) {
        const ex = mapaExistentes.get(chave);
        ignoradas.push({ id: ex.id, nome: ex.nome });
        continue;
      }

      const [ins] = await conn.query(
        "INSERT INTO turmas (nome, etapa, etapa_id, ano, serie, serie_ordem, turno, regime, escola_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          nomeTurma,
          etapaLimpa,
          etapaIdCanon,
          anoLimpo,
          serieLimpa,
          serieOrdemCanon,
          turnoLimpo,
          regimeEfetivoLote,
          escola_id,
        ]
      );
      criadas.push({ id: ins.insertId, nome: nomeTurma, regime: regimeEfetivoLote });
      mapaExistentes.set(chave, { id: ins.insertId, nome: nomeTurma });
    }

    await conn.commit();
    inTransaction = false;

    if (criadas.length === 0) {
      return res.status(409).json({
        ok: false,
        error: "Todas as turmas deste intervalo já estão cadastradas neste ano letivo e turno.",
        totalSolicitado: planoLote.quantidade,
        totalCriadas: 0,
        totalIgnoradas: ignoradas.length,
        criadas: [],
        ignoradas,
      });
    }

    return res.status(201).json({
      ok: true,
      message: `${criadas.length} turma(s) criada(s) com sucesso (${criadas[0].nome} até ${criadas[criadas.length - 1].nome}).`,
      prefixo: planoLote.prefixo,
      letraInicial: planoLote.letraInicial,
      letraFinal: planoLote.letraFinal,
      totalSolicitado: planoLote.quantidade,
      totalCriadas: criadas.length,
      totalIgnoradas: ignoradas.length,
      etapa_id: etapaIdCanon,
      serie_ordem: serieOrdemCanon,
      regime: regimeEfetivoLote,
      regime_ajustado_por_politica: avalRegime.ajustado_por_politica,
      motivo_politica: avalRegime.motivo_politica,
      criadas,
      ignoradas,
    });
  } catch (err) {
    if (conn && inTransaction) {
      await conn.rollback().catch(() => {});
    }
    console.error("Erro ao criar turmas em lote:", err);
    return res.status(500).json({
      ok: false,
      error: "Não foi possível criar o lote de turmas. Nenhuma alteração parcial foi gravada.",
    });
  } finally {
    if (conn) {
      conn.release();
    }
  }
});






/**
 * ================================
 * EDITAR TURMA (somente da escola)
 * PUT /api/turmas/:id
 * ================================
 */
router.put("/:id", verificarEscola, async (req, res) => {
  let conn = null;
  let inTransaction = false;
  try {
    const { id } = req.params;
    const { nome, etapa, etapa_id = null, ano, serie, turno, regime } = req.body;
    const { escola_id } = req.user;

    conn = await pool.getConnection();
    const [[turmaAnterior]] = await conn.query(
      "SELECT id, COALESCE(regime, 'anual') AS regime FROM turmas WHERE id = ? AND escola_id = ? LIMIT 1",
      [id, escola_id]
    );
    if (!turmaAnterior) {
      return res.status(404).json({ error: "Turma não encontrada ou não pertence à sua escola" });
    }

    const regimeSolicitado = ['anual', 'semestral'].includes(String(regime || '').toLowerCase())
      ? String(regime).toLowerCase()
      : 'anual';
    const politica = await resolverPoliticaSecretariaEscola(conn, escola_id, ano);
    const avalRegime = avaliarRegimeTurmaPorPolitica({
      politica,
      turmaInput: { etapa, serie, nome },
      regimeSolicitado,
    });
    const regimeValido = avalRegime.regime_efetivo;

    const { etapa_id: etapaIdCanon, serie_ordem: serieOrdemCanon } = await resolverEtapaIdESerieOrdem(
      conn,
      escola_id,
      { etapa, etapa_id, serie, nome }
    );

    await conn.beginTransaction();
    inTransaction = true;

    await conn.query(
      "UPDATE turmas SET nome=?, etapa=?, etapa_id=?, ano=?, serie=?, serie_ordem=?, turno=?, regime=? WHERE id=? AND escola_id=?",
      [nome, etapa, etapaIdCanon, ano, serie, serieOrdemCanon, turno, regimeValido, id, escola_id]
    );

    // Se a turma transitou de semestral -> anual, unifica componentes exclusivos do 2º semestre no 1º semestre
    let cargasUnificadasSem2 = 0;
    if (String(turmaAnterior.regime).toLowerCase() === "semestral" && regimeValido === "anual") {
      const [sem2Rows] = await conn.query(
        "SELECT disciplina_id, carga FROM turma_cargas WHERE escola_id = ? AND turma_id = ? AND semestre = 2",
        [escola_id, id]
      );
      if ((sem2Rows || []).length > 0) {
        const [sem1Rows] = await conn.query(
          "SELECT disciplina_id FROM turma_cargas WHERE escola_id = ? AND turma_id = ? AND (semestre IN (0, 1) OR semestre IS NULL)",
          [escola_id, id]
        );
        const setSem1 = new Set((sem1Rows || []).map((r) => Number(r.disciplina_id)));
        const paraInserir = [];
        for (const r2 of sem2Rows) {
          const did = Number(r2.disciplina_id);
          if (did && !setSem1.has(did)) {
            setSem1.add(did);
            paraInserir.push([escola_id, Number(id), did, 1, Math.max(1, Number(r2.carga) || 1)]);
          }
        }
        if (paraInserir.length > 0) {
          await conn.query(
            "INSERT INTO turma_cargas (escola_id, turma_id, disciplina_id, semestre, carga) VALUES ?",
            [paraInserir]
          );
          cargasUnificadasSem2 = paraInserir.length;
        }
        await conn.query(
          "DELETE FROM turma_cargas WHERE escola_id = ? AND turma_id = ? AND semestre = 2",
          [escola_id, id]
        );
      }
      await reconciliarCargasEModulacaoAnuais(conn, escola_id, { force: true });
    }

    await conn.commit();
    inTransaction = false;

    // Sincroniza rótulo de turma/turno em planos_avaliacao vinculados por chave canônica turma_id
    await pool
      .query(
        "UPDATE planos_avaliacao SET turmas = ?, turno = ? WHERE escola_id = ? AND turma_id = ?",
        [nome, turno, escola_id, id]
      )
      .catch(() => {});

    return res.status(200).json({
      message: "Turma atualizada com sucesso",
      etapa_id: etapaIdCanon,
      serie_ordem: serieOrdemCanon,
      regime: regimeValido,
      regime_ajustado_por_politica: avalRegime.ajustado_por_politica,
      motivo_politica: avalRegime.motivo_politica,
      cargas_unificadas_de_semestre2: cargasUnificadasSem2,
    });
  } catch (err) {
    if (conn && inTransaction) {
      await conn.rollback().catch(() => {});
    }
    console.error("Erro ao atualizar turma:", err);
    return res.status(500).json({ error: "Não foi possível atualizar a turma" });
  } finally {
    if (conn) {
      conn.release();
    }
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

