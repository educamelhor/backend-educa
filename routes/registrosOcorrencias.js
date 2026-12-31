import express from "express";
import pool from "../db.js";

const router = express.Router();

// ============================================================================
// Helpers de Governança Multi-Rede (Portaria Conjunta SEEDF/SSP-DF nº 22/2020)
// e Conformidade com a Lei Federal nº 15.100/2025 + LBI (Lei nº 13.146/2015)
// ============================================================================

function anoLetivoPadrao() {
  const hoje = new Date();
  const mes = hoje.getMonth() + 1;
  return mes <= 1 ? hoje.getFullYear() - 1 : hoje.getFullYear();
}

function normalizarTexto(valor) {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/**
 * Detecta se o motivo/tipo da ocorrência disciplinar refere-se ao porte ou uso
 * de aparelho celular ou dispositivo eletrônico portátil pessoal (Lei nº 15.100/2025,
 * Decreto nº 12.385/2025, Resolução CNE/CEB nº 2/2025 e Resolução CEDF nº 1/2026).
 */
export function isMotivoDispositivoEletronico(motivo, tipoOcorrencia = "") {
  const texto = `${normalizarTexto(motivo)} ${normalizarTexto(tipoOcorrencia)}`.trim();
  if (!texto) return false;
  return /\b(celular|celulares|telefone|telefones|smartphone|smartphones|aparelho\s+eletronico|aparelhos\s+eletronicos|eletronico|eletronicos|dispositivo\s+eletronico|dispositivos\s+eletronicos|dispositivo\s+digital|dispositivos\s+digitais|dispositivo\s+portatil|dispositivos\s+portateis|tablet|tablets|smartwatch|relogio\s+inteligente|fone\s+de\s+ouvido|fones\s+de\s+ouvido|headphone|earphone|airpod|airpods)\b/.test(
    texto
  );
}

/**
 * Verifica se a escola autenticada pertence ao modelo Cívico-Militar (CCMDF).
 * Escolas particulares (origem='particular' ou tipo_rede='PRIVADA') e escolas
 * públicas regulares (Portaria SEEDF nº 180/2019) NUNCA acessam o catálogo
 * militar de FO/pontuação/TACE.
 */
export async function verificarNaturezaCCMDF(db, escolaId) {
  const idNum = Number(escolaId);
  if (!idNum || Number.isNaN(idNum) || idNum <= 0) {
    return { isCCMDF: false, escola: null };
  }

  const connDb = db || pool;
  let row = null;
  try {
    const [[r]] = await connDb.query(
      "SELECT id, nome, apelido, tipo, origem, tipo_rede FROM escolas WHERE id = ? LIMIT 1",
      [idNum]
    );
    row = r || null;
  } catch (err) {
    if (err?.code === "ER_BAD_FIELD_ERROR") {
      const [[rFallback]] = await connDb.query(
        "SELECT id, nome, apelido, tipo, origem FROM escolas WHERE id = ? LIMIT 1",
        [idNum]
      );
      row = rFallback || null;
    } else {
      throw err;
    }
  }

  if (!row) return { isCCMDF: false, escola: null };

  const origem = String(row.origem || "").trim().toLowerCase();
  const tipoRede = String(row.tipo_rede || "").trim().toUpperCase();
  if (origem === "particular" || tipoRede === "PRIVADA") {
    return { isCCMDF: false, escola: row };
  }

  let tiposArr = [];
  if (Array.isArray(row.tipo)) {
    tiposArr = row.tipo.map(t => String(t));
  } else if (typeof row.tipo === "string" && row.tipo.trim()) {
    try {
      const parsed = JSON.parse(row.tipo);
      tiposArr = Array.isArray(parsed) ? parsed.map(t => String(t)) : [row.tipo];
    } catch {
      tiposArr = [row.tipo];
    }
  }

  const matchTipo = tiposArr.some(t =>
    /\b(ccmdf|cpmdf|militar)\b|civico[- ]?militar/i.test(normalizarTexto(t))
  );
  const matchIdentificacao = /\b(ccmdf|cpmdf)\b/i.test(
    `${normalizarTexto(row.apelido)} ${normalizarTexto(row.nome)}`
  );

  return {
    isCCMDF: Boolean(matchTipo || matchIdentificacao),
    escola: row,
  };
}

/**
 * Consulta se um ou mais estudantes da escola possuem exceção legal ativa
 * para uso de dispositivo eletrônico/assistivo (Lei nº 15.100/2025, Art. 3º, II e III)
 * em `aee_alunos_config` (Handoff #06), preservando sigilo clínico (LGPD — sem expor CID).
 * Usa `SELECT *` em `aee_alunos_config` para compatibilidade Zero-Downtime antes e após Handoff #06.
 */
export async function consultarExcecaoLei15100Alunos(db, escolaId, alunoIdsRaw, anoLetivoParam) {
  const connDb = db || pool;
  const idEscola = Number(escolaId);
  const anoRef = Number(anoLetivoParam) || anoLetivoPadrao();

  const ids = [
    ...new Set(
      (Array.isArray(alunoIdsRaw) ? alunoIdsRaw : [alunoIdsRaw])
        .map(v => Number(v))
        .filter(v => Number.isInteger(v) && v > 0)
    ),
  ];

  if (!idEscola || ids.length === 0) return new Map();

  let alunosRows = [];
  try {
    const [rows] = await connDb.query(
      `SELECT id, codigo, estudante, atendimento_diferencial, anees
       FROM alunos
       WHERE escola_id = ? AND id IN (?)`,
      [idEscola, ids]
    );
    alunosRows = rows || [];
  } catch (err) {
    if (err?.code === "ER_BAD_FIELD_ERROR") {
      const [rowsFallback] = await connDb.query(
        `SELECT id, codigo, estudante
         FROM alunos
         WHERE escola_id = ? AND id IN (?)`,
        [idEscola, ids]
      );
      alunosRows = rowsFallback || [];
    } else {
      throw err;
    }
  }

  let cfgRows = [];
  try {
    const [rowsCfg] = await connDb.query(
      `SELECT *
       FROM aee_alunos_config
       WHERE escola_id = ? AND aluno_id IN (?)
       ORDER BY (ano_letivo = ?) DESC, ano_letivo DESC, id DESC`,
      [idEscola, ids, anoRef]
    );
    cfgRows = rowsCfg || [];
  } catch (err) {
    if (err?.code !== "ER_NO_SUCH_TABLE") {
      console.warn("[registrosOcorrencias] Aviso ao consultar aee_alunos_config:", err.message);
    }
  }

  // Seleciona a configuração mais recente/ativa por aluno_id
  const cfgPorAluno = new Map();
  for (const cfg of cfgRows) {
    const aid = Number(cfg.aluno_id);
    if (!cfgPorAluno.has(aid)) {
      cfgPorAluno.set(aid, cfg);
    }
  }

  const resultado = new Map();
  for (const al of alunosRows) {
    const aid = Number(al.id);
    const cfg = cfgPorAluno.get(aid) || null;
    const cfgAtivo = cfg ? String(cfg.status || "ativo").toLowerCase() !== "inativo" : false;

    const flagColunaHandoff06 =
      cfgAtivo &&
      (Number(cfg?.autoriza_dispositivo_assistivo_lei_15100) === 1 ||
        cfg?.autoriza_dispositivo_assistivo_lei_15100 === true);

    const possuiAcompanhamentoAee = Boolean(
      cfgAtivo ||
      Number(al?.atendimento_diferencial) === 1 ||
      (al?.anees && String(al.anees).trim() !== "")
    );

    const finalidadeRaw =
      cfg?.finalidade_dispositivo_lei_15100 ||
      cfg?.justificativa_dispositivo_lei_15100 ||
      cfg?.observacoes_lei_15100 ||
      null;

    resultado.set(aid, {
      aluno_id: aid,
      aluno_nome: al.estudante || "",
      aluno_codigo: al.codigo != null ? String(al.codigo) : "",
      autoriza_dispositivo_assistivo_lei_15100: Boolean(flagColunaHandoff06),
      possui_acompanhamento_aee: possuiAcompanhamentoAee,
      tipo_atendimento: cfgAtivo ? cfg?.tipo_atendimento || "Sala de Recursos (AEE)" : null,
      finalidade_autorizada: flagColunaHandoff06
        ? String(
            finalidadeRaw ||
              "Acessibilidade, inclusão (AEE) ou monitoramento/atendimento a condição de saúde (Art. 3º, II e III, Lei nº 15.100/2025)"
          )
        : null,
      base_legal:
        "Lei Federal nº 15.100/2025 (Art. 3º, II e III), Decreto nº 12.385/2025, Resolução CNE/CEB nº 2/2025, Resolução CEDF nº 1/2026 e Lei nº 13.146/2015 — LBI (Art. 88)",
    });
  }

  return resultado;
}

// ============================================================================
// GET /api/registros-ocorrencias
// Lista o catálogo de ocorrências disciplinares EXCLUSIVAMENTE para escolas CCMDF
// (Portaria Conjunta SEEDF/SSP-DF nº 22/2020 — bloqueado para escolas regulares e privadas)
// ============================================================================
router.get("/", async (req, res) => {
  try {
    const db = req.db || pool;
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) {
      return res.status(400).json({ error: "Escola não identificada." });
    }

    const { isCCMDF } = await verificarNaturezaCCMDF(db, escola_id);
    if (!isCCMDF) {
      return res.status(403).json({
        ok: false,
        code: "CCMDF_ONLY",
        error:
          "O catálogo de medidas e pontuação comportamental (FO/TACE) é exclusivo das unidades escolares Cívico-Militares (Portaria Conjunta SEEDF/SSP-DF nº 22/2020).",
      });
    }

    const [rows] = await db.query(
      `SELECT id, medida_disciplinar, tipo_ocorrencia, descricao_ocorrencia, pontos, ativo 
       FROM registros_ocorrencias 
       WHERE COALESCE(tipo_ocorrencia, '') NOT IN ('BONUS_MEDIA', 'MERITO')
       ORDER BY ativo DESC, medida_disciplinar ASC, tipo_ocorrencia ASC, descricao_ocorrencia ASC`
    );

    const enriquecidos = (rows || []).map(r => ({
      ...r,
      requer_verificacao_lei_15100: isMotivoDispositivoEletronico(
        r.descricao_ocorrencia,
        r.tipo_ocorrencia
      ),
    }));

    res.json(enriquecidos);
  } catch (err) {
    console.error("Erro ao listar registros de ocorrências:", err);
    res.status(500).json({ error: "Erro interno." });
  }
});

