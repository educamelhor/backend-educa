// modules/agente/educadf/educadf.pap.js
// ============================================================================
// AGENTE EDUCADF — EXPORTAR PLANO DE AVALIAÇÃO PEDAGÓGICA (PAP)
// ============================================================================
// Fluxo automatizado via Playwright:
//  1. Login (via educadf.login.js) — mesmo fluxo do agente de scraping Python
//  2. Menu lateral: span:"Diário de Classe" → a:"Registro das Informações"
//  3. Filtros: ng-select "Turma/Agrupamento" + ng-select "Professor"
//     (Ano e Regional já vêm pré-selecionados)
//  4. Clicar "Filtrar"
//  5. Tab superior: a:"Registro de Procedimento Avaliativo"
//  6. Botão azul: "Criar procedimento avaliativo"
//  7. Preencher modal "Criar Instrumento/Procedimento Avaliativo":
//       - Nome        → input de texto (required)
//       - Tipo        → ng-select (dropdown Angular)
//       - Data        → date picker customizado (DD Mmm, YYYY)
//       - Observações → textarea
//       - "Atribuir nota" → JÁ VEM MARCADO por padrão, NÃO TOCAR
//  8. Clicar "Salvar"
// ============================================================================
// SELETORES BASEADOS NO CÓDIGO PYTHON QUE JÁ FUNCIONA (educadf.py):
//   - ng-select usa placeholder= como identificador
//   - Dropdowns: .ng-dropdown-panel .ng-option
//   - Botões: button:has-text('texto')
//   - Backdrops: ngb-offcanvas-backdrop / .modal-backdrop
//
// OBSERVAÇÃO MODAL (da screenshot fornecida pelo usuário):
//   Título: "Criar Instrumento/Procedimento Avaliativo"
//   Toggles: Atribuir nota (ON default), Recuperação Contínua, Recuperação Compensatória
//   Sal btn: button.btn-success com texto "Salvar" e ícone de disquete
// ============================================================================

import fs from 'fs';
import path from 'path';
import os from 'os';
import { loginEducaDF } from './educadf.login.js';
import { TIMING } from './educadf.selectors.js';

// ============================================================================
// MAPEAMENTO DE DISCIPLINAS: EDUCA.MELHOR → EDUCADF (Componente)
// Mapeamento canônico universal para escolas públicas da SEEDF.
// Disciplinas específicas de cada escola (ex: Geometria, Prática Estudantil, Robótica)
// são configuradas via modal "Mapeamento Global de Disciplinas" (nome_oficial).
// ============================================================================
const DISCIPLINA_EDUCADF_MAP = {
  // EDUCA.MELHOR nome (uppercase) → EDUCADF Componente (como aparece no dropdown)
  'PORTUGUES':                 'LÍNGUA PORTUGUESA',
  'PORTUGUÊS':                 'LÍNGUA PORTUGUESA',
  'LINGUA PORTUGUESA':         'LÍNGUA PORTUGUESA',
  'LÍNGUA PORTUGUESA':         'LÍNGUA PORTUGUESA',
  'INGLES':                    'LEM/INGLÊS',
  'INGLÊS':                    'LEM/INGLÊS',
  'LEM INGLES':                'LEM/INGLÊS',
  'LEM/INGLES':                'LEM/INGLÊS',
  'LEM/INGLÊS':                'LEM/INGLÊS',
  'ESPANHOL':                  'LEM/ESPANHOL',
  'LEM ESPANHOL':              'LEM/ESPANHOL',
  'LEM/ESPANHOL':              'LEM/ESPANHOL',
  'CIENCIAS':                  'CIÊNCIAS NATURAIS',
  'CIÊNCIAS':                  'CIÊNCIAS NATURAIS',
  'CIENCIAS NATURAIS':         'CIÊNCIAS NATURAIS',
  'CIÊNCIAS NATURAIS':         'CIÊNCIAS NATURAIS',
  'ED FISICA':                 'EDUCAÇÃO FÍSICA',
  'ED. FISICA':                'EDUCAÇÃO FÍSICA',
  'EDUCACAO FISICA':           'EDUCAÇÃO FÍSICA',
  'EDUCAÇÃO FÍSICA':           'EDUCAÇÃO FÍSICA',
  // Parte Diversificada / Práticas Diversificadas (padrão universal SEEDF)
  'PARTE DIVERSIFICADA I':      'PARTE DIVERSIFICADA I',
  'PRATICA DIVERSIFICADA I':    'PARTE DIVERSIFICADA I',
  'PRÁTICA DIVERSIFICADA I':    'PARTE DIVERSIFICADA I',
  'PRATICAS DIVERSIFICADAS I':  'PARTE DIVERSIFICADA I',
  'PRÁTICAS DIVERSIFICADAS I':  'PARTE DIVERSIFICADA I',
  'PARTE DIVERSIFICADA 1':      'PARTE DIVERSIFICADA I',
  'PD1':                        'PARTE DIVERSIFICADA I',
  'PD 1':                       'PARTE DIVERSIFICADA I',
  'PD I':                       'PARTE DIVERSIFICADA I',
  'PARTE DIVERSIFICADA II':     'PARTE DIVERSIFICADA II',
  'PRATICA DIVERSIFICADA II':   'PARTE DIVERSIFICADA II',
  'PRÁTICA DIVERSIFICADA II':   'PARTE DIVERSIFICADA II',
  'PRATICAS DIVERSIFICADAS II': 'PARTE DIVERSIFICADA II',
  'PRÁTICAS DIVERSIFICADAS II': 'PARTE DIVERSIFICADA II',
  'PARTE DIVERSIFICADA 2':      'PARTE DIVERSIFICADA II',
  'PD2':                        'PARTE DIVERSIFICADA II',
  'PD 2':                       'PARTE DIVERSIFICADA II',
  'PD II':                      'PARTE DIVERSIFICADA II',
  'PARTE DIVERSIFICADA III':    'PARTE DIVERSIFICADA III',
  'PRATICA DIVERSIFICADA III':  'PARTE DIVERSIFICADA III',
  'PRÁTICA DIVERSIFICADA III':  'PARTE DIVERSIFICADA III',
  'PRATICAS DIVERSIFICADAS III':'PARTE DIVERSIFICADA III',
  'PRÁTICAS DIVERSIFICADAS III':'PARTE DIVERSIFICADA III',
  'PARTE DIVERSIFICADA 3':      'PARTE DIVERSIFICADA III',
  'PD3':                        'PARTE DIVERSIFICADA III',
  'PD 3':                       'PARTE DIVERSIFICADA III',
  'PD III':                     'PARTE DIVERSIFICADA III',
  // Parte Diversificada 2027 SEEDF (Projetos Interdisciplinares — Anos Finais):
  'PRATICAS DE LEITURA E ESCRITA':                'PRÁTICAS DE LEITURA E ESCRITA',
  'PRÁTICAS DE LEITURA E ESCRITA':                'PRÁTICAS DE LEITURA E ESCRITA',
  'PRATICA DE LEITURA E ESCRITA':                 'PRÁTICAS DE LEITURA E ESCRITA',
  'PRÁTICA DE LEITURA E ESCRITA':                 'PRÁTICAS DE LEITURA E ESCRITA',
  'PRATICAS DE LEITURA ESCRITA E INTERPRETACAO':  'PRÁTICAS DE LEITURA E ESCRITA',
  'PRÁTICAS DE LEITURA, ESCRITA E INTERPRETAÇÃO': 'PRÁTICAS DE LEITURA E ESCRITA',
  'PRATICAS DE MATEMATICA':                       'PRÁTICAS DE MATEMÁTICA',
  'PRÁTICAS DE MATEMÁTICA':                       'PRÁTICAS DE MATEMÁTICA',
  'PRATICA DE MATEMATICA':                        'PRÁTICAS DE MATEMÁTICA',
  'PRÁTICA DE MATEMÁTICA':                        'PRÁTICAS DE MATEMÁTICA',
  'PROJETO INTEGRADOR':                           'PROJETO INTEGRADOR',
  'PROJETOS INTEGRADORES':                        'PROJETO INTEGRADOR',
  // Demais componentes oficiais SEEDF (com e sem acento):
  'MATEMATICA':                 'MATEMÁTICA',
  'MATEMÁTICA':                 'MATEMÁTICA',
  'HISTORIA':                   'HISTÓRIA',
  'HISTÓRIA':                   'HISTÓRIA',
  'GEOGRAFIA':                  'GEOGRAFIA',
  'ARTES':                      'ARTES',
  'ARTE':                       'ARTES',
  'ENSINO RELIGIOSO':           'ENSINO RELIGIOSO',
  'BIOLOGIA':                   'BIOLOGIA',
  'FISICA':                     'FÍSICA',
  'FÍSICA':                     'FÍSICA',
  'QUIMICA':                    'QUÍMICA',
  'QUÍMICA':                    'QUÍMICA',
  'FILOSOFIA':                  'FILOSOFIA',
  'SOCIOLOGIA':                 'SOCIOLOGIA',
};

/**
 * Normaliza o nome de um componente curricular para comparação canônica determinística:
 * - Remove acentos, ordinais soltos, prefixos numéricos ("105 - FÍSICA") e sufixos de carga ("(2H)")
 * - Converte pontuação em espaços simples e colapsa múltiplos espaços
 */
export function normalizarComponenteCanonica(texto) {
  return String(texto || '')
    .replace(/[°ºª]/g, ' ')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/^\s*\d{2,}\s*[-–:/]\s*/, '')
    .replace(/\s*\(\s*\d+\s*H(?:ORAS?|\/A|A)?\s*\)\s*$/i, '')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GRUPOS_COMPONENTES_EDUCADF = [
  {
    chave: 'PD3',
    canon: 'PARTE DIVERSIFICADA III',
    frases: [
      'PARTE DIVERSIFICADA III', 'PARTE DIVERSIFICADA 3',
      'PRATICA DIVERSIFICADA III', 'PRATICAS DIVERSIFICADAS III',
      'PRATICA DIVERSIFICADA 3', 'PRATICAS DIVERSIFICADAS 3',
      'PARTE DIV III', 'PARTE DIV 3', 'PD III', 'PD 3', 'PD3',
    ],
  },
  {
    chave: 'PD2',
    canon: 'PARTE DIVERSIFICADA II',
    frases: [
      'PARTE DIVERSIFICADA II', 'PARTE DIVERSIFICADA 2',
      'PRATICA DIVERSIFICADA II', 'PRATICAS DIVERSIFICADAS II',
      'PRATICA DIVERSIFICADA 2', 'PRATICAS DIVERSIFICADAS 2',
      'PARTE DIV II', 'PARTE DIV 2', 'PD II', 'PD 2', 'PD2',
    ],
  },
  {
    chave: 'PD1',
    canon: 'PARTE DIVERSIFICADA I',
    frases: [
      'PARTE DIVERSIFICADA I', 'PARTE DIVERSIFICADA 1',
      'PRATICA DIVERSIFICADA I', 'PRATICAS DIVERSIFICADAS I',
      'PRATICA DIVERSIFICADA 1', 'PRATICAS DIVERSIFICADAS 1',
      'PARTE DIV I', 'PARTE DIV 1', 'PD I', 'PD 1', 'PD1',
    ],
  },
  {
    chave: 'EDF',
    canon: 'EDUCAÇÃO FÍSICA',
    frases: ['EDUCACAO FISICA', 'ED FISICA'],
  },
  {
    chave: 'FIS',
    canon: 'FÍSICA',
    frases: ['FISICA'],
  },
  {
    chave: 'QUI',
    canon: 'QUÍMICA',
    frases: ['QUIMICA'],
  },
  {
    chave: 'BIO',
    canon: 'BIOLOGIA',
    frases: ['BIOLOGIA'],
  },
  {
    chave: 'LP',
    canon: 'LÍNGUA PORTUGUESA',
    frases: ['LINGUA PORTUGUESA', 'PORTUGUES', 'L PORTUGUESA'],
  },
  {
    chave: 'ING',
    canon: 'LEM/INGLÊS',
    frases: ['LEM INGLES', 'LINGUA INGLESA', 'LEM LINGUA INGLESA', 'LINGUA ESTRANGEIRA INGLES', 'INGLES'],
  },
  {
    chave: 'ESP',
    canon: 'LEM/ESPANHOL',
    frases: ['LEM ESPANHOL', 'LINGUA ESPANHOLA', 'LEM LINGUA ESPANHOLA', 'LINGUA ESTRANGEIRA ESPANHOL', 'ESPANHOL'],
  },
  {
    chave: 'MAT',
    canon: 'MATEMÁTICA',
    frases: ['MATEMATICA'],
  },
  {
    chave: 'CIE',
    canon: 'CIÊNCIAS NATURAIS',
    frases: ['CIENCIAS NATURAIS', 'CIENCIAS DA NATUREZA', 'CIENCIAS'],
  },
  {
    chave: 'HIS',
    canon: 'HISTÓRIA',
    frases: ['HISTORIA'],
  },
  {
    chave: 'GEO',
    canon: 'GEOGRAFIA',
    frases: ['GEOGRAFIA'],
  },
  {
    chave: 'ART',
    canon: 'ARTES',
    frases: ['ARTES', 'ARTE'],
  },
  {
    chave: 'ER',
    canon: 'ENSINO RELIGIOSO',
    frases: ['ENSINO RELIGIOSO', 'ENS RELIGIOSO'],
  },
  {
    chave: 'FIL',
    canon: 'FILOSOFIA',
    frases: ['FILOSOFIA'],
  },
  {
    chave: 'SOC',
    canon: 'SOCIOLOGIA',
    frases: ['SOCIOLOGIA'],
  },
  {
    chave: 'PV',
    canon: 'PROJETO DE VIDA',
    frases: ['PROJETO DE VIDA'],
  },
];

const COMPOSTOS_DISTINTOS_EDUCADF = [
  { chave: 'COMP_FISICO_QUIMICA',        canon: 'FÍSICO-QUÍMICA',               frases: ['FISICO QUIMICA'] },
  { chave: 'COMP_BIOQUIMICA',            canon: 'BIOQUÍMICA',                   frases: ['BIOQUIMICA'] },
  { chave: 'COMP_FISICA_EXPERIMENTAL',   canon: 'FÍSICA EXPERIMENTAL',          frases: ['FISICA EXPERIMENTAL', 'LABORATORIO DE FISICA', 'PRATICA DE FISICA'] },
  { chave: 'COMP_QUIMICA_EXPERIMENTAL',  canon: 'QUÍMICA EXPERIMENTAL',         frases: ['QUIMICA EXPERIMENTAL', 'LABORATORIO DE QUIMICA'] },
  { chave: 'COMP_HISTORIA_DA_ARTE',      canon: 'HISTÓRIA DA ARTE',             frases: ['HISTORIA DA ARTE'] },
  { chave: 'COMP_ARTES_VISUAIS',         canon: 'ARTES VISUAIS',                frases: ['ARTES VISUAIS'] },
  { chave: 'COMP_ARTES_CENICAS',         canon: 'ARTES CÊNICAS',                frases: ['ARTES CENICAS'] },
  { chave: 'COMP_ARTE_EDUCACAO',         canon: 'ARTE EDUCAÇÃO',                frases: ['ARTE EDUCACAO'] },
  { chave: 'COMP_GEOGRAFIA_DF',          canon: 'GEOGRAFIA DO DF',              frases: ['GEOGRAFIA DO DF', 'GEOGRAFIA DO DISTRITO FEDERAL'] },
  { chave: 'COMP_HISTORIA_DF',           canon: 'HISTÓRIA DO DF',               frases: ['HISTORIA DO DF', 'HISTORIA DO DISTRITO FEDERAL'] },
  { chave: 'COMP_CIENCIAS_SOCIAIS',      canon: 'CIÊNCIAS SOCIAIS',             frases: ['CIENCIAS SOCIAIS'] },
  { chave: 'COMP_CIENCIA_COMPUTACAO',    canon: 'CIÊNCIA DA COMPUTAÇÃO',        frases: ['CIENCIA DA COMPUTACAO', 'CIENCIAS DA COMPUTACAO'] },
  { chave: 'COMP_OFICINA_PORTUGUES',     canon: 'OFICINA DE LÍNGUA PORTUGUESA', frases: ['OFICINA DE LINGUA PORTUGUESA', 'OFICINA DE PORTUGUES'] },
  { chave: 'COMP_OFICINA_MATEMATICA',    canon: 'OFICINA DE MATEMÁTICA',        frases: ['OFICINA DE MATEMATICA'] },
  { chave: 'COMP_OFICINA_INGLES',        canon: 'OFICINA DE INGLÊS',            frases: ['OFICINA DE INGLES', 'OFICINA DE LINGUA INGLESA'] },
  { chave: 'COMP_MATEMATICA_FINANCEIRA', canon: 'MATEMÁTICA FINANCEIRA',        frases: ['MATEMATICA FINANCEIRA', 'MATEMATICA APLICADA'] },
  {
    chave: 'PD_PRATICAS_LEITURA',
    canon: 'PRÁTICAS DE LEITURA E ESCRITA',
    frases: [
      'PRATICAS DE LEITURA ESCRITA E INTERPRETACAO',
      'PRATICA DE LEITURA ESCRITA E INTERPRETACAO',
      'PRATICAS DE LEITURA E ESCRITA',
      'PRATICA DE LEITURA E ESCRITA',
      'PRATICAS DE LINGUA PORTUGUESA',
      'PRATICA DE LINGUA PORTUGUESA',
      'PRATICAS DE PORTUGUES',
      'PRATICA DE PORTUGUES',
    ],
  },
  {
    chave: 'PD_PRATICAS_MATEMATICA',
    canon: 'PRÁTICAS DE MATEMÁTICA',
    frases: [
      'PRATICAS DE MATEMATICA',
      'PRATICA DE MATEMATICA',
    ],
  },
  {
    chave: 'PD_PROJETO_INTEGRADOR',
    canon: 'PROJETO INTEGRADOR',
    frases: [
      'PROJETOS INTEGRADORES',
      'PROJETO INTEGRADOR',
    ],
  },
];

const TODOS_CATALOGOS_COMPONENTES = [
  ...GRUPOS_COMPONENTES_EDUCADF,
  ...COMPOSTOS_DISTINTOS_EDUCADF,
];

function obterGrupoComponenteEducaDF(normTexto) {
  if (!normTexto) return null;
  for (const g of TODOS_CATALOGOS_COMPONENTES) {
    if (g.frases.includes(normTexto)) return g;
  }
  return null;
}

/**
 * Compara determinísticamente um componente-alvo com o texto de uma opção de dropdown no EDUCADF.
 * PROIBIDO usar .includes() aberto: "FÍSICA" jamais pode casar com "EDUCAÇÃO FÍSICA" ou "FÍSICO-QUÍMICA".
 */
export function componentesCorrespondemEducaDF(alvoComponente, opcaoTexto) {
  const alvoNorm = normalizarComponenteCanonica(alvoComponente);
  const opNorm   = normalizarComponenteCanonica(opcaoTexto);
  if (!alvoNorm || !opNorm) return false;
  if (opNorm === 'ESCOLHER' || opNorm.includes('NO ITEMS') || opNorm.includes('NENHUM ITEM')) return false;
  if (alvoNorm === opNorm) return true;

  const gAlvo = obterGrupoComponenteEducaDF(alvoNorm);
  const gOp   = obterGrupoComponenteEducaDF(opNorm);
  if (gAlvo || gOp) {
    return Boolean(gAlvo && gOp && gAlvo.chave === gOp.chave);
  }

  // Para componentes customizados (Eletivas / IFA) fora do catálogo base:
  // aceita apenas se um segmento estrutural completo (separado por " - " / ": " / " | ") for idêntico ao alvo.
  const segmentos = String(opcaoTexto || '')
    .split(/\s+[-–:|]\s+/)
    .map(normalizarComponenteCanonica)
    .filter(Boolean);
  return segmentos.length > 1 && segmentos.some(seg => seg === alvoNorm);
}

/**
 * Escaneia um texto composto (evento do FullCalendar ou cabeçalho .dc-diario-titulo)
 * consumindo primeiro as expressões mais longas ("EDUCAÇÃO FÍSICA" antes de "FÍSICA",
 * "HISTÓRIA DA ARTE" antes de "HISTÓRIA"/"ARTE", "PARTE DIVERSIFICADA II" antes de "I").
 */
export function escanearComponentesEmTextoComposto(textoBruto, componenteAlvo = '') {
  const textoSeparado = String(textoBruto || '')
    .replace(/[°ºª]/g, ' ')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/(\d)([A-Z])/g, '$1 $2')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const alvoNorm = normalizarComponenteCanonica(componenteAlvo);
  const gAlvo = obterGrupoComponenteEducaDF(alvoNorm);
  const chaveAlvo = gAlvo ? gAlvo.chave : (alvoNorm ? 'CUSTOM_ALVO' : null);

  if (!textoSeparado) {
    return { chaveAlvo, encontrados: [] };
  }

  const entradas = [];
  for (const g of TODOS_CATALOGOS_COMPONENTES) {
    for (const f of g.frases) {
      entradas.push({ frase: f, chave: g.chave, canon: g.canon });
    }
  }
  if (alvoNorm) {
    if (gAlvo && !gAlvo.frases.includes(alvoNorm)) {
      entradas.push({ frase: alvoNorm, chave: gAlvo.chave, canon: gAlvo.canon });
    } else if (!gAlvo) {
      entradas.push({ frase: alvoNorm, chave: 'CUSTOM_ALVO', canon: String(componenteAlvo).trim() });
    }
  }

  // Ordena da frase mais longa para a mais curta para consumir compostos antes de radicais simples
  entradas.sort((a, b) => b.frase.length - a.frase.length);

  let work = ` ${textoSeparado} `;
  const encontradosMap = new Map();

  for (const ent of entradas) {
    const token = ` ${ent.frase} `;
    if (work.includes(token)) {
      if (!encontradosMap.has(ent.chave)) {
        encontradosMap.set(ent.chave, { chave: ent.chave, canon: ent.canon, frase: ent.frase });
      }
      work = work.split(token).join(' #COMP# ');
    }
  }

  return { chaveAlvo, encontrados: [...encontradosMap.values()] };
}

export function textoContemComponenteEducaDF(textoBruto, componenteAlvo) {
  const { chaveAlvo, encontrados } = escanearComponentesEmTextoComposto(textoBruto, componenteAlvo);
  if (!chaveAlvo) return false;
  return encontrados.some(e => e.chave === chaveAlvo);
}

export function identificarOutroComponenteNoTexto(textoBruto, componenteAlvo) {
  const { chaveAlvo, encontrados } = escanearComponentesEmTextoComposto(textoBruto, componenteAlvo);
  const outro = encontrados.find(e => e.chave !== chaveAlvo);
  return outro ? outro.canon : null;
}

/**
 * Compara dois textos normalizados (uso restrito a Unidade Escolar e agrupamentos sem catálogo próprio),
 * garantindo que algarismos romanos/ordinais não colidam por substring.
 */
function textosCorrespondemSeguros(aNorm, bNorm) {
  if (!aNorm || !bNorm) return false;
  if (aNorm.includes('NO ITEMS') || aNorm.includes('NENHUM ITEM')) return false;
  if (aNorm === bNorm) return true;
  const romanos = /\b(III|II|I|IV|V|1|2|3|4|5|6|7|8|9)\b/g;
  const romA = (aNorm.match(romanos) || []).join(',');
  const romB = (bNorm.match(romanos) || []).join(',');
  if (romA && romB && romA !== romB) return false;
  return aNorm.includes(bNorm) || bNorm.includes(aNorm);
}

/**
 * Converte o nome da disciplina do EDUCA.MELHOR → Componente EDUCADF.
 * Se houver disciplinaOficial configurada no banco (via modal Mapeamento Global),
 * ela é prioridade absoluta. Caso contrário, consulta o dicionário canônico da SEEDF.
 * @param {string} disciplina - Nome no EDUCA.MELHOR (ex: 'Português', 'Práticas Diversificadas I')
 * @param {string} [disciplinaOficial] - Nome oficial configurado no banco (ex: 'PARTE DIVERSIFICADA I')
 * @returns {string} - Nome no EDUCADF (ex: 'LÍNGUA PORTUGUESA')
 */
function mapearDisciplina(disciplina, disciplinaOficial) {
  if (disciplinaOficial && String(disciplinaOficial).trim() !== '') {
    return String(disciplinaOficial).trim();
  }
  if (!disciplina) return disciplina;
  const upper = String(disciplina).trim().toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // remove acentos para lookup
    .replace(/\.\s*/g, ' ').replace(/\s+/g, ' ').trim(); // 'ED. FÍSICA' → 'ED FISICA'
  // Tenta lookup sem acento, mas devolve o valor mapeado COM acento (como no EDUCADF)
  return DISCIPLINA_EDUCADF_MAP[upper] || DISCIPLINA_EDUCADF_MAP[disciplina.trim().toUpperCase()] || disciplina;
}

// ============================================================================
// MAPEAMENTO DE TURMAS: EDUCA.MELHOR → EDUCADF
// EDUCA.MELHOR: '8º ANO A'  →  EDUCADF: '8º Ano - A'
// ============================================================================

/**
 * Converte o nome da turma do EDUCA.MELHOR para o formato do EDUCADF.
 * Ex: '8º ANO A' → '8º Ano - A' | '6º ANO B' → '6º Ano - B'
 * @param {string} turma - Nome no EDUCA.MELHOR
 * @returns {string} - Nome no formato EDUCADF
 */
function mapearTurma(turma) {
  if (!turma) return turma;
  const matchAno = String(turma).trim().match(/^(\d+)[°ºª]?\s*ANO\s*[-–]?\s*([A-Z0-9]+)$/i);
  if (matchAno) {
    return `${matchAno[1]}º Ano - ${matchAno[2].toUpperCase()}`;
  }
  const matchSerie = String(turma).trim().match(/^(\d+)[°ºª]?\s*S[EÉ]RIE\s*[-–]?\s*([A-Z0-9]+)$/i);
  if (matchSerie) {
    return `${matchSerie[1]}ª Série - ${matchSerie[2].toUpperCase()}`;
  }
  return turma;
}

/**
 * Gera lista priorizada e sem duplicatas de candidatos de nomes de turma para buscar no EDUCADF.
 * Resolve casos onde:
 *  - A escola tem múltiplos turnos para o mesmo nome de turma (ex: Matutino EMI_2_I_1_B e Noturno EM_2_N_1_B)
 *  - O regime é semestral e o código no EDUCADF muda de _1_ (1º sem) para _2_ (2º sem, 3º/4º bimestres)
 *  - O Ensino Médio usa "2ª Série - B" no EDUCADF e "2º ANO B" no EDUCA.MELHOR
 */
function gerarCandidatosTurma(plano) {
  const candidatos = [];
  const add = (v) => {
    const s = String(v || '').trim();
    if (s && !candidatos.includes(s)) candidatos.push(s);
  };

  const bimNum = parseInt(String(plano?.bimestre || '').replace(/\D/g, ''), 10) || 0;
  const semGov = Number(plano?.governanca?.semestreNumero);
  const isSegundoSemestre = (semGov === 1 || semGov === 2) ? (semGov === 2) : (bimNum >= 3);

  const oficiais = [
    ...(Array.isArray(plano?.turmasOficiais) ? plano.turmasOficiais : []),
    plano?.turmaOficial,
  ].map(s => String(s || '').trim()).filter(Boolean);

  // 1. Para códigos semestrais SEEDF (ex: EMI_2_I_1_B, EM_2_N_1_B), inclui variante do semestre atual primeiro se for 2º semestre
  for (const ofi of oficiais) {
    const mSem = ofi.match(/^(EM[I]?_\d+_[A-Z]+_)([12])(_[A-Z0-9]+)$/i);
    if (mSem) {
      const semAlvo = isSegundoSemestre ? '2' : '1';
      const semOutro = isSegundoSemestre ? '1' : '2';
      add(`${mSem[1]}${semAlvo}${mSem[3]}`);
      add(`${mSem[1]}${semOutro}${mSem[3]}`);
    }
    add(ofi);
  }

  // 2. Formato padrão EDUCADF ("8º Ano - A" / "2º Ano - B") e nome original ("8º ANO A")
  if (plano?.turmas) {
    add(mapearTurma(plano.turmas));
    add(plano.turmas);

    // 3. Equivalentes de Ensino Médio (1º/2º/3º ANO <-> 1ª/2ª/3ª Série)
    const mEM = String(plano.turmas).trim().match(/^([123])[°ºª]?\s*(?:ANO|S[EÉ]RIE)\s*[-–]?\s*([A-Z0-9]+)$/i);
    if (mEM) {
      const num = mEM[1];
      const letra = mEM[2].toUpperCase();
      add(`${num}ª Série - ${letra}`);
      add(`${num}ª SÉRIE - ${letra}`);
      add(`${num}ª Série ${letra}`);
      add(`${num}º Ano - ${letra}`);
    }
  }

  return candidatos;
}

