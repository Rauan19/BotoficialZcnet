# Bot WhatsApp - Provedor de Internet (Evolution API)

Atendimento automático por WhatsApp: menu, pagamento, suporte técnico, planos e atendente.
Usa a **Evolution API**; os aparelhos (instâncias) são criados e conectados pelo painel ZC NET CONFIG (página "Conectar WhatsApp").

## Como funciona

```
Cliente -> WhatsApp -> Evolution (instância) --POST /webhook--> este bot
                                                                   |
Cliente <- WhatsApp <- Evolution (mesma instância) <-- sendText/sendList/sendButtons
```

- O webhook informa de qual instância veio a mensagem; a resposta sai pela mesma instância.
- Menus com até 3 opções viram **botões**; com 4 ou mais viram **lista** (limite do WhatsApp).
- Em **Pagamento**, o bot pede o CPF, lista as cobranças pendentes e envia PIX ou boleto pela API do ZCNET. Se o cliente disser que já pagou, consulta as baixas registradas; isso não valida comprovantes enviados por imagem ou arquivo.
- O bot guarda o estado das conversas em memória (reiniciar zera fluxos em andamento).

## Configuração (`.env`)

| Variável | Para quê |
|----------|----------|
| `EVOLUTION_URL` | URL da Evolution vista pelo bot (ex.: `http://127.0.0.1:8080`) |
| `EVOLUTION_API_KEY` | Mesma chave global da Evolution |
| `EVOLUTION_INSTANCE` | Opcional: instância padrão (o webhook já informa a instância) |
| `EVOLUTION_INSTANCES` | Opcional: só atende estas instâncias (vírgula). Vazio = todas |
| `PORT` | Porta do bot (uma diferente em cada cópia) |
| `ZCNET_API_URL` | URL base da API do ZCNET |
| `ZCNET_BOT_API_TOKEN` | Segredo de serviço do bot; deve ser igual a `BOT_API_TOKEN` na API |
| `ANTHROPIC_API_KEY` | Chave privada da API Claude, configurada somente no servidor |
| `ANTHROPIC_MODEL` | Modelo Claude (padrão: `claude-haiku-5-5`) |

O bot consulta pagamentos somente pela API do ZCNET. As credenciais e o token da ISPBOX ficam
exclusivamente no backend; o bot não usa nem renova o JWT dos clientes do app.
O Haiku classifica mensagens livres e responde suporte/dúvidas gerais. CPF, consultas de cobrança
e ações de pagamento continuam nos fluxos determinísticos. CPF e dados numéricos de 11 dígitos
são removidos antes de enviar a mensagem ao modelo. Pedidos de cancelamento não são enviados ao
Haiku nem concluídos pelo bot; o cliente é orientado a falar com a equipe no próximo dia útil.
O bot não abre protocolo nem encaminha a conversa para uma fila humana. Comprovantes em imagem
ou PDF ainda não são processados nem usados para confirmar pagamentos.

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