// ============================================================================
// GET /api/registros-ocorrencias/verificar-lei-15100/:alunoId
// Consulta individual de exceção legal (Lei nº 15.100/2025 + LBI Art. 88)
// ============================================================================
router.get("/verificar-lei-15100/:alunoId", async (req, res) => {
  try {
    const db = req.db || pool;
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) {
      return res.status(400).json({ error: "Escola não identificada." });
    }

    const { isCCMDF } = await verificarNaturezaCCMDF(db, escola_id);
    if (!isCCMDF) {
      return res.status(403).json({
        ok: false,
        code: "CCMDF_ONLY",
        error: "Recurso restrito às unidades escolares Cívico-Militares (CCMDF).",
      });
    }

    const alunoId = Number(req.params.alunoId);
    if (!Number.isInteger(alunoId) || alunoId <= 0) {
      return res.status(400).json({ error: "Identificador de estudante inválido." });
    }

    const motivo = String(req.query.motivo || "");
    const mapa = await consultarExcecaoLei15100Alunos(
      db,
      escola_id,
      [alunoId],
      req.query.ano_letivo
    );
    const info = mapa.get(alunoId);

    if (!info) {
      return res.status(404).json({ error: "Estudante não encontrado nesta unidade escolar." });
    }

    return res.json({
      ok: true,
      motivo_dispositivo_eletronico: motivo ? isMotivoDispositivoEletronico(motivo) : true,
      ...info,
    });
  } catch (err) {
    console.error("Erro ao verificar exceção Lei 15.100/2025:", err);
    return res.status(500).json({ error: "Erro interno ao verificar proteção legal do estudante." });
  }
});

