/**
 * DashFull Easypanel Worker
 *
 * Serviço online para puxar itens dos envios Full do Mercado Livre.
 *
 * Rotas:
 * GET  /health
 * GET  /status
 * POST /sync-items
 * GET  /sync-items
 *
 * Modo contínuo:
 * WORKER_MODE=continuous
 *
 * Modo somente API:
 * WORKER_MODE=api
 */

require("dotenv").config();

const fs = require("fs");
const express = require("express");
const puppeteer = require("puppeteer-core");

const app = express();
app.use(express.json({ limit: "2mb" }));

const PORT = Number(process.env.PORT || 3000);
const FIREBASE_DB_URL = String(process.env.FIREBASE_DB_URL || "").replace(/\/$/, "");
const WORKER_MODE = String(process.env.WORKER_MODE || "continuous").toLowerCase();
const RUN_ON_START = String(process.env.RUN_ON_START || "true").toLowerCase() === "true";
const MAX_ENVIOS_POR_RODADA = Number(process.env.MAX_ENVIOS_POR_RODADA || 5);
const INTERVALO_MINUTOS = Number(process.env.INTERVALO_MINUTOS || 15);
const STALE_HOURS = Number(process.env.STALE_HOURS || 12);
const HEADLESS = String(process.env.HEADLESS || "true").toLowerCase() !== "false";
const SYNC_SECRET = String(process.env.SYNC_SECRET || "");
const PUPPETEER_EXECUTABLE_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium";

const CONTAS = [
  { nome: "EHF Distribuidora", cookie: process.env.COOKIE_EHF_DISTRIBUIDORA || "" },
  { nome: "EHF Comercio", cookie: process.env.COOKIE_EHF_COMERCIO || "" },
  { nome: "EHF Suprimentos", cookie: process.env.COOKIE_EHF_SUPRIMENTOS || "" },
  { nome: "EKN", cookie: process.env.COOKIE_EKN || "" },
];

let running = false;
let lastRun = null;
let lastResult = null;
let nextRunAt = null;

if (!FIREBASE_DB_URL) {
  console.error("FIREBASE_DB_URL não configurado.");
  process.exit(1);
}

function nowIso() {
  return new Date().toISOString();
}

function log(msg, extra = {}) {
  const line = { at: nowIso(), msg, ...extra };
  console.log(`[${line.at}] ${msg}`, Object.keys(extra).length ? extra : "");
  try {
    fs.appendFileSync("worker-log.jsonl", JSON.stringify(line) + "\n", "utf8");
  } catch (_) {}
}

