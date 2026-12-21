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
- O menu principal continua disponível como atalho. No fluxo de **Pagamento**, o bot pede o CPF, mostra as cobranças em texto e oferece um menu organizado (descrição, valor e vencimento) para escolher uma delas; também aceita número ou ordinal digitado. Se houver apenas uma forma de pagamento disponível, o bot a gera automaticamente após a escolha da cobrança; se houver PIX e boleto, pergunta qual a pessoa prefere. O cliente pode mudar de assunto durante o fluxo, e o bot deixa de cobrar a resposta daquela etapa. Frases conhecidas sobre pagar ou confirmar pagamento entram no fluxo determinístico, sem chamada ao Haiku.
- Pedidos em linguagem natural para conhecer os planos ou contratar mostram os planos e valores cadastrados no bot. Ao escolher um plano, o bot coleta nome e endereço de instalação e encaminha os dados ao WhatsApp configurado em `ZCNET_SALES_WHATSAPP`; o encaminhamento não confirma cobertura nem contratação. Sem esse número configurado, o bot informa que não consegue encaminhar e não coleta os dados pessoais. O estado do atendimento fica em memória e é perdido se o bot reiniciar.
- O bot consulta as cobranças e envia PIX ou boleto pela API do ZCNET. Se o cliente disser que já pagou, consulta as baixas registradas; isso não valida comprovantes enviados por imagem ou arquivo.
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
| `ZCNET_SALES_WHATSAPP` | WhatsApp da equipe comercial com DDI, somente números (opcional; habilita o encaminhamento de pedidos de contratação) |
| `ANTHROPIC_API_KEY` | Chave privada da API Claude, configurada somente no servidor |
| `ANTHROPIC_MODEL` | Modelo Claude (padrão: `claude-haiku-5-5`) |
| `WHISPER_CPP_BIN` | Caminho para o executável local `whisper-cli` |
| `WHISPER_MODEL_PATH` | Caminho local para um modelo Whisper compatível (ex.: `ggml-base.bin`) |
| `FFMPEG_BIN` | Caminho para `ffmpeg` (padrão indicado: `/usr/bin/ffmpeg`) |
| `BOT_SCHEDULE_ADMIN_PASSWORD` | Senha do painel de horários (mínimo 16 caracteres; obrigatória para habilitar o painel) |
| `BOT_SCHEDULE_PATH` | Caminho do arquivo persistente de horários (opcional; padrão `data/business-hours.json`) |

O bot consulta pagamentos somente pela API do ZCNET. As credenciais e o token da ISPBOX ficam
exclusivamente no backend; o bot não usa nem renova o JWT dos clientes do app.
O Haiku classifica mensagens livres e responde suporte/dúvidas gerais. Na triagem técnica, usa o
histórico para perguntar uma coisa por vez e não repetir passos; orienta verificações seguras e
nunca pede para mexer no cabo de fibra ou abrir o aparelho. Se o Haiku estiver indisponível, há
uma orientação inicial segura para relatos de falha de internet. CPF, consultas de cobrança
e ações de pagamento continuam nos fluxos determinísticos. CPF e dados numéricos de 11 dígitos
são removidos antes de enviar a mensagem ao modelo. Pedidos de cancelamento não são enviados ao
Haiku nem concluídos pelo bot; o cliente é orientado a falar com a equipe no próximo dia útil.
Se a falha persistir, o bot recomenda procurar a equipe técnica; no sábado ou domingo informa
que o atendimento normalmente retorna na segunda-feira (feriados podem alterar o expediente).
O bot não abre protocolo nem encaminha suporte ou cancelamentos para uma fila humana. As equipes
humanas atendem de segunda a sexta-feira, em horário comercial; aos sábados e domingos, o bot
informa que o atendimento retorna na segunda-feira (feriados podem alterar o expediente). Comprovantes
em imagem ou PDF ainda não são processados nem usados para confirmar pagamentos.
Áudios recebidos são transcritos localmente com `whisper.cpp` e `ffmpeg`; somente o texto resultante
segue para o atendimento existente. Se a transcrição não estiver configurada ou falhar, o bot pede
ao cliente que envie a mensagem por texto.

## Painel de horários

Configure `BOT_SCHEDULE_ADMIN_PASSWORD` no `.env` com uma senha forte de pelo menos 16 caracteres
e reinicie o bot. Acesse `http://<host-do-bot>:<PORT>/admin/horarios` e autentique como `admin`
com essa senha. O painel usa a mesma porta atual do bot; não precisa abrir uma porta extra. Em
produção, acesse por HTTPS (por exemplo, através do proxy reverso já usado pelos sites da VPS).

O controle de horário começa desativado para preservar o comportamento atual. Ao ativá-lo, o bot
processa mensagens apenas nos dias e períodos configurados, no fuso de Brasília; fora deles, não
processa nem responde às mensagens. Um período que termina antes de começar atravessa a meia-noite.
O agente de IA também pode ser ligado ou desligado pelo painel. Quando desligado, menus e fluxos
fixos continuam funcionando; as respostas livres e de suporte usam as alternativas sem IA do bot.
As configurações são salvas em `data/business-hours.json` e aplicadas imediatamente, sem reiniciar.

## Rodar

```bash
npm install
npm start      # ou npm run dev
```

Em produção com PM2, o arquivo `.env` deve ficar ao lado de `index.js`. O bot carrega esse arquivo pelo caminho do próprio código, independentemente do diretório de onde o PM2 foi iniciado. Se as variáveis obrigatórias estiverem ausentes, o processo encerra; configure-as antes de iniciar/reiniciar o app.

Em uma VPS Ubuntu, instale e compile o transcritor local:

```bash
sudo apt update
sudo apt install -y cmake build-essential ffmpeg git
sudo git clone https://github.com/ggml-org/whisper.cpp.git /opt/whisper.cpp
cd /opt/whisper.cpp
sudo cmake -B build -DCMAKE_BUILD_TYPE=Release
sudo cmake --build build --config Release -j2
sudo bash models/download-ggml-model.sh base
```

Configure `WHISPER_CPP_BIN=/opt/whisper.cpp/build/bin/whisper-cli`,
`WHISPER_MODEL_PATH=/opt/whisper.cpp/models/ggml-base.bin` e
`FFMPEG_BIN=/usr/bin/ffmpeg` no `.env`, depois reinicie o bot. A transcrição roda no próprio
servidor; o áudio não é enviado a um serviço externo de reconhecimento de fala.

O painel precisa ter `EVOLUTION_WEBHOOK_URL=http://<host-do-bot>:<PORT>/webhook` (a Evolution é que chama essa URL;
no Docker use `host.docker.internal`). Instâncias já criadas antes de definir essa URL precisam ter o webhook
reaplicado (`POST {EVOLUTION_URL}/webhook/set/{instancia}`).

## Rotas

- `GET /` health check
- `GET /status` instâncias da Evolution e estado de conexão
- `POST /webhook` eventos `MESSAGES_UPSERT` da Evolution
- `POST /send-test` `{ "instance": "...", "number": "5575...", "message": "..." }`
- `GET /admin/horarios` painel protegido para configurar o expediente
