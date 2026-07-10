/**
 * DashFull Easypanel Worker v1.3.0
 *
 * O que esta versão faz:
 * - Lê envios do Firebase em /historico_envios.
 * - Processa todas as contas de forma balanceada, sem travar na EKN.
 * - Tenta buscar itens em /units.
 * - Se não encontrar, tenta /details.
 * - Normaliza tanto o formato de /units quanto o formato de /details.
 * - Salva itens no Firebase em /historico_envios/{id}/itens.
 * - Marca erros por envio e pula erros recentes por ERROR_COOLDOWN_MINUTES.
 *
 * Rotas:
 * GET  /
 * GET  /health
 * GET  /status
 * GET  /sync-items
 * POST /sync-items
 * GET  /sync
 * POST /sync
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
const MAX_ENVIOS_POR_RODADA = Number(process.env.MAX_ENVIOS_POR_RODADA || 20);
const MAX_POR_CONTA_POR_RODADA = Number(process.env.MAX_POR_CONTA_POR_RODADA || 5);
const INTERVALO_MINUTOS = Number(process.env.INTERVALO_MINUTOS || 15);
const STALE_HOURS = Number(process.env.STALE_HOURS || 12);
const ERROR_COOLDOWN_MINUTES = Number(process.env.ERROR_COOLDOWN_MINUTES || 180);
const HEADLESS = String(process.env.HEADLESS || "true").toLowerCase() !== "false";
const SYNC_SECRET = String(process.env.SYNC_SECRET || "");
const PUPPETEER_EXECUTABLE_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || "/usr/bin/chromium";

function splitCsv(value) {
  return String(value || "")
    .split(",")
    .map(v => v.trim())
    .filter(Boolean);
}

// Deixe ENABLED_ACCOUNTS vazio para processar todas as contas que tiverem cookie.
// Exemplo: ENABLED_ACCOUNTS=EKN,EHF Suprimentos,EHF Comercio,EHF Distribuidora
const ENABLED_ACCOUNTS = splitCsv(process.env.ENABLED_ACCOUNTS || "");

// Ordem usada no balanceamento por conta.
// Mesmo se EKN vier primeiro, o worker pega no máximo MAX_POR_CONTA_POR_RODADA dela
// e segue para as outras contas na mesma rodada.
const ACCOUNT_PRIORITY = splitCsv(
  process.env.ACCOUNT_PRIORITY || "EKN,EHF Suprimentos,EHF Comercio,EHF Distribuidora"
);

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

function contaHabilitada(nomeConta) {
  const conta = contaPorNome(nomeConta);
  if (!conta || !conta.cookie) return false;

  if (!ENABLED_ACCOUNTS.length) return true;

  const alvo = normalizarTexto(nomeConta);
  return ENABLED_ACCOUNTS.some(c => normalizarTexto(c) === alvo);
}

function prioridadeConta(nomeConta) {
  const alvo = normalizarTexto(nomeConta);
  const idx = ACCOUNT_PRIORITY.findIndex(c => normalizarTexto(c) === alvo);
  return idx >= 0 ? idx : 999;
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
  } catch (_) {
    throw new Error(`Resposta não JSON em ${url}: HTTP ${res.status} ${text.slice(0, 250)}`);
  }

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} em ${url}: ${text.slice(0, 400)}`);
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
    throw new Error(`Erro Firebase PATCH ${path}: HTTP ${res.status} ${text.slice(0, 400)}`);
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

  if (status.includes("cancel") || status.includes("cancelado")) return false;
  if (status.includes("vencido") || status.includes("expired")) return false;
  if (e.ativo_operacao === false) return false;

  const qtd = Number(e.unidades_declaradas || e.declarado || 0);
  if (!Number.isFinite(qtd) || qtd <= 0) return false;

  if (!e.id_envio || !e.conta) return false;

  return true;
}

function erroRecente(e, force = false) {
  if (force) return false;

  const erro = e.itens_ultimo_erro;
  if (!erro || !erro.em) return false;

  const erroMs = new Date(erro.em).getTime();
  if (!erroMs || Number.isNaN(erroMs)) return false;

  const idadeMinutos = (Date.now() - erroMs) / 1000 / 60;
  return idadeMinutos < ERROR_COOLDOWN_MINUTES;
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

function ordenarEnviosInterno(a, b) {
  const ea = a.itens_ultimo_erro && a.itens_ultimo_erro.em ? new Date(a.itens_ultimo_erro.em).getTime() : 0;
  const eb = b.itens_ultimo_erro && b.itens_ultimo_erro.em ? new Date(b.itens_ultimo_erro.em).getTime() : 0;
  if (ea !== eb) return ea - eb;

  const da = a.data_reservada ? new Date(a.data_reservada).getTime() : 9999999999999;
  const db = b.data_reservada ? new Date(b.data_reservada).getTime() : 9999999999999;
  if (da !== db) return da - db;

  return String(a.id_envio).localeCompare(String(b.id_envio));
}

function selecionarEnviosBalanceado(envios, limite) {
  const grupos = new Map();

  for (const envio of envios) {
    const nome = envio.conta || "SEM_CONTA";
    if (!grupos.has(nome)) grupos.set(nome, []);
    grupos.get(nome).push(envio);
  }

  for (const lista of grupos.values()) {
    lista.sort(ordenarEnviosInterno);
  }

  const contasOrdenadas = Array.from(grupos.keys()).sort((a, b) => {
    const pa = prioridadeConta(a);
    const pb = prioridadeConta(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });

  const selecionados = [];
  const indices = {};
  const porConta = {};

  for (const c of contasOrdenadas) {
    indices[c] = 0;
    porConta[c] = 0;
  }

  let houveAvanco = true;

  while (selecionados.length < limite && houveAvanco) {
    houveAvanco = false;

    for (const conta of contasOrdenadas) {
      if (selecionados.length >= limite) break;
      if (porConta[conta] >= MAX_POR_CONTA_POR_RODADA) continue;

      const lista = grupos.get(conta) || [];
      const idx = indices[conta] || 0;
      if (idx >= lista.length) continue;

      selecionados.push(lista[idx]);
      indices[conta] = idx + 1;
      porConta[conta]++;
      houveAvanco = true;
    }

    // Se todas as contas bateram o máximo por conta, mas ainda há limite,
    // libera uma segunda passada para não deixar lote ocioso.
    if (!houveAvanco && selecionados.length < limite) {
      const aindaTem = contasOrdenadas.some(conta => (indices[conta] || 0) < (grupos.get(conta) || []).length);
      if (aindaTem) {
        for (const c of contasOrdenadas) porConta[c] = 0;
        houveAvanco = true;
      }
    }
  }

  return selecionados;
}

function normalizarItem(u, antigo = {}) {
  const variacao = Array.isArray(u.variation_attributes || u.variationAttributes)
    ? (u.variation_attributes || u.variationAttributes)
        .map(a => a.value_name || a.valueName || a.name || "")
        .filter(Boolean)
        .join(" - ")
    : "";

  const sku = String(
    u.sku ||
    u.inventory_id ||
    u.inventoryId ||
    u.item_id ||
    u.itemId ||
    u.variation_id ||
    u.variationId ||
    u.unitId ||
    u.id ||
    "SEM_SKU"
  ).trim();

  const titulo = [
    u.item_title ||
    u.itemTitle ||
    u.title ||
    u.productName ||
    "Produto sem título",
    variacao
  ].filter(Boolean).join(" | ");

  const declarado = Number(
    u.quantity ??
    u.declaredQuantity ??
    u.declared_quantity ??
    u.declared_units ??
    u.units ??
    0
  );

  const processadaML = Number(
    u.processedQuantity ??
    u.processed_quantity ??
    u.readyToFullQuantity ??
    0
  );

  const aptaFullML = Number(
    u.readyToFullQuantity ??
    u.ready_to_full_quantity ??
    0
  );

  const diferencaML = Number(
    u.differencesQuantity ??
    u.differences_quantity ??
    0
  );

  const naoAptaML = Number(
    u.notReadyToFullQuantity ??
    u.not_ready_to_full_quantity ??
    0
  );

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

    item_id: u.item_id || u.itemId || "",
    variation_id: u.variation_id || u.variationId || "",
    inventory_id: u.inventory_id || u.inventoryId || "",
    unit_id: u.unitId || u.id || "",

    qtd_processada_ml: Number.isFinite(processadaML) ? processadaML : "",
    qtd_apta_full_ml: Number.isFinite(aptaFullML) ? aptaFullML : "",
    qtd_diferenca_ml: Number.isFinite(diferencaML) ? diferencaML : "",
    qtd_nao_apta_full_ml: Number.isFinite(naoAptaML) ? naoAptaML : "",

    vendas_full_30d: u.inventory_detail?.sales_quantity_full ?? "",
    vendas_30d: u.inventory_detail?.sales_thirty_days ?? "",
    aptas_caminho: u.inventory_detail?.stock_waiting_for_arrival ?? "",
    estoque_vendavel: u.inventory_detail?.stock_saleable ?? "",

    conferido: antigo.conferido === true || antigo.status_controle === "Feito" || false,
    divergencia: antigo.divergencia || "",
  };
}

async function prepararPaginaComCookie(browser, conta) {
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

function encontrarArrayDeProdutos(obj) {
  const fila = [obj];
  const candidatos = [];
  let passos = 0;

  while (fila.length && passos < 14000) {
    passos++;
    const atual = fila.shift();

    if (!atual || typeof atual !== "object") continue;

    if (Array.isArray(atual)) {
      let score = 0;

      for (const item of atual) {
        if (!item || typeof item !== "object") continue;

        const keys = Object.keys(item).join("|");

        const temProduto =
          keys.includes("itemTitle") ||
          keys.includes("item_title") ||
          keys.includes("sku") ||
          keys.includes("inventoryId") ||
          keys.includes("inventory_id") ||
          keys.includes("itemId") ||
          keys.includes("item_id");

        const temQtd =
          keys.includes("declaredQuantity") ||
          keys.includes("quantity") ||
          keys.includes("processedQuantity") ||
          keys.includes("readyToFullQuantity") ||
          keys.includes("declared_units");

        if (temProduto && temQtd) score++;
      }

      if (score > 0) candidatos.push({ score, arr: atual });

      for (const v of atual) fila.push(v);
    } else {
      for (const k of Object.keys(atual)) fila.push(atual[k]);
    }
  }

  candidatos.sort((a, b) => b.score - a.score || b.arr.length - a.arr.length);
  return candidatos.length ? candidatos[0].arr : [];
}

function pegarUnitsDoCtx(ctx) {
  if (!ctx || typeof ctx !== "object") return [];

  const direto =
    ctx?.appProps?.pageProps?.data?.units ||
    ctx?.appProps?.pageProps?.data?.items ||
    ctx?.appProps?.pageProps?.data?.products ||
    ctx?.props?.pageProps?.data?.units ||
    ctx?.props?.pageProps?.data?.items ||
    ctx?.data?.units ||
    ctx?.data?.items ||
    [];

  if (Array.isArray(direto) && direto.length) return direto;

  return encontrarArrayDeProdutos(ctx);
}

function extrairCtxDoHtml(html) {
  const marker = "_n.ctx.r";
  const idx = html.indexOf(marker);
  if (idx < 0) return null;

  const eq = html.indexOf("=", idx);
  const start = html.indexOf("{", eq);
  if (start < 0) return null;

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
      return JSON.parse(html.slice(start, i + 1));
    }
  }

  return null;
}

async function lerItensDaPagina(page) {
  let units = [];

  try {
    await page.waitForFunction(() => {
      const data = window._n?.ctx?.r?.appProps?.pageProps?.data;
      return data && Array.isArray(data.units);
    }, { timeout: 12000 });

    units = await page.evaluate(() => {
      return window._n?.ctx?.r?.appProps?.pageProps?.data?.units || [];
    });

    if (Array.isArray(units) && units.length > 0) return units;
  } catch (_) {}

  try {
    const ctx = await page.evaluate(() => window._n?.ctx?.r || null);
    units = pegarUnitsDoCtx(ctx);
    if (Array.isArray(units) && units.length > 0) return units;
  } catch (_) {}

  const html = await page.content();
  const ctx = extrairCtxDoHtml(html);
  units = pegarUnitsDoCtx(ctx);

  return Array.isArray(units) ? units : [];
}

async function puxarItensEnvio(browser, envio) {
  const conta = contaPorNome(envio.conta);

  if (!conta) {
    throw new Error(`Conta não encontrada para envio ${envio.id_envio}: ${envio.conta}`);
  }

  if (!conta.cookie) {
    throw new Error(`Cookie não configurado no Easypanel para ${conta.nome}`);
  }

  const urls = [
    {
      tipo: "units",
      url: `https://myaccount.mercadolivre.com.br/shipping/inbounds/${envio.id_envio}/units`,
    },
    {
      tipo: "details",
      url: `https://myaccount.mercadolivre.com.br/shipping/inbounds/${envio.id_envio}/details`,
    },
  ];

  let ultimoErro = "";

  for (const tentativa of urls) {
    const page = await prepararPaginaComCookie(browser, conta);

    try {
      await page.goto(tentativa.url, { waitUntil: "domcontentloaded", timeout: 60000 });

      const atualUrl = page.url();
      const atualUrlNorm = normalizarTexto(atualUrl);

      if (
        atualUrlNorm.includes("login") ||
        atualUrlNorm.includes("registration") ||
        atualUrlNorm.includes("gz/webdevice")
      ) {
        throw new Error(`Redirecionado para login/validação. URL atual: ${atualUrl}`);
      }

      const units = await lerItensDaPagina(page);

      if (!Array.isArray(units) || units.length === 0) {
        throw new Error(`Página /${tentativa.tipo} abriu, mas não achei produtos no JSON.`);
      }

      const antigos = envio.itens || {};
      const itens = {};

      for (const u of units) {
        const baseSku = String(
          u.sku ||
          u.inventory_id ||
          u.inventoryId ||
          u.item_id ||
          u.itemId ||
          u.unitId ||
          u.id ||
          "SEM_SKU"
        ).trim();

        const item = normalizarItem(u, antigos[baseSku] || {});
        itens[item.sku] = item;
      }

      log(`Itens encontrados em /${tentativa.tipo} do envio ${envio.id_envio}: ${Object.keys(itens).length}`, {
        conta: envio.conta,
      });

      return itens;
    } catch (e) {
      ultimoErro = `/${tentativa.tipo}: ${e.message}`;
      log(`Tentativa /${tentativa.tipo} falhou no envio ${envio.id_envio}: ${e.message}`, {
        conta: envio.conta,
      });
    } finally {
      await page.close().catch(() => {});
    }
  }

  throw new Error(`Não encontrei itens nem em /units nem em /details. Último erro: ${ultimoErro}`);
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
    total_firebase: 0,
    operacionais: 0,
    conta_habilitada: 0,
    erro_recente_pulado: 0,
    para_atualizar: 0,
    selecionados: 0,
    processados: 0,
    atualizados: 0,
    erros: 0,
    detalhes: [],
  };

  try {
    log("Iniciando rodada de itens", { force, limit });
    await atualizarWorkerStatus({ running: true, last_start: lastRun });

    const todos = await lerEnviosFirebase();
    const operacionais = todos.filter(envioOperacional);
    const contaOk = operacionais.filter(e => contaHabilitada(e.conta));
    const erroPulados = contaOk.filter(e => erroRecente(e, force));

    const candidatos = contaOk
      .filter(e => !erroRecente(e, force))
      .filter(e => precisaAtualizarItens(e, force));

    const envios = selecionarEnviosBalanceado(candidatos, limit);

    result.total_firebase = todos.length;
    result.operacionais = operacionais.length;
    result.conta_habilitada = contaOk.length;
    result.erro_recente_pulado = erroPulados.length;
    result.para_atualizar = candidatos.length;
    result.selecionados = envios.length;

    log(
      `Total Firebase: ${todos.length} | operacionais: ${operacionais.length} | conta habilitada: ${contaOk.length} | erro recente pulado: ${erroPulados.length} | para atualizar: ${candidatos.length} | selecionados: ${envios.length}`
    );

    log(`Prioridade: ${ACCOUNT_PRIORITY.join(" > ")}`);
    log(`Máximo por conta por rodada: ${MAX_POR_CONTA_POR_RODADA}`);
    log(`Contas habilitadas: ${ENABLED_ACCOUNTS.length ? ENABLED_ACCOUNTS.join(", ") : "todas com cookie configurado"}`);

    if (!envios.length) {
      result.finished_at = nowIso();
      lastResult = result;
      await atualizarWorkerStatus({
        running: false,
        last_result: result,
        last_finish: result.finished_at,
      });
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
      for (const envio of envios) {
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

          log(`Itens gravados do envio ${envio.id_envio}: ${qtdItens}`, {
            conta: envio.conta,
          });

          await new Promise(r => setTimeout(r, 1200));
        } catch (e) {
          result.erros++;
          result.detalhes.push({
            id_envio: envio.id_envio,
            conta: envio.conta,
            ok: false,
            erro: e.message,
          });

          log(`Erro no envio ${envio.id_envio}: ${e.message}`, {
            conta: envio.conta,
          });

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

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "dashfull-easypanel-worker",
    version: "1.3.0",
    routes: ["/health", "/status", "/sync-items", "/sync"],
  });
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "dashfull-easypanel-worker",
    version: "1.3.0",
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
      max_por_conta_por_rodada: MAX_POR_CONTA_POR_RODADA,
      intervalo_minutos: INTERVALO_MINUTOS,
      stale_hours: STALE_HOURS,
      error_cooldown_minutes: ERROR_COOLDOWN_MINUTES,
      headless: HEADLESS,
      account_priority: ACCOUNT_PRIORITY,
      enabled_accounts: ENABLED_ACCOUNTS,
    },
    contas: CONTAS.map(c => ({
      nome: c.nome,
      cookie_configurado: Boolean(c.cookie),
      habilitada: contaHabilitada(c.nome),
      prioridade: prioridadeConta(c.nome),
    })),
  });
});

async function handleSync(req, res) {
  if (!verificarChave(req, res)) return;

  const forceRaw = req.query.force ?? req.body?.force ?? "";
  const force = forceRaw === true || String(forceRaw).toLowerCase() === "true" || String(forceRaw) === "1";

  const result = await rodarUmaRodada({
    force,
    limit: req.query.limit || req.body?.limit,
  });

  res.json(result);
}

app.get("/sync-items", handleSync);
app.post("/sync-items", handleSync);
app.get("/sync", handleSync);
app.post("/sync", handleSync);

function agendarLoopContinuo() {
  if (WORKER_MODE !== "continuous") {
    log("WORKER_MODE não é continuous. Serviço aguardando chamadas em /sync-items.", {
      mode: WORKER_MODE,
    });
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

async function main() {
  if (process.argv.includes("once")) {
    const result = await rodarUmaRodada({ force: false });
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }

  const server = app.listen(PORT, () => {
    log(`DashFull Easypanel Worker online na porta ${PORT}`, {
      mode: WORKER_MODE,
      headless: HEADLESS,
      version: "1.3.0",
    });

    agendarLoopContinuo();
  });

  process.on("SIGTERM", () => {
    log("Recebido SIGTERM. Encerrando serviço.");
    server.close(() => process.exit(0));
  });
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