function normalizarTexto(v) {
  return String(v || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function contaPorNome(nome) {
  const alvo = normalizarTexto(nome);
  return CONTAS.find(c => normalizarTexto(c.nome) === alvo);
}

function parseCookieHeader(cookieHeader) {
  return String(cookieHeader || "")
    .split(";")
    .map(p => p.trim())
    .filter(Boolean)
    .map(part => {
      const idx = part.indexOf("=");
      if (idx <= 0) return null;
      return {
        name: part.slice(0, idx).trim(),
        value: part.slice(idx + 1).trim(),
        domain: ".mercadolivre.com.br",
        path: "/",
        secure: true,
      };
    })
    .filter(Boolean);
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;

  try {
    json = text ? JSON.parse(text) : null;
  } catch (e) {
    throw new Error(`Resposta não JSON em ${url}: HTTP ${res.status} ${text.slice(0, 200)}`);
  }

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} em ${url}: ${text.slice(0, 300)}`);
  }

  return json;
}

async function patchFirebase(path, payload) {
  const url = `${FIREBASE_DB_URL}${path}.json`;
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Erro Firebase PATCH ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }

  try {
    return text ? JSON.parse(text) : null;
  } catch (_) {
    return null;
  }
}

async function putFirebase(path, payload) {
  const url = `${FIREBASE_DB_URL}${path}.json`;
  const res = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Erro Firebase PUT ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }

  try {
    return text ? JSON.parse(text) : null;
  } catch (_) {
    return null;
  }
}

async function lerEnviosFirebase() {
  const data = await fetchJson(`${FIREBASE_DB_URL}/historico_envios.json`);
  return Object.keys(data || {})
    .map(id => data[id])
    .filter(Boolean);
}

function envioOperacional(e) {
  const status = normalizarTexto([e.status, e.status_detail, e.categoria_operacional].join(" "));

  if (status.includes("cancel") || status.includes("vencido") || status.includes("expired")) return false;
  if (e.ativo_operacao === false) return false;

  const qtd = Number(e.unidades_declaradas || 0);
  if (!Number.isFinite(qtd) || qtd <= 0) return false;

  if (!e.id_envio || !e.conta) return false;

  return e.categoria_operacional === "agendado" ||
         e.categoria_operacional === "reservar_data" ||
         e.tem_data_reservada === true ||
         e.tem_data_reservada === false;
}
function erroRecente(e, force = false) {
  if (force) return false;

  const erro = e.itens_ultimo_erro;
  if (!erro || !erro.em) return false;

  const dataErro = new Date(erro.em).getTime();
  if (!dataErro || Number.isNaN(dataErro)) return false;

  const minutosDesdeErro = (Date.now() - dataErro) / 1000 / 60;
  const cooldown = Number(process.env.ERROR_COOLDOWN_MINUTES || 60);

  return minutosDesdeErro < cooldown;
}
function precisaAtualizarItens(e, force = false) {
  if (force) return true;

  const itens = e.itens || {};
  const qtdItens = Object.keys(itens).length;

  if (qtdItens === 0) return true;

  const atualizado = e.itens_atualizados_em ? new Date(e.itens_atualizados_em).getTime() : 0;
  if (!atualizado || Number.isNaN(atualizado)) return true;

  const idadeHoras = (Date.now() - atualizado) / 1000 / 60 / 60;
  return idadeHoras >= STALE_HOURS;
}

function normalizarItem(u, antigo = {}) {
  const variacao = Array.isArray(u.variation_attributes)
    ? u.variation_attributes.map(a => a.value_name || a.name || "").filter(Boolean).join(" - ")
    : "";

  const sku = String(
    u.sku ||
    u.inventory_id ||
    u.item_id ||
    u.variation_id ||
    u.id ||
    "SEM_SKU"
  ).trim();

  const titulo = [u.item_title || "Produto sem título", variacao].filter(Boolean).join(" | ");
  const declarado = Number(u.quantity || 0);

  const qtdFeita = antigo.qtd_feita != null
    ? Number(antigo.qtd_feita || 0)
    : 0;

  const statusControle = antigo.status_controle ||
    (qtdFeita >= declarado && declarado > 0 ? "Feito" : "Pendente");

  return {
    sku,
    titulo,
    declarado,
    qtd_feita: qtdFeita,
    qtd_faltante: Math.max(0, declarado - qtdFeita),
    status_controle: statusControle,
    observacao_item: antigo.observacao_item || "",
    atualizado_por: antigo.atualizado_por || "",
    atualizado_em: antigo.atualizado_em || "",
    item_id: u.item_id || "",
    variation_id: u.variation_id || "",
    inventory_id: u.inventory_id || "",
    vendas_full_30d: u.inventory_detail?.sales_quantity_full ?? "",
    vendas_30d: u.inventory_detail?.sales_thirty_days ?? "",
    aptas_caminho: u.inventory_detail?.stock_waiting_for_arrival ?? "",
    estoque_vendavel: u.inventory_detail?.stock_saleable ?? "",
    conferido: antigo.conferido === true || antigo.status_controle === "Feito" || false,
    divergencia: antigo.divergencia || "",
  };
}

async function prepararPaginaComCookie(browser, conta) {
  if (!conta.cookie) {
    throw new Error(`Cookie vazio para a conta ${conta.nome}`);
  }

  const page = await browser.newPage();

  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36"
  );

  await page.setExtraHTTPHeaders({
    "accept-language": "pt-BR,pt;q=0.9,en;q=0.8",
  });

  const cookies = parseCookieHeader(conta.cookie);
  if (!cookies.length) {
    throw new Error(`Cookie inválido/vazio para a conta ${conta.nome}`);
  }

  await page.setCookie(...cookies);
  return page;
}

function extrairUnidadesDoHtml(html) {
  const marker = "_n.ctx.r";
  const idx = html.indexOf(marker);
  if (idx < 0) return [];

  const eq = html.indexOf("=", idx);
  const start = html.indexOf("{", eq);
  if (start < 0) return [];

  let depth = 0;
  let inString = false;
  let quote = "";
  let escape = false;

  for (let i = start; i < html.length; i++) {
    const ch = html[i];

    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === quote) {
        inString = false;
        quote = "";
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }

    if (ch === "{") depth++;
    if (ch === "}") depth--;

    if (depth === 0) {
      const objText = html.slice(start, i + 1);
      const ctx = JSON.parse(objText);
      return ctx?.appProps?.pageProps?.data?.units || [];
    }
  }

  return [];
}

async function puxarItensEnvio(browser, envio) {
  const conta = contaPorNome(envio.conta);

  if (!conta) {
    throw new Error(`Conta não encontrada para envio ${envio.id_envio}: ${envio.conta}`);
  }

  if (!conta.cookie) {
    throw new Error(`Cookie não configurado no Easypanel para ${conta.nome}`);
  }

  const page = await prepararPaginaComCookie(browser, conta);
  const url = `https://myaccount.mercadolivre.com.br/shipping/inbounds/${envio.id_envio}/units`;

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });

    const atualUrl = page.url();
    const atualUrlNorm = normalizarTexto(atualUrl);

    if (atualUrlNorm.includes("login") || atualUrlNorm.includes("registration") || atualUrlNorm.includes("gz/webdevice")) {
      throw new Error(`Redirecionado para login/validação. URL atual: ${atualUrl}`);
    }

    let units = [];

    try {
      await page.waitForFunction(() => {
        return window._n &&
          window._n.ctx &&
          window._n.ctx.r &&
          window._n.ctx.r.appProps &&
          window._n.ctx.r.appProps.pageProps &&
          window._n.ctx.r.appProps.pageProps.data &&
          Array.isArray(window._n.ctx.r.appProps.pageProps.data.units);
      }, { timeout: 20000 });

      units = await page.evaluate(() => {
        return window._n.ctx.r.appProps.pageProps.data.units || [];
      });
    } catch (_) {
      const html = await page.content();
      units = extrairUnidadesDoHtml(html);
    }

    if (!Array.isArray(units) || units.length === 0) {
      throw new Error("A página abriu, mas data.units veio vazio.");
    }

    const antigos = envio.itens || {};
    const itens = {};

    for (const u of units) {
      const baseSku = String(u.sku || u.inventory_id || u.item_id || u.id || "SEM_SKU").trim();
      const item = normalizarItem(u, antigos[baseSku] || {});
      itens[item.sku] = item;
    }

    return itens;
  } finally {
    await page.close().catch(() => {});
  }
}

