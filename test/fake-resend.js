// A stand-in for the one Resend call the site makes. Never talks to the real Resend.
import http from 'node:http';

export function startFakeResend(port) {
  const state = { sent: [], attempts: 0, failWith: [] };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    state.attempts++;
    const status = state.failWith.shift() || 200;
    if (status === 200) state.sent.push({ ...JSON.parse(body), key: req.headers['idempotency-key'] });
    res.writeHead(status, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(status === 200 ? { id: 'fake' } : { statusCode: status, message: 'Pretend problem' }));
  });
  state.close = () => server.close();
  return new Promise((resolve) => server.listen(port, () => resolve(state)));
}
