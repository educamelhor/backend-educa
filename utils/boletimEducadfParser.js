// apps/educa-backend/utils/boletimEducadfParser.js
// ============================================================================
// PARSER POR COORDENADAS DO BOLETIM EDUCADF (SEEDF) — Fundamental e Médio
// (Compatível com layouts Clássico e Novo Ensino Médio c/ Áreas, Rec. e Por AC)
// ----------------------------------------------------------------------------
// Como funciona:
//   1. Extrai todos os fragmentos de texto com suas coordenadas (x, y, w, cx).
//   2. Segmenta os estudantes por "Nome do(a) Estudante:", extraindo RE, etapa,
//      ano letivo, código da turma no PDF e eventual aviso de inativação/transferência.
//   3. Para cada tabela ("Componentes/Unidades...") do estudante, resolve suas
//      próprias âncoras horizontais dinamicamente a partir dos cabeçalhos daquela
//      seção:
//        • xNomeMin = h.x - 5 (isola automaticamente a coluna esquerda mesclada
//          "Áreas de Conhecimento" quando presente, onde h.x ≈ 127 ou 136);
//        • 4 colunas "M/C/N" (notas dos 1º..4º bimestres);
//        • 4 colunas "Faltas" bimestrais (distinguidas de "Total de Faltas" pela
//          posição à esquerda de "Por CC" / alinhamento com "Total de");
//        • "Por CC", "Recuperação", "Por AC" (célula verticalmente mesclada por
//          área, ignorada antes do agrupamento de linhas), "Total de Faltas" e
//          "Situação" (por âncora dinâmica, suportando "EM RECUPERAÇÃO" em x < 800).
// ============================================================================

import pdf from "pdf-parse/lib/pdf-parse.js";

/** Conceitos formativos da SEEDF (Itinerários) → escala decimal. */
export const CONCEITO_NOTA_MAP = {
  EP: 10.0, // Envolvimento Pleno
  ES: 8.0,  // Envolvimento Satisfatório
  ER: 6.0,  // Envolvimento Regular
  EI: 4.0,  // Envolvimento Insatisfatório
  SE: 0.0,  // Sem Envolvimento
};

const POS_PAGINA = 1000;      // desloca cada página para uma posição vertical monotônica
const TOL_LINHA = 3;          // pt — itens de dados na mesma linha horizontal
const TOL_NOME = 10;          // pt — distância máx. entre linha de nome quebrado e linha de dados
const TOL_COLUNA = 15;        // pt — distância máx. entre centro do valor e centro da coluna
const BANDA_CABECALHO = 24;   // pt — altura (±) da faixa de cabeçalho em torno de "Componentes/..."

const normTxt = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .trim();

const porPos = (a, b) => a.pos - b.pos || a.x - b.x;
const porX = (a, b) => a.x - b.x;

// ----------------------------------------------------------------------------
// 1) Extração dos itens (texto + coordenadas) de cada página
// ----------------------------------------------------------------------------
export async function extrairPaginasPdf(buffer) {
  const paginas = [];
  const render = async (pageData) => {
    const tc = await pageData.getTextContent({
      normalizeWhitespace: true,
      disableCombineTextItems: false,
    });
    const itens = [];
    for (const it of tc.items) {
      const str = String(it.str ?? "").trim();
      if (!str) continue;
      const x = it.transform[4];
      const y = it.transform[5];
      const w = it.width || 0;
      // O EDUCADF desenha alguns textos duas vezes (negrito simulado) — deduplica
      if (itens.some((o) => o.str === str && Math.abs(o.x - x) <= 2 && Math.abs(o.y - y) <= 2)) {
        continue;
      }
      itens.push({ str, x, y, w, cx: x + w / 2 });
    }
    paginas.push({ page: pageData.pageNumber, itens });
    return "";
  };
  await pdf(buffer, { pagerender: render });
  paginas.sort((a, b) => a.page - b.page);
  return paginas;
}

