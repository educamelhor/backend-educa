// middleware/verificarRegional.js
// ============================================================================
// Isolamento Territorial Estrito — Coordenações Regionais de Ensino (CRE / SEEDF)
// Garante que apenas tokens autenticados com scope="cre" e regional_id válido
// acessem as rotas /api/cre/*, bloqueando tokens escolares ou de outras esferas.
// ============================================================================

import pool from "../db.js";
import { PERFIS_CRE } from "../services/creUniagService.js";

export { PERFIS_CRE };

export const CARGOS_CRE_LABELS = Object.freeze({
  coordenador_regional: "Coordenador(a) Geral da Regional",
  chefe_unieb: "Chefe de Educação Básica (UNIEB)",
  chefe_uniplat: "Chefe de Planejamento e Tecnologia (UNIPLAT)",
  chefe_unigep: "Chefe de Gestão de Pessoas (UNIGEP)",
  chefe_uniae: "Chefe de Infraestrutura e Apoio (UNIAE)",
  chefe_uniag: "Chefe de Administração Geral (UNIAG)",
  servidor_uniag: "Servidor(a) UNIAG • Prestação de Contas",
});

// Cargos subordinados a um setor (sem chefia): herdam a habilitação do setor na Regional
const CARGOS_SUBORDINADOS_SETOR_SIGLA = Object.freeze({
  servidor_uniag: "UNIAG",
});

// Cargos efetivamente pré-cadastrados pelo CEO (o Coordenador Geral não utiliza o portal)
export const CARGOS_SETOR_CRE_SIGLA = Object.freeze({
  chefe_unieb: "UNIEB",
  chefe_uniplat: "UNIPLAT",
  chefe_unigep: "UNIGEP",
  chefe_uniae: "UNIAE",
  chefe_uniag: "UNIAG",
});

export const MODULOS_CRE_VALIDOS = new Set([
  "cre",
  "cre.gabinete",
  "cre.uniag",
]);

let _regionalModulosTableEnsured = false;