async function atualizarWorkerStatus(payload) {
  await patchFirebase("/worker_status/easypanel_itens", {
    ...payload,
    updated_at: nowIso(),
  }).catch(() => {});
}

async function rodarUmaRodada(options = {}) {
  if (running) {
    return {
      ok: false,
      skipped: true,
      message: "Já existe uma sincronização rodando.",
      lastRun,
      lastResult,
    };
  }

  running = true;
  lastRun = nowIso();

  const force = Boolean(options.force);
  const limit = Number(options.limit || MAX_ENVIOS_POR_RODADA);

  const result = {
    ok: true,
    started_at: lastRun,
    finished_at: null,
    force,
    limit,
    envios_operacionais: 0,
    envios_para_atualizar: 0,
    processados: 0,
    atualizados: 0,
    erros: 0,
    detalhes: [],
  };

  try {
    log("Iniciando rodada de itens", { force, limit });
    await atualizarWorkerStatus({ running: true, last_start: lastRun });

    const enviosOperacionais = (await lerEnviosFirebase()).filter(envioOperacional);
    const envios = enviosOperacionais
  .filter(e => !erroRecente(e, force))
  .filter(e => {
    const conta = contaPorNome(e.conta);

    if (!conta || !conta.cookie) {
      log(`Pulando envio ${e.id_envio}: cookie não configurado para ${e.conta}`);
      return false;
    }

    return true;
  })
  .filter(e => precisaAtualizarItens(e, force));

    result.envios_operacionais = enviosOperacionais.length;
    result.envios_para_atualizar = envios.length;

    log(`Envios operacionais: ${enviosOperacionais.length} | precisando atualizar: ${envios.length}`);

    if (envios.length === 0) {
      result.finished_at = nowIso();
      lastResult = result;
      await atualizarWorkerStatus({ running: false, last_result: result });
      return result;
    }

    const browser = await puppeteer.launch({
      headless: HEADLESS,
      executablePath: PUPPETEER_EXECUTABLE_PATH,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--window-size=1366,768",
      ],
    });

    try {
      for (const envio of envios.slice(0, limit)) {
        result.processados++;

        try {
          log(`Puxando itens do envio ${envio.id_envio}`, { conta: envio.conta });

          const itens = await puxarItensEnvio(browser, envio);
          const qtdItens = Object.keys(itens).length;

          await patchFirebase(`/historico_envios/${envio.id_envio}`, {
            itens,
            itens_qtd: qtdItens,
            itens_atualizados_em: nowIso(),
            itens_ultimo_erro: null,
          });

          result.atualizados++;
          result.detalhes.push({
            id_envio: envio.id_envio,
            conta: envio.conta,
            ok: true,
            itens: qtdItens,
          });

          log(`Itens gravados do envio ${envio.id_envio}: ${qtdItens}`);
          await new Promise(r => setTimeout(r, 1200));
        } catch (e) {
          result.erros++;
          result.detalhes.push({
            id_envio: envio.id_envio,
            conta: envio.conta,
            ok: false,
            erro: e.message,
          });

          log(`Erro no envio ${envio.id_envio}: ${e.message}`, { conta: envio.conta });

          await patchFirebase(`/historico_envios/${envio.id_envio}`, {
            itens_ultimo_erro: {
              mensagem: e.message,
              em: nowIso(),
            },
          }).catch(() => {});
        }
      }
    } finally {
      await browser.close().catch(() => {});
    }

    result.finished_at = nowIso();
    lastResult = result;

    log("Rodada finalizada", {
      processados: result.processados,
      atualizados: result.atualizados,
      erros: result.erros,
    });

    await atualizarWorkerStatus({
      running: false,
      last_result: result,
      last_finish: result.finished_at,
    });

    return result;
  } catch (e) {
    result.ok = false;
    result.erros++;
    result.error = e.message;
    result.finished_at = nowIso();
    lastResult = result;

    log(`Erro geral da rodada: ${e.message}`);
    await atualizarWorkerStatus({
      running: false,
      last_result: result,
      last_error: e.message,
    });

    return result;
  } finally {
    running = false;
  }
}