// ----------------------------------------------------------------------------
// 2) Segmentação por estudante
//    Um novo estudante começa em toda página que contém "Nome do(a) Estudante:".
//    As páginas seguintes sem esse cabeçalho pertencem ao mesmo estudante.
// ----------------------------------------------------------------------------
export function segmentarAlunos(paginas) {
  const alunos = [];
  let atual = null;

  for (const pg of paginas) {
    const nomeItem = pg.itens.find((i) => /^Nome do\(a\) Estudante:/i.test(i.str));

    if (!nomeItem) {
      if (atual) atual.paginas.push(pg);
      continue;
    }

    atual = {
      paginas: [pg],
      nome: null,
      re: null,
      anoLetivo: null,
      etapa: "FUNDAMENTAL",
      turmaPdf: null,
      turnoPdf: null,
      situacaoMatriculaInativa: null,
      paginaInicial: pg.page,
    };
    alunos.push(atual);

    const naLinha = (ref) => pg.itens.filter((i) => Math.abs(i.y - ref.y) <= 2.5).sort(porX);

    // Nome (itens à esquerda do "RE") e RE (itens à direita)
    const linhaNome = naLinha(nomeItem);
    const nomeTxt = linhaNome
      .filter((i) => i.x < 685)
      .map((i) => i.str)
      .join(" ");
    atual.nome = nomeTxt.replace(/^.*?Estudante:\s*/i, "").trim() || null;

    const reTxt = linhaNome
      .filter((i) => i.x >= 685)
      .map((i) => i.str)
      .join(" ");
    const reM = reTxt.match(/(\d{3,})/);
    atual.re = reM ? parseInt(reM[1], 10) : null;

    // Etapa e ano letivo a partir da linha "BOLETIM ESCOLAR - ENSINO ... - ANO LETIVO: 2026"
    const titulo = pg.itens.find((i) => /BOLETIM ESCOLAR/i.test(i.str));
    if (titulo) {
      const txt = naLinha(titulo)
        .map((i) => i.str)
        .join(" ");
      atual.etapa = normTxt(txt).includes("ENSINO MEDIO") ? "MEDIO" : "FUNDAMENTAL";
      const anoM = txt.match(/ANO LETIVO:\s*(\d{4})/i);
      atual.anoLetivo = anoM ? parseInt(anoM[1], 10) : null;
    }

    // Turma e turno informados no cabeçalho do estudante (ex.: "TURMA: EMI_1_I_1_D")
    const itemTurmaLabel = pg.itens.find((i) => /^TURMA:?$/i.test(i.str));
    if (itemTurmaLabel) {
      const linhaTurma = naLinha(itemTurmaLabel);
      const txtTurmaLinha = linhaTurma.map((i) => i.str).join(" ");
      const mTurma = txtTurmaLinha.match(/TURMA:\s*(.+?)(?:\s+TURNO:|$)/i);
      if (mTurma) atual.turmaPdf = mTurma[1].trim();
      const mTurno = txtTurmaLinha.match(/TURNO:\s*(\S+)/i);
      if (mTurno) atual.turnoPdf = mTurno[1].trim();
    }

    // Detecta aviso oficial do EDUCADF de aluno já inativado/transferido/desagrupado na turma
    const textoCabecalho = pg.itens
      .filter((i) => i.y < nomeItem.y && i.y > nomeItem.y - 110)
      .sort((a, b) => b.y - a.y || a.x - b.x)
      .map((i) => i.str)
      .join(" ");
    const mInativo = textoCabecalho.match(/inativado com a situa\S+\s+([^.]+)\./i);
    if (mInativo) {
      atual.situacaoMatriculaInativa = mInativo[1].trim();
    }
  }
  return alunos;
}

// ----------------------------------------------------------------------------
// 3) Classificação do conteúdo de uma célula
// ----------------------------------------------------------------------------
function isTracoVazio(str) {
  return /^-+$/.test(String(str || "").trim());
}