// ============================================================================
// POST /api/registros-ocorrencias/verificar-lei-15100
// Consulta em lote (F.O. Coletivo) de exceção legal (Lei nº 15.100/2025 + LBI Art. 88)
// Body: { aluno_ids: number[], motivo?: string, ano_letivo?: number }
// ============================================================================
router.post("/verificar-lei-15100", async (req, res) => {
  try {
    const db = req.db || pool;
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) {
      return res.status(400).json({ error: "Escola não identificada." });
    }

    const { isCCMDF } = await verificarNaturezaCCMDF(db, escola_id);
    if (!isCCMDF) {
      return res.status(403).json({
        ok: false,
        code: "CCMDF_ONLY",
        error: "Recurso restrito às unidades escolares Cívico-Militares (CCMDF).",
      });
    }

    const alunoIds = Array.isArray(req.body?.aluno_ids) ? req.body.aluno_ids : [];
    const motivo = String(req.body?.motivo || "");
    const mapa = await consultarExcecaoLei15100Alunos(
      db,
      escola_id,
      alunoIds,
      req.body?.ano_letivo
    );

    const alunos = [...mapa.values()];
    const protegidos = alunos.filter(a => a.autoriza_dispositivo_assistivo_lei_15100);

    return res.json({
      ok: true,
      motivo_dispositivo_eletronico: motivo ? isMotivoDispositivoEletronico(motivo) : true,
      total_verificados: alunos.length,
      total_protegidos_lei_15100: protegidos.length,
      alunos,
    });
  } catch (err) {
    console.error("Erro ao verificar exceção Lei 15.100/2025 em lote:", err);
    return res.status(500).json({ error: "Erro interno ao verificar proteção legal do lote." });
  }
});