/**
 * Calcula a ordem ideal de meses (1..12) para navegar no FullCalendar do EDUCADF,
 * utilizando os períodos de início/fim do bimestre configurados pelo Diretor na Governança.
 * Prioriza meses centrais do bimestre (>= 10 dias dentro do bimestre) antes de meses de fronteira
 * compartilhados com outro bimestre (ex: 30/04 no 2º Bim, ou 01/10..05/10 no 3º Bim).
 */
function calcularMesesGovernancaParaCalendario(plano, mesAlvoFallback, candidatosFallback = []) {
  const mesesItens = [...new Set(
    (Array.isArray(plano?.itens) ? plano.itens : [])
      .map(it => {
        const raw = it?.data_inicio || it?.data_final || it?.data;
        if (!raw) return null;
        const dt = new Date(raw);
        if (isNaN(dt.getTime())) return null;
        const m = dt.getUTCMonth() + 1;
        return (m >= 1 && m <= 12) ? m : null;
      })
      .filter(Boolean)
  )];

  const periodoBim = plano?.governanca?.periodoBimestre;
  if (!periodoBim?.dataInicio || !periodoBim?.dataFim) {
    const lista = [...new Set([
      ...mesesItens,
      ...(mesAlvoFallback ? [mesAlvoFallback] : []),
      ...candidatosFallback,
    ])];
    return lista.length ? lista : [8];
  }

  // Conta quantos dias de cada mês caem dentro de [periodoBim.dataInicio, periodoBim.dataFim]
  const diasPorMes = new Map();
  const dtIni = new Date(`${periodoBim.dataInicio}T12:00:00Z`);
  const dtFim = new Date(`${periodoBim.dataFim}T12:00:00Z`);
  if (!isNaN(dtIni.getTime()) && !isNaN(dtFim.getTime()) && dtFim >= dtIni) {
    for (let t = dtIni.getTime(); t <= dtFim.getTime(); t += 86400000) {
      const m = new Date(t).getUTCMonth() + 1;
      diasPorMes.set(m, (diasPorMes.get(m) || 0) + 1);
    }
  }

  const mesesGovOrdenados = [...diasPorMes.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([m]) => m);

  // Meses centrais (>= 10 dias no bimestre) vs meses de fronteira curta (< 10 dias no bimestre)
  const mesesCentraisGov = mesesGovOrdenados.filter(m => (diasPorMes.get(m) || 0) >= 10);
  const mesesFronteiraGov = mesesGovOrdenados.filter(m => (diasPorMes.get(m) || 0) < 10);

  // Itens cujo mês é central no bimestre vêm primeiro; depois todos os meses centrais; depois fronteira; depois fallbacks
  const itensCentrais = mesesItens.filter(m => mesesCentraisGov.includes(m));
  const itensFronteira = mesesItens.filter(m => mesesFronteiraGov.includes(m));
  const itensFora = mesesItens.filter(m => !diasPorMes.has(m));

  const resultado = [...new Set([
    ...itensCentrais,
    ...mesesCentraisGov,
    ...itensFronteira,
    ...mesesFronteiraGov,
    ...itensFora,
    ...(mesAlvoFallback ? [mesAlvoFallback] : []),
    ...candidatosFallback,
  ])];

  return resultado.length ? resultado : [8];
}

/**
 * Verifica se a data de um evento do FullCalendar (data-date="YYYY-MM-DD") pertence
 * ao período do bimestre configurado na Governança quando estamos navegando em um mês
 * que faz parte do bimestre (evitando clicar em aula do 3º Bim em 02/10 ao exportar 4º Bim, etc.).
 */
function verificarDataEventoNoBimestre(evDateIso, plano, mesTentativa) {
  if (!evDateIso || !/^\d{4}-\d{2}-\d{2}$/.test(evDateIso)) return true;
  const periodoBim = plano?.governanca?.periodoBimestre;
  if (!periodoBim?.dataInicio || !periodoBim?.dataFim) return true;

  const mesIni = parseInt(periodoBim.dataInicio.slice(5, 7), 10);
  const mesFim = parseInt(periodoBim.dataFim.slice(5, 7), 10);

  // Se o mês atual do calendário faz parte do bimestre da Governança, exige que a data exata da aula
  // esteja dentro de [dataInicio, dataFim] para nunca abrir o bimestre vizinho em meses compartilhados
  if (mesTentativa >= mesIni && mesTentativa <= mesFim) {
    return evDateIso >= periodoBim.dataInicio && evDateIso <= periodoBim.dataFim;
  }

  return true;
}

/**
 * Garante que a data do item avaliativo respeite os limites [dataInicio, dataFim]
 * do bimestre definidos na Governança antes de preencher o datepicker do modal EDUCADF.
 */
function ajustarDataItemGovernanca(dataStr, plano) {
  if (!dataStr) return '';
  let iso = String(dataStr).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const dt = new Date(dataStr);
    if (!isNaN(dt.getTime())) iso = dt.toISOString().slice(0, 10);
    else return String(dataStr);
  }

  const periodoBim = plano?.governanca?.periodoBimestre;
  if (!periodoBim?.dataInicio || !periodoBim?.dataFim) return iso;

  if (iso >= periodoBim.dataInicio && iso <= periodoBim.dataFim) {
    return iso;
  }

  // Em turmas semestrais, se a data estiver em outro mês distante (ex: turma de 1º semestre exportando
  // com datas de junho/julho), preserva a data original e deixa o Flatpickr limitar por minDate/maxDate se necessário
  if (plano?.regimeTurma === 'semestral') {
    const mesIso = parseInt(iso.slice(5, 7), 10);
    const mesIni = parseInt(periodoBim.dataInicio.slice(5, 7), 10);
    const mesFim = parseInt(periodoBim.dataFim.slice(5, 7), 10);
    if (mesIso < mesIni || mesIso > mesFim) {
      return iso;
    }
  }

  const ajustada = iso < periodoBim.dataInicio ? periodoBim.dataInicio : periodoBim.dataFim;
  console.log(
    `[educadf.pap] 📅 Data do item ajustada pelos limites da Governança (${plano.bimestre}: ` +
    `${periodoBim.dataInicio} a ${periodoBim.dataFim}): "${iso}" -> "${ajustada}"`
  );
  return ajustada;
}

/**
 * Compara um valor candidato de turma com o texto de uma opção do EDUCADF de forma segura,
 * garantindo que número da série/ano e letra da turma coincidam exatamente.
 */
function turmasCorrespondemEducaDF(candidato, opcaoTexto) {
  const norm = (s) => String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[°ºª]/g, '')
    .replace(/\s*-\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .toUpperCase().trim();

  const cNorm = norm(candidato);
  const oNorm = norm(opcaoTexto);
  if (!cNorm || !oNorm) return false;
  if (oNorm.includes('NO ITEMS') || oNorm.includes('NENHUM ITEM')) return false;
  if (cNorm === oNorm) return true;

  // Extrai (numero, letra) de padrões como "2 ANO B", "2 SERIE B", "8 ANO A", ou códigos SEEDF "EMI_2_I_1_B" / "EM_3_N_2_A"
  const extrairNumLetra = (str) => {
    const mPadrao = str.match(/^(\d+)\s*(?:ANO|SERIE)\s+([A-Z0-9]+)$/);
    if (mPadrao) return { num: mPadrao[1], letra: mPadrao[2], tipo: 'padrao' };
    const mCodigo = str.match(/^EM[I]?_(\d+)_[A-Z]+_[12]_([A-Z0-9]+)$/);
    if (mCodigo) return { num: mCodigo[1], letra: mCodigo[2], tipo: 'codigo' };
    return null;
  };

  const infoC = extrairNumLetra(cNorm);
  const infoO = extrairNumLetra(oNorm);
  if (infoC && infoO) {
    // Se ambos forem códigos SEEDF (ex: EM_3_N_1_B vs EM_3_M_1_B ou EM_3_N_2_B), exige igualdade exata
    // para que gerarCandidatosTurma teste primeiro o turno e semestre exatos antes do fallback genérico!
    if (infoC.tipo === 'codigo' && infoO.tipo === 'codigo') {
      return cNorm === oNorm;
    }
    return infoC.num === infoO.num && infoC.letra === infoO.letra;
  }

  return textosCorrespondemSeguros(oNorm, cNorm);
}

/**
 * Comparação fuzzy de nomes de professores:
 * divide em tokens, e verifica se há sobreposição suficiente.
 * Useful para: 'MARIA MACIA REJAINE MATIAS DE ALMEIDA' vs 'MA MACIA REJAINE M DE ALMEIDA'
 */
function nomesCorrespondem(nomeA, nomeB) {
  if (!nomeA || !nomeB) return false;
  const norm = (s) => String(s)
    .toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // remove acentos
    .replace(/[^A-Z0-9 ]/g, '')
    .split(/\s+/)
    .filter(t => t.length > 2); // ignora partículas como 'DE', 'DA'

  const tokensA = norm(nomeA);
  const tokensB = norm(nomeB);
  const matches = tokensA.filter(t => tokensB.some(tb => tb.startsWith(t) || t.startsWith(tb)));
  // Considera correspondência se pelo menos 60% dos tokens do nome menor coincidem
  const menor = Math.min(tokensA.length, tokensB.length);
  return menor > 0 && matches.length >= Math.ceil(menor * 0.6);
}

// ============================================================================
// HELPER: Remove backdrops e fecha modais SweetAlert2 do EDUCADF que bloqueiam cliques
// ============================================================================
async function removerBackdrops(page) {
  await page.evaluate(() => {
    // Backdrops Angular
    document.querySelectorAll('ngb-offcanvas-backdrop, .offcanvas-backdrop, .modal-backdrop')
      .forEach(el => el.remove());
    document.body.classList.remove('modal-open', 'offcanvas-open');
    document.body.style.overflow = 'auto';

    // SweetAlert2 — fecha qualquer popup do EDUCADF clicando no botão de confirmação
    const swalConfirm = document.querySelector(
      '.swal2-container button.swal2-confirm, .swal2-container .swal2-actions button:first-child'
    );
    if (swalConfirm) {
      console.log('[educadf.pap] removerBackdrops: fechando swal2 via confirm button');
      swalConfirm.click();
    } else {
      // Se não tem botão confirm, tenta fechar pelo overlay ou qualquer botão
      const swalAny = document.querySelector('.swal2-container .swal2-close, .swal2-container button');
      if (swalAny) swalAny.click();
    }
  }).catch(() => {});
  // Aguarda swal2 sumir do DOM
  await page.waitForSelector('.swal2-container', { state: 'hidden', timeout: 5000 }).catch(() => {});
}

// ============================================================================
// HELPER: Verifica se o bimestre correto está ATIVO no DOM após clicar na aba.
// Estratégia focada: filtra APENAS elementos cujo texto contém "BIMESTRE",
// ignorando qualquer outro elemento .nav-link.active (ex: badge de notificações).
// ============================================================================
async function verificarBimestreAtivo(page, bimNumStr) {
  return await page.evaluate((num) => {
    const norm = (s) => String(s)
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/\u00ba/g, 'o').replace(/\u00b0/g, 'o')
      .toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const alvo = `${num}O BIMESTRE`;

    // Busca APENAS os tabs de bimestre na navegação (nav-link, nav-item)
    // Exclui eventos do calendário que também contêm "BIMESTRE" no texto
    const navTabs = [...document.querySelectorAll('.nav-link, .nav-item a, .nav-item button, [role="tab"]')]
      .filter(el => norm(el.textContent || '').includes('BIMESTRE'));

    if (navTabs.length === 0) {
      return { bimestreCorretoAtivo: false, outrosBimestres: false, semTabs: true, ativos: [] };
    }

    // Determina qual tab está ativo usando computed background-color
    // O tab ativo no EDUCADF tem background-color diferente (verde/azul)
    const getTabState = (el) => {
      const bg = window.getComputedStyle(el).backgroundColor;
      const hasActiveClass = el.classList.contains('active');
      const ariaSelected = el.getAttribute('aria-selected') === 'true';
      // Verifica se a LI pai tem .active (Bootstrap 4 pattern)
      const liPai = el.closest('li');
      const liAtiva = liPai ? liPai.classList.contains('active') : false;
      return { bg, hasActiveClass, ariaSelected, liAtiva,
               isActive: hasActiveClass || ariaSelected || liAtiva };
    };

    const tabStates = navTabs.map(el => ({
      txt: (el.textContent || '').trim().substring(0, 20),
      isAlvo: norm(el.textContent || '').includes(alvo),
      state: getTabState(el),
    }));

    const alvoAtivo = tabStates.some(t => t.isAlvo && t.state.isActive);
    const outrosAtivos = tabStates.some(t => !t.isAlvo && t.state.isActive
      && norm(t.txt).includes('BIMESTRE'));

    return {
      bimestreCorretoAtivo: alvoAtivo && !outrosAtivos,
      outrosBimestres: outrosAtivos,
      semTabs: false,
      ativos: tabStates.map(t => ({
        txt: t.txt,
        isAlvo: t.isAlvo,
        ativo: t.state.isActive,
        bg: t.state.bg,
      })),
    };
  }, bimNumStr).catch(() => ({ bimestreCorretoAtivo: false, outrosBimestres: false, semTabs: false, ativos: [] }));
}

// ============================================================================
// HELPER: Aguarda a barra de filtros do calendário (lombada 2026) com tolerância
// a portal lento. Antes: 12s e, se falhasse, caía no fluxo LEGADO (ng-select) que
// não existe mais → "Filtro Turma não encontrado ou não selecionado".
// Agora: 25s → recarrega a página → +25s. Se nada aparecer, lança PORTAL_TIMEOUT
// (elegível a retry automático) em vez de um falso "turma não encontrada".
// ============================================================================
// ============================================================================
// HELPER: Diagnóstico do diário aberto quando as abas "Xº Bimestre" não aparecem.
// Diferencia "portal lento" (nada carregou) de "estrutura diferente" (diário aberto,
// mas com abas de Semestre/Etapa ou sem abas de período).
// ============================================================================
async function diagnosticarAbasDiario(page) {
  return await page.evaluate(() => {
    const root = document.querySelector('ngb-offcanvas-panel, .offcanvas.show') || document.body;
    const abasTodas = [...root.querySelectorAll('.nav-link, [role="tab"]')]
      .map(el => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(t => t && t.length < 40);
    const abasPeriodo = abasTodas.filter(t => /bimestre|semestre|etapa|trimestre|unidade|per[ií]odo/i.test(t));
    const titulo = (root.querySelector('.dc-diario-titulo, h5')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const diarioAberto = !!document.querySelector('ngb-offcanvas-panel') &&
      abasTodas.some(t => /procedimentos avaliativos/i.test(t));
    return { titulo, diarioAberto, abasPeriodo, abasTodas: [...new Set(abasTodas)] };
  }).catch(() => ({ titulo: '', diarioAberto: false, abasPeriodo: [], abasTodas: [] }));
}

// ============================================================================
// HELPER: Se a lista de professores da turma no EDUCADF foi lida e o professor
// do plano NÃO está nela, a turma selecionada não é a dele (ex.: homônima de outro
// turno). Prosseguir abriria o diário de outro docente → aborta com mensagem clara.
// ============================================================================
async function validarProfessorNaTurma(page, plano, tag, candidatosTurma = []) {
  const opcoes = await page.evaluate(() => window.__ultimasOpcoesLombada?.['Professor'] || []).catch(() => []);
  const validas = opcoes.filter(o => o && !/no items|nenhum/i.test(o));
  if (validas.length === 0) return false; // lombada inexistente/sem leitura → mantém comportamento antigo

  // ── Turmas HOMÔNIMAS: o EDUCADF pode listar duas "7º Ano - A" (ex.: POMPS diurno + noturno).
  //    Testa cada ocorrência e fica com a que tem o professor do plano.
  if (candidatosTurma.length) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(400);
    for (let idx = 0; idx < 4; idx++) {
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('button.dc-lombada-botao')]
          .find(x => ((x.getAttribute('aria-label') || '') + ' ' + (x.textContent || '')).toLowerCase().includes('turma'));
        if (b) b.click();
      }).catch(() => {});
      await page.waitForSelector('.ng-option:not(.ng-option-disabled)', { timeout: 10000 }).catch(() => null);
      await page.waitForTimeout(500);
      const handles = await page.$$('.ng-option:not(.ng-option-disabled)');
      const iguais = [];
      for (const h of handles) {
        const t = ((await h.textContent().catch(() => '')) || '').trim();
        if (candidatosTurma.some(c => turmasCorrespondemEducaDF(c, t))) iguais.push(h);
      }
      if (iguais.length <= 1 || idx >= iguais.length) {
        await page.keyboard.press('Escape').catch(() => {});
        break;
      }
      console.log(`[${tag}] 🔁 Turma homônima: testando ocorrência ${idx + 1}/${iguais.length}...`);
      await iguais[idx].click();
      await page.waitForTimeout(1500);
      const ok = await selecionarLombada(page, 'Professor', plano.professorNome, 8000, nomesCorrespondem);
      if (ok) {
        console.log(`[${tag}] ✅ Professor encontrado na ocorrência ${idx + 1} da turma homônima.`);
        return true;
      }
    }
  }
  console.warn(`[${tag}] Professor "${plano.professorNome}" não listado na turma. Professores no EDUCADF: ${validas.join(' | ')}`);
  throw Object.assign(
    new Error(
      `PROFESSOR_NAO_VINCULADO: "${plano.professorNome}" não aparece como professor da turma "${plano.turmas}" no EDUCADF ` +
      `(professores listados: ${validas.slice(0, 15).join(', ')}). Verifique o turno/turma no EDUCADF ou o Mapeamento de Turmas.`
    ),
    { errorCode: 'PROFESSOR_NAO_VINCULADO' }
  );
}

async function aguardarBarraFiltros(page, session, tag = 'educadf') {
  const SEL_LOMBADA = 'button.dc-lombada-botao';
  const SEL_LEGADO  = 'ng-select[placeholder="Turma/Agrupamento"], ng-select[placeholder="Turma"]';

  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    const achou = await Promise.race([
      page.waitForSelector(SEL_LOMBADA, { timeout: 25000 }).then(() => 'lombada'),
      page.waitForSelector(SEL_LEGADO,  { timeout: 25000 }).then(() => 'legado'),
    ]).catch(() => null);

    if (achou === 'lombada') return true;
    if (achou === 'legado') {
      console.warn(`[${tag}] Barra de filtros legada (ng-select) detectada.`);
      return false;
    }

    if (page.url().includes('/auth')) {
      throw Object.assign(new Error('Sessão do EDUCADF expirou (redirecionado para login).'), { errorCode: 'PORTAL_TIMEOUT' });
    }

    if (tentativa === 1) {
      console.warn(`[${tag}] ⏱️ Barra de filtros não carregou em 25s — recarregando o calendário...`);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await session.delay(3000);
      await removerBackdrops(page);
    }
  }

  throw Object.assign(
    new Error('O EDUCADF não carregou a barra de filtros do Diário de Classe (portal lento ou congestionado).'),
    { errorCode: 'PORTAL_TIMEOUT' }
  );
}

async function aguardarSemOverlay(page, descricao = '') {
  const label = descricao ? ` [${descricao}]` : '';

  // 1. Aguarda elmLoader (spinner de carregamento do EDUCADF) desaparecer
  await page.waitForSelector('#elmLoader, [id="elmLoader"]', { state: 'hidden', timeout: 20000 })
    .catch(() => console.warn(`[educadf.pap] aguardarSemOverlay${label}: elmLoader timeout (pode não existir)` ));

  // 2. Verifica e fecha swal2
  const swalPresente = await page.evaluate(() => {
    const container = document.querySelector('.swal2-container');
    if (!container) return false;
    const style = window.getComputedStyle(container);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }).catch(() => false);

  if (swalPresente) {
    console.log(`[educadf.pap] aguardarSemOverlay${label}: swal2 detectado — fechando...`);
    await removerBackdrops(page);
    await page.waitForTimeout(800);
  }

  await page.waitForTimeout(500);
}

// ============================================================================
// HELPER: Detecta erros do próprio portal EDUCADF (servidor fora do ar,
// erro interno, swal2 de falha, páginas de erro HTTP, etc)
// Retorna { erro: true, mensagem: string } ou { erro: false }
// ============================================================================
async function detectarErroPortalEducaDF(page) {
  // Padrões de mensagem de erro do EDUCADF (case-insensitive)
  const PADROES_ERRO_PORTAL = [
    'houve um erro interno',
    'erro interno ao acessar',
    'serviço indisponível',
    'servico indisponivel',
    'servidor indisponível',
    'falha ao carregar',
    'ocorreu um erro',
    'sistema indisponível',
    'não foi possível carregar',
    '500 internal server',
    '503 service',
    'gateway timeout',
    'bad gateway',
  ];

  try {
    const resultado = await page.evaluate((padroes) => {
      // 1. Verifica swal2 visível com mensagem de erro
      const swalContainer = document.querySelector('.swal2-container');
      if (swalContainer) {
        const style = window.getComputedStyle(swalContainer);
        const visivel = style.display !== 'none' && style.visibility !== 'hidden';
        if (visivel) {
          const swalText = (swalContainer.textContent || '').toLowerCase();
          const erroEncontrado = padroes.some(p => swalText.includes(p));
          if (erroEncontrado) {
            return {
              erro: true,
              fonte: 'swal2',
              mensagem: (swalContainer.querySelector('.swal2-content, .swal2-html-container, p')?.textContent || swalText).trim().substring(0, 200),
            };
          }
        }
      }

      // 2. Verifica body/page inteira por mensagens de erro (páginas de erro HTTP)
      const bodyText = (document.body?.textContent || '').toLowerCase();
      const erroNoBody = padroes.some(p => bodyText.includes(p));
      if (erroNoBody) {
        // Tenta extrair a mensagem mais relevante
        const h1 = document.querySelector('h1, h2')?.textContent?.trim() || '';
        const p  = document.querySelector('p')?.textContent?.trim() || '';
        return {
          erro: true,
          fonte: 'body',
          mensagem: (h1 || p || 'Erro detectado na página do EDUCADF').substring(0, 200),
        };
      }

      // 3. Verifica se a URL mudou para página de erro
      const url = window.location.href.toLowerCase();
      if (url.includes('/error') || url.includes('/500') || url.includes('/503') || url.includes('/manutencao')) {
        return { erro: true, fonte: 'url', mensagem: `Página de erro detectada: ${window.location.pathname}` };
      }

      return { erro: false };
    }, PADROES_ERRO_PORTAL);

    if (resultado.erro) {
      console.error(`[educadf.pap] 🛑 PORTAL EDUCADF COM ERRO (fonte: ${resultado.fonte}): "${resultado.mensagem}"`);
      // Tenta fechar o swal2 de erro antes de retornar
      await removerBackdrops(page);
    }
    return resultado;
  } catch (e) {
    console.warn('[educadf.pap] detectarErroPortalEducaDF falhou:', e.message);
    return { erro: false };
  }
}

// ============================================================================
// HELPER: Seleciona opção em ng-select do Angular pelo placeholder e valor
// Baseado DIRETAMENTE na função selecionar_ng_select() do educadf.py
// ============================================================================
async function selecionarNgSelect(page, placeholder, valor, timeout = 8000, fuzzyFn = null) {
  console.log(`[educadf.pap] ng-select[placeholder="${placeholder}"] = "${valor}"`);

  const ng = page.locator(`ng-select[placeholder="${placeholder}"]`);
  const found = await ng.count();
  if (!found) {
    console.warn(`[educadf.pap] ng-select[placeholder="${placeholder}"] não encontrado`);
    return false;
  }

  // Normalização para comparação robusta de turmas e outros valores
  // Converte: '9º Ano - A' / '9° Ano-A' / '9 Ano A' → '9 ANO A'
  const normalize = (s) => String(s).trim().toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')   // remove acentos
    .normalize('NFC')
    .replace(/[°º]/g, '')             // remove ordinal (º U+00BA e ° U+00B0)
    .replace(/\s*-\s*/g, ' ')         // remove hifens com ou sem espaço: ' - ' / '-'
    .replace(/\s+/g, ' ')
    .trim();

  const target = normalize(valor);

  // Predicado de match — quando fuzzyFn é fornecida (ex: Turma, Professor, Componente),
  // ela governa exclusivamente a comparação (impedindo substring aberta em disciplinas).
  const isMatch = (t) => {
    if (fuzzyFn) return Boolean(fuzzyFn(valor, t));
    const tn = normalize(t);
    return textosCorrespondemSeguros(tn, target);
  };

  // ── Estratégia 0: Já está selecionado? ────────────────────────────────────
  const alreadySelected = await ng.locator('.ng-value-label').textContent().catch(() => '');
  if (alreadySelected && isMatch(alreadySelected)) {
    console.log(`[educadf.pap] ⚡ ng-select "${placeholder}" já estava pré-selecionado: "${alreadySelected.trim()}"`);
    return true;
  }



  // ── Estratégia 1: Digita e filtra ─────────────────────────────────────────
  // Pré-requisito: remover qualquer overlay/backdrop Angular que possa estar
  // interceptando pointer events (ngb-offcanvas, modais, etc.)
  // Isso ocorre especialmente no portal do Ensino Médio do EDUCADF.
  await page.evaluate(() => {
    document.querySelectorAll('ngb-offcanvas-backdrop, .offcanvas-backdrop, .modal-backdrop').forEach(el => el.remove());
    document.body.classList.remove('modal-open');
  }).catch(() => {});

  // Tenta clicar normalmente (Playwright aguarda estabilidade)
  let clickedNg = false;
  try {
    await ng.click({ timeout: 5000 });
    clickedNg = true;
  } catch {
    // Fallback 1: force:true (bypassa verificação de visibilidade/estabilidade)
    try {
      await ng.click({ force: true, timeout: 5000 });
      clickedNg = true;
      console.warn(`[educadf.pap] ng-select "${placeholder}" clicado com force:true`);
    } catch {
      // Fallback 2: JS click direto (bypassa QUALQUER interceptação de pointer events)
      clickedNg = await page.evaluate((ph) => {
        const el = document.querySelector(`ng-select[placeholder="${ph}"]`);
        if (el) { el.click(); return true; }
        return false;
      }, placeholder).catch(() => false);
      if (clickedNg) console.warn(`[educadf.pap] ng-select "${placeholder}" clicado via JS (bypass total)`);
    }
  }
  await page.waitForTimeout(500);

  const inputField = ng.locator("input[type='text']").first();
  const hasSearch = (await inputField.count()) > 0;

  // Usa um termo de busca simplificado para evitar problemas com Unicode (º, °, etc.)
  // Para turmas: '9º Ano - A' → busca por 'ANO A' ou apenas o número+letra
  // Para outros valores: usa os primeiros 25 chars mas remove o símbolo ordinal
  let searchText = valor.substring(0, 25);
  // Remove ordinal º/° e simplifica para melhorar filtro no ng-select do EDUCADF
  const searchSimple = valor
    .replace(/[°º]/g, '')           // remove ordinal
    .replace(/\s+-\s+/g, ' ')       // '9 Ano - A' → '9 Ano A'
    .trim()
    .substring(0, 25);
  if (hasSearch) {
    // Tenta primeiro com o texto simplificado (sem º) — evita problemas de encoding no portal
    await inputField.fill(searchSimple);
  } else {
    await page.keyboard.type(searchSimple, { delay: 30 });
  }
  await page.waitForTimeout(1500);

  // Verifica opções visíveis
  const allOpts = page.locator('.ng-dropdown-panel .ng-option');
  const count = await allOpts.count();
  for (let i = 0; i < count; i++) {
    const t = (await allOpts.nth(i).textContent()) || '';
    if (isMatch(t)) {
      await allOpts.nth(i).click();
      await page.waitForTimeout(800);
      console.log(`[educadf.pap] ✅ ng-select "${placeholder}" → "${t.trim()}" (estratégia 1)`);
      return true;
    }
  }

  // Fecha e tenta estratégia 2: limpa e lista todas as opções
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  // Mesmo padrão robusto de clique da Estratégia 1
  try {
    await ng.click({ timeout: 5000 });
  } catch {
    try { await ng.click({ force: true, timeout: 3000 }); } catch {
      await page.evaluate((ph) => {
        const el = document.querySelector(`ng-select[placeholder="${ph}"]`);
        if (el) el.click();
      }, placeholder).catch(() => {});
    }
  }
  await page.waitForTimeout(500);

  if (hasSearch) {
    const inp2 = ng.locator("input[type='text']").first();
    if ((await inp2.count()) > 0) await inp2.fill('');
    await page.waitForTimeout(800);
  }

  const panel = page.locator('.ng-dropdown-panel-items');
  if ((await panel.count()) === 0) {
    await page.keyboard.press('Escape');
    return false;
  }

  // Scroll manual (virtual scrolling) — loga tudo para diagnóstico
  const seen = new Set();
  let staleCount = 0;

  for (let round = 0; round < 50; round++) {
    const opts = page.locator('.ng-dropdown-panel .ng-option');
    const n = await opts.count();
    for (let i = 0; i < n; i++) {
      const t = (await opts.nth(i).textContent()) || '';
      const tn = normalize(t);
      if (!seen.has(tn)) {
        seen.add(tn);
        console.log(`[educadf.pap]   opção disponível: "${t.trim()}"`);
      }
      if (isMatch(t)) {
        await opts.nth(i).click();
        await page.waitForTimeout(800);
        console.log(`[educadf.pap] ✅ ng-select "${placeholder}" → "${t.trim()}" (scroll round ${round})`);
        return true;
      }
    }
    const prevSize = seen.size;
    await panel.evaluate(el => el.scrollTop += 250);
    await page.waitForTimeout(300);
    if (seen.size === prevSize) {
      staleCount++;
      if (staleCount >= 4) break;
    } else {
      staleCount = 0;
    }
  }

  console.warn(`[educadf.pap] ❌ ng-select "${placeholder}" → "${valor}" não encontrado`);
  const vistoStr = [...seen].join(' | ') || '(sem opções)';
  console.warn(`[educadf.pap]   Opções vistas: ${vistoStr}`);

  // Se o dropdown só mostrou "No items found" = portal sem dados (instabilidade, não ausencia de turma)
  const semDados = [...seen].length === 0 || [...seen].every(
    s => s === '' || s.toLowerCase().includes('no items found') ||
         s.toLowerCase().includes('no items') || s.toLowerCase().includes('nenhum item')
  );
  if (semDados) {
    console.warn('[educadf.pap] 🛑 Dropdown retornou "NO ITEMS FOUND" — possível instabilidade do portal EDUCADF');
    await page.evaluate(() => { window.__educaDFSemDados = true; }).catch(() => {});
  }

  await page.keyboard.press('Escape');
  return false;
}

