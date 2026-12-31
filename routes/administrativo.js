// routes/administrativo.js
// ============================================================================
// MÓDULO ADMINISTRATIVO — Persistência Real no MySQL (Multi-Tenant por escola_id)
// - administrativo_config_unidade : Cabeçalho da Folha SEEDF, Brasão, Horários,
//                                   Quadros de Assinatura, Lotação Padrão e Mensagens
// - administrativo_servidores     : Servidores Internos/Terceirizados/Voluntários (custom)
//                                   e Ficha Funcional SIGEP / Overrides de Professores/Equipe
// - administrativo_ocorrencias    : Lançamentos de Abonos, Atestados, Licenças,
//                                   Afastamentos, Faltas, Negociações e Lotes
// - administrativo_ponto_diario   : Registros diários de ponto / frequência
// ============================================================================

import express from "express";
import pool from "../db.js";
import { getEscolaLogos } from "../utils/logoHelper.js";
import { inferirPerfilInstitucionalEscola } from "../services/politicaSecretariaService.js";

const router = express.Router();

const MOCK_STAFF_IDS = new Set([
  "adm-terc-1",
  "adm-terc-2",
  "adm-terc-3",
  "adm-serv-4",
]);

const MOCK_OCC_IDS = new Set([
  "occ-seed-1",
  "occ-seed-2",
  "occ-seed-3",
  "occ-seed-4",
]);

let tablesEnsured = false;

async function ensureColumnIfMissing(dbConn, tableName, columnName, columnDefSql) {
  const [cols] = await dbConn.query(
    `SELECT 1
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
        AND COLUMN_NAME = ?
      LIMIT 1`,
    [tableName, columnName]
  );
  if (!cols || cols.length === 0) {
    await dbConn.query(
      `ALTER TABLE \`${tableName}\` ADD COLUMN \`${columnName}\` ${columnDefSql}`
    );
  }
}