// ============================================================================
// GET /api/registros-ocorrencias/militares
// Lista apenas os usuários com perfil militar/disciplinar da escola
// ============================================================================
router.get("/militares", async (req, res) => {
  try {
    const db = req.db || pool;
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) return res.status(400).json({ error: "Escola não identificada." });

    const { isCCMDF } = await verificarNaturezaCCMDF(db, escola_id);
    if (!isCCMDF) {
      return res.status(403).json({
        ok: false,
        code: "CCMDF_ONLY",
        error: "Listagem de equipe militar restrita às unidades escolares Cívico-Militares (CCMDF).",
      });
    }

    const [rows] = await db.query(
      `SELECT DISTINCT u.id, u.nome
       FROM usuarios u
       WHERE u.escola_id = ?
         AND (
           LOWER(u.perfil) IN (
             'disciplinar',
             'diretor_disciplinar',
             'militar',
             'comandante',
             'subcomandante',
             'supervisor_disciplinar',
             'monitor_disciplinar',
             'monitor'
           )
           OR u.perfil LIKE '%militar%'
           OR u.perfil LIKE '%disciplinar%'
         )
         AND u.nome IS NOT NULL AND TRIM(u.nome) != ''
       ORDER BY u.nome ASC`,
      [escola_id]
    );
    res.json(rows);
  } catch (err) {
    console.error("Erro ao listar militares:", err);
    res.status(500).json({ error: "Erro interno." });
  }
});

