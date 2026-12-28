// ===================== registro da agenda (quem marcou, alterou e apagou) =====================
// Grava numa planilha do Google cada mudança nas agendas do aluguel:
//  1. o que a equipe faz pelo robô (com o nome de quem mandou o comando no Telegram);
//  2. o que alguém muda direto no Google Agenda (celular/computador), achado por um vigia a cada 2 min.
// Também manda um resumo do dia no Telegram (22h) e responde ao comando !registro.
// Desde 20/12/2026: suspeitas de erro na agenda (seção 2c), na hora e às 19h; comando !suspeitas.
import { AsyncLocalStorage } from "node:async_hooks";
import { google } from "googleapis";
import cron from "node-cron";
import { encontrarExtensoesManuais } from "./alertas-agenda.js";

const TZ = "America/Sao_Paulo";
const SHEET_ID = process.env.REGISTRO_SHEET_ID || "1Kq6KSbsVDlBOVBM7C7YROo9zHb-tXQfD5vytzVOqO_k";
const LINK_PLANILHA = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`;
const ABA_REG = "Alterações", ABA_RES = "Reservas e pagamentos", ABA_MES = "Resumo por mês", ABA_FEL = "Felipe por semana", ABA_WAG = "Wagner por semana", ABA_SUS = "Suspeitas";
const FELIPE_RE = /felipe|(^|[^a-zà-ú])f[eé](?![a-zà-ú])|bolpato/i; // anotação de pagamento que foi para o Felipe
// 06/12/2026: todo pagamento em dinheiro fica com o Wagner, que desconta do que o Dionizio deve a ele (acerto toda segunda)
const DINHEIRO_RE = /dinheiro|esp[eé]cie/i;
const OUTRA_FORMA_RE = /pix|qr ?code|cr[eé]dito|cart[aã]o|\blink\b|d[eé]bito/i;
const CABECALHO = ["Data", "Hora", "Quem", "Ação", "Agenda", "Cliente / título", "Antes", "Depois", "O que mudou", "ID do evento"];
const VIGIA_MIN = 2;          // de quanto em quanto tempo olha as agendas
const JANELA_BOT_MS = 5 * 60 * 1000; // mudança feita pelo robô: o vigia ignora o mesmo evento por 5 min

// quem está agindo agora (o webhook do Telegram preenche; o resto é o robô sozinho)
export const contexto = new AsyncLocalStorage();
const quemAgora = () => contexto.getStore()?.quem || "robô (automático)";

let sheets = null;
let orig = null;               // métodos originais do calendar.events (sem registro)
let cal = null;                // calendar instrumentado (grava no registro)
let tg = null;                 // telegram(metodo, corpo) do index.js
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
    link: ev.htmlLink || "",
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
  for (const nome of [ABA_RES, ABA_MES, ABA_FEL, ABA_SUS]) if (!abas.some((a) => a.title === nome)) reqs.push({ addSheet: { properties: { title: nome } } });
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
  cal = calendar;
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
        radarDuplicada(calId, d);
        aposMudanca(calId, null, d);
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
      aposMudanca(calId, a, d);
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
const alertasExtensaoEnviados = new Set();
const mudancasExtensaoPendentes = new Set();
let vigiaEmCurso = false;

async function avisarExtensoesManuais() {
  if (!adminChat || !enviar || !mudancasExtensaoPendentes.size) return;
  const alterados = new Set(mudancasExtensaoPendentes);
  mudancasExtensaoPendentes.clear();
  const eventos = [...snapshot].filter(([k, r]) => calIds.slice(0,2).includes(calDe(k)) && ehReserva(r)).map(([k,r]) => ({...comoEv(r),calId:calDe(k)}));
  const ext = {
    extrairNome: ev => nomeCliente(ev.description),
    extrairTelefone: desc => (desc || "").match(TEL_RE)?.[0],
    extrairEstudio: ev => estudio(ev.summary),
    estudiosConflitantes: est => [...ESTUDIOS_ACL,...ESTUDIOS_BV].filter(e => conflitam(est,e)),
  };
  try {
    for (const a of encontrarExtensoesManuais(eventos, alterados, ext)) {
      if (alertasExtensaoEnviados.has(a.chave)) continue;
      if (await enviar(adminChat, a.msg + "\nUnidade: " + (nomes[a.calId] || ""), true)) alertasExtensaoEnviados.add(a.chave);
      else for (const id of a.ids) mudancasExtensaoPendentes.add(id);
    }
    // Limita a memória a conflitos futuros, sem repetir o mesmo alerta em cada ronda.
    for (const chave of alertasExtensaoEnviados) {
      if (JSON.parse(chave)[3] < Date.now()) alertasExtensaoEnviados.delete(chave);
    }
  } catch (e) {
    for (const id of alterados) mudancasExtensaoPendentes.add(id);
    console.error("Registro (extensões manuais):", e.message);
  }
}

async function vigiar() {
  if (vigiaEmCurso) return;
  vigiaEmCurso = true;
  try { await vigiarUmaVolta(); } finally { vigiaEmCurso = false; }
}

async function vigiarUmaVolta() {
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
      const a = snapshot.get(k);
      if (t && Date.now() - t < JANELA_BOT_MS) {
        // Só ignora o eco da edição do robô. Uma edição manual posterior pode ter mudado os dados.
        if (ev.status === "cancelled" ? !a : a && !oQueMudou(a, resumo(ev)).length) continue;
      }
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
        if (novo) await radarDuplicada(calId, d);
      } else {
        const m = oQueMudou(a, d);
        if (m.length) registrar({ quem: "direto no Google Agenda", acao: m.length === 1 && m[0] === "anotação" ? "anotação" : "alterou", calId, antes: a, depois: d, mudou: m.join("; ") });
        // evento já em Cancelados que continua sendo editado: pode ter sido cancelado por engano (Mylena, 16/12)
        if (m.length && calId === calIds[2] && new Date(d.fim || d.ini).getTime() > Date.now()) agendarConferencia(calId, d.id, "cancelados");
      }
      snapshot.set(k, d);
      if (calIds.slice(0,2).includes(calId) && (!a || oQueMudou(a,d).length)) mudancasExtensaoPendentes.add(k);
      aposMudanca(calId, a, d);
    }
  }
  await avisarExtensoesManuais();
  for (const [k, t] of tocados) if (Date.now() - t > JANELA_BOT_MS * 2) tocados.delete(k);
  await esvaziarFila();
  await conferirPendentes().catch((e) => console.error("Registro (suspeitas):", e.message));
}

// ---------- 2b. radar: mesmo cliente com 2 reservas (remarcação sem apagar a antiga) ----------
// 15/12: o Adriano pediu para mudar de ter 15/12 para qui 17/12; marcaram a nova e a antiga ficou na agenda.
// Ao criar uma reserva, se o mesmo telefone já tem outra reserva futura, avisa o admin para conferir.
const TEL_RE = /(?:\+?55\s?)?\(?\d{2}\)?[\s.-]?\d{4,5}[\s.-]?\d{4}/;
function telDe(r) {
  const m = `${r?.description || ""} ${r?.summary || ""}`.match(TEL_RE);
  return m ? m[0].replace(/\D/g, "").slice(-8) : "";
}
const avisadasDup = new Set();
async function radarDuplicada(calId, d) {
  try {
    if (!enviar || !adminChat || !d || calId === calIds[2]) return;
    const tel = telDe(d);
    if (!tel) return;
    const agora = Date.now(), outras = [];
    for (const [k, r] of snapshot) {
      const c = k.slice(0, k.lastIndexOf("|"));
      if (c === calIds[2] || !calIds.includes(c) || r.id === d.id || !r.ini) continue;
      if (new Date(r.fim || r.ini).getTime() < agora || telDe(r) !== tel) continue;
      if (r.fim === d.ini || r.ini === d.fim) continue; // horário emendado no mesmo dia: continuação, não remarcação
      if (r.ini === d.ini && r.fim === d.fim) continue; // mesmo horário em outro estúdio: reserva de vários estúdios juntos
      outras.push({ c, r });
    }
    if (!outras.length) return;
    const chave = [d.id, ...outras.map((o) => o.r.id)].sort().join(",");
    if (avisadasDup.has(chave)) return;
    avisadasDup.add(chave);
    const pagas = [d, ...outras.map((o) => o.r)].filter((r) => lerPagamentos(r.description).pago > 0).length;
    const nome = nomeCliente(d.description) || d.summary;
    const msg = `⚠️ Possível remarcação sem apagar a antiga\n${nome} (final ${tel.slice(-4)}) agora tem ${outras.length + 1} reservas:\n` +
      `🆕 ${nomeAgenda(calId)} · ${d.summary} · ${quando(d)}\n` +
      outras.map((o) => `• ${nomeAgenda(o.c)} · ${o.r.summary} · ${quando(o.r)}`).join("\n") +
      `\n\nSe o cliente pediu para MUDAR o horário, apague (ou cancele) a reserva antiga.` +
      (pagas > 1 ? `\n💰 O sinal aparece como pago em ${pagas} reservas: pode estar contado 2 vezes.` : "") +
      `\nSe são reservas diferentes mesmo, ignore este aviso.`;
    await enviar(adminChat, msg, true);
  } catch (e) { console.error("Registro (radar duplicada):", e.message); }
}

// ---------- 2c. suspeitas de erro na agenda (pedido do usuário em 20/12/2026) ----------
// NA HORA (o vigia confere 4 min depois da última mudança, para não pegar uma edição pela metade):
//   encavalado no mesmo estúdio (AB = A + B) · estúdio na agenda da outra unidade · horário do título ≠ horário do evento
//   · reserva em dia fechado (25/12, 01/01) ou depois das 12h em 24/12 e 31/12 · evento em Cancelados sendo editado
//   · "não veio" gravado com outra reserva do mesmo telefone a até 3 dias (remarcação?)
// 19h (amanhã e depois): tudo acima + mesmo telefone com 2 reservas futuras · "pré" com pagamento / sem "pré" e sem
//   pagamento · "pré" de amanhã sem sinal · sem telefone · pago bem acima da tabela.
// Cada suspeita tem o botão "Está certo": não avisa mais. Fica guardado na aba "Suspeitas" da planilha.
// Fim de semana com menos de 3h NÃO entra: a equipe marca 2h no fim de semana o tempo todo.
const CAB_SUS = ["Data", "Hora", "Chave", "Tipo", "Agenda", "Título", "Quando", "Situação", "Detalhe"];
const ESPERA_SUS_MS = 4 * 60 * 1000;
const FREQUENTES_RE = /kariston|lion|dany|dani lin|raffa/i; // clientes que sempre têm várias reservas (não entram no "mesmo telefone")
const suspeitas = new Map();     // chave → "avisado" | "está certo"
const idsCurtos = new Map();     // id do botão → { chave, s, calId, r }
const pendentes = new Map();     // "calId|eventId" → { t, motivos: Set }

const ESTUDIOS_ACL = ["A", "B", "C", "D", "AB"], ESTUDIOS_BV = ["1", "2", "3"];
const conflitam = (a, b) => a === b || (a === "AB" && (b === "A" || b === "B")) || (b === "AB" && (a === "A" || a === "B"));
const ehBloq = (r) => /BLOQ|FECHAD|MANUTEN/i.test(r?.summary || "");
const ehReserva = (r) => r && r.ini && r.ini.length > 10 && !ehBloq(r);
const diaSP = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: TZ });
const minSP = (iso) => { const d = new Date(iso); return ((d.getUTCHours() + 21) % 24) * 60 + d.getUTCMinutes(); };
const hm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const calDe = (k) => k.slice(0, k.lastIndexOf("|"));
function idCurto(chave) { let h = 5381; for (const c of chave) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0; return h.toString(36); }
const comoEv = (r) => ({ id: r.id, summary: r.summary, description: r.description, start: { dateTime: r.ini }, end: { dateTime: r.fim } });

// "14-16/B", "10:30-12:30/D", "13:30-15:30/1", "9h-11h30" → { ini, fim } em minutos; títulos sem "-" (ex.: "10:12/D") não são lidos
export function horarioDoTitulo(summary) {
  const m = (summary || "").match(/(\d{1,2})(?:\s*[:h.]\s*(\d{2}))?\s*h?\s*[-–]\s*(\d{1,2})(?:\s*[:h.]\s*(\d{2}))?/);
  if (!m) return null;
  const ini = +m[1] * 60 + +(m[2] || 0), fim = +m[3] * 60 + +(m[4] || 0);
  if (+m[1] > 24 || +m[3] > 24 || +(m[2] || 0) > 59 || +(m[4] || 0) > 59) return null;
  return { ini: ini % 1440, fim: fim % 1440 };
}

// problemas que valem aviso na hora (itens 1, 2, 3 e 5)
function problemasGraves(calId, r) {
  const out = [];
  if (!ehReserva(r) || calId === calIds[2]) return out;
  const est = estudio(r.summary);
  if (calId === calIds[0] && ESTUDIOS_BV.includes(est)) out.push({ tipo: "agenda", ids: [r.id], txt: `Estúdio ${est} é da Bela Vista, mas a reserva está na agenda da Aclimação` });
  if (calId === calIds[1] && ESTUDIOS_ACL.includes(est)) out.push({ tipo: "agenda", ids: [r.id], txt: `Estúdio ${est} é da Aclimação, mas a reserva está na agenda da Bela Vista` });
  if (est === "?") out.push({ tipo: "sem-estudio", ids: [r.id], txt: `O título não diz o estúdio` });
  const t = horarioDoTitulo(r.summary), i = minSP(r.ini), f = minSP(r.fim);
  const difere = (a, b) => Math.min(Math.abs(a - b), 1440 - Math.abs(a - b)) > 5; // até 5 min de folga (ex.: "00:00" × 23:55)
  if (t && (difere(t.ini, i) || difere(t.fim, f))) out.push({ tipo: "titulo", ids: [r.id], txt: `O título diz ${hm(t.ini)}–${hm(t.fim)}, mas o evento está das ${hm(i)} às ${hm(f)}` });
  if (est !== "?") {
    const ri = new Date(r.ini), rf = new Date(r.fim);
    for (const [k, o] of snapshot) {
      if (calDe(k) !== calId || o.id === r.id || !o.ini || o.ini.length <= 10) continue;
      if (!(new Date(o.ini) < rf && new Date(o.fim) > ri)) continue;
      if (!conflitam(est, estudio(o.summary))) continue;
      out.push({ tipo: "encavalado", ids: [r.id, o.id], txt: `Encavala com "${o.summary}" (${quando(o)}) · ${nomeCliente(o.description)}` });
    }
  }
  const md = diaSP(r.ini).slice(5);
  if (md === "12-25" || md === "01-01") out.push({ tipo: "fechado", ids: [r.id], txt: `Em ${md === "12-25" ? "25/12" : "01/01"} o estúdio está fechado` });
  else if ((md === "12-24" || md === "12-31") && (f > 12 * 60 || f <= i)) out.push({ tipo: "fechado", ids: [r.id], txt: `Em ${md === "12-24" ? "24/12" : "31/12"} o estúdio só abre até as 12h` });
  return out;
}

// outros telefones iguais em reservas futuras (item 4)
function mesmoTelefone(calId, r, dias = null) {
  const tel = telDe(r);
  if (!tel || FREQUENTES_RE.test(nomeCliente(r.description))) return [];
  const out = [], agora = Date.now();
  for (const [k, o] of snapshot) {
    const c = calDe(k);
    if (c === calIds[2] || !calIds.includes(c) || o.id === r.id || !ehReserva(o) || telDe(o) !== tel) continue;
    if (dias == null && new Date(o.fim).getTime() < agora) continue;
    if (dias != null && Math.abs(new Date(o.ini) - new Date(r.ini)) > dias * 86400000) continue;
    if (o.fim === r.ini || o.ini === r.fim) continue;          // horário emendado: continuação
    if (o.ini === r.ini && o.fim === r.fim) continue;          // mesmo horário em outro estúdio
    out.push({ c, o });
  }
  return out;
}

// todas as suspeitas de uma reserva (lista das 19h e !suspeitas)
function todasSuspeitas(calId, r) {
  const out = problemasGraves(calId, r);
  if (!ehReserva(r) || calId === calIds[2]) return out;
  for (const { c, o } of mesmoTelefone(calId, r))
    out.push({ tipo: "telefone", ids: [r.id, o.id], txt: `Mesmo telefone tem outra reserva: ${nomeAgenda(c)} · ${o.summary} · ${quando(o)} (remarcação sem apagar a antiga?)` });
  const p = lerPagamentos(r.description), pre = /pr[eé](\W|$)/i.test(r.summary);
  if (pre && p.pago > 0) out.push({ tipo: "pre-pago", ids: [r.id], txt: `Título ainda com "pré", mas tem pagamento anotado (${brl(p.pago)})` });
  if (!pre && !p.pago && !p.naoVeio) out.push({ tipo: "sem-pagamento", ids: [r.id], txt: `Sem "pré" no título e sem nenhum pagamento anotado` });
  const amanha = new Date(Date.now() + 86400000).toLocaleDateString("en-CA", { timeZone: TZ });
  if (pre && !p.pago && diaSP(r.ini) === amanha) out.push({ tipo: "pre-amanha", ids: [r.id], txt: `É amanhã e continua "pré", sem sinal` });
  if (!temTelefone(`${r.description} ${r.summary}`)) out.push({ tipo: "sem-telefone", ids: [r.id], txt: `Sem telefone na descrição` });
  const v = valorTabela(comoEv(r), calId) || {};
  if (v.total && p.pago > v.total + 50) out.push({ tipo: "acima-tabela", ids: [r.id], txt: `Pago ${brl(p.pago)}, tabela ${brl(v.total)}: conferir extras ou pagamento contado 2 vezes` });
  return out;
}

const chaveDe = (s) => `${s.tipo}|${[...s.ids].sort().join(",")}`;
function guardar(chave, situacao, s, calId, r) {
  suspeitas.set(chave, situacao);
  if (!sheets) return;
  const { data, hora } = dataHora();
  sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID, range: `'${ABA_SUS}'!A:I`, valueInputOption: "RAW", insertDataOption: "INSERT_ROWS",
    requestBody: { values: [[data, hora, chave, s?.tipo || "", calId ? nomeAgenda(calId) : "", r?.summary || "", r ? quando(r) : "", situacao, s?.txt || ""]] },
  }).catch((e) => console.error("Registro (suspeitas, planilha):", e.message));
}
async function carregarSuspeitas() {
  if (!sheets) return;
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `'${ABA_SUS}'!A1:I` });
  const v = r.data.values || [];
  if (!v.length) await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `'${ABA_SUS}'!A1`, valueInputOption: "RAW", requestBody: { values: [CAB_SUS] } });
  for (const l of v.slice(1)) if (l[2] && (l[7] === "está certo" || suspeitas.get(l[2]) !== "está certo")) suspeitas.set(l[2], l[7]);
  console.log(`Registro: ${suspeitas.size} suspeitas já avisadas carregadas.`);
}

function botaoSus(chave, s, calId, r) {
  const id = idCurto(chave);
  idsCurtos.set(id, { chave, s, calId, r });
  return id;
}

async function avisarNaHora(calId, r, s) {
  const chave = chaveDe(s);
  if (suspeitas.has(chave)) return;
  guardar(chave, "avisado", s, calId, r);
  const texto = `🔎 Suspeita na agenda\n${nomeAgenda(calId)} · ${r.summary} · ${quando(r)}\n👤 ${nomeCliente(r.description)}\n👉 ${s.txt}`;
  const linha = [{ text: "✅ Está certo", callback_data: `sp:${botaoSus(chave, s, calId, r)}` }];
  if (r.link) linha.push({ text: "Abrir na agenda", url: r.link });
  if (tg) await tg("sendMessage", { chat_id: adminChat, text: texto, reply_markup: { inline_keyboard: [linha] } });
  else await enviar(adminChat, texto, true);
}

// chamada a cada criação/alteração (pelo robô ou direto no Google Agenda)
function aposMudanca(calId, a, d) {
  try {
    if (!d || !adminChat) return;
    if (calId !== calIds[2]) agendarConferencia(calId, d.id, "graves");
    const nv = (x) => /\[fechamento[^\]]*n[aã]o veio/i.test(x?.description || "");
    if (calId !== calIds[2] && nv(d) && !nv(a)) agendarConferencia(calId, d.id, "naoveio");
  } catch (e) { console.error("Registro (suspeitas):", e.message); }
}
function agendarConferencia(calId, eventId, motivo) {
  const k = `${calId}|${eventId}`, p = pendentes.get(k) || { motivos: new Set() };
  p.t = Date.now(); p.motivos.add(motivo);
  pendentes.set(k, p);
}

// a cada volta do vigia: confere o que ficou parado por 4 min (a edição terminou) e avisa o que continua errado
async function conferirPendentes() {
  if (!adminChat) return;
  for (const [k, p] of pendentes) {
    if (Date.now() - p.t < ESPERA_SUS_MS) continue;
    pendentes.delete(k);
    const calId = calDe(k), r = snapshot.get(k);
    if (!r || new Date(r.fim || r.ini).getTime() < Date.now() - 86400000) continue; // apagado ou já passou
    if (p.motivos.has("graves")) for (const s of problemasGraves(calId, r)) await avisarNaHora(calId, r, s);
    if (p.motivos.has("cancelados"))
      await avisarNaHora(calId, r, { tipo: "cancelados", ids: [r.id], txt: "Este evento está em Cancelados, mas alguém continua mexendo nele. Foi cancelado mesmo?" });
    if (p.motivos.has("naoveio")) {
      const outras = mesmoTelefone(calId, r, 3);
      if (outras.length) await avisarNaHora(calId, r, { tipo: "naoveio", ids: [r.id],
        txt: `Gravado "não veio", mas o mesmo telefone tem ${outras.map(({ c, o }) => `${nomeAgenda(c)} · ${o.summary} · ${quando(o)}`).join("; ")}. Foi remarcação? Se o cliente veio na outra, corrija o "não veio".` });
    }
  }
}

// lista das 19h (e !suspeitas): reservas de amanhã e depois de amanhã
function calcularLista() {
  const hojeSP = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  const ini = new Date(`${hojeSP}T00:00:00-03:00`); ini.setDate(ini.getDate() + 1);
  const fim = new Date(ini); fim.setDate(fim.getDate() + 2);
  const itens = [];
  for (const [k, r] of snapshot) {
    const calId = calDe(k);
    if (calId === calIds[2] || !calIds.includes(calId) || !ehReserva(r)) continue;
    const t = new Date(r.ini);
    if (t < ini || t >= fim) continue;
    for (const s of todasSuspeitas(calId, r)) {
      const chave = chaveDe(s);
      if (suspeitas.get(chave) === "está certo") continue;
      if (s.tipo === "encavalado" || s.tipo === "telefone") { if (itens.some((x) => x.chave === chave)) continue; }
      itens.push({ chave, s, calId, r, t: t.getTime() });
    }
  }
  return itens.sort((a, b) => a.t - b.t);
}
export async function listaSuspeitas(destino) {
  if (!orig) return;
  const itens = calcularLista();
  if (!itens.length) return enviar(destino, "🔎 Agenda de amanhã e depois: nenhuma suspeita de erro.", true);
  const h = (iso) => new Date(iso).toLocaleTimeString("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
  const linhas = itens.map((x, n) => {
    const dia = new Date(x.r.ini).toLocaleDateString("pt-BR", { timeZone: TZ, weekday: "short", day: "2-digit", month: "2-digit" });
    return `${n + 1}. ${dia} ${h(x.r.ini)}–${h(x.r.fim)} · ${x.calId === calIds[1] ? "BV" : "Acl"} ${estudio(x.r.summary)} · ${nomeCliente(x.r.description)}\n     👉 ${x.s.txt}`;
  });
  const texto = `🔎 Suspeitas na agenda (amanhã e depois): ${itens.length}\n\n${linhas.join("\n\n")}\n\nToque no número quando estiver certo (não aviso mais desse).`;
  const botoes = itens.slice(0, 40).map((x, n) => ({ text: `✅ ${n + 1}`, callback_data: `sp:${botaoSus(x.chave, x.s, x.calId, x.r)}` }));
  const kb = []; for (let i = 0; i < botoes.length; i += 5) kb.push(botoes.slice(i, i + 5));
  for (let k = 0; k < texto.length; k += 3900) {
    const ultimo = k + 3900 >= texto.length;
    await tg("sendMessage", { chat_id: destino, text: texto.slice(k, k + 3900), reply_markup: ultimo ? { inline_keyboard: kb } : undefined });
  }
}

export async function botaoSuspeita(cq) {
  const id = String(cq.data).split(":")[1];
  if (!idsCurtos.has(id)) calcularLista().forEach((x) => botaoSus(x.chave, x.s, x.calId, x.r)); // depois de reiniciar o robô
  const x = idsCurtos.get(id);
  if (!x) return tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Não achei essa suspeita (talvez já corrigida). Mande !suspeitas para ver a lista atual.", show_alert: true });
  if (suspeitas.get(x.chave) !== "está certo") guardar(x.chave, "está certo", x.s, x.calId, x.r);
  await tg("answerCallbackQuery", { callback_query_id: cq.id, text: `Ok: ${x.r.summary} marcado como certo. Não aviso mais.` });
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
  if (/^(R\$\s*)?\d+([.,]\d+)?\s*(reais\s*)?(pago|pix|cr[eé]dito|cart[aã]o|d[eé]bito|dinheiro)/i.test(n)) n = ""; // 1ª linha é pagamento, não nome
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

// semana de segunda a domingo (horário de SP)
function semanaDe(d) {
  const iso = d.toLocaleDateString("en-CA", { timeZone: TZ });
  const base = new Date(`${iso}T12:00:00-03:00`);
  const dow = (base.getUTCDay() + 6) % 7; // 0 = segunda
  const seg = new Date(base.getTime() - dow * 86400000), dom = new Date(seg.getTime() + 6 * 86400000);
  const f = (x) => x.toLocaleDateString("pt-BR", { timeZone: TZ, day: "2-digit", month: "2-digit" });
  return { chave: seg.toLocaleDateString("en-CA", { timeZone: TZ }), rotulo: `${f(seg)} a ${f(dom)}`, seg, dom };
}

// o que uma pessoa da equipe recebeu na semana (campo "felipe" ou "wagner" de lerPagamentos)
async function recebidoNaSemana(destino, semanasAtras, campo, titulo, vazio, rodape) {
  if (!orig) return;
  const s = semanaDe(new Date(Date.now() - semanasAtras * 7 * 86400000));
  const ini = new Date(`${s.chave}T00:00:00-03:00`), fim = new Date(ini.getTime() + 7 * 86400000);
  const itens = [];
  let total = 0;
  for (const [idx, calId] of calIds.entries()) {
    const evs = await listarTudo({ calendarId: calId, timeMin: ini.toISOString(), timeMax: fim.toISOString(), singleEvents: true, orderBy: "startTime" });
    for (const ev of evs) {
      const p = lerPagamentos(ev.description || "");
      if (!p[campo] || !ev.start?.dateTime) continue;
      const d = new Date(ev.start.dateTime);
      total += p[campo];
      itens.push({ t: d.getTime(), l: `• ${d.toLocaleDateString("pt-BR", { timeZone: TZ, weekday: "short", day: "2-digit", month: "2-digit" })} · Estúdio ${estudio(ev.summary)} · ${nomeCliente(ev.description)} · ${brl(p[campo])}${p.formas ? ` (${p.formas})` : ""}${idx === 2 ? " · cancelada" : ""}` });
    }
  }
  itens.sort((a, b) => a.t - b.t);
  await enviar(destino, `${titulo} ${s.rotulo}: ${brl(total)} em ${itens.length} reserva(s)\n\n${itens.map((x) => x.l).join("\n") || vazio}\n\n${rodape}`, true);
}

// resumo do que o Felipe recebeu na semana (domingo 21h e comando !felipe)
export const felipeDaSemana = (destino, semanasAtras = 0) => recebidoNaSemana(destino, semanasAtras, "felipe",
  "💸 Felipe recebeu na semana", "nenhum pagamento anotado para o Felipe",
  `(conta o que está anotado como recebido pelo Felipe: no fechamento ou com "Felipe" na anotação do pagamento)`);

// dinheiro que ficou com o Wagner na semana (segunda 9h, semana passada, e comando !wagner)
export const wagnerDaSemana = (destino, semanasAtras = 0) => recebidoNaSemana(destino, semanasAtras, "wagner",
  "💵 Wagner pegou em dinheiro na semana", "nenhum pagamento em dinheiro anotado",
  `👉 Descontar esse valor no pagamento do Wagner.\n(conta todo pagamento anotado como dinheiro: no fechamento ou com "dinheiro" na anotação do pagamento)`);

// ---------- 4b. diárias e saldo do Felipe (14/12/2026) ----------
// Aba "Felipe diárias": uma linha por semana (o robô grava pela pergunta de segunda; dá para editar à mão).
// Saldo = saldo anterior + diárias + despesas − PIX que ele recebeu dos clientes − PIX do Dionizio.
// Positivo: o Felipe tem a receber. Negativo: ficou com dinheiro a mais (desconta na semana seguinte).
const ABA_FELD = "Felipe diárias";
const CAB_FELD = ["Semana (segunda)", "Dias trabalhados", "Diárias", "Despesas", "PIX do Dionizio", "PIX de clientes (guardado)", "Saldo final informado", "Observação"];
const DIAS = ["seg", "ter", "qua", "qui", "sex", "sáb", "dom"];
const valorDia = (i) => (i >= 5 ? 160 : 110); // sábado e domingo R$ 160; dia de semana R$ 110
const numPlan = (s) => {
  const t = String(s ?? "").replace(/[^\d,.-]/g, "");
  if (!t) return null;
  const n = parseFloat(/,/.test(t) ? t.replace(/\./g, "").replace(",", ".") : t);
  return Number.isFinite(n) ? n : null;
};
const chaveDeData = (s) => { // "14/12/2026" ou "14/12" → "2026-12-14" (segunda da semana)
  const m = String(s || "").match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  if (!m) return null;
  const ano = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : new Date().getFullYear();
  return semanaDe(new Date(`${ano}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T12:00:00-03:00`)).chave;
};
let ultimoFelipe = {}; // chave → linha calculada (para a mensagem de segunda)

async function lerDiariasFelipe() {
  let vals;
  try {
    vals = (await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `'${ABA_FELD}'!A:H` })).data.values || [];
  } catch (e) {
    if (!/Unable to parse range/i.test(e.message)) throw e;
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: ABA_FELD } } }] } });
    // ponto de partida: relatórios do Felipe aceitos como corretos pelo Dionizio em 14/12/2026
    const inicio = [CAB_FELD,
      ["16/11/2026", "", "", "", "", 480, 73, "saldo final do relatório do Felipe: R$ 73 a receber"],
      ["23/11/2026", "seg, ter, qua, qui, sex, sáb, dom", 870, 30, 300, 550, "", "café 24/11 · PIX Dionizio 27/11"],
      ["30/11/2026", "seg, ter, qua, qui, sex", 550, 56, 0, 940, "", "cafés 30/11 e 04/12"],
      ["07/12/2026", "seg, ter (especial), qua, qui", 490, 29, 0, 587, "", "terça 08/12 especial R$ 160 · sexta 11/12 não trabalhou · café 09/12"],
      ["14/12/2026", "seg, ter, qua, qui, sex", 550, 0, 0, "", "", "previsto seg a sex (Dionizio, 14/12)"]];
    await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `'${ABA_FELD}'!A1`, valueInputOption: "RAW", requestBody: { values: inicio } });
    vals = inicio;
  }
  const mapa = {};
  vals.slice(1).forEach((r, k) => {
    const chave = chaveDeData(r[0]);
    if (!chave) return;
    mapa[chave] = { linha: k + 2, dias: r[1] || "", diarias: numPlan(r[2]), despesas: numPlan(r[3]), pixDion: numPlan(r[4]),
      clientesGuardado: numPlan(r[5]), saldoInformado: numPlan(r[6]), obs: r[7] || "" };
  });
  return mapa;
}

async function gravarDiariaFelipe(chave, campos) {
  const mapa = await lerDiariasFelipe();
  const atual = mapa[chave] || {};
  const [a, m, d] = chave.split("-");
  const linha = [`${d}/${m}/${a}`, campos.dias ?? atual.dias ?? "", campos.diarias ?? atual.diarias ?? "", campos.despesas ?? atual.despesas ?? "",
    campos.pixDion ?? atual.pixDion ?? "", atual.clientesGuardado ?? "", atual.saldoInformado ?? "", campos.obs ?? atual.obs ?? ""];
  if (atual.linha) await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: `'${ABA_FELD}'!A${atual.linha}`, valueInputOption: "RAW", requestBody: { values: [linha] } });
  else await sheets.spreadsheets.values.append({ spreadsheetId: SHEET_ID, range: `'${ABA_FELD}'!A:H`, valueInputOption: "RAW", insertDataOption: "INSERT_ROWS", requestBody: { values: [linha] } });
}

// monta a aba "Felipe por semana" com o saldo encadeado semana a semana
async function saldoFelipe(semanas, iniChave) {
  const diarias = await lerDiariasFelipe();
  const chaves = [...new Set([...Object.keys(semanas), ...Object.keys(diarias)])].sort();
  const linhas = [], guardar = [];
  let saldo = null;
  ultimoFelipe = {};
  for (const k of chaves) {
    const s = semanas[k], d = diarias[k] || {};
    const rot = s?.rot || semanaDe(new Date(`${k}T12:00:00-03:00`)).rotulo;
    const aoVivo = k >= iniChave; // semana dentro do período que o robô lê da agenda
    const clientes = aoVivo ? (s?.v || 0) : (d.clientesGuardado ?? s?.v ?? 0);
    if (aoVivo && d.linha && d.clientesGuardado !== clientes) guardar.push({ range: `'${ABA_FELD}'!F${d.linha}`, values: [[clientes]] });
    const anterior = saldo;
    let final = null;
    if (d.saldoInformado != null) final = d.saldoInformado;
    else if (saldo != null || d.linha) final = (saldo || 0) + (d.diarias || 0) + (d.despesas || 0) - clientes - (d.pixDion || 0);
    if (final != null) saldo = final;
    const situacao = final == null ? "" : final > 0 ? `a receber ${brl(final)}` : final < 0 ? `recebeu a mais ${brl(-final)} (desconta na semana seguinte)` : "quitado";
    const r = { rot, n: s?.n || 0, clientes, dias: d.dias || "", diarias: d.diarias, despesas: d.despesas, pixDion: d.pixDion, anterior, final, situacao, obs: d.obs || "" };
    ultimoFelipe[k] = r;
    linhas.push([rot, r.n, clientes, r.dias, d.diarias ?? "", d.despesas ?? "", d.pixDion ?? "", d.saldoInformado != null ? "" : anterior ?? "", final ?? "", situacao,
      [s?.itens.join(" · "), r.obs].filter(Boolean).join(" · ")]);
  }
  if (guardar.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: "RAW", data: guardar } });
  return linhas;
}

function textoSaldoFelipe(k) {
  const r = ultimoFelipe[k];
  if (!r) return "";
  const sinal = (n) => (n == null ? "—" : n >= 0 ? `a receber ${brl(n)}` : `recebeu a mais ${brl(-n)}`);
  return `🧮 Felipe · semana ${r.rot}\n` +
    `Saldo anterior: ${sinal(r.anterior)}\n` +
    `Diárias: + ${brl(r.diarias || 0)}${r.dias ? ` (${r.dias})` : ""}\n` +
    `Despesas: + ${brl(r.despesas || 0)}\n` +
    `PIX de clientes com ele: − ${brl(r.clientes || 0)}\n` +
    `PIX seu para ele: − ${brl(r.pixDion || 0)}\n` +
    `👉 Resultado: ${r.situacao || "—"}`;
}

// toda segunda 9h: pergunta quais dias o Felipe trabalhou na semana passada (botões por dia)
const fdEstado = new Map(); // chatId → { chave, rot, dias:Set, etapa }
const tecladoDias = (st) => ({ inline_keyboard: [
  DIAS.slice(0, 4).map((n, i) => ({ text: `${st.dias.has(i) ? "✅" : "▫️"} ${n}`, callback_data: `fd:t:${i}` })),
  DIAS.slice(4).map((n, j) => ({ text: `${st.dias.has(j + 4) ? "✅" : "▫️"} ${n}`, callback_data: `fd:t:${j + 4}` })),
  [{ text: `Confirmar (${st.dias.size} dia${st.dias.size === 1 ? "" : "s"})`, callback_data: "fd:ok" }],
] });

export async function perguntarDiasFelipe(chatId, semanasAtras = 1) {
  if (!sheets || !tg) return;
  const s = semanaDe(new Date(Date.now() - semanasAtras * 7 * 86400000));
  const d = (await lerDiariasFelipe())[s.chave];
  const dias = new Set();
  if (d?.dias) DIAS.forEach((n, i) => { if (new RegExp(`(^|\\W)${n}`, "i").test(d.dias.replace(/sab/gi, "sáb"))) dias.add(i); });
  else [0, 1, 2, 3, 4].forEach((i) => dias.add(i));
  const st = { chave: s.chave, rot: s.rotulo, dias, etapa: "dias" };
  fdEstado.set(String(chatId), st);
  await tg("sendMessage", { chat_id: chatId, reply_markup: tecladoDias(st),
    text: `👷 Quais dias o Felipe trabalhou na semana ${s.rotulo}?${d?.dias ? `\n(já anotado: ${d.dias})` : ""}\nToque para marcar ou desmarcar e depois em Confirmar. Dia de semana ${brl(110)}, sábado e domingo ${brl(160)}.` });
}

async function concluirDiasFelipe(chatId, st, despesas, pixDion) {
  fdEstado.delete(String(chatId));
  const idx = [...st.dias].sort((a, b) => a - b);
  await gravarDiariaFelipe(st.chave, { dias: idx.map((i) => DIAS[i]).join(", ") || "nenhum", diarias: idx.reduce((t, i) => t + valorDia(i), 0), despesas, pixDion });
  await atualizarReservas();
  await enviar(chatId, `💾 Anotado na aba "${ABA_FELD}".\n\n${textoSaldoFelipe(st.chave)}`, true);
}

export async function botaoDiasFelipe(cq) {
  const chatId = String(cq.message?.chat?.id || "");
  await tg("answerCallbackQuery", { callback_query_id: cq.id });
  const st = fdEstado.get(chatId);
  if (!st) return enviar(chatId, "Essa pergunta já terminou. Mande !diarias para responder de novo.", true);
  const [, acao, valor] = String(cq.data).split(":");
  if (acao === "t" && st.etapa === "dias") {
    const i = +valor; st.dias.has(i) ? st.dias.delete(i) : st.dias.add(i);
    return tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cq.message.message_id, reply_markup: tecladoDias(st) });
  }
  if (acao === "ok" && st.etapa === "dias") {
    st.etapa = "extras";
    return tg("sendMessage", { chat_id: chatId, reply_markup: { inline_keyboard: [[{ text: "Não teve", callback_data: "fd:nada" }]] },
      text: `Teve despesa do Felipe (café etc.) ou PIX seu para ele nessa semana?\nDigite, por exemplo: despesa 29  ou  pix 300  ou  despesa 29 pix 300` });
  }
  if (acao === "nada" && st.etapa === "extras") return concluirDiasFelipe(chatId, st, 0, 0);
}

// resposta digitada (despesa / pix); devolve true se a mensagem era para essa pergunta
export async function textoDiasFelipe(chatId, texto) {
  const st = fdEstado.get(String(chatId));
  if (!st || st.etapa !== "extras") return false;
  const t = texto.toLowerCase();
  const pega = (re) => { const m = t.match(re); return m ? numPlan(m[1]) : null; };
  const despesas = pega(/despesa\D*([\d.,]+)/), pix = pega(/pix\D*([\d.,]+)/);
  if (despesas == null && pix == null) {
    if (/^(n[aã]o|nada|0)\b/.test(t.trim())) { await concluirDiasFelipe(chatId, st, 0, 0); return true; }
    await enviar(chatId, "Não entendi. Digite assim: despesa 29  ou  pix 300  (ou toque em Não teve).", true);
    return true;
  }
  await concluirDiasFelipe(chatId, st, despesas || 0, pix || 0);
  return true;
}

// ---------- 5. reservas e pagamentos (aba refeita a cada hora) ----------
// lê o que a equipe anota na descrição: "R$50 pago", "50,00 pago", "R$70 pix", "50 crédito mais 50 pix",
// "[pago R$50 - 24/11/2026]", "antecipado 50 pago". Soma os valores e junta as formas de pagamento.
// "devendo" / "em aberto" é o que o cliente ainda deve (não entra no pago): "R$70 pago +170 devendo", "R$850 em aberto"
const DEVE_RE = /devendo|em aberto|n[aã]o pag/i;
export function lerPagamentos(desc) {
  const notas = [], formas = new Set();
  let pago = 0, felipe = 0, wagner = 0, devendo = 0;
  const cliente = nomeCliente(desc);
  for (let [idx, l] of (desc || "").split("\n").entries()) {
    l = l.trim();
    const semCliente = idx === 0 ? l.replace(cliente, " ") : l; // cliente chamado Felipe não conta
    if (!l || /^\[cobrado|^\[cancelado/i.test(l)) continue;
    const temPagamento = /pago|pix|qr ?code|cr[eé]dito|cart[aã]o|d[eé]bito|dinheiro|esp[eé]cie|antecipado|\blink\b/i.test(l);
    if (!temPagamento && !DEVE_RE.test(l)) continue;
    notas.push(l);
    const limpa = l.replace(/\+?\d[\d\s().-]{7,}\d/g, " ")            // telefones
                   .replace(/\d{1,2}\/\d{1,2}(\/\d{2,4})?/g, " ");    // datas
    // cada trecho ("100 no dinheiro + 60 no pix") conta para quem recebeu: Felipe se citado; dinheiro fica com o Wagner
    const soDinheiro = DINHEIRO_RE.test(l) && !OUTRA_FORMA_RE.test(l);
    for (const trecho of limpa.split(/\+|·|;|\s+e\s+(?=r\$|\d)/i)) {
      const dinheiro = soDinheiro || DINHEIRO_RE.test(trecho);
      const deve = DEVE_RE.test(trecho);
      for (const m of trecho.matchAll(/(?:R\$\s*)?(\d{1,5}(?:[.,]\d{1,2})?)/g)) {
        const n = parseFloat(m[1].replace(",", "."));
        if (!(n >= 10 && n < 20000)) continue;
        if (deve) { devendo += n; continue; }
        pago += n;
        if (FELIPE_RE.test(semCliente)) felipe += n; else if (dinheiro) wagner += n;
      }
    }
    if (!temPagamento) continue; // linha só de dívida: não diz forma de pagamento
    if (/pix|qr ?code/i.test(l)) formas.add("Pix");
    if (/cr[eé]dito|cart[aã]o|\blink\b/i.test(l)) formas.add("Cartão");
    if (/d[eé]bito/i.test(l)) formas.add("Débito");
    if (/dinheiro|esp[eé]cie/i.test(l)) formas.add("Dinheiro");
    if (!/pix|qr ?code|cr[eé]dito|cart[aã]o|\blink\b|d[eé]bito|dinheiro|esp[eé]cie/i.test(l)) formas.add("não anotado");
  }
  const fx = (desc || "").match(/\[fechamento[^\]]*\]/i);
  if (fx) {
    if (/n[aã]o veio/i.test(fx[0])) return { pago, felipe, wagner, devendo, formas: [...formas].join(" + "), notas: notas.join(" · "), naoVeio: true };
    const num = (s) => parseFloat(s.replace(/\./g, "").replace(",", "."));
    const fel = fx[0].match(/recebeu:[^\]]*Felipe R\$\s*([\d.]+(?:,\d{1,2})?)/i);
    const felFx = fel ? num(fel[1]) : /recebeu:/i.test(fx[0]) ? 0 : felipe;
    const tot = fx[0].match(/total R\$\s*([\d.]+(?:,\d{1,2})?)/i);
    const forma = (fx[0].match(/·\s*(Pix|Cartão|Débito|Dinheiro|Misto)/i) || [])[1] || "";
    // a agenda diz "dinheiro"; a planilha conta esse dinheiro como do Wagner
    const din = fx[0].match(/dinheiro R\$\s*([\d.]+(?:,\d{1,2})?)/i);
    const wagFx = din ? num(din[1]) : /^dinheiro$/i.test(forma) && tot ? num(tot[1]) : /^misto$/i.test(forma) ? wagner : 0;
    if (tot) return { pago: num(tot[1]), felipe: felFx, wagner: wagFx, devendo: 0, formas: forma, notas: notas.join(" · "), totalFechado: true };
  }
  return { pago, felipe, wagner, devendo, formas: [...formas].join(" + "), notas: notas.join(" · ") };
}

// Reservas até esta data (inclusive) são histórico: o usuário revisou e deu como certas em 04/12/2026.
// Nelas o "pré" do título é ignorado e não se calcula "falta pagar"; o fechamento vale daqui para frente.
const HISTORICO_ATE = "2026-12-03";
const ehHistorico = (ev) => new Date(ev.start?.dateTime || ev.start?.date).toLocaleDateString("en-CA", { timeZone: TZ }) <= HISTORICO_ATE;

const CAB_RES = ["Data", "Dia", "Início", "Fim", "Horas", "Unidade", "Estúdio", "Cliente", "Telefone", "Situação",
  "Sinal (1/3 da tabela)", "Valor final (tabela)", "Pago (anotado)", "Como pagou", "Felipe recebeu", "Falta pagar", "Anotações de pagamento", "Pedido (*)", "Wagner (dinheiro)"];
const CAB_MES = ["Mês", "Reservas", "Horas", "Valor final (tabela)", "Pago (anotado)", "Falta pagar", "Pix", "Cartão", "Débito", "Dinheiro", "Não anotado", "Canceladas", "Canceladas que tinham pago", "Valor pago das canceladas"];

export async function atualizarReservas() {
  if (!sheets || !orig) return;
  const agora = new Date();
  const [ano, mes] = agora.toLocaleDateString("en-CA", { timeZone: TZ }).split("-").map(Number);
  const pm = mes === 1 ? [ano - 1, 12] : [ano, mes - 1];
  const ini = new Date(`${pm[0]}-${String(pm[1]).padStart(2, "0")}-01T00:00:00-03:00`); // 1º dia do mês passado, hora de SP
  const fim = new Date(agora.getTime() + 90 * 86400000);
  const linhas = [], meses = {}, semanas = {}, semanasWag = {};
  for (const [idx, calId] of calIds.entries()) {
    const itens = await listarTudo({ calendarId: calId, timeMin: ini.toISOString(), timeMax: fim.toISOString(), singleEvents: true, orderBy: "startTime" });
    for (const ev of itens) {
      if (!ev.start?.dateTime) continue;
      const i = new Date(ev.start.dateTime), f = new Date(ev.end.dateTime);
      const horas = Math.round(((f - i) / 3600000) * 100) / 100;
      const titulo = ev.summary || "", desc = ev.description || "";
      const cancelada = idx === 2;
      const pp = lerPagamentos(desc);
      const hist = !cancelada && ehHistorico(ev);
      const situacao = cancelada ? "cancelada" : pp.naoVeio ? "não veio" : hist ? "fechada (histórico)" : /pr[eé](\W|$)/i.test(titulo) ? "pré (sem sinal)" : pp.totalFechado ? "fechada" : "confirmada";
      const unidade = cancelada ? (/^[123]$/.test(estudio(titulo)) ? "Bela Vista" : "Aclimação") : nomes[calId];
      const calTabela = cancelada ? calIds[unidade === "Aclimação" ? 0 : 1] : calId;
      const v = { ...(valorTabela(ev, calTabela) || {}) };
      const p = pp;
      if (p.totalFechado) v.total = p.pago; // valor real informado no fechamento (vale mais que "devendo" antigo)
      // o que está anotado como "devendo"/"em aberto" vale mais que a conta pela tabela
      // no histórico só conta o que foi anotado como dívida ("R$560 não pagou")
      const falta = cancelada || p.naoVeio ? "" : hist ? (p.devendo || "") : p.devendo ? p.devendo : v.total != null ? Math.max(0, v.total - p.pago) : "";
      const pedido = (titulo + desc).includes("*")
        ? desc.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !/^\[cobrado|^\[pago|^antecipado|^\[cancelado|^R\$|pago$/i.test(l)).join(" · ") || "(ver WhatsApp)" : "";
      const tel = ((desc + " " + titulo).match(/(?:\+?55\s?)?\(?\d{2}\)?[\s.-]?\d{4,5}[\s.-]?\d{4}/) || [""])[0].replace(/\D/g, "");
      const hm = (d) => d.toLocaleTimeString("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
      linhas.push([
        i.toLocaleDateString("pt-BR", { timeZone: TZ }), i.toLocaleDateString("pt-BR", { timeZone: TZ, weekday: "short" }),
        hm(i), hm(f), horas, unidade, estudio(titulo), nomeCliente(desc), tel, situacao,
        v.sinal ?? "", v.total ?? "", p.pago || "", p.formas, p.felipe || "", falta, p.notas, pedido, p.wagner || "",
      ]);
      for (const [campo, mapa] of [["felipe", semanas], ["wagner", semanasWag]]) {
        if (!p[campo]) continue;
        const s = semanaDe(i);
        const w = (mapa[s.chave] = mapa[s.chave] || { rot: s.rotulo, n: 0, v: 0, itens: [] });
        w.n++; w.v += p[campo]; w.itens.push(`${i.toLocaleDateString("pt-BR", { timeZone: TZ, day: "2-digit", month: "2-digit" })} ${nomeCliente(desc)} ${brl(p[campo])}${cancelada ? " (cancelada)" : ""}`);
      }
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
  await escrever(ABA_FEL, ["Semana (seg–dom)", "Reservas", "PIX de clientes com o Felipe", "Dias trabalhados", "Diárias", "Despesas", "PIX do Dionizio",
    "Saldo anterior", "Saldo final (+ a receber / − recebeu a mais)", "Situação", "Detalhe"],
    await saldoFelipe(semanas, semanaDe(ini).chave >= ini.toLocaleDateString("en-CA", { timeZone: TZ }) ? semanaDe(ini).chave : semanaDe(new Date(ini.getTime() + 7 * 86400000)).chave));
  try { // a aba do Wagner pode ainda não existir: cria na primeira vez
    await escrever(ABA_WAG, ["Semana (seg–dom)", "Reservas", "Wagner pegou (dinheiro)", "Detalhe"],
      Object.keys(semanasWag).sort().map((k) => [semanasWag[k].rot, semanasWag[k].n, semanasWag[k].v, semanasWag[k].itens.join(" · ")]));
  } catch (e) {
    if (!/Unable to parse range/i.test(e.message)) throw e;
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: ABA_WAG } } }] } });
    await escrever(ABA_WAG, ["Semana (seg–dom)", "Reservas", "Wagner pegou (dinheiro)", "Detalhe"],
      Object.keys(semanasWag).sort().map((k) => [semanasWag[k].rot, semanasWag[k].n, semanasWag[k].v, semanasWag[k].itens.join(" · ")]));
  }
  await escrever(ABA_MES, CAB_MES, [...resumo, [], [`Atualizado em ${dataHora().data} ${dataHora().hora}. Valor final e sinal pela tabela do robô (não sabe o nº de pessoas). "Pago" = soma do que está anotado na descrição.`]]);
  console.log(`Registro: ${linhas.length} reservas na planilha.`);
}

// ---------- 6. fechamento do dia: o robô pergunta como cada reserva de ontem foi paga ----------
// Para cada reserva: forma de pagamento (botões) → valor total pago (botão com o valor da tabela ou digitado)
// → nome e telefone, se faltarem. Grava na descrição: "[fechamento 02/12: total R$180 · Pix · por Fulano]".
const FORMAS = ["Pix", "Cartão", "Débito", "Dinheiro", "Misto"];
const fech = new Map(); // chatId → { fila, i, dados, msgId, dia, total }

function brl(n) { return "R$ " + Number(n).toLocaleString("pt-BR", { minimumFractionDigits: 0, maximumFractionDigits: 2 }); }
function temTelefone(txt) { return /(?:\+?55\s?)?\(?\d{2}\)?[\s.-]?\d{4,5}[\s.-]?\d{4}/.test(txt || ""); }

// diagnóstico de uma reserva: o que está anotado e o que precisa de revisão
function revisarReserva(ev, calId) {
  const desc = ev.description || "", titulo = ev.summary || "";
  const p = lerPagamentos(desc), v = valorTabela(ev, calId) || {};
  const avisos = [];
  if (p.naoVeio || ehHistorico(ev)) return { p, v, avisos, ok: true };
  if (/pr[eé](\W|$)/i.test(titulo)) avisos.push("ainda está como pré");
  if (p.devendo) avisos.push(`devendo ${brl(p.devendo)}`);
  if (!p.pago) avisos.push("sem pagamento anotado");
  else {
    if (!p.totalFechado && !p.devendo && v.total && p.pago < v.total) avisos.push(`falta ${brl(v.total - p.pago)} pela tabela`);
    const fs = (p.formas || "").split(" + ").filter((x) => x && x !== "não anotado");
    if (!fs.length) avisos.push("sem forma de pagamento");
  }
  if (nomeCliente(desc).startsWith("(sem nome")) avisos.push("sem nome");
  if (!temTelefone(desc + " " + titulo)) avisos.push("sem telefone");
  return { p, v, avisos, ok: !avisos.length };
}

// fechamento: UMA mensagem com todas as reservas do dia; ⚠️ no que precisa revisar.
// O botão "Corrigir os ⚠️" abre as perguntas só das reservas marcadas.
export async function iniciarFechamento(chatId, diasAtras = 1) {
  if (!orig || !tg) return;
  const hojeSP = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  const ini = new Date(`${hojeSP}T00:00:00-03:00`); ini.setDate(ini.getDate() - diasAtras);
  const fim = new Date(ini); fim.setDate(fim.getDate() + 1);
  const todas = [];
  for (const calId of calIds.slice(0, 2)) {
    const itens = await listarTudo({ calendarId: calId, timeMin: ini.toISOString(), timeMax: fim.toISOString(), singleEvents: true, orderBy: "startTime" });
    for (const ev of itens) if (ev.start?.dateTime) todas.push({ calId, ev });
  }
  todas.sort((a, b) => new Date(a.ev.start.dateTime) - new Date(b.ev.start.dateTime));
  const dia = ini.toLocaleDateString("pt-BR", { timeZone: TZ, weekday: "long", day: "2-digit", month: "2-digit" });
  if (!todas.length) return enviar(chatId, `🧾 Fechamento de ${dia}: nenhuma reserva.`, true);
  const h = (d) => d.toLocaleTimeString("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).replace(":00", "h");
  const fila = [];
  let tab = 0, pago = 0, fel = 0, wag = 0;
  const linhas = todas.map(({ calId, ev }) => {
    const r = revisarReserva(ev, calId);
    if (!r.ok && !/\[fechamento/i.test(ev.description || "")) fila.push({ calId, ev });
    tab += r.v.total || 0; pago += r.p.pago || 0; fel += r.p.felipe || 0; wag += r.p.wagner || 0;
    const uni = calId === calIds[1] ? "BV" : "Acl";
    let l = `${r.ok ? "✅" : "⚠️"} ${h(new Date(ev.start.dateTime))}–${h(new Date(ev.end.dateTime))} · ${uni} ${estudio(ev.summary)} · ${nomeCliente(ev.description)}`;
    if (r.p.naoVeio) return l + "\n     não veio";
    l += `\n     tabela ${r.v.total ? brl(r.v.total) : "?"} · pago ${r.p.pago ? brl(r.p.pago) : "—"}${r.p.formas ? ` (${r.p.formas.replace(/não anotado \+ |\+ não anotado/g, "").trim() || "?"})` : ""}${r.p.felipe ? ` · Felipe ${brl(r.p.felipe)}` : ""}${r.p.wagner ? ` · Wagner ${brl(r.p.wagner)}` : ""}`;
    if (r.avisos.length) l += `\n     👉 ${r.avisos.join(", ")}`;
    return l;
  });
  const n = linhas.filter((l) => l.startsWith("⚠️")).length;
  const texto = `🧾 Fechamento de ${dia}\n${todas.length} reserva(s) · tabela ${brl(tab)} · pago ${brl(pago)}${fel ? ` · Felipe ${brl(fel)}` : ""}${wag ? ` · Wagner ${brl(wag)}` : ""}\n` +
    `${n ? `⚠️ ${n} para revisar` : "✅ tudo certo"}\n\n${linhas.join("\n\n")}` +
    (n ? "\n\nCorrija direto na agenda ou toque no botão para eu perguntar só os ⚠️." : "");
  fech.set(String(chatId), { fila, i: 0, dados: {}, dia, total: 0, feitos: 0, parado: true });
  for (let k = 0; k < texto.length; k += 3900) {
    const ultimo = k + 3900 >= texto.length;
    await tg("sendMessage", { chat_id: chatId, text: texto.slice(k, k + 3900),
      reply_markup: ultimo && fila.length ? { inline_keyboard: [[{ text: `Corrigir os ⚠️ (${fila.length})`, callback_data: "fx:ir" }]] } : undefined });
  }
}

function cartao(f) {
  const { calId, ev } = f.fila[f.i];
  const i = new Date(ev.start.dateTime), e = new Date(ev.end.dateTime);
  const h = (d) => d.toLocaleTimeString("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
  const p = lerPagamentos(ev.description || "");
  const v = valorTabela(ev, calId) || {};
  return `📋 ${f.i + 1}/${f.fila.length} · ${h(i)}–${h(e)} · Estúdio ${estudio(ev.summary)} (${nomes[calId]})\n` +
    `👤 ${nomeCliente(ev.description)}\n` +
    `💰 anotado: ${p.notas || "nada"}${v.total ? ` · tabela: ${brl(v.total)}` : ""}`;
}

async function perguntar(chatId) {
  const f = fech.get(String(chatId));
  if (!f || f.parado) return;
  if (f.i >= f.fila.length) {
    fech.delete(String(chatId));
    await enviar(chatId, `✅ Fechamento de ${f.dia} concluído: ${f.feitos} reserva(s) fechada(s), total ${brl(f.total)}.`, true);
    atualizarReservas().catch(() => {});
    return;
  }
  const { calId, ev } = f.fila[f.i];
  const d = f.dados, desc = ev.description || "";
  if (!d.forma) {
    return tg("sendMessage", { chat_id: chatId, text: cartao(f) + "\n\nComo foi pago?", reply_markup: { inline_keyboard: [
      FORMAS.slice(0, 3).map((x) => ({ text: x, callback_data: `fx:f:${x}` })),
      [...FORMAS.slice(3).map((x) => ({ text: x, callback_data: `fx:f:${x}` })), { text: "Não veio", callback_data: "fx:nv" }],
      [{ text: "Pular", callback_data: "fx:pular" }, { text: "Parar", callback_data: "fx:parar" }],
    ] } });
  }
  if (d.total == null) {
    const v = valorTabela(ev, calId) || {};
    d.esperando = "total";
    return tg("sendMessage", { chat_id: chatId, text: `Qual foi o valor TOTAL pago (sinal + restante)? Digite o valor${v.total ? " ou toque no da tabela" : ""}.`,
      reply_markup: v.total ? { inline_keyboard: [[{ text: `${brl(v.total)} (tabela)`, callback_data: `fx:t:${v.total}` }]] } : undefined });
  }
  // dinheiro fica sempre com o Wagner: tudo, se foi só dinheiro; no Misto, pergunta quanto foi em dinheiro
  if (d.wagner == null) {
    if (d.forma === "Dinheiro") d.wagner = d.total;
    else if (d.forma === "Misto") { d.esperando = "wagner"; return enviar(chatId, `Quanto foi em DINHEIRO? (fica com o Wagner; do total de ${brl(d.total)}, digite 0 se nada)`, true); }
    else d.wagner = 0;
  }
  const resto = d.total - d.wagner;
  if (d.receb == null) {
    if (resto <= 0) d.receb = "empresa";
    else return tg("sendMessage", { chat_id: chatId, text: `Quem recebeu os ${brl(resto)}${d.wagner ? " que não foram em dinheiro" : ""}?`, reply_markup: { inline_keyboard: [[
      { text: "Empresa", callback_data: "fx:r:empresa" }, { text: "Felipe", callback_data: "fx:r:felipe" }, { text: "Parte com o Felipe", callback_data: "fx:r:parte" }]] } });
  }
  if (d.receb === "parte" && d.felipe == null) { d.esperando = "felipe"; return enviar(chatId, `Quanto ficou com o Felipe? (de ${brl(resto)})`, true); }
  if (!d.nomeOk && nomeCliente(desc).startsWith("(sem nome")) { d.esperando = "nome"; return enviar(chatId, "Falta o NOME do cliente. Digite o nome (ou mande - para pular).", true); }
  if (!d.telOk && !temTelefone(desc + " " + (ev.summary || ""))) { d.esperando = "tel"; return enviar(chatId, "Falta o TELEFONE do cliente. Digite o número (ou mande - para pular).", true); }
  await gravarFechamento(chatId, f);
}

async function gravarFechamento(chatId, f) {
  const { calId, ev } = f.fila[f.i];
  const d = f.dados, quem = quemAgora().replace(/ \(Telegram\)$/, "");
  const hoje = new Date().toLocaleDateString("pt-BR", { timeZone: TZ, day: "2-digit", month: "2-digit" });
  let linhas = (ev.description || "").split("\n");
  if (d.nome || d.tel) linhas[0] = [d.nome || linhas[0], d.tel].filter(Boolean).join(" ").trim();
  // na agenda fica "dinheiro R$ X" (quem é o Wagner só aparece na planilha e no aviso de segunda)
  const wag = d.wagner || 0, resto = d.total - wag;
  const din = d.forma === "Misto" && wag ? ` · dinheiro ${brl(wag)}` : "";
  const receb = resto <= 0 ? "" : d.receb === "felipe" ? `Felipe ${brl(resto)}` : d.receb === "parte" ? `Felipe ${brl(d.felipe)} + empresa ${brl(resto - d.felipe)}` : wag ? `empresa ${brl(resto)}` : "empresa";
  const marca = d.naoVeio ? `[fechamento ${hoje}: não veio · por ${quem}]` : `[fechamento ${hoje}: total ${brl(d.total)} · ${d.forma}${din}${receb ? ` · recebeu: ${receb}` : ""} · por ${quem}]`;
  linhas.push(marca);
  try {
    await cal.events.patch({ calendarId: calId, eventId: ev.id, requestBody: { description: linhas.join("\n") } });
    if (!d.naoVeio) { f.total += d.total; f.feitos++; }
    await enviar(chatId, `💾 Gravado: ${marca}`, true);
  } catch (e) { await enviar(chatId, `⚠️ Não consegui gravar na agenda: ${e.message}`, true); }
  f.i++; f.dados = {};
  await perguntar(chatId);
}

export async function botaoFechamento(cq) {
  const chatId = String(cq.message?.chat?.id || "");
  const f = fech.get(chatId);
  await tg("answerCallbackQuery", { callback_query_id: cq.id });
  if (!f) return enviar(chatId, "Esse fechamento já terminou. Mande !fechamento para começar de novo.", true);
  const [, acao, valor] = String(cq.data).split(":");
  if (acao === "ir") { f.parado = false; return perguntar(chatId); }
  if (acao === "parar") { fech.delete(chatId); return enviar(chatId, `⏹️ Fechamento parado. Faltaram ${f.fila.length - f.i} reserva(s). Mande !fechamento para retomar.`, true); }
  if (acao === "pular") { f.i++; f.dados = {}; return perguntar(chatId); }
  if (acao === "nv") { f.dados = { naoVeio: true }; return gravarFechamento(chatId, f); }
  if (acao === "f") { f.dados.forma = valor; return perguntar(chatId); }
  if (acao === "t") { f.dados.total = parseFloat(valor); f.dados.esperando = null; return perguntar(chatId); }
  if (acao === "r") { f.dados.receb = valor; return perguntar(chatId); }
}

// resposta digitada durante o fechamento; devolve true se a mensagem era para ele
export async function textoFechamento(chatId, texto) {
  const f = fech.get(String(chatId));
  if (!f || f.parado || !f.dados.esperando) return false;
  const d = f.dados, t = texto.trim();
  if (d.esperando === "total") {
    const n = parseFloat(t.replace(/[^\d,.]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
    if (!(n >= 0)) { await enviar(chatId, "Não entendi o valor. Digite só o número, por exemplo 180 ou 180,50.", true); return true; }
    d.total = n;
  } else if (d.esperando === "wagner") {
    const n = parseFloat(t.replace(/[^\d,.]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
    if (!(n >= 0) || n > d.total) { await enviar(chatId, `Digite só o valor pago em dinheiro (até ${brl(d.total)}; 0 se nada).`, true); return true; }
    d.wagner = n;
  } else if (d.esperando === "felipe") {
    const n = parseFloat(t.replace(/[^\d,.]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
    const max = d.total - (d.wagner || 0);
    if (!(n >= 0) || n > max) { await enviar(chatId, `Digite só o valor que ficou com o Felipe (até ${brl(max)}).`, true); return true; }
    d.felipe = n;
  } else if (d.esperando === "nome") { d.nomeOk = true; if (t !== "-") d.nome = t; }
  else if (d.esperando === "tel") { d.telOk = true; if (t !== "-") d.tel = t.replace(/[^\d+]/g, ""); }
  d.esperando = null;
  await perguntar(chatId);
  return true;
}

// ---------- ligar ----------
export async function iniciarRegistro(opcoes) {
  ({ calIds, nomes, enviar, adminChat } = opcoes);
  if (opcoes.valorTabela) valorTabela = opcoes.valorTabela;
  if (opcoes.telegram) tg = opcoes.telegram;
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
    await carregarSuspeitas().catch((e) => console.error("Registro: suspeitas:", e.message));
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
  cron.schedule("30 9 * * *", () => iniciarFechamento(adminChat).catch((e) => console.error("Registro (fechamento):", e.message)), { timezone: TZ });
  cron.schedule("0 21 * * 0", () => felipeDaSemana(adminChat).catch((e) => console.error("Registro (felipe):", e.message)), { timezone: TZ });
  // toda segunda 9h: dinheiro que ficou com o Wagner na semana passada (seg–dom), para descontar no pagamento dele
  cron.schedule("0 9 * * 1", () => wagnerDaSemana(adminChat, 1).catch((e) => console.error("Registro (wagner):", e.message)), { timezone: TZ });
  // toda segunda 9h05: pergunta quais dias o Felipe trabalhou na semana passada e mostra o saldo dele
  cron.schedule("5 9 * * 1", () => perguntarDiasFelipe(adminChat, 1).catch((e) => console.error("Registro (diárias felipe):", e.message)), { timezone: TZ });
  // 19h: suspeitas de erro nas reservas de amanhã e depois (os erros graves também avisam na hora, pelo vigia)
  cron.schedule("0 19 * * *", () => listaSuspeitas(adminChat).catch((e) => console.error("Registro (suspeitas 19h):", e.message)), { timezone: TZ });
  cron.schedule("0 20 * * *", () => listaProximosDias(adminChat).catch((e) => console.error("Registro (lista):", e.message)), { timezone: TZ });
  // resumo das 22h desligado a pedido (03/12): o registro continua na planilha e no comando !registro
  console.log("📒 Registro da agenda ligado.");
}
