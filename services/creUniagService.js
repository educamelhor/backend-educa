// services/creUniagService.js
// ============================================================================
// UNIAG (CRE / SEEDF) — Equipe de Servidores, Carteira de Escolas e Trilha de Auditoria
//
//   - cre_uniag_carteira                    : 1 escola = 1 responsável ativo (garantido por UNIQUE)
//   - financeiro_pdaf_prestacoes_historico  : histórico imutável de toda transição da prestação
//   - cre_uniag_auditoria                   : ações administrativas da Chefe (equipe / carteira)
//
// Regras de negócio (decisões do fundador em 08/12/2026):
//   D1 — "Escola paga" = vínculo contábil (contador) ATIVO/VENCIDO ou cortesia do escritório.
//   D2 — Somente a Chefe da UNIAG emite VALIDADO_SEI (assina o despacho no SEI).
//   D3 — A Chefe vê todas as escolas da Regional e pode atribuir escolas a si mesma.
//   D4 — Escola ainda não paga pode entrar na carteira; só "acende" ao servidor após o pagamento.
// ============================================================================

import pool from "../db.js";

export const PERFIS_CRE = Object.freeze(
  new Set(["chefe_regional", "coordenador_regional", "servidor_regional"])
);

export const CARGOS_CHEFIA_UNIAG = Object.freeze(new Set(["chefe_uniag", "coordenador_regional"]));
export const CARGO_SERVIDOR_UNIAG = "servidor_uniag";

// Máquina de estados da prestação trimestral (lado UNIAG)
export const STATUS_PRESTACAO_LABELS = Object.freeze({
  EM_ELABORACAO: "Em elaboração (escola)",
  ENVIADO_UNIAG: "Enviado à UNIAG",
  EM_ANALISE: "Em conferência UNIAG",
  EM_DILIGENCIA: "Em diligência (escola corrige)",
  CONFERIDO_UNIAG: "Conferido • aguardando Chefe",
  VALIDADO_SEI: "Validado p/ SEI",
});

export const ACOES_UNIAG = Object.freeze({
  EM_ANALISE: {
    statusNovo: "EM_ANALISE",
    origens: ["ENVIADO_UNIAG"],
    somenteChefe: false,
    exigeParecer: false,
  },
  CONFERIDO_UNIAG: {
    statusNovo: "CONFERIDO_UNIAG",
    origens: ["ENVIADO_UNIAG", "EM_ANALISE"],
    somenteChefe: false,
    exigeParecer: false,
  },
  EM_DILIGENCIA: {
    statusNovo: "EM_DILIGENCIA",
    origens: ["ENVIADO_UNIAG", "EM_ANALISE", "CONFERIDO_UNIAG"],
    somenteChefe: false,
    exigeParecer: true,
  },
  VALIDADO_SEI: {
    statusNovo: "VALIDADO_SEI",
    origens: ["ENVIADO_UNIAG", "EM_ANALISE", "CONFERIDO_UNIAG"],
    somenteChefe: true,
    exigeParecer: false,
  },
  REABRIR_ANALISE: {
    statusNovo: "EM_ANALISE",
    origens: ["VALIDADO_SEI", "CONFERIDO_UNIAG"],
    somenteChefe: true,
    exigeParecer: true,
  },
});

let _schemaReady = false;

