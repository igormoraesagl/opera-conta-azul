// Conector MCP do Conta Azul (API v2) em Cloudflare Workers.
// OAuth2 (Cognito) com refresh automático; tokens guardados em KV. Somente leitura.

const PROTOCOL_VERSION = "2024-11-05";
const AUTH_BASE = "https://auth.contaazul.com";
const TOKEN_URL = `${AUTH_BASE}/oauth2/token`;
const API_BASE = "https://api-v2.contaazul.com";
const SCOPE = "openid profile aws.cognito.signin.user.admin";

const basicAuth = (env) => "Basic " + btoa(`${env.CONTAAZUL_CLIENT_ID}:${env.CONTAAZUL_CLIENT_SECRET}`);

// ---- OAuth ----
// O `state` e sorteado a cada tentativa e guardado no KV com validade curta.
// Com um state fixo, qualquer um que descobrisse a URL do Worker conseguiria
// completar o fluxo e trocar os tokens do SEU financeiro pelos dele. O state
// aleatorio amarra o callback ao pedido que voce mesmo iniciou.
async function authorizeUrl(env) {
  const state = crypto.randomUUID();
  await env.TOKENS.put(`oauth_state:${state}`, "1", { expirationTtl: 600 }); // 10 min
  const p = new URLSearchParams({
    response_type: "code",
    client_id: env.CONTAAZUL_CLIENT_ID,
    redirect_uri: env.REDIRECT_URI,
    scope: SCOPE,
    state,
  });
  return `${AUTH_BASE}/login?${p.toString()}`;
}

// O state so vale uma vez. Consome e apaga.
async function consumirState(env, state) {
  if (!state) return false;
  const ok = await env.TOKENS.get(`oauth_state:${state}`);
  if (!ok) return false;
  await env.TOKENS.delete(`oauth_state:${state}`);
  return true;
}

async function trocarCodigo(env, code) {
  const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: env.REDIRECT_URI });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: basicAuth(env), "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const t = await res.json();
  if (!res.ok) throw new Error(`token ${res.status}: ${JSON.stringify(t)}`);
  await salvarTokens(env, t);
  return t;
}

async function salvarTokens(env, t, anterior) {
  const obj = {
    access_token: t.access_token,
    refresh_token: t.refresh_token || (anterior && anterior.refresh_token),
    expires_at: Date.now() + (Number(t.expires_in) || 3600) * 1000,
  };
  await env.TOKENS.put("oauth", JSON.stringify(obj));
  return obj;
}

async function renovar(env, atual) {
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: atual.refresh_token });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: basicAuth(env), "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const t = await res.json();
  if (!res.ok) throw new Error(`refresh ${res.status}: ${JSON.stringify(t)}`);
  return salvarTokens(env, t, atual);
}

async function getAccessToken(env) {
  const raw = await env.TOKENS.get("oauth");
  if (!raw) throw new Error("Conta Azul ainda não autorizado. Abra o link de conexão (/oauth/start).");
  let obj = JSON.parse(raw);
  if (Date.now() > obj.expires_at - 60000) obj = await renovar(env, obj);
  return obj.access_token;
}