function verificarChave(req, res) {
  if (!SYNC_SECRET) return true;

  const key = req.query.key || req.headers["x-sync-key"] || req.body?.key;
  if (String(key || "") !== SYNC_SECRET) {
    res.status(401).json({ ok: false, error: "SYNC_SECRET inválido." });
    return false;
  }

  return true;
}

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "dashfull-easypanel-worker",
    time: nowIso(),
    running,
  });
});

app.get("/status", (req, res) => {
  res.json({
    ok: true,
    mode: WORKER_MODE,
    running,
    lastRun,
    lastResult,
    nextRunAt,
    config: {
      max_envios_por_rodada: MAX_ENVIOS_POR_RODADA,
      intervalo_minutos: INTERVALO_MINUTOS,
      stale_hours: STALE_HOURS,
      headless: HEADLESS,
    },
    contas: CONTAS.map(c => ({ nome: c.nome, cookie_configurado: Boolean(c.cookie) })),
  });
});

app.get("/sync-items", async (req, res) => {
  if (!verificarChave(req, res)) return;

  const result = await rodarUmaRodada({
    force: String(req.query.force || "") === "1" || String(req.query.force || "").toLowerCase() === "true",
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  });

  res.json(result);
});

app.post("/sync-items", async (req, res) => {
  if (!verificarChave(req, res)) return;

  const result = await rodarUmaRodada({
    force: req.body?.force === true,
    limit: req.body?.limit ? Number(req.body.limit) : undefined,
  });

  res.json(result);
});

function agendarLoopContinuo() {
  if (WORKER_MODE !== "continuous") {
    log("WORKER_MODE não é continuous. Serviço ficará aguardando chamadas em /sync-items.", { mode: WORKER_MODE });
    return;
  }

  const intervaloMs = Math.max(1, INTERVALO_MINUTOS) * 60 * 1000;

  const loop = async () => {
    nextRunAt = new Date(Date.now() + intervaloMs).toISOString();

    try {
      await rodarUmaRodada();
    } catch (e) {
      log(`Erro no loop contínuo: ${e.message}`);
    }

    nextRunAt = new Date(Date.now() + intervaloMs).toISOString();
    setTimeout(loop, intervaloMs);
  };

  if (RUN_ON_START) {
    setTimeout(loop, 3000);
  } else {
    nextRunAt = new Date(Date.now() + intervaloMs).toISOString();
    setTimeout(loop, intervaloMs);
  }
}

const server = app.listen(PORT, () => {
  log(`DashFull Easypanel Worker online na porta ${PORT}`, {
    mode: WORKER_MODE,
    headless: HEADLESS,
  });

  agendarLoopContinuo();
});

process.on("SIGTERM", () => {
  log("Recebido SIGTERM. Encerrando serviço.");
  server.close(() => process.exit(0));
});
