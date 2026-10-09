# Bot WhatsApp - Provedor de Internet (Evolution API)

Atendimento automático por WhatsApp: menu, pagamento (direciona ao app), suporte técnico, planos e atendente.
Usa a **Evolution API**; os aparelhos (instâncias) são criados e conectados pelo painel ZC NET CONFIG (página "Conectar WhatsApp").

## Como funciona

```
Cliente -> WhatsApp -> Evolution (instância) --POST /webhook--> este bot
                                                                   |
Cliente <- WhatsApp <- Evolution (mesma instância) <-- sendText/sendList/sendButtons
```

- O webhook informa de qual instância veio a mensagem; a resposta sai pela mesma instância.
- Menus com até 3 opções viram **botões**; com 4 ou mais viram **lista** (limite do WhatsApp).
- O bot guarda o estado das conversas em memória (reiniciar zera fluxos em andamento).

## Configuração (`.env`)

| Variável | Para quê |
|----------|----------|
| `EVOLUTION_URL` | URL da Evolution vista pelo bot (ex.: `http://127.0.0.1:8080`) |
| `EVOLUTION_API_KEY` | Mesma chave global da Evolution |
| `EVOLUTION_INSTANCE` | Opcional: instância padrão (o webhook já informa a instância) |
| `EVOLUTION_INSTANCES` | Opcional: só atende estas instâncias (vírgula). Vazio = todas |
| `PORT` | Porta do bot (uma diferente em cada cópia) |
| `ISPBOX_*` | Credenciais do ISPBOX |

## Rodar

```bash
npm install
npm start      # ou npm run dev
```

O painel precisa ter `EVOLUTION_WEBHOOK_URL=http://<host-do-bot>:<PORT>/webhook` (a Evolution é que chama essa URL;
no Docker use `host.docker.internal`). Instâncias já criadas antes de definir essa URL precisam ter o webhook
reaplicado (`POST {EVOLUTION_URL}/webhook/set/{instancia}`).

## Rotas

- `GET /` health check
- `GET /status` instâncias da Evolution e estado de conexão
- `POST /webhook` eventos `MESSAGES_UPSERT` da Evolution
- `POST /send-test` `{ "instance": "...", "number": "5575...", "message": "..." }`