// Chamada à API v2 (GET por padrão; suporta POST com corpo JSON).
async function ca(env, path, { method = "GET", body } = {}) {
  const token = await getAccessToken(env);
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const txt = await res.text();
  let data;
  try { data = JSON.parse(txt); } catch { data = txt; }
  if (!res.ok) throw new Error(`Conta Azul ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  return data;
}

// ---- Helpers ----
const brl = (n) => (Number(n) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const soDia = (s) => (s ? String(s).slice(0, 10).split("-").reverse().join("/") : "");
function urlVendas({ data_inicio, data_fim, pagina = 1, tamanho = 20, ordem = "DATA" } = {}) {
  const p = new URLSearchParams();
  p.set("pagina", String(pagina));
  p.set("tamanho_pagina", String(tamanho));
  if (ordem) p.set("campo_ordenado_descendente", ordem);
  if (data_inicio) p.set("data_inicio", data_inicio);
  if (data_fim) p.set("data_fim", data_fim);
  return `/v1/venda/busca?${p.toString()}`;
}
const rotuloPeriodo = (a, b) => (a || b ? ` (${a ? soDia(a) : "início"} a ${b ? soDia(b) : "hoje"})` : " (todo o período)");

// Janela de vencimento (contas a pagar/receber precisam de data_vencimento_de/ate). Default: mês atual (SP).
function janelaVenc(data_inicio, data_fim) {
  if (data_inicio && data_fim) return { de: data_inicio, ate: data_fim };
  const agora = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
  const y = agora.getFullYear(), m = agora.getMonth();
  const ultimo = new Date(y, m + 1, 0).getDate();
  const p2 = (n) => String(n).padStart(2, "0");
  return { de: data_inicio || `${y}-${p2(m + 1)}-01`, ate: data_fim || `${y}-${p2(m + 1)}-${p2(ultimo)}` };
}

// Agrega parcelas de contas-a-receber / contas-a-pagar num período (paginando, com teto).
async function agregaFinanceiro(env, tipo, de, ate, maxPaginas = 20) {
  let pagina = 1, totalItens = Infinity, truncou = false;
  const soma = { total: 0, liquidado: 0, aberto: 0, qtd: 0 };
  const porStatus = {};
  const abertos = [];
  while ((pagina - 1) * 100 < totalItens) {
    if (pagina > maxPaginas) { truncou = true; break; }
    const d = await ca(env, `/v1/financeiro/eventos-financeiros/${tipo}/buscar?data_vencimento_de=${de}&data_vencimento_ate=${ate}&pagina=${pagina}&tamanho_pagina=100`);
    totalItens = d.itens_totais ?? 0;
    for (const p of d.itens || []) {
      soma.total += p.total || 0;
      soma.liquidado += p.pago || 0;
      soma.aberto += p.nao_pago || 0;
      soma.qtd++;
      const st = p.status_traduzido || p.status || "?";
      porStatus[st] = (porStatus[st] || 0) + (p.total || 0);
      if ((p.nao_pago || 0) > 0) abertos.push(p);
    }
    if (!(d.itens || []).length) break;
    pagina++;
  }
  return { soma, porStatus, abertos, totalItens, truncou };
}

// Mapa de categorias: id -> { tipo (RECEITA/DESPESA), entrada_dre, nome }.
async function mapaCategorias(env) {
  const m = new Map();
  let pagina = 1, total = Infinity;
  while ((pagina - 1) * 100 < total && pagina <= 5) {
    const d = await ca(env, `/v1/categorias?pagina=${pagina}&tamanho_pagina=100`);
    total = d.itens_totais ?? 0;
    for (const c of d.itens || []) m.set(c.id, { tipo: c.tipo, entrada_dre: c.entrada_dre, nome: c.nome });
    if (!(d.itens || []).length) break;
    pagina++;
  }
  return m;
}

// Busca parcelas por COMPETÊNCIA (vencimento amplo + competência = período). Para DRE.
async function buscarPorCompetencia(env, tipo, de, ate, maxPaginas = 25) {
  const itens = [];
  let pagina = 1, total = Infinity, truncou = false;
  while ((pagina - 1) * 100 < total) {
    if (pagina > maxPaginas) { truncou = true; break; }
    const d = await ca(env, `/v1/financeiro/eventos-financeiros/${tipo}/buscar?data_vencimento_de=2015-01-01&data_vencimento_ate=2035-12-31&data_competencia_de=${de}&data_competencia_ate=${ate}&pagina=${pagina}&tamanho_pagina=100`);
    total = d.itens_totais ?? 0;
    for (const p of d.itens || []) itens.push(p);
    if (!(d.itens || []).length) break;
    pagina++;
  }
  return { itens, total, truncou };
}

const prettyDre = (s) => String(s || "OUTROS").replaceAll("_", " ").toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());
const p2n = (n) => String(n).padStart(2, "0");
const diasAtraso = (vencIso, hojeIso) => Math.floor((new Date(hojeIso + "T12:00:00Z") - new Date(String(vencIso).slice(0, 10) + "T12:00:00Z")) / 86400000);
const hojeSP2 = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });

// Soma total/pago/nao_pago de contas-a-receber ou contas-a-pagar num intervalo de vencimento (páginas de 1000).
async function somaMes(env, tipo, de, ate) {
  let pagina = 1, total = Infinity;
  const s = { total: 0, pago: 0, aberto: 0, qtd: 0 };
  while ((pagina - 1) * 1000 < total && pagina <= 4) {
    const d = await ca(env, `/v1/financeiro/eventos-financeiros/${tipo}/buscar?data_vencimento_de=${de}&data_vencimento_ate=${ate}&pagina=${pagina}&tamanho_pagina=1000`);
    total = d.itens_totais ?? 0;
    for (const p of d.itens || []) { s.total += p.total || 0; s.pago += p.pago || 0; s.aberto += p.nao_pago || 0; s.qtd++; }
    if (!(d.itens || []).length) break;
    pagina++;
  }
  return s;
}

// ---- Ferramentas (leitura) ----
const TOOLS = [
  {
    name: "status_contaazul",
    description: "Verifica se o Conta Azul está autorizado e mostra faturamento e nº de vendas totais.",
    inputSchema: { type: "object", properties: {} },
    handler: async (env) => {
      try { await getAccessToken(env); } catch (e) { return `⚠️ ${e.message}`; }
      try {
        const d = await ca(env, urlVendas({ tamanho: 1 }));
        return `✅ Conta Azul conectado (API v2).\nFaturamento total (aprovado): ${brl(d.totais?.aprovado)} • ${d.quantidades?.aprovado || 0} vendas.`;
      } catch (e) {
        return `Autorizado, mas a chamada de teste falhou: ${e.message}`;
      }
    },
  },
  {
    name: "resumo_vendas",
    description:
      "Relatório de vendas do Conta Azul num período: faturamento aprovado, quantidade, ticket médio, canceladas e aguardando aprovação. Datas em YYYY-MM-DD (opcionais; sem datas = todo o período).",
    inputSchema: {
      type: "object",
      properties: {
        data_inicio: { type: "string", description: "YYYY-MM-DD (opcional)" },
        data_fim: { type: "string", description: "YYYY-MM-DD (opcional)" },
      },
    },
    handler: async (env, { data_inicio, data_fim }) => {
      const d = await ca(env, urlVendas({ data_inicio, data_fim, tamanho: 1 }));
      const t = d.totais || {}, q = d.quantidades || {};
      const ticket = q.aprovado ? t.aprovado / q.aprovado : 0;
      return [
        `📊 *Vendas Conta Azul*${rotuloPeriodo(data_inicio, data_fim)}`,
        `💰 Faturamento (aprovado): ${brl(t.aprovado)}`,
        `🧾 Vendas aprovadas: ${q.aprovado || 0}`,
        `🎯 Ticket médio: ${brl(ticket)}`,
        q.esperando_aprovacao ? `⏳ Aguardando aprovação: ${brl(t.esperando_aprovacao)} (${q.esperando_aprovacao})` : "",
        q.cancelado ? `❌ Canceladas: ${brl(t.cancelado)} (${q.cancelado})` : "",
      ].filter(Boolean).join("\n");
    },
  },
  {
    name: "listar_vendas",
    description:
      "Lista as vendas mais recentes (nº, data, cliente, valor, situação). Opcional: data_inicio/data_fim (YYYY-MM-DD) e quantidade (padrão 15).",
    inputSchema: {
      type: "object",
      properties: {
        data_inicio: { type: "string" },
        data_fim: { type: "string" },
        quantidade: { type: "number", description: "Quantas vendas (padrão 15, máx 50)" },
      },
    },
    handler: async (env, { data_inicio, data_fim, quantidade }) => {
      const n = Math.min(Math.max(Number(quantidade) || 15, 1), 50);
      const d = await ca(env, urlVendas({ data_inicio, data_fim, tamanho: n, ordem: "DATA" }));
      const itens = d.itens || [];
      if (!itens.length) return "Nenhuma venda no período.";
      return itens
        .map((v) => `• #${v.numero} • ${soDia(v.data)} • ${v.cliente?.nome || "—"} • ${brl(v.total)} [${v.situacao?.nome || "?"}]`)
        .join("\n");
    },
  },
  {
    name: "ranking_clientes",
    description:
      "Ranking dos clientes que mais compraram num período (por faturamento). Opcional: data_inicio/data_fim (YYYY-MM-DD) e top (padrão 10).",
    inputSchema: {
      type: "object",
      properties: {
        data_inicio: { type: "string" },
        data_fim: { type: "string" },
        top: { type: "number", description: "Quantos clientes (padrão 10, máx 30)" },
      },
    },
    handler: async (env, { data_inicio, data_fim, top }) => {
      const N = Math.min(Math.max(Number(top) || 10, 1), 30);
      const mapa = new Map();
      let pagina = 1, totalItens = Infinity;
      while ((pagina - 1) * 100 < totalItens && pagina <= 12) {
        const d = await ca(env, urlVendas({ data_inicio, data_fim, pagina, tamanho: 100 }));
        totalItens = d.total_itens ?? (d.itens || []).length;
        for (const v of d.itens || []) {
          const nome = v.cliente?.nome || "(sem cliente)";
          const cur = mapa.get(nome) || { total: 0, qtd: 0 };
          cur.total += Number(v.total) || 0;
          cur.qtd += 1;
          mapa.set(nome, cur);
        }
        if (!(d.itens || []).length) break;
        pagina++;
      }
      const ranking = [...mapa.entries()].sort((a, b) => b[1].total - a[1].total).slice(0, N);
      if (!ranking.length) return "Nenhuma venda no período.";
      return [`🏆 *Top ${ranking.length} clientes*${rotuloPeriodo(data_inicio, data_fim)}`, ...ranking.map(([nome, x], i) => `${i + 1}. ${nome} — ${brl(x.total)} (${x.qtd} vendas)`)].join("\n");
    },
  },
  {
    name: "contas_a_receber",
    description:
      "Relatório de CONTAS A RECEBER do Conta Azul por período de vencimento: total, recebido, em aberto, por status, e as próximas em aberto. Datas YYYY-MM-DD (opcionais; padrão = mês atual).",
    inputSchema: {
      type: "object",
      properties: {
        data_inicio: { type: "string", description: "Vencimento de (YYYY-MM-DD)" },
        data_fim: { type: "string", description: "Vencimento até (YYYY-MM-DD)" },
      },
    },
    handler: async (env, { data_inicio, data_fim }) => {
      const { de, ate } = janelaVenc(data_inicio, data_fim);
      const { soma, porStatus, abertos, totalItens, truncou } = await agregaFinanceiro(env, "contas-a-receber", de, ate);
      abertos.sort((a, b) => (a.data_vencimento || "").localeCompare(b.data_vencimento || ""));
      const linhas = [
        `📥 *Contas a receber* (venc. ${soDia(de)} a ${soDia(ate)})`,
        `💰 Total: ${brl(soma.total)} em ${soma.qtd} parcelas`,
        `✅ Recebido: ${brl(soma.liquidado)}`,
        `🟡 Em aberto: ${brl(soma.aberto)} (${abertos.length} parcelas)`,
        "",
        `Por status: ${Object.entries(porStatus).map(([k, v]) => `${k} ${brl(v)}`).join(" · ")}`,
      ];
      if (abertos.length) {
        linhas.push("", "*Próximas em aberto:*");
        abertos.slice(0, 10).forEach((p) => linhas.push(`• ${soDia(p.data_vencimento)} • ${p.cliente?.nome || p.descricao || "—"} • ${brl(p.nao_pago)} [${p.status_traduzido}]`));
      }
      if (truncou) linhas.push("", `⚠️ Amostra parcial (${totalItens} parcelas no período; some por janelas menores para totais exatos).`);
      return linhas.join("\n");
    },
  },
  {
    name: "contas_a_pagar",
    description:
      "Relatório de CONTAS A PAGAR do Conta Azul por período de vencimento: total, pago, em aberto, por status/categoria, e as próximas a vencer. Datas YYYY-MM-DD (opcionais; padrão = mês atual).",
    inputSchema: {
      type: "object",
      properties: {
        data_inicio: { type: "string", description: "Vencimento de (YYYY-MM-DD)" },
        data_fim: { type: "string", description: "Vencimento até (YYYY-MM-DD)" },
      },
    },
    handler: async (env, { data_inicio, data_fim }) => {
      const { de, ate } = janelaVenc(data_inicio, data_fim);
      const { soma, porStatus, abertos, totalItens, truncou } = await agregaFinanceiro(env, "contas-a-pagar", de, ate);
      abertos.sort((a, b) => (a.data_vencimento || "").localeCompare(b.data_vencimento || ""));
      const linhas = [
        `📤 *Contas a pagar* (venc. ${soDia(de)} a ${soDia(ate)})`,
        `💸 Total: ${brl(soma.total)} em ${soma.qtd} parcelas`,
        `✅ Pago: ${brl(soma.liquidado)}`,
        `🟡 Em aberto: ${brl(soma.aberto)} (${abertos.length} parcelas)`,
        "",
        `Por status: ${Object.entries(porStatus).map(([k, v]) => `${k} ${brl(v)}`).join(" · ")}`,
      ];
      if (abertos.length) {
        linhas.push("", "*Próximas a pagar:*");
        abertos.slice(0, 10).forEach((p) => linhas.push(`• ${soDia(p.data_vencimento)} • ${p.fornecedor?.nome || p.descricao || "—"} • ${brl(p.nao_pago)} [${p.status_traduzido}]`));
      }
      if (truncou) linhas.push("", `⚠️ Amostra parcial (${totalItens} parcelas no período; use janelas menores para totais exatos).`);
      return linhas.join("\n");
    },
  },
  {
    name: "relatorio_financeiro",
    description:
      "Relatório financeiro CONSOLIDADO do Conta Azul por período de vencimento: a receber vs a pagar, o que já foi liquidado, saldo em aberto e resultado projetado. Datas YYYY-MM-DD (opcionais; padrão = mês atual).",
    inputSchema: {
      type: "object",
      properties: {
        data_inicio: { type: "string", description: "Vencimento de (YYYY-MM-DD)" },
        data_fim: { type: "string", description: "Vencimento até (YYYY-MM-DD)" },
      },
    },
    handler: async (env, { data_inicio, data_fim }) => {
      const { de, ate } = janelaVenc(data_inicio, data_fim);
      const r = await agregaFinanceiro(env, "contas-a-receber", de, ate);
      const p = await agregaFinanceiro(env, "contas-a-pagar", de, ate);
      const resultado = r.soma.total - p.soma.total;
      const saldoAberto = r.soma.aberto - p.soma.aberto;
      return [
        `📊 *Relatório financeiro* (venc. ${soDia(de)} a ${soDia(ate)})`,
        "",
        `📥 A receber: ${brl(r.soma.total)} — recebido ${brl(r.soma.liquidado)}, em aberto ${brl(r.soma.aberto)}`,
        `📤 A pagar: ${brl(p.soma.total)} — pago ${brl(p.soma.liquidado)}, em aberto ${brl(p.soma.aberto)}`,
        "",
        `➡️ Resultado projetado (receber − pagar): ${brl(resultado)}`,
        `💼 Saldo em aberto (a receber − a pagar): ${brl(saldoAberto)}`,
        r.truncou || p.truncou ? `\n⚠️ Amostra parcial — use um período menor para totais exatos.` : "",
      ].filter(Boolean).join("\n");
    },
  },
  {
    name: "dre",
    description:
      "Monta a DRE (regime de competência) do Conta Azul por período: receitas e despesas agrupadas pela linha da DRE (via categoria), com resultado e margem. Datas YYYY-MM-DD (opcionais; padrão = mês atual). Reconstrução por agregação — muito próxima da DRE oficial.",
    inputSchema: {
      type: "object",
      properties: {
        data_inicio: { type: "string", description: "Competência de (YYYY-MM-DD)" },
        data_fim: { type: "string", description: "Competência até (YYYY-MM-DD)" },
      },
    },
    handler: async (env, { data_inicio, data_fim }) => {
      const { de, ate } = janelaVenc(data_inicio, data_fim);
      const cat = await mapaCategorias(env);
      const rec = await buscarPorCompetencia(env, "contas-a-receber", de, ate);
      const pag = await buscarPorCompetencia(env, "contas-a-pagar", de, ate);
      const receitas = {}, despesas = {};
      let totalRec = 0, totalDesp = 0;
      for (const p of rec.itens) {
        const c = p.categorias?.[0];
        const g = prettyDre(c && cat.get(c.id)?.entrada_dre ? cat.get(c.id).entrada_dre : (c?.nome || "Receitas"));
        receitas[g] = (receitas[g] || 0) + (p.total || 0);
        totalRec += p.total || 0;
      }
      for (const p of pag.itens) {
        const c = p.categorias?.[0];
        const g = prettyDre(c && cat.get(c.id)?.entrada_dre ? cat.get(c.id).entrada_dre : (c?.nome || "Despesas"));
        despesas[g] = (despesas[g] || 0) + (p.total || 0);
        totalDesp += p.total || 0;
      }
      const resultado = totalRec - totalDesp;
      const margem = totalRec ? (resultado / totalRec) * 100 : 0;
      const bloco = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1]).map(([k, v]) => `   • ${k}: ${brl(v)}`);
      const out = [
        `📄 *DRE (competência ${soDia(de)} a ${soDia(ate)})*`,
        "",
        `📥 *RECEITAS: ${brl(totalRec)}*`,
        ...bloco(receitas),
        "",
        `📤 *DESPESAS: ${brl(totalDesp)}*`,
        ...bloco(despesas),
        "",
        `━━━━━━━━━━━━━━━`,
        `➡️ *RESULTADO: ${brl(resultado)}* (margem ${margem.toFixed(1)}%)`,
      ];
      if (rec.truncou || pag.truncou) out.push("", "⚠️ Período grande — amostra parcial. Use um mês por vez para exatidão.");
      return out.join("\n");
    },
  },
  {
    name: "fluxo_de_caixa",
    description:
      "Projeção de fluxo de caixa (regime de vencimento) mês a mês: a receber (em aberto) vs a pagar (em aberto), saldo do mês e acumulado. Informe data_inicio/data_fim (YYYY-MM-DD); padrão = próximos 3 meses.",
    inputSchema: {
      type: "object",
      properties: {
        data_inicio: { type: "string" },
        data_fim: { type: "string" },
      },
    },
    handler: async (env, { data_inicio, data_fim }) => {
      const p2 = (n) => String(n).padStart(2, "0");
      const hoje = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
      let ini = data_inicio ? new Date(data_inicio + "T12:00:00Z") : new Date(Date.UTC(hoje.getFullYear(), hoje.getMonth(), 1));
      const fim = data_fim ? new Date(data_fim + "T12:00:00Z") : new Date(Date.UTC(hoje.getFullYear(), hoje.getMonth() + 3, 0));
      const linhas = [`💵 *Fluxo de caixa projetado*`, ""];
      let acumulado = 0, meses = 0;
      let cur = new Date(Date.UTC(ini.getUTCFullYear(), ini.getUTCMonth(), 1));
      while (cur <= fim && meses < 12) {
        const y = cur.getUTCFullYear(), m = cur.getUTCMonth();
        const de = `${y}-${p2(m + 1)}-01`;
        const ate = `${y}-${p2(m + 1)}-${p2(new Date(Date.UTC(y, m + 1, 0)).getUTCDate())}`;
        const r = await agregaFinanceiro(env, "contas-a-receber", de, ate);
        const pg = await agregaFinanceiro(env, "contas-a-pagar", de, ate);
        const entra = r.soma.aberto, sai = pg.soma.aberto, net = entra - sai;
        acumulado += net;
        linhas.push(`📅 ${p2(m + 1)}/${y}: +${brl(entra)} / -${brl(sai)} = ${net >= 0 ? "" : "-"}${brl(Math.abs(net))} | acum. ${acumulado >= 0 ? "" : "-"}${brl(Math.abs(acumulado))}`);
        cur = new Date(Date.UTC(y, m + 1, 1));
        meses++;
      }
      linhas.push("", "_(a receber − a pagar em aberto, por mês de vencimento)_");
      return linhas.join("\n");
    },
  },
  {
    name: "serie_mensal",
    description:
      "Série mensal (por vencimento) de contas a receber e a pagar: contratado (total), realizado (recebido/pago) e em aberto. Params: meses_atras (padrão 12, máx 18) e meses_frente (padrão 6, máx 12). Base para receita realizada × projetada e evolução.",
    inputSchema: {
      type: "object",
      properties: {
        meses_atras: { type: "number" },
        meses_frente: { type: "number" },
      },
    },
    handler: async (env, { meses_atras, meses_frente }) => {
      const atras = Math.min(Math.max(Number(meses_atras) || 12, 0), 18);
      const frente = Math.min(Math.max(Number(meses_frente) || 6, 0), 12);
      const agora = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
      const linhas = ["📅 *Série mensal (por vencimento)* — receber (R) e pagar (P)", "mês | R contratado | R recebido | R em aberto | P total | P em aberto"];
      for (let i = -atras; i <= frente; i++) {
        const d = new Date(Date.UTC(agora.getFullYear(), agora.getMonth() + i, 1));
        const y = d.getUTCFullYear(), m = d.getUTCMonth();
        const de = `${y}-${p2n(m + 1)}-01`;
        const ate = `${y}-${p2n(m + 1)}-${p2n(new Date(Date.UTC(y, m + 1, 0)).getUTCDate())}`;
        const r = await somaMes(env, "contas-a-receber", de, ate);
        const g = await somaMes(env, "contas-a-pagar", de, ate);
        linhas.push(`${p2n(m + 1)}/${y} | ${brl(r.total)} | ${brl(r.pago)} | ${brl(r.aberto)} | ${brl(g.total)} | ${brl(g.aberto)}`);
      }
      return linhas.join("\n");
    },
  },
  {
    name: "inadimplencia",
    description:
      "Diagnóstico de inadimplência: contas a receber vencidas e não pagas (nao_pago>0, vencimento < corte). Retorna total vencido, aging por faixa de atraso, concentração por cliente (top e % acumulado) e padrão por número da parcela. Opcional data_corte (YYYY-MM-DD; padrão hoje).",
    inputSchema: { type: "object", properties: { data_corte: { type: "string" } } },
    handler: async (env, { data_corte }) => {
      const hoje = data_corte || hojeSP2();
      const abertos = [];
      let pagina = 1, total = Infinity;
      while ((pagina - 1) * 1000 < total && pagina <= 10) {
        const d = await ca(env, `/v1/financeiro/eventos-financeiros/contas-a-receber/buscar?data_vencimento_de=2016-01-01&data_vencimento_ate=${hoje}&pagina=${pagina}&tamanho_pagina=1000`);
        total = d.itens_totais ?? 0;
        for (const p of d.itens || []) {
          const dias = diasAtraso(p.data_vencimento, hoje);
          if ((p.nao_pago || 0) > 0 && dias >= 1) abertos.push({ ...p, dias });
        }
        if (!(d.itens || []).length) break;
        pagina++;
      }
      if (!abertos.length) return "Nenhuma parcela vencida em aberto. 🎉";
      const faixas = { "1-15": { v: 0, q: 0 }, "16-30": { v: 0, q: 0 }, "31-60": { v: 0, q: 0 }, "61-90": { v: 0, q: 0 }, "90+": { v: 0, q: 0 } };
      const porCliente = new Map(), porParcela = new Map();
      let totalVencido = 0;
      for (const p of abertos) {
        const v = p.nao_pago || 0;
        totalVencido += v;
        const fx = p.dias <= 15 ? "1-15" : p.dias <= 30 ? "16-30" : p.dias <= 60 ? "31-60" : p.dias <= 90 ? "61-90" : "90+";
        faixas[fx].v += v; faixas[fx].q++;
        const nome = p.cliente?.nome || "(sem cliente)";
        const c = porCliente.get(nome) || { v: 0, q: 0 }; c.v += v; c.q++; porCliente.set(nome, c);
        const mm = (p.descricao || "").match(/(\d+)\s*\/\s*(\d+)/);
        if (mm) { const k = mm[1]; const pc = porParcela.get(k) || { v: 0, q: 0 }; pc.v += v; pc.q++; porParcela.set(k, pc); }
      }
      const clientes = [...porCliente.entries()].sort((a, b) => b[1].v - a[1].v);
      // quantos clientes fazem 80% do vencido
      let acum = 0, n80 = 0;
      for (const [, x] of clientes) { acum += x.v; n80++; if (acum >= totalVencido * 0.8) break; }
      const parcelas = [...porParcela.entries()].sort((a, b) => Number(a[0]) - Number(b[0]));
      const out = [
        `🔴 *Inadimplência (vencido em aberto, corte ${hoje})*`,
        `Total vencido: ${brl(totalVencido)} em ${abertos.length} parcelas de ${porCliente.size} clientes`,
        "",
        `*Aging (faixa de atraso):*`,
        ...Object.entries(faixas).map(([k, x]) => `• ${k} dias: ${brl(x.v)} (${x.q} parcelas)`),
        "",
        `*Concentração:* ${n80} clientes concentram 80% do vencido. Top 10:`,
        ...clientes.slice(0, 10).map(([nome, x], i) => `${i + 1}. ${nome} — ${brl(x.v)} (${x.q} parc.)`),
        "",
        `*Padrão por nº da parcela (qtd de parcelas vencidas em aberto):*`,
        parcelas.map(([k, x]) => `p${k}:${x.q}`).join("  "),
      ];
      return out.join("\n");
    },
  },
  {
    name: "lista_cobranca",
    description:
      "Lista NOMINAL de clientes com parcelas vencidas em aberto dentro de uma faixa de atraso (dias_min a dias_max), agregada por cliente e ordenada por valor devido. Para montar mutirão de cobrança. Params: dias_min, dias_max, top (padrão 40).",
    inputSchema: {
      type: "object",
      properties: {
        dias_min: { type: "number", description: "Atraso mínimo em dias (padrão 0)" },
        dias_max: { type: "number", description: "Atraso máximo em dias (padrão 100000)" },
        top: { type: "number", description: "Quantos clientes listar (padrão 40)" },
      },
    },
    handler: async (env, { dias_min, dias_max, top }) => {
      const dmin = Number(dias_min) || 0, dmax = Number(dias_max) || 100000, N = Math.min(Math.max(Number(top) || 40, 1), 80);
      const hoje = hojeSP2();
      const porCliente = new Map();
      let pagina = 1, total = Infinity;
      while ((pagina - 1) * 1000 < total && pagina <= 10) {
        const d = await ca(env, `/v1/financeiro/eventos-financeiros/contas-a-receber/buscar?data_vencimento_de=2016-01-01&data_vencimento_ate=${hoje}&pagina=${pagina}&tamanho_pagina=1000`);
        total = d.itens_totais ?? 0;
        for (const p of d.itens || []) {
          const dias = diasAtraso(p.data_vencimento, hoje);
          if ((p.nao_pago || 0) > 0 && dias >= dmin && dias <= dmax) {
            const nome = p.cliente?.nome || "(sem cliente)";
            const c = porCliente.get(nome) || { v: 0, q: 0, venc: p.data_vencimento, diasMax: dias };
            c.v += p.nao_pago; c.q++;
            if (String(p.data_vencimento) < String(c.venc)) c.venc = p.data_vencimento;
            if (dias > c.diasMax) c.diasMax = dias;
            porCliente.set(nome, c);
          }
        }
        if (!(d.itens || []).length) break;
        pagina++;
      }
      const lista = [...porCliente.entries()].sort((a, b) => b[1].v - a[1].v);
      if (!lista.length) return `Nenhum cliente com atraso entre ${dmin} e ${dmax} dias.`;
      const totalFaixa = lista.reduce((s, [, x]) => s + x.v, 0);
      const out = [
        `📋 *Lista de cobrança — atraso ${dmin}–${dmax} dias*`,
        `${lista.length} clientes · ${brl(totalFaixa)} em aberto`,
        "",
      ];
      lista.slice(0, N).forEach(([nome, x], i) => out.push(`${i + 1}. ${nome} — ${brl(x.v)} · ${x.q} parc. · 1º venc. ${soDia(x.venc)} · ${x.diasMax}d`));
      return out.join("\n");
    },
  },
  {
    name: "buscar_cliente",
    description: "Busca clientes/fornecedores no Conta Azul pelo nome (termo). Retorna nome, documento, e-mail, telefone e perfil.",
    inputSchema: {
      type: "object",
      properties: { termo: { type: "string", description: "Parte do nome" } },
      required: ["termo"],
    },
    handler: async (env, { termo }) => {
      const d = await ca(env, `/v1/pessoa?termo_busca=${encodeURIComponent(termo)}&pagina=1&tamanho_pagina=10`);
      const itens = d.itens || [];
      if (!itens.length) return `Nenhuma pessoa encontrada para "${termo}".`;
      return itens
        .map((p) => `• *${p.nome}* — ${p.documento || "s/ doc"} • ${p.email || "s/ e-mail"} • ${p.telefone || "s/ tel"} [${(p.perfis || []).join("/") || "?"}]`)
        .join("\n");
    },
  },
  {
    name: "estrutura_dre",
    description: "Retorna a estrutura (plano) da DRE do Conta Azul: grupos, subgrupos e códigos. NÃO traz os valores da DRE — só a estrutura.",
    inputSchema: { type: "object", properties: {} },
    handler: async (env) => {
      const d = await ca(env, `/v1/financeiro/categorias-dre`);
      const grupos = d.itens || [];
      const linhas = [];
      const walk = (arr, nivel) => {
        for (const g of arr) {
          linhas.push(`${"  ".repeat(nivel)}${g.codigo || ""} ${g.descricao}`);
          if (g.subitens?.length) walk(g.subitens, nivel + 1);
        }
      };
      walk(grupos, 0);
      return linhas.join("\n") || "Sem estrutura de DRE.";
    },
  },
  {
    name: "consultar_api",
    description:
      "Faz um GET em qualquer endpoint de LEITURA da API v2 do Conta Azul e retorna o JSON (para explorar dados além dos relatórios prontos). Ex.: '/v1/pessoa?pagina=1&tamanho_pagina=5', '/v1/categorias', '/v1/conta-financeira', '/v1/servico'.",
    inputSchema: {
      type: "object",
      properties: {
        caminho: { type: "string", description: "Caminho começando com /v1/... (com query se precisar)" },
        metodo: { type: "string", description: "GET (padrão) ou POST" },
        corpo: { type: "object", description: "Corpo JSON (para POST de busca)" },
      },
      required: ["caminho"],
    },
    handler: async (env, { caminho, metodo, corpo }) => {
      const p = caminho.startsWith("/") ? caminho : `/${caminho}`;
      const d = await ca(env, p, { method: (metodo || "GET").toUpperCase(), body: corpo });
      const s = JSON.stringify(d, null, 2);
      return s.length > 6000 ? s.slice(0, 6000) + "\n… (truncado)" : s;
    },
  },
];

