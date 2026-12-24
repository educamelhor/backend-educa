# 🛡️ DOSSIÊ DE BLINDAGEM CURRICULAR — COLEÇÃO EDUCA.MELHOR (`SSP v3.0`)
### Fundamentação Legal, Avaliativa e Interdisciplinar para Redes Públicas e Escolas Privadas

> **Finalidade Institucional:** Este documento fornece a mantenedores, diretores pedagógicos, coordenadores escolares e secretarias de educação o **respaldo técnico-normativo** que garante a integridade, a ordem bimestral e a padronização nacional da grade curricular do **EDUCA.MELHOR** (6º Ano EF ao 3º Ano EM).

---

## 1. O ESCUDO TÉCNICO-REGULATÓRIO DE 4 CAMADAS

A arquitetura curricular do **EDUCA.MELHOR** não deriva de preferência autoral nem de livros didáticos legados: ela é construída e auditada automaticamente sobre **quatro camadas documentadas e rastreáveis**:

### Camada 1 — Lastro Legal Federal Obrigatório (Incontestável)
- **`BNCC` (*Base Nacional Comum Curricular*):** 100% dos códigos oficiais do Ensino Fundamental (Resolução CNE/CP nº 2/2017) e do Ensino Médio (Resolução CNE/CP nº 4/2018) vinculados capítulo a capítulo e validados automaticamente pelo auditor `validate_indices.py` (zero código omitido, zero código inexistente).
- **`LDB` (*Lei de Diretrizes e Bases da Educação Nacional* — Lei nº 9.394/1996) e `DCN` (*Diretrizes Curriculares Nacionais*):** Garantia do direito à aprendizagem básica e progressão espiral em todo o território nacional.
- **Lei Federal nº 14.945/2024 (Reforma do Ensino Médio):** Estruturação da Formação Geral Básica (`FGB`) com carga horária mínima de **2.400 horas**, assegurando a presença disciplinar robusta de Matemática, Língua Portuguesa, Língua Inglesa, História, Geografia, Biologia, Física, Química, Arte, Filosofia e Sociologia.
- **Leis Federais nº 10.639/2003 e nº 11.645/2008:** Transversalidade estrutural de História e Cultura Afro-Brasileira, Africana (`🌍`) e Indígena (`🪶`) presente em todas as disciplinas e anos letivos, com seções dedicadas (`:::afro` e `:::indigena`) e subtópicos epistemologicamente integrados ao conteúdo científico, matemático, histórico e linguístico.

### Camada 2 — Lastro das Avaliações Externas Oficiais (`SAEB`/`IDEB` e `ENEM`)
- **Ensino Fundamental (`6º ao 9º ano`):** Cada capítulo e bateria de exercícios (`:::questao`) nasce vinculado aos **Descritores da Matriz de Referência do `SAEB` (*Sistema de Avaliação da Educação Básica* — INEP)** que determinam o **`IDEB` (*Índice de Desenvolvimento da Educação Básica*)** da escola e da rede.
- **Ensino Médio (`1ª à 3ª série`):** Progressão calibrada às **Competências e Habilidades do `ENEM` (*Exame Nacional do Ensino Médio*)** e dos grandes vestibulares/seriados nacionais, com conteúdos extras de alta exigência (como *Números Complexos e Divisão de Polinômios* no 3º EM) explicitamente rotulados como **`[APROFUNDAMENTO VESTIBULAR]`** sem jamais distorcer o núcleo obrigatório `BNCC`.
- **Integração Diagnóstica (`Educa-Scan OMR` + `EDUCA MOBILE`):** Todas as baterias de exercícios geram automaticamente matrizes ópticas (`AST_OMR.json`) por código `BNCC`. Alterar arbitrariamente a ordem dos volumes quebra a régua diagnóstica bimestral da escola inteira.

### Camada 3 — Mapa de Pré-Requisitos Interdisciplinares (A Trava Técnica)
A sequência bimestral das disciplinas é **sincronizada centralmente pela Coordenação Editorial** para que nenhuma disciplina exija uma ferramenta conceitual antes de outra disciplina tê-la ensinado:

| Disciplina Fornecedora | Conteúdo-Base Entregue | Disciplina Consumidora | Onde o Pré-Requisito é Aplicado |
|---|---|---|---|
| **Matemática** `6ano Vol. 1 Cap. 1` | Sistemas de numeração antigos (Egípcio, Babilônico, Romano, Maia) | **História** `6ano Vol. 1–2` | Cronologia em séculos romanos, Mesopotâmia e civilizações americanas |
| **Matemática** `6ano Vol. 2–3` | Números decimais, porcentagem, SI e volume | **Ciências** `6ano Vol. 1–4` *(qualitativo no Vol. 1, quantitativo após Vol. 2–3)* | Grandezas físicas, densidade, escalas e dados sanitários |
| **Matemática** `7ano Vol. 2 Cap. 3–4` | Equações do 1º grau, proporcionalidade e escalas cartográficas | **Ciências** `8ano Vol. 1` · **Geografia** `6ano–7ano` | Cálculo de potência elétrica ($P = U \cdot I$, $\text{kWh}$) e escalas de mapas |
| **Matemática** `8ano Vol. 1 Cap. 1` | Potências negativas e Notação Científica ($a \cdot 10^n$) | **Ciências** `9ano Vol. 1 e 4` · **Física/Química** `1em` | Escala atômica ($10^{-10}\text{ m}$) e distâncias astronômicas (UA / ano-luz) |
| **Matemática** `9ano Vol. 4 Cap. 7` | Probabilidade de eventos independentes e regra do produto | **Ciências** `9ano Vol. 3 Cap. 5` · **Biologia** `EM` | 1ª Lei de Mendel, heredogramas e genética populacional |
| **História** `6ano Vol. 1 Cap. 3` | Arqueologia brasileira, fósseis e *Terra Preta de Índio* | **Ciências** `6ano Vol. 4 Cap. 8` | Pedogênese, manejo do solo amazônico e fossilização em rochas sedimentares |
| **Matemática** `6ano Vol. 2–3` | Frações, decimais, escala e plantas baixas (`EF06MA24`, `EF06MA28`) | **Geografia** `6ano Vol. 2 Cap. 3` · **Ciências** `6ano` | Escalas cartográficas numéricas, perfis topográficos e grandezas físicas |
| **História** `7ano Vol. 3–4` / `8ano Vol. 4` | Formação colonial do Brasil e Conferência de Berlim (Partilha da África) | **Geografia** `7ano Vol. 1` · `8ano Vol. 4 Cap. 7` | Expansão territorial brasileira e fronteiras artificiais/geopolítica africana |
| **Língua Portuguesa** `6ano–9ano` | Gêneros de divulgação científica, argumentação (`D7`–`D8`) e síntese (`D1`–`D21`) | **Todas as Disciplinas** (`6ano`–`3em`) | Leitura inferencial de enunciados, gráficos/infográficos e escrita dissertativo-argumentativa |
| **Língua Inglesa** `6ano–3em` | Eixo Oralidade `[🎧 Listening & Speaking]` + Leitura Científica | **Ciências / Exatas / Humanas** `EM` | Leitura de artigos STEM, infográficos globais e preparação `CEFR Pre-A1 → B2` |
| **Arte & Educação Física** `6ano–3em` | Elementos visuais/sonoros, patrimônio, corpo e fisiologia do esforço | **História / Ciências / Português** (`6ano`–`3em`) | Grafismos/patrimônio afro-indígena, anatomia/sistema locomotor e repertório `ENEM LC-C3/C4` |
| **Matemática** `1em–2em` | Funções (Afim, Quadrática, Exponencial/Log), Trigonometria e Probabilidade | **Física / Química / Biologia** `1em–3em` | Cinemática (MRU/MRUV), vetores, escala de pH, meia-vida radioativa e Genética Mendeliana |
| **Física ↔ Química ↔ Biologia** `1em–3em` | Termodinâmica/Termoquímica, Eletromagnetismo/Eletroquímica e Bioquímica Orgânica | **Ciências da Natureza EM** | Sincronia plena nas 26 habilidades `EM13CNT` sem duplicidades nem lacunas de pré-requisito |
| **Filosofia ↔ Sociologia** `1em–3em` | Epistemologia, Contratualismo, Teoria Crítica, Pensamento Social Brasileiro e Decolonialidade | **História / Geografia / Redação ENEM** | Repertório sociocultural produtivo (`ENEM Redação C2–C5`) e sincronia total nas 32 `EM13CHS` |