function classificarValor(str) {
  const s = String(str || "").trim();
  if (isTracoVazio(s)) {
    return { tipo: "vazio", num: null, raw: s };
  }
  if (/^\d{1,2},\d{2}$/.test(s)) {
    return { tipo: "decimal", num: parseFloat(s.replace(",", ".")), raw: s };
  }
  if (/^\d{1,3}$/.test(s)) {
    return { tipo: "inteiro", num: parseInt(s, 10), raw: s };
  }
  const c = s.toUpperCase();
  if (CONCEITO_NOTA_MAP[c] !== undefined) {
    return { tipo: "conceito", num: CONCEITO_NOTA_MAP[c], raw: c };
  }
  return null;
}

const novaCelula = () => ({ nota: null, notaRaw: null, faltas: null });

// ----------------------------------------------------------------------------
// 4) Leitura dinâmica das âncoras de cabeçalho de uma seção de tabela
// ----------------------------------------------------------------------------
function extrairBandaCabecalho(fluxo, h) {
  const banda = fluxo.filter((i) => i.pg === h.pg && Math.abs(i.y - h.y) <= BANDA_CABECALHO);
  const mcn = banda.filter((i) => i.str === "M/C/N").sort(porX);
  const itemPorCC = banda.find((i) => /^Por CC$/i.test(i.str.trim()));
  const itemRec = banda.find((i) => /^Recupera/i.test(i.str.trim()));
  const itemPorAC = banda.find((i) => /^Por AC$/i.test(i.str.trim()));
  const itemTotalDe = banda.find((i) => /^Total de$/i.test(i.str.trim()));
  const itemSit = banda.find((i) => /^Situa/i.test(i.str.trim()));
  const temColunaArea = banda.some((i) => /reas de Conhecimento/i.test(i.str));

  const todosFaltas = banda.filter((i) => i.str === "Faltas").sort(porX);

  // Identifica "Total de Faltas" dinamicamente (à direita de "Por CC" ou alinhado a "Total de"),
  // sem depender de X fixo >= 700 (no novo layout FGB do EDUCADF ele fica em x ≈ 678).
  let itemTotF = null;
  if (itemTotalDe) {
    itemTotF =
      todosFaltas.find((f) => Math.abs(f.cx - itemTotalDe.cx) <= 16) || null;
  }
  if (!itemTotF && itemPorCC) {
    itemTotF = todosFaltas.find((f) => f.cx > itemPorCC.cx + 15) || null;
  }
  if (!itemTotF && todosFaltas.length > 4) {
    itemTotF = todosFaltas[todosFaltas.length - 1];
  }

  const fal = todosFaltas
    .filter((f) => {
      if (itemTotF && f === itemTotF) return false;
      if (itemPorCC && f.cx > itemPorCC.cx) return false;
      return true;
    })
    .sort(porX);

  return {
    hx: h.x,
    temColunaArea,
    mcn,
    fal,
    itemPorCC,
    itemRec,
    itemPorAC,
    itemTotF,
    itemSit,
    completa: mcn.length === 4 && fal.length === 4,
  };
}

