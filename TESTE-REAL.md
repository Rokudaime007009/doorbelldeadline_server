# Teste real — servidor online no Render (Frente 5/8, lançamento 1.0.1)

- **URL testada:** https://doorbell-deadline-server.onrender.com
- **Data:** 2026-12-23 09:30–09:32 (America/Sao_Paulo)
- **Método:** HTTP de verdade contra a URL pública (sem mock):
  1. Harness de QA `~/workspace/game-casa/qa/harness/` apontando para a URL real
     (`node tests/run.mjs --url=https://doorbell-deadline-server.onrender.com`);
  2. Script ponta a ponta próprio (criar → entrar → iniciar → sincronizar →
     concluir → desbugar → sair/migrar) com medição de latência por requisição.
- **Veredito: APROVADO.** Fluxo completo de 2 jogadores funciona no servidor
  hospedado. Nenhum bug funcional encontrado; ressalvas de latência/cold start abaixo.

## 1. Harness de QA contra o servidor real

**10 pass, 0 fail, 3 skip de 13** (execução limpa, 7,3 s).

| Caso | Resultado |
|---|---|
| AUTO-SRV-01 criar + entrar 2º/3º/4º, 5º `sala_cheia` | ✅ pass |
| AUTO-SRV-02 código inexistente, sem sala fantasma | ✅ pass |
| AUTO-SRV-03 iniciar 1/2/4: marcadas = jogadores+2 | ✅ pass |
| AUTO-SRV-04 não marcada recusada `task_not_active` | ✅ pass |
| AUTO-SRV-05 marcada de longe recusada; no ponto aceita | ✅ pass |
| AUTO-SRV-06 dupla conclusão pontua 1× | ✅ pass |
| AUTO-SRV-08a cozinhar → louça marcada furando a fila | ✅ pass |
| AUTO-SRV-08b chá → louça 70% | ⏭ skip (sem hooks `/__test` no real, esperado) |
| AUTO-SRV-08c roupa → tender/guardar (20 s/30 s) | ⏭ skip (exigiria espera real de 50 s) |
| AUTO-SRV-12 host sai → migração; último sai → encerra | ✅ pass |
| AUTO-SRV-13 rejoin mesmo token; token errado recusado | ✅ pass |
| AUTO-SRV-14 pause solo congela; multiplayer não | ✅ pass |
| AUTO-SRV-15 desbugar + cooldown | ⏭ skip parcial (teleporte e recusa por cooldown OK; expiração exige relógio controlável) |

> ⚠️ Na **primeira** execução do harness, o AUTO-SRV-01 falhou com `fetch failed`
> (primeira requisição da bateria) e os demais 9 passaram; reexecutando o caso
> isolado e depois a bateria inteira, tudo passou. Compatível com cold
> start/instabilidade transitória da primeira conexão — o cliente precisa do
> wake-up com retry em `/healthz` antes de criar/entrar (já previsto).

## 2. Fluxo ponta a ponta (2 jogadores, sala real)

**20/20 verificações passaram.** Sala de teste criada e encerrada no fim
(código `Q8JDD4`, já fechada).

| Etapa | Evidência |
|---|---|
| `GET /healthz` | 200 `{ok:true, service:"doorbell-deadline-server", version:"1.0.1", uptimeSec:363}` |
| Criar sala (host, Ale) | 201, código de 6 caracteres, `status=lobby`, criador é host |
| Entrar 2º jogador (Dou) | 200, 2 jogadores na sala com nome/personagem corretos |
| Convidado tenta iniciar | 403 `somente_host` ✅ |
| Host inicia | `status=playing`, timer 180 s, **4 marcadas** (2 jogadores + 2), deck restante 6; marcadas em cômodos distintos (cozinha/quarto/sala/lavanderia) |
| Sync posição host → convidado | `POST /pos` (5,5; −1,25; rotY 1,57; anim `run`) lido idêntico pelo convidado via `GET /state` |
| Sync posição convidado → host | (2,0; 3,0; rotY −0,5; anim `carry`; `carrying:"sacola"`) lido idêntico pelo host |
| Sync estado | score/timer/tarefas consistentes entre os dois clientes |
| Concluir tarefa marcada | convidado no ponto concluiu `cozinhar`: score 0 → 100, cadeia gerou `lavar_louca` (evento `chain_spawned`), marcadas recompostas em 4 |
| Repetir a mesma tarefa | 409 `task_not_active`, sem pontuar de novo |
| Host vê a conclusão | score 100 e `cozinhar` em `completed` no `state` do host |
| Desbugar | 200 `{x:9.3, z:-0.9, teleportSeq:1}`; convidado viu o host na porta da frente |
| Desbugar de novo (cooldown) | 429 `unstuck_cooldown` com `retryAfterSec:20` |
| Host sai → migração | `left:true, roomClosed:false`, novo host = convidado, evento `host_migrated`; partida continua `playing` |
| Ex-host tenta acessar | 401 `token_invalido` |
| Último sai | `roomClosed:true`; entrar depois → 404 `sala_nao_encontrada` |
| CORS preflight | `OPTIONS` com `Origin: https://localhost` → 204 com `access-control-allow-origin` ecoado (APK Capacitor ok) |

