// services/politicaSecretariaService.js
// ============================================================================
// EDUCA.MELHOR — Motor Agnóstico de Políticas Institucionais da Secretaria
// ----------------------------------------------------------------------------
// Princípio Arquitetural (Core Multi-Rede & Zero Hardcoding):
//   • Nenhuma regra de rede específica é chumbada nas telas ou tabelas centrais.
//   • Toda decisão temporal (regime anual vs. semestral), curricular (mínimos
//     BNCC Ensino Médio: FGB + IFA), etária (corte nacional de 31 de março) e
//     de lotação/AEE é resolvida por política institucional de
//     (escola_id, ano_letivo, etapa/modalidade), permitindo sobrescrita explícita
//     por unidade escolar em `configuracoes_escola`.
//
// Base Normativa Suportada Pelos Perfis de Política:
//   • Deliberação Curricular CEDF Dezembro/2026 (vigência 2027): extingue blocos
//     semestrais no Ensino Médio Regular da rede pública do DF -> regime ANUAL
//     em >= 2027 (mantendo EJA semestral: Res. CNE/CEB nº 1/2021 e Res. nº 1/2025-CEDF).
//   • Lei Federal nº 14.945/2024 + Res. CNE/CEB nº 2/2024 + Res. CNE/CEB nº 4/2025
//     + Portaria SEEDF nº 338/2025: Ensino Médio mínimo 3.000h (FGB >= 2.400h +
//     IFA >= 600h, ou FGB >= 2.100h na integração técnica) e presença das 4 áreas
//     da BNCC nos 3 anos.
//   • Resolução CNE/CEB nº 2, de 09/10/2018 (STF ADC 17 e ADPF 292): corte etário
//     nacional obrigatório em 31 de março (4 anos p/ Pré-Escola; 6 anos p/ 1º Ano EF).
//   • Portaria SEEDF nº 1.389/2025 + Lei Federal nº 15.360/2026 (Art. 25-A da LDB):
//     respeito à capacidade máxima por turma e redução automática de lotação com AEE.
// ============================================================================

import {
  CATALOGO_CANONICO_BNCC,
  inferirCodigoCanonicoDisciplina,
  inferirSerieOrdem,
  normalizarAnoLetivoParam,
} from "./onda1Fundacao2027Service.js";

const TIPOS_REDE_VALIDOS = new Set([
  "PRIVADA",
  "PUBLICA_SEEDF",
  "PUBLICA_ESTADUAL",
  "PUBLICA_MUNICIPAL",
]);

const TIPOS_EXCECAO_CORTE_VALIDOS = new Set([
  "DECISAO_JUDICIAL",
  "TRANSFERENCIA_EXTERNA",
  "PROGRESSAO_ANTERIOR",
  "AMPARO_NORMATIVO",
]);

const AREAS_BNCC_OBRIGATORIAS_EM = [
  "Linguagens",
  "Matemática",
  "Ciências da Natureza",
  "Ciências Humanas",
];

const MAPA_AREA_POR_CODIGO_CANONICO = new Map(
  CATALOGO_CANONICO_BNCC.map((item) => [item.codigo, item.area])
);

const CODIGOS_CANONICOS_IFA_OU_PD = new Set([
  "IFA_ITINERARIO",
  "ELETIVA_CUSTOM",
  "PV_VIDA",
  "PD_I",
  "PD_II",
  "PD_III",
  "PD_LEITURA",
  "PD_MATEMATICA",
  "PD_INTEGRADOR",
]);

const TIPOS_DISCIPLINA_IFA_OU_PD = new Set([
  "IFA",
  "PCA",
  "ELETIVA",
  "PARTE_DIVERSIFICADA",
  "PROJETO",
]);

export function normAsciiPolitica(valor = "") {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[º°ª]/g, " ")
    .replace(/[^A-Z0-9\s_-]/gi, " ")
    .replace(/\s+/g, " ")
    .toUpperCase()
    .trim();
}

/**
 * Infere de forma determinística e agnóstica o perfil institucional da escola
 * a partir de `escolas` + `escolas_modo_contratacao` + `configuracoes_escola`.
 */
export function inferirPerfilInstitucionalEscola(escolaRow = {}, configsMap = new Map()) {
  const overrideRede = String(configsMap.get("institucional.tipo_rede") || "")
    .trim()
    .toUpperCase();

  const origemNorm =
    String(escolaRow?.origem || "").trim().toLowerCase() === "particular"
      ? "particular"
      : "publica";

  const uf = String(escolaRow?.estado ?? escolaRow?.uf ?? "")
    .trim()
    .toUpperCase()
    .slice(0, 2);

  const modoContratacao = String(
    escolaRow?.emc_modo_contratacao || escolaRow?.modo_contratacao || "ERP_COMPLETO"
  )
    .trim()
    .toUpperCase();

  let tipoRede = "";
  if (TIPOS_REDE_VALIDOS.has(overrideRede)) {
    tipoRede = overrideRede;
  } else {
    const colTipoRede = String(
      escolaRow?.emc_tipo_rede || escolaRow?.tipo_rede || ""
    )
      .trim()
      .toUpperCase();
    if (TIPOS_REDE_VALIDOS.has(colTipoRede)) {
      tipoRede = colTipoRede;
    } else if (origemNorm === "particular") {
      tipoRede = "PRIVADA";
    } else {
      const tipoJsonStr =
        typeof escolaRow?.tipo === "string"
          ? escolaRow.tipo
          : JSON.stringify(escolaRow?.tipo || "");
      const ehSeedf =
        uf === "DF" ||
        Number(escolaRow?.regional_id || 0) > 0 ||
        tipoJsonStr.toUpperCase().includes("CCMDF") ||
        (!uf && modoContratacao === "ERP_COMPLETO");
      tipoRede = ehSeedf ? "PUBLICA_SEEDF" : "PUBLICA_ESTADUAL";
    }
  }

  return {
    escola_id: Number(escolaRow?.id || 0) || null,
    tipo_rede: tipoRede,
    origem: origemNorm,
    uf: uf || (tipoRede === "PUBLICA_SEEDF" ? "DF" : null),
    modo_contratacao: modoContratacao,
    eh_publica_seedf: tipoRede === "PUBLICA_SEEDF",
    eh_privada: tipoRede === "PRIVADA",
  };
}

