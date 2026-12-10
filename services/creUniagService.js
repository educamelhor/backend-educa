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

  await db.query(`
    CREATE TABLE IF NOT EXISTS cre_uniag_portarias_dodf (
      id                      INT AUTO_INCREMENT PRIMARY KEY,
      regional_id             INT NOT NULL,
      exercicio               INT NOT NULL,
      numero_portaria         VARCHAR(40) NOT NULL,
      data_portaria           DATE DEFAULT NULL,
      tipo                    ENUM('ORDINARIO', 'EMENDA') NOT NULL DEFAULT 'ORDINARIO',
      arquivo_nome            VARCHAR(255) DEFAULT NULL,
      sha256_pdf              VARCHAR(64) DEFAULT NULL,
      total_unidades_regional INT NOT NULL DEFAULT 0,
      valor_total_regional    DECIMAL(14,2) NOT NULL DEFAULT 0.00,
      importado_por           VARCHAR(200) DEFAULT NULL,
      importado_em            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uk_cre_dodf_port (regional_id, numero_portaria),
      INDEX idx_cre_dodf_ano (regional_id, exercicio)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS cre_uniag_portarias_cotas (
      id                  INT AUTO_INCREMENT PRIMARY KEY,
      portaria_dodf_id    INT NOT NULL,
      regional_id         INT NOT NULL,
      exercicio           INT NOT NULL,
      numero_portaria     VARCHAR(40) NOT NULL,
      data_portaria       DATE DEFAULT NULL,
      tipo                ENUM('ORDINARIO', 'EMENDA') NOT NULL DEFAULT 'ORDINARIO',
      escola_id           INT DEFAULT NULL,
      eh_cota_propria_cre TINYINT(1) NOT NULL DEFAULT 0,
      nome_dodf           VARCHAR(255) NOT NULL,
      valor_custeio       DECIMAL(14,2) NOT NULL DEFAULT 0.00,
      valor_capital       DECIMAL(14,2) NOT NULL DEFAULT 0.00,
      valor_total         DECIMAL(14,2) NOT NULL DEFAULT 0.00,
      UNIQUE KEY uk_cre_dodf_cota (portaria_dodf_id, nome_dodf),
      INDEX idx_cre_dodf_escola (regional_id, escola_id, exercicio)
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
    message: "Esta unidade escolar não está na sua carteira de acompanhamento ou ainda não enviou prestação para análise.",
  };
}

/**
 * Normaliza código de Portaria ("Portaria nº 048/2025", "48/2025", "48" no ano 2025) -> "48/2025"
 */
export function normalizarChavePortariaComparacao(numeroRaw, exercicioFallback = null) {
  const s = String(numeroRaw || "").trim();
  if (!s) return "";
  const mAno = s.match(/(\d[\d.]*)\s*\/\s*(\d{4})/);
  if (mAno) {
    const n = Number(mAno[1].replace(/\./g, ""));
    return n > 0 ? `${n}/${mAno[2]}` : "";
  }
  const mNum = s.match(/(\d[\d.]*)/);
  if (mNum && exercicioFallback) {
    const n = Number(mNum[1].replace(/\./g, ""));
    return n > 0 ? `${n}/${exercicioFallback}` : "";
  }
  return s.toUpperCase();
}

function fimTrimestreIso(exercicio, trimestre) {
  const mapa = { 1: "03-31", 2: "06-30", 3: "09-30", 4: "12-31" };
  return `${exercicio}-${mapa[trimestre] || "12-31"}`;
}

function fmtMoedaBR(val) {
  return Number(val || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

function fmtDataBR(iso) {
  const s = String(iso || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s || "—";
  const [y, m, d] = s.split("-");
  return `${d}/${m}/${y}`;
}

/**
 * Concilia as cotas oficiais do DODF (importadas pela Chefia da UNIAG) contra
 * as Portarias efetivamente cadastradas/creditadas pelo Contador da UEx até o trimestre.
 */
export function conciliarPortariasDodfEscolaTrimestre({
  cotasDodfEscola = [],
  portariasEscolaExercicio = [],
  exercicio,
  trimestre,
  regionalTemDodfNoExercicio = false,
}) {
  const dataLimiteTri = fimTrimestreIso(exercicio, trimestre);

  // Ignora portarias reprogramadas de 2024 e portaria sintética de Recursos Próprios
  const lancadasReais = (portariasEscolaExercicio || []).filter(
    (p) =>
      Number(p.exercicio) === Number(exercicio) &&
      !p.eh_reprogramado &&
      !/RECURSOS?\s+PR[ÓO]PRIOS?/i.test(String(p.numero_portaria || ""))
  );

  const mapaLancadas = new Map();
  for (const p of lancadasReais) {
    const ch = normalizarChavePortariaComparacao(p.numero_portaria, exercicio);
    if (ch && !mapaLancadas.has(ch)) {
      mapaLancadas.set(ch, p);
    }
  }

  const chavesDodfVistas = new Set();
  const itens = [];
  let divergenciasCount = 0;
  let aguardandoLiberacaoCount = 0;
  let conformesCount = 0;

  for (const cota of cotasDodfEscola || []) {
    const ch = normalizarChavePortariaComparacao(cota.numero_portaria, exercicio);
    if (ch) chavesDodfVistas.add(ch);

    const dataPub = cota.data_portaria ? String(cota.data_portaria).slice(0, 10) : null;
    // Se a Portaria foi publicada no DODF APÓS o encerramento deste trimestre, não é cobrada neste trimestre
    if (dataPub && dataPub > dataLimiteTri) {
      continue;
    }

    const lanc = ch ? mapaLancadas.get(ch) || null : null;
    const dodfCustCents = Math.round(Number(cota.valor_custeio || 0) * 100);
    const dodfCapCents = Math.round(Number(cota.valor_capital || 0) * 100);
    const dodfTotCents = dodfCustCents + dodfCapCents;

    if (!lanc) {
      aguardandoLiberacaoCount++;
      itens.push({
        status: "AGUARDANDO_LIBERACAO_SEI",
        severidade: "INFO_SEI",
        numero_portaria: cota.numero_portaria,
        tipo: cota.tipo,
        data_portaria: dataPub,
        dodf_custeio: Number(cota.valor_custeio || 0),
        dodf_capital: Number(cota.valor_capital || 0),
        dodf_total: Number((dodfTotCents / 100).toFixed(2)),
        uex_custeio: null,
        uex_capital: null,
        uex_data_credito: null,
        uex_processo_sei: null,
        mensagem: `Portaria ${cota.numero_portaria} (${cota.tipo === "EMENDA" ? "Emenda" : "Ordinário"}) publicada no DODF em ${fmtDataBR(
          dataPub
        )} prevendo ${fmtMoedaBR(dodfTotCents / 100)} (Cust.: ${fmtMoedaBR(
          dodfCustCents / 100
        )} • Cap.: ${fmtMoedaBR(
          dodfCapCents / 100
        )}), ainda não lançada como creditada pela UEx. Verificar se o processo SEI de liberação ainda aguarda depósito no BRB.`,
      });
      continue;
    }

    const uexCustCents = Math.round(Number(lanc.credito_custeio || 0) * 100);
    const uexCapCents = Math.round(Number(lanc.credito_capital || 0) * 100);
    const bateValor = uexCustCents === dodfCustCents && uexCapCents === dodfCapCents;

    if (bateValor) {
      conformesCount++;
      itens.push({
        status: "CONFORME",
        severidade: "OK",
        numero_portaria: cota.numero_portaria,
        tipo: cota.tipo,
        data_portaria: dataPub,
        dodf_custeio: Number(cota.valor_custeio || 0),
        dodf_capital: Number(cota.valor_capital || 0),
        dodf_total: Number((dodfTotCents / 100).toFixed(2)),
        uex_custeio: Number(lanc.credito_custeio || 0),
        uex_capital: Number(lanc.credito_capital || 0),
        uex_data_credito: lanc.data_pagamento_credito || null,
        uex_processo_sei: lanc.processo_sei_liberacao || null,
        mensagem: `Portaria ${cota.numero_portaria}: valor creditado confere 100% com o DODF (${fmtMoedaBR(
          dodfTotCents / 100
        )})${
          lanc.data_pagamento_credito
            ? ` • Crédito em conta BRB: ${fmtDataBR(lanc.data_pagamento_credito)}`
            : ""
        }.`,
      });
    } else {
      divergenciasCount++;
      itens.push({
        status: "DIVERGENCIA_VALOR",
        severidade: "ERRO",
        numero_portaria: cota.numero_portaria,
        tipo: cota.tipo,
        data_portaria: dataPub,
        dodf_custeio: Number(cota.valor_custeio || 0),
        dodf_capital: Number(cota.valor_capital || 0),
        dodf_total: Number((dodfTotCents / 100).toFixed(2)),
        uex_custeio: Number(lanc.credito_custeio || 0),
        uex_capital: Number(lanc.credito_capital || 0),
        uex_data_credito: lanc.data_pagamento_credito || null,
        uex_processo_sei: lanc.processo_sei_liberacao || null,
        mensagem: `Divergência na Portaria ${cota.numero_portaria}: o DODF publicou Cust. ${fmtMoedaBR(
          dodfCustCents / 100
        )} / Cap. ${fmtMoedaBR(
          dodfCapCents / 100
        )}, mas a UEx/Contador cadastrou Cust. ${fmtMoedaBR(
          uexCustCents / 100
        )} / Cap. ${fmtMoedaBR(uexCapCents / 100)}.`,
      });
    }
  }

  // Portarias lançadas pelo contador até este trimestre que não constam nos DODFs importados pela Regional
  if (regionalTemDodfNoExercicio) {
    for (const lanc of lancadasReais) {
      if (Number(lanc.trimestre_entrada || 1) > Number(trimestre)) continue;
      const ch = normalizarChavePortariaComparacao(lanc.numero_portaria, exercicio);
      if (ch && chavesDodfVistas.has(ch)) continue;
      itens.push({
        status: "NAO_IMPORTADA_PELA_UNIAG",
        severidade: "AVISO",
        numero_portaria: lanc.numero_portaria,
        tipo: lanc.tipo,
        data_portaria: lanc.data_portaria || null,
        dodf_custeio: null,
        dodf_capital: null,
        dodf_total: null,
        uex_custeio: Number(lanc.credito_custeio || 0),
        uex_capital: Number(lanc.credito_capital || 0),
        uex_data_credito: lanc.data_pagamento_credito || null,
        uex_processo_sei: lanc.processo_sei_liberacao || null,
        mensagem: `A UEx lançou a Portaria ${lanc.numero_portaria} (Cust. ${fmtMoedaBR(
          lanc.credito_custeio
        )} / Cap. ${fmtMoedaBR(
          lanc.credito_capital
        )}), cujo PDF do DODF ainda não foi importado na base oficial da UNIAG.`,
      });
    }
  }

  return {
    tem_base_dodf_regional: Boolean(regionalTemDodfNoExercicio),
    conformes_count: conformesCount,
    divergencias_count: divergenciasCount,
    aguardando_liberacao_count: aguardandoLiberacaoCount,
    itens,
  };
}

/**
 * Monta o Relatório Consolidado de Conferência Automática da UNIAG para um trimestre,
 * unindo: (1) Conciliação DODF x BRB, (2) Erros Contábeis, (3) Alertas Fiscais/OCR ignorados
 * pelo contador (ex.: NF sem carimbo, portaria divergente, retenção sem DAR) e (4) Minutas Pré-SEI.
 */
export function montarRelatorioConferenciaUniagTrimestre({
  escolaNome,
  uexNome,
  uexCnpj,
  regionalNome,
  exercicio,
  trimestre,
  triData,
  conciliacaoDodf,
}) {
  const pendenciasRaw = Array.isArray(triData?.pendencias) ? triData.pendencias : [];
  const alertasOcr = Array.isArray(triData?.alertas_ocr_auditoria)
    ? triData.alertas_ocr_auditoria
    : [];

  const errosContabeis = pendenciasRaw.filter((p) => p.nivel === "ERRO");
  const avisosEstruturais = pendenciasRaw.filter(
    (p) => p.nivel !== "ERRO" && p.origem !== "AUDITORIA_OCR"
  );

  const divergenciasDodf = (conciliacaoDodf?.itens || []).filter(
    (i) => i.status === "DIVERGENCIA_VALOR"
  );
  const naoImportadasDodf = (conciliacaoDodf?.itens || []).filter(
    (i) => i.status === "NAO_IMPORTADA_PELA_UNIAG"
  );

  const totalBloqueantesOuDivergencias =
    errosContabeis.length +
    divergenciasDodf.length +
    alertasOcr.length +
    avisosEstruturais.length;

  // Minuta automática de Diligência (caso a servidora devolva para correção do contador)
  const linhasDiligencia = [];
  for (const d of divergenciasDodf) linhasDiligencia.push(`• [COTA PORTARIA / DODF] ${d.mensagem}`);
  for (const e of errosContabeis) linhasDiligencia.push(`• [INCONSISTÊNCIA CONTÁBIL] ${e.mensagem}`);
  for (const a of alertasOcr) linhasDiligencia.push(`• [FORMALIDADE FISCAL / NF] ${a.mensagem}`);
  for (const av of avisosEstruturais) linhasDiligencia.push(`• [PENDÊNCIA DOCUMENTAL] ${av.mensagem}`);
  for (const ni of naoImportadasDodf) linhasDiligencia.push(`• [CONFERÊNCIA DODF] ${ni.mensagem}`);

  const minutaDiligencia =
    linhasDiligencia.length > 0
      ? [
          `DILIGÊNCIA TÉCNICA UNIAG — ${trimestre}º TRIMESTRE/${exercicio}`,
          `Unidade: ${escolaNome}${uexNome ? ` (${uexNome}${uexCnpj ? ` • CNPJ ${uexCnpj}` : ""})` : ""}`,
          ``,
          `Após pré-análise automatizada e conferência documental da prestação de contas do ${trimestre}º Trimestre/${exercicio}, restituímos para saneamento dos seguintes apontamentos antes da autuação definitiva no SEI-GDF:`,
          ``,
          ...linhasDiligencia,
          ``,
          `Solicita-se a regularização dos itens acima e novo encaminhamento pelo portal para validação final da Chefia da UNIAG.`,
        ].join("\n")
      : "";

  const saldos = triData?.saldos_topo || {};
  const qtdDespesas = Array.isArray(triData?.despesas) ? triData.despesas.length : 0;
  const minutaDespachoGpdaf = [
    `DESPACHO TÉCNICO DE CONFERÊNCIA — UNIAG / ${regionalNome || "CRE • SEEDF"}`,
    `Referência: Prestação de Contas PDAF — ${trimestre}º Trimestre/${exercicio}`,
    `Unidade Escolar / UEx: ${escolaNome}${uexNome ? ` — ${uexNome}` : ""}${uexCnpj ? ` (CNPJ ${uexCnpj})` : ""}`,
    ``,
    `1. Atesta-se que a prestação de contas trimestral foi submetida à conferência técnica desta UNIAG, apresentando consistência aritmética e cronológica entre saldos reprogramados, portarias creditadas, rendimentos e ${qtdDespesas} lançamento(s) de despesa executados no período.`,
    conciliacaoDodf?.conformes_count > 0
      ? `2. Os valores das Portarias/Emendas creditadas na conta da UEx conferem integralmente com as publicações oficiais no DODF (${conciliacaoDodf.conformes_count} portaria(s) conciliada(s)).`
      : `2. Registros de Portarias, Emendas e Rendimentos verificados conforme demonstrativo sintético e analítico anexo.`,
    `3. Saldo reprogramado ao final do ${trimestre}º Trimestre/${exercicio}: ${fmtMoedaBR(
      saldos.total_recursos || 0
    )} (PDAF Ordinário: ${fmtMoedaBR(saldos.ordinario || 0)} | Emendas Parlamentares: ${fmtMoedaBR(
      saldos.emenda || 0
    )} | Rendimentos: ${fmtMoedaBR(saldos.rendimento || 0)}).`,
    ``,
    `Encaminha-se à Chefia da UNIAG para validação final e remessa via SEI-GDF ao órgão centralizador (GPDAF/SUAG/SEEDF).`,
  ].join("\n");

  return {
    total_apontamentos: totalBloqueantesOuDivergencias,
    pronto_para_aprovacao: totalBloqueantesOuDivergencias === 0,
    erros_contabeis: errosContabeis,
    alertas_ocr_dossie: alertasOcr,
    avisos_estruturais: avisosEstruturais,
    conciliacao_dodf: conciliacaoDodf,
    minuta_diligencia: minutaDiligencia,
    minuta_despacho_gpdaf: minutaDespachoGpdaf,
  };
}