// ============================================================================
// HELPER: selecionarLombada — NOVO design de filtros EDUCADF (2026)
// ============================================================================
// O EDUCADF redesenhou a barra de filtros: em vez de ng-select laterais,
// agora usa button.dc-lombada-botao em barra horizontal.
// Ao clicar num botão, ele expande e um ng-select[placeholder="Escolha"] surge.
//
// Uso:
//   await selecionarLombada(page, 'Turma', '9º Ano - A')
//   await selecionarLombada(page, 'Componente', 'ARTES')
//   await selecionarLombada(page, 'Professor', 'Dandara Raiza', 8000, nomesCorrespondem)
//
// Retorna true se selecionou com sucesso, false caso contrário.
// ============================================================================
async function selecionarLombada(page, labelPart, valorOuCandidatos, timeout = 10000, fuzzyFn = null) {
  const norm = (s) => String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[°ºª]/g, '').replace(/\s*-\s*/g, ' ').replace(/\s+/g, ' ').toUpperCase().trim();

  const candidatos = [...new Set(
    (Array.isArray(valorOuCandidatos) ? valorOuCandidatos : [valorOuCandidatos])
      .map(v => String(v || '').trim())
      .filter(Boolean)
  )];
  if (candidatos.length === 0) return false;

  // ── 1. Verifica se o botão da lombada existe (ou se já virou ng-select) ──
  const btnInfo = await page.evaluate((lbl) => {
    const lblLow = lbl.toLowerCase();
    const btns = [...document.querySelectorAll('button.dc-lombada-botao')];
    const found = btns.find(b => {
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      const tit = (b.querySelector('.dc-lombada-titulo')?.textContent || '').toLowerCase();
      return aria.includes(lblLow) || tit.includes(lblLow);
    });
    if (!found) {
      const openNg = document.querySelector('app-lombada ng-select, .dc-lombada ng-select, ng-select');
      return { foundButton: false, hasOpenNgSelect: !!openNg };
    }
    const valorEl = found.querySelector('.dc-lombada-valor');
    return {
      foundButton: true,
      ariaLabel:   found.getAttribute('aria-label'),
      valorAtual:  valorEl?.textContent?.trim() || '',
    };
  }, labelPart);

  if (!btnInfo?.foundButton && !btnInfo?.hasOpenNgSelect) {
    console.warn(`[educadf.pap] Lombada "${labelPart}" não encontrada (novo design não ativo ou label diferente)`);
    return false;
  }

  // ── 2. Já está preenchido com algum dos candidatos? ────────────────────
  if (btnInfo.foundButton) {
    const { valorAtual } = btnInfo;
    if (valorAtual && valorAtual !== 'Escolher') {
      for (const cand of candidatos) {
        const jaOk = fuzzyFn
          ? fuzzyFn(cand, valorAtual)
          : textosCorrespondemSeguros(norm(valorAtual), norm(cand));
        if (jaOk) {
          console.log(`[educadf.pap] ⚡ Lombada "${labelPart}" já pré-selecionada: "${valorAtual}"`);
          return true;
        }
      }
    }

    // ── 3. Clica no botão para abrir o seletor (marcando o container ativo) ──
    await page.evaluate((lbl) => {
      document.querySelectorAll('[data-active-lombada]').forEach(el => el.removeAttribute('data-active-lombada'));
      const lblLow = lbl.toLowerCase();
      const btns = [...document.querySelectorAll('button.dc-lombada-botao')];
      const found = btns.find(b => {
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        const tit = (b.querySelector('.dc-lombada-titulo')?.textContent || '').toLowerCase();
        return aria.includes(lblLow) || tit.includes(lblLow);
      });
      if (found) {
        const container = found.closest('app-lombada, .dc-lombada') || found.parentElement;
        if (container) container.setAttribute('data-active-lombada', lblLow);
        found.scrollIntoViewIfNeeded?.();
        found.click();
      }
    }, labelPart);
  } else {
    // Se a lombada já estava em modo ng-select (ex: retry), garante que o dropdown esteja aberto
    await page.evaluate((lbl) => {
      const lblLow = lbl.toLowerCase();
      const scoped = document.querySelector(`[data-active-lombada="${lblLow}"] ng-select`);
      const ng = scoped || document.querySelector('app-lombada ng-select, .dc-lombada ng-select, ng-select');
      const container = ng?.querySelector('.ng-select-container');
      if (container && !document.querySelector('.ng-dropdown-panel')) {
        container.click();
      }
    }, labelPart).catch(() => {});
  }

  // ── 4. Aguarda ng-select e o carregamento das opções (.ng-option) ──────
  const lblLowSel = labelPart.toLowerCase();
  const ngSelect = await page.waitForSelector(
    `[data-active-lombada="${lblLowSel}"] ng-select, app-lombada ng-select, .dc-lombada ng-select, ng-select`,
    { timeout: 6000 }
  ).catch(() => null);
  await page.waitForSelector('.ng-option:not(.ng-option-disabled)', { timeout: Math.min(timeout, 8000) }).catch(() => null);
  await page.waitForTimeout(400);

  // ── 5. Função auxiliar: tenta clicar numa opção matching (com suporte a virtual scroll) ──
  const encontrarEClicar = async (tentarScroll = false) => {
    const vistos = new Map();
    const maxRounds = tentarScroll ? 15 : 1;

    for (let round = 0; round < maxRounds; round++) {
      const opts = await page.$$('.ng-option:not(.ng-option-disabled)');
      const lidos = [];
      for (const opt of opts) {
        const txt = await opt.textContent().catch(() => '');
        const txtNorm = norm(txt);
        lidos.push({ opt, txt, txtNorm });
        if (txt.trim() && !vistos.has(txtNorm)) {
          vistos.set(txtNorm, txt.trim());
        }
      }

      if (vistos.size > 0) {
        await page.evaluate(({ lbl, opcoes }) => {
          window.__ultimasOpcoesLombada = window.__ultimasOpcoesLombada || {};
          window.__ultimasOpcoesLombada[lbl] = opcoes;
        }, { lbl: labelPart, opcoes: [...vistos.values()] }).catch(() => {});
      }

      // Passada 1: match exato (em ordem de prioridade dos candidatos)
      for (const cand of candidatos) {
        const candNorm = norm(cand);
        for (const item of lidos) {
          if (item.txtNorm === candNorm) {
            await item.opt.click();
            await page.waitForTimeout(600);
            console.log(`[educadf.pap] ✅ Lombada "${labelPart}" (exato: "${cand}") = "${item.txt.trim().substring(0, 60)}"`);
            return true;
          }
        }
      }

      // Passada 2: match seguro ou fuzzyFn (em ordem de prioridade dos candidatos)
      for (const cand of candidatos) {
        const candNorm = norm(cand);
        for (const item of lidos) {
          const match = fuzzyFn
            ? fuzzyFn(cand, item.txt)
            : textosCorrespondemSeguros(item.txtNorm, candNorm);
          if (match) {
            await item.opt.click();
            await page.waitForTimeout(600);
            console.log(`[educadf.pap] ✅ Lombada "${labelPart}" (match: "${cand}") = "${item.txt.trim().substring(0, 60)}"`);
            return true;
          }
        }
      }

      // Se for Unidade escolar e o professor só tiver 1 única escola na lista, seleciona para não deixar ng-select aberto
      if (lblLowSel.includes('unidade') && round === 0 && lidos.length === 1 && !lidos[0].txtNorm.includes('NO ITEMS')) {
        await lidos[0].opt.click();
        await page.waitForTimeout(600);
        console.log(`[educadf.pap] ✅ Lombada "${labelPart}" (única unidade disponível) = "${lidos[0].txt.trim().substring(0, 60)}"`);
        return true;
      }

      if (!tentarScroll) break;

      const canScroll = await page.evaluate(() => {
        const panel = document.querySelector('.ng-dropdown-panel-items');
        if (!panel || panel.scrollHeight <= panel.clientHeight + 10) return false;
        const prev = panel.scrollTop;
        panel.scrollTop += 260;
        return panel.scrollTop > prev;
      }).catch(() => false);

      if (!canScroll) break;
      await page.waitForTimeout(250);
    }

    if (vistos.size > 0) {
      console.warn(`[educadf.pap]   Opções na lombada "${labelPart}": ${[...vistos.values()].map(t => `"${t}"`).join(' | ')}`);
    }
    return false;
  };

  // ── 6. Tenta opções já visíveis + scroll (sem digitar) ─────────────────
  if (await encontrarEClicar(true)) return true;

  // ── 7. Digita para filtrar as opções (preservando números e letras de turma!) ──
  const inp = ngSelect ? await ngSelect.$('input').catch(() => null) : null;
  if (inp) {
    const termosBusca = [...new Set(candidatos.flatMap(cand => {
      const limpo = cand.replace(/[°ºª]/g, '').replace(/\s*-\s*/g, ' ').replace(/\s+/g, ' ').trim();
      const partes = limpo.split(' ').filter(Boolean);
      const curto = partes.length > 2 ? partes.slice(0, 3).join(' ') : limpo;
      return [cand, limpo, curto].filter(Boolean);
    }))];

    for (const termo of termosBusca) {
      await inp.fill('').catch(() => {});
      await inp.fill(termo).catch(() => {});
      await page.waitForTimeout(1000);
      if (await encontrarEClicar()) return true;
    }
    await inp.fill('').catch(() => {});
  }

  // ── 8. Falhou — fecha o seletor (NÃO clica cegamente na 1ª opção para evitar disciplina/turma errada) ──
  await page.keyboard.press('Escape').catch(() => {});
  console.warn(`[educadf.pap] ⚠️  Lombada "${labelPart}" = [${candidatos.map(c => `"${c}"`).join(', ')}] NÃO encontrada`);
  return false;
}

// ============================================================================
// HELPER FAIL-CLOSED: Seleciona Componente Curricular sem permitir fallback
// silencioso para outra disciplina (ex.: FÍSICA jamais prossegue em EDUCAÇÃO FÍSICA).
// Suporta retry em ocorrências homônimas de Turma na lombada quando o mesmo
// professor leciona componentes distintos em turnos diferentes de turmas homônimas.
// ============================================================================
async function selecionarComponenteObrigatorio(
  page,
  plano,
  componenteEducaDF,
  candidatosTurma = [],
  isLombada = true,
  erroPortalDetectado = null,
  tag = 'educadf'
) {
  const candidatosComp = [...new Set(
    [componenteEducaDF, plano?.disciplinaOficial, plano?.disciplina]
      .map(s => String(s || '').trim())
      .filter(Boolean)
  )];

  if (candidatosComp.length === 0) {
    return { existiaFiltro: false, confirmado: false };
  }

  if (isLombada) {
    await page.waitForTimeout(500);
    const infoInicial = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('button.dc-lombada-botao')];
      const found = btns.find(b => {
        const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.querySelector('.dc-lombada-titulo')?.textContent || '')).toLowerCase();
        return lbl.includes('componente') || lbl.includes('curricular');
      });
      if (!found) {
        return { existe: false, valorAtual: '' };
      }
      return {
        existe: true,
        valorAtual: (found.querySelector('.dc-lombada-valor')?.textContent || '').replace(/\s+/g, ' ').trim(),
      };
    }).catch(() => ({ existe: false, valorAtual: '' }));

    if (!infoInicial.existe) {
      console.log(`[${tag}] ℹ️ Barra dc-lombada sem filtro Componente (diário unidocente/etapa única).`);
      return { existiaFiltro: false, confirmado: false };
    }

    let compOk = await selecionarLombada(page, 'Componente', candidatosComp, 10000, componentesCorrespondemEducaDF) ||
                 await selecionarLombada(page, 'Curricular', candidatosComp, 10000, componentesCorrespondemEducaDF);

    // Se falhou na 1ª ocorrência de uma turma homônima (ex.: professor leciona outro componente
    // na 2ª Série B do Integral e Física na 2ª Série B do Noturno), testa demais ocorrências homônimas:
    if (!compOk && candidatosTurma.length > 0) {
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(400);
      for (let idx = 1; idx < 4 && !compOk; idx++) {
        await page.evaluate(() => {
          const b = [...document.querySelectorAll('button.dc-lombada-botao')]
            .find(x => ((x.getAttribute('aria-label') || '') + ' ' + (x.textContent || '')).toLowerCase().includes('turma'));
          if (b) b.click();
        }).catch(() => {});
        await page.waitForSelector('.ng-option:not(.ng-option-disabled)', { timeout: 8000 }).catch(() => null);
        await page.waitForTimeout(400);
        const handles = await page.$$('.ng-option:not(.ng-option-disabled)');
        const iguais = [];
        for (const h of handles) {
          const t = ((await h.textContent().catch(() => '')) || '').trim();
          if (candidatosTurma.some(c => turmasCorrespondemEducaDF(c, t))) iguais.push(h);
        }
        if (iguais.length <= 1 || idx >= iguais.length) {
          await page.keyboard.press('Escape').catch(() => {});
          break;
        }
        console.log(`[${tag}] 🔁 Componente não listado na ocorrência atual; testando turma homônima ${idx + 1}/${iguais.length}...`);
        await iguais[idx].click();
        await page.waitForTimeout(1200);
        if (plano?.professorNome) {
          const profOkHom = await selecionarLombada(page, 'Professor', plano.professorNome, 8000, nomesCorrespondem);
          if (!profOkHom) continue;
          await page.waitForTimeout(600);
        }
        compOk = await selecionarLombada(page, 'Componente', candidatosComp, 10000, componentesCorrespondemEducaDF) ||
                 await selecionarLombada(page, 'Curricular', candidatosComp, 10000, componentesCorrespondemEducaDF);
      }
    }

    if (compOk) {
      return { existiaFiltro: true, confirmado: true };
    }

    const diagComp = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('button.dc-lombada-botao')];
      const found = btns.find(b => {
        const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.querySelector('.dc-lombada-titulo')?.textContent || '')).toLowerCase();
        return lbl.includes('componente') || lbl.includes('curricular');
      });
      const opcoesRaw = window.__ultimasOpcoesLombada?.['Componente'] || window.__ultimasOpcoesLombada?.['Curricular'] || [];
      return {
        semDados: !!window.__educaDFSemDados,
        opcoes: opcoesRaw.filter(o => o && !/no items|nenhum/i.test(o)),
        valorAtual: (found?.querySelector('.dc-lombada-valor')?.textContent || '').replace(/\s+/g, ' ').trim(),
      };
    }).catch(() => ({ semDados: false, opcoes: [], valorAtual: '' }));

    if (erroPortalDetectado?.erro || diagComp.semDados) {
      throw Object.assign(
        new Error(`EDUCADF não carregou os componentes curriculares disponíveis. O portal está com instabilidade. Tente novamente em alguns minutos.`),
        { errorCode: 'PORTAL_INDISPONIVEL' }
      );
    }

    const detalheDisp = diagComp.opcoes.length > 0
      ? ` (componentes disponíveis no EDUCADF: ${diagComp.opcoes.slice(0, 15).join(', ')})`
      : (diagComp.valorAtual && diagComp.valorAtual.toLowerCase() !== 'escolher'
        ? ` (componente ativo no EDUCADF: "${diagComp.valorAtual}")`
        : '');

    throw Object.assign(
      new Error(
        `COMPONENTE_NAO_ENCONTRADO: A disciplina "${componenteEducaDF}" (plano: "${plano?.disciplina || componenteEducaDF}") ` +
        `não foi encontrada para esta turma/professor no EDUCADF${detalheDisp}. ` +
        `Operação bloqueada para evitar gravar em disciplina errada. Verifique o Padrão Oficial em Secretaria > Disciplinas ou a modulação no EDUCADF.`
      ),
      { errorCode: 'COMPONENTE_NAO_ENCONTRADO' }
    );
  }

  // Fallback design legado (ng-select)
  const placeholdersComp = ['Componente', 'Componente Curricular', 'Disciplina', 'Matéria'];
  let existiaNgComp = false;
  let compOkLegado = false;
  for (const ph of placeholdersComp) {
    const exists = (await page.locator(`ng-select[placeholder="${ph}"]`).count()) > 0;
    if (!exists) continue;
    existiaNgComp = true;
    console.log(`[${tag}] Filtro Componente legado encontrado com placeholder: "${ph}"`);
    for (const cand of candidatosComp) {
      compOkLegado = await selecionarNgSelect(page, ph, cand, 8000, componentesCorrespondemEducaDF);
      if (compOkLegado) break;
    }
    if (compOkLegado) break;
  }

  if (!existiaNgComp) {
    return { existiaFiltro: false, confirmado: false };
  }
  if (compOkLegado) {
    return { existiaFiltro: true, confirmado: true };
  }

  const semDadosLeg = await page.evaluate(() => !!window.__educaDFSemDados).catch(() => false);
  if (erroPortalDetectado?.erro || semDadosLeg) {
    throw Object.assign(
      new Error(`EDUCADF não carregou os componentes curriculares disponíveis. Tente novamente em alguns minutos.`),
      { errorCode: 'PORTAL_INDISPONIVEL' }
    );
  }

  throw Object.assign(
    new Error(
      `COMPONENTE_NAO_ENCONTRADO: A disciplina "${componenteEducaDF}" (plano: "${plano?.disciplina || componenteEducaDF}") ` +
      `não foi localizada no filtro Componente desta turma no EDUCADF. Operação bloqueada preventivamente.`
    ),
    { errorCode: 'COMPONENTE_NAO_ENCONTRADO' }
  );
}

// ============================================================================
// HELPER FAIL-CLOSED: Valida o cabeçalho do <ngb-offcanvas-panel> e a lombada
// ativa após abrir a aula no FullCalendar, ANTES de criar colunas ou enviar CSV.
// ============================================================================
async function validarDiarioAbertoFailClosed(page, session, plano, componenteEducaDF, estadoFiltroComp, tag = 'educadf') {
  if (!componenteEducaDF) return;

  const infoDom = await page.evaluate(() => {
    const offcanvas = document.querySelector('ngb-offcanvas-panel, .offcanvas.show');
    const headerRoot = offcanvas?.querySelector('.offcanvas-header, .dc-diario-cabecalho, [class*="cabecalho"], [class*="header"]') || null;

    const textosHeader = [];
    const pushTxt = (el) => {
      const t = (el?.textContent || '').replace(/\s+/g, ' ').trim();
      if (t && t.length <= 240 && !textosHeader.includes(t)) textosHeader.push(t);
    };

    if (offcanvas) {
      offcanvas.querySelectorAll('.dc-diario-titulo, .dc-diario-subtitulo, [class*="diario-titulo"], [class*="diario-sub"], .offcanvas-title, h4, h5, h6').forEach(pushTxt);
    } else {
      document.querySelectorAll('.dc-diario-titulo, [class*="diario-titulo"]').forEach(pushTxt);
    }
    if (headerRoot) pushTxt(headerRoot);

    let lombadaCompValor = '';
    const btns = [...document.querySelectorAll('button.dc-lombada-botao')];
    const btnComp = btns.find(b => {
      const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.querySelector('.dc-lombada-titulo')?.textContent || '')).toLowerCase();
      return lbl.includes('componente') || lbl.includes('curricular');
    });
    if (btnComp) {
      lombadaCompValor = (btnComp.querySelector('.dc-lombada-valor')?.textContent || '').replace(/\s+/g, ' ').trim();
    } else {
      for (const ph of ['Componente', 'Componente Curricular', 'Disciplina', 'Matéria']) {
        const ngVal = document.querySelector(`ng-select[placeholder="${ph}"] .ng-value-label`);
        if (ngVal?.textContent?.trim()) {
          lombadaCompValor = ngVal.textContent.trim();
          break;
        }
      }
    }

    return {
      temOffcanvas: !!offcanvas,
      tituloPrincipal: textosHeader[0] || '',
      cabecalhoConcat: textosHeader.join(' | '),
      lombadaCompValor,
    };
  }).catch(() => ({ temOffcanvas: false, tituloPrincipal: '', cabecalhoConcat: '', lombadaCompValor: '' }));

  console.log(
    `[${tag}] 🛡️ Verificação Fail-Closed do Diário — esperado="${componenteEducaDF}" | ` +
    `lombada="${infoDom.lombadaCompValor || '(n/a)'}" | cabeçalho="${infoDom.cabecalhoConcat || '(vazio)'}"`
  );

  // 1. Verifica lombada Componente ativa
  const valorLombada = infoDom.lombadaCompValor;
  if (valorLombada && valorLombada.toLowerCase() !== 'escolher') {
    if (!componentesCorrespondemEducaDF(componenteEducaDF, valorLombada)) {
      await session.screenshot(`${tag.replace(/\./g, '_')}_fail_closed_lombada`).catch(() => {});
      throw Object.assign(
        new Error(
          `DIARIO_COMPONENTE_DIVERGENTE: Bloqueio de segurança — o filtro Componente ativo no EDUCADF está em "${valorLombada}", ` +
          `mas o plano pertence a "${componenteEducaDF}" ("${plano?.disciplina || componenteEducaDF}"). Nenhuma alteração foi gravada.`
        ),
        { errorCode: 'DIARIO_COMPONENTE_DIVERGENTE' }
      );
    }
  }

  // Remove o nome do próprio professor antes de escanear o cabeçalho (evita falso-positivo caso sobrenome coincida com disciplina)
  let cabecalhoLimpo = infoDom.cabecalhoConcat;
  if (plano?.professorNome && cabecalhoLimpo) {
    const profNorm = normalizarComponenteCanonica(plano.professorNome);
    if (profNorm.length >= 4) {
      cabecalhoLimpo = normalizarComponenteCanonica(cabecalhoLimpo).split(profNorm).join(' ');
    }
  }

  // 2. Verifica se o cabeçalho do diário aberto identifica explicitamente outro componente (ex: EDUCAÇÃO FÍSICA vs FÍSICA)
  const outroNoCabecalho = identificarOutroComponenteNoTexto(cabecalhoLimpo, componenteEducaDF);
  const alvoNoCabecalho  = textoContemComponenteEducaDF(cabecalhoLimpo, componenteEducaDF);

  if (outroNoCabecalho && !alvoNoCabecalho) {
    await session.screenshot(`${tag.replace(/\./g, '_')}_fail_closed_cabecalho`).catch(() => {});
    throw Object.assign(
      new Error(
        `DIARIO_COMPONENTE_DIVERGENTE: Bloqueio de segurança — o Diário aberto no EDUCADF ("${infoDom.tituloPrincipal || infoDom.cabecalhoConcat}") ` +
        `pertence ao componente "${outroNoCabecalho}", divergindo da disciplina do plano "${componenteEducaDF}" ("${plano?.disciplina || componenteEducaDF}"). ` +
        `Operação cancelada sem gravar dados.`
      ),
      { errorCode: 'DIARIO_COMPONENTE_DIVERGENTE' }
    );
  }

  // 3. Confirmação positiva obrigatória quando a tela possui filtro de Componente
  const confirmadoLombada = Boolean(
    estadoFiltroComp?.confirmado &&
    (!valorLombada || valorLombada.toLowerCase() === 'escolher' || componentesCorrespondemEducaDF(componenteEducaDF, valorLombada))
  );

  if (estadoFiltroComp?.existiaFiltro && !confirmadoLombada && !alvoNoCabecalho) {
    await session.screenshot(`${tag.replace(/\./g, '_')}_fail_closed_sem_confirmacao`).catch(() => {});
    throw Object.assign(
      new Error(
        `DIARIO_COMPONENTE_NAO_CONFIRMADO: Bloqueio de segurança — não foi possível confirmar que o Diário aberto ` +
        `("${infoDom.tituloPrincipal || 'sem título'}") pertence à disciplina "${componenteEducaDF}" ("${plano?.disciplina || componenteEducaDF}"). ` +
        `Operação abortada preventivamente.`
      ),
      { errorCode: 'DIARIO_COMPONENTE_NAO_CONFIRMADO' }
    );
  }

  console.log(`[${tag}] ✅ Verificação Fail-Closed APROVADA para "${componenteEducaDF}".`);
}