/**
 * Classifica etapa, série e modalidade da turma sem acoplamento a nomes fixos:
 *   • Distingue Ensino Médio Regular vs. EJA vs. Cursos Técnicos Modulares Semestrais;
 *   • Distingue Creche (0–3 anos) vs. Pré-Escola (1º/2º Período, 4 e 5 anos) vs. 1º Ano EF (6 anos).
 */
export function classificarModalidadeEEtapa({
  etapa = "",
  serie = "",
  nome = "",
  nome_oficial = "",
  serie_ordem = null,
} = {}) {
  const etp = normAsciiPolitica(etapa);
  const ser = normAsciiPolitica(serie);
  const nm = normAsciiPolitica(nome);
  const ofi = normAsciiPolitica(nome_oficial);
  const combinado = `${etp} | ${ser} | ${nm} | ${ofi}`;
  const refSerieOuNome = `${ser} | ${nm}`;

  const sOrdem =
    serie_ordem !== null && serie_ordem !== undefined && Number(serie_ordem) > 0
      ? Number(serie_ordem)
      : inferirSerieOrdem({ etapa, serie, nome });

  const isEja =
    /\bEJA\b/.test(combinado) ||
    /\bJOVENS\s+E\s+ADULTOS\b/.test(combinado) ||
    /\bSEGMENTO\b/.test(combinado) ||
    /\bEJA_/.test(ofi) ||
    (sOrdem >= 31 && sOrdem <= 39);

  const isTecnicoModularSemestral =
    !isEja &&
    (/\bMODULAR\b/.test(combinado) ||
      /\bSUBSEQUENTE\b/.test(combinado) ||
      /\bCONCOMITANTE\b/.test(combinado) ||
      /\bQUALIFICACAO\s+PROFISSIONAL\b/.test(combinado) ||
      /\bTECNICO\s+SEMESTRAL\b/.test(combinado));

  const isEnsinoMedio =
    !isEja &&
    (etp.includes("MEDIO") ||
      /\b[123]\s*SERIE\b/.test(refSerieOuNome) ||
      /\bEMI?_[123]\b/.test(ofi) ||
      /^EMI?\s+[123]\b/.test(nm) ||
      (sOrdem >= 21 && sOrdem <= 23));

  const isIntegradoTecnico =
    isEnsinoMedio &&
    (/\bINTEGRADO\b/.test(combinado) ||
      /\bEMI\b/.test(combinado) ||
      /\bEMI_/.test(ofi) ||
      /\bFTP\b/.test(combinado) ||
      /\bEDUCACAO\s+PROFISSIONAL\b/.test(combinado) ||
      /\bTECNIC/.test(combinado));

  const isEnsinoMedioRegular =
    isEnsinoMedio && !isEja && !isTecnicoModularSemestral;

  // ── Identificação de Educação Infantil (Creche vs Pré-Escola) e 1º Ano EF ──
  const isCreche =
    /\bBERCARIO\b/.test(combinado) ||
    /\bMATERNAL\b/.test(combinado) ||
    /\bCRECHE\b/.test(combinado) ||
    /\bINFANTIL\s+(?:I|II|III|1|2|3)\b/.test(combinado);

  const mencionaInfantilOuPre =
    etp.includes("INFANTIL") ||
    /\bPRE\s*ESCOLA\b/.test(combinado) ||
    /\bPERIODO\b/.test(refSerieOuNome) ||
    /\bINFANTIL\s+(?:IV|V|4|5)\b/.test(refSerieOuNome) ||
    /\bJARDIM\s+(?:I|II|1|2)\b/.test(refSerieOuNome) ||
    /\bPRE\s+(?:I|II|1|2)\b/.test(refSerieOuNome) ||
    sOrdem === 1 ||
    sOrdem === 2;

  const isPreEscola2Periodo =
    !isEja &&
    !isEnsinoMedio &&
    !isCreche &&
    mencionaInfantilOuPre &&
    (/\b2\s*PERIODO\b/.test(refSerieOuNome) ||
      /\bSEGUNDO\s+PERIODO\b/.test(refSerieOuNome) ||
      /\bINFANTIL\s+(?:V|5)\b/.test(refSerieOuNome) ||
      /\bPRE\s*(?:ESCOLA)?\s*(?:II|2)\b/.test(refSerieOuNome) ||
      /\bJARDIM\s+(?:II|2)\b/.test(refSerieOuNome) ||
      sOrdem === 2);

  const isPreEscola1Periodo =
    !isEja &&
    !isEnsinoMedio &&
    !isCreche &&
    !isPreEscola2Periodo &&
    mencionaInfantilOuPre &&
    (/\b1\s*PERIODO\b/.test(refSerieOuNome) ||
      /\bPRIMEIRO\s+PERIODO\b/.test(refSerieOuNome) ||
      /\bINFANTIL\s+(?:IV|4)\b/.test(refSerieOuNome) ||
      /\bPRE\s*(?:ESCOLA)?\s*(?:I|1)\b/.test(refSerieOuNome) ||
      /\bJARDIM\s+(?:I|1)\b/.test(refSerieOuNome) ||
      /\bPRE\s*ESCOLA\b/.test(combinado) ||
      sOrdem === 1);

  const isPrimeiroAnoFundamental =
    !isEja &&
    !isEnsinoMedio &&
    !isCreche &&
    !mencionaInfantilOuPre &&
    (sOrdem === 11 ||
      ((etp.includes("FUNDAMENTAL") || !etp) &&
        (/\b1\s*ANO\b/.test(refSerieOuNome) || /\bPRIMEIRO\s+ANO\b/.test(refSerieOuNome)) &&
        !/\bSERIE\b|\bMEDIO\b|\bPERIODO\b|\bSEGMENTO\b/.test(combinado)));

  let corteEtarioAlvo = null;
  if (isPreEscola1Periodo) {
    corteEtarioAlvo = {
      codigo: "PRE_ESCOLA_4_ANOS",
      idade_minima_anos: 4,
      rotulo_etapa: "Pré-Escola (1º Período / Infantil IV)",
    };
  } else if (isPreEscola2Periodo) {
    corteEtarioAlvo = {
      codigo: "PRE_ESCOLA_5_ANOS",
      idade_minima_anos: 5,
      rotulo_etapa: "Pré-Escola (2º Período / Infantil V)",
    };
  } else if (isPrimeiroAnoFundamental) {
    corteEtarioAlvo = {
      codigo: "EF_1_ANO_6_ANOS",
      idade_minima_anos: 6,
      rotulo_etapa: "1º Ano do Ensino Fundamental",
    };
  }

  return {
    serie_ordem: sOrdem,
    isEja,
    isTecnicoModularSemestral,
    isEnsinoMedio,
    isIntegradoTecnico,
    isEnsinoMedioRegular,
    isCreche,
    isPreEscola1Periodo,
    isPreEscola2Periodo,
    isPrimeiroAnoFundamental,
    corteEtarioAlvo,
  };
}

