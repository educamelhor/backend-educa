// services/pdafDocumentoExtractor.js
// ============================================================================
// MOTOR HÍBRIDO DE EXTRAÇÃO E CONCILIAÇÃO DOCUMENTAL PDAF (OS + NF c/ Carimbo + CP)
// - Camada 1 (Determinística): pdf-parse + XML Fiscal + Chave NF-e (Mod-11) +
//   Multi-NFS-e SEFAZ-DF (ISS.NET) + Recibo Cartão PDAF/BRB (iPag)
// - Camada 2 (Multimodal IA): Gemini Flash (nativo PDF/Imagem) c/ fallback OpenAI
//   para leitura óptica do Carimbo de Identificação PDAF à caneta, scans e OS EDUCADF
// - Camada 3 (Conciliador Contábil): Cruza CNPJ, Valores em centavos, Datas/Trimestre,
//   Natureza (Custeio vs Capital - Lei 4.320/64) e vínculo automático de Portaria
// ============================================================================

import crypto from "crypto";
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { resolverMimeEExtensaoPdaf } from "./pdafStorageService.js";

function parseJsonResilienteIA(rawText) {
  let cleaned = String(rawText || "").trim();
  cleaned = cleaned
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const firstBrace = cleaned.indexOf("{");
  if (firstBrace >= 0) {
    const lastBrace = cleaned.lastIndexOf("}");
    if (lastBrace > firstBrace) {
      cleaned = cleaned.slice(firstBrace, lastBrace + 1);
    }
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    let repaired = "";
    let inStr = false;
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (!inStr) {
        if (ch === '"') inStr = true;
        repaired += ch;
        continue;
      }
      if (ch === '"') {
        inStr = false;
        repaired += ch;
        continue;
      }
      if (ch === "\n") {
        repaired += "\\n";
        continue;
      }
      if (ch === "\r") {
        repaired += "\\r";
        continue;
      }
      if (ch === "\t") {
        repaired += "\\t";
        continue;
      }
      if (ch === "\\") {
        const nxt = cleaned[i + 1] || "";
        if ('"\\/bfnrt'.includes(nxt)) {
          repaired += "\\" + nxt;
          i++;
          continue;
        }
        repaired += "\\\\";
        continue;
      }
      repaired += ch;
    }
    return JSON.parse(repaired);
  }
}

const MODELOS_GEMINI_EXTRATOR = [
  "gemini-2.5-flash",
  "gemini-2.5-pro",
  "gemini-3-flash-preview",
];

let _geminiClient = null;
let _geminiKeyCache = "";

function getGeminiClient() {
  const key = String(process.env.GEMINI_API_KEY || "").trim();
  if (!key) return null;
  if (!_geminiClient || _geminiKeyCache !== key) {
    _geminiClient = new GoogleGenerativeAI(key);
    _geminiKeyCache = key;
  }
  return _geminiClient;
}

// ── Utilitários Numéricos, Fiscais e de Datas ───────────────────────────────
export function apenasDigitos(val) {
  return String(val || "").replace(/\D/g, "");
}

export function formatarCnpjCpf(raw) {
  const d = apenasDigitos(raw);
  if (d.length === 14) {
    return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(
      8,
      12
    )}-${d.slice(12, 14)}`;
  }
  if (d.length === 11) {
    return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(
      9,
      11
    )}`;
  }
  return String(raw || "").trim();
}

export function moedaParaCentavos(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") {
    return Number.isFinite(val) ? Math.round(val * 100) : 0;
  }
  let s = String(val)
    .trim()
    .replace(/[R$\s\u00A0]/g, "");
  if (!s) return 0;
  if (s.includes(",") && s.includes(".")) {
    if (s.lastIndexOf(",") > s.lastIndexOf(".")) {
      s = s.replace(/\./g, "").replace(",", ".");
    } else {
      s = s.replace(/,/g, "");
    }
  } else if (s.includes(",")) {
    s = s.replace(",", ".");
  }
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function centavosParaDecimal(cents) {
  return Number((Number(cents || 0) / 100).toFixed(2));
}

export function formatarMoedaBR(cents) {
  return centavosParaDecimal(cents).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

export function normalizarDataParaIso(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  const mIso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (mIso) return `${mIso[1]}-${mIso[2]}-${mIso[3]}`;
  const mBr = s.match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/);
  if (mBr) return `${mBr[3]}-${mBr[2]}-${mBr[1]}`;
  return null;
}

export function formatarDataIsoParaBR(iso) {
  const clean = normalizarDataParaIso(iso);
  if (!clean) return "";
  const [y, m, d] = clean.split("-");
  return `${d}/${m}/${y}`;
}

/**
 * Valida dígito verificador Módulo 11 oficial da Chave de Acesso NF-e / NFC-e (44 dígitos)
 */