### Camada 4 — Neutralidade Nacional (*White-Label*) + Anexos de Aderência Estadual
- **Livro do Estudante e do Professor (100% Nacional):** É estritamente proibido mencionar qualquer secretaria estadual/municipal (`SEEDF`, `SEDUC`, etc.) no miolo da coleção. O material pode ser adotado imediatamente por escolas particulares ou redes públicas em qualquer unidade da federação.
- **Anexos Regionais Desacoplados (`00-planejamento/aderencia_curriculo_*.md`):** Para apresentações institucionais ou licitações locais (como o *Currículo em Movimento do DF*), a Coordenação fornece um **Caderno de Correlação "De-Para"** externo comprovando 100% de aderência sem engessar o livro nacional.

---

## 2. MATRIZ CONSOLIDADA DOS 13 MÓDULOS AUDITADOS E CONGELADOS (`v3.0` — 100% DA EDUCAÇÃO BÁSICA `6ano`–`3em`)

| Disciplina | Segmento | Volumes | Capítulos | Habilidades `BNCC` Auditadas | Schema `matriz_bncc.csv` | Validador `validate_indices.py` |
|---|---|:---:|:---:|---|---|---|
| **Matemática** | `6ano`–`3em` | 28 | 56 | **164 / 164** (`121 EF` + `43 EM13MAT`) | 12 colunas (`BNCC+SAEB+ENEM`) | ✅ 100% Aprovado |
| **Língua Portuguesa** | `6ano`–`3em` | 28 | 56 | **267 / 267** (`185 EF` + `54 EM13LP` + `28 EM13LGG`) | 12 colunas (`BNCC+SAEB+ENEM`) | ✅ 100% Aprovado |
| **Ciências da Natureza** | `6ano`–`9ano` | 16 | 32 | **63 / 63** (`EF06CI`–`EF09CI`) | 12 colunas (`BNCC+SAEB`) | ✅ 100% Aprovado |
| **História** | `6ano`–`3em` | 28 | 61 | **131 / 131** (`99 EF` + `32 EM13CHS`) | 12 colunas (`BNCC+SAEB+ENEM`) | ✅ 100% Aprovado |
| **Geografia** | `6ano`–`3em` | 28 | 56 | **99 / 99** (`67 EF` + `32 EM13CHS`) | 12 colunas (`BNCC+SAEB+ENEM`) | ✅ 100% Aprovado |
| **Língua Inglesa** | `6ano`–`3em` | 28 | 56 | **116 / 116** (`88 EF` + `28 EM13LGG`) | 12 colunas (`BNCC+SAEB+ENEM+CEFR`) | ✅ 100% Aprovado |
| **Arte** | `6ano`–`3em` | 28 | 56 | **63 / 63** (`35 EF69AR` + `28 EM13LGG`) | 12 colunas (`BNCC+ENEM LC-C4`) | ✅ 100% Aprovado |
| **Educação Física** | `6ano`–`3em` | 28 | 56 | **70 / 70** (`42 EF67/89EF` + `28 EM13LGG`) | 12 colunas (`BNCC+ENEM LC-C3`) | ✅ 100% Aprovado |
| **Biologia** | `1em`–`3em` | 12 | 24 | **26 / 26** (`EM13CNT101`–`310`, eixo Biologia) | 12 colunas (`BNCC+ENEM CN`) | ✅ 100% Aprovado |
| **Física** | `1em`–`3em` | 12 | 24 | **26 / 26** (`EM13CNT101`–`310`, eixo Física) | 12 colunas (`BNCC+ENEM CN`) | ✅ 100% Aprovado |
| **Química** | `1em`–`3em` | 12 | 24 | **26 / 26** (`EM13CNT101`–`310`, eixo Química) | 12 colunas (`BNCC+ENEM CN`) | ✅ 100% Aprovado |
| **Filosofia** | `1em`–`3em` | 12 | 24 | **32 / 32** (`EM13CHS101`–`606`, eixo Filosofia) | 12 colunas (`BNCC+ENEM CH`) | ✅ 100% Aprovado |
| **Sociologia** | `1em`–`3em` | 12 | 24 | **32 / 32** (`EM13CHS101`–`606`, eixo Sociologia) | 12 colunas (`BNCC+ENEM CH`) | ✅ 100% Aprovado |
| **TOTAL CONGELADO (`13/13` — 100% EF II + EM)** | — | **272** | **549** | **1.115 registros oficiais BNCC auditados** | **Unificado** | **100% Fail-Closed** |