/**
 * Constrói o objeto completo de políticas da Secretaria para (escola, ano_letivo).
 */
export function construirPoliticaSecretaria({
  perfilEscola,
  anoLetivo,
  configsMap = new Map(),
} = {}) {
  const anoNum = normalizarAnoLetivoParam(anoLetivo, new Date().getFullYear());
  const perfil = perfilEscola || inferirPerfilInstitucionalEscola({}, configsMap);

  const overrideRegimeEm = String(
    configsMap.get("secretaria.em_regular.regime_obrigatorio") || ""
  )
    .trim()
    .toLowerCase();

  let regimeObrigatorioEmRegular = null;
  let fundamentoRegimeEm = null;

  if (overrideRegimeEm === "anual" || overrideRegimeEm === "semestral") {
    regimeObrigatorioEmRegular = overrideRegimeEm;
    fundamentoRegimeEm = "Política institucional configurada pela unidade escolar";
  } else if (overrideRegimeEm === "livre") {
    regimeObrigatorioEmRegular = null;
  } else if (perfil.eh_publica_seedf && anoNum >= 2027) {
    regimeObrigatorioEmRegular = "anual";
    fundamentoRegimeEm =
      "Deliberação Curricular CEDF de Dezembro/2026 (vigência 2027) c/c Lei Federal nº 14.945/2024 (EJA permanece semestral conforme Res. CNE/CEB nº 1/2021 e Res. nº 1/2025–CEDF)";
  }

  const overrideOfertaProjetos = String(
    configsMap.get("secretaria.em_projetos.regime_oferta") || ""
  )
    .trim()
    .toUpperCase();

  let regimeOfertaProjetos = "SEMESTRAL";
  if (overrideOfertaProjetos === "ANUAL" || overrideOfertaProjetos === "SEMESTRAL") {
    regimeOfertaProjetos = overrideOfertaProjetos;
  } else if (regimeObrigatorioEmRegular === "anual") {
    regimeOfertaProjetos = "ANUAL";
  }

  const semanasLetivas = Math.min(
    Math.max(Number(configsMap.get("secretaria.em.semanas_letivas")) || 40, 20),
    52
  );
  const duracaoAulaMinutos = Math.min(
    Math.max(Number(configsMap.get("secretaria.em.duracao_aula_minutos")) || 50, 30),
    120
  );

  const corteAtivoRaw = configsMap.get("secretaria.matricula.corte_etario_ativo");
  const corteEtarioAtivo =
    corteAtivoRaw === undefined || corteAtivoRaw === null
      ? true
      : !["0", "false", "off", "nao"].includes(String(corteAtivoRaw).trim().toLowerCase());

  const mesDiaRaw = String(
    configsMap.get("secretaria.matricula.corte_etario_mes_dia") || "03-31"
  ).trim();
  const mesDiaCorte = /^\d{2}-\d{2}$/.test(mesDiaRaw) ? mesDiaRaw : "03-31";

  const reducaoPorAee = Math.min(
    Math.max(
      Number(configsMap.get("secretaria.turma.reducao_vagas_por_aee") ?? 2) || 2,
      0
    ),
    10
  );
  const maxReducaoAee = Math.min(
    Math.max(
      Number(configsMap.get("secretaria.turma.reducao_maxima_vagas_aee") ?? 6) || 6,
      0
    ),
    20
  );

  return {
    escola_id: perfil.escola_id,
    tipo_rede: perfil.tipo_rede,
    origem: perfil.origem,
    uf: perfil.uf,
    ano_letivo: anoNum,
    em_regular: {
      regime_obrigatorio: regimeObrigatorioEmRegular,
      forcar_anual: regimeObrigatorioEmRegular === "anual",
      eja_permanece_semestral: true,
      tecnico_modular_permanece_semestral: true,
      fundamento_legal: fundamentoRegimeEm,
    },
    em_projetos: {
      regime_oferta: regimeOfertaProjetos,
      permite_eja_semestral: true,
    },
    curriculo_em: {
      minimo_total_horas_3anos: 3000,
      minimo_fgb_horas_3anos: 2400,
      minimo_fgb_integrado_tecnico_horas_3anos: 2100,
      minimo_ifa_horas_3anos: 600,
      semanas_letivas: semanasLetivas,
      duracao_aula_minutos: duracaoAulaMinutos,
      areas_bncc_obrigatorias: AREAS_BNCC_OBRIGATORIAS_EM,
    },
    corte_etario: {
      ativo: corteEtarioAtivo,
      mes_dia_corte: mesDiaCorte,
      fundamento_legal:
        "Resolução CNE/CEB nº 2, de 09/10/2018 (STF — ADC 17 e ADPF 292)",
    },
    lotacao_turma: {
      reducao_vagas_por_estudante_aee: reducaoPorAee,
      reducao_maxima_vagas_aee: maxReducaoAee,
      fundamento_legal:
        "Portaria SEEDF nº 1.389/2025 e Lei Federal nº 15.360/2026 (Art. 25-A da LDB)",
    },
  };
}

