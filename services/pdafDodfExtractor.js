// services/pdafDodfExtractor.js
// ============================================================================
// EXTRATOR DETERMINÍSTICO DE PORTARIAS PDAF PUBLICADAS NO DODF (SEEDF)
// - Processa PDFs oficiais do Diário Oficial do Distrito Federal (1 ou várias portarias)
// - Filtra exclusivamente Portarias da SEEDF / PDAF (Ordinário e Emenda Parlamentar)
// - Interpreta dinamicamente a ordem real das colunas do ANEXO ÚNICO
//   (ex.: CAPITAL antes de CUSTEIO em Emendas vs VALOR único em Ordinárias)
// - Vincula automaticamente cada cota às escolas da Regional (CRE) logada,
//   reconhecendo siglas e gestão compartilhada (ex.: "CEF 04 DE PLANALTINA" <-> "CEF04-CCMDF")
//   sem confundir unidades homônimas de outras Regionais (ex.: CEF 04 de Ceilândia/Gama)
// ============================================================================

import crypto from "crypto";
import pdfParse from "pdf-parse/lib/pdf-parse.js";

const MESES_PT = Object.freeze({
  JANEIRO: "01",
  FEVEREIRO: "02",
  MARCO: "03",
  ABRIL: "04",
  MAIO: "05",
  JUNHO: "06",
  JULHO: "07",
  AGOSTO: "08",
  SETEMBRO: "09",
  OUTUBRO: "10",
  NOVEMBRO: "11",
  DEZEMBRO: "12",
});

// Macro-regiões escolares (CREs da SEEDF) + localidades satélite exclusivas de cada CRE
const GRUPOS_REGIONAIS_DF = [
  {
    cre: "PLANALTINA",
    termos: [
      "PLANALTINA",
      "ARAPOANGA",
      "MESTRE D ARMAS",
      "MESTRE DARMAS",
      "PIPIRIPAU",
      "VALE DO AMANHECER",
      "ESTANCIA III",
      "BONSUCESSO",
      "APRODARMAS",
      "COPERBRAS",
      "ALTA MIR",
      "BARRA ALTA",
      "ETA 44",
      "CORREGO DO MEIO",
      "RIO PRETO",
      "SAO JOSE",
      "RAJADINHA",
      "TAQUARA",
    ],
  },
  { cre: "CEILANDIA", termos: ["CEILANDIA", "SOL NASCENTE", "POR DO SOL", "INCRA 9"] },
  { cre: "TAGUATINGA", termos: ["TAGUATINGA"] },
  { cre: "SAMAMBAIA", termos: ["SAMAMBAIA"] },
  { cre: "GAMA", termos: ["GAMA", "ENGENHO DAS LAJES", "PONTE ALTA"] },
  { cre: "SANTA MARIA", termos: ["SANTA MARIA", "SANTOS DUMONT", "SARGENTO LIMA"] },
  { cre: "RECANTO DAS EMAS", termos: ["RECANTO DAS EMAS"] },
  { cre: "SOBRADINHO", termos: ["SOBRADINHO", "FERCAL", "QUEBRADA DOS NERIS", "SOBRADINHO DOS MELOS"] },
  { cre: "PARANOA", termos: ["PARANOA", "ITAPOA", "BURITI VERMELHO", "PADF"] },
  { cre: "SAO SEBASTIAO", termos: ["SAO SEBASTIAO", "JARDIM BOTANICO", "TORORO"] },
  { cre: "BRAZLANDIA", termos: ["BRAZLANDIA", "ALMACEGAS"] },
  { cre: "GUARA", termos: ["GUARA", "ESTRUTURAL", "SCIA"] },
  {
    cre: "NUCLEO BANDEIRANTE",
    termos: ["NUCLEO BANDEIRANTE", "RIACHO FUNDO", "CANDANGOLANDIA", "PARK WAY", "VARGEM BONITA"],
  },
  {
    cre: "PLANO PILOTO",
    termos: [
      "PLANO PILOTO",
      "BRASILIA",
      "CRUZEIRO",
      "SUDOESTE",
      "OCTOGONAL",
      "ASA NORTE",
      "ASA SUL",
      "LAGO NORTE",
      "LAGO SUL",
      "VARJAO",
      "GRANJA DO TORTO",
    ],
  },
];

