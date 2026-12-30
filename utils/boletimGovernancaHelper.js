// utils/boletimGovernancaHelper.js
// ============================================================================
// Governança Zero-Trust do Módulo Boletim (EDUCA MOBILE — Pais e Estudantes)
// Garante que notas, faltas, PDF e ranking de períodos bloqueados pela Direção
// (e ainda não atingidos pela data limite soberana do CEO) jamais saiam na API,
// protegendo 100% dos dispositivos (inclusive versões legadas sem OTA).
//
// Adequação Multi-Rede (Resolução nº 2/2023–CEDF & AGENTS.md §4.1/§4.2):
//   • Suporta regimes BIMESTRAL (1..4), TRIMESTRAL (1..3), SEMESTRAL (1..2),
//     ANUAL (1) e ETAPAS_CUSTOMIZADAS (1..12) parametrizados por escola/ano.
// ============================================================================

import {
  listarPoliticasAvaliativasEscola,
  obterQuantidadePeriodosPadrao,
} from "./politicaAvaliativaService.js";

export const BOLETIM_MOBILE_DEFAULTS = {
  "boletim.app.liberar_1bimestre": "1",
  "boletim.app.liberar_2bimestre": "1",
  "boletim.app.liberar_3bimestre": "0",
  "boletim.app.liberar_4bimestre": "0",
  "boletim.app.liberar_1trimestre": "1",
  "boletim.app.liberar_2trimestre": "1",
  "boletim.app.liberar_3trimestre": "0",
  "boletim.exibir_ano_anterior": "0",
  "boletim.exibir_media_rodape": "1",
  "boletim.exibir_faltas": "1",
  "boletim.exibir_ranking": "1",
};

export function isValorGovernancaAtivo(val, padrao = false) {
  if (val === undefined || val === null || val === "") return padrao;
  const s = String(val).trim().toLowerCase();
  return s === "1" || s === "true" || s === "sim" || s === "on";
}

/**
 * Verifica se um período avaliativo (1..N) está liberado pelas chaves de governança,
 * respeitando o regime temporal da escola (BIMESTRAL, TRIMESTRAL, SEMESTRAL, ANUAL, ETAPAS_CUSTOMIZADAS).
 */
export function isPeriodoLiberadoPorConfig(
  config,
  periodo,
  { regimeTemporal = "BIMESTRAL", quantidadePeriodos = 4 } = {}
) {
  const p = Number(periodo);
  const maxPeriodos = Math.max(
    1,
    Math.min(12, Number(quantidadePeriodos) || obterQuantidadePeriodosPadrao(regimeTemporal))
  );
  if (!Number.isInteger(p) || p < 1 || p > maxPeriodos) return false;
  if (!config || typeof config !== "object") {
    return p <= Math.min(2, maxPeriodos);
  }

  const regUpper = String(regimeTemporal || "BIMESTRAL").toUpperCase().trim();
  const chavesCandidatas = [];

  if (regUpper === "TRIMESTRAL") {
    chavesCandidatas.push(
      `boletim.app.liberar_${p}trimestre`,
      `boletim.liberar_${p}trimestre`
    );
  } else if (regUpper === "SEMESTRAL") {
    chavesCandidatas.push(
      `boletim.app.liberar_${p}semestre`,
      `boletim.liberar_${p}semestre`
    );
  }

  chavesCandidatas.push(
    `boletim.app.liberar_periodo_${p}`,
    `boletim.liberar_periodo_${p}`,
    `boletim.app.liberar_${p}bimestre`,
    `boletim.liberar_${p}bimestre`,
    `boletim.app.liberar_${p}`,
    `boletim.liberar_${p}`
  );

  for (const k of chavesCandidatas) {
    if (config[k] !== undefined && config[k] !== null && config[k] !== "") {
      return isValorGovernancaAtivo(config[k], false);
    }
  }

  return p <= Math.min(2, maxPeriodos);
}

// Mantido com assinatura original para 100% de retrocompatibilidade com rotas mobile
export function isBimestreLiberadoPorConfig(config, bimestre, opts = {}) {
  return isPeriodoLiberadoPorConfig(config, bimestre, opts);
}