export async function ensureCreUniagSchema(db = pool) {
  if (_schemaReady) return;
  try { await db.query("ALTER TABLE usuarios ADD COLUMN desligado_em DATETIME DEFAULT NULL"); } catch {}

  await db.query(`
    CREATE TABLE IF NOT EXISTS cre_uniag_carteira (
      id               INT AUTO_INCREMENT PRIMARY KEY,
      regional_id      INT NOT NULL,
      servidor_id      INT NOT NULL,
      escola_id        INT NOT NULL,
      ativo            TINYINT(1) NOT NULL DEFAULT 1,
      escola_ativa_uk  INT GENERATED ALWAYS AS (IF(ativo = 1, escola_id, NULL)) STORED,
      atribuido_por    INT NOT NULL,
      atribuido_em     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      encerrado_por    INT DEFAULT NULL,
      encerrado_em     DATETIME DEFAULT NULL,
      UNIQUE KEY uk_carteira_escola_responsavel_ativo (escola_ativa_uk),
      INDEX idx_carteira_servidor (servidor_id, ativo),
      INDEX idx_carteira_regional (regional_id, ativo)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS financeiro_pdaf_prestacoes_historico (
      id               BIGINT AUTO_INCREMENT PRIMARY KEY,
      escola_id        INT NOT NULL,
      exercicio        INT NOT NULL,
      trimestre        TINYINT NOT NULL,
      origem           ENUM('ESCOLA', 'UNIAG') NOT NULL,
      acao             VARCHAR(40) NOT NULL,
      status_anterior  VARCHAR(30) DEFAULT NULL,
      status_novo      VARCHAR(30) NOT NULL,
      parecer          TEXT DEFAULT NULL,
      processo_sei     VARCHAR(140) DEFAULT NULL,
      usuario_id       INT DEFAULT NULL,
      usuario_nome     VARCHAR(200) DEFAULT NULL,
      perfil           VARCHAR(60) DEFAULT NULL,
      cargo            VARCHAR(60) DEFAULT NULL,
      ip               VARCHAR(80) DEFAULT NULL,
      criado_em        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_hist_prest (escola_id, exercicio, trimestre, criado_em)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS cre_uniag_auditoria (
      id           BIGINT AUTO_INCREMENT PRIMARY KEY,
      regional_id  INT NOT NULL,
      ator_id      INT NOT NULL,
      ator_nome    VARCHAR(200) DEFAULT NULL,
      acao         VARCHAR(60) NOT NULL,
      alvo_id      INT DEFAULT NULL,
      detalhes     JSON DEFAULT NULL,
      ip           VARCHAR(80) DEFAULT NULL,
      criado_em    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_cre_uniag_aud (regional_id, criado_em)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  _schemaReady = true;
}

export function getIpReq(req) {
  return String(req?.headers?.["x-forwarded-for"] || req?.ip || "").split(",")[0].trim().slice(0, 80);
}

export function isChefiaUniag(req) {
  return CARGOS_CHEFIA_UNIAG.has(String(req?.cargo_regional || "").toLowerCase().trim());
}

export function isServidorUniag(req) {
  return String(req?.cargo_regional || "").toLowerCase().trim() === CARGO_SERVIDOR_UNIAG;
}

export async function registrarHistoricoPrestacao(db, dados) {
  try {
    await ensureCreUniagSchema(db);
    await db.query(
      `INSERT INTO financeiro_pdaf_prestacoes_historico
         (escola_id, exercicio, trimestre, origem, acao, status_anterior, status_novo,
          parecer, processo_sei, usuario_id, usuario_nome, perfil, cargo, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(dados.escolaId),
        Number(dados.exercicio),
        Number(dados.trimestre),
        dados.origem === "UNIAG" ? "UNIAG" : "ESCOLA",
        String(dados.acao || "").slice(0, 40),
        dados.statusAnterior || null,
        String(dados.statusNovo || ""),
        dados.parecer || null,
        dados.processoSei || null,
        dados.usuarioId ? Number(dados.usuarioId) : null,
        dados.usuarioNome ? String(dados.usuarioNome).slice(0, 200) : null,
        dados.perfil ? String(dados.perfil).slice(0, 60) : null,
        dados.cargo ? String(dados.cargo).slice(0, 60) : null,
        dados.ip ? String(dados.ip).slice(0, 80) : null,
      ]
    );
  } catch (err) {
    // A trilha nunca pode derrubar o fluxo principal, mas a falha precisa ficar visível nos logs
    console.error("[CRE_UNIAG][HISTORICO] Falha ao registrar trilha:", err?.message);
  }
}