// ============================================================================
// HELPER: importarNotasViaCSV — NOVO fluxo de importação em lote EDUCADF (2026)
// ============================================================================
// O EDUCADF 2026 disponibilizou o botão "Importar notas", que baixa uma
// planilha modelo em formato CSV (delimitador ';') com as colunas:
//   RE;NOME;[Coluna 1];[Coluna 2];...;QUADRO AULA
//
// Vantagens:
// - Processamento atômico em lote (< 5s por turma em vez de 60-90s)
// - Não sofre com lentidão de renderização do Angular
// - Mantém o QUADRO AULA (código da matrícula) intacto
// ============================================================================
async function importarNotasViaCSV(page, session, colunasParaExportar) {
  const norm = s => String(s || '').toUpperCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

  let tempDir = null;

  try {
    console.log('[educadf.notas.csv] 1/6 Verificando botão "Importar notas"...');
    const impBtn = page.locator("button:has-text('Importar notas')").first();
    if ((await impBtn.count()) === 0 || !(await impBtn.isVisible({ timeout: 5000 }).catch(() => false))) {
      return { ok: false, motivo: 'Botão "Importar notas" não visível na tela' };
    }

    console.log('[educadf.notas.csv] 2/6 Abrindo modal "Importar notas"...');
    await impBtn.click();
    await page.waitForSelector('ngb-modal-window, .modal.show, button:has-text("Baixar modelo")', { timeout: 8000 });
    await page.waitForTimeout(1000);

    const baixarBtn = page.locator("button:has-text('Baixar modelo')").first();
    if ((await baixarBtn.count()) === 0) {
      await page.keyboard.press('Escape').catch(() => {});
      return { ok: false, motivo: 'Botão "Baixar modelo" não encontrado no modal' };
    }

    console.log('[educadf.notas.csv] 3/6 Baixando modelo CSV do EDUCADF...');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'educadf_csv_'));
    const csvPath = path.join(tempDir, 'modelo-notas.csv');

    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      baixarBtn.click()
    ]);
    await download.saveAs(csvPath);

    let rawCsv = fs.readFileSync(csvPath, 'utf8');
    const hasBOM = rawCsv.charCodeAt(0) === 0xFEFF;
    const content = hasBOM ? rawCsv.slice(1) : rawCsv;
    const lines = content.split(/\r?\n/).filter(l => l.trim().length > 0);

    if (lines.length < 2) {
      await page.locator("button:has-text('Cancelar')").first().click().catch(() => {});
      return { ok: false, motivo: 'CSV modelo retornado pelo EDUCADF não possui alunos cadastrados' };
    }

    const header = lines[0].split(';').map(h => h.trim());
    const reIdx = header.indexOf('RE');
    const nomeIdx = header.indexOf('NOME');
    const quadroAulaIdx = header.indexOf('QUADRO AULA');

    if (reIdx === -1 || quadroAulaIdx === -1) {
      await page.locator("button:has-text('Cancelar')").first().click().catch(() => {});
      return { ok: false, motivo: 'CSV modelo com cabeçalho incompatível (RE ou QUADRO AULA ausente)' };
    }

    console.log(`[educadf.notas.csv] 4/6 Mapeando colunas: [${header.join('; ')}]`);
    const colunasMapeadas = [];

    for (const col of colunasParaExportar) {
      const colNorm = norm(col.nomeColuna);
      let idx = -1;

      // Busca exata
      for (let i = 0; i < header.length; i++) {
        if (i === reIdx || i === nomeIdx || i === quadroAulaIdx) continue;
        if (norm(header[i]) === colNorm) { idx = i; break; }
      }
      // Busca parcial por tokens
      if (idx === -1) {
        const tokens = colNorm.split(' ').filter(t => t.length > 2);
        for (let i = 0; i < header.length; i++) {
          if (i === reIdx || i === nomeIdx || i === quadroAulaIdx) continue;
          const hNorm = norm(header[i]);
          if (tokens.every(t => hNorm.includes(t)) || tokens.some(t => hNorm.includes(t))) {
            idx = i; break;
          }
        }
      }

      if (idx !== -1) {
        const porRE = new Map();
        const porNome = new Map();
        for (const a of (col.alunos || [])) {
          if (a.nota !== null && a.nota !== undefined) {
            const notaStr = String(Number(a.nota).toFixed(1)).replace('.', ',');
            if (a.re) porRE.set(String(a.re).trim().replace(/^0+/, ''), notaStr);
            if (a.nome) porNome.set(norm(a.nome), notaStr);
          }
        }
        colunasMapeadas.push({ colIdx: idx, nomeColuna: col.nomeColuna, nomeCsv: header[idx], porRE, porNome });
        console.log(`[educadf.notas.csv]    ✔ "${col.nomeColuna}" -> coluna [${idx}] ("${header[idx]}") com ${porRE.size || porNome.size} notas`);
      } else {
        console.warn(`[educadf.notas.csv]    ⚠️ Coluna "${col.nomeColuna}" não encontrada no cabeçalho do CSV`);
      }
    }

    if (colunasMapeadas.length === 0) {
      await page.locator("button:has-text('Cancelar')").first().click().catch(() => {});
      return { ok: false, motivo: 'Nenhuma coluna do plano corresponde aos cabeçalhos do modelo CSV' };
    }

    console.log('[educadf.notas.csv] 5/6 Preenchendo linhas do CSV...');
    let totalNotasPreenchidas = 0;
    const novasLinhas = [lines[0]];

    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].split(';');
      const re = String(parts[reIdx] || '').trim().replace(/^0+/, '');
      const nomeAluno = norm(parts[nomeIdx] || '');

      for (const col of colunasMapeadas) {
        let nota = null;
        if (re && col.porRE.has(re)) {
          nota = col.porRE.get(re);
        } else if (nomeAluno && col.porNome.has(nomeAluno)) {
          nota = col.porNome.get(nomeAluno);
        } else if (nomeAluno) {
          const tokens = nomeAluno.split(' ').filter(t => t.length > 2);
          for (const [key, val] of col.porNome.entries()) {
            if (tokens.length >= 2 && key.includes(tokens[0]) && key.includes(tokens[tokens.length - 1])) {
              nota = val;
              break;
            }
          }
        }

        if (nota !== null) {
          parts[col.colIdx] = nota;
          totalNotasPreenchidas++;
        }
      }

      novasLinhas.push(parts.join(';'));
    }

    if (totalNotasPreenchidas === 0) {
      await page.locator("button:has-text('Cancelar')").first().click().catch(() => {});
      return { ok: false, motivo: 'Nenhuma nota de aluno encontrada para preencher no CSV' };
    }

    // Salva o CSV preenchido
    const novoCsv = (hasBOM ? '\uFEFF' : '') + novasLinhas.join('\r\n');
    fs.writeFileSync(csvPath, novoCsv, 'utf8');
    console.log(`[educadf.notas.csv] ✅ CSV preenchido com ${totalNotasPreenchidas} notas em ${lines.length - 1} estudantes`);

    // 6. Upload do arquivo
    console.log('[educadf.notas.csv] 6/6 Enviando arquivo CSV via setInputFiles...');
    await page.setInputFiles('input[type="file"]', csvPath);
    await page.waitForTimeout(2000);

    // Confirmação do modal
    const btnConfirmar = page.locator("button.btn-primary:has-text('Importar'), button.btn-success:has-text('Importar'), button:has-text('Importar')").last();
    const isEnabled = await btnConfirmar.isEnabled({ timeout: 5000 }).catch(() => false);
    if (!isEnabled) {
      const motivo = await page.evaluate(() => {
        const m = document.querySelector('.modal, ngb-modal-window');
        return m?.innerText?.substring(0, 300) || '';
      });
      await page.locator("button:has-text('Cancelar')").first().click().catch(() => {});
      return { ok: false, motivo: `Botão Importar permaneceu desabilitado: ${motivo}` };
    }

    const btnText = await btnConfirmar.textContent().catch(() => '');
    console.log(`[educadf.notas.csv] Clicando em "${btnText.trim()}"...`);
    await btnConfirmar.click();
    await page.waitForTimeout(3000);

    // Clicar em Salvar
    console.log('[educadf.notas.csv] Clicando em Salvar...');
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(500);
    const salvarLoc = page.locator("button.btn-success:has-text('Salvar'), button:has-text('Salvar'), button.btn-success").last();
    if ((await salvarLoc.count()) > 0 && (await salvarLoc.isVisible({ timeout: 3000 }).catch(() => false))) {
      await salvarLoc.click({ timeout: 8000 });
      console.log('[educadf.notas.csv] ✅ Botão Salvar clicado!');
      await page.waitForTimeout(3000);
    }

    return {
      ok: true,
      totalPreenchidos: totalNotasPreenchidas,
      totalErros: 0
    };

  } catch (err) {
    console.warn(`[educadf.notas.csv] Erro no fluxo CSV: ${err.message}`);
    return { ok: false, motivo: err.message };
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }
}

// ============================================================================
// HELPER: Converte dataStr em objeto Date UTC

