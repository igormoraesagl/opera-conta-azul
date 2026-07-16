# AGENTS.md · Conector Conta Azul

## O que é
CONECTOR: Conta Azul (API v2, financeiro). Somente leitura.
Deixa o Claude ler os números da empresa por comando: vendas e faturamento,
contas a receber e a pagar, DRE por competência, fluxo de caixa projetado,
inadimplência, lista de cobrança e busca de cliente. Não é a IA achando, é a
IA olhando seus números.

Diferente do Kommo, o Conta Azul usa OAuth2 (login do Conta Azul), então tem
um passo a mais: autorizar uma vez no navegador. Depois disso o token se renova
sozinho. O KV que guarda o token é provisionado pelo botão "Deploy to
Cloudflare"; só quem sobe por terminal cria o KV na mão.

## Credenciais que precisa
| Variável | O que é | Onde conseguir |
|---|---|---|
| MCP_SECRET | Segredo do caminho da URL | Pelo botão: você inventa um texto longo e aleatório (32+ caracteres) e cola em Settings. Pelo terminal: o deploy.sh gera sozinho. |
| CONTAAZUL_CLIENT_ID | Client ID do app OAuth | Portal do Desenvolvedor do Conta Azul (`developers.contaazul.com`): crie um aplicativo e copie o Client ID. |
| CONTAAZUL_CLIENT_SECRET | Client Secret do app OAuth | Mesmo app no Portal do Desenvolvedor: copie o Client Secret (só aparece na criação, guarde). |
| REDIRECT_URI | URL de retorno do OAuth | É a URL do seu Worker mais `/oauth/callback`. Ex.: `https://contaazul-mcp-suaagencia.SEU-SUBDOMINIO.workers.dev/oauth/callback`. A URL base só aparece depois do primeiro deploy, por isso o deploy.sh pede essa variável já com o Worker no ar. A MESMA URL precisa estar cadastrada como redirect no app do portal.

## Bindings
O Conta Azul guarda o token do OAuth num KV chamado `TOKENS` (chave `oauth`:
access_token, refresh_token e a hora de expirar). Sem esse KV o conector não
sobe. O binding já está declarado no `wrangler.toml`:
```
[[kv_namespaces]]
binding = "TOKENS"
```
Repare que **não tem `id`**, e isso é de propósito. Sem id, a Cloudflare cria o
KV sozinha na conta de quem clica no botão e escreve o id certo no deploy. Se a
gente preenchesse com um placeholder, o deploy quebraria na validação.

## Como fazer deploy (um por cliente)

### Principal · botão "Deploy to Cloudflare" (KV automático, sem terminal)
O botão cria o Worker E o KV do token sozinho. O passo a passo para leigo está
no `guia-conexao.md`. Resumo:
1. Crie o app OAuth no Portal do Desenvolvedor do Conta Azul e pegue CLIENT_ID e CLIENT_SECRET.
2. Clique no botão do `README.md`. A Cloudflare conecta o GitHub, cria o Worker e provisiona o KV `TOKENS`.
3. No Worker, em Settings, Variables and Secrets, cole `MCP_SECRET`, `CONTAAZUL_CLIENT_ID` e `CONTAAZUL_CLIENT_SECRET` como Secret.
4. Pegue a URL do Worker (só existe depois do deploy), monte a REDIRECT_URI (URL do Worker mais `/oauth/callback`), cadastre essa URL no app do Conta Azul e cole ela como variável `REDIRECT_URI`.
5. A URL final do MCP é a base mais `/<MCP_SECRET>/mcp`.

### Alternativa · terminal com deploy.sh (KV manual)
1. Entre em `mcps/conta-azul/template/`.
2. Crie o KV na mão: `npx wrangler kv namespace create TOKENS` e acrescente o `id` retornado no bloco `[[kv_namespaces]]` do `wrangler.toml`. (Pelo botão isso é automático e o `id` fica de fora.)
3. Crie o app OAuth no Portal do Desenvolvedor do Conta Azul e pegue CLIENT_ID e CLIENT_SECRET.
4. Rode `./deploy.sh <slug-do-cliente>` (ex.: `./deploy.sh agencia-do-joao`).
5. O script faz o primeiro deploy e mostra a URL base do Worker. Anote ela.
6. Quando pedir as credenciais, cole:
   - `CONTAAZUL_CLIENT_ID`
   - `CONTAAZUL_CLIENT_SECRET`
   - `REDIRECT_URI` = a URL base do passo 5 mais `/oauth/callback`.
