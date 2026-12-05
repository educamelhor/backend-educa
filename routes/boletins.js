// api/routes/boletins.js
// ============================================================================
// Geração de PDF dos BOLETINS via Playwright
// - Rotas:
//     POST /api/boletins/gerar        → (fluxo clássico, com validação de escola)
//     POST /api/boletins/gerar-turma  → (boletins da turma inteira, injeta token/localStorage)
// - Robusteza:
//     • Fallbacks no page.goto (diferentes waitUntil)
//     • Espera explícita pelo #render-completo (com grace period)
//     • Fechamento garantido do browser (try/finally)
//     • Variáveis de ambiente para BASE_URL e PRINT_SECRET
// - Segurança/escopo:
//     • Confere se a turma pertence à escola do usuário (req.user.escola_id)
// ============================================================================

import express from "express";
import { chromium } from "playwright";
import pool from "../db.js";

const router = express.Router();

// -----------------------------------------------------------------------------
// Middleware simples para validar que req.user.escola_id existe
// (assume que algum auth middleware anterior já populou req.user)
// -----------------------------------------------------------------------------
function verificarEscola(req, res, next) {
  if (!req.user || !req.user.escola_id) {
    return res.status(403).json({ error: "Acesso negado: escola não definida." });
  }
  next();
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// Gerenciamento de Browser Aquecido + Semáforo de Concorrência
// Evita cold-start de 2–4s a cada turma impressa e impede OOM por múltiplos Chromiums.
// -----------------------------------------------------------------------------
const MAX_CONCURRENT_PRINTS = Number(process.env.BOLETINS_MAX_CONCURRENCY || 2);
const IDLE_BROWSER_TTL_MS = 5 * 60 * 1000; // Fecha Chromium após 5 min ocioso

let sharedBrowser = null;
let launchingBrowserPromise = null;
let idleCloseTimer = null;
let activePrintJobs = 0;
const waitQueue = [];

function clearIdleTimer() {
  if (idleCloseTimer) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
}

function scheduleIdleClose() {
  clearIdleTimer();
  if (activePrintJobs > 0 || !sharedBrowser) return;
  idleCloseTimer = setTimeout(async () => {
    if (activePrintJobs === 0 && sharedBrowser) {
      const b = sharedBrowser;
      sharedBrowser = null;
      try {
        await b.close();
      } catch {
        // noop
      }
    }
  }, IDLE_BROWSER_TTL_MS);
  if (typeof idleCloseTimer.unref === "function") idleCloseTimer.unref();
}

function acquirePrintSlot() {
  if (activePrintJobs < MAX_CONCURRENT_PRINTS) {
    activePrintJobs++;
    clearIdleTimer();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waitQueue.push(resolve);
  });
}

function releasePrintSlot() {
  if (waitQueue.length > 0) {
    const next = waitQueue.shift();
    next();
    return;
  }
  activePrintJobs = Math.max(0, activePrintJobs - 1);
  scheduleIdleClose();
}

async function launchBrowser() {
  return chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-software-rasterizer",
      "--no-zygote",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-breakpad",
      "--disable-component-extensions-with-background-pages",
      "--disable-ipc-flooding-protection",
      "--disable-renderer-backgrounding",
      "--mute-audio",
    ],
  });
}

async function getSharedBrowser() {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  if (!launchingBrowserPromise) {
    launchingBrowserPromise = launchBrowser()
      .then((browser) => {
        sharedBrowser = browser;
        browser.on("disconnected", () => {
          if (sharedBrowser === browser) {
            sharedBrowser = null;
          }
        });
        return browser;
      })
      .finally(() => {
        launchingBrowserPromise = null;
      });
  }
  return launchingBrowserPromise;
}

/**
 * Tenta navegar para a URL com estratégias de espera diferentes.
 */
async function robustGoto(page, url) {
  const TIMEOUT = 120_000;
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: TIMEOUT });
    return;
  } catch (_) {
    // continua para fallback
  }
  try {
    await page.goto(url, { waitUntil: "load", timeout: TIMEOUT });
    return;
  } catch (_) {
    // continua para fallback
  }
  await page.goto(url, { waitUntil: "networkidle", timeout: TIMEOUT });
}