// ============================================================================
function parseDateUTC(dataStr) {
  if (!dataStr) return null;
  if (dataStr instanceof Date) return isNaN(dataStr.getTime()) ? null : dataStr;
  const s = String(dataStr).trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(s + 'T12:00:00') : new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

const MESES_PT = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
// Nomes completos em pt-BR (usados pelo ngb-datepicker no aria-label dos dias)
const MESES_PT_LONG = ['janeiro','fevereiro','mar\u00e7o','abril','maio','junho',
                       'julho','agosto','setembro','outubro','novembro','dezembro'];

function formatarDataEducaDF(dataStr) {
  // Aceita ISO "2026-04-24", Date object, ou string completa "Fri Apr 24 2026..."
  // Sa\u00edda: "24 Abr, 2026" (formato do picker do EDUCADF)
  const d = parseDateUTC(dataStr);
  if (!d) return '';
  const dia = String(d.getUTCDate()).padStart(2, '0');
  const mes = MESES_PT[d.getUTCMonth()];
  const ano = d.getUTCFullYear();
  return `${dia} ${mes}, ${ano}`;
}

// ============================================================================
// ============================================================================
// HELPER: Altera a data no modal de criação/edição do Procedimento Avaliativo.
//
// ESTRATÉGIA TRIPLA:
//  1. Procura um botão de toggle (ícone calendário) ao lado do input de data
//     e clica nele para abrir o popup ngb-datepicker. Se abrir, navega até
//     o mês/ano correto e clica no dia.
//  2. Se não encontrar botão de toggle, tenta clicar no próprio input.
//  3. Se o popup ngb-datepicker nunca aparece (componente customizado),
//     faz fallback: manipula o input diretamente via JavaScript,
//     disparando InputEvent + change + blur para Angular capturar.
// ============================================================================
async function navegarCalendarioEClicarDia(page, dataStr) {
  const target = parseDateUTC(dataStr);
  if (!target) {
    console.warn('[educadf.pap] navegarCalendarioEClicarDia: data inválida:', dataStr);
    return false;
  }

  const tDay   = target.getUTCDate();
  const tMonth = target.getUTCMonth(); // 0-based
  const tYear  = target.getUTCFullYear();
  const dataFormatada = formatarDataEducaDF(dataStr);
  console.log('[educadf.pap] calendario: navegando para ' + tDay + '/' + (tMonth + 1) + '/' + tYear + ' (formatada: "' + dataFormatada + '")');

  // ── PASSO 1: Diagnóstico — descobre quais elementos de data existem no modal ──
  const diagnostico = await page.evaluate(() => {
    const modal = document.querySelector('ngb-modal-window');
    if (!modal) return { error: 'modal-not-found' };

    const allInputs = [...modal.querySelectorAll('input')];
    const dateInp = allInputs.find(inp => /\d{1,2}\s+\w{3}/.test(inp.value || ''));

    // Procura botões de toggle (ícone calendário) perto do date input
    let toggleBtn = null;
    let toggleInfo = 'nao-encontrado';
    if (dateInp) {
      // Procura no parent (div.input-group) por um botão com ícone de calendário
      const parent = dateInp.closest('.input-group') || dateInp.parentElement;
      if (parent) {
        const buttons = [...parent.querySelectorAll('button, .input-group-append button, .input-group-text')];
        toggleBtn = buttons.find(b => {
          const hasIcon = b.querySelector('i.fa-calendar, i.fa-calendar-alt, .bi-calendar, [class*="calendar"]');
          const isToggle = b.hasAttribute('ngbDatepickerToggle') || b.closest('[ngbDatepickerToggle]');
          return hasIcon || isToggle;
        });
        if (toggleBtn) toggleInfo = 'botao-toggle:' + toggleBtn.tagName + '.' + toggleBtn.className;
        else toggleInfo = 'sem-toggle. Filhos parent: ' + [...parent.children].map(c => c.tagName + '.' + (c.className || '')).join(' | ');
      }
    }

    // Verifica se já existe ngb-datepicker no document
    const dpExists = !!document.querySelector('ngb-datepicker');

    // Procura QUALQUER componente de data no modal
    const dateComponents = [...modal.querySelectorAll('*')].filter(el => {
      const tag = el.tagName.toLowerCase();
      return tag.includes('date') || tag.includes('calendar') || tag.includes('picker');
    }).map(el => el.tagName.toLowerCase()).filter((v, i, a) => a.indexOf(v) === i);

    const isFlatpickr = !!modal.querySelector('.flatpickr-input') || (dateInp?.className || '').includes('flatpickr') || !!dateInp?._flatpickr;

    return {
      dateInputValue: dateInp?.value || 'not-found',
      dateInputType: dateInp?.type || 'unknown',
      dateInputSize: dateInp?.getAttribute('size') || 'null',
      toggleBtn: toggleInfo,
      dpAlreadyExists: dpExists,
      dateComponents: dateComponents.join(', ') || 'nenhum',
      isFlatpickr,
    };
  });
  console.log('[educadf.pap] calendario diagnostico:', JSON.stringify(diagnostico));

  if (!diagnostico.isFlatpickr) {
    // ── PASSO 2: Tenta abrir o popup do datepicker (legado ngb-datepicker) ────
    const popupAberto = await page.evaluate(() => {
      const modal = document.querySelector('ngb-modal-window');
      if (!modal) return 'modal-not-found';

      const allInputs = [...modal.querySelectorAll('input')];
      const dateInp = allInputs.find(inp => /\d{1,2}\s+\w{3}/.test(inp.value || ''));
      if (!dateInp) return 'date-input-not-found';

      // Estratégia A: clicar no botão de toggle (ícone calendário)
      const parent = dateInp.closest('.input-group') || dateInp.parentElement;
      if (parent) {
        // Tenta encontrar o toggle via atributo Angular
        let toggle = parent.querySelector('[ngbDatepickerToggle] button, button[ngbDatepickerToggle]');
        // Tenta via ícone de calendário
        if (!toggle) {
          const allBtns = [...parent.querySelectorAll('button')];
          toggle = allBtns.find(b => {
            const icon = b.querySelector('i, span, svg');
            if (!icon) return false;
            const cls = (icon.className || '') + ' ' + (b.className || '');
            return cls.includes('calendar') || cls.includes('datepicker');
          });
        }
        // Tenta qualquer botão no input-group-append
        if (!toggle) {
          toggle = parent.querySelector('.input-group-append button, .input-group-text');
        }
        if (toggle) {
          toggle.scrollIntoView({ block: 'center' });
          toggle.click();
          toggle.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          return 'toggle-clicado:' + toggle.tagName + '.' + toggle.className;
        }
      }

      // Estratégia B: clicar no próprio input (pode funcionar em alguns setups)
      dateInp.focus();
      dateInp.click();
      dateInp.dispatchEvent(new MouseEvent('click', { bubbles: true }));

      // Estratégia C: simular Escape + re-focus (some datepickers toggle on focus)
      return 'input-clicado:' + dateInp.value;
    });
    console.log('[educadf.pap] calendario: tentativa abertura -> ' + popupAberto);
    await page.waitForTimeout(1000);

    // ── PASSO 3: Verifica se ngb-datepicker apareceu no document ─────────────
    let calPopupOk = false;
    for (let attempt = 0; attempt < 3 && !calPopupOk; attempt++) {
      calPopupOk = await page.evaluate(() => !!document.querySelector('ngb-datepicker'));
      if (!calPopupOk) {
        console.warn('[educadf.pap] calendario: popup nao apareceu (tentativa ' + (attempt+1) + '/3)');
        // Tenta novamente: click do Playwright com force no input ou button
        try {
          const toggle = page.locator('ngb-modal-window .input-group button, ngb-modal-window .input-group-append button').first();
          if (await toggle.count() > 0) {
            await toggle.click({ force: true, timeout: 2000 }).catch(() => {});
          }
        } catch {}
        await page.waitForTimeout(600);
      }
    }

    // ── Se o popup abriu, usa navegação por calendário (estratégia visual) ────
    if (calPopupOk) {
      console.log('[educadf.pap] calendario: popup ngb-datepicker encontrado! Navegando...');
      return await _navegarCalendarioPopup(page, tDay, tMonth, tYear);
    }
  } else {
    console.log('[educadf.pap] ⚡ Flatpickr detectado (design 2026) — preenchendo data diretamente sem espera');
  }

  // ── FALLBACK FLATPICKR: O input usa a classe flatpickr-input ──────────────
  // O Flatpickr IGNORA mudanças manuais em input.value — mantém modelo interno.
  // Única forma confiável: usar input._flatpickr.setDate(date, triggerChange).
  console.log('[educadf.pap] calendario: popup ngb-datepicker nao existe — tentando via Flatpickr...');

  const isoDate = `${tYear}-${String(tMonth + 1).padStart(2, '0')}-${String(tDay).padStart(2, '0')}`;
  const fpResult = await page.evaluate(({ isoDate, formatted }) => {
    const modal = document.querySelector('ngb-modal-window');
    if (!modal) return 'modal-not-found';

    // Encontra o input do Flatpickr
    const fpInput = modal.querySelector('.flatpickr-input, input.flatpickr-input');
    if (!fpInput) {
      // Fallback: qualquer input com valor de data
      const allInputs = [...modal.querySelectorAll('input')];
      const dateInp = allInputs.find(inp => /\d{1,2}\s+\w{3}/.test(inp.value || ''));
      if (!dateInp) return 'flatpickr-input-not-found';
    }

    const inp = fpInput || modal.querySelector('input');
    const valorAntigo = inp.value;

    // ── Estratégia 1: API Flatpickr direta ─────────────────────────────────
    const clampFpIso = (fpInstance, rawIso) => {
      let target = rawIso;
      try {
        const minD = fpInstance?.config?.minDate instanceof Date ? fpInstance.config.minDate.toISOString().slice(0, 10) : null;
        const maxD = fpInstance?.config?.maxDate instanceof Date ? fpInstance.config.maxDate.toISOString().slice(0, 10) : null;
        if (minD && target < minD) target = minD;
        if (maxD && target > maxD) target = maxD;
      } catch {}
      return target;
    };

    const fp = inp._flatpickr;
    if (fp && typeof fp.setDate === 'function') {
      const targetIso = clampFpIso(fp, isoDate);
      fp.setDate(targetIso, true);
      return 'flatpickr-setDate:' + valorAntigo + ' -> ' + inp.value + (targetIso !== isoDate ? ` (clamped:${targetIso})` : '');
    }

    // ── Estratégia 2: Procura Flatpickr em inputs vizinhos ─────────────────
    // Flatpickr às vezes cria um input hidden e usa o visível como display
    const allFpInputs = [...modal.querySelectorAll('.flatpickr-input')];
    for (const fpi of allFpInputs) {
      const fp2 = fpi._flatpickr;
      if (fp2 && typeof fp2.setDate === 'function') {
        const targetIso = clampFpIso(fp2, isoDate);
        fp2.setDate(targetIso, true);
        return 'flatpickr-setDate-alt:' + valorAntigo + ' -> ' + fpi.value + (targetIso !== isoDate ? ` (clamped:${targetIso})` : '');
      }
    }

    // ── Estratégia 3: Fallback genérico (value + eventos) ──────────────────
    // Se por algum motivo _flatpickr não existir
    inp.focus();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype, 'value'
    )?.set;
    if (nativeSetter) nativeSetter.call(inp, formatted);
    else inp.value = formatted;

    ['input', 'change', 'blur'].forEach(ev =>
      inp.dispatchEvent(new Event(ev, { bubbles: true, cancelable: true }))
    );
    return 'fallback-value:' + valorAntigo + ' -> ' + inp.value;
  }, { isoDate, formatted: dataFormatada });

  console.log('[educadf.pap] calendario Flatpickr resultado: ' + fpResult);

  // ── Verificação: Tenta também abrir o calendário visual do Flatpickr ─────
  // O Flatpickr cria um div.flatpickr-calendar no body. Se existir, podemos
  // clicar no dia diretamente como backup extra.
  const calClickResult = await page.evaluate(({ dia, mes0, ano }) => {
    const cal = document.querySelector('.flatpickr-calendar.open, .flatpickr-calendar.animate');
    if (!cal) return 'flatpickr-calendar-not-open';

    // Navegar ao mês correto (se necessário)
    const curMonthEl = cal.querySelector('.flatpickr-current-month select.flatpickr-monthDropdown-months, .cur-month');
    const curYearEl = cal.querySelector('.flatpickr-current-month .numInputWrapper input.cur-year, input.cur-year');

    if (curMonthEl && curYearEl) {
      const curMonth = parseInt(curMonthEl.value);
      const curYear = parseInt(curYearEl.value);

      if (curMonth !== mes0 || curYear !== ano) {
        if (curMonthEl.tagName === 'SELECT') {
          curMonthEl.value = String(mes0);
          curMonthEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        curYearEl.value = String(ano);
        curYearEl.dispatchEvent(new Event('input', { bubbles: true }));
        curYearEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }

    // Clicar no dia
    const days = [...cal.querySelectorAll('.flatpickr-day:not(.flatpickr-disabled)')];
    for (const d of days) {
      if (d.textContent.trim() === String(dia) && !d.classList.contains('prevMonthDay') && !d.classList.contains('nextMonthDay')) {
        d.click();
        return 'flatpickr-dia-clicado:' + dia;
      }
    }
    // FALLBACK: Se o dia solicitado estiver bloqueado/desabilitado (comum quando o professor não tem aula na data), 
    // clica no primeiro dia disponível no mês para garantir que o item seja criado.
    const anyValidDay = days.find(d => !d.classList.contains('prevMonthDay') && !d.classList.contains('nextMonthDay'));
    if (anyValidDay) {
       anyValidDay.click();
       return 'flatpickr-fallback-clicado:' + anyValidDay.textContent.trim();
    }

    return 'flatpickr-dia-not-found. Disponiveis: ' + days.map(d => d.textContent.trim()).join(',');
  }, { dia: tDay, mes0: tMonth, ano: tYear });

  if (calClickResult !== 'flatpickr-calendar-not-open') {
    console.log('[educadf.pap] calendario Flatpickr visual: ' + calClickResult);
  }

  // ── Verifica valor final ─────────────────────────────────────────────────
  await page.waitForTimeout(500);
  const valorFinal = await page.evaluate(() => {
    const modal = document.querySelector('ngb-modal-window');
    if (!modal) return 'modal-null';
    const fpInp = modal.querySelector('.flatpickr-input') ||
                  [...modal.querySelectorAll('input')].find(inp => /\d{1,2}\s+\w{3}/.test(inp.value || ''));
    return fpInp?.value || 'input-null';
  });
  console.log('[educadf.pap] calendario: valor final do input = "' + valorFinal + '"');

  const clicouFallback = calClickResult.includes('flatpickr-fallback-clicado:');
  const diaFallback = clicouFallback ? calClickResult.split(':')[1] : null;

  const sucesso = valorFinal.includes(String(tDay)) || (diaFallback && valorFinal.includes(String(diaFallback)));
  if (sucesso) {
    console.log('[educadf.pap] calendario OK: data atualizada para "' + valorFinal + '" (usou fallback: ' + clicouFallback + ')');
  } else {
    console.warn('[educadf.pap] calendario WARN: data pode nao ter atualizado (esperado dia ' + tDay + ' ou fallback, got "' + valorFinal + '")');
  }
  return sucesso || valorFinal !== 'input-null'; // Se conseguiu preencher algo, considera sucesso para não travar
}

// ── Sub-helper: navega o popup ngb-datepicker e clica no dia ─────────────────
async function _navegarCalendarioPopup(page, tDay, tMonth, tYear) {
  for (let nav = 0; nav < 14; nav++) {
    const calInfo = await page.evaluate((mesesLong) => {
      const cal = document.querySelector('ngb-datepicker');
      if (!cal) return null;

      const selects = [...cal.querySelectorAll('select')];
      if (selects.length >= 2) {
        const mSel = selects.find(s => parseInt(s.value) >= 1 && parseInt(s.value) <= 12);
        const ySel = selects.find(s => parseInt(s.value) > 100);
        if (mSel && ySel) return { month: parseInt(mSel.value) - 1, year: parseInt(ySel.value), mode: 'selects' };
      }

      const header = cal.querySelector('.ngb-dp-month-name');
      if (header) {
        const txt = header.textContent.trim().toLowerCase();
        const parts = txt.split(/\s+/);
        const m = mesesLong.indexOf(parts[0]);
        const y = parseInt(parts[parts.length - 1]);
        if (m >= 0 && !isNaN(y)) return { month: m, year: y, mode: 'header' };
      }
      return null;
    }, MESES_PT_LONG);

    if (!calInfo) { console.warn('[educadf.pap] calendario: popup sumiu'); break; }
    console.log('[educadf.pap] calendario: mes atual ' + (calInfo.month+1) + '/' + calInfo.year + ' (' + calInfo.mode + ')');

    if (calInfo.month === tMonth && calInfo.year === tYear) {
      const clicked = await page.evaluate((day, tY) => {
        const cal = document.querySelector('ngb-datepicker');
        if (!cal) return null;

        const btns = [...cal.querySelectorAll('.ngb-dp-day button:not([disabled])')];
        for (const btn of btns) {
          if (btn.textContent?.trim() === String(day)) {
            btn.scrollIntoView({ block: 'center' });
            btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            return 'dia ' + day + ' clicado';
          }
        }
        const allBtns = [...cal.querySelectorAll('button')];
        for (const btn of allBtns) {
          const label = (btn.getAttribute('aria-label') || '').toLowerCase();
          if (label.includes(String(day)) && label.includes(String(tY))) {
            btn.scrollIntoView({ block: 'center' });
            btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            return 'dia ' + day + ' clicado via aria-label';
          }
        }
        
        // FALLBACK: clica no primeiro dia habilitado se o solicitado não estiver disponível
        if (btns.length > 0) {
           const fallbackBtn = btns[0];
           const fbDay = fallbackBtn.textContent?.trim();
           fallbackBtn.scrollIntoView({ block: 'center' });
           fallbackBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
           return 'fallback-dia ' + fbDay + ' clicado';
        }

        const disp = btns.map(b => b.textContent?.trim()).filter(Boolean).join(',');
        return 'nao-encontrado:[' + disp + ']';
      }, tDay, tYear);

      if (clicked && (clicked.startsWith('dia') || clicked.startsWith('fallback'))) {
        console.log('[educadf.pap] calendario via popup OK: ' + clicked);
        await page.waitForTimeout(600);
        return true;
      }
      console.warn('[educadf.pap] calendario popup: ' + clicked);
      break;
    }

    // Navegar mês
    const diff = (tYear - calInfo.year) * 12 + (tMonth - calInfo.month);
    if (calInfo.mode === 'selects') {
      await page.evaluate((m, y) => {
        const cal = document.querySelector('ngb-datepicker');
        const selects = [...(cal?.querySelectorAll('select') || [])];
        const mSel = selects.find(s => parseInt(s.value) >= 1 && parseInt(s.value) <= 12);
        const ySel = selects.find(s => parseInt(s.value) > 100);
        if (mSel) { mSel.value = String(m + 1); mSel.dispatchEvent(new Event('change', { bubbles: true })); }
        if (ySel) { ySel.value = String(y);     ySel.dispatchEvent(new Event('change', { bubbles: true })); }
      }, tMonth, tYear);
    } else {
      const goNext = diff > 0;
      await page.evaluate((goNext) => {
        const cal = document.querySelector('ngb-datepicker');
        if (!cal) return;
        const btns = [...cal.querySelectorAll('button.ngb-dp-arrow-btn')];
        const btn = goNext ? btns[btns.length - 1] : btns[0];
        if (btn) btn.click();
      }, goNext);
    }
    await page.waitForTimeout(500);
  }
  console.warn('[educadf.pap] calendario popup: nao conseguiu clicar no dia ' + tDay + '/' + (tMonth+1) + '/' + tYear);
  return false;
}

// ⚠️  preencherDatePicker() REMOVIDA — digitação via teclado não atualiza o modelo Angular.
// Usar exclusivamente: navegarCalendarioEClicarDia(page, dataStr)

// ============================================================================
// HELPER: Seleciona opção em ng-select DENTRO DO MODAL
// Utilizado para o campo "Tipo" que é um ng-select no modal
// ============================================================================
async function selecionarTipoNoModal(page, valor) {
  if (!valor) return false;
  console.log(`[educadf.pap] Tipo: "${valor}"`);

  const normTipo = (s) => String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().trim();
  const valorNorm = normTipo(valor);

  try {
    // Localiza ng-select especificamente dentro de ngb-modal-window (evitando colidir com ngb-offcanvas-panel[role="dialog"])
    const modalNgSelect = page.locator('ngb-modal-window ng-select, .modal.show ng-select').first();
    if ((await modalNgSelect.count()) === 0) {
      const nativeSelect = page.locator('ngb-modal-window select, .modal.show select').first();
      if ((await nativeSelect.count()) > 0) {
        await nativeSelect.selectOption({ label: valor });
        return true;
      }
      return false;
    }

    await modalNgSelect.click();
    await page.waitForSelector('.ng-dropdown-panel .ng-option:not(.ng-option-disabled)', { timeout: 5000 }).catch(() => null);
    await page.waitForTimeout(400);

    const tentarClicarOpcao = async () => {
      const opts = page.locator('.ng-dropdown-panel .ng-option:not(.ng-option-disabled)');
      const n = await opts.count();
      for (let i = 0; i < n; i++) {
        const t = (await opts.nth(i).textContent()) || '';
        const tNorm = normTipo(t);
        if (tNorm === valorNorm || tNorm.includes(valorNorm) || valorNorm.includes(tNorm)) {
          await opts.nth(i).click();
          await page.waitForTimeout(500);
          console.log(`[educadf.pap] ✅ Tipo "${valor}" -> "${t.trim()}" selecionado`);
          return true;
        }
      }
      return false;
    };

    // 1. Tenta nas opções já abertas ANTES de digitar (evita esvaziar o dropdown se o nome for diferente)
    if (await tentarClicarOpcao()) return true;

    // 2. Digita para filtrar
    const inp = modalNgSelect.locator('input').first();
    if ((await inp.count()) > 0) {
      await inp.fill(valor.substring(0, 20)).catch(() => {});
      await page.waitForTimeout(800);
      if (await tentarClicarOpcao()) return true;
      // Limpa o filtro para restaurar todas as opções antes do fallback
      await inp.fill('').catch(() => {});
      await page.waitForTimeout(500);
    }

    // 3. Fallback seguro: clica na primeira opção válida para NUNCA deixar o campo obrigatório Tipo vazio (drop-is-invalid)
    const optsFallback = page.locator('.ng-dropdown-panel .ng-option:not(.ng-option-disabled)');
    if ((await optsFallback.count()) > 0) {
      const firstText = (await optsFallback.first().textContent()) || '';
      await optsFallback.first().click();
      await page.waitForTimeout(500);
      console.warn(`[educadf.pap] Tipo "${valor}" não encontrado exato, selecionou fallback: "${firstText.trim()}"`);
      return true;
    }

    return false;
  } catch (err) {
    console.warn(`[educadf.pap] Tipo seleção falhou: ${err.message}`);
    return false;
  }
}

// ============================================================================
// EXPORTAÇÃO PRINCIPAL
// ============================================================================

/**
 * Exporta a estrutura do PAP (item de Avaliação Bimestral) para o EDUCADF.
 *
 * @param {import('./educadf.browser.js').EducaDFBrowser} session
 * @param {Object} credentials - { login, senha, perfil }
 * @param {Object} plano       - Dados do plano EDUCA.MELHOR
 */
export async function exportarPAPEducaDF(session, credentials, plano) {
  const page = session.page;
  const startedAt = Date.now();

  if (!page) return { ok: false, message: 'Sessão do browser não está ativa.', durationMs: 0 };

  const item = plano.item;   // retrocompatibilidade com chamadas antigas
  // ── Normaliza: suporta tanto plano.item (singular, legado) quanto plano.itens (array) ──
  const itensParaExportar = Array.isArray(plano.itens) && plano.itens.length > 0
    ? plano.itens
    : item
      ? [item]
      : [];

  if (itensParaExportar.length === 0) {
    return { ok: false, message: 'Nenhum item de avaliação no plano.', durationMs: 0 };
  }

  try {
    // ══════════════════════════════════════════════════════════════════════
    // PASSO 1: Login
    // ══════════════════════════════════════════════════════════════════════
    console.log('[educadf.pap] 1/7 Login...');
    const loginResult = await loginEducaDF(session, credentials);
    if (!loginResult.ok) {
      return { ok: false, message: `Falha no login: ${loginResult.message}`, durationMs: Date.now() - startedAt, errorCode: loginResult.errorCode };
    }
    if (loginResult.usedCpfFallback && loginResult.usedLogin && typeof credentials?.onCpfFallbackSuccess === 'function') {
      await Promise.resolve(credentials.onCpfFallbackSuccess(loginResult.usedLogin)).catch(() => {});
    }
    await session.screenshot('pap_01_pos_login');
    await removerBackdrops(page);
    await session.delay(TIMING.postLoginDelay);

    // ══════════════════════════════════════════════════════════════════════
    // PASSO 2+3: Navega direto para o Calendário do Diário de Classe via URL.
    // A sidebar Angular tem itens colapsados/submenus que causam timeout.
    // Navegar direto via URL é determinístico e evita depender da sidebar.
    // ══════════════════════════════════════════════════════════════════════
    console.log('[educadf.pap] 2/7 Navegando direto para Diário de Classe → Calendário...');
    await session.navigateTo('https://educadf.se.df.gov.br/diario_classe/modulos/calendario');
    await session.delay(TIMING.navigationDelay);

    if (page.url().includes('/auth')) {
      return {
        ok: false,
        message: 'Falha no login do EDUCADF: sessão redirecionada para a tela de autenticação. Verifique sua Matrícula SEEDF ou CPF (não utilize e-mail) e sua senha em Agente EDUCA > Configurações.',
        durationMs: Date.now() - startedAt,
        errorCode: 'INVALID_CREDENTIALS',
      };
    }

    // ── ANTES de removerBackdrops: captura erro visível no portal (modal de erro, HTTP 5xx etc) ──
    // Após removerBackdrops o modal é dismissado e a detecção falha
    const erroPortalDetectado = await detectarErroPortalEducaDF(page);
    await removerBackdrops(page);
    await session.screenshot('pap_02_calendario');

    // Lança imediatamente se o portal indicou erro ao carregar o calendário
    if (erroPortalDetectado.erro) {
      throw Object.assign(
        new Error(`EDUCADF está apresentando problemas técnicos: ${erroPortalDetectado.mensagem}. Tente novamente em alguns minutos.`),
        { errorCode: 'PORTAL_INDISPONIVEL' }
      );
    }

    // ══════════════════════════════════════════════════════════════════════
    // PASSO 4: Filtros — detecta novo design (lombada) ou fallback para ng-select
    // NOVO (2026): button.dc-lombada-botao em barra horizontal
    // ANTIGO: ng-select em sidebar lateral
    // Ano (2026) e Regional já pré-selecionados pelo portal.
    // Preencher: Turma/Agrupamento + Professor + Componente
    // IMPORTANTE: Componente deve usar o nome do EDUCADF (mapeado da disciplina)
    // ══════════════════════════════════════════════════════════════════════
    const componenteEducaDF = mapearDisciplina(plano.disciplina, plano.disciplinaOficial);
    const turmaEducaDF      = plano.turmaOficial || mapearTurma(plano.turmas);
    const candidatosTurma   = gerarCandidatosTurma(plano);
    console.log(`[educadf.pap] 4/7 Aplicando filtros — Turma: ${plano.turmas} → candidatos=${JSON.stringify(candidatosTurma)} | Componente: ${plano.disciplina} → "${componenteEducaDF}"`);

    // ── Detecta qual design de filtro está ativo ────────────────────────
    const isLombada = await aguardarBarraFiltros(page, session, 'educadf.pap');

    let estadoFiltroCompPAP = { existiaFiltro: false, confirmado: false };

    if (isLombada) {
      // ══════════════════════════════════════════════════════════════════
      // NOVO DESIGN (2026): barra de filtros horizontal com lombada
      // ══════════════════════════════════════════════════════════════════
      console.log('[educadf.pap] ✅ Nova barra de filtros (dc-lombada) detectada');

      // ── Unidade Escolar (se o professor atuar em mais de uma escola ou estiver "Escolher") ──
      const candidatosEscola = [plano.escola?.nomeOficial, plano.escola?.nomeBusca].map(s => String(s || '').trim()).filter(Boolean);
      if (candidatosEscola.length > 0) {
        await selecionarLombada(page, 'Unidade escolar', candidatosEscola, 8000).catch(() => {});
        await page.waitForTimeout(500);
      }

      // ── Turma (OBRIGATÓRIO — testa todos os candidatos em uma única sessão) ──
      const turmaOk = await selecionarLombada(page, 'Turma', candidatosTurma, 10000, turmasCorrespondemEducaDF);
      if (!turmaOk) {
        const diagLombada = await page.evaluate(() => ({
          semDados: !!window.__educaDFSemDados,
          opcoes: window.__ultimasOpcoesLombada?.['Turma'] || [],
        })).catch(() => ({ semDados: false, opcoes: [] }));

        if (erroPortalDetectado?.erro || diagLombada.semDados) {
          const detalhe = erroPortalDetectado?.mensagem || 'dropdown retornou sem dados';
          throw Object.assign(
            new Error(`EDUCADF não carregou as turmas disponíveis (${detalhe}). O portal está com instabilidade. Tente novamente em alguns minutos.`),
            { errorCode: 'PORTAL_INDISPONIVEL' }
          );
        }
        const sufixoOpcoes = diagLombada.opcoes.length > 0
          ? ` (Turmas visíveis no EDUCADF: ${diagLombada.opcoes.slice(0, 15).join(', ')})`
          : '';
        throw new Error(`Filtro Turma não encontrado para "${plano.turmas}"${sufixoOpcoes}. Verifique se a turma está cadastrada no EDUCADF para este bimestre.`);
      }
      await page.waitForTimeout(800);

      // ── Professor (frequentemente auto-preenchido pelo login) ─────────
      if (plano.professorNome) {
        const profOk = await selecionarLombada(page, 'Professor', plano.professorNome, 8000, nomesCorrespondem);
        if (!profOk) {
          const resolvido = await validarProfessorNaTurma(page, plano, 'educadf.pap', candidatosTurma);
          if (!resolvido) console.warn('[educadf.pap] ⚠️  Lombada Professor não encontrada — continuando');
        }
        await page.waitForTimeout(800);
      }

      // ── Componente Curricular (OBRIGATÓRIO / FAIL-CLOSED quando filtro existir) ──
      if (componenteEducaDF) {
        estadoFiltroCompPAP = await selecionarComponenteObrigatorio(
          page,
          plano,
          componenteEducaDF,
          candidatosTurma,
          true,
          erroPortalDetectado,
          'educadf.pap'
        );
      }

    } else {
      // ══════════════════════════════════════════════════════════════════
      // DESIGN ANTIGO (fallback): ng-select em sidebar lateral
      // ══════════════════════════════════════════════════════════════════
      console.warn('[educadf.pap] Lombada não detectada — usando ng-select (design antigo)');

      // ── Aguarda os ng-selects da página carregarem (até 15s) ──────────
      await page.waitForSelector('ng-select', { timeout: 15000 }).catch(() =>
        console.warn('[educadf.pap] ng-select não apareceu em 15s — tentando assim mesmo...')
      );
      await page.waitForTimeout(1000);

      // ── Unidade Escolar (OBRIGATÓRIO se campo existir) ─────────────────
      const placeholdersUnidade = ['Unidade Escolar', 'Escola', 'Unidade de Ensino', 'Selecione a Unidade'];
      for (const ph of placeholdersUnidade) {
        const ngUnidade = page.locator(`ng-select[placeholder="${ph}"]`);
        if ((await ngUnidade.count()) === 0) continue;
        console.log(`[educadf.pap] Filtro Unidade Escolar encontrado: "${ph}"`);

        const termoBusca = plano.escola?.nomeBusca;
        const nomeEsperado = plano.escola?.nomeOficial;
        if (!termoBusca) {
          throw Object.assign(
            new Error('Configuração da escola não fornecida. Acesse as Configurações do Agente e preencha o nome da escola no EDUCADF.'),
            { errorCode: 'CONFIG_ESCOLA_AUSENTE' }
          );
        }

        const normUE = (s) => String(s).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const targetUE = normUE(nomeEsperado);

        const alreadySelectedUE = await ngUnidade.locator('.ng-value-label').textContent().catch(() => '');
        if (alreadySelectedUE && (normUE(alreadySelectedUE).includes(targetUE) || targetUE.includes(normUE(alreadySelectedUE).trim()))) {
          console.log(`[educadf.pap] ⚡ Unidade Escolar já estava pré-selecionada: "${alreadySelectedUE.trim()}"`);
          break;
        }

        await ngUnidade.click();
        await page.waitForTimeout(500);
        const inputUE = ngUnidade.locator("input[type='text']").first();
        if ((await inputUE.count()) > 0) {
          await inputUE.fill(termoBusca);
        } else {
          await page.keyboard.type(termoBusca, { delay: 30 });
        }
        await page.waitForTimeout(1500);

        const opcoesUE = page.locator('.ng-dropdown-panel .ng-option');
        const countUE = await opcoesUE.count();
        let unidadeOk = false;

        for (let i = 0; i < countUE; i++) {
          const txt = (await opcoesUE.nth(i).textContent()) || '';
          if (normUE(txt).includes(targetUE) || targetUE.includes(normUE(txt).trim())) {
            await opcoesUE.nth(i).click();
            unidadeOk = true;
            console.log(`[educadf.pap] ✅ Unidade Escolar selecionada: "${txt.trim().substring(0, 60)}"`);
            break;
          }
        }

        if (!unidadeOk && countUE > 0) {
          await opcoesUE.first().click();
          const txtFb = (await opcoesUE.first().textContent().catch(() => '')) || '';
          console.warn(`[educadf.pap] ⚠️  Match exato não encontrado. Selecionou: "${txtFb.trim().substring(0, 60)}"`);
          unidadeOk = true;
        }

        if (!unidadeOk) {
          await page.keyboard.press('Escape');
          console.warn('[educadf.pap] ⚠️  Nenhuma opção de Unidade Escolar — tentando continuar...');
        }

        await page.waitForTimeout(1500);
        break;
      }

      // ── Turma (OBRIGATÓRIO) ──────────────────────────────────────────
      const placeholdersTurma = ['Turma/Agrupamento', 'Turma', 'Agrupamento', 'Selecione a Turma'];
      let turmaOk = false;
      for (const ph of placeholdersTurma) {
        const exists = (await page.locator(`ng-select[placeholder="${ph}"]`).count()) > 0;
        if (exists) {
          console.log(`[educadf.pap] Filtro Turma encontrado com placeholder: "${ph}"`);
          turmaOk = await selecionarNgSelect(page, ph, turmaEducaDF);
          if (!turmaOk) {
            console.warn(`[educadf.pap] Formato EDUCADF "${turmaEducaDF}" não encontrado — tentando original "${plano.turmas}"`);
            turmaOk = await selecionarNgSelect(page, ph, plano.turmas);
          }
          if (turmaOk) break;
        }
      }
      if (!turmaOk) {
        const semDadosPortal = await page.evaluate(() => !!window.__educaDFSemDados).catch(() => false);
        if (erroPortalDetectado?.erro || semDadosPortal) {
          const detalhe = erroPortalDetectado?.mensagem || 'dropdown retornou sem dados';
          throw Object.assign(
            new Error(`EDUCADF não carregou as turmas disponíveis (${detalhe}). O portal está com instabilidade. Tente novamente em alguns minutos.`),
            { errorCode: 'PORTAL_INDISPONIVEL' }
          );
        }
        throw new Error(`Filtro Turma não encontrado para "${plano.turmas}". Verifique se a turma está cadastrada no EDUCADF para este bimestre.`);
      }
      await page.waitForTimeout(800);

      // ── Professor ────────────────────────────────────────────────────
      if (plano.professorNome) {
        const placeholdersProfessor = ['Professor', 'Docente', 'Selecione o Professor', 'Professor/Docente'];
        let profOk = false;
        for (const ph of placeholdersProfessor) {
          const exists = (await page.locator(`ng-select[placeholder="${ph}"]`).count()) > 0;
          if (exists) {
            console.log(`[educadf.pap] Filtro Professor encontrado com placeholder: "${ph}"`);
            profOk = await selecionarNgSelect(page, ph, plano.professorNome, 8000, nomesCorrespondem);
            if (profOk) break;
          }
        }
        if (!profOk) {
          console.warn('[educadf.pap] ⚠️  ng-select Professor não encontrado — continuando sem filtrar professor');
        }
      }
      await page.waitForTimeout(800);

      // ── Componente (OBRIGATÓRIO / FAIL-CLOSED quando filtro existir) ──
      if (componenteEducaDF) {
        estadoFiltroCompPAP = await selecionarComponenteObrigatorio(
          page,
          plano,
          componenteEducaDF,
          candidatosTurma,
          false,
          erroPortalDetectado,
          'educadf.pap'
        );
      }
    } // fim else (design antigo)

    await session.screenshot('pap_04_filtros');




    // ══════════════════════════════════════════════════════════════════════
    // PASSO 7: Clicar em Filtrar
    // ══════════════════════════════════════════════════════════════════════
    console.log('[educadf.pap] 7/16 Clicando em Filtrar...');
    try {
      // NOVO DESIGN: botão dentro de <app-button-filtrar> ou button.dc-lombada-filtrar; fallback para seletor antigo
      await page.locator("button.dc-lombada-filtrar, app-button-filtrar button, button.btn-primary:has-text('Filtrar'), button:has-text('Filtrar')").first().click({ timeout: 8000 });
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() =>
        console.warn('[educadf.pap] domcontentloaded timeout após Filtrar — continuando...')
      );
    } catch (filtrarErr) {
      console.warn(`[educadf.pap] Botão Filtrar não encontrado ou falhou: ${filtrarErr.message}`);
    }
    await page.waitForTimeout(1000);
    await removerBackdrops(page);

    // ══════════════════════════════════════════════════════════════════════
    // Após Filtrar, aguarda os eventos do calendário renderizarem.
    // CRÍTICO: O EDUCADF tem itens de LEGENDA com classe 'external-event fc-event'
    // ('Data Futura', 'Pendente', etc.) que NÃO são eventos reais do calendário.
    // Clicar neles não abre o diário. Devemos EXCLUIR external-event.
    // ══════════════════════════════════════════════════════════════════════

    // Seletores que buscam eventos DENTRO do grid do calendário
    // e EXCLUEM itens de legenda (external-event)
    const FC_SELETORES = [
      '.fc-daygrid-event',
      '.fc-daygrid-event-harness .fc-event',
      '.fc-daygrid-body .fc-event',
      '.fc-view .fc-event',
      '.fc-scroller .fc-event',
      '.fc-view-harness .fc-event',
      'td.fc-daygrid-day .fc-event',
      '.fc-timegrid-event',
      '.fc-day-grid-event',
      '.fc-time-grid-event',
    ];
    // Seletor para waitForSelector — exclui external-event da legenda
    const fcEventSelector = '.fc-event:not(.external-event), .fc-daygrid-event, .fc-timegrid-event';

    console.log('[educadf.pap] Aguardando eventos renderizarem no mês inicial do calendário (até 8s)...');

    try {
      await page.waitForSelector(fcEventSelector, { timeout: 8000 });
      console.log('[educadf.pap] ✅ Eventos detectados no mês inicial do calendário.');
    } catch {
      console.warn('[educadf.pap] ⚠️  Nenhum evento visível no mês inicial após 8s (normal para turmas de outro semestre/bimestre).');
    }

    // Diagnóstico amplo via JS: conta TODOS os elementos com classe fc-event*
    const diagFC = await page.evaluate((seletores) => {
      const resultados = {};
      let totalGlobal = 0;
      for (const sel of seletores) {
        try {
          const els = [...document.querySelectorAll(sel)];
          resultados[sel] = els.length;
          totalGlobal += els.length;
        } catch { resultados[sel] = -1; }
      }
      const byClass = [...document.querySelectorAll('*')].filter(el => {
        const cls = el.className || '';
        return typeof cls === 'string' && cls.includes('fc-event') && !cls.includes('external-event');
      });
      resultados['byClass[fc-event]'] = byClass.length;
      const amostras = byClass.slice(0, 4).map(el => ({
        tag: el.tagName,
        cls: el.className.substring(0, 60),
        txt: (el.textContent || '').trim().substring(0, 60),
      }));
      return { totalGlobal, resultados, amostras };
    }, FC_SELETORES);

    console.log(`[educadf.pap] Diagnóstico FC (mês inicial): total=${diagFC.totalGlobal} | por selector: ${JSON.stringify(diagFC.resultados)}`);
    if (diagFC.amostras.length) {
      console.log(`[educadf.pap] Amostras: ${JSON.stringify(diagFC.amostras)}`);
    }

    await session.screenshot('pap_04b_pos_filtrar');

    if (diagFC.totalGlobal === 0) {
      console.warn(
        `[educadf.pap] ⚠️ Nenhum evento no mês atual do calendário para "${plano.turmas}" — ` +
        `prosseguindo para PASSO 7.5 (navegação para os meses do bimestre/plano)...`
      );
    } else {
      console.log(`[educadf.pap] ✅ ${diagFC.totalGlobal} evento(s) no mês inicial. Prosseguindo para PASSO 7.5...`);
    }


    // ══════════════════════════════════════════════════════════════════════
    // PASSO 7.5: NAVEGAR O CALENDÁRIO PARA UM MÊS DO BIMESTRE CORRETO
    // ══════════════════════════════════════════════════════════════════════
    const bimNumPAP = String(plano.bimestre || '').replace(/\D/g, '');
    if (!bimNumPAP) {
      return { ok: false, message: `Bimestre inválido no plano: "${plano.bimestre}".`, durationMs: 0 };
    }

    const calendarioMap = plano.calendarioMap || {
      bimestral: { '1': 3, '2': 5, '3': 8, '4': 10 },
      semestral: { '1': 4, '2': 6, '3': 9, '4': 11 }
    };
    const regimeTurma = plano.regimeTurma || 'anual';
    const mapaRegime = (regimeTurma === 'semestral') ? calendarioMap.semestral : calendarioMap.bimestral;
    const mesAlvo = mapaRegime?.[String(bimNumPAP)] || calendarioMap.bimestral?.[String(bimNumPAP)] || null;

    const MESES_CANDIDATOS_BIMESTRE = {
      '1': [3, 2, 4],
      '2': [5, 6, 7, 4],
      '3': [8, 9, 7, 10],
      '4': [10, 11, 12, 9],
    };
    const MESES_CANDIDATOS_SEMESTRE = {
      '1': [4, 3, 5, 2, 6],
      '2': [6, 5, 7, 4, 9, 8, 10, 11],
      '3': [9, 8, 10, 7, 11],
      '4': [10, 11, 12, 9],
    };

    const candidatosBase = (regimeTurma === 'semestral')
      ? (MESES_CANDIDATOS_SEMESTRE[bimNumPAP] || [mesAlvo].filter(Boolean))
      : (MESES_CANDIDATOS_BIMESTRE[bimNumPAP] || [mesAlvo].filter(Boolean));

    const mesesParaTentar = calcularMesesGovernancaParaCalendario(plano, mesAlvo, candidatosBase);
    const govBimLog = plano?.governanca?.periodoBimestre
      ? `${plano.governanca.periodoBimestre.dataInicio}..${plano.governanca.periodoBimestre.dataFim}`
      : 'sem-governanca';
    console.log(
      `[educadf.pap] 7.5 Meses candidatos para "${plano.turmas}" (${plano.bimestre}, regime=${regimeTurma}, ` +
      `gov=${govBimLog}): ${JSON.stringify(mesesParaTentar)}`
    );

    let eventoClicado = false;

    for (const mesTentativa of mesesParaTentar) {
      console.log(`[educadf.pap] 7.5/16 Navegando calendário para mês ${mesTentativa} (bimestre ${bimNumPAP}º)...`);

      // Descobre o mês atualmente exibido no calendário e navega até mesTentativa
      for (let navTent = 0; navTent < 12; navTent++) {
        const mesAtualFC = await page.evaluate(() => {
          const titleEl = document.querySelector('.fc-toolbar-title, .fc-center h2, .fc-toolbar h2');
          if (!titleEl) return null;
          const txt = (titleEl.textContent || '').toLowerCase().trim();
          const meses = {
            'janeiro': 1, 'fevereiro': 2, 'março': 3, 'marco': 3, 'abril': 4,
            'maio': 5, 'junho': 6, 'julho': 7, 'agosto': 8,
            'setembro': 9, 'outubro': 10, 'novembro': 11, 'dezembro': 12,
          };
          for (const [nome, num] of Object.entries(meses)) {
            if (txt.includes(nome)) return num;
          }
          return null;
        });

        if (mesAtualFC === mesTentativa) {
          console.log(`[educadf.pap] ✅ 7.5 Calendário no mês alvo (${mesTentativa}).`);
          break;
        }

        if (mesAtualFC === null) {
          console.warn('[educadf.pap] ⚠️ 7.5 Não foi possível detectar o mês do calendário.');
          break;
        }

        const direction = mesAtualFC > mesTentativa ? 'prev' : 'next';
        const btnSelector = direction === 'prev'
          ? '.fc-prev-button, .fc-toolbar button[aria-label="prev"], button.fc-prev-button'
          : '.fc-next-button, .fc-toolbar button[aria-label="next"], button.fc-next-button';

        const navClicked = await page.evaluate((sel) => {
          const btn = document.querySelector(sel);
          if (btn) { btn.click(); return true; }
          return false;
        }, btnSelector);

        if (!navClicked) {
          console.warn(`[educadf.pap] ⚠️ 7.5 Botão "${direction}" não encontrado.`);
          break;
        }

        await session.delay(800);
        try {
          await page.waitForSelector(fcEventSelector, { timeout: 3000 });
        } catch {}
      }

      await session.delay(500);
      await removerBackdrops(page);

      // PASSO 8: Clicar em evento do calendário no mês (priorizando Turma + Componente canônico sem colisão por substring)
      const normCalP = s => String(s || '').toUpperCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
      const turmaTknsListP = candidatosTurma.map(c => normCalP(c).split(' ').filter(t => t.length > 0)).filter(arr => arr.length > 0);

      const matchCompP = (txt) => textoContemComponenteEducaDF(txt, componenteEducaDF);
      const temOutroCompP = (txt) => Boolean(identificarOutroComponenteNoTexto(txt, componenteEducaDF));
      const okSoTurmaP = (txt) => {
        const n = normCalP(txt);
        return turmaTknsListP.some(tkns => tkns.every(t => n.includes(t)));
      };
      const okTurmaCompP = (txt) => okSoTurmaP(txt) && matchCompP(txt);

      const fcEvsP = page.locator('a.fc-event:not(.external-event), .fc-event:not(.external-event) a, .fc-daygrid-event:not(.external-event)');
      const totalEvsP = await fcEvsP.count().catch(() => 0);

      // Tentativa 1A: Evento com Turma + Componente exato/canônico (e data dentro do bimestre da Governança)
      for (let i = 0; i < totalEvsP && !eventoClicado; i++) {
        const ev  = fcEvsP.nth(i);
        const txt = (await ev.textContent().catch(() => '')) || '';
        if (!okTurmaCompP(txt)) continue;
        const evDate = await ev.evaluate(el => el.closest('[data-date]')?.getAttribute('data-date') || '').catch(() => '');
        if (!verificarDataEventoNoBimestre(evDate, plano, mesTentativa)) continue;
        try {
          await ev.scrollIntoViewIfNeeded().catch(() => {});
          await aguardarSemOverlay(page, 'pre-click-evento');
          await ev.click({ timeout: 5000 });
          eventoClicado = true;
          console.log(`[educadf.pap] ✅ Evento [turma+comp] clicado (mês ${mesTentativa}, data=${evDate || 'n/a'}): "${txt.trim().substring(0, 60)}"`);
        } catch {}
      }

      // Tentativa 1B: Evento com Componente canônico OU Turma (NUNCA clicando em evento que mencione outro componente distinto!)
      if (!eventoClicado) {
        for (let i = 0; i < totalEvsP && !eventoClicado; i++) {
          const ev  = fcEvsP.nth(i);
          const txt = (await ev.textContent().catch(() => '')) || '';
          if (temOutroCompP(txt) && !matchCompP(txt)) continue;
          if (!matchCompP(txt) && !okSoTurmaP(txt)) continue;
          const evDate = await ev.evaluate(el => el.closest('[data-date]')?.getAttribute('data-date') || '').catch(() => '');
          if (!verificarDataEventoNoBimestre(evDate, plano, mesTentativa)) continue;
          try {
            await ev.scrollIntoViewIfNeeded().catch(() => {});
            await aguardarSemOverlay(page, 'pre-click-evento');
            await ev.click({ timeout: 5000 });
            eventoClicado = true;
            console.log(`[educadf.pap] ✅ Evento [comp/turma sem conflito] clicado (mês ${mesTentativa}, data=${evDate || 'n/a'}): "${txt.trim().substring(0, 60)}"`);
          } catch {}
        }
      }

      // Tentativa 2: Playwright — primeiro fc-event real dentro do bimestre que NÃO mencione outro componente distinto
      for (const sel of FC_SELETORES) {
        if (eventoClicado) break;
        try {
          const locAll = page.locator(sel);
          const countSel = await locAll.count().catch(() => 0);
          for (let k = 0; k < countSel && !eventoClicado; k++) {
            const loc = locAll.nth(k);
            const txt = (await loc.textContent().catch(() => '')) || '';
            if (temOutroCompP(txt) && !matchCompP(txt)) continue;
            const evDate = await loc.evaluate(el => el.closest('[data-date]')?.getAttribute('data-date') || '').catch(() => '');
            if (!verificarDataEventoNoBimestre(evDate, plano, mesTentativa)) continue;
            await loc.scrollIntoViewIfNeeded().catch(() => {});
            await aguardarSemOverlay(page, 'pre-click-evento');
            await loc.click({ timeout: 5000 });
            eventoClicado = true;
            console.log(`[educadf.pap] ✅ Evento clicado via "${sel}" (mês ${mesTentativa}, data=${evDate || 'n/a'}): "${txt.substring(0, 60)}"`);
          }
        } catch (err) {}
      }

      // Estratégia 3: JS fallback — somente quando o filtro de Componente já está confirmado (ou não existe na etapa)
      if (!eventoClicado && (!estadoFiltroCompPAP.existiaFiltro || estadoFiltroCompPAP.confirmado)) {
        const periodoBimGov = plano?.governanca?.periodoBimestre || null;
        const jsCandidates = await page.evaluate(({ periodoBim, mesAtual }) => {
          const mesIni = periodoBim?.dataInicio ? parseInt(periodoBim.dataInicio.slice(5, 7), 10) : 0;
          const mesFim = periodoBim?.dataFim ? parseInt(periodoBim.dataFim.slice(5, 7), 10) : 0;
          const filtrarData = !!(periodoBim?.dataInicio && periodoBim?.dataFim && mesAtual >= mesIni && mesAtual <= mesFim);

          return [...document.querySelectorAll('[class*="fc-event"]')].map((el, idx) => {
            const cls = el.className || '';
            if (typeof cls !== 'string' || !cls.includes('fc-event') || cls.includes('external-event') || el.offsetParent === null) {
              return null;
            }
            const dt = el.closest('[data-date]')?.getAttribute('data-date') || '';
            if (filtrarData && /^\d{4}-\d{2}-\d{2}$/.test(dt) && (dt < periodoBim.dataInicio || dt > periodoBim.dataFim)) {
              return null;
            }
            el.setAttribute('data-fc-cand-idx', String(idx));
            return { idx, txt: (el.textContent || '').trim(), dt };
          }).filter(Boolean);
        }, { periodoBim: periodoBimGov, mesAtual: mesTentativa }).catch(() => []);

        const escolhidoJs = jsCandidates.find(c => !(temOutroCompP(c.txt) && !matchCompP(c.txt)));
        if (escolhidoJs) {
          const clickedOk = await page.evaluate((idx) => {
            const el = document.querySelector(`[data-fc-cand-idx="${idx}"]`);
            if (!el) return false;
            el.scrollIntoView({ block: 'center' });
            el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            return true;
          }, escolhidoJs.idx).catch(() => false);
          if (clickedOk) {
            eventoClicado = true;
            console.log(`[educadf.pap] ✅ Evento clicado via JS (mês ${mesTentativa}, data=${escolhidoJs.dt || 'n/a'}): "${escolhidoJs.txt.substring(0, 60)}"`);
            await page.waitForTimeout(1000);
          }
        }
      }

      if (eventoClicado) {
        await session.screenshot('pap_04c_calendario_clicado');
        break;
      } else {
        console.warn(`[educadf.pap] ⚠️ Nenhum evento clicável no mês ${mesTentativa} para "${plano.turmas}". Tentando próximo mês...`);
      }
    }

    if (!eventoClicado) {
      throw new Error(
        `Nao foi possivel clicar em nenhum evento do calendario para a turma "${plano.turmas}". ` +
        `O calendário foi carregado corretamente — verifique se há aulas cadastradas para este componente no ${bimNumPAP}º Bimestre. ` +
        `Se o problema persistir, o portal EDUCADF pode estar lento.`
      );
    }

    // Aguarda o diário carregar (exibe abas no topo) e valida FAIL-CLOSED o componente do diário aberto
    await session.delay(TIMING.navigationDelay);
    await session.screenshot('pap_05_diario_aula');
    await validarDiarioAbertoFailClosed(page, session, plano, componenteEducaDF, estadoFiltroCompPAP, 'educadf.pap');

    // ══════════════════════════════════════════════════════════════════════
    // PASSO 9: Clicar na aba "Registro de Procedimentos Avaliativos"
    // (botões de bimestre SÓ aparecem DENTRO desta aba)
    // ══════════════════════════════════════════════════════════════════════
    console.log('[educadf.pap] 9/16 Clicando na aba "Registro de Procedimentos Avaliativos"...');
    await removerBackdrops(page);
    await aguardarSemOverlay(page, 'pre-aba-procedimentos');

    // mouse.click(x,y) para garantir que Angular processe o clique
    const abaProcCoords = await page.evaluate(() => {
      const el = [...document.querySelectorAll('a, [role="tab"]')].find(l => {
        const t = (l.textContent || '').toLowerCase();
        return t.includes('procedimento') && t.includes('avaliativo');
      });
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const rect = el.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, txt: el.textContent?.trim() };
    });

    if (abaProcCoords) {
      await page.mouse.click(abaProcCoords.x, abaProcCoords.y);
      console.log(`[educadf.pap] ✅ Aba clicada via mouse.click: "${(abaProcCoords.txt || '').substring(0, 45)}"`);
    } else {
      console.warn('[educadf.pap] ⚠️ Aba Procedimentos não encontrada');
    }

    await session.delay(TIMING.navigationDelay);
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await session.delay(2000);
    await session.screenshot('pap_06_procedimentos_avaliativos');

    // ══════════════════════════════════════════════════════════════════════
    // PASSO 10: Selecionar o bimestre correto (dentro de Procedimentos)
    // ══════════════════════════════════════════════════════════════════════
    console.log(`[educadf.pap] 10/16 Selecionando ${bimNumPAP}º Bimestre...`);

    const bimSelector = `button:has-text("Bimestre"), a:has-text("Bimestre"), [role="tab"]:has-text("Bimestre")`;
    await page.waitForSelector(bimSelector, { timeout: 30000 })
      .catch(() => console.warn('[educadf.pap] ⚠️ Timeout aguardando tabs de bimestre'));
    await removerBackdrops(page);
    await session.delay(800);

    let botaoBimestreClicado = false;
    let bimNumEfetivoPAP = bimNumPAP;
    let tabsNuncaApareceram = true;
    let semAbasBimestre = false;
    for (let tentativa = 1; tentativa <= 6 && !botaoBimestreClicado; tentativa++) {
      console.log(`[educadf.pap] 10a Tentativa ${tentativa}/6...`);

      const tabInfo = await page.evaluate((num) => {
        const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/\u00ba/g, 'o').replace(/\u00b0/g, 'o')
          .toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
        const tabs = [...document.querySelectorAll('.nav-link, .nav-item a, [role="tab"]')]
          .filter(el => norm(el.textContent || '').includes('BIMESTRE') && (el.textContent || '').trim().length < 30);
        if (!tabs.length) return null;
        let numUsado = String(num);
        let tabAlvo = tabs.find(el => norm(el.textContent || '').includes(`${numUsado}O BIMESTRE`));
        // Em turmas semestrais no 2º semestre, o EDUCADF pode exibir apenas [1º Bimestre, 2º Bimestre]
        if (!tabAlvo && tabs.length === 2 && (numUsado === '3' || numUsado === '4')) {
          numUsado = numUsado === '3' ? '1' : '2';
          tabAlvo = tabs.find(el => norm(el.textContent || '').includes(`${numUsado}O BIMESTRE`));
        }
        if (!tabAlvo) return { error: 'não encontrado' };
        const jaAtivo = tabAlvo.classList.contains('active') || tabAlvo.getAttribute('aria-selected') === 'true';
        tabAlvo.scrollIntoView({ block: 'center' });
        const rect = tabAlvo.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, txt: tabAlvo.textContent?.trim(), numUsado, jaAtivo };
      }, bimNumPAP).catch(() => null);

      if (!tabInfo || tabInfo.error) {
        // Diário de período único (ex.: Fundamental noturno da POMPS): sem abas "Xº Bimestre",
        // mas a grade de procedimentos e o botão "Criar" já estão disponíveis → segue sem selecionar bimestre.
        if (!tabInfo && tentativa >= 2) {
          const periodoUnico = await page.evaluate(() => {
            const temCriar = [...document.querySelectorAll('button')].some(b => /criar procedimento/i.test(b.textContent || '') && b.offsetParent !== null);
            const procAtiva = [...document.querySelectorAll('a.nav-link, [role="tab"]')].some(l => /procedimentos avaliativos/i.test(l.textContent || '') && (l.classList.contains('active') || l.getAttribute('aria-selected') === 'true'));
            return temCriar && procAtiva;
          }).catch(() => false);
          if (periodoUnico) {
            console.log('[educadf.pap] ⚡ Diário sem abas de bimestre (período único) — prosseguindo direto na grade de procedimentos.');
            semAbasBimestre = true;
            botaoBimestreClicado = true;
            break;
          }
        }
        // Portal lento: a aba Procedimentos pode não ter renderizado as abas de bimestre — re-clica nela
        if (tentativa % 2 === 0) {
          await page.evaluate(() => {
            const el = [...document.querySelectorAll('a, [role="tab"]')].find(l => {
              const t = (l.textContent || '').toLowerCase();
              return t.includes('procedimento') && t.includes('avaliativo');
            });
            if (el) el.click();
          }).catch(() => {});
        }
        await session.delay(3000);
        continue;
      }
      tabsNuncaApareceram = false;
      bimNumEfetivoPAP = tabInfo.numUsado || bimNumPAP;

      if (tabInfo.jaAtivo) {
        botaoBimestreClicado = true;
        console.log(`[educadf.pap] ⚡ ${bimNumEfetivoPAP}º Bimestre já estava ativo`);
        break;
      }

      console.log(`[educadf.pap] 10a Tab "${tabInfo.txt}" em (${tabInfo.x.toFixed(0)}, ${tabInfo.y.toFixed(0)})`);
      await page.mouse.click(tabInfo.x, tabInfo.y);
      await session.delay(1500 + tentativa * 300);

      // Verifica se mudou
      const check = await page.evaluate(() => {
        const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/\u00ba/g, 'o').replace(/\u00b0/g, 'o').toUpperCase();
        const tabs = [...document.querySelectorAll('.nav-link, [role="tab"]')]
          .filter(el => norm(el.textContent || '').includes('BIMESTRE') && el.textContent.trim().length < 30);
        return tabs.map(t => ({ txt: t.textContent.trim(), active: t.classList.contains('active') || t.getAttribute('aria-selected') === 'true' }));
      }).catch(() => []);
      console.log(`[educadf.pap] 10a PÓS-clique: ${JSON.stringify(check)}`);

      const alvoOk = check.find(t => t.txt.includes(`${bimNumEfetivoPAP}º`) && t.active);
      const outroOk = check.find(t => !t.txt.includes(`${bimNumEfetivoPAP}º`) && t.active);
      if (alvoOk && !outroOk) {
        botaoBimestreClicado = true;
        console.log(`[educadf.pap] ✅ ${bimNumEfetivoPAP}º Bimestre CONFIRMADO`);
      }
    }

    if (!botaoBimestreClicado) {
      await session.screenshot('pap_10_bimestre_FALHA').catch(() => {});
      const diag = await diagnosticarAbasDiario(page);
      console.warn(`[educadf.pap] Diagnóstico do diário: ${JSON.stringify(diag)}`);
      if (diag.abasPeriodo.length > 0 || diag.diarioAberto) {
        // O diário abriu, mas não tem abas "Xº Bimestre" → estrutura diferente (ex.: EJA/semestral), NÃO é congestionamento
        return {
          ok: false,
          message: `ESTRUTURA_DIARIO: O Diário de "${diag.titulo || plano.turmas}" no EDUCADF não possui a aba "${bimNumPAP}º Bimestre". ` +
                   `Abas encontradas: ${diag.abasPeriodo.join(', ') || diag.abasTodas.slice(0, 12).join(', ') || 'nenhuma'}.`,
          errorCode: 'ESTRUTURA_DIARIO',
          durationMs: Date.now() - startedAt,
        };
      }
      return {
        ok: false,
        message: tabsNuncaApareceram
          ? `O EDUCADF não carregou as abas de bimestre do Diário (portal lento). Não foi possível selecionar ${bimNumPAP}º Bimestre.`
          : `Não foi possível selecionar ${bimNumPAP}º Bimestre. Abortando.`,
        errorCode: 'PORTAL_TIMEOUT',
        durationMs: Date.now() - startedAt,
      };
    }

    // Diário do bimestre fechado no EDUCADF (ex.: planos antigos do 1º/2º Bimestre) → mensagem explícita, sem retry
    await session.delay(800);
    const diarioFechado = await page.evaluate(() => {
      const txt = (document.querySelector('ngb-offcanvas-panel, .offcanvas.show') || document.body).innerText || '';
      const temCriar = [...document.querySelectorAll('button')].some(b => /criar procedimento/i.test(b.textContent || '') && b.offsetParent !== null);
      return /di[aá]rio fechado/i.test(txt) && !temCriar;
    }).catch(() => false);
    if (diarioFechado) {
      return {
        ok: false,
        message: `DIARIO_FECHADO: O Diário do ${bimNumPAP}º Bimestre desta turma já está fechado no EDUCADF. Peça a reabertura à direção/secretaria no próprio EDUCADF antes de migrar.`,
        errorCode: 'DIARIO_FECHADO',
        durationMs: Date.now() - startedAt,
      };
    }

    // ══════════════════════════════════════════════════════════════════════
    // PASSO 10c: Verifica se a aba "Procedimentos Avaliativos" continua ativa.
    // No novo design offcanvas (2026), trocar o bimestre NÃO sai da aba
    // "Procedimentos Avaliativos". Só re-clicamos se a aba tiver deixado de estar ativa!
    // ══════════════════════════════════════════════════════════════════════
    await session.delay(800);
    const abaProcStatus = await page.evaluate(() => {
      const el = [...document.querySelectorAll('a, [role="tab"]')].find(l => {
        const t = (l.textContent || '').toLowerCase();
        return t.includes('procedimento') && t.includes('avaliativo');
      });
      if (!el) return { found: false, active: false };
      const active = el.classList.contains('active') || el.getAttribute('aria-selected') === 'true';
      el.scrollIntoView({ block: 'center' });
      const rect = el.getBoundingClientRect();
      return { found: true, active, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    });

    if (!semAbasBimestre && abaProcStatus.found && !abaProcStatus.active) {
      console.log('[educadf.pap] 10c Aba Procedimentos saiu de foco após trocar bimestre — re-clicando...');
      await page.mouse.click(abaProcStatus.x, abaProcStatus.y);
      await session.delay(1000);
      await session.screenshot('pap_06c_procedimentos_reaberta');
      await removerBackdrops(page);

      // PASSO 10d: Re-selecionar o bimestre caso o re-clique tenha resetado
      console.log(`[educadf.pap] 10d Verificando ${bimNumEfetivoPAP}º Bimestre pós re-clique...`);
      await page.waitForSelector(bimSelector, { timeout: 15000 }).catch(() => {});
      await removerBackdrops(page);
      await session.delay(800);

      const checkPosReclick = await page.evaluate(() => {
        const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/\u00ba/g, 'o').replace(/\u00b0/g, 'o').toUpperCase();
        const tabs = [...document.querySelectorAll('.nav-link')]
          .filter(el => norm(el.textContent || '').includes('BIMESTRE') && el.textContent.trim().length < 30);
        return tabs.map(t => ({ txt: t.textContent.trim(), active: t.classList.contains('active') }));
      });
      const bimAindaCorreto = checkPosReclick.find(t => t.txt.includes(`${bimNumEfetivoPAP}º`) && t.active);
      const outroBimAtivo = checkPosReclick.find(t => !t.txt.includes(`${bimNumEfetivoPAP}º`) && t.active);

      if (!bimAindaCorreto || outroBimAtivo) {
        let bimReselected = false;
        for (let tentRe = 1; tentRe <= 3 && !bimReselected; tentRe++) {
          const tabInfoRe = await page.evaluate((num) => {
            const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
              .replace(/\u00ba/g, 'o').replace(/\u00b0/g, 'o')
              .toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
            const alvo = `${num}O BIMESTRE`;
            const tabs = [...document.querySelectorAll('.nav-link, .nav-item a, [role="tab"]')]
              .filter(el => norm(el.textContent || '').includes('BIMESTRE') && (el.textContent || '').trim().length < 30);
            const tabAlvo = tabs.find(el => norm(el.textContent || '').includes(alvo));
            if (!tabAlvo) return null;
            tabAlvo.scrollIntoView({ block: 'center' });
            const rect = tabAlvo.getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, txt: tabAlvo.textContent?.trim() };
          }, bimNumEfetivoPAP);

          if (!tabInfoRe) { await session.delay(1200); continue; }
          await page.mouse.click(tabInfoRe.x, tabInfoRe.y);
          await session.delay(1200);

          const checkFinal = await page.evaluate(() => {
            const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
              .replace(/\u00ba/g, 'o').replace(/\u00b0/g, 'o').toUpperCase();
            const tabs = [...document.querySelectorAll('.nav-link')]
              .filter(el => norm(el.textContent || '').includes('BIMESTRE') && el.textContent.trim().length < 30);
            return tabs.map(t => ({ txt: t.textContent.trim(), active: t.classList.contains('active') }));
          });
          if (checkFinal.find(t => t.txt.includes(`${bimNumEfetivoPAP}º`) && t.active)) {
            bimReselected = true;
          }
        }
        if (!bimReselected) {
          return {
            ok: false,
            message: `Não foi possível confirmar o ${bimNumPAP}º Bimestre após re-clique na aba Procedimentos.`,
            durationMs: Date.now() - startedAt,
          };
        }
      }
    } else {
      console.log(`[educadf.pap] ⚡ 10c Aba "Procedimentos Avaliativos" e ${bimNumEfetivoPAP}º Bimestre já estão ativos!`);
    }

    await session.delay(800);
    await session.screenshot('pap_10d_bimestre_final');

    // ═══════════════════════════════════════════════════════════════════════
    // LOOP — Criar um procedimento avaliativo para cada item do plano.
    // O bimestre e a aba "Procedimentos Avaliativos" já estão selecionados.
    // Para cada item: verifica duplicata > cria > workaround de data.
    // ═══════════════════════════════════════════════════════════════════════
    const _normNome = (s) => String(s)
      .toUpperCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ').trim();

    let totalCriados  = 0;
    const itensFalhados = [];
    let totalJaExistia = 0;
    let ultimoOk = true;
    let ultimaMensagem = '';

    for (let iIdx = 0; iIdx < itensParaExportar.length; iIdx++) {
      const itemAtual = itensParaExportar[iIdx];
      const nomeAtividade = itemAtual.atividade || 'Avaliação Bimestral';
      const dataStr = ajustarDataItemGovernanca(itemAtual.data_inicio || itemAtual.data || '', plano);
      const dataFormatadaWk = formatarDataEducaDF(dataStr);

      console.log(`\n[educadf.pap] ▶ ITEM ${iIdx + 1}/${itensParaExportar.length}: "${nomeAtividade}" | data: "${dataStr}"`);

      // ── A partir do 2º item: aproveita que o modal já fecha no diário/bimestre correto ──
      if (iIdx > 0) {
        await removerBackdrops(page);
        const botaoCriarVisivel = await page.locator("button:has-text('Criar procedimento avaliativo'), button:has-text('Criar Procedimento')")
          .first().isVisible({ timeout: 2000 }).catch(() => false);

        if (!botaoCriarVisivel) {
          console.log(`[educadf.pap] [item ${iIdx+1}] Re-abrindo aba Procedimentos...`);
          const reCoords = await page.evaluate(() => {
            const el = [...document.querySelectorAll('a, [role="tab"]')].find(l => {
              const t = (l.textContent || '').toLowerCase();
              return t.includes('procedimento') && t.includes('avaliativo');
            });
            if (!el) return null;
            el.scrollIntoView({ block: 'center' });
            const rect = el.getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          });
          if (reCoords) {
            await page.mouse.click(reCoords.x, reCoords.y);
            await session.delay(1500);
          }
        } else {
          console.log(`[educadf.pap] ⚡ [item ${iIdx+1}] Diário e botão "Criar" já prontos — prosseguindo diretamente!`);
        }
      }

      // ── Verifica se este item já existe na tabela do EDUCADF (novo design 2026 + legado) ──
      const _nomeAlvo = _normNome(nomeAtividade);
      const procedimentosExistentes = await page.evaluate(() => {
        const textos = new Set();
        // Novo design (2026): .ev-topo, .ev-turma, .ev-card, botões de ação e inputs com aria-label
        document.querySelectorAll('.ev-topo, .ev-turma, .ev-card, [class*="ev-"]').forEach(el => {
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt.length > 1 && txt.length < 200) textos.add(txt);
        });
        document.querySelectorAll('button[aria-label*="procedimento"], [aria-label*="Nota de"]').forEach(el => {
          const lbl = el.getAttribute('aria-label') || '';
          const procMatch = lbl.match(/procedimento\s+([^.]+)/i);
          if (procMatch) textos.add(procMatch[1].trim());
          const notaMatch = lbl.match(/\s+em\s+([^.]+)/i);
          if (notaMatch) textos.add(notaMatch[1].trim());
        });
        // Design legado: th
        document.querySelectorAll('th, th span, th div, th a').forEach(th => {
          const txt = (th.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt.length > 1 && txt.length < 500) textos.add(txt);
        });
        return [...textos];
      });

      const jaExiste = procedimentosExistentes.some(nome => {
        const normNome = _normNome(nome);
        return normNome === _nomeAlvo || normNome.includes(_nomeAlvo) || _nomeAlvo.includes(normNome);
      });

      if (jaExiste) {
        console.log(`[educadf.pap] ⏭️  [item ${iIdx+1}] "${nomeAtividade}" já existe — pulando.`);
        totalJaExistia++;
        ultimaMensagem = `"${nomeAtividade}" já existia.`;
        continue;
      }

      console.log(`[educadf.pap] ✅ [item ${iIdx+1}] "${nomeAtividade}" não encontrado — criando...`);

      // ── Clica em "+ Criar procedimento avaliativo" ──
      const textosBotaoCriar = [
        'Criar procedimento avaliativo',
        'Criar Procedimento Avaliativo',
        'Criar Procedimento',
        'Novo Procedimento',
      ];
      let botaoCriarClicado = false;
      for (const texto of textosBotaoCriar) {
        try {
          const loc = page.locator(`button:has-text('${texto}')`).first();
          if (await loc.count() > 0) {
            await loc.click({ timeout: 10000 });
            botaoCriarClicado = true;
            break;
          }
        } catch (err) {
          console.warn(`[educadf.pap] [item ${iIdx+1}] Botão "${texto}" falhou: ${err.message}`);
        }
      }
      if (!botaoCriarClicado) {
        const jsClicked = await page.evaluate(() => {
          const btns = [...document.querySelectorAll('button.btn-primary, button.btn-success, button.btn-info')];
          const el = btns.find(b => b.textContent?.toLowerCase().includes('criar') || b.textContent?.toLowerCase().includes('novo') || b.textContent?.toLowerCase().includes('adicionar'));
          if (el) { el.scrollIntoView({ block: 'center' }); el.click(); return true; }
          return false;
        });
        if (jsClicked) botaoCriarClicado = true;
      }
      if (!botaoCriarClicado) {
        console.error(`[educadf.pap] ❌ [item ${iIdx+1}] Botão Criar não encontrado. Pulando item.`);
        ultimoOk = false;
        ultimaMensagem = `Botão Criar não encontrado para "${nomeAtividade}".`;
        continue;
      }

      await removerBackdrops(page);
      await session.delay(600);

      // ── Aguarda modal ──
      await page.waitForSelector('text=Criar Instrumento/Procedimento Avaliativo, ngb-modal-window', { timeout: TIMING.defaultTimeout }).catch(() => {
        console.warn(`[educadf.pap] ⚠️ [item ${iIdx+1}] Modal não encontrado via texto.`);
      });
      await session.delay(300);

      // ── Campo: Nome ──
      const nomeOk = await page.evaluate((nome) => {
        const modal = document.querySelector('ngb-modal-window');
        if (!modal) return false;
        const inputs = [...modal.querySelectorAll('input')];
        const nomeInp = inputs.find(inp => {
          const t = inp.type || 'text';
          if (t !== 'text' && t !== '') return false;
          const sz = parseInt(inp.getAttribute('size') || '100');
          const ml = parseInt(inp.getAttribute('maxlength') || '9999');
          return sz > 2 && ml > 10;
        });
        if (!nomeInp) return false;
        nomeInp.focus();
        nomeInp.value = '';
        nomeInp.dispatchEvent(new Event('input', { bubbles: true }));
        nomeInp.value = nome;
        ['input', 'change', 'keyup'].forEach(ev =>
          nomeInp.dispatchEvent(new Event(ev, { bubbles: true }))
        );
        nomeInp.blur();
        nomeInp.dispatchEvent(new Event('blur', { bubbles: true }));
        return true;
      }, nomeAtividade);
      console.log(`[educadf.pap] [item ${iIdx+1}] Nome ${nomeOk ? '✅' : '⚠️'}: "${nomeAtividade}"`);
      await page.waitForTimeout(400);

      // ── Campo: Tipo ──
      if (itemAtual.tipo_avaliacao) {
        await selecionarTipoNoModal(page, itemAtual.tipo_avaliacao);
        await page.waitForTimeout(500);
      }

      // ── Campo: Data ──
      if (dataStr) {
        console.log(`[educadf.pap] [item ${iIdx+1}] Data: "${dataStr}"`);
        const calOk = await navegarCalendarioEClicarDia(page, dataStr);
        if (!calOk) {
          console.warn(`[educadf.pap] ⚠️ [item ${iIdx+1}] Calendário não respondeu para "${dataStr}".`);
        }
      } else {
        console.warn(`[educadf.pap] ⚠️ [item ${iIdx+1}] data_inicio vazio.`);
      }

      // ── Campo: Observações ──
      if (itemAtual.descricao) {
        await page.evaluate((desc) => {
          const modal = document.querySelector('ngb-modal-window');
          if (!modal) return;
          const ta = modal.querySelector('textarea');
          if (!ta) return;
          ta.focus();
          ta.value = desc;
          ['input', 'change', 'blur'].forEach(ev =>
            ta.dispatchEvent(new Event(ev, { bubbles: true }))
          );
        }, itemAtual.descricao);
      }

      await page.waitForTimeout(500);

      // ── Salvar ──
      const salvarOk = await page.evaluate(() => {
        const seletores = [
          'ngb-modal-window button[aria-label="Salvar"]',
          'ngb-modal-window button.btn-success',
          '.modal button.btn-success',
          '[role="dialog"] button.btn-success',
        ];
        for (const sel of seletores) {
          const btn = document.querySelector(sel);
          if (btn) {
            btn.scrollIntoView({ block: 'center' });
            btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            return sel;
          }
        }
        return null;
      });
      if (!salvarOk) {
        const btnSalvar = page.locator('ngb-modal-window button.btn-success, .modal button.btn-success').first();
        await btnSalvar.click({ timeout: 8000, force: true }).catch(() => {});
      }

      // Aguarda modal fechar (portal congestionado pode levar >8s para salvar)
      const modalFechou = await page.locator('ngb-modal-window')
        .waitFor({ state: 'detached', timeout: 20000 })
        .then(() => true)
        .catch(() => false);

      const modalAindaAberto = !modalFechou && await page.locator('text=Criar Instrumento/Procedimento Avaliativo').isVisible().catch(() => false);
      let itemOk = !modalAindaAberto;

      // Anti falso-negativo: fecha o modal e confere se a coluna apareceu na grade mesmo assim
      if (!itemOk) {
        await page.keyboard.press('Escape').catch(() => {});
        await session.delay(2500);
        const criadoMesmoAssim = await page.evaluate((alvo) => {
          const norm = (s) => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
          const a = norm(alvo);
          return [...document.querySelectorAll('th.pa-col-procedimento, th, .ev-topo, .ev-card')]
            .some(el => norm(el.textContent).startsWith(a) || norm(el.textContent).includes(a));
        }, nomeAtividade).catch(() => false);
        if (criadoMesmoAssim) {
          console.log(`[educadf.pap] ✅ [item ${iIdx+1}] "${nomeAtividade}" confirmado na grade após fechar o modal.`);
          itemOk = true;
        }
      }

      if (itemOk) {
        totalCriados++;
        console.log(`[educadf.pap] ✅ [item ${iIdx+1}] "${nomeAtividade}" criado com sucesso.`);
        ultimaMensagem = `"${nomeAtividade}" criado com sucesso.`;
        await removerBackdrops(page);
        await page.waitForTimeout(500);
      } else {
        ultimoOk = false;
        itensFalhados.push(nomeAtividade);
        console.error(`[educadf.pap] ❌ [item ${iIdx+1}] "${nomeAtividade}": Falhou na criação (modal permaneceu aberto).`);
        ultimaMensagem = `Falha para "${nomeAtividade}".`;
        await page.keyboard.press('Escape').catch(() => {});
        await session.delay(1000);
      }
    } // fim do loop de itens

    await session.screenshot('pap_loop_concluido');
    console.log(`[educadf.pap] ✅ Loop concluído: ${totalCriados} criado(s), ${totalJaExistia} já existia(m). Falhados: ${itensFalhados.length}`);

    const tudoJaExistia = totalJaExistia === itensParaExportar.length && totalCriados === 0;
    const algumFalhou = itensFalhados.length > 0;

    return {
      ok: !algumFalhou && (ultimoOk || totalCriados > 0 || tudoJaExistia),
      errorCode: tudoJaExistia ? 'JA_EXISTE' : (algumFalhou ? 'MIGRACAO_PARCIAL' : undefined),
      totalCriados,
      totalJaExistia,
      itensFalhados,
      message: tudoJaExistia
        ? `Todos os ${itensParaExportar.length} procedimento(s) já estavam cadastrados no EDUCADF para ${plano.turmas} · ${plano.bimestre}.`
        : `${totalCriados} de ${itensParaExportar.length} procedimento(s) criado(s) para ${plano.turmas} · ${plano.bimestre}. ${algumFalhou ? 'Falhou: ' + itensFalhados.join(', ') : ultimaMensagem}`,
      durationMs: Date.now() - startedAt,
    };

  } catch (err) {
    const errorScreenshot = await session.screenshot('pap_erro').catch(() => null);
    console.error(`[educadf.pap] Erro: ${err.message}`);
    return {
      ok: false,
      message: `Erro durante a exportação: ${err.message}`,
      screenshotPath: errorScreenshot,
      durationMs: Date.now() - startedAt,
      errorCode: err.errorCode || 'PAP_EXPORT_ERROR',
    };
  }
}

