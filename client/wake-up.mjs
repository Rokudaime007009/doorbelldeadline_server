// Wake-up do servidor (cold start do Render Free) — trecho para o cliente.
//
// O Render Free dorme após ~15 min sem tráfego e a primeira chamada pode
// levar ~1 min. Estratégia dentro dos termos (sem robô de ping para impedir
// o sleep): quando o jogador abre o menu / clica em criar-entrar na sala,
// chamamos /healthz com retry e mostramos "Acordando o servidor…" na tela de
// loading de transição que o jogo já tem. Durante a partida, o polling de
// 150 ms é tráfego real e mantém o serviço acordado naturalmente.
//
// Uso no cliente:
//   await wakeUpServer(SERVER_URL, { onWait: (s) => mostrarEtapa(`Acordando o servidor… ${s}s`) });

export async function wakeUpServer(baseUrl, { timeoutMs = 90_000, onWait = null } = {}) {
  const base = String(baseUrl).replace(/\/$/, "");
  const t0 = Date.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      const res = await fetch(`${base}/healthz`, { signal: ctrl.signal, cache: "no-store" });
      clearTimeout(timer);
      if (res.ok) return { ok: true, waitedMs: Date.now() - t0, attempts: attempt };
    } catch { /* dormindo/acordando: tenta de novo */ }
    const waited = Date.now() - t0;
    if (waited >= timeoutMs) return { ok: false, waitedMs: waited, attempts: attempt };
    onWait?.(Math.round(waited / 1000));
    await new Promise((r) => setTimeout(r, Math.min(2_000 + attempt * 500, 5_000)));
  }
}
