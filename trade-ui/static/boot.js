// Opens the Hyperliquid socket while the app downloads; Socket.connect adopts it. Mirrors the mainnet ENDPOINTS in src/lib/transport/network.ts.
try {
  // On a cached page the app can start first; it then has its own socket, and a spare would sit here until the next reconnect.
  if (!('__hlSocket' in window)) window.__hlSocket = new WebSocket('wss://api.hyperliquid.xyz/ws');
} catch {}
