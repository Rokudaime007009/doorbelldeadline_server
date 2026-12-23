// Entrada do servidor de salas.
// Render injeta PORT; local/LAN usa 47821 (mesma porta do servidor embutido
// da build Windows). Escuta em 0.0.0.0 para aceitar conexões de fora
// (Render, rede local Wi-Fi, túnel).
import { createGameServer } from "./game-server.mjs";

const port = Number(process.env.PORT || 47821);
const staticDir = process.env.DD_STATIC_DIR || null; // opcional: servir o client

const server = createGameServer({ staticDir });
server.listen(port, "0.0.0.0", () => {
  console.log(`[servidor] DOORBELL DEADLINE salas em http://0.0.0.0:${port} (health: /healthz)`);
});

// Encerramento limpo quando o Render reinicia o serviço (deploy/sleep).
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
