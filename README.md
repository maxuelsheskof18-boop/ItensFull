# DashFull Easypanel Worker

Projeto completo para rodar no Easypanel e preencher automaticamente os itens dos envios Full do Mercado Livre.

## O que ele faz

1. Lê os envios no Firebase em `/historico_envios`.
2. Filtra envios operacionais que ainda não têm itens ou estão desatualizados.
3. Abre a página do Mercado Livre `/shipping/inbounds/{id}/units` com Puppeteer/Chromium.
4. Lê `window._n.ctx.r.appProps.pageProps.data.units`.
5. Grava os itens no Firebase em `/historico_envios/{id}/itens`.
6. Sua dashboard lê o Firebase e mostra a composição dos produtos.

## Arquivos

- `Dockerfile` — imagem pronta para Easypanel.
- `server.js` — API + worker automático.
- `package.json` — dependências Node.
- `.env.example` — variáveis para configurar no Easypanel.
- `.dockerignore` e `.gitignore`.

## Variáveis obrigatórias no Easypanel

Cole em Environment:

```env
FIREBASE_DB_URL=https://dashfulll-2321b-default-rtdb.firebaseio.com
PORT=3000
WORKER_MODE=continuous
RUN_ON_START=true
MAX_ENVIOS_POR_RODADA=5
INTERVALO_MINUTOS=15
STALE_HOURS=12
HEADLESS=true
PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
SYNC_SECRET=

COOKIE_EHF_DISTRIBUIDORA=
COOKIE_EHF_COMERCIO=
COOKIE_EHF_SUPRIMENTOS=
COOKIE_EKN=
```

## Onde pegar os cookies

Para cada conta:

1. Abra o Mercado Livre logado na conta.
2. Abra uma página de envio Full:
   `/shipping/inbounds/ID_DO_ENVIO/units`
3. Aperte F12.
4. Vá em Network.
5. Clique na requisição principal `units`.
6. Vá em Headers.
7. Copie o campo `cookie` de Request Headers.
8. Cole na variável correspondente.

Exemplo:

```env
COOKIE_EHF_SUPRIMENTOS=inferredZipcode=true; _d2id=...
```

## Deploy no Easypanel

### Opção recomendada: App Service contínuo

1. Crie um projeto no Easypanel.
2. Crie um novo App Service.
3. Use deploy por Git ou upload do projeto.
4. Escolha build por Dockerfile.
5. Cole as variáveis em Environment.
6. Defina porta `3000`, se o Easypanel pedir.
7. Deploy.
8. Abra `/health` para testar.

Rotas úteis:

```text
/health
/status
/sync-items
/sync-items?force=1
/sync-items?limit=1
```

Se usar `SYNC_SECRET`, chame:

```text
/sync-items?key=SUA_CHAVE
```

ou:

```text
/sync-items?force=1&key=SUA_CHAVE
```

### Alternativa: Cron Job

Se preferir cron do Easypanel, configure o comando:

```bash
npm run once
```

Mas para simplificar, o modo `WORKER_MODE=continuous` já roda sozinho a cada `INTERVALO_MINUTOS`.

## Teste local

Instale Node.js 20+ e Docker, ou rode localmente:

```bash
npm install
copy .env.example .env
npm start
```

No Linux/Mac:

```bash
cp .env.example .env
npm start
```

## Configurações úteis

Processar menos envios por rodada:

```env
MAX_ENVIOS_POR_RODADA=2
```

Rodar a cada 30 minutos:

```env
INTERVALO_MINUTOS=30
```

Forçar atualização de itens antigos a cada 6 horas:

```env
STALE_HOURS=6
```

Modo API, sem loop automático:

```env
WORKER_MODE=api
```

Depois chame manualmente `/sync-items`.

## Logs

O serviço grava logs no terminal e também no arquivo:

```text
worker-log.jsonl
```

Também grava status no Firebase em:

```text
/worker_status/easypanel_itens
```

## Observações importantes

- Se o cookie vencer, aquela conta vai parar de puxar itens até atualizar o cookie.
- Não suba `.env` em GitHub público.
- O Firebase precisa aceitar escrita no caminho `/historico_envios`.
- O Apps Script deve continuar puxando a lista de envios. Este worker cuida só dos itens.
