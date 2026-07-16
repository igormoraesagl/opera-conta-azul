# Guia rápido · conectar o Conta Azul no seu Claude (sem terminal)

Objetivo: ter o Claude lendo os números do seu Conta Azul em menos de 15 minutos,
clicando, sem linha de comando. O conector sobe na SUA conta Cloudflare, então
seu dado financeiro fica com você, não passa por ninguém. Somente leitura.

O Conta Azul usa login (OAuth2), então tem um passo a mais que os outros
conectores: autorizar uma vez no navegador. Depois disso o token se renova
sozinho.

## Antes de começar
- Uma conta na Cloudflare (o plano grátis serve). Se não tem, crie em cloudflare.com, leva 2 minutos.
- Uma conta no GitHub (grátis). O botão guarda uma cópia do conector na sua mão.
- Acesso de administrador no seu Conta Azul.
- Acesso ao Portal do Desenvolvedor do Conta Azul (`developers.contaazul.com`).

## Passo 1 · Crie o app OAuth no Conta Azul
1. Entre no Portal do Desenvolvedor do Conta Azul (`developers.contaazul.com`).
2. Crie um aplicativo (app OAuth).
3. Copie o **Client ID** e o **Client Secret**. O secret costuma aparecer só na criação, então guarde na hora.
4. Crie também um segredo pra URL: invente um texto longo e aleatório, com 32 caracteres ou mais, sem espaços. O gerador de senha do seu navegador serve. Esse é o seu MCP_SECRET, a senha do conector. Guarde ele.
5. Deixe a aba do portal aberta. Você volta aqui no Passo 4 pra cadastrar a URL de retorno, que só nasce depois do deploy.

## Passo 2 · Clique no botão e deixe a Cloudflare montar
1. Abra o [README do conector Conta Azul](README.md) e clique no botão "Deploy to Cloudflare".
2. Autorize: o botão conecta sua conta GitHub e sua conta Cloudflare, guarda uma cópia do código na sua conta e cria o Worker na sua Cloudflare.
3. O botão também provisiona o KV que guarda o token do OAuth sozinho. Você não cria KV nem cola id nenhum: isso é só do caminho por terminal.
4. Confirme o nome do Worker (pode deixar o sugerido) e siga. A Cloudflare publica sem você digitar comando nenhum.

## Passo 3 · Cole as chaves no painel
1. No painel da Cloudflare, abra o Worker que subiu.
2. Vá em Settings, depois Variables and Secrets.
3. Adicione estas 3 variáveis, cada uma como Secret, com os valores do Passo 1: `MCP_SECRET`, `CONTAAZUL_CLIENT_ID` e `CONTAAZUL_CLIENT_SECRET`.
4. Salve. A `REDIRECT_URI` entra no Passo 4, porque ela depende da URL do Worker.

## Passo 4 · Monte e cadastre a URL de retorno (REDIRECT_URI)
Aqui está o pulo do gato. A REDIRECT_URI é a URL do Worker mais `/oauth/callback`,
e a URL do Worker só existe depois do deploy do Passo 2. Por isso a gente faz o
deploy primeiro e cadastra a URL de retorno agora.
1. No painel, copie a URL pública do Worker (algo como `https://contaazul-mcp-suaagencia.SEU-SUBDOMINIO.workers.dev`).
2. Acrescente `/oauth/callback` no fim. Fica: `https://contaazul-mcp-suaagencia.SEU-SUBDOMINIO.workers.dev/oauth/callback`. Essa é a sua REDIRECT_URI.
3. Volte no app do Portal do Desenvolvedor do Conta Azul e cadastre essa MESMA URL como URL de redirecionamento. Tem que ser idêntica.
4. Volte no Worker, em Settings, Variables and Secrets, e adicione a variável `REDIRECT_URI` como Secret, com essa mesma URL. Salve.

## Passo 5 · Autorize uma vez (OAuth)
1. Abra no navegador a URL do Worker mais `/oauth/start` (ex.: `https://contaazul-mcp-suaagencia.SEU-SUBDOMINIO.workers.dev/oauth/start`).
2. Faça login no Conta Azul e aceite.
3. Aparece "Conta Azul conectado com sucesso". O token ficou salvo no KV e se renova sozinho. Você não repete esse passo.

## Passo 6 · Conecte no Claude
1. Ainda no painel, copie a URL pública do Worker.
2. Acrescente no fim `/<seu MCP_SECRET>/mcp`. Fica: `https://contaazul-mcp-suaagencia.SEU-SUBDOMINIO.workers.dev/SEU_SEGREDO/mcp`.
3. Nas configurações de conectores do Claude, adicione um conector por URL e cole essa URL.
4. Peça "status do Conta Azul" pra confirmar que está no ar.

## Se der erro
- Conector não responde: confira se colou a URL inteira, com o `/<segredo>/mcp` no fim, e se o segredo bate com o `MCP_SECRET` que você pôs em Settings.
- "Conta Azul ainda não autorizado": faltou o Passo 5. Abra `/oauth/start` no navegador e autorize.
- "redirect_uri mismatch" ou erro no callback: a REDIRECT_URI gravada no Worker está diferente da cadastrada no app do portal. Deixe as duas idênticas, com `/oauth/callback` no fim, e refaça o Passo 5.
- Autorizou antes de salvar a REDIRECT_URI: salve a variável no Worker (Passo 4, item 4), espere a Cloudflare republicar e abra `/oauth/start` de novo.
- "Não autorizado" do Conta Azul depois de funcionar: o acesso foi revogado. Refaça o Passo 5.
- Prefere terminal? Existe um `template/deploy.sh` que faz o mesmo por linha de comando. Por esse caminho o KV é criado na mão.

---
*Feito por Agências Lucrativas · Método AGL*