export async function obterGovernancaBoletimEscola(db, escolaId, anoLetivo = null) {
  const escId = Number(escolaId);
  const hojeStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  }).format(new Date());
  const anoCorrente = Number(anoLetivo) || Number(hojeStr.slice(0, 4)) || new Date().getFullYear();

  const config = { ...BOLETIM_MOBILE_DEFAULTS };
  const datas_limite_ceo = { "1": null, "2": null, "3": null, "4": null };

  let politicaEscola = null;
  let regimeTemporalPredominante = "BIMESTRAL";
  let quantidadePeriodosMax = 4;
  let mediaAprovacaoPadrao = 5.0;
  let tipoRede = "PUBLICA_SEEDF";

  if (escId) {
    try {
      const [rows] = await db.query(
        `SELECT chave, valor FROM configuracoes_escola
         WHERE escola_id = ? AND (chave LIKE 'boletim.%' OR chave LIKE 'boletim.app.%')`,
        [escId]
      );
      for (const row of rows) {
        if (row?.chave) {
          config[row.chave] = String(row.valor ?? "");
        }
      }
    } catch (err) {
      console.warn(
        "[BOLETIM-GOV-HELPER] erro ao consultar configuracoes_escola:",
        err?.message
      );
    }

    try {
      politicaEscola = await listarPoliticasAvaliativasEscola(db, escId, anoCorrente);
      tipoRede = politicaEscola.tipo_rede || "PUBLICA_SEEDF";
      const polRef =
        politicaEscola.politicas_por_etapa?.EF_ANOS_FINAIS ||
        politicaEscola.politicas_por_etapa?.ENSINO_MEDIO ||
        politicaEscola.politicas_por_etapa?.EF_ANOS_INICIAIS ||
        null;
      if (polRef) {
        regimeTemporalPredominante = polRef.regime_temporal || "BIMESTRAL";
        quantidadePeriodosMax = Math.max(
          1,
          Number(polRef.quantidade_periodos) || obterQuantidadePeriodosPadrao(regimeTemporalPredominante)
        );
        mediaAprovacaoPadrao = Number(polRef.media_aprovacao) || (tipoRede === "PRIVADA" ? 6.0 : 5.0);
      }
      // Garante que o teto cubra todas as etapas ativas da escola (ex.: EM Bimestral + EF Trimestral)
      for (const polEtapa of Object.values(politicaEscola.politicas_por_etapa || {})) {
        if (Number(polEtapa?.quantidade_periodos) > quantidadePeriodosMax) {
          quantidadePeriodosMax = Number(polEtapa.quantidade_periodos);
        }
      }
    } catch (err) {
      console.warn(
        "[BOLETIM-GOV-HELPER] aviso ao resolver politica avaliativa:",
        err?.message
      );
    }
  }

  // Override do CEO: se a data limite do período já foi atingida no fuso de Brasília,
  // libera o período no app independentemente da chave local do diretor.
  try {
    const [tableCheck] = await db.query(
      "SHOW TABLES LIKE 'governanca_ceo_boletim_datas'"
    );
    if (tableCheck.length > 0) {
      const [datasRows] = await db.query(
        `SELECT bimestre, DATE_FORMAT(data_limite, '%Y-%m-%d') AS data_limite
         FROM governanca_ceo_boletim_datas`
      );
      for (const dr of datasRows) {
        if (dr?.data_limite) {
          datas_limite_ceo[String(dr.bimestre)] = dr.data_limite;
        }
      }
    }
  } catch (err) {
    console.warn(
      "[BOLETIM-GOV-HELPER] erro ao consultar governanca_ceo_boletim_datas:",
      err?.message
    );
  }

  for (let p = 1; p <= quantidadePeriodosMax; p++) {
    const dLim = datas_limite_ceo[String(p)];
    if (dLim && hojeStr >= dLim) {
      config[`boletim.app.liberar_${p}bimestre`] = "1";
      config[`boletim.app.liberar_${p}trimestre`] = "1";
      config[`boletim.app.liberar_periodo_${p}`] = "1";
    }
  }

  // Embute metadados de política avaliativa na própria config para consumo Zero-Trust por apps/frontends
  config["boletim.politica.tipo_rede"] = tipoRede;
  config["boletim.politica.regime_temporal"] = regimeTemporalPredominante;
  config["boletim.politica.quantidade_periodos"] = String(quantidadePeriodosMax);
  config["boletim.politica.media_aprovacao"] = String(mediaAprovacaoPadrao);

  const bimestresLiberados = new Set();
  for (let p = 1; p <= quantidadePeriodosMax; p++) {
    if (
      isPeriodoLiberadoPorConfig(config, p, {
        regimeTemporal: regimeTemporalPredominante,
        quantidadePeriodos: quantidadePeriodosMax,
      })
    ) {
      bimestresLiberados.add(p);
    }
  }

  return {
    config,
    datas_limite_ceo,
    bimestresLiberados,
    periodosLiberados: bimestresLiberados,
    bimestresLiberadosArray: Array.from(bimestresLiberados),
    periodosLiberadosArray: Array.from(bimestresLiberados),
    regime_temporal: regimeTemporalPredominante,
    quantidade_periodos: quantidadePeriodosMax,
    media_aprovacao: mediaAprovacaoPadrao,
    tipo_rede: tipoRede,
    politicas_por_etapa: politicaEscola?.politicas_por_etapa || null,
    anoCorrente,
    hojeStr,
  };
}

export function filtrarRowsBoletimPorGovernanca(rows, gov) {
  if (!Array.isArray(rows)) return [];
  if (!gov) return [];

  const { config, bimestresLiberados, anoCorrente } = gov;
  const exibirFaltas = isValorGovernancaAtivo(
    config?.["boletim.exibir_faltas"],
    true
  );

  const filtradas = [];
  for (const r of rows) {
    const anoRow = Number(r?.ano ?? r?.ano_ref ?? r?.ano_letivo);
    const bimRow = Number(r?.bimestre ?? r?.bim ?? r?.periodo);

    // No ano letivo corrente (ou futuro), remove na origem qualquer período bloqueado
    if (!Number.isFinite(anoRow) || anoRow >= anoCorrente) {
      if (!bimestresLiberados.has(bimRow)) {
        continue;
      }
    }

    if (!exibirFaltas) {
      filtradas.push({ ...r, faltas: null });
    } else {
      filtradas.push(r);
    }
  }

  return filtradas;
}