const TIPOS_UE_VALIDOS = new Set([
  "CEF",
  "CED",
  "CEM",
  "CEE",
  "CEI",
  "EC",
  "JI",
  "CIL",
  "CEP",
  "CAIC",
  "CRE",
  "CEMEB",
  "CEJA",
]);

const STOPWORDS_ESCOLA = new Set([
  "DE",
  "DA",
  "DO",
  "DAS",
  "DOS",
  "E",
  "EM",
  "NO",
  "NA",
  "NOS",
  "NAS",
  "UNIDADE",
  "ESCOLAR",
  "CAIXA",
  "UEX",
  "UEXL",
  "UEXR",
  "CCMDF",
  "CBMDF",
  "PMDF",
  "CIVICO",
  "MILITAR",
  "COLEGIO",
  "PROF",
  "PROFESSOR",
  "PROFESSORA",
  "DOUTOR",
  "DOUTORA",
  "DR",
  "DRA",
]);

export function removerAcentosUpper(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();
}

function moedaBrParaCentavos(str) {
  const limpo = String(str || "")
    .replace(/[R$\s]/g, "")
    .replace(/\./g, "")
    .replace(",", ".");
  const n = Number(limpo);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function centavosParaNumero(cents) {
  return Number((Number(cents || 0) / 100).toFixed(2));
}

export function identificarMacroCreDoTexto(textoRaw) {
  const norm = removerAcentosUpper(textoRaw)
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return null;

  // Checa endereçamento típico do Plano Piloto (ex.: "102 NORTE", "214 SUL", "410 NORTE", "CASEB")
  if (/\b\d{3}\s+(?:NORTE|SUL)\b|\bCASEB\b|\bATHOS BULCAO\b/.test(norm)) {
    return "PLANO PILOTO";
  }

  for (const g of GRUPOS_REGIONAIS_DF) {
    for (const termo of g.termos) {
      const re = new RegExp(`\\b${termo}\\b`);
      if (re.test(norm)) return g.cre;
    }
  }
  return null;
}

/**
 * Constrói a assinatura canônica de uma escola da SEEDF para pareamento entre DODF e Banco:
 * Ex.: "CEF04-CCMDF" (em Planaltina) -> { tipo: "CEF", numero: "4", macroCre: "PLANALTINA", tokens: [...] }
 * Ex.: "CEF 04 DE PLANALTINA"        -> { tipo: "CEF", numero: "4", macroCre: "PLANALTINA", tokens: [...] }
 */
export function construirAssinaturaEscolaSeedf(nomeOuApelido, macroCreFallback = null) {
  let s = removerAcentosUpper(nomeOuApelido);

  // Padroniza nomes por extenso para as siglas oficiais do DODF/SEEDF
  s = s
    .replace(/\bCENTRO DE ENSINO FUNDAMENTAL\b/g, " CEF ")
    .replace(/\bCENTRO EDUCACIONAL\b/g, " CED ")
    .replace(/\bCENTRO DE ENSINO MEDIO(?:\s+INTEGRADO)?\b/g, " CEM ")
    .replace(/\bCENTRO DE ENSINO ESPECIAL\b/g, " CEE ")
    .replace(/\bCENTRO DE EDUCACAO INFANTIL\b/g, " CEI ")
    .replace(/\bESCOLA CLASSE\b/g, " EC ")
    .replace(/\bJARDIM DE INFANCIA\b/g, " JI ")
    .replace(/\bCENTRO INTERESCOLAR DE LINGUAS\b/g, " CIL ")
    .replace(/\bCENTRO DE EDUCACAO PROFISSIONAL\b/g, " CEP ")
    .replace(/\bESC(?:OLA)?\s+TECNICA\b/g, " CEP ")
    .replace(/\bCENTRO DE ATENCAO INTEGRAL A CRIANCA(?:\s+E\s+AO\s+ADOLESCENTE)?\b/g, " CAIC ")
    .replace(/\bCOORDENACAO REGIONAL DE ENSINO\b/g, " CRE ");

  // Separa letras coladas em números (ex.: "CEF04" -> "CEF 04", "EC14" -> "EC 14")
  s = s
    .replace(/([A-Z])(\d)/g, "$1 $2")
    .replace(/(\d)([A-Z])/g, "$1 $2")
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const macroDetectada = identificarMacroCreDoTexto(s);
  const macroCre = macroDetectada || macroCreFallback || null;

  const rawTokens = s.split(" ").filter(Boolean);
  let tipo = null;
  let numero = null;
  const tokens = [];

  for (let i = 0; i < rawTokens.length; i++) {
    const tk = rawTokens[i];
    if (!tipo && TIPOS_UE_VALIDOS.has(tk)) {
      tipo = tk;
      continue;
    }
    if (/^\d+$/.test(tk)) {
      const semZero = String(Number(tk));
      if (!numero) {
        numero = semZero;
      } else {
        tokens.push(semZero);
      }
      continue;
    }
    if (STOPWORDS_ESCOLA.has(tk)) continue;
    tokens.push(tk);
  }

  // Remove tokens que são apenas o próprio nome da macro-CRE (ex.: "PLANALTINA") para comparar nomes próprios
  const tokensMacro = new Set(
    String(macroCre || "")
      .split(" ")
      .filter(Boolean)
  );
  const tokensEspecificos = tokens.filter((t) => !tokensMacro.has(t) && !TIPOS_UE_VALIDOS.has(t));

  return {
    normalizado: s,
    tipo,
    numero,
    macroCre,
    macroExplicita: Boolean(macroDetectada),
    tokensEspecificos,
  };
}

/**
 * Pareia um nome extraído do DODF (ex.: "CEF 04 DE PLANALTINA") contra as escolas cadastradas na CRE.
 */
export function parearNomeDodfComEscolasRegional(
  nomeDodf,
  escolasPreparadas = [],
  macroCreAlvo = null,
  dentroSecaoCreAlvo = false
) {
  const sigDodf = construirAssinaturaEscolaSeedf(
    nomeDodf,
    dentroSecaoCreAlvo ? macroCreAlvo : null
  );

  // Se o DODF explicita outra CRE (ex.: "CEF 04 DE CEILANDIA"), descarta imediatamente para Planaltina
  if (
    macroCreAlvo &&
    sigDodf.macroExplicita &&
    sigDodf.macroCre &&
    sigDodf.macroCre !== macroCreAlvo
  ) {
    return { pertenceRegional: false, escola: null, ehCotaPropriaCre: false };
  }

  // Verifica se é a linha da própria CRE (UExR), ex.: "CRE PLANALTINA" ou "PLANALTINA" em tabela de CREs
  const ehCotaPropriaCre =
    Boolean(macroCreAlvo) &&
    ((sigDodf.tipo === "CRE" && sigDodf.macroCre === macroCreAlvo && !sigDodf.numero && sigDodf.tokensEspecificos.length === 0) ||
      (!sigDodf.tipo && !sigDodf.numero && sigDodf.normalizado === macroCreAlvo));

  if (ehCotaPropriaCre) {
    const uexr = escolasPreparadas.find((e) => e.eh_uex_regional);
    return {
      pertenceRegional: true,
      escola: uexr ? uexr.raw : null,
      ehCotaPropriaCre: true,
    };
  }

  let melhor = null;
  let melhorScore = 0;

  for (const cand of escolasPreparadas) {
    if (cand.eh_uex_regional) continue;

    for (const sigEsc of cand.assinaturas) {
      // Caso 1: Escola numerada (ex.: CEF 04, EC 14, CED 03, CEI 02, CIL 01)
      if (sigDodf.tipo && sigDodf.numero && sigEsc.tipo && sigEsc.numero) {
        if (sigDodf.tipo !== sigEsc.tipo || sigDodf.numero !== sigEsc.numero) {
          continue;
        }
        // Mesma sigla + mesmo número: exige compatibilidade de sublocalidade (ex.: EC 01 DE PLANALTINA vs EC 01 DO ARAPOANGA)
        const subDodf = sigDodf.tokensEspecificos.join(" ");
        const subEsc = sigEsc.tokensEspecificos.join(" ");
        if (subDodf && subEsc && subDodf !== subEsc) {
          continue;
        }
        if (subDodf && !subEsc && sigDodf.tokensEspecificos.includes("ARAPOANGA")) {
          continue;
        }
        if (!subDodf && subEsc && sigEsc.tokensEspecificos.includes("ARAPOANGA")) {
          continue;
        }

        // Precisa pertencer à CRE alvo (explícito no DODF ou dentro da seção da CRE na Portaria)
        if (macroCreAlvo && sigDodf.macroCre !== macroCreAlvo && !dentroSecaoCreAlvo) {
          continue;
        }
        const score = 100 + (subDodf && subDodf === subEsc ? 20 : 0);
        if (score > melhorScore) {
          melhorScore = score;
          melhor = cand.raw;
        }
        continue;
      }

      // Caso 2: Escola com nome próprio sem número (ex.: CED POMPÍLIO MARQUES DE SOUZA, CAIC ASSIS CHATEAUBRIAND, CEF BONSUCESSO)
      if (sigDodf.tokensEspecificos.length > 0 && sigEsc.tokensEspecificos.length > 0) {
        if (sigDodf.tipo && sigEsc.tipo && sigDodf.tipo !== sigEsc.tipo) {
          // Exceção comum: CEP <-> ESC TECNICA já normalizado p/ CEP
          continue;
        }
        if (sigDodf.numero || sigEsc.numero) continue;

        const setEsc = new Set(sigEsc.tokensEspecificos);
        const comuns = sigDodf.tokensEspecificos.filter((t) => setEsc.has(t));
        const minLen = Math.min(sigDodf.tokensEspecificos.length, sigEsc.tokensEspecificos.length);
        if (comuns.length >= minLen && comuns.length >= 1) {
          // Nome de 1 só palavra exige tipo igual (ex.: CEF BONSUCESSO)
          if (comuns.length === 1 && sigDodf.tipo !== sigEsc.tipo) continue;
          const score = 80 + comuns.length * 5;
          if (score > melhorScore) {
            melhorScore = score;
            melhor = cand.raw;
          }
        }
      }
    }
  }

  if (melhor) {
    return { pertenceRegional: true, escola: melhor, ehCotaPropriaCre: false };
  }

  // Mesmo sem escola cadastrada na tabela `escolas`, pertence à Regional se a localidade do DODF é a CRE alvo
  const pertencePorLocalidade =
    Boolean(macroCreAlvo) &&
    (sigDodf.macroCre === macroCreAlvo || dentroSecaoCreAlvo);

  return {
    pertenceRegional: pertencePorLocalidade,
    escola: null,
    ehCotaPropriaCre: false,
  };
}

function ehLinhaRuidoDodf(linha) {
  return (
    /^P[ÁA]GINA\s+\d+\b/i.test(linha) ||
    /^Di[áa]rio Oficial do Distrito Federal\b/i.test(linha) ||
    /^N[º°o.]?\s*\d+\s*,\s*[A-ZÇÃÕÁÉÍÓÚ-]+\s*,\s*\d{1,2}\s+DE\s+[A-ZÇÃÕÁÉÍÓÚ]+\s+DE\s+\d{4}/i.test(linha) ||
    /^Documento assinado digitalmente/i.test(linha)
  );
}

function parseDataExtensoPortaria(diaStr, mesStr, anoStr) {
  const mesNorm = removerAcentosUpper(mesStr).trim();
  const mm = MESES_PT[mesNorm];
  if (!mm) return null;
  const dd = String(Number(diaStr)).padStart(2, "0");
  return `${anoStr}-${mm}-${dd}`;
}

function resolverEsquemaColunasAnexo(headerLine, naturezaPadrao = "CUSTEIO") {
  const h = removerAcentosUpper(headerLine);
  const idxCap = h.indexOf("CAPITAL");
  const idxCust = h.indexOf("CUSTEIO");

  if (idxCap >= 0 && idxCust >= 0) {
    return idxCap < idxCust
      ? { modo: "TRES_COLUNAS", ordem: ["CAPITAL", "CUSTEIO", "TOTAL"] }
      : { modo: "TRES_COLUNAS", ordem: ["CUSTEIO", "CAPITAL", "TOTAL"] };
  }
  if (idxCap >= 0) {
    return { modo: "DUAS_COLUNAS", ordem: ["CAPITAL", "TOTAL"] };
  }
  if (idxCust >= 0) {
    return { modo: "DUAS_COLUNAS", ordem: ["CUSTEIO", "TOTAL"] };
  }
  return {
    modo: "UMA_COLUNA",
    ordem: [naturezaPadrao === "CAPITAL" ? "CAPITAL" : "CUSTEIO"],
  };
}

function limparNomeUnidadeAnexo(prefixoAntesDoRs) {
  let s = String(prefixoAntesDoRs || "").trim();
  // Remove número de ordem inicial colado ao nome (ex.: "307CEF 04..." -> "CEF 04...", "12EC 04..." -> "EC 04...")
  s = s.replace(/^\d{1,4}\s*(?=[A-ZÇÁÉÍÓÚÂÊÔÃÕ])/i, "").trim();
  return s.replace(/\s+/g, " ");
}

/**
 * Extrai todas as Portarias PDAF/SEEDF contidas em um PDF do DODF e filtra/vincula
 * automaticamente as cotas pertencentes à Regional informada.
 */
export async function extrairPortariasDodfBuffer(
  pdfBuffer,
  { regional = null, escolasRegional = [] } = {}
) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length < 10) {
    throw new Error("Arquivo PDF do DODF inválido ou vazio.");
  }

  const sha256Pdf = crypto.createHash("sha256").update(pdfBuffer).digest("hex");
  const parsed = await pdfParse(pdfBuffer);
  const textoTotal = String(parsed?.text || "");
  if (!textoTotal.trim()) {
    throw new Error("O PDF enviado não possui camada de texto selecionável (DODF digital esperado).");
  }

  const macroCreAlvo =
    identificarMacroCreDoTexto(regional?.cidade) ||
    identificarMacroCreDoTexto(regional?.apelido) ||
    identificarMacroCreDoTexto(regional?.nome) ||
    null;

  const escolasPreparadas = (escolasRegional || []).map((e) => {
    const sigs = [];
    if (e.nome) sigs.push(construirAssinaturaEscolaSeedf(e.nome, macroCreAlvo));
    if (e.apelido && e.apelido !== e.nome) {
      sigs.push(construirAssinaturaEscolaSeedf(e.apelido, macroCreAlvo));
    }
    return {
      raw: e,
      eh_uex_regional: Boolean(e.eh_uex_regional),
      assinaturas: sigs,
    };
  });

  const linhas = textoTotal
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // 1) Localiza títulos oficiais de PORTARIA no DODF (sempre CAIXA ALTA e linha isolada até o ano;
  //    evita confundir citações no corpo do texto como "Portaria nº 614, de 18 de novembro de 2021, e...")
  const reInicioPortaria =
    /^PORTARIA\s+N[º°o.ª]?\s*([\d.]+)\s*,\s*DE\s+(\d{1,2})[º°ª]?\s+DE\s+([A-ZÇÃÕÁÉÍÓÚ]+)\s+DE\s+(\d{4})\.?$/;
  // Só encerra DEPOIS do ANEXO ÚNICO caso outro ato não-Portaria comece na mesma página
  const reFimPosAnexo =
    /^(?:DECRETO|DELIBERA[ÇC][ÃA]O|ORDEM DE SERVI[ÇC]O|INSTRU[ÇC][ÃA]O|RESOLU[ÇC][ÃA]O|EDITAL)\s+N[º°o.]?\s*[\d.]+\s*,\s*DE\s+\d|^DESPACHO DO\s+[A-ZÇÃÕÁÉÍÓÚ]+$|^SECRETARIA DE ESTADO\b|^EXTRATO DE\s+[A-ZÇÃÕÁÉÍÓÚ]+$/i;

  const inicios = [];
  for (let i = 0; i < linhas.length; i++) {
    const m = linhas[i].match(reInicioPortaria);
    if (m) {
      inicios.push({
        idx: i,
        numeroLimpo: String(Number(String(m[1]).replace(/\./g, ""))),
        dia: m[2],
        mes: m[3],
        ano: m[4],
      });
    }
  }

  const portariasExtraidas = [];

  for (let pIdx = 0; pIdx < inicios.length; pIdx++) {
    const ini = inicios[pIdx];
    const proxPortariaIdx = pIdx + 1 < inicios.length ? inicios[pIdx + 1].idx : linhas.length;

    const subBloco = linhas.slice(ini.idx, proxPortariaIdx);
    const idxAnexoRel = subBloco.findIndex((l) => /^ANEXO\s+[ÚU]NICO\b/i.test(l));
    if (idxAnexoRel < 0) continue;

    let fimRel = subBloco.length;
    for (let k = idxAnexoRel + 1; k < subBloco.length; k++) {
      if (reFimPosAnexo.test(subBloco[k])) {
        fimRel = k;
        break;
      }
    }

    const blocoLinhas = subBloco.slice(0, fimRel);
    const idxAnexo = idxAnexoRel;

    const corpoPreAnexo = blocoLinhas.slice(0, idxAnexo).join(" ");
    const corpoNorm = removerAcentosUpper(corpoPreAnexo)
      .replace(/[^A-Z0-9.]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    // Filtra estritamente Portarias da Educação que tratam do PDAF
    const ehEducacao =
      /SECRETARI[OA] DE ESTADO DE EDUCACAO|SECRETARI[OA] EXECUTIV[OA] DA SECRETARIA DE ESTADO DE EDUCACAO|SECRETARIA EXECUTIVA/.test(
        corpoNorm
      );
    const ehPdaf =
      /PROGRAMA DE DESCENTRALIZACAO ADMINISTRATIVA E FINANCEIRA|\bPDAF\b|LEI DISTRITAL N.{0,5}6\.?023|DECRETO N.{0,5}42\.?403/.test(
        corpoNorm
      );
    if (!ehEducacao || !ehPdaf) continue;

    const dataPortaria = parseDataExtensoPortaria(ini.dia, ini.mes, ini.ano);
    const mEx =
      corpoPreAnexo.match(/exerc[íi]cio\s+de\s+(\d{4})/i) ||
      corpoPreAnexo.match(/semestre\s+de\s+(\d{4})/i);
    const exercicio = mEx ? Number(mEx[1]) : Number(ini.ano);
    const numeroPortaria = `${ini.numeroLimpo}/${ini.ano}`;

    const ehEmenda = /EMENDA\s+PARLAMENTAR|SISCONEP/.test(corpoNorm);
    const tipo = ehEmenda ? "EMENDA" : "ORDINARIO";

    const tem335043 = /3\.?3\.?50\.?43/.test(corpoNorm);
    const tem445042 = /4\.?4\.?50\.?42/.test(corpoNorm);
    let naturezaPadrao = "CUSTEIO";
    if (
      (tem445042 && !tem335043) ||
      (/DESPESAS?\s+DE\s+CAPITAL/.test(corpoNorm) && !/CUSTEIO/.test(corpoNorm))
    ) {
      naturezaPadrao = "CAPITAL";
    }

    let headerIdx = idxAnexo + 1;
    while (headerIdx < blocoLinhas.length && ehLinhaRuidoDodf(blocoLinhas[headerIdx])) {
      headerIdx++;
    }
    if (headerIdx >= blocoLinhas.length) continue;

    const headerAnexo = blocoLinhas[headerIdx];
    const esquema = resolverEsquemaColunasAnexo(headerAnexo, naturezaPadrao);

    const todasCotas = [];
    let dentroSecaoCreAlvo = false;
    let prefixoPendenteNome = "";

    for (let r = headerIdx + 1; r < blocoLinhas.length; r++) {
      const linha = blocoLinhas[r];
      if (ehLinhaRuidoDodf(linha)) continue;
      if (removerAcentosUpper(linha) === removerAcentosUpper(headerAnexo)) continue;

      const matchesRs = [...linha.matchAll(/R\$\s*([\d.]+,\d{2})/gi)];
      if (matchesRs.length === 0) {
        // Se for continuação de nome de escola quebrado em 2 linhas, acumula
        if (
          linha.length <= 65 &&
          !/^(?:ART\.|PARÁGRAFO|§|PORTARIA|SECRETARIA)/i.test(linha)
        ) {
          prefixoPendenteNome = prefixoPendenteNome
            ? `${prefixoPendenteNome} ${linha}`
            : linha;
        }
        continue;
      }

      const idxPrimeiroRs = linha.search(/R\$\s*[\d.]+,\d{2}/i);
      const nomeBruto = `${prefixoPendenteNome} ${linha.slice(0, idxPrimeiroRs)}`.trim();
      prefixoPendenteNome = "";

      const nomeUnidade = limparNomeUnidadeAnexo(nomeBruto);
      if (!nomeUnidade) continue;
      if (/^TOTAL$/i.test(nomeUnidade)) {
        break;
      }

      const valoresCents = matchesRs.map((m) => moedaBrParaCentavos(m[1]));
      let custeioCents = 0;
      let capitalCents = 0;

      if (esquema.modo === "TRES_COLUNAS" && valoresCents.length >= 2) {
        if (esquema.ordem[0] === "CAPITAL") {
          capitalCents = valoresCents[0];
          custeioCents = valoresCents[1];
        } else {
          custeioCents = valoresCents[0];
          capitalCents = valoresCents[1];
        }
      } else if (esquema.modo === "DUAS_COLUNAS" && valoresCents.length >= 1) {
        if (esquema.ordem[0] === "CAPITAL") capitalCents = valoresCents[0];
        else custeioCents = valoresCents[0];
      } else if (valoresCents.length >= 1) {
        if (esquema.ordem[0] === "CAPITAL") capitalCents = valoresCents[0];
        else custeioCents = valoresCents[0];
      }

      const totalCents = custeioCents + capitalCents;

      // Rastreia mudança de bloco de Regional em Portarias Ordinárias (ex.: "289 CRE PLANALTINA" ... "346 CRE PLANO PILOTO")
      const sigNome = construirAssinaturaEscolaSeedf(nomeUnidade, null);
      if (sigNome.tipo === "CRE" && sigNome.macroCre) {
        dentroSecaoCreAlvo = Boolean(macroCreAlvo && sigNome.macroCre === macroCreAlvo);
      } else if (sigNome.macroExplicita && sigNome.macroCre && macroCreAlvo) {
        if (sigNome.macroCre !== macroCreAlvo && dentroSecaoCreAlvo) {
          dentroSecaoCreAlvo = false;
        }
      }

      const pareamento = parearNomeDodfComEscolasRegional(
        nomeUnidade,
        escolasPreparadas,
        macroCreAlvo,
        dentroSecaoCreAlvo
      );

      todasCotas.push({
        nome_dodf: nomeUnidade,
        valor_custeio: centavosParaNumero(custeioCents),
        valor_capital: centavosParaNumero(capitalCents),
        valor_total: centavosParaNumero(totalCents),
        pertence_regional: pareamento.pertenceRegional,
        eh_cota_propria_cre: pareamento.ehCotaPropriaCre,
        escola_id: pareamento.escola ? Number(pareamento.escola.id) : null,
        escola_apelido: pareamento.escola
          ? pareamento.escola.apelido || pareamento.escola.nome
          : null,
      });
    }

    const cotasRegional = macroCreAlvo
      ? todasCotas.filter((c) => c.pertence_regional)
      : todasCotas;

    portariasExtraidas.push({
      numero_portaria: numeroPortaria,
      data_portaria: dataPortaria,
      exercicio,
      tipo,
      esquema_colunas: esquema.ordem.join(" / "),
      total_unidades_df: todasCotas.length,
      total_unidades_regional: cotasRegional.length,
      total_vinculadas_portal: cotasRegional.filter((c) => c.escola_id).length,
      valor_total_regional: centavosParaNumero(
        cotasRegional.reduce((acc, c) => acc + Math.round(c.valor_total * 100), 0)
      ),
      cotas_regional: cotasRegional,
    });
  }

  return {
    ok: true,
    sha256_pdf: sha256Pdf,
    paginas_lidas: Number(parsed?.numpages || 0),
    macro_cre_alvo: macroCreAlvo,
    total_portarias_pdaf_no_pdf: portariasExtraidas.length,
    portarias_com_cotas_na_regional: portariasExtraidas.filter(
      (p) => p.cotas_regional.length > 0
    ),
    outras_portarias_no_pdf: portariasExtraidas
      .filter((p) => p.cotas_regional.length === 0)
      .map((p) => ({
        numero_portaria: p.numero_portaria,
        data_portaria: p.data_portaria,
        tipo: p.tipo,
        total_unidades_df: p.total_unidades_df,
      })),
  };
}