/**
 * Consulta o banco de dados de forma resiliente e retorna a política completa
 * da Secretaria para `(escolaId, anoLetivo)`.
 */
export async function resolverPoliticaSecretariaEscola(
  executor,
  escolaId,
  anoLetivo = new Date().getFullYear()
) {
  const escId = Number(escolaId) || 0;
  let escolaRow = { id: escId };
  const configsMap = new Map();

  if (executor && typeof executor.query === "function" && escId > 0) {
    try {
      const [[rowJoin]] = await executor.query(
        `SELECT e.*,
                emc.modo_contratacao AS emc_modo_contratacao,
                emc.tipo_rede AS emc_tipo_rede
           FROM escolas e
           LEFT JOIN escolas_modo_contratacao emc ON emc.escola_id = e.id
          WHERE e.id = ?
          LIMIT 1`,
        [escId]
      );
      if (rowJoin) escolaRow = rowJoin;
    } catch {
      try {
        const [[rowSimple]] = await executor.query(
          "SELECT * FROM escolas WHERE id = ? LIMIT 1",
          [escId]
        );
        if (rowSimple) escolaRow = rowSimple;
      } catch {
        // mantém fallback seguro
      }
    }

    try {
      const [cfgRows] = await executor.query(
        `SELECT chave, valor
           FROM configuracoes_escola
          WHERE escola_id = ? AND ativo = 1`,
        [escId]
      );
      for (const r of cfgRows || []) {
        if (r?.chave) configsMap.set(String(r.chave).trim(), r.valor);
      }
    } catch {
      // tabela configuracoes_escola opcional em ambientes novos
    }
  }

  const perfilEscola = inferirPerfilInstitucionalEscola(escolaRow, configsMap);
  return construirPoliticaSecretaria({ perfilEscola, anoLetivo, configsMap });
}

/**
 * Resolve o regime efetivo ('anual' | 'semestral') de uma turma frente à política institucional.
 */
export function avaliarRegimeTurmaPorPolitica({
  politica,
  turmaInput = {},
  regimeSolicitado = "anual",
} = {}) {
  const regOrig =
    String(regimeSolicitado || turmaInput?.regime || "anual")
      .trim()
      .toLowerCase() === "semestral"
      ? "semestral"
      : "anual";

  const classificacao = classificarModalidadeEEtapa(turmaInput);
  const obrigatorio = politica?.em_regular?.regime_obrigatorio || null;

  if (classificacao.isEnsinoMedioRegular && obrigatorio === "anual") {
    return {
      classificacao,
      regime_solicitado: regOrig,
      regime_efetivo: "anual",
      forcar_anual: true,
      ajustado_por_politica: regOrig !== "anual",
      motivo_politica:
        politica?.em_regular?.fundamento_legal ||
        "Política institucional exige regime anual para o Ensino Médio Regular neste ano letivo.",
    };
  }

  if (classificacao.isEnsinoMedioRegular && obrigatorio === "semestral") {
    return {
      classificacao,
      regime_solicitado: regOrig,
      regime_efetivo: "semestral",
      forcar_anual: false,
      ajustado_por_politica: regOrig !== "semestral",
      motivo_politica:
        politica?.em_regular?.fundamento_legal ||
        "Política institucional define regime semestral para esta etapa.",
    };
  }

  return {
    classificacao,
    regime_solicitado: regOrig,
    regime_efetivo: regOrig,
    forcar_anual: false,
    ajustado_por_politica: false,
    motivo_politica: null,
  };
}

/**
 * Unifica os componentes curriculares de `semestre = 1` e `semestre = 2` no
 * `semestre = 1` (padrão canônico das turmas anuais em `reconciliarCargasAnuaisHelper.js`),
 * preservando 100% das disciplinas que estavam apenas no 2º semestre e identificando
 * aulas semanais potencialmente dobradas em bloco semestral.
 */
export function consolidarCargasSemestraisParaAnual(cargasTurma = []) {
  const porDisc = new Map();
  let somaSem1Original = 0;
  let somaSem2Original = 0;

  for (const row of Array.isArray(cargasTurma) ? cargasTurma : []) {
    const did = Number(row?.disciplina_id);
    if (!did) continue;
    const sem = Number(row?.semestre) === 2 ? 2 : 1;
    const carga = Math.max(1, Number(row?.carga) || 1);

    if (sem === 2) somaSem2Original += carga;
    else somaSem1Original += carga;

    const atual = porDisc.get(did) || {
      disciplina_id: did,
      disciplina_nome: row?.disciplina_nome || row?.nome || `Disciplina #${did}`,
      codigo_canonico: row?.codigo_canonico || null,
      tipo: row?.tipo || "REGULAR",
      modo_oferta: row?.modo_oferta || "REGULAR",
      carga_sem1: null,
      carga_sem2: null,
    };

    if (sem === 1) {
      atual.carga_sem1 =
        atual.carga_sem1 === null ? carga : Math.max(atual.carga_sem1, carga);
    } else {
      atual.carga_sem2 =
        atual.carga_sem2 === null ? carga : Math.max(atual.carga_sem2, carga);
    }
    porDisc.set(did, atual);
  }

  const itensUnificados = [];
  const componentesApenasSem1 = [];
  const componentesResgatadosSem2 = [];
  const componentesAmbosSemestres = [];
  let cargaSemanalUnificada = 0;

  for (const item of porDisc.values()) {
    const tem1 = item.carga_sem1 !== null;
    const tem2 = item.carga_sem2 !== null;
    const cargaFinal = tem1 ? item.carga_sem1 : item.carga_sem2;

    let origemSemestre = "AMBOS";
    if (tem1 && !tem2) {
      origemSemestre = "APENAS_SEM1";
      componentesApenasSem1.push({
        disciplina_id: item.disciplina_id,
        nome: item.disciplina_nome,
        carga_bloco_origem: cargaFinal,
      });
    } else if (!tem1 && tem2) {
      origemSemestre = "APENAS_SEM2";
      componentesResgatadosSem2.push({
        disciplina_id: item.disciplina_id,
        nome: item.disciplina_nome,
        carga_bloco_origem: cargaFinal,
      });
    } else {
      componentesAmbosSemestres.push({
        disciplina_id: item.disciplina_id,
        nome: item.disciplina_nome,
        carga_sem1: item.carga_sem1,
        carga_sem2: item.carga_sem2,
      });
    }

    cargaSemanalUnificada += cargaFinal;
    itensUnificados.push({
      disciplina_id: item.disciplina_id,
      disciplina_nome: item.disciplina_nome,
      codigo_canonico: item.codigo_canonico,
      tipo: item.tipo,
      modo_oferta: item.modo_oferta,
      semestre: 1,
      carga: cargaFinal,
      carga_sem1_origem: item.carga_sem1,
      carga_sem2_origem: item.carga_sem2,
      origem_semestre: origemSemestre,
    });
  }

  return {
    itens_unificados: itensUnificados,
    componentes_apenas_sem1: componentesApenasSem1,
    componentes_resgatados_sem2: componentesResgatadosSem2,
    componentes_ambos_semestres: componentesAmbosSemestres,
    possui_blocos_distintos:
      componentesApenasSem1.length > 0 || componentesResgatadosSem2.length > 0,
    carga_semanal_sem1_original: somaSem1Original,
    carga_semanal_sem2_original: somaSem2Original,
    carga_semanal_unificada: cargaSemanalUnificada,
  };
}

