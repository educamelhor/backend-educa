// utils/boletimGovernancaHelper.js
// ============================================================================
// Governança Zero-Trust do Módulo Boletim (EDUCA MOBILE — Pais e Estudantes)
// Garante que notas, faltas, PDF e ranking de bimestres bloqueados pela Direção
// (e ainda não atingidos pela data limite soberana do CEO) jamais saiam na API,
// protegendo 100% dos dispositivos (inclusive versões legadas sem OTA).
// ============================================================================

export const BOLETIM_MOBILE_DEFAULTS = {
  "boletim.app.liberar_1bimestre": "1",
  "boletim.app.liberar_2bimestre": "1",
  "boletim.app.liberar_3bimestre": "0",
  "boletim.app.liberar_4bimestre": "0",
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

export function isBimestreLiberadoPorConfig(config, bimestre) {
  const b = Number(bimestre);
  if (![1, 2, 3, 4].includes(b)) return false;
  if (!config || typeof config !== "object") {
    return b <= 2;
  }

  const chavesCandidatas = [
    `boletim.app.liberar_${b}bimestre`,
    `boletim.liberar_${b}bimestre`,
    `boletim.app.liberar_${b}`,
    `boletim.liberar_${b}`,
  ];

  for (const k of chavesCandidatas) {
    if (config[k] !== undefined && config[k] !== null && config[k] !== "") {
      return isValorGovernancaAtivo(config[k], false);
    }
  }

  return b <= 2;
}

export async function obterGovernancaBoletimEscola(db, escolaId) {
  const escId = Number(escolaId);
  const hojeStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  }).format(new Date());
  const anoCorrente = Number(hojeStr.slice(0, 4)) || new Date().getFullYear();

  const config = { ...BOLETIM_MOBILE_DEFAULTS };
  const datas_limite_ceo = { "1": null, "2": null, "3": null, "4": null };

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
  }

  // Override do CEO: se a data limite do bimestre já foi atingida no fuso de Brasília,
  // libera o bimestre no app independentemente da chave local do diretor.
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

  for (let bim = 1; bim <= 4; bim++) {
    const dLim = datas_limite_ceo[String(bim)];
    if (dLim && hojeStr >= dLim) {
      config[`boletim.app.liberar_${bim}bimestre`] = "1";
    }
  }

  const bimestresLiberados = new Set();
  for (let bim = 1; bim <= 4; bim++) {
    if (isBimestreLiberadoPorConfig(config, bim)) {
      bimestresLiberados.add(bim);
    }
  }

  return {
    config,
    datas_limite_ceo,
    bimestresLiberados,
    bimestresLiberadosArray: Array.from(bimestresLiberados),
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

    // No ano letivo corrente (ou futuro), remove na origem qualquer bimestre bloqueado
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
