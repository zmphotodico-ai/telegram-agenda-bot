// ===================== registro da agenda (quem marcou, alterou e apagou) =====================
// Grava numa planilha do Google cada mudança nas agendas do aluguel:
//  1. o que a equipe faz pelo robô (com o nome de quem mandou o comando no Telegram);
//  2. o que alguém muda direto no Google Agenda (celular/computador), achado por um vigia a cada 2 min.
// Também manda um resumo do dia no Telegram (22h) e responde ao comando !registro.
import { AsyncLocalStorage } from "node:async_hooks";
import { google } from "googleapis";
import cron from "node-cron";

const TZ = "America/Sao_Paulo";
const SHEET_ID = process.env.REGISTRO_SHEET_ID || "1Kq6KSbsVDlBOVBM7C7YROo9zHb-tXQfD5vytzVOqO_k";
const LINK_PLANILHA = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`;
const ABA_REG = "Alterações", ABA_RES = "Reservas e pagamentos", ABA_MES = "Resumo por mês";
const CABECALHO = ["Data", "Hora", "Quem", "Ação", "Agenda", "Cliente / título", "Antes", "Depois", "O que mudou", "ID do evento"];
const VIGIA_MIN = 2;          // de quanto em quanto tempo olha as agendas
const JANELA_BOT_MS = 5 * 60 * 1000; // mudança feita pelo robô: o vigia ignora o mesmo evento por 5 min

// quem está agindo agora (o webhook do Telegram preenche; o resto é o robô sozinho)
export const contexto = new AsyncLocalStorage();
const quemAgora = () => contexto.getStore()?.quem || "robô (automático)";

let sheets = null;
let orig = null;               // métodos originais do calendar.events (sem registro)
let calIds = [];
let valorTabela = () => null; // (ev, calId) → { total, sinal } pela tabela do robô
let nomes = {};
let enviar = null;
let adminChat = "";
let avisouErro = false;
let cabecalhoOk = false;

const snapshot = new Map();    // "calId|eventId" → resumo do evento
const tocados = new Map();     // "calId|eventId" → quando o robô mexeu
const cancelRecentes = new Map(); // título+início → quando foi copiado para Cancelados
const fila = [];

// ---------- formatação ----------
function dataHora(d = new Date()) {
  const data = d.toLocaleDateString("pt-BR", { timeZone: TZ });
  const hora = d.toLocaleTimeString("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return { data, hora };
}
function resumo(ev) {
  if (!ev) return null;
  return {
    id: ev.id,
    summary: ev.summary || "",
    description: (ev.description || "").trim(),
    ini: ev.start?.dateTime || ev.start?.date || "",
    fim: ev.end?.dateTime || ev.end?.date || "",
    creator: ev.creator?.email || "",
  };
}
function quando(r) {
  if (!r || !r.ini) return "";
  const ini = new Date(r.ini), fim = new Date(r.fim || r.ini);
  const dia = ini.toLocaleDateString("pt-BR", { timeZone: TZ, weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });
  const h = (d) => d.toLocaleTimeString("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
  return r.ini.length <= 10 ? `${dia} (dia inteiro)` : `${dia} ${h(ini)}–${h(fim)}`;
}
function oQueMudou(a, d) {
  const m = [];
  if (a.ini !== d.ini || a.fim !== d.fim) m.push("horário/dia");
  if (a.summary !== d.summary) m.push(`título: "${a.summary}" → "${d.summary}"`);
  if (a.description !== d.description) m.push("anotação");
  return m;
}
const nomeAgenda = (calId) => nomes[calId] || calId;

// ---------- planilha ----------
function registrar({ quem, acao, calId, antes, depois, mudou = "" }) {
  const { data, hora } = dataHora();
  const r = depois || antes || {};
  fila.push([data, hora, quem, acao, nomeAgenda(calId), r.summary || "", quando(antes), quando(depois), mudou, r.id || ""]);
}

async function prepararAbas() {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: "sheets.properties" });
  const abas = meta.data.sheets.map((s) => s.properties);
  const reqs = [];
  if (!abas.some((a) => a.title === ABA_REG)) reqs.push({ updateSheetProperties: { properties: { sheetId: abas[0].sheetId, title: ABA_REG }, fields: "title" } });
  for (const nome of [ABA_RES, ABA_MES]) if (!abas.some((a) => a.title === nome)) reqs.push({ addSheet: { properties: { title: nome } } });
  if (reqs.length) await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: reqs } });
}

async function garantirCabecalho() {
  await prepararAbas();
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `'${ABA_REG}'!A1:J1` });
  if (!r.data.values || !r.data.values.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `'${ABA_REG}'!A1:J1`, valueInputOption: "RAW",
      requestBody: { values: [CABECALHO] },
    });
  }
  cabecalhoOk = true;
}

async function esvaziarFila() {
  if (!sheets) return;
  if (!cabecalhoOk) { try { await garantirCabecalho(); } catch (e) { console.error("Registro: cabeçalho:", e.message); } }
  if (!fila.length) return;
  const linhas = fila.splice(0, fila.length);
  try {
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID, range: `'${ABA_REG}'!A:J`, valueInputOption: "RAW", insertDataOption: "INSERT_ROWS",
      requestBody: { values: linhas },
    });
    avisouErro = false;
  } catch (e) {
    fila.unshift(...linhas); // tenta de novo na próxima volta
    if (fila.length > 2000) fila.splice(0, fila.length - 2000);
    console.error("Registro: erro ao gravar na planilha:", e.message);
    if (!avisouErro && enviar && adminChat) {
      avisouErro = true;
      await enviar(adminChat, `⚠️ Registro da agenda: não consegui gravar na planilha (${e.message}). As linhas ficam guardadas e tento de novo.`, true).catch(() => {});
    }
  }
}

// ---------- 1. o que o robô faz ----------
export function instrumentar(calendar) {
  const ev = calendar.events;
  orig = {
    insert: ev.insert.bind(ev), patch: ev.patch.bind(ev), update: ev.update.bind(ev),
    delete: ev.delete.bind(ev), get: ev.get.bind(ev), list: ev.list.bind(ev),
  };
  const antesDe = async (calId, eventId) => {
    const s = snapshot.get(`${calId}|${eventId}`);
    if (s) return s;
    try { return resumo((await orig.get({ calendarId: calId, eventId })).data); } catch { return null; }
  };

  ev.insert = async (params, ...resto) => {
    const r = await orig.insert(params, ...resto);
    try {
      const d = resumo(r.data), calId = params.calendarId, k = `${calId}|${d.id}`;
      tocados.set(k, Date.now()); snapshot.set(k, d);
      if (calId === calIds[2]) { // cópia para a agenda Cancelados = cancelamento
        cancelRecentes.set(`${d.summary}|${d.ini}`, Date.now());
        registrar({ quem: quemAgora(), acao: "cancelou (foi para Cancelados)", calId, depois: d });
      } else {
        registrar({ quem: quemAgora(), acao: "criou", calId, depois: d });
      }
    } catch (e) { console.error("Registro (insert):", e.message); }
    return r;
  };

  const alterar = (metodo) => async (params, ...resto) => {
    const calId = params.calendarId, k = `${calId}|${params.eventId}`;
    const a = await antesDe(calId, params.eventId);
    const r = await metodo(params, ...resto);
    try {
      const d = resumo(r.data);
      tocados.set(k, Date.now()); snapshot.set(k, d);
      const m = a ? oQueMudou(a, d) : ["(sem dados de antes)"];
      if (m.length) registrar({ quem: quemAgora(), acao: m.length === 1 && m[0] === "anotação" ? "anotação" : "alterou", calId, antes: a, depois: d, mudou: m.join("; ") });
    } catch (e) { console.error("Registro (patch):", e.message); }
    return r;
  };
  ev.patch = alterar(orig.patch);
  ev.update = alterar(orig.update);

  ev.delete = async (params, ...resto) => {
    const calId = params.calendarId, k = `${calId}|${params.eventId}`;
    const a = await antesDe(calId, params.eventId);
    const r = await orig.delete(params, ...resto);
    try {
      tocados.set(k, Date.now()); snapshot.delete(k);
      const chave = a ? `${a.summary}|${a.ini}` : "";
      const t = cancelRecentes.get(chave);
      if (t && Date.now() - t < 2 * 60 * 1000) cancelRecentes.delete(chave); // já registrado como cancelamento
      else registrar({ quem: quemAgora(), acao: "apagou", calId, antes: a || { id: params.eventId } });
    } catch (e) { console.error("Registro (delete):", e.message); }
    return r;
  };
}

// ---------- 2. vigia: o que mudou direto no Google Agenda ----------
async function listarTudo(params) {
  const itens = [];
  let pageToken;
  do {
    const r = await orig.list({ ...params, maxResults: 2500, pageToken });
    itens.push(...(r.data.items || []));
    pageToken = r.data.nextPageToken;
  } while (pageToken);
  return itens;
}

async function carregarSnapshot() {
  const timeMin = new Date(Date.now() - 3 * 86400000).toISOString();
  const timeMax = new Date(Date.now() + 400 * 86400000).toISOString();
  for (const calId of calIds) {
    const itens = await listarTudo({ calendarId: calId, timeMin, timeMax, singleEvents: true });
    for (const ev of itens) snapshot.set(`${calId}|${ev.id}`, resumo(ev));
  }
  console.log(`Registro: ${snapshot.size} eventos carregados para o vigia.`);
}

let ultimaVolta = null;
async function vigiar() {
  const agora = new Date();
  const desde = new Date((ultimaVolta || agora).getTime() - 60 * 1000); // 1 min de folga
  ultimaVolta = agora;
  for (const calId of calIds) {
    let itens;
    try {
      itens = await listarTudo({ calendarId: calId, updatedMin: desde.toISOString(), showDeleted: true, singleEvents: true });
    } catch (e) { console.error("Registro (vigia):", e.message); continue; }
    for (const ev of itens) {
      const k = `${calId}|${ev.id}`;
      const t = tocados.get(k);
      if (t && Date.now() - t < JANELA_BOT_MS) { // foi o robô: já registrado
        if (ev.status === "cancelled") snapshot.delete(k); else snapshot.set(k, resumo(ev));
        continue;
      }
      const a = snapshot.get(k);
      if (ev.status === "cancelled") {
        if (a) { registrar({ quem: "direto no Google Agenda", acao: "apagou", calId, antes: a }); snapshot.delete(k); }
        continue;
      }
      const d = resumo(ev);
      if (!a) {
        const novo = ev.created && new Date(ev.created) >= desde;
        registrar({
          quem: novo ? `direto no Google Agenda (${d.creator || "?"})` : "direto no Google Agenda",
          acao: novo ? "criou" : "alterou", calId, depois: d, mudou: novo ? "" : "(evento fora da janela carregada)",
        });
      } else {
        const m = oQueMudou(a, d);
        if (m.length) registrar({ quem: "direto no Google Agenda", acao: m.length === 1 && m[0] === "anotação" ? "anotação" : "alterou", calId, antes: a, depois: d, mudou: m.join("; ") });
      }
      snapshot.set(k, d);
    }
  }
  for (const [k, t] of tocados) if (Date.now() - t > JANELA_BOT_MS * 2) tocados.delete(k);
  await esvaziarFila();
}

// ---------- 3. resumo do dia ----------
export async function resumoDoDia(destino) {
  if (!sheets) return enviar(destino, "Registro da agenda ainda não está ligado.", true);
  await esvaziarFila();
  const hoje = dataHora().data;
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `'${ABA_REG}'!A2:J` });
  const linhas = (r.data.values || []).filter((l) => l[0] === hoje);
  const conta = {};
  for (const l of linhas) conta[l[3]] = (conta[l[3]] || 0) + 1;
  const importantes = linhas.filter((l) => l[3] !== "anotação" && (l[3] !== "criou" || String(l[2]).startsWith("direto")));
  let msg = `📒 Registro da agenda de hoje (${hoje})\n`;
  msg += Object.keys(conta).length ? Object.entries(conta).map(([a, n]) => `• ${a}: ${n}`).join("\n") : "• nenhuma mudança";
  if (importantes.length) {
    msg += "\n\nAlterações, cancelamentos, exclusões e marcações feitas direto no Google Agenda:";
    for (const l of importantes.slice(0, 25)) {
      msg += `\n\n${l[1].slice(0, 5)} · ${l[3].toUpperCase()} · ${l[2]}\n${l[4]}: ${l[5]}`;
      if (l[6]) msg += `\nantes: ${l[6]}`;
      if (l[7] && l[7] !== l[6]) msg += `\ndepois: ${l[7]}`;
      if (l[8]) msg += `\n(${l[8]})`;
    }
    if (importantes.length > 25) msg += `\n\n… e mais ${importantes.length - 25}.`;
  }
  msg += `\n\nPlanilha: ${LINK_PLANILHA}`;
  await enviar(destino, msg, true);
}

// ---------- 4. lista da noite: clientes dos próximos 2 dias ----------
function nomeCliente(desc) {
  let n = (desc || "").split("\n")[0].trim();
  n = n.replace(/#/g, " ").replace(/\baluguel\b/gi, " ")
       .replace(/\s*(\+?55)?[\s(]*\d{2}[\s).-]*\d.*$/, "").replace(/\s*R\$.*/i, "");
  return n.replace(/\s+/g, " ").trim() || "(sem nome na descrição)";
}
function estudio(summary) {
  let s = (summary || "").toUpperCase().replace(/PR[EÉ]/g, " ")
    .replace(/\d{1,2}\s*[:.;]?\s*\d{0,2}\s*[-–/]\s*\d{1,2}\s*[:.;]?\s*\d{0,2}/g, " ")
    .replace(/[\/*#.\-–]/g, " ").replace(/\s+/g, " ").trim().split(" ");
  return ["AB", "A", "B", "C", "D", "1", "2", "3"].find((c) => s.includes(c)) || "?";
}
export async function listaProximosDias(destino) {
  if (!orig) return;
  const hojeSP = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  const ini = new Date(`${hojeSP}T00:00:00-03:00`); ini.setDate(ini.getDate() + 1);
  const fim = new Date(ini); fim.setDate(fim.getDate() + 2);
  const dias = {};
  for (const calId of calIds.slice(0, 2)) {
    const itens = await listarTudo({ calendarId: calId, timeMin: ini.toISOString(), timeMax: fim.toISOString(), singleEvents: true, orderBy: "startTime" });
    for (const ev of itens) {
      if (!ev.start?.dateTime) continue;
      const titulo = ev.summary || "", desc = ev.description || "";
      if (!titulo.includes("*") && !desc.includes("*")) continue; // só reservas com asterisco
      const i = new Date(ev.start.dateTime), f = new Date(ev.end.dateTime);
      const dia = i.toLocaleDateString("en-CA", { timeZone: TZ });
      const h = (d) => d.toLocaleTimeString("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
      const lembrar = desc.split("\n").slice(1).map((l) => l.trim())
        .filter((l) => l && !/^\[cobrado|^\[pago|^antecipado|^\[cancelado|^R\$|pago$/i.test(l));
      let linha = `⭐ ${h(i)}–${h(f)} · Estúdio ${estudio(titulo)} (${nomes[calId]}) · ${nomeCliente(desc)}`;
      linha += `\n     👉 ${lembrar.length ? lembrar.join(" · ").slice(0, 400) : "asterisco sem anotação na agenda (ver no WhatsApp)"}`;
      (dias[dia] = dias[dia] || []).push({ t: i.getTime(), linha });
    }
  }
  let msg = "🌙 O que preparar (reservas com asterisco)";
  for (let k = 0; k < 2; k++) {
    const d = new Date(ini); d.setDate(d.getDate() + k);
    const chave = d.toLocaleDateString("en-CA", { timeZone: TZ });
    const cab = d.toLocaleDateString("pt-BR", { timeZone: TZ, weekday: "long", day: "2-digit", month: "2-digit" });
    const l = (dias[chave] || []).sort((a, b) => a.t - b.t).map((x) => x.linha);
    msg += `\n\n📅 ${k === 0 ? "AMANHÃ, " : ""}${cab.toUpperCase()}\n${l.length ? l.join("\n") : "nada para preparar"}`;
  }
  await enviar(destino, msg, true);
}

// ---------- 5. reservas e pagamentos (aba refeita a cada hora) ----------
// lê o que a equipe anota na descrição: "R$50 pago", "50,00 pago", "R$70 pix", "50 crédito mais 50 pix",
// "[pago R$50 - 24/11/2026]", "antecipado 50 pago". Soma os valores e junta as formas de pagamento.
export function lerPagamentos(desc) {
  const notas = [], formas = new Set();
  let pago = 0;
  for (let l of (desc || "").split("\n")) {
    l = l.trim();
    if (!l || /^\[cobrado|^\[cancelado/i.test(l)) continue;
    if (!/pago|pix|cr[eé]dito|cart[aã]o|d[eé]bito|dinheiro|esp[eé]cie|antecipado|\blink\b/i.test(l)) continue;
    notas.push(l);
    const limpa = l.replace(/\+?\d[\d\s().-]{7,}\d/g, " ")            // telefones
                   .replace(/\d{1,2}\/\d{1,2}(\/\d{2,4})?/g, " ");    // datas
    for (const m of limpa.matchAll(/(?:R\$\s*)?(\d{1,5}(?:[.,]\d{1,2})?)/g)) {
      const n = parseFloat(m[1].replace(",", "."));
      if (n >= 10 && n < 20000) pago += n;
    }
    if (/pix/i.test(l)) formas.add("Pix");
    if (/cr[eé]dito|cart[aã]o|\blink\b/i.test(l)) formas.add("Cartão");
    if (/d[eé]bito/i.test(l)) formas.add("Débito");
    if (/dinheiro|esp[eé]cie/i.test(l)) formas.add("Dinheiro");
    if (!/pix|cr[eé]dito|cart[aã]o|\blink\b|d[eé]bito|dinheiro|esp[eé]cie/i.test(l)) formas.add("não anotado");
  }
  return { pago, formas: [...formas].join(" + "), notas: notas.join(" · ") };
}

const CAB_RES = ["Data", "Dia", "Início", "Fim", "Horas", "Unidade", "Estúdio", "Cliente", "Telefone", "Situação",
  "Sinal (1/3 da tabela)", "Valor final (tabela)", "Pago (anotado)", "Como pagou", "Falta pagar", "Anotações de pagamento", "Pedido (*)"];
const CAB_MES = ["Mês", "Reservas", "Horas", "Valor final (tabela)", "Pago (anotado)", "Falta pagar", "Pix", "Cartão", "Débito", "Dinheiro", "Não anotado", "Canceladas", "Canceladas que tinham pago", "Valor pago das canceladas"];

export async function atualizarReservas() {
  if (!sheets || !orig) return;
  const agora = new Date();
  const ini = new Date(agora.getFullYear(), agora.getMonth() - 1, 1); // desde o 1º dia do mês passado
  const fim = new Date(agora.getTime() + 90 * 86400000);
  const linhas = [], meses = {};
  for (const [idx, calId] of calIds.entries()) {
    const itens = await listarTudo({ calendarId: calId, timeMin: ini.toISOString(), timeMax: fim.toISOString(), singleEvents: true, orderBy: "startTime" });
    for (const ev of itens) {
      if (!ev.start?.dateTime) continue;
      const i = new Date(ev.start.dateTime), f = new Date(ev.end.dateTime);
      const horas = Math.round(((f - i) / 3600000) * 100) / 100;
      const titulo = ev.summary || "", desc = ev.description || "";
      const cancelada = idx === 2;
      const situacao = cancelada ? "cancelada" : /pr[eé](\W|$)/i.test(titulo) ? "pré (sem sinal)" : "confirmada";
      const unidade = cancelada ? (/^[123]$/.test(estudio(titulo)) ? "Bela Vista" : "Aclimação") : nomes[calId];
      const calTabela = cancelada ? calIds[unidade === "Aclimação" ? 0 : 1] : calId;
      const v = valorTabela(ev, calTabela) || {};
      const p = lerPagamentos(desc);
      const falta = v.total != null && !cancelada ? Math.max(0, v.total - p.pago) : "";
      const pedido = (titulo + desc).includes("*")
        ? desc.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !/^\[cobrado|^\[pago|^antecipado|^\[cancelado|^R\$|pago$/i.test(l)).join(" · ") || "(ver WhatsApp)" : "";
      const tel = ((desc + " " + titulo).match(/(?:\+?55\s?)?\(?\d{2}\)?[\s.-]?\d{4,5}[\s.-]?\d{4}/) || [""])[0].replace(/\D/g, "");
      const hm = (d) => d.toLocaleTimeString("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
      linhas.push([
        i.toLocaleDateString("pt-BR", { timeZone: TZ }), i.toLocaleDateString("pt-BR", { timeZone: TZ, weekday: "short" }),
        hm(i), hm(f), horas, unidade, estudio(titulo), nomeCliente(desc), tel, situacao,
        v.sinal ?? "", v.total ?? "", p.pago || "", p.formas, falta, p.notas, pedido,
      ]);
      const mes = i.toLocaleDateString("pt-BR", { timeZone: TZ, month: "2-digit", year: "numeric" });
      const m = (meses[mes] = meses[mes] || { r: 0, h: 0, total: 0, pago: 0, falta: 0, Pix: 0, "Cartão": 0, "Débito": 0, Dinheiro: 0, na: 0, canc: 0, cancPago: 0, cancValor: 0, ord: i.getFullYear() * 100 + i.getMonth() });
      if (cancelada) { m.canc++; if (p.pago) { m.cancPago++; m.cancValor += p.pago; } continue; }
      m.r++; m.h += horas; m.total += v.total || 0; m.pago += p.pago; m.falta += falta || 0;
      const fs = p.formas.split(" + ");
      if (p.pago && fs.length === 1 && fs[0] in m) m[fs[0]] += p.pago; else if (p.pago) m.na += p.pago; // misturado conta como "não anotado"
    }
  }
  linhas.sort((a, b) => { const k = (r) => r[0].split("/").reverse().join("") + r[2]; return k(a) < k(b) ? -1 : 1; });
  const resumo = Object.entries(meses).sort((a, b) => a[1].ord - b[1].ord).map(([mes, m]) =>
    [mes, m.r, Math.round(m.h * 10) / 10, m.total, m.pago, m.falta, m.Pix, m["Cartão"], m["Débito"], m.Dinheiro, m.na, m.canc, m.cancPago, m.cancValor]);
  const escrever = async (aba, cab, valores) => {
    await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: `'${aba}'!A:Z` });
    await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `'${aba}'!A1`, valueInputOption: "RAW", requestBody: { values: [cab, ...valores] } });
  };
  await escrever(ABA_RES, CAB_RES, linhas);
  await escrever(ABA_MES, CAB_MES, [...resumo, [], [`Atualizado em ${dataHora().data} ${dataHora().hora}. Valor final e sinal pela tabela do robô (não sabe o nº de pessoas). "Pago" = soma do que está anotado na descrição.`]]);
  console.log(`Registro: ${linhas.length} reservas na planilha.`);
}

// ---------- ligar ----------
export async function iniciarRegistro(opcoes) {
  ({ calIds, nomes, enviar, adminChat } = opcoes);
  if (opcoes.valorTabela) valorTabela = opcoes.valorTabela;
  if (!orig) { console.error("Registro: calendar não instrumentado; registro desligado."); return; }
  try {
    // a planilha usa a conta de serviço do projeto zmphoto-contatos (organização zmphoto.com.br),
    // onde a API do Sheets está ligada; sem ela, cai na conta da agenda
    const cfg = JSON.parse(process.env.GOOGLE_CONTATOS_CONFIG || process.env.GOOGLE_CONFIG);
    const auth = new google.auth.GoogleAuth({
      credentials: { client_email: cfg.client_email, private_key: cfg.private_key.replace(/\\n/g, "\n") },
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    sheets = google.sheets({ version: "v4", auth });
    await garantirCabecalho();
  } catch (e) {
    console.error("Registro: planilha indisponível:", e.message);
    if (enviar && adminChat) await enviar(adminChat, `⚠️ Registro da agenda: não consegui abrir a planilha (${e.message}).`, true).catch(() => {});
  }
  try { await carregarSnapshot(); } catch (e) { console.error("Registro: erro ao carregar agendas:", e.message); }
  ultimaVolta = new Date();
  setInterval(() => vigiar().catch((e) => console.error("Registro (vigia):", e.message)), VIGIA_MIN * 60 * 1000);
  const reservas = () => atualizarReservas().catch((e) => console.error("Registro (reservas):", e.message));
  setTimeout(reservas, 60 * 1000);
  cron.schedule("15 * * * *", reservas, { timezone: TZ }); // a cada hora
  cron.schedule("0 20 * * *", () => listaProximosDias(adminChat).catch((e) => console.error("Registro (lista):", e.message)), { timezone: TZ });
  cron.schedule("0 22 * * *", () => resumoDoDia(adminChat).catch((e) => console.error("Registro (resumo):", e.message)), { timezone: TZ });
  console.log("📒 Registro da agenda ligado.");
}