export async function registrarAuditoriaUniag(db, req, acao, alvoId, detalhes = {}) {
  try {
    await ensureCreUniagSchema(db);
    await db.query(
      `INSERT INTO cre_uniag_auditoria (regional_id, ator_id, ator_nome, acao, alvo_id, detalhes, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(req.regional_id),
        Number(req.cre_usuario?.id || 0),
        String(req.cre_usuario?.nome || "").slice(0, 200),
        acao,
        alvoId ? Number(alvoId) : null,
        JSON.stringify(detalhes || {}),
        getIpReq(req),
      ]
    );
  } catch (err) {
    console.error("[CRE_UNIAG][AUDITORIA] Falha ao registrar:", err?.message);
  }
}

/**
 * Situação comercial PDAF de cada escola (D1 — só o contador paga):
 *   PAGO          → vínculo contábil ATIVO
 *   CORTESIA      → escritório do vínculo com cortesia CEO vigente
 *   VENCIDO       → já pagou, cobertura vencida (prestações antigas seguem auditáveis)
 *   AGUARDANDO    → pedido criado, pagamento não confirmado
 *   SEM_CONTRATO  → nenhum contador contratou a unidade
 * `liberado_uniag` = PAGO | CORTESIA | VENCIDO
 */
export async function carregarSituacaoPagamentoEscolas(db, escolaIds = []) {
  const mapa = new Map();
  const ids = [...new Set((escolaIds || []).map(Number).filter((n) => n > 0))];
  for (const id of ids) {
    mapa.set(id, { situacao: "SEM_CONTRATO", liberado_uniag: false, cobertura_fim: null, escritorio: null });
  }
  if (ids.length === 0) return mapa;

  try {
    const ph = ids.map(() => "?").join(", ");
    const [rows] = await db.query(
      `SELECT v.escola_id, v.status_vinculo,
              DATE_FORMAT(v.cobertura_fim, '%Y-%m-%d') AS cobertura_fim,
              ec.nome_exibicao AS escritorio,
              (COALESCE(ec.cortesia_ceo, 0) = 1
                AND (ec.cortesia_ate IS NULL OR ec.cortesia_ate >= CURDATE())
                AND COALESCE(ec.status, 'ativo') = 'ativo') AS cortesia_vigente
         FROM contabilidade_vinculos v
         LEFT JOIN escritorios_contabeis ec ON ec.id = v.escritorio_id
        WHERE v.escola_id IN (${ph})
          AND v.status_vinculo <> 'ENCERRADO'
        ORDER BY FIELD(v.status_vinculo, 'ATIVO', 'VENCIDO_BLOQUEADO', 'AGUARDANDO_PAGAMENTO'), v.id DESC`,
      ids
    );

    const PRIORIDADE = { PAGO: 5, CORTESIA: 4, VENCIDO: 3, AGUARDANDO: 2, SEM_CONTRATO: 1 };
    for (const r of rows || []) {
      const eid = Number(r.escola_id);
      let situacao = "SEM_CONTRATO";
      if (r.status_vinculo === "ATIVO") situacao = "PAGO";
      else if (Number(r.cortesia_vigente) === 1) situacao = "CORTESIA";
      else if (r.status_vinculo === "VENCIDO_BLOQUEADO") situacao = "VENCIDO";
      else if (r.status_vinculo === "AGUARDANDO_PAGAMENTO") situacao = "AGUARDANDO";

      const atual = mapa.get(eid);
      if (!atual || PRIORIDADE[situacao] > PRIORIDADE[atual.situacao]) {
        mapa.set(eid, {
          situacao,
          liberado_uniag: ["PAGO", "CORTESIA", "VENCIDO"].includes(situacao),
          cobertura_fim: r.cobertura_fim || null,
          escritorio: r.escritorio || null,
        });
      }
    }
  } catch (err) {
    // Fail-closed: sem conseguir comprovar pagamento, nenhuma escola é liberada ao servidor
    console.error("[CRE_UNIAG][PAGAMENTO] Falha ao consultar vínculos contábeis:", err?.message);
  }
  return mapa;
}

export async function carregarResponsaveisEscolas(db, regionalId) {
  await ensureCreUniagSchema(db);
  const [rows] = await db.query(
    `SELECT c.escola_id, c.servidor_id, u.nome AS servidor_nome, u.perfil AS servidor_perfil
       FROM cre_uniag_carteira c
       JOIN usuarios u ON u.id = c.servidor_id
      WHERE c.regional_id = ? AND c.ativo = 1`,
    [Number(regionalId)]
  );
  const mapa = new Map();
  for (const r of rows || []) {
    mapa.set(Number(r.escola_id), {
      servidor_id: Number(r.servidor_id),
      servidor_nome: r.servidor_nome,
      eh_chefe: String(r.servidor_perfil || "") !== "servidor_regional",
    });
  }
  return mapa;
}

/**
 * Escopo Zero-Trust de escolas visíveis na UNIAG para o usuário logado:
 *   Chefia   → todas as escolas da Regional (escolaIds = null)
 *   Servidor → carteira ativa ∩ escolas com PDAF liberado (pago / cortesia / vencido)
 */
export async function resolverEscopoUniag(db, req) {
  const regionalId = Number(req.regional_id);
  if (isChefiaUniag(req)) {
    return { modo: "CHEFE", escolaIds: null, totalCarteira: null, ocultasNaoPagas: 0 };
  }
  if (!isServidorUniag(req)) {
    return { modo: "SEM_ACESSO", escolaIds: new Set(), totalCarteira: 0, ocultasNaoPagas: 0 };
  }

  await ensureCreUniagSchema(db);
  const [rows] = await db.query(
    `SELECT c.escola_id
       FROM cre_uniag_carteira c
       JOIN escolas e ON e.id = c.escola_id AND e.regional_id = c.regional_id
      WHERE c.regional_id = ? AND c.servidor_id = ? AND c.ativo = 1`,
    [regionalId, Number(req.cre_usuario?.id || 0)]
  );
  const carteiraIds = (rows || []).map((r) => Number(r.escola_id));
  const pagamentos = await carregarSituacaoPagamentoEscolas(db, carteiraIds);
  const liberadas = carteiraIds.filter((id) => pagamentos.get(id)?.liberado_uniag);

  return {
    modo: "SERVIDOR",
    escolaIds: new Set(liberadas),
    totalCarteira: carteiraIds.length,
    ocultasNaoPagas: carteiraIds.length - liberadas.length,
  };
}

export async function verificarEscolaNoEscopoUniag(db, req, escolaId) {
  const eid = Number(escolaId);
  if (!eid || Number.isNaN(eid) || eid <= 0) {
    return { ok: false, status: 400, message: "ID de unidade escolar inválido." };
  }
  const [[esc]] = await db.query(
    "SELECT id FROM escolas WHERE id = ? AND regional_id = ? LIMIT 1",
    [eid, Number(req.regional_id)]
  );
  if (!esc) {
    return { ok: false, status: 404, message: "Unidade escolar fora da jurisdição desta Coordenação Regional." };
  }
  const escopo = await resolverEscopoUniag(db, req);
  if (escopo.modo === "CHEFE") return { ok: true, escopo };
  if (escopo.escolaIds.has(eid)) return { ok: true, escopo };
  return {
    ok: false,
    status: 403,
    message: "Esta unidade escolar não está na sua carteira de acompanhamento (ou ainda não teve o PDAF contratado).",
  };
}
