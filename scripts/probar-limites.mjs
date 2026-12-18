// Prueba rápida del límite de peticiones contra un servidor en marcha (local o desplegado):
//   node scripts/probar-limites.mjs http://localhost:3000
// Hace 70 consultas seguidas de “¿está libre este username?” (límite: 60 por minuto y por IP), muestra cuántas pasaron, cuándo empezó el 429 y qué
// cabeceras trae, y confirma que /api/health sigue respondiendo. Ojo: al pasarse, esa IP queda bloqueada en esa ruta hasta un minuto después.
const base = (process.argv[2] ?? 'http://localhost:3000').replace(/\/$/, '');
const estados = {};
let primero429 = null;
let ultima = null;
for (let i = 1; i <= 70; i++) {
  const r = await fetch(`${base}/api/usernames/prueba.limites/disponible`);
  estados[r.status] = (estados[r.status] ?? 0) + 1;
  if (r.status === 429 && primero429 === null) {
    primero429 = i;
    ultima = { retryAfter: r.headers.get('retry-after'), limit: r.headers.get('ratelimit-limit'), cuerpo: await r.json() };
  }
}
const salud = await fetch(`${base}/api/health`);
console.log('Respuestas por estado:', estados);
console.log('Primer 429 en la petición número:', primero429);
console.log('Detalle del primer 429:', JSON.stringify(ultima));
console.log('/api/health durante el bloqueo:', salud.status);
const bien = primero429 !== null && primero429 > 1 && salud.status === 200;
console.log(bien ? 'OK: el límite funciona y la salud no se ve afectada.' : 'REVISAR: no se comportó como se esperaba.');
process.exit(bien ? 0 : 1);
