# DOORBELL DEADLINE — servidor online no Render Free

Servidor de salas para jogar com amigos em **Wi-Fi diferentes** (PC + celular),
grátis e **sem CNPJ e sem cartão**. É a melhor opção gratuita para o Douglas
depois que a Oracle passou a exigir pessoa jurídica no Brasil
(pesquisa em `../online-gratis/OPCOES.md`).

## O que tem aqui

| Arquivo | Para quê |
|---|---|
| `render.yaml` | Receita do serviço no Render (Blueprint): plano Free, health check, comandos |
| `package.json` | Node ≥ 20, **zero dependências**, `npm start` sobe o servidor |
| `src/game-server.mjs` | Servidor de salas extraível — **deck oficial de 20 tarefas** + lógica completa do jogo (rodada-15) |
| `src/index.mjs` | Entrada: lê a porta de `process.env.PORT` (o Render injeta) |
| `client/wake-up.mjs` | Trecho p/ o cliente acordar o servidor na tela de loading |

O servidor tem: health check em `/healthz`, CORS liberado para APK
(Capacitor), PC/Electron e web, estado em memória (salas de 2–4 jogadores,
partida de 3 min, só tarefa marcada conclui, cadeias, desbugar com cooldown,
pause solo, migração de host, reconexão com token, limpeza de fantasmas).

> ✅ Deck oficial dentro (rodada-15): 20 tarefas/stands reais exportados do
> artifact, mesmas rotas + `tasks/:id/pickup`. **Falta push deste conteúdo no
> repo `doorbelldeadline_server`** para o Render atualizar — até o push, o
> serviço no ar ainda roda a versão anterior (deck do harness).

## Passo a passo para o Douglas (criar a conta e subir)

Não precisa de CNPJ nem de cartão. Leva uns 10 minutos.

1. **Criar a conta:** acesse <https://render.com>, clique em **Get Started**
   e entre com a conta do **GitHub** (a mesma dos jogos). Autorize o Render
   a enxergar os repositórios quando ele pedir.
2. **Repositório do servidor:** o servidor vai num repositório **separado**
   do repo de distribuição do launcher (`doorbelldeadline_v1.0.1_game` continua
   só com `game.json`/`icon.png`/README, no teu padrão). A equipe prepara o
   repo `doorbell-deadline-server` com o conteúdo desta pasta na raiz —
   tu não precisas montar nada na mão.
3. **Criar o serviço:** no painel do Render, **New + → Blueprint**, escolha o
   repositório do servidor. O Render lê o `render.yaml` sozinho (plano Free,
   região Virginia — a mais perto do Brasil —, health check `/healthz`).
   Confirme em **Apply**. Se preferir manual: **New + → Web Service**, runtime
   **Node**, Build Command `npm install --omit=dev`, Start Command `npm start`,
   Instance Type **Free**.
4. **Esperar o primeiro deploy** (alguns minutos). No fim o Render mostra a
   URL pública, tipo `https://doorbell-deadline-server.onrender.com`.
5. **Testar:** abre `https://SUA-URL.onrender.com/healthz` no navegador.
   Tem que responder `{"ok":true,...}`. A primeira abertura pode demorar
   ~1 minuto (servidor acordando) — é normal, ver abaixo.
6. **Me mandar a URL** aqui no chat. Eu ligo o jogo (PC e APK) nela e a gente
   testa uma sala com Wi-Fi diferentes.

Nada de senha/cartão para me mandar: só a URL pública.

## O sono de 15 minutos (cold start) — como lidamos

- O plano Free **dorme após ~15 min sem tráfego** e acorda em **~1 min** na
  primeira chamada. Durante a partida, o polling do jogo mantém acordado.
- Ao abrir o menu / criar ou entrar numa sala, o cliente chama `/healthz`
  com retry (`client/wake-up.mjs`) e a tela de loading de transição mostra
  **"Acordando o servidor…"** — a espera vira etapa do loading, sem travar.
- **Keep-alive dentro dos termos:** não usamos robô de ping para impedir o
  serviço de dormir (isso burla o plano Free e pode derrubar a conta).
  Acordar sob demanda, com tráfego real de jogador, é o uso correto.
- Se dormir no meio de um lobby parado, as salas em memória somem; o jogo
  recebe "sala não encontrada" e volta ao menu com mensagem clara.
- Limites do Free (pesquisa de dez/2026): 750 h/mês, 512 MB de RAM —
  sobra para salas entre amigos. Latência EUA ~120–180 ms: jogável para
  party game cooperativo; se um dia incomodar, o próximo passo é migrar
  polling → WebSocket (Cloudflare) ou um servidor no Brasil.

## Rodar local / na rede Wi-Fi (teste sem Render)

```sh
cd online-render
npm start            # http://0.0.0.0:47821 — PC hospeda, celular entra pelo IP da rede
PORT=8080 npm start  # outra porta
```

Variáveis de ambiente:

| Variável | Padrão | Uso |
|---|---|---|
| `PORT` | `47821` | Porta (o Render injeta a dele) |
| `DD_CORS_ORIGINS` | `*` | Origens liberadas, separadas por vírgula |
| `DD_STATIC_DIR` | — | Pasta do client para servir junto (opcional) |

## Testar contra o harness de QA

```sh
npm start &   # ou a URL do Render
node ../qa/harness/tests/run.mjs --url=http://127.0.0.1:47821
```

Casos que dependem dos hooks `__test` do mock viram SKIP (o servidor real
não expõe esses hooks, de propósito).