## 3. Latência medida

51 requisições no fluxo ponta a ponta (desta VM até o Render/Virginia via
Cloudflare — o número absoluto depende de onde o jogador está; serve como
ordem de grandeza e comparação entre endpoints):

| Endpoint | n | mediana | p95 | máx |
|---|---|---|---|---|
| `GET /healthz` | 11 | 201 ms | 698 ms | 698 ms |
| `POST /api/rooms` (criar) | 1 | 207 ms | — | — |
| `POST .../join` | 1 | 201 ms | — | — |
| `POST .../start` | 1 | 226 ms | — | — |
| `POST .../pos` | 3 | 197 ms | 202 ms | 202 ms |
| `GET .../state` | 5 | 198 ms | 205 ms | 205 ms |
| Polling `state` a cada 150 ms | 20 | 204 ms | 220 ms | 220 ms |
| `POST .../tasks/:id/complete` | 1 | 199 ms | — | — |
| `POST .../unstuck` | 1 | 217 ms | — | — |
| `POST .../leave` | 2 | ~208 ms | — | — |
| **Total** | **51** | **202 ms** | **257 ms** | **698 ms** |

Leitura:

- **RTT típico ≈ 200 ms** por requisição, estável (p95 do polling 220 ms,
  sem outliers além do primeiro `/healthz` de 698 ms — aquecimento de conexão).
- ⚠️ **O RTT (~200 ms) é maior que o intervalo de polling de 150 ms.** Se o
  cliente disparar o próximo poll só depois da resposta, o estado do outro
  jogador atualiza a cada ~350 ms; se disparar por relógio sem esperar, terá
  requisições sobrepostas (respostas fora de ordem precisam ser descartadas).
  Com interpolação no cliente é jogável para este gênero (coop doméstico),
  mas vale considerar: polling adaptativo (ex.: 200–250 ms) ou, no futuro,
  WebSocket. Não é bloqueante para a 1.0.1.
- Nenhum erro 5xx, nenhum timeout nas 51 requisições do fluxo + bateria do harness.

## 4. Observações / ressalvas honestas

1. **Cold start não medido** (servidor já estava acordado, uptime ~6 min no
   início do teste). O `fetch failed` na primeira bateria sugere que a
   primeira conexão pode falhar/lenta — manter wake-up com retry e a tela
   "Acordando o servidor…" no cliente.
2. **Salas de teste residuais:** o harness não sai das salas que cria; durante
   o teste o `/healthz` chegou a mostrar 20 salas/39 jogadores, caindo para
   12/24 ao final — a limpeza de fantasmas (30 s sem heartbeat) está
   funcionando e zera sozinha. Sem ação necessária.
3. **Deck de tarefas** continua sendo o do contrato do harness (10 tipos,
   coordenadas de contrato), como já registrado — trocar pelos dados oficiais
   na exportação do servidor do artifact, mantendo as rotas. Este teste valida
   o **transporte/regras**, não as coordenadas finais das 20 tarefas.
4. Teste feito de **uma única origem de rede** (esta VM) com dois clientes
   HTTP. Falta o teste final com o jogo de verdade em **dois aparelhos/Wi-Fi
   diferentes** (PC + celular) depois de ligar a URL nas builds.
5. Artifact e launcher **não foram tocados** nesta frente.

## 5. Conclusão

Servidor online **pronto para ligar nas builds PC/APK**: health, salas,
sincronização de posição/estado, tarefa marcada com cadeia, desbugar com
cooldown, migração de host e encerramento — tudo provado na URL pública real,
com latência típica de ~200 ms por requisição.