export async function ensureAdministrativoTables(dbConn = pool) {
  if (tablesEnsured) return;
  try {
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS administrativo_config_unidade (
        escola_id      INT NOT NULL,
        config_json    LONGTEXT NOT NULL,
        atualizado_por VARCHAR(200) DEFAULT NULL,
        atualizado_em  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (escola_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        COMMENT='Configurações de Cabeçalho SEEDF, Brasão, Horários e Assinaturas da Folha de Ponto por escola'
    `);

    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS administrativo_servidores (
        id            INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id     INT NOT NULL,
        servidor_uid  VARCHAR(100) NOT NULL,
        tipo_registro ENUM('custom','override') NOT NULL DEFAULT 'custom',
        cpf           VARCHAR(20) DEFAULT NULL,
        nome          VARCHAR(255) DEFAULT NULL,
        matricula     VARCHAR(60) DEFAULT NULL,
        categoria     VARCHAR(60) DEFAULT NULL,
        vinculo       VARCHAR(60) DEFAULT NULL,
        ativo         TINYINT(1) NOT NULL DEFAULT 1,
        excluido      TINYINT(1) NOT NULL DEFAULT 0,
        dados_json    LONGTEXT NOT NULL,
        criado_em     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_adm_srv_escola_uid (escola_id, servidor_uid),
        INDEX idx_adm_srv_escola (escola_id),
        INDEX idx_adm_srv_cpf (escola_id, cpf)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        COMMENT='Quadro de servidores customizados (terceirizados/voluntários) e overrides da ficha SIGEP'
    `);

    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS administrativo_ocorrencias (
        id                 INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id          INT NOT NULL,
        ocorrencia_uid     VARCHAR(100) NOT NULL,
        lote_id            VARCHAR(100) DEFAULT NULL,
        servidor_id        VARCHAR(100) NOT NULL,
        servidor_nome      VARCHAR(255) DEFAULT NULL,
        servidor_cargo     VARCHAR(255) DEFAULT NULL,
        servidor_categoria VARCHAR(60) DEFAULT NULL,
        tipo               VARCHAR(50) NOT NULL,
        subtipo            VARCHAR(255) NOT NULL,
        status             VARCHAR(50) NOT NULL DEFAULT 'aprovado',
        data_inicio        DATE NOT NULL,
        data_fim           DATE NOT NULL,
        dias               INT NOT NULL DEFAULT 1,
        dados_json         LONGTEXT NOT NULL,
        criado_por         VARCHAR(200) DEFAULT NULL,
        criado_em          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_adm_occ_escola_uid (escola_id, ocorrencia_uid),
        INDEX idx_adm_occ_escola_data (escola_id, data_inicio),
        INDEX idx_adm_occ_escola_srv (escola_id, servidor_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        COMMENT='Lançamentos de abonos, atestados, licenças, afastamentos, faltas e acordos de servidores'
    `);

    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS administrativo_ponto_diario (
        id            INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id     INT NOT NULL,
        data_iso      DATE NOT NULL,
        servidor_id   VARCHAR(100) NOT NULL,
        dados_json    TEXT NOT NULL,
        atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_adm_ponto_escola_data_srv (escola_id, data_iso, servidor_id),
        INDEX idx_adm_ponto_escola_data (escola_id, data_iso)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        COMMENT='Registros de frequência e ponto diário de servidores'
    `);

    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS administrativo_memorandos (
        id            INT UNSIGNED NOT NULL AUTO_INCREMENT,
        escola_id     INT NOT NULL,
        memorando_uid VARCHAR(100) NOT NULL,
        tipo_memo     VARCHAR(60) NOT NULL DEFAULT 'devolucao',
        numero_memo   VARCHAR(80) DEFAULT NULL,
        servidor_id   VARCHAR(100) DEFAULT NULL,
        servidor_nome VARCHAR(255) DEFAULT NULL,
        data_emissao  DATE NOT NULL,
        dados_json    LONGTEXT NOT NULL,
        criado_por    VARCHAR(200) DEFAULT NULL,
        criado_em     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_adm_memo_escola_uid (escola_id, memorando_uid),
        INDEX idx_adm_memo_escola_data (escola_id, data_emissao)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        COMMENT='Memorandos administrativos emitidos pela escola (ex: Memorando de Devolução SEEDF)'
    `);

    // Evolução idempotente (Handoff #07): Proteção Infantojuvenil Art. 59-A ECA (Lei 14.811/2024) e Lei Lucas (Lei 13.722/2018)
    try {
      await ensureColumnIfMissing(
        dbConn,
        "administrativo_servidores",
        "status_certidao",
        "ENUM('REGULAR','PENDENTE','VENCIDA') NOT NULL DEFAULT 'PENDENTE' AFTER `vinculo`"
      );
      await ensureColumnIfMissing(
        dbConn,
        "administrativo_servidores",
        "certidao_data_emissao",
        "DATE DEFAULT NULL AFTER `status_certidao`"
      );
      await ensureColumnIfMissing(
        dbConn,
        "administrativo_servidores",
        "certidao_data_vencimento",
        "DATE DEFAULT NULL AFTER `certidao_data_emissao`"
      );
      await ensureColumnIfMissing(
        dbConn,
        "administrativo_servidores",
        "certidao_protocolo",
        "VARCHAR(120) DEFAULT NULL AFTER `certidao_data_vencimento`"
      );
      await ensureColumnIfMissing(
        dbConn,
        "administrativo_servidores",
        "capacitado_primeiros_socorros",
        "TINYINT(1) NOT NULL DEFAULT 0 AFTER `certidao_protocolo`"
      );
      await ensureColumnIfMissing(
        dbConn,
        "administrativo_servidores",
        "data_ultima_capacitacao",
        "DATE DEFAULT NULL AFTER `capacitado_primeiros_socorros`"
      );
    } catch (colErr) {
      console.warn(
        "[ADMINISTRATIVO][ENSURE_COLUMNS] Aviso ao garantir colunas ECA/Lei Lucas:",
        colErr?.message || colErr
      );
    }

    // Auto-habilita administrativo.memorando APENAS para escolas públicas (bloqueando vazamento SEEDF em escolas particulares)
    try {
      await dbConn.query(`
        INSERT IGNORE INTO escola_modulos (escola_id, modulo, ativo)
        SELECT em.escola_id, 'administrativo.memorando', em.ativo
        FROM escola_modulos em
        INNER JOIN escolas e ON e.id = em.escola_id
        WHERE em.modulo = 'administrativo'
          AND em.ativo = 1
          AND COALESCE(LOWER(e.origem), 'publica') <> 'particular'
      `);
      await dbConn.query(`
        INSERT IGNORE INTO escola_perfil_modulos (escola_id, perfil, modulo, ativo)
        SELECT epm.escola_id, epm.perfil, 'administrativo.memorando', epm.ativo
        FROM escola_perfil_modulos epm
        INNER JOIN escolas e ON e.id = epm.escola_id
        WHERE epm.modulo = 'administrativo'
          AND epm.ativo = 1
          AND COALESCE(LOWER(e.origem), 'publica') <> 'particular'
      `);
    } catch {
      // ignora caso as tabelas de módulos ainda não existam neste banco
    }

    tablesEnsured = true;
  } catch (err) {
    console.error("[ADMINISTRATIVO][ENSURE_TABLES] Erro:", err?.message || err);
  }
}

function getEscolaId(req) {
  return Number(
    req.escola_id ||
      req.user?.escola_id ||
      req.headers?.["x-escola-id"] ||
      req.query?.escola_id ||
      req.body?.escola_id ||
      0
  );
}

function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function limparCPF(v) {
  return String(v || "").replace(/\D/g, "").slice(0, 14);
}

function normalizarDataIso(val) {
  const s = String(val || "").trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return new Date().toISOString().slice(0, 10);
}

function normalizarDataIsoOpcional(val) {
  if (!val) return null;
  const s = String(val).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function adicionarDiasIso(dataIso, dias = 180) {
  const base = normalizarDataIsoOpcional(dataIso);
  if (!base) return null;
  const [y, m, d] = base.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(dt.getTime())) return null;
  dt.setUTCDate(dt.getUTCDate() + Number(dias || 0));
  return dt.toISOString().slice(0, 10);
}

// Campos terminantemente proibidos pela LGPD (jamais armazenar detalhes de processos criminais em texto aberto)
const CAMPOS_CRIMINAIS_PROIBIDOS_LGPD = [
  "detalhes_processo_criminal",
  "historico_criminal",
  "observacoes_criminais",
  "antecedentes_detalhes",
  "antecedentes_texto",
  "processos_criminais",
  "boletim_ocorrencia_criminal",
];

function sanitizarProtocoloCertidao(val) {
  if (!val) return "";
  return String(val)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^A-Za-z0-9.\-/_:#\s]/g, "")
    .trim()
    .slice(0, 120);
}

/**
 * Normaliza e aplica regras legais determinísticas de:
 *  1) Art. 59-A ECA (Lei nº 14.811/2024): validade semestral automática (+180 dias) e expiração fail-closed;
 *  2) LGPD (Lei nº 13.709/2018): bloqueia texto livre sobre antecedentes/processos criminais, mantendo apenas protocolo;
 *  3) Lei Lucas (Lei nº 13.722/2018): capacitação periódica em primeiros socorros.
 */
function normalizarConformidadeLegalServidor(dados = {}, rowCols = null) {
  const copia = { ...(dados || {}) };
  for (const campoProibido of CAMPOS_CRIMINAIS_PROIBIDOS_LGPD) {
    delete copia[campoProibido];
  }

  const hojeIso = new Date().toISOString().slice(0, 10);

  const dataEmissao =
    normalizarDataIsoOpcional(
      copia.certidao_data_emissao ??
        copia.data_emissao_certidao ??
        rowCols?.certidao_data_emissao
    ) || null;

  const vencimentoMax180 = dataEmissao ? adicionarDiasIso(dataEmissao, 180) : null;
  let dataVencimento =
    normalizarDataIsoOpcional(
      copia.certidao_data_vencimento ??
        copia.data_vencimento_certidao ??
        rowCols?.certidao_data_vencimento
    ) || null;

  if (dataEmissao) {
    if (
      !dataVencimento ||
      dataVencimento < dataEmissao ||
      (vencimentoMax180 && dataVencimento > vencimentoMax180)
    ) {
      dataVencimento = vencimentoMax180;
    }
  }

  const protocolo = sanitizarProtocoloCertidao(
    copia.certidao_protocolo ??
      copia.protocolo_certidao ??
      copia.numero_certidao ??
      rowCols?.certidao_protocolo ??
      ""
  );

  const rawStatus = String(
    copia.status_certidao ?? rowCols?.status_certidao ?? ""
  )
    .trim()
    .toUpperCase();

  let statusCertidao = "PENDENTE";
  if (dataVencimento && dataVencimento < hojeIso) {
    statusCertidao = "VENCIDA";
  } else if (rawStatus === "VENCIDA") {
    statusCertidao = "VENCIDA";
  } else if (
    rawStatus === "REGULAR" &&
    (!dataVencimento || dataVencimento >= hojeIso)
  ) {
    statusCertidao = dataEmissao || protocolo ? "REGULAR" : "REGULAR";
  } else if (dataEmissao && dataVencimento && dataVencimento >= hojeIso && rawStatus !== "PENDENTE") {
    statusCertidao = "REGULAR";
  }

  const capacitado =
    copia.capacitado_primeiros_socorros !== undefined
      ? Boolean(copia.capacitado_primeiros_socorros)
      : rowCols?.capacitado_primeiros_socorros !== undefined
      ? Number(rowCols.capacitado_primeiros_socorros) === 1
      : false;

  const dataCapacitacao =
    normalizarDataIsoOpcional(
      copia.data_ultima_capacitacao ?? rowCols?.data_ultima_capacitacao
    ) || null;

  return {
    ...copia,
    status_certidao: statusCertidao,
    certidao_data_emissao: dataEmissao,
    certidao_data_vencimento: dataVencimento,
    certidao_protocolo: protocolo || "",
    capacitado_primeiros_socorros: capacitado,
    data_ultima_capacitacao: dataCapacitacao,
  };
}

/**
 * Resolve o perfil institucional da escola (PUBLICA_SEEDF vs PRIVADA vs outras redes)
 * e obtém as logomarcas White-Label via logoHelper.js (garantindo ZERO vazamento de Brasão GDF para escolas particulares).
 */
async function obterContextoInstitucionalAdministrativo(escolaId, dbConn = pool) {
  const db = dbConn || pool;
  const escId = Number(escolaId) || 0;
  let escolaRow = {};
  const configsMap = new Map();

  if (escId > 0) {
    try {
      const [[row]] = await db.query(
        `SELECT e.*,
                emc.modo_contratacao AS emc_modo_contratacao,
                emc.tipo_rede AS emc_tipo_rede
           FROM escolas e
           LEFT JOIN escolas_modo_contratacao emc ON emc.escola_id = e.id
          WHERE e.id = ?
          LIMIT 1`,
        [escId]
      );
      if (row) escolaRow = row;
    } catch {
      try {
        const [[rowFallback]] = await db.query(
          "SELECT * FROM escolas WHERE id = ? LIMIT 1",
          [escId]
        );
        if (rowFallback) escolaRow = rowFallback;
      } catch {
        // ignore
      }
    }

    try {
      const [cfgRows] = await db.query(
        `SELECT chave, valor
           FROM configuracoes_escola
          WHERE escola_id = ?
            AND chave LIKE 'institucional.%'`,
        [escId]
      );
      for (const r of cfgRows || []) {
        if (r?.chave) configsMap.set(String(r.chave), String(r.valor ?? ""));
      }
    } catch {
      // silencioso se tabela não existir
    }
  }

  const perfil = inferirPerfilInstitucionalEscola(escolaRow, configsMap);
  const ehPublicaSeedf = Boolean(perfil.eh_publica_seedf);

  // Busca URLs cadastradas em escola_logos + buffers via logoHelper.js (convertidos p/ DataURL quando aplicável)
  let logoEsquerdaUrl = null;
  let logoDireitaUrl = null;

  if (escId > 0) {
    try {
      const [logoRows] = await db.query(
        "SELECT posicao, url_header, url_thumb FROM escola_logos WHERE escola_id = ? AND ativo = 1 AND posicao IN ('esquerda','direita') LIMIT 2",
        [escId]
      );
      const leftRow = (logoRows || []).find((l) => l.posicao === "esquerda");
      const rightRow = (logoRows || []).find((l) => l.posicao === "direita");
      logoEsquerdaUrl = leftRow?.url_header || leftRow?.url_thumb || null;
      logoDireitaUrl = rightRow?.url_header || rightRow?.url_thumb || null;
    } catch {
      // silencioso
    }

    // Se houver logo cadastrada, também tenta resolver Buffer PNG sanitizado via logoHelper.js para impressão offline/PDF sem CORS
    if (logoEsquerdaUrl || logoDireitaUrl) {
      try {
        const helperLogos = await getEscolaLogos(escId);
        const isLocalFallback = (asset) =>
          typeof asset === "string" &&
          (asset.includes("brasao-gdf") || asset.includes("logo-escola-right"));

        if (Buffer.isBuffer(helperLogos?.left)) {
          logoEsquerdaUrl = `data:image/png;base64,${helperLogos.left.toString("base64")}`;
        } else if (!ehPublicaSeedf && isLocalFallback(helperLogos?.left)) {
          logoEsquerdaUrl = logoEsquerdaUrl || null;
        }

        if (Buffer.isBuffer(helperLogos?.right)) {
          logoDireitaUrl = `data:image/png;base64,${helperLogos.right.toString("base64")}`;
        } else if (!ehPublicaSeedf && isLocalFallback(helperLogos?.right)) {
          logoDireitaUrl = logoDireitaUrl || null;
        }
      } catch {
        // mantém URL HTTP de escola_logos se o fetch remoto oscilar
      }
    }
  }

  const cidade = String(escolaRow?.cidade || "").trim();
  const uf = String(escolaRow?.estado || escolaRow?.uf || perfil.uf || "").trim();

  return {
    escola_id: escId,
    tipo_rede: perfil.tipo_rede,
    escola_origem: perfil.origem,
    eh_publica_seedf: ehPublicaSeedf,
    eh_privada: Boolean(perfil.eh_privada || perfil.origem === "particular"),
    nome_escola: String(escolaRow?.nome || escolaRow?.apelido || "").trim(),
    apelido_escola: String(escolaRow?.apelido || "").trim(),
    cnpj_escola: String(escolaRow?.cnpj || "").trim(),
    codigo_inep: String(escolaRow?.codigo_inep || escolaRow?.inep || "").trim(),
    cidade_uf: [cidade, uf].filter(Boolean).join(" - "),
    logo_esquerda_url: logoEsquerdaUrl,
    logo_direita_url: logoDireitaUrl,
  };
}

// ── GET /api/administrativo/bootstrap ────────────────────────────────────────
// Carrega em uma única requisição todos os dados persistidos da escola no MySQL
router.get("/bootstrap", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  try {
    await ensureAdministrativoTables(db);

    const [
      perfilInstitucional,
      [cfgRows],
      [srvRows],
      [occRows],
      [pontoRows],
      [memoRows],
    ] = await Promise.all([
      obterContextoInstitucionalAdministrativo(escolaId, db),
      db.query(
        "SELECT config_json, atualizado_em FROM administrativo_config_unidade WHERE escola_id = ? LIMIT 1",
        [escolaId]
      ),
      db.query(
        `SELECT servidor_uid, tipo_registro, ativo, excluido,
                status_certidao,
                DATE_FORMAT(certidao_data_emissao, '%Y-%m-%d') AS certidao_data_emissao,
                DATE_FORMAT(certidao_data_vencimento, '%Y-%m-%d') AS certidao_data_vencimento,
                certidao_protocolo,
                capacitado_primeiros_socorros,
                DATE_FORMAT(data_ultima_capacitacao, '%Y-%m-%d') AS data_ultima_capacitacao,
                dados_json
           FROM administrativo_servidores
          WHERE escola_id = ?
          ORDER BY id ASC`,
        [escolaId]
      ),
      db.query(
        "SELECT ocorrencia_uid, dados_json FROM administrativo_ocorrencias WHERE escola_id = ? ORDER BY data_inicio DESC, id DESC",
        [escolaId]
      ),
      db.query(
        "SELECT DATE_FORMAT(data_iso, '%Y-%m-%d') AS data_iso, servidor_id, dados_json FROM administrativo_ponto_diario WHERE escola_id = ?",
        [escolaId]
      ),
      db.query(
        "SELECT memorando_uid, tipo_memo, dados_json FROM administrativo_memorandos WHERE escola_id = ? ORDER BY data_emissao DESC, id DESC",
        [escolaId]
      ),
    ]);

    let configUnidade =
      cfgRows.length > 0 ? safeJsonParse(cfgRows[0].config_json, null) : null;

    // Sanitização White-Label para escolas não vinculadas à SEEDF (remove defaults do GDF caso tenham sido cacheados)
    if (configUnidade && !perfilInstitucional.eh_publica_seedf) {
      configUnidade = { ...configUnidade };
      if (configUnidade.modoLogoCabecalho === "brasao_gdf") {
        configUnidade.modoLogoCabecalho = "logo_escola";
      }
      if (configUnidade.cnpjOrgao === "00.394.676/0001-07") {
        configUnidade.cnpjOrgao = perfilInstitucional.cnpj_escola || "";
      }
      if (
        String(configUnidade.orgaoTitulo || "").toUpperCase() ===
        "SECRETARIA DE ESTADO DE EDUCAÇÃO"
      ) {
        configUnidade.orgaoTitulo =
          perfilInstitucional.nome_escola || "INSTITUIÇÃO DE ENSINO";
      }
    }

    const customStaff = [];
    const overrides = {};

    for (const row of srvRows) {
      const uid = String(row.servidor_uid || "");
      if (!uid || MOCK_STAFF_IDS.has(uid)) continue;
      const parsed = safeJsonParse(row.dados_json, {});
      if (!parsed || typeof parsed !== "object") continue;

      const normalizado = normalizarConformidadeLegalServidor(parsed, row);

      if (row.tipo_registro === "override" || uid.startsWith("sys-") || uid.startsWith("cpf:")) {
        overrides[uid] = {
          ...normalizado,
          id: uid,
          ...(Number(row.excluido) === 1 ? { _deleted: true } : {}),
        };
      } else if (Number(row.excluido) !== 1 && !normalizado._deleted) {
        customStaff.push({
          ...normalizado,
          id: uid,
          ativo:
            normalizado.ativo !== undefined
              ? Boolean(normalizado.ativo)
              : Number(row.ativo) === 1,
        });
      }
    }

    const ocorrencias = [];
    for (const row of occRows) {
      const uid = String(row.ocorrencia_uid || "");
      if (!uid || MOCK_OCC_IDS.has(uid)) continue;
      const parsed = safeJsonParse(row.dados_json, null);
      if (parsed && typeof parsed === "object") {
        ocorrencias.push({
          ...parsed,
          id: uid,
        });
      }
    }

    const pontoDiario = {};
    for (const row of pontoRows) {
      const dt = String(row.data_iso || "").slice(0, 10);
      const srvId = String(row.servidor_id || "");
      if (!dt || !srvId) continue;
      const parsed = safeJsonParse(row.dados_json, null);
      if (parsed && typeof parsed === "object") {
        if (!pontoDiario[dt]) pontoDiario[dt] = {};
        pontoDiario[dt][srvId] = parsed;
      }
    }

    const memorandos = [];
    for (const row of memoRows) {
      const uid = String(row.memorando_uid || "");
      if (!uid) continue;
      const tipoMemoRow = String(row.tipo_memo || "devolucao").toLowerCase();
      // Isola Memorando de Devolução SEEDF estritamente para PUBLICA_SEEDF
      if (!perfilInstitucional.eh_publica_seedf && tipoMemoRow === "devolucao") {
        continue;
      }
      const parsed = safeJsonParse(row.dados_json, null);
      if (parsed && typeof parsed === "object") {
        if (
          !perfilInstitucional.eh_publica_seedf &&
          String(parsed.tipo_memo || "devolucao").toLowerCase() === "devolucao"
        ) {
          continue;
        }
        memorandos.push({
          ...parsed,
          id: uid,
        });
      }
    }

    return res.json({
      ok: true,
      escola_id: escolaId,
      perfilInstitucional,
      configUnidade,
      customStaff,
      overrides,
      ocorrencias,
      pontoDiario,
      memorandos,
    });
  } catch (err) {
    console.error("[ADMINISTRATIVO][BOOTSTRAP]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao carregar dados do módulo administrativo.",
    });
  }
});

// ── PUT /api/administrativo/config-unidade ───────────────────────────────────
// Salva a configuração de cabeçalho, brasão, horários e assinaturas da unidade
router.put("/config-unidade", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const config = req.body?.config || req.body;
  if (!config || typeof config !== "object") {
    return res.status(400).json({ ok: false, message: "Objeto de configuração inválido." });
  }

  const usuarioNome =
    req.user?.nome || req.body?.atualizado_por || "Gestão Escolar";

  try {
    await ensureAdministrativoTables(db);

    const payloadJson = JSON.stringify(config);
    await db.query(
      `INSERT INTO administrativo_config_unidade (escola_id, config_json, atualizado_por)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         config_json = VALUES(config_json),
         atualizado_por = VALUES(atualizado_por),
         atualizado_em = CURRENT_TIMESTAMP`,
      [escolaId, payloadJson, String(usuarioNome).slice(0, 200)]
    );

    return res.json({
      ok: true,
      message: "Configurações da unidade escolar salvas com sucesso.",
    });
  } catch (err) {
    console.error("[ADMINISTRATIVO][CONFIG_UNIDADE]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao salvar configurações da unidade escolar.",
    });
  }
});

// ── POST /api/administrativo/servidores ──────────────────────────────────────
// Cria ou atualiza um servidor customizado (terceirizado/voluntário) ou override SIGEP
router.post("/servidores", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const dados = req.body?.servidor || req.body;
  if (!dados || typeof dados !== "object") {
    return res.status(400).json({ ok: false, message: "Dados do servidor inválidos." });
  }

  const uid = String(dados.id || `adm-serv-${Date.now()}`).trim();
  const isOverride =
    req.body?.tipo_registro === "override" ||
    uid.startsWith("sys-") ||
    uid.startsWith("cpf:");
  const tipoRegistro = isOverride ? "override" : "custom";

  const cpfLimpo = limparCPF(dados.cpf);
  const nome = dados.nome ? String(dados.nome).trim().slice(0, 255) : null;
  const matricula = dados.matricula ? String(dados.matricula).trim().slice(0, 60) : null;
  const categoria = dados.categoria ? String(dados.categoria).trim().slice(0, 60) : null;
  const vinculo = dados.vinculo ? String(dados.vinculo).trim().slice(0, 60) : null;
  const ativo = dados.ativo === false ? 0 : 1;
  const excluido = dados._deleted ? 1 : 0;

  const dadosConformidade = normalizarConformidadeLegalServidor(dados);
  const objetoFinal = {
    ...dadosConformidade,
    id: uid,
    ...(cpfLimpo ? { cpf: cpfLimpo } : {}),
    atualizado_em: new Date().toISOString(),
  };

  try {
    await ensureAdministrativoTables(db);

    await db.query(
      `INSERT INTO administrativo_servidores
        (escola_id, servidor_uid, tipo_registro, cpf, nome, matricula, categoria, vinculo,
         status_certidao, certidao_data_emissao, certidao_data_vencimento, certidao_protocolo,
         capacitado_primeiros_socorros, data_ultima_capacitacao,
         ativo, excluido, dados_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         tipo_registro = VALUES(tipo_registro),
         cpf = COALESCE(VALUES(cpf), cpf),
         nome = COALESCE(VALUES(nome), nome),
         matricula = COALESCE(VALUES(matricula), matricula),
         categoria = COALESCE(VALUES(categoria), categoria),
         vinculo = COALESCE(VALUES(vinculo), vinculo),
         status_certidao = VALUES(status_certidao),
         certidao_data_emissao = VALUES(certidao_data_emissao),
         certidao_data_vencimento = VALUES(certidao_data_vencimento),
         certidao_protocolo = VALUES(certidao_protocolo),
         capacitado_primeiros_socorros = VALUES(capacitado_primeiros_socorros),
         data_ultima_capacitacao = VALUES(data_ultima_capacitacao),
         ativo = VALUES(ativo),
         excluido = VALUES(excluido),
         dados_json = VALUES(dados_json),
         atualizado_em = CURRENT_TIMESTAMP`,
      [
        escolaId,
        uid,
        tipoRegistro,
        cpfLimpo || null,
        nome,
        matricula,
        categoria,
        vinculo,
        objetoFinal.status_certidao,
        objetoFinal.certidao_data_emissao,
        objetoFinal.certidao_data_vencimento,
        objetoFinal.certidao_protocolo || null,
        objetoFinal.capacitado_primeiros_socorros ? 1 : 0,
        objetoFinal.data_ultima_capacitacao,
        ativo,
        excluido,
        JSON.stringify(objetoFinal),
      ]
    );

    return res.json({
      ok: true,
      servidor_uid: uid,
      tipo_registro: tipoRegistro,
      servidor: objetoFinal,
    });
  } catch (err) {
    console.error("[ADMINISTRATIVO][SALVAR_SERVIDOR]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao salvar servidor no banco de dados.",
    });
  }
});

// ── DELETE /api/administrativo/servidores/:uid ───────────────────────────────
// Remove servidor customizado ou marca servidor sincronizado como oculto (_deleted)
router.delete("/servidores/:uid", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const uid = String(req.params.uid || "").trim();

  if (!escolaId || !uid) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureAdministrativoTables(db);

    if (uid.startsWith("sys-") || uid.startsWith("cpf:")) {
      const [rows] = await db.query(
        "SELECT dados_json FROM administrativo_servidores WHERE escola_id = ? AND servidor_uid = ? LIMIT 1",
        [escolaId, uid]
      );
      const atual = rows.length ? safeJsonParse(rows[0].dados_json, {}) : {};
      const novoJson = JSON.stringify({
        ...atual,
        id: uid,
        _deleted: true,
        atualizado_em: new Date().toISOString(),
      });

      await db.query(
        `INSERT INTO administrativo_servidores
          (escola_id, servidor_uid, tipo_registro, ativo, excluido, dados_json)
         VALUES (?, ?, 'override', 0, 1, ?)
         ON DUPLICATE KEY UPDATE
           excluido = 1,
           ativo = 0,
           dados_json = VALUES(dados_json),
           atualizado_em = CURRENT_TIMESTAMP`,
        [escolaId, uid, novoJson]
      );
    } else {
      await db.query(
        "DELETE FROM administrativo_servidores WHERE escola_id = ? AND servidor_uid = ?",
        [escolaId, uid]
      );
    }

    return res.json({ ok: true, servidor_uid: uid });
  } catch (err) {
    console.error("[ADMINISTRATIVO][EXCLUIR_SERVIDOR]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao excluir servidor.",
    });
  }
});

// ── POST /api/administrativo/ocorrencias ─────────────────────────────────────
// Salva 1 ocorrência ou um lote de ocorrências (Lançamento em Lote por categoria)
router.post("/ocorrencias", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const listaEntrada = Array.isArray(req.body?.ocorrencias)
    ? req.body.ocorrencias
    : req.body?.ocorrencia
    ? [req.body.ocorrencia]
    : [req.body];

  const itensValidos = listaEntrada.filter(
    (item) => item && typeof item === "object" && item.servidor_id
  );

  if (itensValidos.length === 0) {
    return res.status(400).json({
      ok: false,
      message: "Nenhuma ocorrência válida informada.",
    });
  }

  try {
    await ensureAdministrativoTables(db);

    const salvos = [];
    for (let i = 0; i < itensValidos.length; i++) {
      const item = itensValidos[i];
      const uid = String(
        item.id ||
          `occ-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`
      ).trim();
      const loteId = item.lote_id ? String(item.lote_id).trim().slice(0, 100) : null;
      const servidorId = String(item.servidor_id).trim().slice(0, 100);
      const servidorNome = item.servidor_nome
        ? String(item.servidor_nome).trim().slice(0, 255)
        : null;
      const servidorCargo = item.servidor_cargo
        ? String(item.servidor_cargo).trim().slice(0, 255)
        : null;
      const servidorCategoria = item.servidor_categoria
        ? String(item.servidor_categoria).trim().slice(0, 60)
        : null;
      const tipo = String(item.tipo || "abono").trim().slice(0, 50);
      const subtipo = String(item.subtipo || "Abono").trim().slice(0, 255);
      const status = String(item.status || "aprovado").trim().slice(0, 50);
      const dataInicio = normalizarDataIso(item.data_inicio);
      const dataFim = normalizarDataIso(item.data_fim || dataInicio);
      const dias = Math.max(1, Number(item.dias) || 1);
      const criadoPor = item.autorizado_por
        ? String(item.autorizado_por).trim().slice(0, 200)
        : req.user?.nome || null;

      const objetoFinal = {
        ...item,
        id: uid,
        servidor_id: servidorId,
        tipo,
        subtipo,
        status,
        data_inicio: dataInicio,
        data_fim: dataFim,
        dias,
        criado_em: item.criado_em || new Date().toISOString().slice(0, 10),
        atualizado_em: new Date().toISOString(),
      };

      await db.query(
        `INSERT INTO administrativo_ocorrencias
          (escola_id, ocorrencia_uid, lote_id, servidor_id, servidor_nome, servidor_cargo, servidor_categoria, tipo, subtipo, status, data_inicio, data_fim, dias, dados_json, criado_por)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           lote_id = VALUES(lote_id),
           servidor_id = VALUES(servidor_id),
           servidor_nome = VALUES(servidor_nome),
           servidor_cargo = VALUES(servidor_cargo),
           servidor_categoria = VALUES(servidor_categoria),
           tipo = VALUES(tipo),
           subtipo = VALUES(subtipo),
           status = VALUES(status),
           data_inicio = VALUES(data_inicio),
           data_fim = VALUES(data_fim),
           dias = VALUES(dias),
           dados_json = VALUES(dados_json),
           criado_por = COALESCE(VALUES(criado_por), criado_por),
           atualizado_em = CURRENT_TIMESTAMP`,
        [
          escolaId,
          uid,
          loteId,
          servidorId,
          servidorNome,
          servidorCargo,
          servidorCategoria,
          tipo,
          subtipo,
          status,
          dataInicio,
          dataFim,
          dias,
          JSON.stringify(objetoFinal),
          criadoPor,
        ]
      );

      salvos.push(objetoFinal);
    }

    return res.json({
      ok: true,
      quantidade: salvos.length,
      ocorrencias: salvos,
    });
  } catch (err) {
    console.error("[ADMINISTRATIVO][SALVAR_OCORRENCIA]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao salvar ocorrência administrativa.",
    });
  }
});

// ── PATCH /api/administrativo/ocorrencias/lote/:loteId/status ────────────────
// Cancela ou altera o status de todas as ocorrências pertencentes a um Lançamento em Lote
router.patch("/ocorrencias/lote/:loteId/status", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const loteId = String(req.params.loteId || "").trim();
  const novoStatus = String(req.body?.status || "").trim();
  const idsExtras = Array.isArray(req.body?.ids)
    ? req.body.ids.map((x) => String(x || "").trim()).filter(Boolean)
    : [];

  if (!escolaId || (!loteId && idsExtras.length === 0) || !novoStatus) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureAdministrativoTables(db);

    const [rows] = idsExtras.length
      ? await db.query(
          "SELECT ocorrencia_uid, dados_json FROM administrativo_ocorrencias WHERE escola_id = ? AND (lote_id = ? OR ocorrencia_uid IN (?))",
          [escolaId, loteId, idsExtras]
        )
      : await db.query(
          "SELECT ocorrencia_uid, dados_json FROM administrativo_ocorrencias WHERE escola_id = ? AND lote_id = ?",
          [escolaId, loteId]
        );

    for (const r of rows) {
      const atual = safeJsonParse(r.dados_json, {});
      const atualizado = {
        ...atual,
        id: r.ocorrencia_uid,
        status: novoStatus,
        atualizado_em: new Date().toISOString(),
      };
      await db.query(
        "UPDATE administrativo_ocorrencias SET status = ?, dados_json = ?, atualizado_em = CURRENT_TIMESTAMP WHERE escola_id = ? AND ocorrencia_uid = ?",
        [novoStatus, JSON.stringify(atualizado), escolaId, r.ocorrencia_uid]
      );
    }

    return res.json({
      ok: true,
      lote_id: loteId,
      status: novoStatus,
      atualizados: rows.length,
    });
  } catch (err) {
    console.error("[ADMINISTRATIVO][STATUS_LOTE_OCORRENCIA]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao atualizar status do lançamento em lote.",
    });
  }
});

// ── DELETE /api/administrativo/ocorrencias/lote/:loteId ──────────────────────
// Exclui definitivamente todas as ocorrências pertencentes a um Lançamento em Lote
router.delete("/ocorrencias/lote/:loteId", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const loteId = String(req.params.loteId || "").trim();
  const idsExtras = Array.isArray(req.body?.ids)
    ? req.body.ids.map((x) => String(x || "").trim()).filter(Boolean)
    : [];

  if (!escolaId || (!loteId && idsExtras.length === 0)) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureAdministrativoTables(db);
    let result;
    if (idsExtras.length > 0) {
      [result] = await db.query(
        "DELETE FROM administrativo_ocorrencias WHERE escola_id = ? AND (lote_id = ? OR ocorrencia_uid IN (?))",
        [escolaId, loteId, idsExtras]
      );
    } else {
      [result] = await db.query(
        "DELETE FROM administrativo_ocorrencias WHERE escola_id = ? AND lote_id = ?",
        [escolaId, loteId]
      );
    }
    return res.json({
      ok: true,
      lote_id: loteId,
      excluidos: result?.affectedRows || 0,
    });
  } catch (err) {
    console.error("[ADMINISTRATIVO][EXCLUIR_LOTE_OCORRENCIA]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao excluir lançamento em lote.",
    });
  }
});

// ── PATCH /api/administrativo/ocorrencias/:uid/status ────────────────────────
router.patch("/ocorrencias/:uid/status", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const uid = String(req.params.uid || "").trim();
  const novoStatus = String(req.body?.status || "").trim();

  if (!escolaId || !uid || !novoStatus) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureAdministrativoTables(db);

    const [rows] = await db.query(
      "SELECT dados_json FROM administrativo_ocorrencias WHERE escola_id = ? AND ocorrencia_uid = ? LIMIT 1",
      [escolaId, uid]
    );

    if (!rows.length) {
      return res.status(404).json({ ok: false, message: "Ocorrência não encontrada." });
    }

    const atual = safeJsonParse(rows[0].dados_json, {});
    const atualizado = {
      ...atual,
      id: uid,
      status: novoStatus,
      atualizado_em: new Date().toISOString(),
    };

    await db.query(
      "UPDATE administrativo_ocorrencias SET status = ?, dados_json = ?, atualizado_em = CURRENT_TIMESTAMP WHERE escola_id = ? AND ocorrencia_uid = ?",
      [novoStatus, JSON.stringify(atualizado), escolaId, uid]
    );

    return res.json({ ok: true, ocorrencia_uid: uid, status: novoStatus });
  } catch (err) {
    console.error("[ADMINISTRATIVO][STATUS_OCORRENCIA]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao atualizar status da ocorrência.",
    });
  }
});

// ── DELETE /api/administrativo/ocorrencias/:uid ──────────────────────────────
router.delete("/ocorrencias/:uid", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const uid = String(req.params.uid || "").trim();

  if (!escolaId || !uid) {
    return res.status(400).json({ ok: false, message: "Parâmetros inválidos." });
  }

  try {
    await ensureAdministrativoTables(db);
    await db.query(
      "DELETE FROM administrativo_ocorrencias WHERE escola_id = ? AND ocorrencia_uid = ?",
      [escolaId, uid]
    );
    return res.json({ ok: true, ocorrencia_uid: uid });
  } catch (err) {
    console.error("[ADMINISTRATIVO][EXCLUIR_OCORRENCIA]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao excluir ocorrência.",
    });
  }
});

// ── POST /api/administrativo/ponto ───────────────────────────────────────────
// Salva 1 ou vários registros de ponto diário
router.post("/ponto", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const entries = Array.isArray(req.body?.entries)
    ? req.body.entries
    : req.body?.data_iso && req.body?.servidor_id
    ? [req.body]
    : [];

  if (entries.length === 0) {
    return res.status(400).json({ ok: false, message: "Nenhum registro de ponto informado." });
  }

  try {
    await ensureAdministrativoTables(db);

    for (const entry of entries) {
      const dt = normalizarDataIso(entry.data_iso);
      const srvId = String(entry.servidor_id || "").trim().slice(0, 100);
      if (!dt || !srvId) continue;
      const dados = entry.dados || {};

      await db.query(
        `INSERT INTO administrativo_ponto_diario (escola_id, data_iso, servidor_id, dados_json)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           dados_json = VALUES(dados_json),
           atualizado_em = CURRENT_TIMESTAMP`,
        [escolaId, dt, srvId, JSON.stringify(dados)]
      );
    }

    return res.json({ ok: true, quantidade: entries.length });
  } catch (err) {
    console.error("[ADMINISTRATIVO][SALVAR_PONTO]", err);
    return res.status(500).json({
      ok: false,
      message: "Erro ao salvar registro de ponto.",
    });
  }
});

// ── POST /api/administrativo/sync-local ──────────────────────────────────────
// Migração automática transparente: sincroniza dados reais já salvos no navegador
// da escola (ignorando os mocks antigos) para o banco MySQL sem sobrescrever o que
// já estiver salvo no banco.
router.post("/sync-local", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const {
    configUnidade,
    customStaff = [],
    overrides = {},
    ocorrencias = [],
  } = req.body || {};

  try {
    await ensureAdministrativoTables(db);

    // 1. Config da Unidade (só insere se ainda não houver no banco)
    if (configUnidade && typeof configUnidade === "object") {
      await db.query(
        `INSERT IGNORE INTO administrativo_config_unidade (escola_id, config_json, atualizado_por)
         VALUES (?, ?, ?)`,
        [
          escolaId,
          JSON.stringify(configUnidade),
          req.user?.nome || "Sincronização Automática",
        ]
      );
    }

    // 2. Custom Staff (ignora mocks adm-terc-1..adm-serv-4)
    if (Array.isArray(customStaff)) {
      for (const srv of customStaff) {
        if (!srv || !srv.id || MOCK_STAFF_IDS.has(String(srv.id))) continue;
        const uid = String(srv.id).trim();
        await db.query(
          `INSERT IGNORE INTO administrativo_servidores
            (escola_id, servidor_uid, tipo_registro, cpf, nome, matricula, categoria, vinculo, ativo, excluido, dados_json)
           VALUES (?, ?, 'custom', ?, ?, ?, ?, ?, ?, 0, ?)`,
          [
            escolaId,
            uid,
            limparCPF(srv.cpf) || null,
            srv.nome ? String(srv.nome).slice(0, 255) : null,
            srv.matricula ? String(srv.matricula).slice(0, 60) : null,
            srv.categoria ? String(srv.categoria).slice(0, 60) : null,
            srv.vinculo ? String(srv.vinculo).slice(0, 60) : null,
            srv.ativo === false ? 0 : 1,
            JSON.stringify(srv),
          ]
        );
      }
    }

    // 3. Overrides de servidores do sistema
    if (overrides && typeof overrides === "object") {
      for (const [uid, ov] of Object.entries(overrides)) {
        if (!uid || !ov || typeof ov !== "object") continue;
        await db.query(
          `INSERT IGNORE INTO administrativo_servidores
            (escola_id, servidor_uid, tipo_registro, cpf, nome, matricula, categoria, vinculo, ativo, excluido, dados_json)
           VALUES (?, ?, 'override', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            escolaId,
            String(uid).trim(),
            limparCPF(ov.cpf) || null,
            ov.nome ? String(ov.nome).slice(0, 255) : null,
            ov.matricula ? String(ov.matricula).slice(0, 60) : null,
            ov.categoria ? String(ov.categoria).slice(0, 60) : null,
            ov.vinculo ? String(ov.vinculo).slice(0, 60) : null,
            ov.ativo === false ? 0 : 1,
            ov._deleted ? 1 : 0,
            JSON.stringify({ ...ov, id: uid }),
          ]
        );
      }
    }

    // 4. Ocorrências (ignora mocks occ-seed-1..occ-seed-4)
    if (Array.isArray(ocorrencias)) {
      for (const occ of ocorrencias) {
        if (!occ || !occ.id || !occ.servidor_id || MOCK_OCC_IDS.has(String(occ.id))) {
          continue;
        }
        const uid = String(occ.id).trim();
        const dtIni = normalizarDataIso(occ.data_inicio);
        const dtFim = normalizarDataIso(occ.data_fim || dtIni);
        await db.query(
          `INSERT IGNORE INTO administrativo_ocorrencias
            (escola_id, ocorrencia_uid, lote_id, servidor_id, servidor_nome, servidor_cargo, servidor_categoria, tipo, subtipo, status, data_inicio, data_fim, dias, dados_json, criado_por)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            escolaId,
            uid,
            occ.lote_id ? String(occ.lote_id).slice(0, 100) : null,
            String(occ.servidor_id).slice(0, 100),
            occ.servidor_nome ? String(occ.servidor_nome).slice(0, 255) : null,
            occ.servidor_cargo ? String(occ.servidor_cargo).slice(0, 255) : null,
            occ.servidor_categoria ? String(occ.servidor_categoria).slice(0, 60) : null,
            String(occ.tipo || "abono").slice(0, 50),
            String(occ.subtipo || "Abono").slice(0, 255),
            String(occ.status || "aprovado").slice(0, 50),
            dtIni,
            dtFim,
            Math.max(1, Number(occ.dias) || 1),
            JSON.stringify(occ),
            occ.autorizado_por ? String(occ.autorizado_por).slice(0, 200) : null,
          ]
        );
      }
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error("[ADMINISTRATIVO][SYNC_LOCAL]", err);
    return res.status(500).json({ ok: false, message: "Erro ao sincronizar dados locais." });
  }
});

// ── POST /api/administrativo/memorandos ──────────────────────────────────────
// Cria ou atualiza um memorando administrativo (ex: Memorando de Devolução SEEDF)
router.post("/memorandos", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  if (!escolaId) {
    return res.status(400).json({ ok: false, message: "escola_id é obrigatório." });
  }

  const { memorando } = req.body || {};
  if (!memorando || typeof memorando !== "object") {
    return res.status(400).json({ ok: false, message: "Dados do memorando são obrigatórios." });
  }

  const uid = String(
    memorando.id || `memo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  ).trim();
  const payload = { ...memorando, id: uid };
  const dataEmissao = normalizarDataIso(memorando.data_emissao || memorando.ultimo_dia_frequencia);

  try {
    await ensureAdministrativoTables(db);
    const perfilInstitucional = await obterContextoInstitucionalAdministrativo(
      escolaId,
      db
    );
    const tipoMemoNorm = String(memorando.tipo_memo || "devolucao")
      .trim()
      .toLowerCase();
    if (!perfilInstitucional.eh_publica_seedf && tipoMemoNorm === "devolucao") {
      return res.status(403).json({
        ok: false,
        code: "FORBIDDEN_REDE_PRIVADA",
        message:
          "O Memorando de Devolução UNIGEP/SEEDF é exclusivo de unidades da rede pública do DF (PUBLICA_SEEDF).",
      });
    }
    await db.query(
      `INSERT INTO administrativo_memorandos
        (escola_id, memorando_uid, tipo_memo, numero_memo, servidor_id, servidor_nome, data_emissao, dados_json, criado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        tipo_memo     = VALUES(tipo_memo),
        numero_memo   = VALUES(numero_memo),
        servidor_id   = VALUES(servidor_id),
        servidor_nome = VALUES(servidor_nome),
        data_emissao  = VALUES(data_emissao),
        dados_json    = VALUES(dados_json)`,
      [
        escolaId,
        uid,
        String(memorando.tipo_memo || "devolucao").slice(0, 60),
        memorando.numero_memo ? String(memorando.numero_memo).slice(0, 80) : "SN/2026",
        memorando.servidor_id ? String(memorando.servidor_id).slice(0, 100) : null,
        memorando.servidor_nome ? String(memorando.servidor_nome).slice(0, 255) : null,
        dataEmissao,
        JSON.stringify(payload),
        memorando.criado_por || req.user?.nome || "Gestão Administrativa",
      ]
    );
    return res.json({ ok: true, id: uid, memorando: payload });
  } catch (err) {
    console.error("[ADMINISTRATIVO][SAVE_MEMORANDO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao salvar memorando." });
  }
});

// ── DELETE /api/administrativo/memorandos/:uid ───────────────────────────────
router.delete("/memorandos/:uid", async (req, res) => {
  const db = req.db || pool;
  const escolaId = getEscolaId(req);
  const uid = String(req.params.uid || "").trim();
  if (!escolaId || !uid) {
    return res.status(400).json({ ok: false, message: "escola_id e uid são obrigatórios." });
  }

  try {
    await ensureAdministrativoTables(db);
    await db.query(
      "DELETE FROM administrativo_memorandos WHERE escola_id = ? AND memorando_uid = ?",
      [escolaId, uid]
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error("[ADMINISTRATIVO][DELETE_MEMORANDO]", err);
    return res.status(500).json({ ok: false, message: "Erro ao excluir memorando." });
  }
});

export default router;