---

## 3. GUIA DE RESPOSTAS TÉCNICAS A OBJEÇÕES DE PROFESSORES EM SALA

| Objeção Comum em Reunião Pedagógica | Resposta Institucional Blindada (Baseada em Evidência) |
|---|---|
| *"Eu prefiro dar a matéria na ordem do meu livro antigo / inverter o 2º com o 3º bimestre."* | A ordem bimestral do **EDUCA.MELHOR** não é arbitrária: ela está travada ao **Mapa de Pré-Requisitos Interdisciplinares** (Camada 3) e à régua de diagnósticos bimestrais `SAEB`/`ENEM` do `Educa-Scan`. Inverter um bimestre deixa o aluno sem base para Ciências/Geografia/Física no bimestre seguinte e invalida o relatório diagnóstico da turma. |
| *"No meu livro antigo, Equação do 2º grau e Pitágoras ficavam no 8º ano / Idade Média ficava no 7º ano / Reinos dos Seres Vivos tomavam o 7º ano inteiro."* | Livros anteriores a 2018 seguem grades pré-`BNCC`. Pela **Resolução CNE/CP nº 2/2017** (força de lei federal), Pitágoras (`EF09MA13–14`) e Equação completa do 2º grau (`EF09MA09`) são do **9º ano**; Formação Medieval (`EF06HI16–19`) fecha o **6º ano** e Modernidade/Colonização (`EF07HI01–17`) estruturam o **7º ano**; e Sistema Nervoso/Drogas (`EF06CI07–10`) pertencem ao **6º ano**, nunca ao 8º. |
| *"Faltam conteúdos de vestibular tradicional que a BNCC tirou."* | A coleção **não sacrifica a alta performance**: conteúdos clássicos de vestibulares exigentes (como *Polinômios e Complexos* no 3º EM ou *Leis de Newton* como ponte no 9º ano) estão presentes e **explicitamente rotulados** (`[APROFUNDAMENTO VESTIBULAR]` / `[PONTE PREPARATÓRIA EM]`), preservando a transparência normativa. |
| *"Esse material serve para a nossa rede estadual / municipal específica?"* | Sim. O livro adota padrão nacional *white-label* (100% `BNCC`), e entregamos em paralelo o **Anexo de Correlação Regional ("De-Para")** demonstrando que 100% dos objetivos da secretaria local estão cobertos sem regionalismos que limitem o horizonte do aluno nos exames nacionais. |
| *"Vocês estão tirando a autonomia do professor?"* | Não. O sistema padroniza **o quê e em qual bimestre** (garantindo equidade institucional entre turmas e proteção contra lacunas na troca de docentes), mas o **Caderno do Professor** e a plataforma digital oferecem total liberdade didática para o docente conduzir debates, práticas laboratoriais, projetos e mediações em sala. |
