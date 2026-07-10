# DashFull Easypanel Worker v1.3.0

Projeto completo atualizado.

## Principais correções

- Busca itens em `/units`.
- Se não encontrar, busca em `/details`.
- Suporta campos de `/details`: `itemTitle`, `sku`, `inventoryId`, `declaredQuantity`, `processedQuantity`, `readyToFullQuantity`.
- Não trava na EKN nem em uma conta só.
- Processa contas de forma balanceada com `MAX_POR_CONTA_POR_RODADA`.
- Marca erro por envio e pula esse envio temporariamente com `ERROR_COOLDOWN_MINUTES`.

## Deploy no Easypanel

1. Suba estes arquivos no GitHub.
2. No Easypanel, use build por Dockerfile.
3. Porta: `3000`.
4. Em Ambiente, use as variáveis do `.env.example`.
5. Clique em Implantar.

## Rotas

- `/`
- `/health`
- `/status`
- `/sync-items`
- `/sync-items?limit=10`
- `/sync-items?force=1&limit=10`
- `/sync`

## Observação

Se você acessar o IP do painel do Easypanel e der `Not Found`, configure um domínio em `Domínios` ou use o botão de abrir serviço do app.
O worker também roda sozinho em `WORKER_MODE=continuous`, então não depende da rota manual.