/**
 * Espera pelo seletor #render-completo OU falha imediatamente se #render-erro aparecer
 * (impedindo emissão de PDF falso "Nenhum aluno encontrado" em caso de falha de API).
 */
async function waitRenderComplete(page) {
  await page.waitForFunction(
    () => Boolean(document.querySelector("#render-completo") || document.querySelector("#render-erro")),
    { timeout: 120_000 }
  );

  const erroMsg = await page.evaluate(() => {
    const el = document.querySelector("#render-erro");
    if (!el) return null;
    return el.getAttribute("data-error") || el.textContent || "Falha ao carregar dados do boletim.";
  });

  if (erroMsg) {
    const err = new Error(`Falha ao carregar dados da turma para o boletim: ${erroMsg}`);
    err.statusCode = 502;
    throw err;
  }

  // Aguarda todas as imagens serem completamente carregadas
  await page.evaluate(() => {
    return Promise.all(
      Array.from(document.images).map((img) => {
        if (img.complete) return Promise.resolve();
        return new Promise((resolve) => {
          img.onload = resolve;
          img.onerror = resolve;
        });
      })
    );
  });

  // Grace period curto para fontes terminarem de estabilizar
  await new Promise((r) => setTimeout(r, 350));
}

async function enablePrintMedia(page) {
  await page.emulateMedia({ media: "print" });
}

async function makePDF(page) {
  return page.pdf({
    format: "A4",
    landscape: true,
    printBackground: true,
    margin: { top: "28mm", bottom: "10mm", left: "18mm", right: "18mm" },
    preferCSSPageSize: false,
  });
}

async function renderBoletimPdf({ url, token, escola_id }) {
  await acquirePrintSlot();
  let context = null;
  try {
    let browser = await getSharedBrowser();
    try {
      context = await browser.newContext();
    } catch {
      // Se o processo Chromium desconectou no exato instante, relança uma vez
      sharedBrowser = null;
      browser = await getSharedBrowser();
      context = await browser.newContext();
    }

    const page = await context.newPage();
    await page.addInitScript(
      ({ tk, escId }) => {
        try {
          localStorage.setItem("token", tk || "");
          if (escId) localStorage.setItem("escola_id", String(escId));
        } catch {
          // ignore storage errors
        }
      },
      { tk: token, escId: escola_id }
    );

    await enablePrintMedia(page);
    await robustGoto(page, url);
    await waitRenderComplete(page);
    await enablePrintMedia(page);

    return await makePDF(page);
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    releasePrintSlot();
  }
}

// -----------------------------------------------------------------------------
// Utiliza BASE_URL e PRINT_SECRET do ambiente (com defaults seguros em dev)
// -----------------------------------------------------------------------------
const BASE_URL = process.env.PRINT_BASE_URL || "http://localhost:5173";
const PRINT_SECRET = process.env.PRINT_SECRET || "123456";