export async function ensureRegionalModulosTable(dbConn = pool) {
  if (_regionalModulosTableEnsured) return;
  try {
    await dbConn.query(`
      CREATE TABLE IF NOT EXISTS regional_cargo_modulos (
        id             INT AUTO_INCREMENT PRIMARY KEY,
        regional_id    INT NOT NULL,
        cargo_regional VARCHAR(60) NOT NULL,
        modulo         VARCHAR(100) NOT NULL,
        ativo          TINYINT(1) NOT NULL DEFAULT 0,
        updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_rcm (regional_id, cargo_regional, modulo),
        INDEX idx_rcm_reg_cargo (regional_id, cargo_regional)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    _regionalModulosTableEnsured = true;
  } catch (err) {
    _regionalModulosTableEnsured = true;
    if (!String(err?.message || "").includes("already exists")) {
      console.warn("[verificarRegional] Aviso auto-migrate regional_cargo_modulos:", err?.message);
    }
  }
}

export function resolveModulosCre(cargoRegional) {
  const cargo = String(cargoRegional || "coordenador_regional").toLowerCase().trim();
  // Padrão seguro quando o CEO ainda não customizou aquela CRE/cargo no banco
  if (cargo === "coordenador_regional" || cargo === "chefe_uniag") {
    return ["cre", "cre.gabinete", "cre.uniag"];
  }
  // Servidor(a) da UNIAG: acessa somente a própria carteira (sem visão financeira da rede no Gabinete)
  if (cargo === "servidor_uniag") {
    return ["cre", "cre.uniag"];
  }
  return ["cre", "cre.gabinete"];
}

export async function resolveModulosCreDinamico(dbConn, regionalId, cargoRegional) {
  const cargo = String(cargoRegional || "coordenador_regional").toLowerCase().trim();
  const regIdNum = Number(regionalId);
  if (!regIdNum || Number.isNaN(regIdNum) || regIdNum <= 0) {
    return resolveModulosCre(cargo);
  }
  try {
    const conn = dbConn || pool;
    await ensureRegionalModulosTable(conn);

    // Fonte única da verdade: setor desabilitado na Regional => cargo sem acesso algum
    const siglaCargo = CARGOS_SETOR_CRE_SIGLA[cargo] || CARGOS_SUBORDINADOS_SETOR_SIGLA[cargo];
    if (siglaCargo) {
      const [[reg]] = await conn.query("SELECT tipo FROM regionais WHERE id = ? LIMIT 1", [regIdNum]);
      let setores = [];
      try {
        const parsed = typeof reg?.tipo === "string" ? JSON.parse(reg.tipo) : reg?.tipo;
        if (Array.isArray(parsed)) setores = parsed.map((s) => String(s).toUpperCase());
      } catch {}
      const setoresValidos = setores.filter((s) => Object.values(CARGOS_SETOR_CRE_SIGLA).includes(s));
      if (setoresValidos.length > 0 && !setoresValidos.includes(siglaCargo)) {
        return [];
      }
    }

    const [rows] = await conn.query(
      "SELECT modulo, ativo FROM regional_cargo_modulos WHERE regional_id = ? AND cargo_regional = ?",
      [regIdNum, cargo]
    );
    if (!rows || rows.length === 0) {
      return resolveModulosCre(cargo);
    }
    const ativos = rows
      .filter((r) => Number(r.ativo) === 1 && MODULOS_CRE_VALIDOS.has(r.modulo))
      .map((r) => r.modulo);
    const temFilho = ativos.some((m) => m.startsWith("cre."));
    if (temFilho && !ativos.includes("cre")) {
      ativos.unshift("cre");
    }
    if (!temFilho) {
      return [];
    }
    return [...new Set(ativos)];
  } catch (err) {
    console.warn("[verificarRegional] Fallback padrão em resolveModulosCreDinamico:", err?.message);
    return resolveModulosCre(cargo);
  }
}

export async function verificarRegional(req, res, next) {
  try {
    if (req.method === "OPTIONS") return next();

    const scope = String(req.user?.scope || "").toLowerCase().trim();
    if (scope !== "cre") {
      return res.status(403).json({
        ok: false,
        message: "Acesso negado. Este ambiente é exclusivo de Coordenações Regionais de Ensino (CRE).",
      });
    }

    const regionalId = Number(req.user?.regional_id);
    if (!regionalId || Number.isNaN(regionalId) || regionalId <= 0) {
      return res.status(403).json({
        ok: false,
        message: "Regional não identificada no token de autenticação.",
      });
    }

    // ── Revogação imediata (Zero-Trust): o JWT só informa QUEM é; o banco decide SE ainda pode ──
    // Usuário desligado/bloqueado, cargo alterado, troca de Regional ou Regional inativa => HTTP 401
    const usuarioId = Number(req.user?.usuario_id || req.user?.usuarioId || req.user?.id || 0);
    const conta = await carregarContaCreAtual(req.db || pool, usuarioId);
    const cargoToken = String(req.user?.cargo_regional || "").toLowerCase().trim();
    const cargoBanco = String(conta?.cargo_regional || "coordenador_regional").toLowerCase().trim();

    const motivoRevogacao = !conta
      ? "Conta regional não localizada."
      : !PERFIS_CRE.has(String(conta.perfil || "").toLowerCase().trim())
      ? "Esta conta não pertence mais a uma Coordenação Regional."
      : Number(conta.ativo) !== 1 || conta.desligado_em
      ? "Seu acesso regional foi desativado pela chefia."
      : Number(conta.regional_id) !== regionalId
      ? "Seu vínculo de Regional foi alterado. Entre novamente."
      : String(conta.regional_status || "ativa").toLowerCase() !== "ativa"
      ? "Esta Coordenação Regional encontra-se bloqueada ou inativa."
      : cargoToken && cargoToken !== cargoBanco
      ? "Seu cargo regional foi alterado. Entre novamente."
      : null;

    if (motivoRevogacao) {
      return res.status(401).json({ ok: false, code: "SESSAO_CRE_REVOGADA", message: motivoRevogacao });
    }

    req.regional_id = regionalId;
    req.cargo_regional = cargoBanco;
    req.cargo_label = CARGOS_CRE_LABELS[cargoBanco] || "Gestor(a) Regional";
    req.cre_usuario = {
      id: Number(conta.id),
      nome: conta.nome || "",
      perfil: String(conta.perfil || "").toLowerCase().trim(),
    };
    req.modulos_cre = await resolveModulosCreDinamico(req.db || pool, regionalId, cargoBanco);

    return next();
  } catch (err) {
    console.error("❌ Erro em verificarRegional:", err?.message || err);
    return res.status(500).json({ ok: false, message: "Erro ao validar contexto regional." });
  }
}

let _colunaDesligadoGarantida = false;

async function carregarContaCreAtual(db, usuarioId) {
  if (!usuarioId || Number.isNaN(usuarioId) || usuarioId <= 0) return null;
  if (!_colunaDesligadoGarantida) {
    try { await db.query("ALTER TABLE usuarios ADD COLUMN desligado_em DATETIME DEFAULT NULL"); } catch {}
    _colunaDesligadoGarantida = true;
  }
  const [[row]] = await db.query(
    `SELECT u.id, u.nome, u.perfil, u.ativo, u.desligado_em, u.regional_id, u.cargo_regional,
            r.status AS regional_status
       FROM usuarios u
       LEFT JOIN regionais r ON r.id = u.regional_id
      WHERE u.id = ?
      LIMIT 1`,
    [usuarioId]
  );
  return row || null;
}

// Exige que o módulo CRE esteja liberado para o cargo (fonte: regional_cargo_modulos / padrão seguro)
export function exigirModuloCre(modulo) {
  return (req, res, next) => {
    const modulosCre = Array.isArray(req.modulos_cre) ? req.modulos_cre : [];
    if (modulosCre.includes(modulo)) return next();
    return res.status(403).json({
      ok: false,
      message: "Este módulo não está habilitado para o seu cargo nesta Regional.",
    });
  };
}

// Ações exclusivas da Chefia da UNIAG (equipe, carteiras, validação SEI)
export function exigirChefiaUniag(req, res, next) {
  const cargo = String(req.cargo_regional || "").toLowerCase().trim();
  const modulosCre = Array.isArray(req.modulos_cre) ? req.modulos_cre : [];
  if ((cargo === "chefe_uniag" || cargo === "coordenador_regional") && modulosCre.includes("cre.uniag")) {
    return next();
  }
  return res.status(403).json({
    ok: false,
    message: "Ação exclusiva da Chefia da UNIAG.",
  });
}

export function exigirCargoRegional(...cargosPermitidos) {
  const permitidos = new Set(cargosPermitidos.map((c) => String(c).toLowerCase().trim()));
  permitidos.add("coordenador_regional");

  return (req, res, next) => {
    const cargoAtual = String(req.cargo_regional || req.user?.cargo_regional || "").toLowerCase().trim();
    const modulosCre = Array.isArray(req.modulos_cre) ? req.modulos_cre : null;

    // Se o CEO modulou explicitamente no banco, respeita o módulo 'cre.uniag' para rotas UNIAG
    if (permitidos.has("chefe_uniag") && modulosCre) {
      if (modulosCre.includes("cre.uniag")) return next();
      return res.status(403).json({
        ok: false,
        message: "Módulo UNIAG não habilitado para o seu cargo nesta Regional.",
      });
    }

    if (!permitidos.has(cargoAtual)) {
      return res.status(403).json({
        ok: false,
        message: "Seu cargo regional não possui permissão para acessar esta unidade orgânica.",
      });
    }
    return next();
  };
}
