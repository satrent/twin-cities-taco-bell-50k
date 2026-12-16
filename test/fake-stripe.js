// A stand-in for the few Stripe calls the site makes. Never talks to the real Stripe.
import http from 'node:http';
import crypto from 'node:crypto';

export function startFakeStripe(port) {
  const sessions = new Map();
  const state = { sessions, failNext: false, created: 0 };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (state.failNext) {
      state.failNext = false;
      return reply(500, { error: { message: 'Pretend outage' } });
    }
    const [, id, action] = req.url.match(/^\/v1\/checkout\/sessions(?:\/(\w+))?(?:\/(expire))?$/) || [];
    if (req.method === 'POST' && !id) {
      const params = Object.fromEntries(new URLSearchParams(body));
      const session = {
        id: `cs_test_${crypto.randomBytes(8).toString('hex')}`, status: 'open', payment_status: 'unpaid',
        client_reference_id: params.client_reference_id,
        amount_total: Number(params['line_items[0][price_data][unit_amount]']), payment_intent: null, params
      };
      session.url = `http://localhost:${port}/pay/${session.id}`;
      sessions.set(session.id, session);
      state.created++;
      return reply(200, session);
    }
    const session = sessions.get(id);
    if (!session) return reply(404, { error: { message: 'No such session' } });
    if (action === 'expire') {
      if (session.status !== 'open') return reply(400, { error: { message: 'Not open' } });
      session.status = 'expired';
    }
    reply(200, session);
  });
  state.pay = (id) => Object.assign(sessions.get(id), {
    status: 'complete', payment_status: 'paid', payment_intent: `pi_${id.slice(8)}`
  });
  state.close = () => server.close();
  return new Promise((resolve) => server.listen(port, () => resolve(state)));
}