/**
 * Classifica se uma disciplina compõe FGB (Formação Geral Básica) ou IFA / Parte Diversificada
 * e identifica a Área do Conhecimento BNCC correspondente.
 */
export function classificarComponenteCurricularEm(disc = {}) {
  const cod = inferirCodigoCanonicoDisciplina({
    nome: disc.disciplina_nome || disc.nome || "",
    nome_oficial: disc.nome_oficial || "",
    tipo: disc.tipo || "REGULAR",
    codigo_canonico: disc.codigo_canonico || "",
  });

  const tipoUpper = String(disc.tipo || "REGULAR").trim().toUpperCase();
  const modoUpper = String(disc.modo_oferta || "REGULAR").trim().toUpperCase();
  const area = MAPA_AREA_POR_CODIGO_CANONICO.get(cod) || null;

  const ehIfaOuDiversificada =
    TIPOS_DISCIPLINA_IFA_OU_PD.has(tipoUpper) ||
    modoUpper === "AGRUPAMENTO" ||
    CODIGOS_CANONICOS_IFA_OU_PD.has(cod);

  return {
    codigo_canonico: cod,
    area_bncc: AREAS_BNCC_OBRIGATORIAS_EM.includes(area) ? area : null,
    bloco: ehIfaOuDiversificada ? "IFA" : "FGB",
  };
}

/**
 * Audita a matriz do Ensino Médio Regular frente à Lei Federal nº 14.945/2024,
 * Res. CNE/CEB nº 2/2024, Res. CNE/CEB nº 4/2025 e Portaria SEEDF nº 338/2025:
 *   • Carga total >= 3.000h nos 3 anos;
 *   • FGB >= 2.400h (ou >= 2.100h na integração técnica);
 *   • IFA >= 600h;
 *   • Presença obrigatória das 4 áreas da BNCC (Linguagens, Matemática,
 *     Ciências da Natureza e Ciências Humanas).
 */