// ⚠️  preencherDatePickerByLocator() REMOVIDA — digitação via teclado não atualiza o modelo Angular.
// Usar exclusivamente: navegarCalendarioEClicarDia(page, dataStr)

// ============================================================================
// EXPORTAR NOTAS — Etapa 2
// ============================================================================
// Fluxo idêntico ao exportarPAPEducaDF até a aba "Registro de Procedimentos
// Avaliativos". A partir daí, localiza a coluna "Prova Bimestral" pelo header
// da tabela e preenche a nota de cada aluno linha a linha.
// ============================================================================

/**
 * @param {import('../educadf.browser.js').EducaDFSession} session
 * @param {{ login: string, senha: string, perfil: string }} credenciais
 * @param {{ turmas:string, disciplina:string, bimestre:string, ano:number,
 *            professorNome:string, nomeColuna:string,
 *            alunos: Array<{ re:string, nome:string, nota:number|null }> }} plano
 */
export async function exportarNotasEducaDF(session, credenciais, plano) {
  const startedAt = Date.now();
  const { page } = session;

  console.log(`\n${'='.repeat(70)}`);
  console.log(`[educadf.notas] INICIANDO exportação de notas`);
  console.log(`  Turma:    ${plano.turmas}`);
  console.log(`  Colunas:  ${plano.colunas?.map(c => c.nomeColuna).join(', ') || plano.nomeColuna}`);
  console.log(`${'='.repeat(70)}\n`);

  try {
    // ════════════════════════════════════════════════════════════════════
    // PASSOS 1–6: idênticos ao exportarPAPEducaDF
    // (Login → Diário de Classe → Filtros → Filtrar → Calendário → Aba)
    // ════════════════════════════════════════════════════════════════════

    // PASSO 1: Login (mesmo padrão exato da Etapa 1)
    console.log('[educadf.notas] 1/7 Login...');
    const loginResult = await loginEducaDF(session, credenciais);
    if (!loginResult.ok) {
      return { ok: false, message: `Falha no login: ${loginResult.message}`, durationMs: Date.now() - startedAt, errorCode: loginResult.errorCode };
    }
    if (loginResult.usedCpfFallback && loginResult.usedLogin && typeof credenciais?.onCpfFallbackSuccess === 'function') {
      await Promise.resolve(credenciais.onCpfFallbackSuccess(loginResult.usedLogin)).catch(() => {});
    }
    await session.screenshot('notas_01_login');
    await removerBackdrops(page);
    await session.delay(TIMING.postLoginDelay);

    // PASSO 2: Navega direto para o Calendário (como na Etapa 1)
    console.log('[educadf.notas] 2/7 Navegando direto para Diário de Classe → Calendário...');
    await session.navigateTo('https://educadf.se.df.gov.br/diario_classe/modulos/calendario');
    await session.delay(TIMING.navigationDelay);

    if (page.url().includes('/auth')) {
      return {
        ok: false,
        message: 'Falha no login do EDUCADF: sessão redirecionada para a tela de autenticação. Verifique sua Matrícula SEEDF ou CPF (não utilize e-mail) e sua senha em Agente EDUCA > Configurações.',
        durationMs: Date.now() - startedAt,
        errorCode: 'INVALID_CREDENTIALS',
      };
    }
    await removerBackdrops(page);
    await session.screenshot('notas_02_calendario');

    // PASSO 3: Filtros — detecta novo design (lombada) ou fallback para ng-select
    const componenteEducaDF = mapearDisciplina(plano.disciplina, plano.disciplinaOficial);
    const turmaEducaDF      = plano.turmaOficial || mapearTurma(plano.turmas);
    const candidatosTurmaN  = gerarCandidatosTurma(plano);
    console.log(`[educadf.notas] 3/7 Aplicando filtros — Turma: "${plano.turmas}" → candidatos=${JSON.stringify(candidatosTurmaN)} | Componente: ${componenteEducaDF}`);

    // ── Detecta qual design de filtro está ativo ────────────────────────
    const isLombadaN = await aguardarBarraFiltros(page, session, 'educadf.notas');

    let estadoFiltroCompNotas = { existiaFiltro: false, confirmado: false };

    if (isLombadaN) {
      // ══════════════════════════════════════════════════════════════════
      // NOVO DESIGN (2026): barra de filtros horizontal com lombada
      // ══════════════════════════════════════════════════════════════════
      console.log('[educadf.notas] ✅ Nova barra de filtros (dc-lombada) detectada');

      const candidatosEscolaN = [plano.escola?.nomeOficial, plano.escola?.nomeBusca].map(s => String(s || '').trim()).filter(Boolean);
      if (candidatosEscolaN.length > 0) {
        await selecionarLombada(page, 'Unidade escolar', candidatosEscolaN, 8000).catch(() => {});
        await page.waitForTimeout(500);
      }

      const turmaOk = await selecionarLombada(page, 'Turma', candidatosTurmaN, 10000, turmasCorrespondemEducaDF);
      if (!turmaOk) {
        const opcoesVisiveisN = await page.evaluate(() => window.__ultimasOpcoesLombada?.['Turma'] || []).catch(() => []);
        const sufixoOpcoesN = opcoesVisiveisN.length > 0
          ? ` (Turmas visíveis no EDUCADF: ${opcoesVisiveisN.slice(0, 15).join(', ')})`
          : '';
        throw new Error(`Filtro Turma não encontrado para "${plano.turmas}"${sufixoOpcoesN}. Verifique se a turma está cadastrada no EDUCADF.`);
      }
      await page.waitForTimeout(800);

      if (plano.professorNome) {
        const profOk = await selecionarLombada(page, 'Professor', plano.professorNome, 8000, nomesCorrespondem);
        if (!profOk) {
          const resolvido = await validarProfessorNaTurma(page, plano, 'educadf.notas', candidatosTurmaN);
          if (!resolvido) console.warn('[educadf.notas] ⚠️ Lombada Professor não encontrada — continuando');
        }
        await page.waitForTimeout(800);
      }

      if (componenteEducaDF) {
        estadoFiltroCompNotas = await selecionarComponenteObrigatorio(
          page,
          plano,
          componenteEducaDF,
          candidatosTurmaN,
          true,
          null,
          'educadf.notas'
        );
      }

    } else {
      // ══════════════════════════════════════════════════════════════════
      // DESIGN ANTIGO (fallback): ng-select em sidebar lateral
      // ══════════════════════════════════════════════════════════════════
      console.warn('[educadf.notas] Lombada não detectada — usando ng-select (design antigo)');
      await page.waitForSelector('ng-select', { timeout: 15000 }).catch(() =>
        console.warn('[educadf.notas] ng-select não apareceu em 15s — tentando assim mesmo...')
      );
      await page.waitForTimeout(1000);

      const placeholdersUnidadeN = ['Unidade Escolar', 'Escola', 'Unidade de Ensino', 'Selecione a Unidade'];
      for (const ph of placeholdersUnidadeN) {
        const ngUnidade = page.locator(`ng-select[placeholder="${ph}"]`);
        if ((await ngUnidade.count()) === 0) continue;
        console.log(`[educadf.notas] Filtro Unidade Escolar encontrado: "${ph}"`);
        const termoBusca = plano.escola?.nomeBusca;
        const nomeEsperado = plano.escola?.nomeOficial;
        if (!termoBusca) {
          throw Object.assign(
            new Error('Configuração da escola não fornecida. Acesse as Configurações do Agente e preencha o nome da escola no EDUCADF.'),
            { errorCode: 'CONFIG_ESCOLA_AUSENTE' }
          );
        }
        const normUE = (s) => String(s).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const targetUE = normUE(nomeEsperado);
        const alreadySelectedUE = await ngUnidade.locator('.ng-value-label').textContent().catch(() => '');
        if (alreadySelectedUE && (normUE(alreadySelectedUE).includes(targetUE) || targetUE.includes(normUE(alreadySelectedUE).trim()))) {
          console.log(`[educadf.notas] ⚡ Unidade Escolar já estava pré-selecionada: "${alreadySelectedUE.trim()}"`);
          break;
        }
        await ngUnidade.click();
        await page.waitForTimeout(500);
        const inputUE = ngUnidade.locator("input[type='text']").first();
        if ((await inputUE.count()) > 0) {
          await inputUE.fill(termoBusca);
        } else {
          await page.keyboard.type(termoBusca, { delay: 30 });
        }
        await page.waitForTimeout(1500);
        const opcoesUE = page.locator('.ng-dropdown-panel .ng-option');
        const countUE = await opcoesUE.count();
        let unidadeOk = false;
        for (let i = 0; i < countUE; i++) {
          const txt = (await opcoesUE.nth(i).textContent()) || '';
          if (normUE(txt).includes(targetUE) || targetUE.includes(normUE(txt).trim())) {
            await opcoesUE.nth(i).click();
            unidadeOk = true;
            console.log(`[educadf.notas] ✅ Unidade Escolar selecionada`);
            break;
          }
        }
        if (!unidadeOk && countUE > 0) {
          await opcoesUE.first().click();
          unidadeOk = true;
        }
        if (!unidadeOk) await page.keyboard.press('Escape');
        await page.waitForTimeout(1500);
        break;
      }

      const placeholdersTurma = ['Turma/Agrupamento', 'Turma', 'Agrupamento', 'Selecione a Turma'];
      let turmaOk = false;
      for (const ph of placeholdersTurma) {
        const exists = (await page.locator(`ng-select[placeholder="${ph}"]`).count()) > 0;
        if (exists) {
          console.log(`[educadf.notas] Filtro Turma encontrado com placeholder: "${ph}"`);
          for (const cand of candidatosTurmaN) {
            turmaOk = await selecionarNgSelect(page, ph, cand, 10000, turmasCorrespondemEducaDF);
            if (turmaOk) break;
          }
          if (turmaOk) break;
        }
      }
      if (!turmaOk) {
        throw new Error(`Filtro Turma não encontrado ou não selecionado para "${plano.turmas}". Verifique se a página carregou corretamente.`);
      }
      await page.waitForTimeout(800);

      if (plano.professorNome) {
        const placeholdersProfessor = ['Professor', 'Docente', 'Selecione o Professor', 'Professor/Docente'];
        let profOk = false;
        for (const ph of placeholdersProfessor) {
          const exists = (await page.locator(`ng-select[placeholder="${ph}"]`).count()) > 0;
          if (exists) {
            console.log(`[educadf.notas] Filtro Professor encontrado com placeholder: "${ph}"`);
            profOk = await selecionarNgSelect(page, ph, plano.professorNome, 8000, nomesCorrespondem);
            if (profOk) break;
          }
        }
        if (!profOk) console.warn('[educadf.notas] ⚠️ ng-select Professor não encontrado — continuando sem filtrar professor');
      }
      await page.waitForTimeout(800);

      if (componenteEducaDF) {
        estadoFiltroCompNotas = await selecionarComponenteObrigatorio(
          page,
          plano,
          componenteEducaDF,
          candidatosTurmaN,
          false,
          null,
          'educadf.notas'
        );
      }
    } // fim else (design antigo)

    await session.screenshot('notas_03_filtros');

    // PASSO 4: Clicar Filtrar
    console.log('[educadf.notas] 4/7 Clicando em Filtrar...');
    try {
      const filtrarLoc = page.locator("button.dc-lombada-filtrar, app-button-filtrar button, button.btn-primary:has-text('Filtrar'), button:has-text('Filtrar')").first();
      await filtrarLoc.click({ timeout: 8000 });

      await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() =>
        console.warn('[educadf.notas] domcontentloaded timeout após Filtrar — continuando...')
      );
    } catch (filtrarErr) {
      console.warn(`[educadf.notas] Botão Filtrar não encontrado ou falhou: ${filtrarErr.message}`);
    }
    await session.delay(3000);
    await removerBackdrops(page);
    await session.screenshot('notas_04_filtrado');

    // Valida turma no calendário
    const normStr = s => String(s).toUpperCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const turmaTknsListN = candidatosTurmaN.map(c => normStr(c).split(' ').filter(t => t.length > 0)).filter(arr => arr.length > 0);

    const calConf = await page.evaluate(tknsList => {
      const evs = [...document.querySelectorAll('a.fc-event, .fc-event a, .fc-daygrid-event')];
      if (!evs.length) return { ok: false, motivo: 'nenhum-evento', total: 0 };
      const norm = s => String(s).toUpperCase().normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
      const ok = evs.some(ev => {
        const txtNorm = norm(ev.textContent || '');
        return tknsList.some(tkns => tkns.every(t => txtNorm.includes(t)));
      });
      return { ok, total: evs.length, motivo: ok ? 'ok' : 'turma-nao-encontrada' };
    }, turmaTknsListN);

    if (!calConf.ok) {
      console.warn(
        `[educadf.notas] ⚠️ Calendário não confirmou a turma "${plano.turmas}" após Filtrar (ignorando e prosseguindo). ` +
        `Motivo: ${calConf.motivo} | ${calConf.total} eventos.`
      );
    } else {
      console.log(`[educadf.notas] ✅ Turma confirmada no calendário (${calConf.total} eventos).`);
    }

    // ══════════════════════════════════════════════════════════════════════
    // PASSO 4.5: NAVEGAR O CALENDÁRIO PARA O MÊS DO BIMESTRE CORRETO
    // ══════════════════════════════════════════════════════════════════════
    const BIM_TARGET_MONTH_N = { '1': 3, '2': 6, '3': 8, '4': 10 };
    const bimNumNav = String(plano.bimestre || '').replace(/\D/g, '');
    const mesAlvoN = BIM_TARGET_MONTH_N[bimNumNav] || null;
    const fcEventSelectorN = '.fc-event:not(.external-event), .fc-daygrid-event, .fc-timegrid-event';

    const MESES_CANDIDATOS_BIMESTRE_N = {
      '1': [3, 2, 4],
      '2': [5, 6, 7, 4],
      '3': [8, 9, 7, 10],
      '4': [10, 11, 12, 9],
    };
    const MESES_CANDIDATOS_SEMESTRE_N = {
      '1': [4, 3, 5, 2, 6],
      '2': [6, 5, 7, 4, 9, 8, 10, 11],
      '3': [9, 8, 10, 7, 11],
      '4': [10, 11, 12, 9],
    };
    const regimeTurmaN = plano.regimeTurma || 'anual';
    const candidatosBaseN = (regimeTurmaN === 'semestral')
      ? (MESES_CANDIDATOS_SEMESTRE_N[bimNumNav] || [mesAlvoN].filter(Boolean))
      : (MESES_CANDIDATOS_BIMESTRE_N[bimNumNav] || [mesAlvoN].filter(Boolean));

    const mesesParaTentarN = calcularMesesGovernancaParaCalendario(plano, mesAlvoN, candidatosBaseN);
    const govBimLogN = plano?.governanca?.periodoBimestre
      ? `${plano.governanca.periodoBimestre.dataInicio}..${plano.governanca.periodoBimestre.dataFim}`
      : 'sem-governanca';
    console.log(
      `[educadf.notas] 4.5 Meses candidatos para "${plano.turmas}" (${plano.bimestre}, regime=${regimeTurmaN}, ` +
      `gov=${govBimLogN}): ${JSON.stringify(mesesParaTentarN)}`
    );

    const bimNum    = String(plano.bimestre || '').replace(/\D/g, '');

    const okSoTurma = txt => {
      const n = normStr(txt);
      return turmaTknsListN.some(tkns => tkns.every(t => n.includes(t)));
    };
    const matchCompN   = txt => textoContemComponenteEducaDF(txt, componenteEducaDF);
    const temOutroCompN = txt => Boolean(identificarOutroComponenteNoTexto(txt, componenteEducaDF));
    const okTurmaComp  = txt => okSoTurma(txt) && matchCompN(txt);

    let eventoClicado = false;

    for (const mesTent of mesesParaTentarN) {
      console.log(`[educadf.notas] 4.5/7 Navegando calendário para mês ${mesTent} (bimestre ${bimNumNav}º)...`);

      for (let navTent = 0; navTent < 12; navTent++) {
        const mesAtualFC = await page.evaluate(() => {
          const titleEl = document.querySelector('.fc-toolbar-title, .fc-center h2, .fc-toolbar h2');
          if (!titleEl) return null;
          const txt = (titleEl.textContent || '').toLowerCase().trim();
          const meses = {
            'janeiro': 1, 'fevereiro': 2, 'março': 3, 'marco': 3, 'abril': 4,
            'maio': 5, 'junho': 6, 'julho': 7, 'agosto': 8,
            'setembro': 9, 'outubro': 10, 'novembro': 11, 'dezembro': 12,
          };
          for (const [nome, num] of Object.entries(meses)) {
            if (txt.includes(nome)) return num;
          }
          return null;
        });

        if (mesAtualFC === mesTent) {
          console.log(`[educadf.notas] ✅ 4.5 Calendário no mês alvo (${mesTent}).`);
          break;
        }
        if (mesAtualFC === null) {
          console.warn('[educadf.notas] ⚠️ 4.5 Não foi possível detectar o mês.');
          break;
        }

        const direction = mesAtualFC > mesTent ? 'prev' : 'next';
        const btnSelector = direction === 'prev'
          ? '.fc-prev-button, .fc-toolbar button[aria-label="prev"], button.fc-prev-button'
          : '.fc-next-button, .fc-toolbar button[aria-label="next"], button.fc-next-button';

        const navClicked = await page.evaluate((sel) => {
          const btn = document.querySelector(sel);
          if (btn) { btn.click(); return true; }
          return false;
        }, btnSelector);

        if (!navClicked) {
          console.warn(`[educadf.notas] ⚠️ 4.5 Botão "${direction}" não encontrado.`);
          break;
        }

        await session.delay(1000);
        try {
          await page.waitForSelector(fcEventSelectorN, { timeout: 4000 });
        } catch {}
      }

      await session.delay(800);
      await removerBackdrops(page);

      // PASSO 5: Clicar num evento do calendário (respeitando a janela de datas do bimestre e NUNCA abrindo componente conflitante)
      const fcEvs = page.locator('a.fc-event:not(.external-event), .fc-event:not(.external-event) a, .fc-daygrid-event:not(.external-event)');
      const total = await fcEvs.count();

      // Tentativa 1: turma + componente canônico + data dentro do bimestre
      for (let i = 0; i < total && !eventoClicado; i++) {
        const ev  = fcEvs.nth(i);
        const txt = (await ev.textContent().catch(() => '')) || '';
        if (!okTurmaComp(txt)) continue;
        const evDate = await ev.evaluate(el => el.closest('[data-date]')?.getAttribute('data-date') || '').catch(() => '');
        if (!verificarDataEventoNoBimestre(evDate, plano, mesTent)) continue;
        try {
          await ev.scrollIntoViewIfNeeded().catch(() => {});
          await ev.click({ timeout: 10000 }); eventoClicado = true;
          console.log(`[educadf.notas] ✅ Evento [turma+comp] clicado (mês ${mesTent}, data=${evDate || 'n/a'}): "${txt.substring(0,80)}"`);
        } catch {}
      }

      // Tentativa 2: só turma (ou só componente canônico) + data dentro do bimestre — RECUSA eventos que mencionem outro componente!
      if (!eventoClicado) {
        for (let i = 0; i < total && !eventoClicado; i++) {
          const ev  = fcEvs.nth(i);
          const txt = (await ev.textContent().catch(() => '')) || '';
          if (temOutroCompN(txt) && !matchCompN(txt)) continue;
          if (!okSoTurma(txt) && !matchCompN(txt)) continue;
          const evDate = await ev.evaluate(el => el.closest('[data-date]')?.getAttribute('data-date') || '').catch(() => '');
          if (!verificarDataEventoNoBimestre(evDate, plano, mesTent)) continue;
          try {
            await ev.scrollIntoViewIfNeeded().catch(() => {});
            await ev.click({ timeout: 10000 }); eventoClicado = true;
            console.log(`[educadf.notas] ✅ Evento [turma/comp sem conflito] clicado (mês ${mesTent}, data=${evDate || 'n/a'}): "${txt.substring(0,80)}"`);
          } catch {}
        }
      }

      // Tentativa 3: primeiro evento visível dentro da janela do bimestre que NÃO mencione outro componente (só se filtro Componente foi confirmado)
      if (!eventoClicado && total > 0 && (!estadoFiltroCompNotas.existiaFiltro || estadoFiltroCompNotas.confirmado)) {
        for (let i = 0; i < total && !eventoClicado; i++) {
          const ev  = fcEvs.nth(i);
          const txt = (await ev.textContent().catch(() => '')) || '';
          if (temOutroCompN(txt) && !matchCompN(txt)) continue;
          const evDate = await ev.evaluate(el => el.closest('[data-date]')?.getAttribute('data-date') || '').catch(() => '');
          if (!verificarDataEventoNoBimestre(evDate, plano, mesTent)) continue;
          try {
            await ev.scrollIntoViewIfNeeded().catch(() => {});
            await ev.click({ timeout: 10000 }); eventoClicado = true;
            console.log(`[educadf.notas] ✅ Evento [fallback-sem-conflito] clicado (mês ${mesTent}, data=${evDate || 'n/a'}): "${txt.substring(0,80)}"`);
          } catch {}
        }
      }

      if (eventoClicado) {
        await session.screenshot('notas_04_5_calendario_bimestre_correto');
        break;
      } else {
        console.warn(`[educadf.notas] ⚠️ Nenhum evento clicável no mês ${mesTent} para "${plano.turmas}". Tentando próximo mês...`);
      }
    }

    if (!eventoClicado) {
      throw new Error(
        `Nenhum evento encontrado no calendário EDUCADF para a turma "${plano.turmas}" e componente "${componenteEducaDF}". ` +
        `Verifique se o professor já realizou lançamentos de aulas para essa disciplina no ${bimNumNav}º Bimestre.`
      );
    }

    await session.delay(TIMING.navigationDelay);
    await session.screenshot('notas_05_diario');
    await validarDiarioAbertoFailClosed(page, session, plano, componenteEducaDF, estadoFiltroCompNotas, 'educadf.notas');

    // PASSO 6: Aba "Registro de Procedimentos Avaliativos"
    console.log('[educadf.notas] 6/7 Abrindo aba Registro de Procedimentos Avaliativos...');
    await removerBackdrops(page);

    let abaClicada = false;
    for (const texto of [
      'Registro de Procedimentos Avaliativos',
      'Registro de Procedimento Avaliativos',
      'Registro de Procedimento Avaliativo',
      'Procedimentos Avaliativos',
    ]) {
      try {
        const loc = page.locator(`a:has-text('${texto}'), [role="tab"]:has-text('${texto}')`).first();
        if (await loc.count() > 0) { await loc.click({ timeout: 15000 }); abaClicada = true; break; }
      } catch {}
    }
    if (!abaClicada) {
      const jsClick = await page.evaluate(() => {
        const el = [...document.querySelectorAll('a, [role="tab"]')].find(l => {
          const t = l.textContent?.toLowerCase() || '';
          return t.includes('procedimento') && t.includes('avaliativo');
        });
        if (el) { el.scrollIntoView({ block: 'center' }); el.click(); return el.textContent?.trim(); }
        return null;
      });
      if (jsClick) abaClicada = true;
    }
    if (!abaClicada) throw new Error('Aba "Registro de Procedimentos Avaliativos" não encontrada.');

    await session.delay(TIMING.navigationDelay);
    await removerBackdrops(page);
    await session.screenshot('notas_06_procedimentos');

    // ══════════════════════════════════════════════════════════════════════
    // PASSO 6b: Clicar no botão do bimestre correto (com retry)
    // ══════════════════════════════════════════════════════════════════════
    const bimNumNotas = String(plano.bimestre || '').replace(/\D/g, '');
    if (!bimNumNotas) {
      return { ok: false, message: `Bimestre inválido no plano: "${plano.bimestre}". Verifique o cadastro do plano.`, durationMs: 0 };
    }

    console.log(`[educadf.notas] 6b/7 Selecionando ${bimNumNotas}º Bimestre na aba (até 3 tentativas)...`);
    let btnBimClicadoN = false;
    let bimNumEfetivoN = bimNumNotas;
    for (let _t = 1; _t <= 3 && !btnBimClicadoN; _t++) {
      const tabInfoN = await page.evaluate((num) => {
        const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/\u00ba/g, 'o').replace(/\u00b0/g, 'o')
          .toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
        const tabs = [...document.querySelectorAll('.nav-link, .nav-item a, [role="tab"]')]
          .filter(el => norm(el.textContent || '').includes('BIMESTRE') && (el.textContent || '').trim().length < 30);
        if (!tabs.length) return null;
        let numUsado = String(num);
        let tabAlvo = tabs.find(el => norm(el.textContent || '').includes(`${numUsado}O BIMESTRE`));
        if (!tabAlvo && tabs.length === 2 && (numUsado === '3' || numUsado === '4')) {
          numUsado = numUsado === '3' ? '1' : '2';
          tabAlvo = tabs.find(el => norm(el.textContent || '').includes(`${numUsado}O BIMESTRE`));
        }
        if (!tabAlvo) return { error: 'não encontrado' };
        tabAlvo.scrollIntoView({ block: 'center' });
        const rect = tabAlvo.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, txt: tabAlvo.textContent?.trim(), numUsado };
      }, bimNumNotas);

      if (!tabInfoN || tabInfoN.error) {
        if (!tabInfoN && _t >= 2) {
          const periodoUnicoN = await page.evaluate(() => {
            const temGrade = !!document.querySelector('table[aria-label*="Procedimentos" i], .pa-grade, input.pa-nota, input[aria-label*="Nota de"]');
            const temCriar = [...document.querySelectorAll('button')].some(b => /criar procedimento/i.test(b.textContent || '') && b.offsetParent !== null);
            return temGrade || temCriar;
          }).catch(() => false);
          if (periodoUnicoN) {
            console.log('[educadf.notas] ⚡ Diário sem abas de bimestre (período único) — prosseguindo direto na grade de notas.');
            btnBimClicadoN = true;
            break;
          }
        }
        console.warn(`[educadf.notas] ⚠️  Tentativa ${_t}/3: botão "${bimNumNotas}º Bimestre" não encontrado. Aguardando 2s...`);
        await session.delay(2000);
        continue;
      }
      bimNumEfetivoN = tabInfoN.numUsado || bimNumNotas;

      console.log(`[educadf.notas] 6b Tab "${tabInfoN.txt}" em (${tabInfoN.x.toFixed(0)}, ${tabInfoN.y.toFixed(0)})`);
      await page.mouse.click(tabInfoN.x, tabInfoN.y);
      await session.delay(3000);

      // Verifica se o bimestre correto ficou ativo
      const checkN = await page.evaluate(() => {
        const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/\u00ba/g, 'o').replace(/\u00b0/g, 'o').toUpperCase();
        const tabs = [...document.querySelectorAll('.nav-link')]
          .filter(el => norm(el.textContent || '').includes('BIMESTRE') && el.textContent.trim().length < 30);
        return tabs.map(t => ({ txt: t.textContent.trim(), active: t.classList.contains('active') }));
      });
      console.log(`[educadf.notas] 6b PÓS-clique: ${JSON.stringify(checkN)}`);

      const alvoOkN = checkN.find(t => t.txt.includes(`${bimNumEfetivoN}º`) && t.active);
      const outroOkN = checkN.find(t => !t.txt.includes(`${bimNumEfetivoN}º`) && t.active);
      if (alvoOkN && !outroOkN) {
        btnBimClicadoN = true;
        console.log(`[educadf.notas] ✅ ${bimNumEfetivoN}º Bimestre CONFIRMADO`);
      }
    }

    if (btnBimClicadoN) {
      await session.delay(2000);
      await session.screenshot('notas_06b_bimestre_selecionado');
    } else {
      console.error(`[educadf.notas] ❌ FALHA CRÍTICA: botão "${bimNumNotas}º Bimestre" não encontrado/confirmado após 3 tentativas.`);
      await session.screenshot('notas_06b_bimestre_FALHA');
      return {
        ok: false,
        ...(await (async () => {
          const diag = await diagnosticarAbasDiario(page);
          console.warn(`[educadf.notas] Diagnóstico do diário: ${JSON.stringify(diag)}`);
          if (diag.abasPeriodo.length > 0 || diag.diarioAberto) {
            return {
              message: `ESTRUTURA_DIARIO: O Diário de "${diag.titulo || plano.turmas}" no EDUCADF não possui a aba "${bimNumNotas}º Bimestre". ` +
                       `Abas encontradas: ${diag.abasPeriodo.join(', ') || diag.abasTodas.slice(0, 12).join(', ') || 'nenhuma'}.`,
              errorCode: 'ESTRUTURA_DIARIO',
            };
          }
          return {
            message: `Não foi possível selecionar o ${bimNumNotas}º Bimestre no EDUCADF após 3 tentativas (portal lento).`,
            errorCode: 'PORTAL_TIMEOUT',
          };
        })()),
        durationMs: 0,
      };
    }

    await removerBackdrops(page);

    // ════════════════════════════════════════════════════════════════════
    // PASSO 7 — INSERIR NOTAS NAS COLUNAS
    // ════════════════════════════════════════════════════════════════════
    const colunasParaExportar = plano.colunas || (plano.nomeColuna && plano.alunos ? [{ nomeColuna: plano.nomeColuna, alunos: plano.alunos }] : []);
    let totalPreenchidos = 0;
    let totalErros       = 0;
    const alunosNaoEncontrados  = []; // dessincronização: está no EDUCA.MELHOR mas não no EDUCADF
    const alunosDesabilitados   = []; // ausentes: campo bloqueado pelo EDUCADF (sem presença no dia)

    // ── ESTRATÉGIA 1 (PRIMÁRIA): Importação em lote ultra-rápida via modelo CSV (design 2026) ──
    let importadoViaCsv = false;
    try {
      console.log('[educadf.notas] 🚀 Tentando importação em lote via modelo CSV...');
      const resCsv = await importarNotasViaCSV(page, session, colunasParaExportar);
      if (resCsv && resCsv.ok) {
        totalPreenchidos = resCsv.totalPreenchidos;
        importadoViaCsv = true;
        console.log(`[educadf.notas] 🚀 Importação em lote via CSV concluída com SUCESSO! (${totalPreenchidos} notas importadas)`);
        await session.screenshot('notas_07_csv_importado');
      } else {
        console.warn(`[educadf.notas] ⚠️ Importação CSV não executada (${resCsv?.motivo || 'erro desconhecido'}) — acionando fallback de preenchimento direto no DOM...`);
      }
    } catch (errCsv) {
      console.warn(`[educadf.notas] ⚠️ Falha na tentativa CSV: ${errCsv.message} — acionando fallback direto...`);
    }

    if (!importadoViaCsv) {
      // ── ESTRATÉGIA 2 (FALLBACK): Preenchimento campo a campo no DOM ──
      const isNovoDesignNotas = await page.evaluate(() => {
        return document.querySelectorAll('input.pa-nota, input[aria-label*="Nota de"]').length > 0;
      });

      if (isNovoDesignNotas) {
        console.log('[educadf.notas] ✅ Novo design detectado: preenchimento direto por aria-label');

        for (let c = 0; c < colunasParaExportar.length; c++) {
        const colunaData = colunasParaExportar[c];
        const targetColuna = colunaData.nomeColuna;
        const alunos = colunaData.alunos || [];

        console.log(`\n[educadf.notas] --- Preenchendo coluna: "${targetColuna}" (${c+1}/${colunasParaExportar.length}) ---`);

        for (const aluno of alunos) {
          if (aluno.nota === null || aluno.nota === undefined) {
            console.log(`  → [${aluno.re || aluno.nome}] sem nota na coluna "${targetColuna}" — pulando`);
            continue;
          }

          const notaStr = String(Number(aluno.nota).toFixed(1)).replace('.', ',');

          const inputInfo = await page.evaluate(({ nome, re, colName, uid }) => {
            const norm = s => String(s || '').toUpperCase().normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

            const nomeNorm = norm(nome);
            const colNorm = norm(colName);
            const inputs = [...document.querySelectorAll('input.pa-nota, input[aria-label*="Nota de"]')];

            // 1. Match exato por aria-label ("Nota de [NOME] em [COLUNA]")
            let target = inputs.find(inp => {
              const lbl = norm(inp.getAttribute('aria-label') || '');
              return lbl.includes(nomeNorm) && lbl.includes(colNorm);
            });

            // 2. Match por tokens do nome e da coluna
            if (!target) {
              const nomeTokens = nomeNorm.split(' ').filter(t => t.length > 2);
              const colTokens = colNorm.split(' ').filter(t => t.length > 2);
              target = inputs.find(inp => {
                const lbl = norm(inp.getAttribute('aria-label') || '');
                const hasNome = nomeTokens.length >= 2
                  ? (lbl.includes(nomeTokens[0]) && lbl.includes(nomeTokens[nomeTokens.length - 1]))
                  : (nomeTokens.length ? lbl.includes(nomeTokens[0]) : false);
                const hasCol = colTokens.some(ct => lbl.includes(ct));
                return hasNome && hasCol;
              });
            }

            if (!target) return { ok: false, motivo: `input não encontrado para "${nome}" em "${colName}"` };
            if (target.disabled || target.hasAttribute('disabled')) {
              return { ok: false, disabled: true, motivo: `aluno ausente no dia (${colName})` };
            }

            target.setAttribute('data-notas-uid', uid);
            return { ok: true, uid, ariaLabel: target.getAttribute('aria-label') };
          }, {
            nome: aluno.nome,
            re: aluno.re,
            colName: targetColuna,
            uid: `nota-${c}-${aluno.re || aluno.nome.replace(/\s+/g, '_')}`
          });

          if (!inputInfo.ok) {
            totalErros++;
            if (inputInfo.disabled) {
              alunosDesabilitados.push({ nome: aluno.nome, re: aluno.re });
              console.warn(`  🚫 ${aluno.nome} → campo desabilitado (ausente no dia)`);
            } else {
              alunosNaoEncontrados.push({ nome: aluno.nome, re: aluno.re, motivo: inputInfo.motivo });
              console.warn(`  ⚠️  ${aluno.nome} → ${inputInfo.motivo}`);
            }
            continue;
          }

          try {
            const loc = page.locator(`[data-notas-uid="${inputInfo.uid}"]`);
            await loc.scrollIntoViewIfNeeded().catch(() => {});
            await loc.click({ clickCount: 3 });
            await loc.pressSequentially(notaStr, { delay: 30 });
            await page.keyboard.press('Tab');

            await page.evaluate((uid) => {
              const el = document.querySelector(`[data-notas-uid="${uid}"]`);
              if (el) {
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
              }
            }, inputInfo.uid);

            await page.waitForTimeout(100);
            totalPreenchidos++;
            console.log(`  ✔ ${String(aluno.nome).padEnd(45)} nota=${notaStr}  [${targetColuna}]`);
          } catch (e) {
            totalErros++;
            alunosNaoEncontrados.push({ nome: aluno.nome, re: aluno.re, motivo: e.message });
            console.warn(`  ⚠️  ${aluno.nome} → Falha no fill: ${e.message}`);
          }
        } // fim loop alunos
        await session.screenshot(`notas_07b_${targetColuna.replace(/[^a-z0-9]/gi, '_')}_preenchida`);
      } // fim loop colunas
    } else {
      console.log('[educadf.notas] Design antigo detectado: preenchimento via tabela/colunaIdx');

      for (let c = 0; c < colunasParaExportar.length; c++) {
        const colunaData = colunasParaExportar[c];
        const targetColuna = colunaData.nomeColuna;
        const alunos = colunaData.alunos || [];

        console.log(`\n[educadf.notas] --- Iniciando preenchimento da coluna: "${targetColuna}" (${c+1}/${colunasParaExportar.length}) ---`);


    // 7a. Descobre o índice td da coluna pelo alinhamento VISUAL (bounding rect)
    // ─ A tabela do EDUCADF tem thead com múltiplas linhas (datas + nomes),
    //   então contar <th> globalmente dá índice errado.
    //   Solução: pegar o centro-X do <th> alvo e achar o <td> com posição mais próxima.
    const colunaIdx = await page.evaluate((nomeCol) => {
      const norm = s => String(s).toLowerCase().normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ');
      const alvo = norm(nomeCol);

      // 1. Acha o <th> que contém o texto da coluna
      const allThs = [...document.querySelectorAll('table th, thead th')];
      let targetTh = null;

      // Busca exata primeiro, depois parcial
      targetTh = allThs.find(th => norm(th.textContent || '') === alvo);
      if (!targetTh) {
        targetTh = allThs.find(th => norm(th.textContent || '').includes(alvo));
      }
      if (!targetTh) {
        targetTh = allThs.find(th => alvo.includes(norm(th.textContent || '').replace(/[^a-z0-9 ]/g, '').trim()));
      }

      if (!targetTh) {
        return {
          idx: -1,
          motivo: 'th não encontrado',
          disponiveis: allThs.slice(0, 20).map(t => norm(t.textContent || '').substring(0, 40)),
        };
      }

      const thRect   = targetTh.getBoundingClientRect();
      const thCenterX = thRect.left + thRect.width / 2;

      // ───────────────────────────────────────────────────────────────────
      // 2. CRÍTICO: pega a tabela DONA do <th> para calibrar o índice.
      //    ANTES: document.querySelector('table tbody tr') retornava a 1ª linha
      //    do calendário (43 células) → índice errado para turmas com 3+ colunas.
      //    AGORA:  targetTh.closest('table') garante mesma tabela em 100% dos casos.
      // ───────────────────────────────────────────────────────────────────
      const targetTable = targetTh.closest('table');
      if (!targetTable) {
        return { idx: -1, motivo: 'tabela pai do th não encontrada', thFound: targetTh.textContent?.trim() };
      }

      const firstRow = targetTable.querySelector('tbody tr');
      if (!firstRow) {
        return { idx: -1, motivo: 'nenhuma linha de dados na tabela de alunos', thFound: targetTh.textContent?.trim() };
      }

      const tds = [...firstRow.querySelectorAll('td')];
      if (!tds.length) {
        return { idx: -1, motivo: 'nenhuma td na primeira linha', thFound: targetTh.textContent?.trim() };
      }

      // 3. Acha o td cuja posição horizontal está mais próxima do centro do th
      let bestIdx  = -1;
      let bestDist = Infinity;
      const debug  = [];
      for (let i = 0; i < tds.length; i++) {
        const rect    = tds[i].getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const dist    = Math.abs(centerX - thCenterX);
        debug.push({ i, centerX: Math.round(centerX), dist: Math.round(dist) });
        if (dist < bestDist) { bestDist = dist; bestIdx = i; }
      }

      // ─────────────────────────────────────────────────────────────────
      // 4. VALIDAÇÃO CRUZADA: confirma que o th da coluna escolhida bate
      //    com o nome esperado. Proteção dupla contra erro silencioso.
      // ─────────────────────────────────────────────────────────────────
      const allThsInTable = [...targetTable.querySelectorAll('thead th')];
      const tdChosenCX    = tds[bestIdx].getBoundingClientRect().left + tds[bestIdx].getBoundingClientRect().width / 2;
      const confirmTh     = allThsInTable.find(th => {
        const r = th.getBoundingClientRect();
        return Math.abs((r.left + r.width / 2) - tdChosenCX) < 35;
      });
      const confirmNome = confirmTh ? norm(confirmTh.textContent || '') : '';
      const confirmOk   = confirmNome.includes(alvo) || alvo.includes(confirmNome.replace(/[^a-z0-9 ]/g, '').trim());

      return {
        idx:        bestIdx,
        thFound:    targetTh.textContent?.trim(),
        confirmTh:  confirmTh?.textContent?.trim() || '(não confirmado)',
        confirmOk,
        thCenterX:  Math.round(thCenterX),
        tdCount:    tds.length,
        bestDist:   Math.round(bestDist),
        via:        'bounding-rect-same-table',
        debug,
      };
    }, targetColuna);

    console.log(`[educadf.notas] Coluna "${targetColuna}" → td[${colunaIdx.idx}] via ${colunaIdx.via || 'global'}`);
    if (colunaIdx.thCenterX !== undefined) {
      console.log(`  thCenterX=${colunaIdx.thCenterX}px | tdCount=${colunaIdx.tdCount} | bestDist=${colunaIdx.bestDist}px`);
      console.log(`  confirmTh="${colunaIdx.confirmTh}" | confirmOk=${colunaIdx.confirmOk}`);
    }

    if (colunaIdx.idx < 0) {
      const dispStr = (colunaIdx.disponiveis || []).join(' | ');
      console.error(
        `[educadf.notas] ❌ Coluna "${targetColuna}" não encontrada na tabela. ` +
        `Motivo: ${colunaIdx.motivo}. ` +
        `Cabeçalhos disponíveis: ${dispStr}`
      );
      totalErros += alunos.length;
      continue;
    }

    // ── FAIL-SAFE: aborta se a validação cruzada falhar ──────────────────
    if (colunaIdx.confirmOk === false) {
      console.error(
        `[educadf.notas] ❌ VALIDAÇÃO CRUZADA FALHOU: esperava coluna "${targetColuna}" ` +
        `mas td[${colunaIdx.idx}] corresponde ao th "${colunaIdx.confirmTh}". ` +
        `Pulando esta coluna para evitar lançar notas no lugar errado.`
      );
      totalErros += alunos.length;
      continue;
    }

    // Pré-carrega todos os REs visíveis na tabela apenas uma vez
    if (c === 0) {
      const resEducaDF = await page.evaluate(() => {
        const normRE = s => String(s || '').trim().replace(/^0+/, '');
        const rows = [...document.querySelectorAll('table tbody tr, tbody tr')];
        const found = new Set();
        for (const row of rows) {
          const cells = [...row.querySelectorAll('td')];
          if (cells.length >= 4 && cells.length <= 15) {
            cells.slice(0, 2).forEach(c => {
              const t = normRE(c.textContent?.trim() || '');
              if (/^\d{4,7}$/.test(t)) found.add(t);
            });
          }
        }
        return [...found];
      });
      console.log(`[educadf.notas] REs encontrados no EDUCADF: [${resEducaDF.slice(0, 10).join(', ')}${resEducaDF.length > 10 ? '...' : ''}] (${resEducaDF.length} total)`);
    }

    for (const aluno of alunos) {
      if (aluno.nota === null || aluno.nota === undefined) {
        console.log(`  → [${aluno.re || aluno.nome}] sem nota na coluna "${targetColuna}" — pulando`);
        continue;
      }

      const notaStr = String(Number(aluno.nota).toFixed(1)).replace('.', ','); // ex: "3,5"
      const reNorm  = String(aluno.re || '').trim().replace(/^0+/, '');

      // ── Passo 1: encontra a linha no DOM, verifica disabled, retorna uid ─
      const linhaInfo = await page.evaluate(({ re, nome, nomeRegistro, colIdx, colName }) => {
        const norm   = s => String(s || '').toLowerCase().trim().replace(/\s+/g, ' ');
        const normRE = s => String(s || '').trim().replace(/^0+/, '');
        const reNorm = normRE(re);

        const rows = [...document.querySelectorAll('table tbody tr, tbody tr')];

        for (let rIdx = 0; rIdx < rows.length; rIdx++) {
          const row   = rows[rIdx];
          const cells = [...row.querySelectorAll('td')];
          // Ignora linhas do calendário
          if (cells.length < 4 || cells.length > 15) continue;

          const reMatch   = reNorm && cells.some(c => normRE(c.textContent?.trim() || '') === reNorm);
          const rowText   = cells.map(c => c.textContent?.trim()).join(' ');
          const nomeMatch =
            (nome && norm(rowText).includes(norm(nome))) ||
            (nomeRegistro && norm(rowText).includes(norm(nomeRegistro)));

          if (!reMatch && !nomeMatch) continue;

          const tdNota = cells[colIdx];
          if (!tdNota) return { ok: false, motivo: `célula ${colIdx} não existe na linha (max=${cells.length})` };

          const input = tdNota.querySelector('input[type="text"], input[type="number"], input');
          if (!input) return { ok: false, motivo: `sem input na célula ${colIdx}` };

          // Detecta campo desabilitado
          if (input.disabled || input.hasAttribute('disabled')) {
            return {
              ok:       false,
              disabled: true,
              motivo:   `campo desabilitado no EDUCADF para a coluna ${colName} (aluno ausente no dia)`,
            };
          }

          const uid = `notas-aluno-${rIdx}-${colIdx}`;
          input.setAttribute('data-notas-uid', uid);
          input.scrollIntoView({ block: 'center' });

          return { ok: true, uid, via: reMatch ? 're-match' : 'nome-match' };
        }

        return { ok: false, motivo: `RE="${reNorm}" não encontrado no EDUCADF` };
      }, { re: aluno.re, nome: aluno.nome, nomeRegistro: aluno.nome_registro || '', colIdx: colunaIdx.idx, colName: targetColuna });

      if (!linhaInfo.ok) {
        totalErros++;
        if (linhaInfo.disabled) {
          // Campo desabilitado: aluno estava ausente no dia da avaliação
          alunosDesabilitados.push({ nome: aluno.nome, re: aluno.re });
          console.warn(`  🚫 ${aluno.nome} → campo desabilitado (ausente no dia)`);
        } else {
          alunosNaoEncontrados.push({ nome: aluno.nome, re: aluno.re, motivo: linhaInfo.motivo });
          console.warn(`  ⚠️  ${aluno.nome} → ${linhaInfo.motivo}`);
        }
        continue;
      }

      // ── Passo 2: Playwright nativo pressSequentially (keydown+keypress+keyup+input por char) ──
      // fill() apenas dispara 'input' genérico; Angular desta tela precisa de keystrokes reais.
      try {
        const inputLoc = page.locator(`[data-notas-uid="${linhaInfo.uid}"]`);
        await inputLoc.scrollIntoViewIfNeeded().catch(() => {});
        await inputLoc.click({ clickCount: 3 });     // seleciona texto existente
        await inputLoc.pressSequentially(notaStr, { delay: 40 }); // tecla a tecla → Angular detecta
        await page.keyboard.press('Tab');            // blur → trigger change/validation

        // Garante que Angular processou blur + change (segurança extra)
        await page.evaluate((uid) => {
          const el = document.querySelector(`[data-notas-uid="${uid}"]`);
          if (el) {
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new FocusEvent('blur',  { bubbles: true }));
          }
        }, linhaInfo.uid);

        await page.waitForTimeout(200); // Angular processar

        totalPreenchidos++;
        console.log(`  ✔ ${String(aluno.nome).padEnd(45)} RE=${aluno.re || '?'}  nota=${notaStr}  (${linhaInfo.via})`);
      } catch (e) {
        totalErros++;
        alunosNaoEncontrados.push({ nome: aluno.nome, re: aluno.re, motivo: `Falha ao preencher input: ${e.message?.substring(0, 120)}` });
        console.warn(`  ⚠️  ${aluno.nome} → Falha no fill: ${e.message?.substring(0, 120)}`);
      }
    }

    await session.screenshot(`notas_07b_${targetColuna.replace(/[^a-z0-9]/gi, '_')}_preenchida`);

    } // FIM do loop de colunas (design antigo)
  } // FIM else (design antigo)

    // ── 7c. SALVAR — botão verde no canto inferior direito ─────────────────
    // O EDUCADF exige clicar "Salvar" após preencher as notas.
    // Aguardamos Angular processar todos os events antes de clicar.
    console.log('[educadf.notas] Aguardando Angular processar inputs...');
    await session.delay(1500);

    // Rola até o final da página para garantir que o botão esteja visível
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await session.delay(800);
    await session.screenshot('notas_07c_antes_salvar');

    console.log('[educadf.notas] Clicando em SALVAR...');
    let salvarClicado = false;

    // Tentativa 1: Playwright nativo — botão verde "Salvar" (btn-success)
    const seletoresSalvar = [
      "button.btn-success:has-text('Salvar')",
      "button.btn-success:has-text('salvar')",
      "button:has-text('Salvar')",
      "button.btn-success",
    ];

    for (const sel of seletoresSalvar) {
      try {
        const loc = page.locator(sel).last(); // .last() pega o do canto inferior direito
        if (await loc.count() > 0 && await loc.isVisible({ timeout: 3000 })) {
          await loc.scrollIntoViewIfNeeded().catch(() => {});
          await loc.click({ timeout: 10000, force: false });
          salvarClicado = true;
          console.log(`[educadf.notas] ✅ Salvar clicado via: "${sel}"`);
          break;
        }
      } catch (e) {
        console.warn(`  [Salvar] seletor "${sel}" falhou: ${e.message}`);
      }
    }

    // Tentativa 2: JS evaluate com scroll preciso
    if (!salvarClicado) {
      const jsResult = await page.evaluate(() => {
        // Busca todos os botões que contenham "salvar" (case insensitive)
        const todos = [...document.querySelectorAll('button')];
        const btn   = todos.reverse().find(b => {
          // .reverse() para pegar o último (canto inferior direito)
          const t = (b.textContent || '').toLowerCase().trim();
          return (t === 'salvar' || t.startsWith('salvar')) && !b.disabled;
        });
        if (btn) {
          btn.scrollIntoView({ block: 'end', behavior: 'instant' });
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          return { ok: true, texto: btn.textContent?.trim() };
        }
        // Fallback: qualquer btn-success visível na parte inferior
        const btsSuc = [...document.querySelectorAll('button.btn-success')].filter(b => !b.disabled);
        if (btsSuc.length) {
          const last = btsSuc[btsSuc.length - 1];
          last.scrollIntoView({ block: 'end', behavior: 'instant' });
          last.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          return { ok: true, texto: last.textContent?.trim(), via: 'btn-success-fallback' };
        }
        return { ok: false };
      });

      if (jsResult.ok) {
        salvarClicado = true;
        console.log(`[educadf.notas] ✅ Salvar clicado via JS evaluate: "${jsResult.texto}" (${jsResult.via || 'texto'})`);
      } else {
        console.warn('[educadf.notas] ⚠️ Botão SALVAR não encontrado por nenhum método.');
      }
    }

    // Aguarda o servidor confirmar o save (rede Angular)
    await session.delay(salvarClicado ? 4000 : 1500);
    await session.screenshot('notas_08_finalizado');
    } // FIM if (!importadoViaCsv)

    const ok = totalPreenchidos > 0;
    console.log(`\n[educadf.notas] ✅ Concluído: ${totalPreenchidos} notas preenchidas, ${totalErros} erros.`);

    return {
      ok,
      totalPreenchidos,
      totalErros,
      alunosNaoEncontrados,
      alunosDesabilitados,
      message: ok
        ? `${totalPreenchidos} notas exportadas para EDUCADF — ${plano.turmas} · ${plano.bimestre}.`
        : `Nenhuma nota foi exportada. ${totalErros} erros.`,
      durationMs: Date.now() - startedAt,
    };

  } catch (err) {
    await session.screenshot('notas_erro').catch(() => {});
    console.error(`[educadf.notas] ❌ Erro: ${err.message}`);
    return {
      ok: false,
      message: `Erro durante exportação de notas: ${err.message}`,
      durationMs: Date.now() - startedAt,
      errorCode: err.errorCode || 'NOTAS_EXPORT_ERROR',
    };
  }
}

export default { exportarPAPEducaDF, exportarNotasEducaDF };