export function validarChaveAcessoNfe44(digitos44) {
  if (!/^\d{44}$/.test(digitos44)) return false;
  const uf = Number(digitos44.slice(0, 2));
  const modelo = digitos44.slice(20, 22);
  if (uf < 11 || uf > 53) return false;
  if (modelo !== "55" && modelo !== "65") return false;

  let peso = 2;
  let soma = 0;
  for (let i = 42; i >= 0; i--) {
    soma += Number(digitos44[i]) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const resto = soma % 11;
  const dvCalculado = resto === 0 || resto === 1 ? 0 : 11 - resto;
  return dvCalculado === Number(digitos44[43]);
}

export function extrairChaveAcessoNfeDoTexto(texto) {
  const str = String(texto || "");
  // 1) Formato impresso padrão DANFE: 11 blocos de 4 dígitos separados por espaço
  const padroes = [
    /\b(?:\d{4}[ \t.-]+){10}\d{4}\b/g,
    /\b\d{44}\b/g,
  ];
  for (const re of padroes) {
    let m;
    while ((m = re.exec(str)) !== null) {
      const rawDigits = apenasDigitos(m[0]);
      if (rawDigits.length === 44 && validarChaveAcessoNfe44(rawDigits)) {
        const cnpjEmitente = rawDigits.slice(6, 20);
        const modelo = rawDigits.slice(20, 22);
        const serie = Number(rawDigits.slice(22, 25));
        const numero = Number(rawDigits.slice(25, 34));
        return {
          chave: rawDigits,
          cnpj_emitente: formatarCnpjCpf(cnpjEmitente),
          cnpj_digits: cnpjEmitente,
          modelo,
          serie,
          numero,
          documento_label: `${modelo === "65" ? "NFC-e" : "NF-e"} ${numero}`,
        };
      }
    }
  }
  return null;
}

// ── Camada 1A: Parser Determinístico de XML (NF-e / NFS-e) ──────────────────
function extrairTagXml(bloco, tag) {
  const re = new RegExp(`<(?:\\w+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:\\w+:)?${tag}>`, "i");
  const m = String(bloco || "").match(re);
  return m ? m[1].trim() : "";
}

function extrairDadosXmlNotaFiscal(xmlTexto, cnpjEscolaDigits) {
  const xml = String(xmlTexto || "");
  if (!xml.includes("<")) return null;

  // Caso 1: NF-e / NFC-e padrão SEFAZ (<NFe> / <infNFe>)
  if (/<\s*(?:\w+:)?infNFe\b/i.test(xml)) {
    const emitBlock = extrairTagXml(xml, "emit");
    const ideBlock = extrairTagXml(xml, "ide");
    const totBlock = extrairTagXml(xml, "ICMSTot");
    const infAdic = extrairTagXml(xml, "infAdic");

    const cnpjEmit = extrairTagXml(emitBlock, "CNPJ") || extrairTagXml(emitBlock, "CPF");
    const xNome = extrairTagXml(emitBlock, "xNome") || extrairTagXml(emitBlock, "xFant");
    const nNF = extrairTagXml(ideBlock, "nNF");
    const dhEmi = extrairTagXml(ideBlock, "dhEmi") || extrairTagXml(ideBlock, "dEmi");
    const vNF = extrairTagXml(totBlock, "vNF");

    const itens = [];
    const reDet = /<(?:\w+:)?det\b[^>]*>([\s\S]*?)<\/(?:\w+:)?det>/gi;
    let mDet;
    while ((mDet = reDet.exec(xml)) !== null) {
      const xProd = extrairTagXml(mDet[1], "xProd");
      if (xProd) itens.push(xProd);
    }

    return {
      origem: "XML_NFE",
      documento_fiscal: nNF ? `NF-e ${Number(nNF) || nNF}` : null,
      fornecedor: xNome || null,
      cnpj_cpf:
        apenasDigitos(cnpjEmit) !== cnpjEscolaDigits
          ? formatarCnpjCpf(cnpjEmit)
          : null,
      data_emissao: normalizarDataParaIso(dhEmi),
      valor_total_cents: moedaParaCentavos(vNF),
      itens_resumo: itens.slice(0, 10).join("; "),
      inf_complementares: extrairTagXml(infAdic, "infCpl"),
    };
  }

  // Caso 2: NFS-e padrão ABRASF / Nacional
  const prestBlock =
    extrairTagXml(xml, "PrestadorServico") ||
    extrairTagXml(xml, "Prestador") ||
    extrairTagXml(xml, "emit");
  const cnpjPrest =
    extrairTagXml(prestBlock, "Cnpj") ||
    extrairTagXml(prestBlock, "CNPJ") ||
    extrairTagXml(prestBlock, "Cpf");
  const razaoPrest =
    extrairTagXml(prestBlock, "RazaoSocial") ||
    extrairTagXml(prestBlock, "xNome");
  const numNfse =
    extrairTagXml(xml, "Numero") || extrairTagXml(xml, "nNFSe");
  const dataEmi =
    extrairTagXml(xml, "DataEmissao") || extrairTagXml(xml, "dhEmi");
  const vLiq =
    extrairTagXml(xml, "ValorLiquidoNfse") ||
    extrairTagXml(xml, "ValorServicos") ||
    extrairTagXml(xml, "vLiq");
  const discrim =
    extrairTagXml(xml, "Discriminacao") || extrairTagXml(xml, "xDescServ");

  if (numNfse || vLiq) {
    return {
      origem: "XML_NFSE",
      documento_fiscal: numNfse ? `NFS-e ${Number(numNfse) || numNfse}` : null,
      fornecedor: razaoPrest || null,
      cnpj_cpf:
        apenasDigitos(cnpjPrest) !== cnpjEscolaDigits
          ? formatarCnpjCpf(cnpjPrest)
          : null,
      data_emissao: normalizarDataParaIso(dataEmi),
      valor_total_cents: moedaParaCentavos(vLiq),
      itens_resumo: discrim.slice(0, 400),
      inf_complementares: "",
    };
  }

  return null;
}

// ── Camada 1B: Parser Determinístico de PDF de Nota Fiscal (DANFE & Multi-NFS-e DF) ──
function formatarListaNumerosNfse(numeros) {
  const nums = [...new Set(numeros.map((n) => Number(n)).filter((n) => n > 0))].sort(
    (a, b) => a - b
  );
  if (nums.length === 0) return null;
  if (nums.length === 1) return `NFS-e ${nums[0]}`;
  let ehSequencial = true;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] !== nums[i - 1] + 1) {
      ehSequencial = false;
      break;
    }
  }
  if (ehSequencial) {
    return `NFS-e ${nums[0]} a ${nums[nums.length - 1]}`;
  }
  return `NFS-e ${nums.join(", ")}`;
}

function extrairDadosTextoPdfNotaFiscal(texto, cnpjEscolaDigits) {
  const txt = String(texto || "").trim();
  if (txt.length < 30) return null;

  // 1) Detecta Nota Fiscal de Serviço Eletrônica (NFS-e SEFAZ-DF / ISS.NET), inclusive múltiplas notas num único PDF!
  if (/Nota Fiscal de Servi[çc]o[\s\S]{0,60}?NFS-e/i.test(txt)) {
    const blocos = txt.split(/Governo do Distrito Federal/i).filter((b) =>
      /N[úu]mero da Nota Fiscal/i.test(b)
    );
    const porNumero = new Map();
    let prestadorNome = null;
    let prestadorCnpj = null;
    let dataEmissao = null;
    const descricoes = [];

    const listaBlocos = blocos.length > 0 ? blocos : [txt];
    for (const b of listaBlocos) {
      const mNum = b.match(/N[úu]mero da Nota Fiscal\s*(\d+)/i);
      const num = mNum ? Number(mNum[1]) : 0;

      // Na NFS-e SEFAZ-DF (ISS.NET), a linha após "Vl. Líquido da NotaFiscal" traz 8 colunas R$ (a última antes de "Construção Civil" é o Vl. Líquido!)
      let valorCents = 0;
      const mBlocoLiq = b.match(
        /Vl\.\s*L[íi]quido da Nota\s*Fiscal([\s\S]{0,260}?)(?:Constru[çc][ãa]o Civil|Informa[çc][õo]es Adicionais|$)/i
      );
      if (mBlocoLiq) {
        const vals = [...mBlocoLiq[1].matchAll(/R\$\s*([\d.]+,\d{2})/g)];
        if (vals.length > 0) {
          valorCents = moedaParaCentavos(vals[vals.length - 1][1]);
        }
      }
      if (valorCents <= 0) {
        const mTotServ = b.match(
          /Vl\.\s*Total dos Servi[çc]os[\s\S]{0,220}?R\$\s*([\d.]+,\d{2})/i
        );
        if (mTotServ) valorCents = moedaParaCentavos(mTotServ[1]);
      }

      if (num > 0 && valorCents > 0 && !porNumero.has(num)) {
        porNumero.set(num, valorCents);
      }

      if (!prestadorCnpj) {
        const mPrestCnpj = b.match(
          /Inscri[çc][ãa]o Municipal[^\n]*?CPF\/CNPJ\s*(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{3}\.\d{3}\.\d{3}-\d{2})/i
        );
        if (mPrestCnpj && apenasDigitos(mPrestCnpj[1]) !== cnpjEscolaDigits) {
          prestadorCnpj = formatarCnpjCpf(mPrestCnpj[1]);
        }
      }

      if (!prestadorNome) {
        const mPrestNome = b.match(
          /Dados do Prestador de Servi[çc]o\s*\n\s*([A-Z0-9À-Ú][^\n]{3,120})/i
        );
        if (mPrestNome) {
          prestadorNome = mPrestNome[1].trim();
        }
      }

      if (!dataEmissao) {
        const mData =
          b.match(/Data de Gera[çc][ãa]o da NFS-e\s*(\d{2}\/\d{2}\/\d{4})/i) ||
          b.match(/Data de Compet[êe]ncia\s*(\d{2}\/\d{2}\/\d{4})/i);
        if (mData) dataEmissao = normalizarDataParaIso(mData[1]);
      }

      const mDesc = b.match(
        /Descri[çc][ãa]o dos Servi[çc]os\s*([\s\S]{10,450}?)(?:Detalhamento dos Tributos|$)/i
      );
      if (mDesc) descricoes.push(mDesc[1].replace(/\s+/g, " ").trim());
    }

    if (porNumero.size > 0) {
      let somaCents = 0;
      for (const v of porNumero.values()) somaCents += v;
      return {
        origem: "PDF_NFSE_DF",
        eh_servico: true,
        qtd_notas_agrupadas: porNumero.size,
        documento_fiscal: formatarListaNumerosNfse([...porNumero.keys()]),
        fornecedor: prestadorNome,
        cnpj_cpf: prestadorCnpj,
        data_emissao: dataEmissao,
        valor_total_cents: somaCents,
        itens_resumo: descricoes.slice(0, 3).join(" | ").slice(0, 500),
      };
    }
  }

  // 2) Detecta DANFE (NF-e Modelo 55) via Chave de Acesso de 44 dígitos (Mod-11)
  const infoChave = extrairChaveAcessoNfeDoTexto(txt);
  let cnpjFornecedor = infoChave?.cnpj_emitente || null;
  if (!cnpjFornecedor) {
    const todosCnpjs = txt.match(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g) || [];
    for (const c of todosCnpjs) {
      if (apenasDigitos(c) !== cnpjEscolaDigits) {
        cnpjFornecedor = formatarCnpjCpf(c);
        break;
      }
    }
  }

  let valorTotalCents = 0;
  const mCanhotoValor = txt.match(/Valor Total:\s*R\$\s*([\d.]+,\d{2})/i);
  const mValorNota = txt.match(/VALOR TOTAL DA NOTA\s*\n?\s*(\d{1,3}(?:\.\d{3})*,\d{2})/i);
  if (mCanhotoValor) {
    valorTotalCents = moedaParaCentavos(mCanhotoValor[1]);
  } else if (mValorNota) {
    valorTotalCents = moedaParaCentavos(mValorNota[1]);
  } else {
    // Layout tabular Softway (ex.: "0,000,000,000,000,0011.168,38" antes de VALOR TOTAL DA NOTA)
    const mBlocoImp = txt.match(
      /([\d.,\s]{6,120})\n(?:[^\n]*\n){0,5}?[^\n]*VALOR TOTAL DA NOTA/i
    );
    if (mBlocoImp) {
      const limpoColadas = mBlocoImp[1].replace(/(,\d{2})(?=\d)/g, "$1 ");
      const todosVals = [...limpoColadas.matchAll(/\b(\d{1,3}(?:\.\d{3})*,\d{2})\b/g)];
      if (todosVals.length > 0) {
        valorTotalCents = moedaParaCentavos(todosVals[todosVals.length - 1][1]);
      }
    }
  }

  let fornecedor = null;
  const mRecebemos =
    txt.match(/RECEBEMOS DE[ \t]+([A-Z0-9À-Ú][A-Z0-9À-Ú \t.&/-]{3,90}?)[ \t]+OS PRODUTOS/i) ||
    txt.match(/FOLHA\s+\d+\/\d+\s*\n\s*([A-Z0-9À-Ú][A-Z0-9À-Ú \t.&/-]{3,90}(?:\n[A-Z0-9À-Ú \t.&/-]{2,50})?)\s*\n\s*(?:Quadra|Q\s|RUA|SH|SEES|SCN|SCS|CLN|CLS|QS|QN)/i);
  if (mRecebemos) {
    fornecedor = mRecebemos[1].replace(/\s+/g, " ").trim();
  }

  // Resumo determinístico dos primeiros itens do DANFE (fallback caso IA esteja offline)
  let itensResumoDanfe = "";
  const mSecProd = txt.match(
    /DADOS DOS? PRODUTOS?\s*\/?\s*SERVI[ÇC]OS?([\s\S]{10,900}?)(?:C[ÁA]LCULO DO ISSQN|DADOS ADICIONAIS|$)/i
  );
  if (mSecProd) {
    itensResumoDanfe = mSecProd[1]
      .replace(/\b\d{8}\b.*$/gm, "")
      .replace(/produto\s*-\s*PRODUTO/gi, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 220);
  }

  const mDataEmi =
    txt.match(/Emiss[ãa]o:\s*(\d{2}\/\d{2}\/\d{4})/i) ||
    txt.match(/DATA (?:DA )?EMISS[ÃA]O\s*\n?\s*(\d{2}\/\d{2}\/\d{4})/i) ||
    txt.match(/\b(\d{2}\/\d{2}\/\d{4})\b/);

  if (infoChave || valorTotalCents > 0 || cnpjFornecedor) {
    return {
      origem: "PDF_DANFE",
      eh_servico: false,
      chave_acesso: infoChave?.chave || null,
      documento_fiscal: infoChave?.documento_label || null,
      fornecedor,
      cnpj_cpf: cnpjFornecedor,
      data_emissao: mDataEmi ? normalizarDataParaIso(mDataEmi[1]) : null,
      valor_total_cents: valorTotalCents,
      itens_resumo: itensResumoDanfe,
    };
  }

  return null;
}