export function auditarConformidadeBnccEnsinoMedio({
  turmasEmRegular = [],
  cargasPorTurmaMap = new Map(),
  agrupamentosIfaComponentes = [],
  politica = null,
} = {}) {
  if (!Array.isArray(turmasEmRegular) || turmasEmRegular.length === 0) {
    return {
      aplicavel: false,
      possui_turmas_em_regular: false,
      conforme_lei_14945_2024: true,
      pendencias: [],
    };
  }

  const semanas = Number(politica?.curriculo_em?.semanas_letivas || 40);
  const minAula = Number(politica?.curriculo_em?.duracao_aula_minutos || 50);
  const fatorHorasAnoPorAulaSemanal = (semanas * minAula) / 60;

  const possuiIntegracaoTecnica = turmasEmRegular.some(
    (t) => classificarModalidadeEEtapa(t).isIntegradoTecnico
  );
  const minimoFgb3Anos = possuiIntegracaoTecnica
    ? Number(politica?.curriculo_em?.minimo_fgb_integrado_tecnico_horas_3anos || 2100)
    : Number(politica?.curriculo_em?.minimo_fgb_horas_3anos || 2400);
  const minimoIfa3Anos = Number(politica?.curriculo_em?.minimo_ifa_horas_3anos || 600);
  const minimoTotal3Anos = Number(
    politica?.curriculo_em?.minimo_total_horas_3anos || 3000
  );

  // Oferta complementar de IFA via agrupamentos por turno (sem duplicar disciplinas já lançadas em turma_cargas)
  const ifaAgrPorTurno = new Map();
  for (const ag of Array.isArray(agrupamentosIfaComponentes) ? agrupamentosIfaComponentes : []) {
    const turnoKey = String(ag?.turno || "GERAL").trim().toLowerCase();
    const did = Number(ag?.disciplina_id || 0);
    const carga = Math.max(0, Number(ag?.carga_semanal || 0));
    if (!did || carga <= 0) continue;
    if (!ifaAgrPorTurno.has(turnoKey)) ifaAgrPorTurno.set(turnoKey, new Map());
    const mapDisc = ifaAgrPorTurno.get(turnoKey);
    // Se há N turmas espelho do mesmo componente (T01..T05), cada estudante cursa 1 agrupamento daquele componente
    mapDisc.set(did, Math.max(mapDisc.get(did) || 0, carga));
  }

  const areasPresentesGlobal = new Set();
  const areasFaltantesPorTurma = [];
  const acumuladorPorSerie = new Map(); // 21 (1ª), 22 (2ª), 23 (3ª) -> { fgbHoras: [], ifaHoras: [] }
  const turmasComCargaInfladaBloco = [];

  for (const turma of turmasEmRegular) {
    const tid = Number(turma.turma_destino_id ?? turma.id ?? 0);
    const itens = cargasPorTurmaMap.get(tid) || [];
    const turnoKey = String(turma.turno || "GERAL").trim().toLowerCase();
    const ehIntegral = turnoKey === "integral";

    let aulasFgbSem = 0;
    let aulasIfaSem = 0;
    const discIdsNaTurma = new Set();
    const areasNaTurma = new Set();

    for (const it of itens) {
      const aulas = Math.max(0, Number(it?.carga) || 0);
      if (aulas <= 0) continue;
      const did = Number(it?.disciplina_id || 0);
      if (did) discIdsNaTurma.add(did);

      const classif = classificarComponenteCurricularEm(it);
      if (classif.area_bncc) {
        areasNaTurma.add(classif.area_bncc);
        areasPresentesGlobal.add(classif.area_bncc);
      }
      if (classif.bloco === "IFA") aulasIfaSem += aulas;
      else aulasFgbSem += aulas;
    }

    // Soma eventual oferta de IFA em agrupamentos do turno que não esteja em turma_cargas
    const mapAgrTurno = ifaAgrPorTurno.get(turnoKey);
    const mapAgrIntegral = ifaAgrPorTurno.get("integral");
    for (const mapCand of [mapAgrTurno, mapAgrIntegral]) {
      if (!mapCand) continue;
      for (const [did, cargaAgr] of mapCand.entries()) {
        if (!discIdsNaTurma.has(did)) {
          aulasIfaSem += cargaAgr;
        }
      }
    }

    const totalAulasSem = aulasFgbSem + aulasIfaSem;
    if (!ehIntegral && totalAulasSem > 35) {
      turmasComCargaInfladaBloco.push({
        turma: turma.nome,
        turno: turma.turno,
        aulas_semanais_unificadas: totalAulasSem,
      });
    }

    if (itens.length > 0) {
      const faltantesTurma = AREAS_BNCC_OBRIGATORIAS_EM.filter(
        (a) => !areasNaTurma.has(a)
      );
      if (faltantesTurma.length > 0) {
        areasFaltantesPorTurma.push({
          turma: turma.nome,
          turno: turma.turno,
          areas_faltantes: faltantesTurma,
        });
      }
    }

    const sOrd = classificarModalidadeEEtapa(turma).serie_ordem;
    const serieBucket = [21, 22, 23].includes(sOrd) ? sOrd : 21;
    if (!acumuladorPorSerie.has(serieBucket)) {
      acumuladorPorSerie.set(serieBucket, { fgbHoras: [], ifaHoras: [] });
    }
    if (totalAulasSem > 0) {
      acumuladorPorSerie
        .get(serieBucket)
        .fgbHoras.push(aulasFgbSem * fatorHorasAnoPorAulaSemanal);
      acumuladorPorSerie
        .get(serieBucket)
        .ifaHoras.push(aulasIfaSem * fatorHorasAnoPorAulaSemanal);
    }
  }

  // Projeta a carga de 3 anos (somando médias das séries presentes e extrapolando proporcionalmente caso < 3 séries cadastradas)
  let somaFgbSeries = 0;
  let somaIfaSeries = 0;
  let seriesComCarga = 0;

  for (const bucket of acumuladorPorSerie.values()) {
    if (bucket.fgbHoras.length === 0) continue;
    const medFgb =
      bucket.fgbHoras.reduce((a, b) => a + b, 0) / bucket.fgbHoras.length;
    const medIfa =
      bucket.ifaHoras.reduce((a, b) => a + b, 0) / bucket.ifaHoras.length;
    somaFgbSeries += medFgb;
    somaIfaSeries += medIfa;
    seriesComCarga += 1;
  }

  const multiplicadorCiclo = seriesComCarga > 0 ? 3 / seriesComCarga : 0;
  const cargaFgbEstimada3Anos = Math.round(somaFgbSeries * multiplicadorCiclo);
  const cargaIfaEstimada3Anos = Math.round(somaIfaSeries * multiplicadorCiclo);
  const cargaTotalEstimada3Anos = cargaFgbEstimada3Anos + cargaIfaEstimada3Anos;

  const areasFaltantesGlobal = AREAS_BNCC_OBRIGATORIAS_EM.filter(
    (a) => !areasPresentesGlobal.has(a)
  );

  const pendencias = [];
  if (seriesComCarga === 0) {
    pendencias.push(
      "Nenhuma carga horária definida ainda nas turmas de Ensino Médio Regular."
    );
  } else {
    if (cargaFgbEstimada3Anos < minimoFgb3Anos) {
      pendencias.push(
        `Formação Geral Básica (FGB) projetada em ${cargaFgbEstimada3Anos}h no ciclo de 3 anos (mínimo legal: ${minimoFgb3Anos}h — Lei nº 14.945/2024).`
      );
    }
    if (cargaIfaEstimada3Anos < minimoIfa3Anos) {
      pendencias.push(
        `Itinerários Formativos (IFA / Parte Diversificada) projetados em ${cargaIfaEstimada3Anos}h no ciclo de 3 anos (mínimo legal: ${minimoIfa3Anos}h — Lei nº 14.945/2024).`
      );
    }
    if (cargaTotalEstimada3Anos < minimoTotal3Anos) {
      pendencias.push(
        `Carga horária total do Ensino Médio projetada em ${cargaTotalEstimada3Anos}h (mínimo legal: ${minimoTotal3Anos}h).`
      );
    }
    if (areasFaltantesGlobal.length > 0) {
      pendencias.push(
        `Áreas da BNCC ausentes na matriz do Ensino Médio: ${areasFaltantesGlobal.join(", ")}.`
      );
    } else if (areasFaltantesPorTurma.length > 0) {
      pendencias.push(
        `${areasFaltantesPorTurma.length} turma(s) do Ensino Médio não contemplam todas as 4 áreas obrigatórias da BNCC nos 3 anos.`
      );
    }
  }

  if (turmasComCargaInfladaBloco.length > 0) {
    pendencias.push(
      `${turmasComCargaInfladaBloco.length} turma(s) convertidas do regime semestral somam mais de 35 aulas/semana após unificação do 1º e 2º semestres — revise e reduza as aulas semanais que estavam dobradas em bloco semestral.`
    );
  }

  return {
    aplicavel: true,
    possui_turmas_em_regular: true,
    possui_integracao_tecnica: possuiIntegracaoTecnica,
    parametros_conversao: {
      semanas_letivas: semanas,
      duracao_aula_minutos: minAula,
    },
    minimos_legais_3anos: {
      fgb_horas: minimoFgb3Anos,
      ifa_horas: minimoIfa3Anos,
      total_horas: minimoTotal3Anos,
    },
    projecao_ciclo_3anos: {
      series_com_matriz_analisadas: seriesComCarga,
      fgb_horas: cargaFgbEstimada3Anos,
      ifa_horas: cargaIfaEstimada3Anos,
      total_horas: cargaTotalEstimada3Anos,
    },
    areas_bncc_presentes: Array.from(areasPresentesGlobal),
    areas_bncc_faltantes: areasFaltantesGlobal,
    turmas_com_areas_incompletas: areasFaltantesPorTurma,
    turmas_com_carga_semanal_dobrada_bloco: turmasComCargaInfladaBloco,
    conforme_lei_14945_2024: pendencias.length === 0,
    pendencias,
  };
}