7. Volte no Portal do Desenvolvedor e cadastre essa mesma REDIRECT_URI como URL de redirecionamento do app.
8. Copie a URL final que termina em `/<segredo>/mcp` (base mais `/${MCP_SECRET}/mcp`).

## Autorização OAuth (uma vez só)
Depois do deploy, o token ainda não existe. Autorize uma vez:
1. Abra no navegador a URL base do Worker mais `/oauth/start?secret=SEU_MCP_SECRET`
   (ex.: `https://contaazul-mcp-suaagencia.SEU-SUBDOMINIO.workers.dev/oauth/start?secret=SEU_MCP_SECRET`).
   Sem o `secret` a rota devolve 401, de propósito: é ela que autoriza o acesso ao seu financeiro.
2. Faça login no Conta Azul e aceite.
3. O Conta Azul volta pra `/oauth/callback`, o Worker troca o código por token e
   guarda no KV. Aparece "Conta Azul conectado com sucesso".
4. Pronto. O access_token se renova sozinho pelo refresh_token; não precisa
   repetir, a menos que o acesso seja revogado.

## Rotas do Worker
- `GET /`: checagem de saúde ("no ar").
- `GET /oauth/start`: inicia o login OAuth (redireciona pro Conta Azul).
- `GET /oauth/callback`: retorno do OAuth; troca o código e salva o token no KV `TOKENS`. É essa rota que vira o REDIRECT_URI.
- `POST /<MCP_SECRET>/mcp`: endpoint MCP protegido pelo segredo. É a URL que vai no Claude.

## Como conectar no Claude
1. Abra as configurações de conectores do Claude.
2. Adicione um conector por URL e cole a URL do MCP (`.../<segredo>/mcp`).
3. Teste pedindo "status do Conta Azul" (chama `status_contaazul`). Se disser que
   não está autorizado, faça o passo de autorização OAuth acima.

## Ferramentas (15, só leitura)
- `status_contaazul`: confirma se está autorizado e mostra faturamento e nº de vendas totais. Comece por ela.
- `resumo_vendas`: faturamento aprovado, quantidade, ticket médio, canceladas e aguardando aprovação num período.
- `listar_vendas`: as vendas mais recentes (nº, data, cliente, valor, situação).
- `ranking_clientes`: clientes que mais compraram no período, por faturamento.
- `contas_a_receber`: total, recebido, em aberto, por status e as próximas em aberto (por vencimento).
- `contas_a_pagar`: total, pago, em aberto, por status e as próximas a vencer (por vencimento).
- `relatorio_financeiro`: consolidado a receber vs a pagar, liquidado, saldo em aberto e resultado projetado.
- `dre`: DRE por regime de competência, receitas e despesas por linha da DRE, com resultado e margem.
- `fluxo_de_caixa`: projeção mês a mês, a receber vs a pagar em aberto, saldo do mês e acumulado.
- `serie_mensal`: série mensal de receber e pagar (contratado, realizado, em aberto). Base pra evolução.
- `inadimplencia`: vencido em aberto, aging por faixa de atraso, concentração por cliente e padrão por parcela.
- `lista_cobranca`: lista nominal de clientes com parcelas vencidas numa faixa de atraso, pra mutirão de cobrança.
- `buscar_cliente`: busca clientes/fornecedores por nome (documento, e-mail, telefone, perfil).
- `estrutura_dre`: estrutura (plano) da DRE, grupos e códigos. Não traz valores, só a estrutura.
- `consultar_api`: GET livre em qualquer endpoint de leitura da API v2 pra explorar dados além dos relatórios prontos.

## Se der erro
- 404 ao conectar: a URL ou o segredo estão errados. Confira o `/<segredo>/mcp`.
- "Conta Azul ainda não autorizado": falta o passo de autorização OAuth. Abra `/oauth/start` no navegador e autorize.
- Erro no callback ou "redirect_uri mismatch": a REDIRECT_URI gravada no Worker é diferente da cadastrada no app do portal. Deixe as duas idênticas (mesma URL, com `/oauth/callback` no fim) e refaça.
- Erro de KV / binding TOKENS não encontrado: pelo botão isso quase não acontece, porque a Cloudflare provisiona o KV sozinha; se acontecer, confira em Settings, Bindings, se o KV `TOKENS` está lá. Pelo terminal, você não criou o KV ou não colou o `id` no wrangler.toml (volte na seção Bindings).
- 401 do Conta Azul depois de um tempo: o acesso foi revogado no Conta Azul. Refaça a autorização abrindo `/oauth/start`.
- Logs: painel da Cloudflare, o Worker tem observability ligada.