// ============================================================================
// ROTA 1: POST /api/boletins/gerar
// - Fluxo consolidado (gera PDF a partir de uma turma)
// ============================================================================
router.post("/gerar", verificarEscola, async (req, res) => {
  const { turma_id, ano } = req.body;
  const { escola_id } = req.user;

  if (!turma_id) {
    return res.status(400).json({ error: "turma_id obrigatório" });
  }

  try {
    // 1) Verifica se a turma pertence à escola do usuário
    const [[turma]] = await pool.query(
      "SELECT id FROM turmas WHERE id = ? AND escola_id = ?",
      [turma_id, escola_id]
    );
    if (!turma) {
      return res.status(403).json({
        error: "Turma não encontrada ou não pertence à sua escola.",
      });
    }

    // 2) Token do header (Authorization: Bearer <token>)
    const authHeader = req.headers.authorization || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");

    // 3) Monta a URL de impressão (inclui ano se fornecido)
    const requestOrigin = req.headers.origin || (req.headers.referer ? new URL(req.headers.referer).origin : null);
    const finalBaseUrl = process.env.PRINT_BASE_URL || requestOrigin || BASE_URL;
    const anoParam = ano ? `&ano=${encodeURIComponent(ano)}` : "";
    const url = `${finalBaseUrl}/print/boletins?turma_id=${encodeURIComponent(
      turma_id
    )}&secret=${encodeURIComponent(PRINT_SECRET)}${anoParam}`;

    const pdfBuffer = await renderBoletimPdf({ url, token, escola_id });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=Boletins_Turma_${turma_id}.pdf`
    );
    return res.send(pdfBuffer);
  } catch (error) {
    console.error("Erro ao gerar PDF com Playwright:", error);
    const status = error?.statusCode || 500;
    return res.status(status).json({ error: "Erro ao gerar PDF", message: error.message });
  }
});

// ============================================================================
// ROTA 2: POST /api/boletins/gerar-turma
// ============================================================================
router.post("/gerar-turma", verificarEscola, async (req, res) => {
  const { turma_id, ano } = req.body;
  const { escola_id } = req.user;

  if (!turma_id) {
    return res.status(400).json({ error: "turma_id obrigatório" });
  }

  try {
    const [[turma]] = await pool.query(
      "SELECT id FROM turmas WHERE id = ? AND escola_id = ?",
      [turma_id, escola_id]
    );
    if (!turma) {
      return res.status(403).json({
        error: "Turma não encontrada ou não pertence à sua escola.",
      });
    }

    const authHeader = req.headers.authorization || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");

    const requestOrigin = req.headers.origin || (req.headers.referer ? new URL(req.headers.referer).origin : null);
    const finalBaseUrl = process.env.PRINT_BASE_URL || requestOrigin || BASE_URL;
    const anoParam = ano ? `&ano=${encodeURIComponent(ano)}` : "";
    const url = `${finalBaseUrl}/print/boletins?turma_id=${encodeURIComponent(
      turma_id
    )}&secret=${encodeURIComponent(PRINT_SECRET)}${anoParam}`;

    const pdfBuffer = await renderBoletimPdf({ url, token, escola_id });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=Boletins_Turma_${turma_id}.pdf`
    );
    return res.send(pdfBuffer);
  } catch (error) {
    console.error("Erro ao gerar PDF de turma com Playwright:", error);
    const status = error?.statusCode || 500;
    return res.status(status).json({ error: "Erro ao gerar PDF da turma", message: error.message });
  }
});

// ============================================================================
// ROTA 3: POST /api/boletins/gerar-aluno
// ============================================================================
router.post("/gerar-aluno", verificarEscola, async (req, res) => {
  const { turma_id, aluno_id, ano } = req.body;
  const { escola_id } = req.user;

  if (!turma_id || !aluno_id) {
    return res.status(400).json({ error: "turma_id e aluno_id são obrigatórios" });
  }

  try {
    const [[turma]] = await pool.query(
      "SELECT id FROM turmas WHERE id = ? AND escola_id = ?",
      [turma_id, escola_id]
    );
    if (!turma) {
      return res.status(403).json({
        error: "Turma não encontrada ou não pertence à sua escola.",
      });
    }

    const authHeader = req.headers.authorization || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");

    const requestOrigin = req.headers.origin || (req.headers.referer ? new URL(req.headers.referer).origin : null);
    const finalBaseUrl = process.env.PRINT_BASE_URL || requestOrigin || BASE_URL;
    const anoParam = ano ? `&ano=${encodeURIComponent(ano)}` : "";
    const url = `${finalBaseUrl}/print/boletins?turma_id=${encodeURIComponent(
      turma_id
    )}&aluno_id=${encodeURIComponent(aluno_id)}&secret=${encodeURIComponent(PRINT_SECRET)}${anoParam}`;

    const pdfBuffer = await renderBoletimPdf({ url, token, escola_id });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=Boletim_${aluno_id}.pdf`
    );
    return res.send(pdfBuffer);
  } catch (error) {
    console.error("Erro ao gerar PDF de aluno com Playwright:", error);
    const status = error?.statusCode || 500;
    return res.status(status).json({ error: "Erro ao gerar PDF do aluno", message: error.message });
  }
});

export default router;