function formatarDataIsoParaBr(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(iso || "");
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/**
 * Valida o corte etário nacional obrigatório de 31 de março
 * (Resolução CNE/CEB nº 2/2018 — STF ADC 17 e ADPF 292) usando aritmética ISO
 * pura (YYYY-MM-DD), imune a desvios de fuso horário UTC/Local.
 */
export function validarCorteEtario31Marco({
  turma = {},
  anoLetivo,
  dataNascimentoIso = null,
  possuiHistoricoAnterior = false,
  justificativaLegal = "",
  tipoExcecao = null,
  politica = null,
} = {}) {
  const corteAtivo = politica?.corte_etario?.ativo !== false;
  if (!corteAtivo) {
    return { ok: true, aplicavel: false, motivo: "Política desativada na unidade." };
  }

  const classif = classificarModalidadeEEtapa(turma);
  if (!classif.corteEtarioAlvo) {
    return { ok: true, aplicavel: false };
  }

  const anoNum = normalizarAnoLetivoParam(anoLetivo, new Date().getFullYear());
  const { codigo, idade_minima_anos: idadeMinima, rotulo_etapa: rotuloEtapa } =
    classif.corteEtarioAlvo;

  if (possuiHistoricoAnterior) {
    return {
      ok: true,
      aplicavel: true,
      dispensado_por_historico: true,
      regra_codigo: codigo,
      rotulo_etapa: rotuloEtapa,
    };
  }

  const mesDia = /^\d{2}-\d{2}$/.test(String(politica?.corte_etario?.mes_dia_corte || ""))
    ? String(politica.corte_etario.mes_dia_corte)
    : "03-31";
  const dataCorteAnoLetivoIso = `${anoNum}-${mesDia}`;
  const dataLimiteNascimentoIso = `${anoNum - idadeMinima}-${mesDia}`;

  const justLimpa = String(justificativaLegal || "").trim();
  const tipoExcRaw = String(tipoExcecao || "").trim().toUpperCase();
  const tipoExcecaoFinal = TIPOS_EXCECAO_CORTE_VALIDOS.has(tipoExcRaw)
    ? tipoExcRaw
    : "AMPARO_NORMATIVO";

  const nascIso = dataNascimentoIso
    ? String(dataNascimentoIso).trim().slice(0, 10)
    : "";

  if (!/^\d{4}-\d{2}-\d{2}$/.test(nascIso) || nascIso.startsWith("0000")) {
    if (justLimpa.length >= 10) {
      return {
        ok: true,
        aplicavel: true,
        atende_idade_corte: false,
        excecao_aplicada: true,
        tipo_excecao: tipoExcecaoFinal,
        justificativa: justLimpa,
        detalhes: {
          regra_codigo: codigo,
          rotulo_etapa: rotuloEtapa,
          idade_minima_anos: idadeMinima,
          data_corte_ano_letivo: dataCorteAnoLetivoIso,
          data_limite_nascimento: dataLimiteNascimentoIso,
          data_nascimento_aluno: null,
        },
      };
    }

    return {
      ok: false,
      status: 422,
      code: "DATA_NASCIMENTO_OBRIGATORIA_CORTE_ETARIO",
      requer_justificativa_legal: true,
      message: `Não é possível concluir a matrícula em ${rotuloEtapa} (${anoNum}) sem a data de nascimento cadastrada para aferição do corte etário de ${formatarDataIsoParaBr(
        dataCorteAnoLetivoIso
      )} (Resolução CNE/CEB nº 2/2018). Atualize a data de nascimento do estudante ou informe justificativa legal expressa.`,
      detalhes: {
        regra_codigo: codigo,
        rotulo_etapa: rotuloEtapa,
        idade_minima_anos: idadeMinima,
        data_corte_ano_letivo: dataCorteAnoLetivoIso,
        data_limite_nascimento: dataLimiteNascimentoIso,
      },
    };
  }

  // Comparação lexicográfica pura YYYY-MM-DD: nascidos ATÉ dataLimiteNascimentoIso completam idadeMinima até 31/03
  if (nascIso <= dataLimiteNascimentoIso) {
    return {
      ok: true,
      aplicavel: true,
      atende_idade_corte: true,
      excecao_aplicada: false,
      detalhes: {
        regra_codigo: codigo,
        rotulo_etapa: rotuloEtapa,
        idade_minima_anos: idadeMinima,
        data_corte_ano_letivo: dataCorteAnoLetivoIso,
        data_limite_nascimento: dataLimiteNascimentoIso,
        data_nascimento_aluno: nascIso,
      },
    };
  }

  // Nascido APÓS 31/03/(anoLetivo - idadeMinima): bloqueia ou exige justificativa legal expressa
  if (justLimpa.length >= 10) {
    return {
      ok: true,
      aplicavel: true,
      atende_idade_corte: false,
      excecao_aplicada: true,
      tipo_excecao: tipoExcecaoFinal,
      justificativa: justLimpa,
      detalhes: {
        regra_codigo: codigo,
        rotulo_etapa: rotuloEtapa,
        idade_minima_anos: idadeMinima,
        data_corte_ano_letivo: dataCorteAnoLetivoIso,
        data_limite_nascimento: dataLimiteNascimentoIso,
        data_nascimento_aluno: nascIso,
      },
    };
  }

  return {
    ok: false,
    status: 422,
    code: "CORTE_ETARIO_31_MARCO",
    requer_justificativa_legal: true,
    message: `Matrícula bloqueada pelo corte etário nacional (Resolução CNE/CEB nº 2/2018 — STF ADC 17 e ADPF 292): para ingresso em ${rotuloEtapa} no ano letivo ${anoNum}, o estudante deve completar ${idadeMinima} anos até ${formatarDataIsoParaBr(
      dataCorteAnoLetivoIso
    )} (nascidos até ${formatarDataIsoParaBr(
      dataLimiteNascimentoIso
    )}). Data de nascimento do estudante: ${formatarDataIsoParaBr(
      nascIso
    )}. Caso exista decisão judicial ou transferência/progressão comprovada de outro sistema de ensino, informe justificativa_corte_etario expressa (mínimo de 10 caracteres).`,
    detalhes: {
      regra_codigo: codigo,
      rotulo_etapa: rotuloEtapa,
      idade_minima_anos: idadeMinima,
      data_corte_ano_letivo: dataCorteAnoLetivoIso,
      data_limite_nascimento: dataLimiteNascimentoIso,
      data_nascimento_aluno: nascIso,
      tipos_excecao_aceitos: Array.from(TIPOS_EXCECAO_CORTE_VALIDOS),
    },
  };
}

/**
 * Avalia lotação máxima da turma com redução automática em presença de estudantes AEE
 * (Portaria SEEDF nº 1.389/2025 + Lei Federal nº 15.360/2026 — Art. 25-A da LDB).
 */
export function avaliarLotacaoTurmaComReducaoAee({
  capacidadeBase = null,
  matriculadosAtivos = 0,
  estudantesAeeAtivos = 0,
  alunoNovoEhAee = false,
  justificativaLotacao = "",
  politica = null,
} = {}) {
  const capNum =
    capacidadeBase !== null &&
    capacidadeBase !== undefined &&
    Number(capacidadeBase) > 0
      ? Number(capacidadeBase)
      : null;

  const matAtual = Math.max(0, Number(matriculadosAtivos) || 0);
  const aeeAtuais = Math.max(0, Number(estudantesAeeAtivos) || 0);
  const aeeTotalProjetado = aeeAtuais + (alunoNovoEhAee ? 1 : 0);

  const reducaoUnit = Number(
    politica?.lotacao_turma?.reducao_vagas_por_estudante_aee ?? 2
  );
  const reducaoMax = Number(
    politica?.lotacao_turma?.reducao_maxima_vagas_aee ?? 6
  );

  if (capNum === null) {
    return {
      ok: true,
      controle_capacidade_ativo: false,
      excecao_lotacao_aplicada: false,
      lotacao: {
        capacidade_base: null,
        estudantes_aee_considerados: aeeTotalProjetado,
        reducao_lotacao_aee: 0,
        capacidade_efetiva: null,
        matriculados_ativos: matAtual,
        vagas_restantes: null,
      },
    };
  }

  const reducaoAplicada =
    aeeTotalProjetado > 0
      ? Math.min(reducaoMax, aeeTotalProjetado * reducaoUnit)
      : 0;
  const capacidadeEfetiva = Math.max(1, capNum - reducaoAplicada);
  const vagasRestantes = Math.max(0, capacidadeEfetiva - matAtual);

  if (matAtual < capacidadeEfetiva) {
    return {
      ok: true,
      controle_capacidade_ativo: true,
      excecao_lotacao_aplicada: false,
      lotacao: {
        capacidade_base: capNum,
        estudantes_aee_considerados: aeeTotalProjetado,
        reducao_lotacao_aee: reducaoAplicada,
        capacidade_efetiva: capacidadeEfetiva,
        matriculados_ativos: matAtual,
        vagas_restantes: vagasRestantes,
      },
    };
  }

  const justLimpa = String(justificativaLotacao || "").trim();
  if (justLimpa.length >= 10) {
    return {
      ok: true,
      controle_capacidade_ativo: true,
      excecao_lotacao_aplicada: true,
      justificativa: justLimpa,
      lotacao: {
        capacidade_base: capNum,
        estudantes_aee_considerados: aeeTotalProjetado,
        reducao_lotacao_aee: reducaoAplicada,
        capacidade_efetiva: capacidadeEfetiva,
        matriculados_ativos: matAtual,
        vagas_restantes: 0,
      },
    };
  }

  return {
    ok: false,
    status: 409,
    code: "CAPACIDADE_TURMA_EXCEDIDA",
    requer_justificativa_legal: true,
    message:
      reducaoAplicada > 0
        ? `Capacidade máxima da turma atingida (${matAtual}/${capacidadeEfetiva} vagas efetivas — capacidade base ${capNum} reduzida automaticamente em ${reducaoAplicada} vaga(s) pela presença de ${aeeTotalProjetado} estudante(s) público-alvo da Educação Especial/AEE, conforme Lei Federal nº 15.360/2026 — Art. 25-A da LDB e Portaria SEEDF nº 1.389/2025). Informe justificativa_lotacao expressa caso exista determinação superior ou judicial.`
        : `Capacidade máxima da turma atingida (${matAtual}/${capacidadeEfetiva} vagas). Informe justificativa_lotacao expressa caso exista determinação superior ou judicial.`,
    lotacao: {
      capacidade_base: capNum,
      estudantes_aee_considerados: aeeTotalProjetado,
      reducao_lotacao_aee: reducaoAplicada,
      capacidade_efetiva: capacidadeEfetiva,
      matriculados_ativos: matAtual,
      vagas_restantes: 0,
    },
  };
}