// ---- JSON-RPC do MCP ----
async function handleRpc(env, msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null;
  try {
    if (method === "initialize") {
      return { jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion || PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "contaazul-mcp", version: "1.0.0" } } };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } };
    if (method === "tools/call") {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return { jsonrpc: "2.0", id, error: { code: -32602, message: `Ferramenta desconhecida: ${params?.name}` } };
      try {
        const out = await tool.handler(env, params.arguments || {});
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: out }] } };
      } catch (e) {
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Erro: ${e.message}` }], isError: true } };
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Método não suportado: ${method}` } };
  } catch (e) {
    return { jsonrpc: "2.0", id, error: { code: -32603, message: String(e) } };
  }
}

// Consciencia de versao (puxada). O Worker checa o GitHub e avisa o DONO se
// estiver desatualizado. NAO manda nada pra ninguem: le so o arquivo VERSION do
// repo publico. E de proposito: mandar dado pra um servidor central contradiz a
// promessa de que o dado fica na conta do cliente.
const OPERA_VERSAO = "1.0.0";
async function statusVersao() {
  const repo = "opera-conta-azul";
  let ultima = null, atualizado = null, aviso;
  try {
    const r = await fetch(`https://raw.githubusercontent.com/igormoraesagl/${repo}/main/VERSION`, { cf: { cacheTtl: 3600 } });
    if (r.ok) { ultima = (await r.text()).trim(); atualizado = ultima === OPERA_VERSAO; }
  } catch (_) {}
  if (atualizado === false) {
    aviso = `Sua versao (${OPERA_VERSAO}) esta atras da ${ultima}. Reinstale pelo botao Deploy to Cloudflare do README para atualizar. Esta checagem le so o GitHub, nada e enviado a ninguem.`;
  }
  return { conector: repo, versao: OPERA_VERSAO, ultima, atualizado, aviso };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response(JSON.stringify(await statusVersao(), null, 1), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // Inicia o fluxo OAuth. Protegido: quem conecta o financeiro e o dono,
    // e o dono tem o MCP_SECRET. Abra assim, no navegador:
    //   https://SEU-WORKER.workers.dev/oauth/start?secret=SEU_MCP_SECRET
    if (url.pathname === "/oauth/start") {
      if (!env.MCP_SECRET || url.searchParams.get("secret") !== env.MCP_SECRET) {
        return new Response("unauthorized", { status: 401 });
      }
      return Response.redirect(await authorizeUrl(env), 302);
    }

    // Callback do OAuth: troca o code por tokens e guarda no KV.
    if (url.pathname === "/oauth/callback") {
      const code = url.searchParams.get("code");
      const erro = url.searchParams.get("error");
      if (erro) return new Response(`Erro na autorização: ${erro}`, { status: 400 });
      if (!code) return new Response("Faltou o parâmetro 'code'.", { status: 400 });
      // Sem o state que ESTE Worker sorteou, o callback nao vale.
      if (!(await consumirState(env, url.searchParams.get("state")))) {
        return new Response("state inválido ou expirado. Recomece em /oauth/start.", { status: 400 });
      }
      try {
        await trocarCodigo(env, code);
        return new Response("✅ Conta Azul conectado com sucesso! Pode fechar esta aba e voltar ao Claude.", {
          status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      } catch (e) {
        return new Response(`Falha ao trocar o código: ${e.message}`, { status: 500 });
      }
    }

    // Endpoint MCP protegido por segredo.
    const expected = `/${env.MCP_SECRET}/mcp`;
    if (url.pathname !== expected) return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    let body;
    try { body = await request.json(); } catch {
      return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    if (Array.isArray(body)) {
      const responses = (await Promise.all(body.map((m) => handleRpc(env, m)))).filter(Boolean);
      return new Response(JSON.stringify(responses), { headers: { "Content-Type": "application/json" } });
    }
    const response = await handleRpc(env, body);
    if (response === null) return new Response(null, { status: 202 });
    return new Response(JSON.stringify(response), { headers: { "Content-Type": "application/json" } });
  },
};