// ----------------------------------------------------------------------------
// 5) Extração da tabela de componentes de UM estudante
// ----------------------------------------------------------------------------
export function extrairTabelaAluno(aluno) {
  const resultado = { linhas: [], erros: [] };

  const fluxo = [];
  aluno.paginas.forEach((pg, idx) => {
    for (const it of pg.itens) {
      fluxo.push({ ...it, pg: idx, pos: idx * POS_PAGINA + (POS_PAGINA - it.y) });
    }
  });
  fluxo.sort(porPos);

  const cabecalhos = fluxo.filter((i) => /^Componentes\/Unidades/i.test(i.str));
  if (cabecalhos.length === 0) {
    resultado.erros.push("Tabela de componentes curriculares não encontrada.");
    return resultado;
  }

  // Tudo a partir de "Data de Emissão:" / "Data de emissão:" é rodapé/assinatura/legendas.
  const itemFim = fluxo.find((i) => /^Data de Emiss/i.test(i.str));
  const posFim = itemFim ? itemFim.pos : Infinity;

  const bandas = cabecalhos.map((h) => extrairBandaCabecalho(fluxo, h));
  const bandasCompletas = bandas.filter((b) => b.completa);
  if (bandasCompletas.length === 0) {
    resultado.erros.push("Cabeçalho de colunas (M/C/N × Faltas por bimestre) não reconhecido no boletim.");
    return resultado;
  }

  for (let s = 0; s < cabecalhos.length; s++) {
    const h = cabecalhos[s];
    const prox = cabecalhos[s + 1];

    // Se um cabeçalho quebrou entre páginas, empresta da tabela completa de mesma geometria (h.x próximo)
    let b = bandas[s];
    if (!b.completa) {
      b =
        bandasCompletas.find((c) => Math.abs(c.hx - h.x) <= 15) ||
        bandasCompletas[0];
    }

    const { mcn, fal, itemPorCC, itemRec, itemPorAC, itemTotF, itemSit, hx, temColunaArea } = b;

    const ancoras = [];
    mcn.forEach((it, k) => ancoras.push({ tipo: "nota", bim: k + 1, cx: it.cx }));
    fal.forEach((it, k) => ancoras.push({ tipo: "falta", bim: k + 1, cx: it.cx }));
    if (itemPorCC) ancoras.push({ tipo: "porCC", cx: itemPorCC.cx });
    if (itemRec) ancoras.push({ tipo: "recuperacao", cx: itemRec.cx });
    if (itemPorAC) ancoras.push({ tipo: "porAC", cx: itemPorAC.cx });
    if (itemTotF) ancoras.push({ tipo: "totalFaltas", cx: itemTotF.cx });

    // Limites horizontais da coluna de Nome da Disciplina:
    //  • Quando há coluna "Áreas de Conhecimento" à esquerda (x ≈ 44), os nomes das disciplinas
    //    começam alinhados a "Componentes/Unidades" (hx ≈ 127 na FGB, hx ≈ 136 nos IF por Área).
    const xNomeMin = temColunaArea || hx > 85 ? hx - 5 : 0;
    const xNomeMax = mcn[0].x - 6;

    // Âncora dinâmica da coluna "Situação" (no novo layout "EM RECUPERAÇÃO" inicia em x ≈ 784)
    const cxSituacao = itemSit ? itemSit.cx : 835;
    const xMinSituacao = Math.max(
      (itemTotF ? itemTotF.cx : 700) + 28,
      (itemSit ? itemSit.x : 800) - 34
    );

    // Determina fim vertical desta seção:
    //  • Para antes do próximo cabeçalho de tabela, antes de "Data de emissão:" E
    //    antes de blocos de nota de rodapé ("Observações: 1. A Língua Espanhola..." ou títulos de seção seguintes).
    const posIni = h.pos + 11;
    let posLim = Math.min(prox ? prox.pos - BANDA_CABECALHO : Infinity, posFim);

    const marcadorCorteSecao = fluxo.find((i) => {
      if (!(i.pos > posIni && i.pos < posLim)) return false;
      const n = normTxt(i.str);
      if (n.startsWith("OBSERVACOES:") || n === "OBSERVACOES") return true;
      if (n.startsWith("ITINERARIO FORMATIVO") && i.x > 200) return true;
      if (n.startsWith("ITINERARIOS FORMATIVOS POR AREA")) return true;
      if (n.startsWith("FORMACAO GERAL BASICA") && i.x > 200) return true;
      return false;
    });
    if (marcadorCorteSecao) {
      posLim = Math.min(posLim, marcadorCorteSecao.pos - 2);
    }

    const dados = fluxo.filter((i) => {
      if (!(i.pos > posIni && i.pos < posLim)) return false;
      if (/^P.gina\s+\d+\s+de\s+\d+/i.test(i.str)) return false;
      const n = normTxt(i.str);
      if (
        n.startsWith("ITINERARIO FORMATIVO") ||
        n.startsWith("ITINERARIOS FORMATIVOS") ||
        n.startsWith("FORMACAO GERAL BASICA")
      ) {
        return false;
      }
      if (
        /^[1-4]\.\S?\s*BIMESTRE$/.test(n) ||
        /^(RESULTADO|TOTAL DE|M\/C\/N|FALTAS|POR CC|POR AC|RECUPERACAO|SITUACAO|CURRICULARES|AREAS DE CONHECIMENTO)$/.test(n)
      ) {
        return false;
      }
      if (n.startsWith("COMPONENTES/UNIDADES")) return false;
      // Ignora textos da coluna esquerda mesclada "Áreas de Conhecimento"
      if (i.x < xNomeMin) return false;
      return true;
    });

    const isItemSituacao = (it) =>
      it.x >= xMinSituacao || Math.abs(it.cx - cxSituacao) <= 36;

    // Células da coluna "Por AC" são verticalmente mescladas por Área de Conhecimento
    // (impressas em Y intermediário entre duas disciplinas). Ignoramos antes de montar linhasDados.
    const isItemPorAC = (it) => {
      if (!itemPorAC || isItemSituacao(it)) return false;
      let melhor = null;
      let dist = Infinity;
      for (const a of ancoras) {
        const d = Math.abs(it.cx - a.cx);
        if (d < dist) {
          dist = d;
          melhor = a;
        }
      }
      return Boolean(melhor && melhor.tipo === "porAC" && dist <= TOL_COLUNA);
    };

    // ── Linhas = agrupamento por posição vertical dos itens à direita do nome
    const linhasDados = [];
    for (const it of dados.filter((i) => i.x >= xNomeMax)) {
      if (isItemPorAC(it)) continue;

      let ln = linhasDados.find((l) => Math.abs(l.pos - it.pos) <= TOL_LINHA);
      if (!ln) {
        ln = { pos: it.pos, valores: [], nomes: [], status: null };
        linhasDados.push(ln);
      }
      if (isItemSituacao(it)) {
        ln.status = ln.status ? `${ln.status} ${it.str}` : it.str;
      } else {
        ln.valores.push(it);
      }
    }

    // ── Nomes: cada fragmento em [xNomeMin, xNomeMax) vai para a linha de dados mais próxima
    const orfas = [];
    for (const it of dados.filter((i) => i.x >= xNomeMin && i.x < xNomeMax).sort(porPos)) {
      let melhor = null;
      let dist = Infinity;
      for (const l of linhasDados) {
        const d = Math.abs(l.pos - it.pos);
        if (d < dist) {
          dist = d;
          melhor = l;
        }
      }
      if (melhor && dist <= TOL_NOME) {
        melhor.nomes.push(it);
      } else {
        const ultima = orfas[orfas.length - 1];
        if (ultima && Math.abs(ultima.posUltima - it.pos) <= TOL_NOME) {
          ultima.nomes.push(it);
          ultima.posUltima = it.pos;
        } else {
          orfas.push({ pos: it.pos, posUltima: it.pos, valores: [], nomes: [it], status: null });
        }
      }
    }

    const linhasSecao = [...linhasDados, ...orfas].sort((a, b) => a.pos - b.pos);

    for (const ln of linhasSecao) {
      const nomesOrd = [...ln.nomes].sort(porPos);
      const linhasTexto = [];
      for (const it of nomesOrd) {
        const alvo = linhasTexto.find((t) => Math.abs(t.pos - it.pos) <= 2.5);
        if (alvo) alvo.itens.push(it);
        else linhasTexto.push({ pos: it.pos, itens: [it] });
      }
      const nomeRaw = linhasTexto
        .map((t) => t.itens.sort(porX).map((i) => i.str).join(" "))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

      const linha = {
        secao: s,
        nomeRaw,
        bim: { 1: novaCelula(), 2: novaCelula(), 3: novaCelula(), 4: novaCelula() },
        porCC: null,
        recuperacao: null,
        totalFaltas: null,
        status: ln.status,
        anomalias: [],
        avisos: [],
        invalida: false,
      };

      for (const v of ln.valores) {
        let melhor = null;
        let dist = Infinity;
        for (const a of ancoras) {
          const d = Math.abs(v.cx - a.cx);
          if (d < dist) {
            dist = d;
            melhor = a;
          }
        }
        if (!melhor || dist > TOL_COLUNA) {
          linha.anomalias.push(`valor "${v.str}" fora de qualquer coluna (x=${Math.round(v.cx)})`);
          continue;
        }

        const val = classificarValor(v.str);
        if (!val) {
          linha.anomalias.push(
            `valor inesperado "${v.str}" na coluna ${melhor.tipo}${melhor.bim ? " " + melhor.bim + "º bim" : ""}`
          );
          continue;
        }
        if (val.tipo === "vazio") continue;

        if (melhor.tipo === "nota") {
          if (val.tipo === "inteiro") {
            linha.anomalias.push(`"${v.str}" é inteiro na coluna de nota do ${melhor.bim}º bim`);
            continue;
          }
          if (val.num < 0 || val.num > 10) {
            linha.anomalias.push(`nota ${v.str} fora de 0–10 no ${melhor.bim}º bim`);
            continue;
          }
          const cel = linha.bim[melhor.bim];
          if (cel.nota !== null) {
            linha.anomalias.push(`duas notas na mesma célula do ${melhor.bim}º bim`);
            continue;
          }
          cel.nota = val.num;
          cel.notaRaw = val.raw;
        } else if (melhor.tipo === "falta") {
          if (val.tipo !== "inteiro") {
            linha.anomalias.push(`"${v.str}" não é inteiro na coluna de faltas do ${melhor.bim}º bim`);
            continue;
          }
          const cel = linha.bim[melhor.bim];
          if (cel.faltas !== null) {
            linha.anomalias.push(`duas faltas na mesma célula do ${melhor.bim}º bim`);
            continue;
          }
          cel.faltas = val.num;
        } else if (melhor.tipo === "porCC") {
          linha.porCC = val.num;
        } else if (melhor.tipo === "recuperacao") {
          linha.recuperacao = val.num;
        } else if (melhor.tipo === "totalFaltas") {
          if (val.tipo !== "inteiro") {
            linha.anomalias.push(`total de faltas "${v.str}" não é inteiro`);
            continue;
          }
          linha.totalFaltas = val.num;
        }
      }

      if (linha.totalFaltas !== null) {
        const soma = [1, 2, 3, 4].reduce((acc, idxBim) => acc + (linha.bim[idxBim].faltas ?? 0), 0);
        if (soma !== linha.totalFaltas) {
          linha.avisos.push(
            `soma das faltas dos bimestres (${soma}) difere do total do PDF (${linha.totalFaltas})`
          );
        }
      }

      const temDados = ln.valores.length > 0;
      if (!nomeRaw && temDados) linha.anomalias.push("linha com valores sem nome de disciplina");
      if (!nomeRaw && !temDados && ln.status) linha.anomalias.push("situação sem nome de disciplina");
      if (!nomeRaw && !temDados && !ln.status) continue;
      if (nomeRaw && !temDados && !ln.status) {
        linha.anomalias.push("disciplina sem valores e sem situação no PDF (estrutura ambígua)");
      }

      linha.invalida = linha.anomalias.length > 0;
      resultado.linhas.push(linha);
    }
  }

  return resultado;
}