// ============================================================================
// GET /api/registros-ocorrencias/historico
// Histórico completo de ocorrências disciplinares da escola
// Filtros: status, turma, turno, aluno_nome, data_inicio, data_fim, tipo_ocorrencia
// ============================================================================
router.get("/historico", async (req, res) => {
  try {
    const db = req.db || pool;
    const escola_id = req.escola_id ?? req.user?.escola_id;
    if (!escola_id) return res.status(400).json({ error: "Escola não identificada." });

    const { isCCMDF } = await verificarNaturezaCCMDF(db, escola_id);
    if (!isCCMDF) {
      return res.status(403).json({
        ok: false,
        code: "CCMDF_ONLY",
        error: "Histórico de ocorrências cívico-militares restrito às unidades CCMDF.",
      });
    }
    const {
      status,
      turma_id,
      turno,
      aluno_nome,
      data_inicio,
      data_fim,
      tipo_ocorrencia,
      medida_disciplinar,
      convocar_responsavel,
      militar_id,
      page = 1,
      limit = 50,
    } = req.query;

    let where = "WHERE o.escola_id = ?";
    const params = [escola_id];

    if (status) {
      where += " AND o.status = ?";
      params.push(status);
    }
    if (turma_id) {
      where += " AND a.turma_id = ?";
      params.push(turma_id);
    }
    if (turno) {
      where += " AND t.turno = ?";
      params.push(turno);
    }
    if (aluno_nome) {
      where += " AND a.estudante LIKE ?";
      params.push(`%${aluno_nome}%`);
    }
    if (data_inicio) {
      where += " AND o.data_ocorrencia >= ?";
      params.push(data_inicio);
    }
    if (data_fim) {
      where += " AND o.data_ocorrencia <= ?";
      params.push(data_fim);
    }
    if (tipo_ocorrencia) {
      where += " AND o.tipo_ocorrencia = ?";
      params.push(tipo_ocorrencia);
    }
    if (medida_disciplinar) {
      where += " AND r.medida_disciplinar = ?";
      params.push(medida_disciplinar);
    }
    if (militar_id) {
      where += " AND (o.usuario_registro_id = ? OR o.usuario_finalizacao_id = ?)";
      params.push(militar_id, militar_id);
    }

    // Contagem total para paginação
    const [countRows] = await req.db.query(
      `SELECT COUNT(*) AS total
       FROM ocorrencias_disciplinares o
       JOIN alunos a ON a.id = o.aluno_id AND a.escola_id = o.escola_id
       LEFT JOIN turmas t ON t.id = a.turma_id
       LEFT JOIN registros_ocorrencias r ON r.descricao_ocorrencia = o.motivo
       ${where}`,
      params
    );
    const total = countRows[0]?.total || 0;

    // Dados paginados
    const offset = (Number(page) - 1) * Number(limit);
    const [rows] = await req.db.query(
      `SELECT
         o.id,
         o.aluno_id,
         o.data_ocorrencia,
         o.motivo,
         o.tipo_ocorrencia,
         o.descricao,
         o.convocar_responsavel,
         o.data_comparecimento_responsavel,
         o.status,
         o.criado_em,
         o.dias_suspensao,
         ANY_VALUE(a.estudante)                             AS aluno_nome,
         ANY_VALUE(a.codigo)                               AS aluno_codigo,
         ANY_VALUE(t.nome)                                 AS turma_nome,
         ANY_VALUE(t.turno)                                AS turma_turno,
         ANY_VALUE(COALESCE(r.medida_disciplinar, o.tipo_ocorrencia)) AS medida_disciplinar,
         ANY_VALUE(COALESCE(r.pontos, 0))                  AS pontos,
         ANY_VALUE(resp.nome)                              AS responsavel_nome,
         ANY_VALUE(resp.telefone_celular)                  AS responsavel_telefone,
         ANY_VALUE(u.nome)                                 AS registrado_por
       FROM ocorrencias_disciplinares o
       JOIN alunos a ON a.id = o.aluno_id AND a.escola_id = o.escola_id
       LEFT JOIN turmas t ON t.id = a.turma_id
       LEFT JOIN registros_ocorrencias r
         ON r.descricao_ocorrencia = o.motivo
       LEFT JOIN responsaveis_alunos ra ON ra.aluno_id = o.aluno_id AND ra.escola_id = o.escola_id AND ra.ativo = 1
       LEFT JOIN responsaveis resp ON resp.id = ra.responsavel_id
       LEFT JOIN usuarios u ON u.id = o.usuario_registro_id
       ${where}
       GROUP BY o.id, o.aluno_id, o.data_ocorrencia, o.motivo, o.tipo_ocorrencia,
                o.descricao, o.convocar_responsavel, o.data_comparecimento_responsavel,
                o.status, o.criado_em, o.dias_suspensao
       ORDER BY o.criado_em DESC
       LIMIT ? OFFSET ?`,
      [...params, Number(limit), offset]
    );

    // KPIs (totais por status)
    const [kpis] = await req.db.query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN o.status = 'REGISTRADA' THEN 1 ELSE 0 END) AS registradas,
         SUM(CASE WHEN o.status = 'FINALIZADA' THEN 1 ELSE 0 END) AS finalizadas,
         SUM(CASE WHEN o.status = 'CANCELADA' THEN 1 ELSE 0 END) AS canceladas,
         SUM(CASE WHEN o.convocar_responsavel = 1 AND o.data_comparecimento_responsavel IS NULL AND o.status != 'CANCELADA' THEN 1 ELSE 0 END) AS aguardando_responsavel
       FROM ocorrencias_disciplinares o
       JOIN alunos a ON a.id = o.aluno_id AND a.escola_id = o.escola_id
       LEFT JOIN turmas t ON t.id = a.turma_id
       WHERE o.escola_id = ?`,
      [escola_id]
    );

    res.json({
      registros: rows,
      kpis: kpis[0] || {},
      paginacao: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
  } catch (err) {
    console.error("Erro ao listar histórico disciplinar:", err);
    res.status(500).json({ error: "Erro interno." });
  }
});

// ============================================================================
// POST /api/registros-ocorrencias
// DESABILITADO no EDUCA.MELHOR_escola
// Será reabilitado futuramente no EDUCA.MELHOR_ceo
// ============================================================================
// router.post("/", async (req, res) => {
//   const { 
//     medida_disciplinar, 
//     tipo_ocorrencia, 
//     descricao_ocorrencia, 
//     pontos = 0, 
//     ativo = true 
//   } = req.body;
//   
//   if (!medida_disciplinar || !tipo_ocorrencia || !descricao_ocorrencia) {
//     return res.status(400).json({ error: "Medida Disciplinar, Tipo de Ocorrência e Descrição são obrigatórios." });
//   }
// 
//   try {
//     const [result] = await req.db.query(
//       `INSERT INTO registros_ocorrencias (medida_disciplinar, tipo_ocorrencia, descricao_ocorrencia, pontos, ativo) 
//        VALUES (?, ?, ?, ?, ?)`,
//       [medida_disciplinar.trim(), tipo_ocorrencia.trim(), descricao_ocorrencia.trim(), pontos, ativo]
//     );
//     res.status(201).json({ 
//       id: result.insertId, 
//       medida_disciplinar, 
//       tipo_ocorrencia, 
//       descricao_ocorrencia, 
//       pontos, 
//       ativo 
//     });
//   } catch (err) {
//     if (err.code === "ER_DUP_ENTRY") {
//         return res.status(400).json({ error: "Essa descrição de ocorrência já está cadastrada." });
//     }
//     console.error("Erro ao criar registro de ocorrência:", err);
//     res.status(500).json({ error: "Erro interno." });
//   }
// });

// ============================================================================
// PUT /api/registros-ocorrencias/:id
// DESABILITADO no EDUCA.MELHOR_escola
// Será reabilitado futuramente no EDUCA.MELHOR_ceo
// ============================================================================
// router.put("/:id", async (req, res) => {
//   const { id } = req.params;
//   const { medida_disciplinar, tipo_ocorrencia, descricao_ocorrencia, pontos, ativo } = req.body;
// 
//   try {
//     const fields = [];
//     const values = [];
// 
//     if (medida_disciplinar !== undefined) {
//         fields.push("medida_disciplinar = ?");
//         values.push(medida_disciplinar.trim());
//     }
//     if (tipo_ocorrencia !== undefined) {
//         fields.push("tipo_ocorrencia = ?");
//         values.push(tipo_ocorrencia.trim());
//     }
//     if (descricao_ocorrencia !== undefined) {
//         fields.push("descricao_ocorrencia = ?");
//         values.push(descricao_ocorrencia.trim());
//     }
//     if (pontos !== undefined) {
//         fields.push("pontos = ?");
//         values.push(pontos);
//     }
//     if (ativo !== undefined) {
//         fields.push("ativo = ?");
//         values.push(ativo);
//     }
//     
//     if (fields.length === 0) return res.status(400).json({ error: "Sem dados para atualizar." });
// 
//     values.push(id);
// 
//     const [result] = await req.db.query(
//       `UPDATE registros_ocorrencias SET ${fields.join(", ")} WHERE id = ?`,
//       values
//     );
//     
//     if (result.affectedRows === 0) return res.status(404).json({ error: "Registro não encontrado." });
// 
//     res.json({ success: true });
//   } catch (err) {
//     if (err.code === "ER_DUP_ENTRY") {
//         return res.status(400).json({ error: "Essa descrição de ocorrência já está cadastrada." });
//     }
//     console.error("Erro ao atualizar registro de ocorrência:", err);
//     res.status(500).json({ error: "Erro interno." });
//   }
// });

// ============================================================================
// DELETE /api/registros-ocorrencias/:id
// DESABILITADO no EDUCA.MELHOR_escola
// Será reabilitado futuramente no EDUCA.MELHOR_ceo
// ============================================================================
// router.delete("/:id", async (req, res) => {
//   const { id } = req.params;
// 
//   try {
//     const [result] = await req.db.query(
//       `DELETE FROM registros_ocorrencias WHERE id = ?`,
//       [id]
//     );
//     if (result.affectedRows === 0) return res.status(404).json({ error: "Não encontrado." });
//     res.json({ success: true });
//   } catch (err) {
//     console.error("Erro ao excluir registro de ocorrência:", err);
//     res.status(500).json({ error: "Erro ao excluir. O registro pode estar em uso." });
//   }
// });

export default router;