// ── Camada 1C: Parser Determinístico de Comprovante de Pagamento (Cartão BRB / PIX) ──
function extrairDadosTextoPdfComprovante(texto, nomeArquivo, cnpjEscolaDigits) {
  const txt = String(texto || "").trim();
  if (txt.length < 20) return null;

  // Identifica CNPJ do Pagador (Escola) para jamais confundi-lo com o Fornecedor
  const mPagador = txt.match(
    /Pagador:[\s\S]{0,180}?(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/i
  );
  const cnpjPagadorDigits = mPagador ? apenasDigitos(mPagador[1]) : "";

  // Procura padrão explícito Cartão BRB / iPag no rodapé: "RAZAO SOCIAL - XX.XXX.XXX/XXXX-XX"
  let favorecidoNome = null;
  let favorecidoCnpj = null;

  const regexRodapeBrb =
    /^[ \t]*([A-ZÀ-Ú][A-Z0-9À-Ú \t.&/-]{2,90}?)[ \t]+-[ \t]+(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{3}\.\d{3}\.\d{3}-\d{2})/gm;
  let mRod;
  while ((mRod = regexRodapeBrb.exec(txt)) !== null) {
    const candDigits = apenasDigitos(mRod[2]);
    if (candDigits !== cnpjEscolaDigits && candDigits !== cnpjPagadorDigits) {
      favorecidoNome = mRod[1].replace(/\s+/g, " ").trim();
      favorecidoCnpj = formatarCnpjCpf(mRod[2]);
      break;
    }
  }

  if (!favorecidoCnpj) {
    const todosDocs =
      txt.match(/\b(?:\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{3}\.\d{3}\.\d{3}-\d{2})\b/g) ||
      [];
    for (const doc of todosDocs) {
      const d = apenasDigitos(doc);
      if (d !== cnpjEscolaDigits && d !== cnpjPagadorDigits) {
        favorecidoCnpj = formatarCnpjCpf(doc);
        break;
      }
    }
  }

  const mData =
    txt.match(/Data:\s*\n?\s*(\d{2}\/\d{2}\/\d{4})/i) ||
    txt.match(/Data do [Pp]agamento:?\s*(\d{2}\/\d{2}\/\d{4})/i) ||
    txt.match(/\b(\d{2}\/\d{2}\/\d{4})\b/);

  const mValor =
    txt.match(/\bValor\s*\n?\s*R\$\s*([\d.,]+)/i) ||
    txt.match(/\bTotal\s*\n?\s*R\$\s*([\d.,]+)/i) ||
    txt.match(/Valor [Pp]ago:?\s*R\$\s*([\d.,]+)/i);

  const mRecibo =
    txt.match(/Recibo\s*#(\d+)/i) ||
    txt.match(/Pedido\s*#(\d+)/i) ||
    String(nomeArquivo || "").match(/Recibo\s*#?(\d+)/i);

  return {
    origem: /CARTAO BRB|ipag\.com\.br/i.test(txt) ? "PDF_CARTAO_BRB" : "PDF_CP",
    data_pagamento: mData ? normalizarDataParaIso(mData[1]) : null,
    valor_pago_cents: mValor ? moedaParaCentavos(mValor[1]) : 0,
    cnpj_favorecido: favorecidoCnpj,
    favorecido_nome: favorecidoNome,
    identificador: mRecibo ? `Recibo Cartão BRB #${mRecibo[1]}` : null,
  };
}

// ── Camada 1D: Parser Determinístico de OS / 3 Orçamentos ────────────────────
function extrairDadosTextoPdfOs(texto, nomeArquivo) {
  const txt = String(texto || "").trim();
  const mOsTexto =
    txt.match(/#OS\s*(\d+)/i) ||
    txt.match(/N[ÚU]MERO DA OS[\s\S]{0,40}?#?OS\s*(\d+)/i);
  const mOsNome =
    String(nomeArquivo || "").match(/OrdemServico(?:Nro)?\s*(\d+)/i) ||
    String(nomeArquivo || "").match(/\bOS[\s_-]*(\d{3,10})\b/i);

  const mTotal = txt.match(/TOTAL A PAGAR\s*\n?\s*R\$\s*([\d.,]+)/i);

  if (!mOsTexto && !mOsNome && !mTotal) return null;
  const numOs = mOsTexto ? mOsTexto[1] : mOsNome ? mOsNome[1] : null;
  return {
    origem: mOsTexto ? "PDF_OS_TEXTO" : "NOME_ARQUIVO_OS",
    numero_os: numOs ? `OS ${numOs}` : null,
    numero_os_digitos: numOs || null,
    valor_os_cents: mTotal ? moedaParaCentavos(mTotal[1]) : 0,
  };
}

// ── Camada 2: Extração Visual Multimodal Unificada (Gemini Flash / OpenAI) ───
async function executarExtracaoMultimodalIA({
  arquivosOs,
  arquivosNf,
  arquivosCp,
  uex,
  portariasVigentes,
  pistasCamada1,
}) {
  const genAI = getGeminiClient();
  const openAiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (!genAI && !openAiKey) {
    return { dados: null, modelo: null, erro: "Chave de IA não configurada." };
  }

  const listaPortariasPrompt =
    portariasVigentes.length > 0
      ? portariasVigentes
          .map(
            (p) =>
              `- id=${p.id} | numero="${p.numero_portaria}" | tipo=${p.tipo} | titulo="${
                p.titulo_portaria || ""
              }"`
          )
          .join("\n")
      : "(Nenhuma portaria cadastrada ainda neste trimestre)";

  const promptSistema = `Você é um Auditor Contábil Especialista em Prestação de Contas Escolar do PDAF (Programa de Descentralização Administrativa e Financeira — SEEDF / UNIAG).
Analise visualmente todos os documentos enviados (Ordem de Serviço / 3 Orçamentos, Nota(s) Fiscal(is) e Comprovante(s) de Pagamento) e retorne APENAS um único objeto JSON válido seguindo rigorosamente as regras abaixo:

CONTEXTO DA CAIXA ESCOLAR (PAGADOR / TOMADOR — NUNCA CONFUNDA COM O FORNECEDOR!):
- Unidade Executora: "${uex?.nome_uex || "Caixa Escolar"}"
- CNPJ da Caixa Escolar (Pagador): "${uex?.cnpj || ""}"

PORTARIAS / EMENDAS ATIVAS DA ESCOLA NESTE TRIMESTRE:
${listaPortariasPrompt}

PISTAS DETERMINÍSTICAS JÁ EXTRAÍDAS DO TEXTO/XML (use para ancorar valores/chaves exatas):
${JSON.stringify(pistasCamada1)}

REGRAS CRÍTICAS DE EXTRAÇÃO E AUDITORIA:
1. ORDEM DE SERVIÇO (OS) OU 3 ORÇAMENTOS (Card 1):
   - No portal EDUCADF, a OS traz "NÚMERO DA OS" (ex.: "#OS 102631" -> retorne "OS 102631"), "TOTAL A PAGAR", "DADOS DO FORNECEDOR" e os itens solicitados.
   - Se o usuário enviou cotações/orçamentos de pesquisa de preços em vez de OS do EDUCADF, retorne "3 Orçamentos" em "ordem_servico_orcamentos".
2. NOTA FISCAL + LEITURA ÓPTICA DO CARIMBO PDAF (Card 2):
   - Extraia a Razão Social do EMITENTE/PRESTADOR e o CNPJ/CPF do EMITENTE/PRESTADOR (jamais retorne o CNPJ da Caixa Escolar destinatária!).
   - ATENÇÃO A MÚLTIPLAS NOTAS NUM MESMO PDF vs MÚLTIPLAS FOLHAS DA MESMA NOTA:
     * Se um PDF contiver várias Notas Fiscais DISTINTAS com números diferentes (ex.: NFS-e 219, 220, 221, 222, 223 e 224 da mesma empreitada), SOME o valor líquido de cada nota distinta e preencha "documento_fiscal" como "NFS-e 219 a 224".
     * Se for um único DANFE com "Folha 1/2" e "Folha 2/2" do MESMO número de NF-e (ex.: NF-e 56), NÃO duplique o valor total da nota!
   - INSPEÇÃO VISUAL OBRIGATÓRIA DO CARIMBO NA NOTA FISCAL:
     Procure em todas as páginas da Nota Fiscal pelo carimbo físico ou digital (geralmente intitulado "Programa de Descentralização Administrativo Financeiro" com campos preenchidos à caneta ou digitados: "Portaria Nº ___", "Programa PDAF/ ___", "I.E. Contemplada ___", "OS Nº: ___", "Contrato Nº ___") e carimbo de Atesto:
     * "carimbo_detectado": true se houver carimbo PDAF visível na NF, false caso a NF esteja limpa/sem carimbo.
     * "portaria_carimbo": texto exato escrito no campo Portaria Nº do carimbo (ex.: "793", "793/2025", "180/2024") ou null se em branco/sem carimbo.
     * "os_carimbo": número escrito no campo OS Nº do carimbo (ex.: "102631") ou null.
     * "exercicio_carimbo": ano escrito em "Programa PDAF/" (ex.: "2026") ou null.
     * "atesto_detectado": true se houver assinatura/carimbo de atesto de recebimento.
3. COMPROVANTE(S) DE PAGAMENTO (Card 3):
   - Extraia a data efetiva da liquidação bancária/cartão ("YYYY-MM-DD"), o CNPJ/CPF do FAVORECIDO/RECEBEDOR (em recibos "CARTAO BRB S/A", o CNPJ no bloco "Pagador:" é o da escola; o CNPJ do fornecedor fica junto ao nome da empresa no rodapé ou na página 2!) e a soma exata dos valores pagos.
4. CLASSIFICAÇÃO CONTÁBIL PÚBLICA (LEI 4.320/64 & MANUAL PDAF SEEDF):
   - "CAPITAL": SOMENTE aquisição de equipamentos e materiais permanentes duráveis incorporáveis ao patrimônio (ex.: bebedouros industriais, computadores, ar-condicionado, impressoras, eletrodomésticos, mobiliário escolar).
   - "CUSTEIO": Material de consumo (gás GLP, expediente/papelaria, limpeza, lâmpadas, peças de reposição) E TODOS OS SERVIÇOS DE TERCEIROS / MANUTENÇÃO E CONSERVAÇÃO PREDIAL / PEQUENOS REPAROS (ex.: NFS-e de reparo em banheiros, pintura, elétrica, hidráulica é SEMPRE CUSTEIO).
   - "MISTO": Apenas se a nota tiver explicitamente itens permanentes e itens de consumo/serviço separados.
5. "descricao_geral": Redija uma síntese executiva clara, formal e objetiva em português (máx. 150 caracteres) pronta para a planilha oficial da UNIAG (ex.: "Aquisição de 03 cargas de gás GLP P45", "Aquisição de materiais de expediente e papelaria (38 itens)", "Aquisição de 03 bebedouros industriais inox 200L 4 torneiras", "Serviços de manutenção e reparos hidráulicos/sanitários nos banheiros").

FORMATO OBRIGATÓRIO DO JSON DE RESPOSTA:
{
  "os": {
    "detectada": true,
    "tipo": "OS" | "TRES_ORCAMENTOS" | null,
    "numero_os_formatado": "OS 102631" | "3 Orçamentos" | null,
    "numero_os_digitos": "102631" | null,
    "fornecedor_nome": "string | null",
    "valor_total": 1350.00,
    "data_os": "YYYY-MM-DD | null",
    "resumo_itens": "string | null"
  },
  "nf": {
    "detectada": true,
    "documento_fiscal": "NF-e 171" | "NFS-e 219 a 224" | null,
    "fornecedor_razao_social": "string | null",
    "cnpj_cpf_fornecedor": "XX.XXX.XXX/XXXX-XX | null",
    "data_emissao": "YYYY-MM-DD | null",
    "valor_total": 1350.00,
    "carimbo_detectado": false,
    "portaria_carimbo": "string | null",
    "os_carimbo": "string | null",
    "exercicio_carimbo": "string | null",
    "ie_contemplada_carimbo": "string | null",
    "atesto_detectado": false
  },
  "cp": {
    "detectado": true,
    "data_pagamento": "YYYY-MM-DD | null",
    "valor_total_pago": 1350.00,
    "favorecido_nome": "string | null",
    "cnpj_cpf_favorecido": "XX.XXX.XXX/XXXX-XX | null",
    "identificador_pagamento": "string | null"
  },
  "classificacao": {
    "natureza": "CUSTEIO" | "CAPITAL" | "MISTO",
    "valor_custeio": 1350.00,
    "valor_capital": 0.00,
    "descricao_geral": "string"
  }
}`;

  const parts = [promptSistema];
  let totalBytesInline = 0;
  const MAX_BYTES_INLINE = 18 * 1024 * 1024; // Limite seguro p/ payload inline multimodal

  const anexarGrupo = (lista, rotuloCard) => {
    lista.forEach((arq, idx) => {
      const info = resolverMimeEExtensaoPdaf(arq);
      if (!info.ok || info.ext === "xml") return; // XML já foi extraído integralmente na Camada 1
      if (totalBytesInline + arq.buffer.length > MAX_BYTES_INLINE) return;
      totalBytesInline += arq.buffer.length;
      parts.push(
        `\n[${rotuloCard} — Arquivo ${idx + 1}: "${info.nomeOriginal}"]`
      );
      parts.push({
        inlineData: {
          mimeType: info.mimeType,
          data: arq.buffer.toString("base64"),
        },
      });
    });
  };

  anexarGrupo(arquivosOs, "CARD 1 (ORDEM DE SERVIÇO / 3 ORÇAMENTOS)");
  anexarGrupo(arquivosNf, "CARD 2 (NOTA FISCAL — VERIFICAR DADOS E CARIMBO)");
  anexarGrupo(arquivosCp, "CARD 3 (COMPROVANTE DE PAGAMENTO)");

  if (genAI) {
    for (const nomeModelo of MODELOS_GEMINI_EXTRATOR) {
      try {
        const generationConfig = {
          responseMimeType: "application/json",
          temperature: 0.1,
          maxOutputTokens: 4096,
        };
        if (nomeModelo.startsWith("gemini-2.5") || nomeModelo.startsWith("gemini-3")) {
          generationConfig.thinkingConfig = { thinkingBudget: 1024 };
        }

        const model = genAI.getGenerativeModel({
          model: nomeModelo,
          generationConfig,
        });

        const ac = new AbortController();
        const timer = setTimeout(() => {
          try {
            ac.abort();
          } catch {}
        }, 50000);

        let result;
        try {
          result = await model.generateContent(parts, {
            timeout: 48000,
            signal: ac.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        const rawText = result?.response?.text?.() || "";
        if (!rawText.trim()) {
          throw new Error(`Resposta vazia do modelo ${nomeModelo}`);
        }
        const parsed = parseJsonResilienteIA(rawText);
        return { dados: parsed, modelo: nomeModelo, erro: null };
      } catch (err) {
        console.warn(
          `[PDAF_EXTRACTOR] Falha no modelo ${nomeModelo}:`,
          String(err?.message || err).slice(0, 220)
        );
      }
    }
  }

  return {
    dados: null,
    modelo: null,
    erro: "Extração visual multimodal indisponível no momento; usando extração determinística.",
  };
}

// ── Camada 3: Casamento Inteligente da Portaria do Carimbo ───────────────────
export function conciliarPortariaDoCarimbo(portariaLidaRaw, portariasVigentes = []) {
  const texto = String(portariaLidaRaw || "").trim();
  if (!texto || portariasVigentes.length === 0) {
    return { portaria: null, metodo: null, candidatas: [] };
  }

  // Extrai número principal e ano opcional (ex.: "Portaria nº 793/2025" -> base="793", ano="2025")
  const limpo = texto
    .replace(/portaria|emenda|n[º°o.]?/gi, "")
    .trim()
    .toUpperCase();
  const mPartes = limpo.match(/(\d{1,6})(?:\s*[\/.-]\s*(\d{2,4}))?/);
  const numBase = mPartes ? String(Number(mPartes[1])) : limpo;
  const anoLido = mPartes?.[2]
    ? mPartes[2].length === 2
      ? `20${mPartes[2]}`
      : mPartes[2]
    : null;

  // 1) Igualdade exata normalizada (ex.: "793/2025" === "793/2025")
  for (const p of portariasVigentes) {
    const pNorm = String(p.numero_portaria || "")
      .replace(/portaria|emenda|n[º°o.]?/gi, "")
      .replace(/\s+/g, "")
      .toUpperCase();
    const lidoSemEspaco = limpo.replace(/\s+/g, "");
    if (pNorm && pNorm === lidoSemEspaco) {
      return { portaria: p, metodo: "EXATO", candidatas: [p] };
    }
  }

  // 2) Casamento pelo número base da Portaria (ex.: carimbo diz "793" e banco tem "793/2025")
  const candidatasBase = portariasVigentes.filter((p) => {
    const mp = String(p.numero_portaria || "").match(/(\d{1,6})(?:\s*[\/.-]\s*(\d{2,4}))?/);
    if (!mp) return false;
    return String(Number(mp[1])) === numBase;
  });

  if (candidatasBase.length === 1) {
    return {
      portaria: candidatasBase[0],
      metodo: "NUMERO_BASE_UNICO",
      candidatas: candidatasBase,
    };
  }

  if (candidatasBase.length > 1 && anoLido) {
    const porAno = candidatasBase.filter(
      (p) =>
        String(p.numero_portaria || "").includes(anoLido) ||
        String(p.data_portaria || "").startsWith(anoLido)
    );
    if (porAno.length === 1) {
      return { portaria: porAno[0], metodo: "NUMERO_E_ANO", candidatas: porAno };
    }
  }

  return { portaria: null, metodo: null, candidatas: candidatasBase };
}

// ── Orquestrador Principal Ponta a Ponta ─────────────────────────────────────
export async function analisarDossieDespesaPdaf({
  arquivosOs = [],
  arquivosNf = [],
  arquivosCp = [],
  exercicio,
  trimestre,
  uex = {},
  portariasVigentes = [],
  proximoNumeroCompra = 1,
}) {
  const cnpjEscolaDigits = apenasDigitos(uex?.cnpj || "");

  // 1) CAMADA 1: Extração Determinística Rápida (pdf-parse + XML)
  const detOs = [];
  for (const arq of arquivosOs) {
    const info = resolverMimeEExtensaoPdaf(arq);
    if (info.ext === "pdf") {
      try {
        const parsed = await pdfParse(arq.buffer);
        const d = extrairDadosTextoPdfOs(parsed.text, info.nomeOriginal);
        if (d) detOs.push(d);
      } catch {
        const d = extrairDadosTextoPdfOs("", info.nomeOriginal);
        if (d) detOs.push(d);
      }
    }
  }

  const detNf = [];
  for (const arq of arquivosNf) {
    const info = resolverMimeEExtensaoPdaf(arq);
    if (info.ext === "xml") {
      const xmlStr = arq.buffer.toString("utf8");
      const d = extrairDadosXmlNotaFiscal(xmlStr, cnpjEscolaDigits);
      if (d) detNf.push(d);
    } else if (info.ext === "pdf") {
      try {
        const parsed = await pdfParse(arq.buffer);
        const d = extrairDadosTextoPdfNotaFiscal(parsed.text, cnpjEscolaDigits);
        if (d) detNf.push(d);
      } catch {
        // PDF escaneado ou protegido — Camada 2 Multimodal assumirá
      }
    }
  }

  const detCp = [];
  for (const arq of arquivosCp) {
    const info = resolverMimeEExtensaoPdaf(arq);
    if (info.ext === "pdf") {
      try {
        const parsed = await pdfParse(arq.buffer);
        const d = extrairDadosTextoPdfComprovante(
          parsed.text,
          info.nomeOriginal,
          cnpjEscolaDigits
        );
        if (d) detCp.push(d);
      } catch {
        // Scan de comprovante — Camada 2 Multimodal assumirá
      }
    }
  }

  const pistasCamada1 = {
    os: detOs,
    nf: detNf,
    cp: detCp,
  };

  // 2) CAMADA 2: Inspeção Visual Multimodal (Obrigatória quando há PDFs/Imagens para ler Carimbo e OS EDUCADF)
  const temMidiaVisual = [...arquivosOs, ...arquivosNf, ...arquivosCp].some(
    (a) => resolverMimeEExtensaoPdaf(a).ext !== "xml"
  );

  let iaResult = { dados: null, modelo: null, erro: null };
  if (temMidiaVisual) {
    iaResult = await executarExtracaoMultimodalIA({
      arquivosOs,
      arquivosNf,
      arquivosCp,
      uex,
      portariasVigentes,
      pistasCamada1,
    });
  }

  const ia = iaResult.dados || {};
  const iaOs = ia.os || {};
  const iaNf = ia.nf || {};
  const iaCp = ia.cp || {};
  const iaClass = ia.classificacao || {};

  // 3) FUSÃO DETERMINÍSTICA + MULTIMODAL (Prioriza verdades matemáticas da Camada 1 quando presentes)
  const detNfPrincipal = detNf[0] || null;
  const somaDetNfCents = detNf.reduce(
    (acc, item) => acc + Number(item.valor_total_cents || 0),
    0
  );
  const somaDetCpCents = detCp.reduce(
    (acc, item) => acc + Number(item.valor_pago_cents || 0),
    0
  );
  const detOsPrincipal = detOs[0] || null;

  // Ordem de Serviço / 3 Orçamentos
  let ordemServicoOrcamentos = "";
  if (iaOs.tipo === "TRES_ORCAMENTOS") {
    ordemServicoOrcamentos = "3 Orçamentos";
  } else if (detOsPrincipal?.origem === "PDF_OS_TEXTO" && detOsPrincipal.numero_os) {
    ordemServicoOrcamentos = detOsPrincipal.numero_os;
  } else if (iaOs.numero_os_formatado) {
    ordemServicoOrcamentos = String(iaOs.numero_os_formatado).trim();
  } else if (detOsPrincipal?.numero_os) {
    ordemServicoOrcamentos = detOsPrincipal.numero_os;
  } else if (iaNf.os_carimbo) {
    ordemServicoOrcamentos = `OS ${apenasDigitos(iaNf.os_carimbo) || iaNf.os_carimbo}`;
  }

  const valorOsCents =
    detOsPrincipal?.valor_os_cents > 0
      ? detOsPrincipal.valor_os_cents
      : moedaParaCentavos(iaOs.valor_total);

  // Nota Fiscal (Chave de Acesso 44 dígitos e soma de múltiplas NFS-e têm prioridade matemática)
  const documentoFiscal =
    detNfPrincipal?.documento_fiscal ||
    (iaNf.documento_fiscal ? String(iaNf.documento_fiscal).trim() : "");

  let cnpjNf = detNfPrincipal?.cnpj_cpf || formatarCnpjCpf(iaNf.cnpj_cpf_fornecedor || "");
  if (apenasDigitos(cnpjNf) === cnpjEscolaDigits) cnpjNf = "";

  let cnpjCp =
    detCp.find((c) => c.cnpj_favorecido)?.cnpj_favorecido ||
    formatarCnpjCpf(iaCp.cnpj_cpf_favorecido || "");
  if (apenasDigitos(cnpjCp) === cnpjEscolaDigits) cnpjCp = "";

  const cnpjFinal = cnpjNf || cnpjCp || "";

  const fornecedorFinal = String(
    iaNf.fornecedor_razao_social ||
      detNfPrincipal?.fornecedor ||
      iaCp.favorecido_nome ||
      detCp[0]?.favorecido_nome ||
      iaOs.fornecedor_nome ||
      ""
  )
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

  const valorNfCents =
    somaDetNfCents > 0 ? somaDetNfCents : moedaParaCentavos(iaNf.valor_total);

  const valorCpCents =
    somaDetCpCents > 0 ? somaDetCpCents : moedaParaCentavos(iaCp.valor_total_pago);

  const valorReferenciaCents =
    valorNfCents > 0 ? valorNfCents : valorCpCents > 0 ? valorCpCents : valorOsCents;

  // Data de Pagamento (Comprovante bancário prevalece sempre para regime de caixa PDAF)
  const dataPagamentoIso =
    detCp.find((c) => c.data_pagamento)?.data_pagamento ||
    normalizarDataParaIso(iaCp.data_pagamento) ||
    detNfPrincipal?.data_emissao ||
    normalizarDataParaIso(iaNf.data_emissao) ||
    normalizarDataParaIso(iaOs.data_os) ||
    new Date().toISOString().slice(0, 10);

  // Classificação Custeio vs Capital (Regra SEEDF: NFS-e de serviço é sempre CUSTEIO)
  let natureza = String(iaClass.natureza || "CUSTEIO").toUpperCase().trim();
  if (!["CUSTEIO", "CAPITAL", "MISTO"].includes(natureza)) natureza = "CUSTEIO";
  if (detNfPrincipal?.eh_servico) {
    natureza = "CUSTEIO";
  }

  let valorCusteioCents = 0;
  let valorCapitalCents = 0;
  if (natureza === "CAPITAL") {
    valorCapitalCents = valorReferenciaCents;
  } else if (natureza === "MISTO") {
    const iaCust = moedaParaCentavos(iaClass.valor_custeio);
    const iaCap = moedaParaCentavos(iaClass.valor_capital);
    if (iaCust + iaCap === valorReferenciaCents && valorReferenciaCents > 0) {
      valorCusteioCents = iaCust;
      valorCapitalCents = iaCap;
    } else {
      valorCusteioCents = valorReferenciaCents;
      natureza = "CUSTEIO";
    }
  } else {
    valorCusteioCents = valorReferenciaCents;
  }

  const descricaoGeral = String(
    iaClass.descricao_geral ||
      iaOs.resumo_itens ||
      detNfPrincipal?.itens_resumo ||
      ""
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);

  // Carimbo na Nota Fiscal & Casamento com Portaria
  const carimboDetectado = Boolean(iaNf.carimbo_detectado);
  const portariaCarimboRaw = iaNf.portaria_carimbo
    ? String(iaNf.portaria_carimbo).trim()
    : null;
  const osCarimboRaw = iaNf.os_carimbo ? String(iaNf.os_carimbo).trim() : null;

  const matchPortaria = carimboDetectado
    ? conciliarPortariaDoCarimbo(portariaCarimboRaw, portariasVigentes)
    : { portaria: null, metodo: null, candidatas: [] };

  // 4) DIAGNÓSTICO DE CONCILIAÇÃO PRÉ-UNIAG (OS × NF × CP × Carimbo × Trimestre)
  const itensConciliacao = [];

  // 4.1) Verificação de CNPJ (NF vs Comprovante)
  if (cnpjNf && cnpjCp) {
    if (apenasDigitos(cnpjNf) === apenasDigitos(cnpjCp)) {
      itensConciliacao.push({
        nivel: "OK",
        codigo: "CNPJ_CONCILIADO",
        titulo: "CNPJ do Fornecedor Conciliado",
        detalhe: `Nota Fiscal e Comprovante emitidos para o mesmo CNPJ (${cnpjFinal}).`,
      });
    } else {
      itensConciliacao.push({
        nivel: "ERRO",
        codigo: "DIVERGENCIA_CNPJ",
        titulo: "Divergência de CNPJ (NF × Comprovante)",
        detalhe: `A Nota Fiscal pertence ao CNPJ ${cnpjNf}, mas o pagamento foi feito para ${cnpjCp}.`,
      });
    }
  }

  // 4.2) Verificação Matemática de Valores (OS × NF × CP)
  const valoresPresentes = [
    arquivosOs.length > 0 && valorOsCents > 0
      ? { label: "OS", cents: valorOsCents }
      : null,
    arquivosNf.length > 0 && valorNfCents > 0
      ? { label: "Nota Fiscal", cents: valorNfCents }
      : null,
    arquivosCp.length > 0 && valorCpCents > 0
      ? { label: "Comprovante", cents: valorCpCents }
      : null,
  ].filter(Boolean);

  if (valoresPresentes.length >= 2) {
    const baseCents = valoresPresentes[0].cents;
    const todosIguais = valoresPresentes.every(
      (v) => Math.abs(v.cents - baseCents) <= 1
    );
    if (todosIguais) {
      itensConciliacao.push({
        nivel: "OK",
        codigo: "VALORES_CONCILIADOS",
        titulo: `Valores 100% Conciliados (${formatarMoedaBR(
          valorReferenciaCents
        )})`,
        detalhe: `${valoresPresentes
          .map((v) => `${v.label}: ${formatarMoedaBR(v.cents)}`)
          .join(" • ")}.`,
      });
    } else if (
      valorNfCents > 0 &&
      valorCpCents > 0 &&
      valorCpCents < valorNfCents
    ) {
      const difCents = valorNfCents - valorCpCents;
      itensConciliacao.push({
        nivel: "AVISO",
        codigo: "COMPROVANTE_MENOR_QUE_NF",
        titulo: "Valor Pago Menor que a Nota Fiscal",
        detalhe: `NF: ${formatarMoedaBR(valorNfCents)} × Pago: ${formatarMoedaBR(
          valorCpCents
        )} (diferença de ${formatarMoedaBR(
          difCents
        )}). Se houve retenção tributária (ISS/IRRF/INSS), anexe também a guia DAR paga no Card 3.`,
      });
    } else {
      itensConciliacao.push({
        nivel: "ERRO",
        codigo: "DIVERGENCIA_VALORES",
        titulo: "Divergência de Valores entre Documentos",
        detalhe: valoresPresentes
          .map((v) => `${v.label}: ${formatarMoedaBR(v.cents)}`)
          .join(" × "),
      });
    }
  }

  // 4.3) Verificação do Carimbo na Nota Fiscal e Vínculo de Portaria
  if (arquivosNf.length > 0) {
    if (carimboDetectado) {
      if (matchPortaria.portaria) {
        itensConciliacao.push({
          nivel: "OK",
          codigo: "CARIMBO_PORTARIA_VINCULADA",
          titulo: `Carimbo PDAF Lido → Portaria ${matchPortaria.portaria.numero_portaria}`,
          detalhe: `Identificado no carimbo: Portaria "${portariaCarimboRaw}"${
            osCarimboRaw ? ` • OS "${osCarimboRaw}"` : ""
          }. Fonte selecionada automaticamente.`,
        });
      } else if (portariaCarimboRaw) {
        itensConciliacao.push({
          nivel: "AVISO",
          codigo: "PORTARIA_CARIMBO_NAO_LOCALIZADA",
          titulo: `Carimbo Indica Portaria "${portariaCarimboRaw}" (Não Localizada)`,
          detalhe:
            matchPortaria.candidatas.length > 1
              ? `Há mais de uma portaria com número "${portariaCarimboRaw}". Confirme manualmente no seletor abaixo.`
              : `A Portaria "${portariaCarimboRaw}" lida no carimbo ainda não consta cadastrada neste trimestre. Selecione a fonte manualmente ou cadastre a Portaria primeiro.`,
        });
      } else {
        itensConciliacao.push({
          nivel: "AVISO",
          codigo: "CARIMBO_SEM_NUMERO_PORTARIA",
          titulo: "Carimbo Detectado sem Nº de Portaria Legível",
          detalhe:
            "O carimbo do PDAF foi detectado na Nota Fiscal, mas o campo Portaria Nº está em branco ou ilegível. Selecione a Portaria manualmente abaixo.",
        });
      }

      // Valida se a OS escrita no carimbo bate com a OS enviada no Card 1
      const osCardDigitos = apenasDigitos(ordemServicoOrcamentos);
      const osCarimboDigitos = apenasDigitos(osCarimboRaw || "");
      if (
        osCardDigitos &&
        osCarimboDigitos &&
        osCardDigitos !== osCarimboDigitos
      ) {
        itensConciliacao.push({
          nivel: "AVISO",
          codigo: "DIVERGENCIA_OS_CARIMBO",
          titulo: "Nº da OS no Carimbo Difere do Card 1",
          detalhe: `O arquivo da OS é #${osCardDigitos}, mas o carimbo na NF registra OS #${osCarimboDigitos}.`,
        });
      }
    } else {
      itensConciliacao.push({
        nivel: "AVISO",
        codigo: "CARIMBO_AUSENTE_OU_ILEGIVEL",
        titulo: "Nota Fiscal sem Carimbo PDAF Identificado",
        detalhe:
          "Dados extraídos normalmente! Selecione abaixo qual Portaria/Emenda pagou esta despesa e lembre-se de substituir pela NF carimbada/atestada antes de enviar à UNIAG.",
      });
    }
  }

  // 4.4) Verificação de Pertencimento da Data de Pagamento ao Trimestre Selecionado
  if (dataPagamentoIso && exercicio && trimestre) {
    const anoPag = Number(dataPagamentoIso.slice(0, 4));
    const mesPag = Number(dataPagamentoIso.slice(5, 7));
    const triPag = Math.ceil(mesPag / 3);
    if (anoPag !== Number(exercicio) || triPag !== Number(trimestre)) {
      itensConciliacao.push({
        nivel: "AVISO",
        codigo: "DATA_FORA_DO_TRIMESTRE",
        titulo: `Pagamento em ${formatarDataIsoParaBR(
          dataPagamentoIso
        )} (${triPag}º Tri/${anoPag})`,
        detalhe: `A data do comprovante pertence ao ${triPag}º Trimestre/${anoPag}, diferente do filtro atual (${trimestre}º Trimestre/${exercicio}).`,
      });
    }
  }

  // 4.5) Lembrete de Incorporação Patrimonial para Bens de Capital
  if (valorCapitalCents > 0) {
    itensConciliacao.push({
      nivel: "AVISO",
      codigo: "CAPITAL_EXIGE_INCORPORACAO",
      titulo: "Bem Permanente (Capital) Identificado",
      detalhe:
        "Informe o Nº do Processo SEI de Incorporação Patrimonial antes do fechamento do trimestre para a UNIAG.",
    });
  }

  // 4.6) Informação quando múltiplas NFS-e foram somadas automaticamente
  if (detNfPrincipal?.qtd_notas_agrupadas > 1) {
    itensConciliacao.push({
      nivel: "OK",
      codigo: "MULTI_NFSE_CONSOLIDADA",
      titulo: `${detNfPrincipal.qtd_notas_agrupadas} Notas Fiscais Agrupadas (${documentoFiscal})`,
      detalhe: `Soma exata calculada automaticamente: ${formatarMoedaBR(
        valorNfCents
      )}.`,
    });
  }

  const temErro = itensConciliacao.some((i) => i.nivel === "ERRO");
  const temAviso = itensConciliacao.some((i) => i.nivel === "AVISO");
  const statusGeral = temErro
    ? "DIVERGENCIA_DETECTADA"
    : temAviso
    ? "CONCILIADO_COM_AVISOS"
    : "CONCILIADO_OK";

  const portariaSugerida = matchPortaria.portaria || null;

  return {
    ok: true,
    modelo_ia: iaResult.modelo,
    aviso_ia: iaResult.erro,
    campos_sugeridos: {
      compra: `${Math.max(1, Number(proximoNumeroCompra) || 1)}ª Compra`,
      data_pagamento: dataPagamentoIso,
      documento_fiscal: documentoFiscal,
      ordem_servico_orcamentos: ordemServicoOrcamentos,
      fornecedor: fornecedorFinal,
      cnpj_cpf: cnpjFinal,
      descricao_geral: descricaoGeral,
      natureza_sugerida: natureza,
      valor_custeio: centavosParaDecimal(valorCusteioCents),
      valor_capital: centavosParaDecimal(valorCapitalCents),
      valor_total: centavosParaDecimal(valorReferenciaCents),
      fonte_recurso: portariaSugerida ? portariaSugerida.tipo : "ORDINARIO",
      portaria_id: portariaSugerida ? Number(portariaSugerida.id) : null,
    },
    carimbo_nf: {
      detectado: carimboDetectado,
      portaria_lida: portariaCarimboRaw,
      os_lida: osCarimboRaw,
      exercicio_lido: iaNf.exercicio_carimbo || null,
      ie_contemplada: iaNf.ie_contemplada_carimbo || null,
      atesto_detectado: Boolean(iaNf.atesto_detectado),
      portaria_vinculada_id: portariaSugerida ? Number(portariaSugerida.id) : null,
      portaria_vinculada_numero: portariaSugerida
        ? portariaSugerida.numero_portaria
        : null,
    },
    resumo_por_card: {
      os: {
        arquivos: arquivosOs.length,
        numero: ordemServicoOrcamentos || null,
        valor: centavosParaDecimal(valorOsCents),
      },
      nf: {
        arquivos: arquivosNf.length,
        documento: documentoFiscal || null,
        valor: centavosParaDecimal(valorNfCents),
        carimbo_detectado: carimboDetectado,
      },
      cp: {
        arquivos: arquivosCp.length,
        data_pagamento: dataPagamentoIso,
        valor: centavosParaDecimal(valorCpCents),
      },
    },
    conciliacao: {
      status_geral: statusGeral,
      itens: itensConciliacao,
    },
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// MOTOR ANTI-DUPLICIDADE (SHA-256 BINÁRIO + IDENTIDADE FISCAL / BANCÁRIA / OS)
// Garante que nenhuma OS, Nota Fiscal ou Comprovante seja lançado em duplicidade
// ══════════════════════════════════════════════════════════════════════════════

export function calcularSha256Buffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

export function normalizarNumeroOsUnico(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  // "3 Orçamentos" ou pesquisa de preços não é número único de OS do EDUCADF
  if (/or[çc]amento|cota[çc][ãa]o|pesquisa|dispensa/i.test(s)) {
    return null;
  }
  const m =
    s.match(/(?:OS|OrdemServico(?:Nro)?)[\s#:_-]*(\d{2,12})\b/i) ||
    s.match(/^#?(\d{3,12})$/);
  if (!m) return null;
  const numLimpo = String(Number(m[1]));
  if (!numLimpo || numLimpo === "0") return null;
  return `OS:${numLimpo}`;
}

export function normalizarChaveNotaFiscalUnica(cnpjCpfRaw, docFiscalRaw) {
  const docDigits = apenasDigitos(cnpjCpfRaw);
  if (docDigits.length !== 11 && docDigits.length !== 14) return null;

  let nfStr = String(docFiscalRaw || "")
    .trim()
    .replace(/s[ée]rie\s*\d+/gi, "")
    .replace(/\b(?:nf-?e|nfs-?e|nfc-?e|nota\s*fiscal|danfe|n[º°o.]?)\b/gi, " ")
    .trim();
  if (!nfStr) return null;

  // Caso de intervalo consolidado (ex.: "219 a 224")
  const mRange = nfStr.match(/(\d[\d.]*)\s*(?:a|ate|até|-)\s*(\d[\d.]*)/i);
  if (mRange) {
    const n1 = Number(apenasDigitos(mRange[1]));
    const n2 = Number(apenasDigitos(mRange[2]));
    if (n1 > 0 && n2 > 0) {
      return `NF:${docDigits}:${n1}-${n2}`;
    }
  }

  // Número único (ex.: "333.747" -> "333747" ou "000.000.171" -> "171")
  const mSingle = nfStr.match(/(\d[\d.]*)/);
  if (!mSingle) return null;
  const d = apenasDigitos(mSingle[1]);
  if (!d) return null;
  const numSemZeros = String(Number(d));
  if (!numSemZeros || numSemZeros === "0") return null;
  return `NF:${docDigits}:${numSemZeros}`;
}

export function extrairChavesComprovanteUnicas(textoRaw, nomeOriginal = "") {
  const txt = String(textoRaw || "");
  const nome = String(nomeOriginal || "");
  const chaves = [];
  let label = null;

  const mRecibo =
    txt.match(/(?:Recibo|Pedido)\s*#(\d{3,15})/i) ||
    nome.match(/Recibo\s*#?(\d{3,15})/i);
  if (mRecibo) {
    chaves.push(`CP_BRB:${Number(mRecibo[1])}`);
    label = `Recibo #${mRecibo[1]}`;
  }

  const mTid = txt.match(/\bTID\s*\n?\s*(\d{16,52})\b/i);
  if (mTid) {
    chaves.push(`CP_TID:${mTid[1]}`);
    if (!label) label = `TID ${mTid[1].slice(0, 12)}...`;
  }

  const mAut = txt.match(
    /(?:Autentica[çc][ãa]o(?:\s+Banc[áa]ria|\s+Eletr[ôo]nica)?|ID\s+da\s+Transa[çc][ãa]o|EndToEndId)[:\s]+([A-Z0-9]{14,44})\b/i
  );
  if (mAut) {
    chaves.push(`CP_AUT:${mAut[1].toUpperCase()}`);
    if (!label) label = `Autenticação ${mAut[1].slice(0, 12)}`;
  }

  return { chaves: [...new Set(chaves)], label };
}

/**
 * Extrai assinatura rápida (<100ms, custo zero de IA) de um arquivo individual
 * para bloqueio imediato de duplicidade no upload e na gravação.
 */
export async function extrairAssinaturaAntiDuplicidadeArquivo({
  buffer,
  originalname,
  mimetype,
  tipoDoc,
  cnpjEscola = "",
}) {
  const sha256 = calcularSha256Buffer(buffer);
  const info = resolverMimeEExtensaoPdaf({ originalname, mimetype });
  const cnpjEscolaDigits = apenasDigitos(cnpjEscola);
  const chaves = [];
  let resumoLegivel = info.nomeOriginal;

  if (tipoDoc === "OS_ORCAMENTOS") {
    let texto = "";
    if (info.ext === "pdf") {
      try {
        const parsed = await pdfParse(buffer);
        texto = parsed.text || "";
      } catch {}
    }
    const dOs = extrairDadosTextoPdfOs(texto, info.nomeOriginal);
    const chaveOs =
      normalizarNumeroOsUnico(dOs?.numero_os) ||
      normalizarNumeroOsUnico(info.nomeOriginal);
    if (chaveOs) {
      chaves.push(chaveOs);
      resumoLegivel = `OS ${chaveOs.replace("OS:", "")}`;
    }
  } else if (tipoDoc === "NOTA_FISCAL") {
    if (info.ext === "xml") {
      const dXml = extrairDadosXmlNotaFiscal(
        buffer.toString("utf8"),
        cnpjEscolaDigits
      );
      const chNf = normalizarChaveNotaFiscalUnica(
        dXml?.cnpj_cpf,
        dXml?.documento_fiscal
      );
      if (chNf) chaves.push(chNf);
      if (dXml?.documento_fiscal) resumoLegivel = dXml.documento_fiscal;
    } else if (info.ext === "pdf") {
      try {
        const parsed = await pdfParse(buffer);
        const dPdf = extrairDadosTextoPdfNotaFiscal(
          parsed.text || "",
          cnpjEscolaDigits
        );
        if (dPdf?.chave_acesso) {
          chaves.push(`NFEKEY:${dPdf.chave_acesso}`);
        }
        const chNf = normalizarChaveNotaFiscalUnica(
          dPdf?.cnpj_cpf,
          dPdf?.documento_fiscal
        );
        if (chNf) chaves.push(chNf);
        if (dPdf?.documento_fiscal) resumoLegivel = dPdf.documento_fiscal;
      } catch {}
    }
  } else if (tipoDoc === "COMPROVANTE") {
    let texto = "";
    if (info.ext === "pdf") {
      try {
        const parsed = await pdfParse(buffer);
        texto = parsed.text || "";
      } catch {}
    }
    const cpUnic = extrairChavesComprovanteUnicas(texto, info.nomeOriginal);
    for (const c of cpUnic.chaves) chaves.push(c);
    if (cpUnic.label) resumoLegivel = cpUnic.label;
  }

  const chavesUnicas = [...new Set(chaves.filter(Boolean))];
  return {
    sha256,
    identificador_doc: chavesUnicas[0] || null,
    chaves_busca: chavesUnicas,
    resumo_legivel: resumoLegivel,
    nome_original: info.nomeOriginal,
  };
}
