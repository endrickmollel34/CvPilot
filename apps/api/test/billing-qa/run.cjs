const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { fork } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { connect } = require('./common.cjs');

const key = randomUUID();
const children = new Set();
const sessions = new Map();
const creates = [];
const faults = new Map();
let mockUrl;
const cleanEnv = Object.fromEntries(
  ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']
    .filter((k) => process.env[k])
    .map((k) => [k, process.env[k]]),
);
async function worker(extra = {}) {
  const child = fork(path.join(__dirname, 'worker.cjs'), [], {
    env: {
      ...cleanEnv,
      NODE_ENV: 'test',
      FRONTEND_URL: 'http://127.0.0.1:1',
      BILLING_QA_HTTP_KEY: key,
      BILLING_QA_MOCK_URL: mockUrl,
      ...extra,
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  children.add(child);
  let errors = '';
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  const ready = await Promise.race([
    once(child, 'message').then(([message]) => message),
    once(child, 'exit').then(() => {
      throw new Error('Worker failed: ' + errors);
    }),
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Worker startup timeout')), 15000);
      timer.unref();
    }),
  ]);
  return { child, port: ready.port };
}
async function stop(w, hard = false) {
  if (w.child.exitCode !== null) return;
  const done = once(w.child, 'exit');
  if (hard) w.child.kill();
  else w.child.send('stop');
  await done;
  children.delete(w.child);
}
async function request(w, user, endpoint = 'billing/checkout', body = { product: 'pro_monthly' }) {
  const response = await fetch(`http://127.0.0.1:${w.port}/api/${endpoint}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-billing-qa-key': key,
      'x-billing-qa-user': user.clerk_id,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function main() {
  const db = await connect();
  const server = http.createServer(async (req, res) => {
    try {
      let input = '';
      for await (const chunk of req) input += chunk;
      const { params } = JSON.parse(input);
      let session = sessions.get(params.idempotencyKey);
      const fault = faults.get(params.userId);
      if (req.url === '/create') {
        creates.push(structuredClone(params));
        if (fault === 'before') {
          faults.delete(params.userId);
          throw new Error('Injected Stripe request failure');
        }
        if (!session) {
          session = {
            id: 'cs_qa_' + params.idempotencyKey,
            url: 'http://mock-checkout/' + params.idempotencyKey,
            status: 'open',
          };
          sessions.set(params.idempotencyKey, session);
        }
        if (fault === 'after') {
          faults.delete(params.userId);
          throw new Error('Injected lost Stripe response');
        }
        if (fault === 'hang') {
          faults.delete(params.userId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write(' ');
          return; // Keep the response pending until the API process is killed.
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: session.id, url: session.url }));
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(session ?? null));
      }
    } catch (error) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  mockUrl = 'http://127.0.0.1:' + server.address().port;
  const results = [];
  const check = async (name, work) => {
    await work();
    results.push(name);
    console.log('PASS', name);
  };
  let a, b;
  async function user(label) {
    const id = randomUUID();
    const clerk_id = 'billing-qa-' + label + '-' + id;
    await db.query('INSERT INTO users(id, clerk_id, email) VALUES($1,$2,$3)', [
      id,
      clerk_id,
      clerk_id + '@example.invalid',
    ]);
    return { id, clerk_id };
  }
  async function attempt(u) {
    return (await db.query('SELECT * FROM checkout_attempts WHERE user_id=$1', [u.id]))[0];
  }
  async function sub(u) {
    return (await db.query('SELECT * FROM subscriptions WHERE user_id=$1', [u.id]))[0];
  }
  function activation(u, at, id) {
    return {
      type: 'subscription.activated',
      provider: 'STRIPE',
      providerCustomerId: 'cus_qa_' + u.id,
      providerSubscriptionId: id,
      plan: 'pro',
      subscriptionStatus: 'active',
      metadata: {
        internalUserId: u.id,
        sessionId: at.session_id,
        checkoutAttemptId: at.attempt_id,
      },
    };
  }
  try {
    a = await worker();
    b = await worker();
    console.log('INDEPENDENT_API_PROCESSES', {
      pids: [a.child.pid, b.child.pid],
      ports: [a.port, b.port],
    });
    let concurrent;
    await check(
      '24 simultaneous HTTP requests across two processes create one session',
      async () => {
        concurrent = await user('concurrent');
        const responses = await Promise.all(
          Array.from({ length: 24 }, (_, i) => request(i % 2 ? a : b, concurrent)),
        );
        assert(
          responses.every((r) => r.status === 201),
          JSON.stringify(responses),
        );
        assert.equal(new Set(responses.map((r) => r.body.url)).size, 1);
        assert.equal(creates.filter((p) => p.userId === concurrent.id).length, 1);
        assert.equal(
          (
            await db.query(
              'SELECT count(*)::int AS count FROM checkout_attempts WHERE user_id=$1',
              [concurrent.id],
            )
          )[0].count,
          1,
        );
      },
    );
    await check('both API processes restart and reuse the durable session/key', async () => {
      const before = await attempt(concurrent);
      await stop(a);
      await stop(b);
      a = await worker();
      b = await worker();
      assert.equal((await request(a, concurrent)).status, 201);
      assert.equal((await request(b, concurrent)).status, 201);
      assert.equal((await attempt(concurrent)).attempt_id, before.attempt_id);
      assert.equal(creates.filter((p) => p.userId === concurrent.id).length, 1);
    });
    await check(
      'failed Stripe request retries with the same committed key and parameters',
      async () => {
        const u = await user('failure');
        faults.set(u.id, 'before');
        assert.equal((await request(a, u)).status, 500);
        const before = await attempt(u);
        assert.equal(before.session_id, null);
        assert.equal((await request(b, u)).status, 201);
        assert.equal((await attempt(u)).attempt_id, before.attempt_id);
        const calls = creates.filter((p) => p.userId === u.id);
        assert.deepEqual(calls[0], calls[1]);
      },
    );
    await check('lost Stripe response is recovered without another create request', async () => {
      const u = await user('lost-response');
      faults.set(u.id, 'after');
      assert.equal((await request(a, u)).status, 500);
      assert.equal((await request(b, u)).status, 201);
      assert.equal(creates.filter((p) => p.userId === u.id).length, 1);
    });
    await check(
      'real PostgreSQL session-save rollback preserves the committed reservation',
      async () => {
        const u = await user('rollback');
        await db.query(
          `CREATE FUNCTION qa_fail_session_save() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.session_id IS NOT NULL THEN RAISE EXCEPTION 'QA injected save failure'; END IF; RETURN NEW; END $$`,
        );
        await db.query(
          `CREATE TRIGGER qa_fail_session_save BEFORE UPDATE ON checkout_attempts FOR EACH ROW EXECUTE FUNCTION qa_fail_session_save()`,
        );
        try {
          assert.equal((await request(a, u)).status, 500);
          assert.equal((await attempt(u)).session_id, null);
        } finally {
          await db.query('DROP TRIGGER qa_fail_session_save ON checkout_attempts');
          await db.query('DROP FUNCTION qa_fail_session_save()');
        }
        assert.equal((await request(b, u)).status, 201);
        assert.equal(creates.filter((p) => p.userId === u.id).length, 1);
      },
    );
    await check(
      'hard process termination after Stripe create releases locks and recovers on another process',
      async () => {
        const u = await user('crash');
        faults.set(u.id, 'hang');
        const pending = request(a, u).catch(() => null);
        for (let i = 0; i < 100 && !creates.some((p) => p.userId === u.id); i++)
          await new Promise((r) => setTimeout(r, 20));
        assert(creates.some((p) => p.userId === u.id));
        await stop(a, true);
        await pending;
        assert.equal((await request(b, u)).status, 201);
        assert.equal(creates.filter((p) => p.userId === u.id).length, 1);
        a = await worker();
      },
    );
    await check(
      'expired session permits a new attempt; another plan cannot bypass an open one',
      async () => {
        const u = await user('expiry');
        await request(a, u);
        const old = await attempt(u);
        assert.equal(
          (await request(b, u, 'billing/checkout', { product: 'pro_annual' })).status,
          409,
        );
        sessions.get(old.attempt_id).status = 'expired';
        assert.equal((await request(b, u)).status, 201);
        assert.notEqual((await attempt(u)).attempt_id, old.attempt_id);
      },
    );
    await check(
      'abandoned failed attempt past expiry recovers without permanent blocking',
      async () => {
        const u = await user('abandoned');
        faults.set(u.id, 'before');
        await request(a, u);
        const old = await attempt(u);
        await db.query(
          `UPDATE checkout_attempts SET created_seconds=extract(epoch FROM now())::int-7200, params=jsonb_set(params,'{expiresAt}',to_jsonb(extract(epoch FROM now())::int-3600)) WHERE user_id=$1`,
          [u.id],
        );
        assert.equal((await request(b, u)).status, 201);
        assert.notEqual((await attempt(u)).attempt_id, old.attempt_id);
      },
    );
    await check(
      'delayed completion reconciles locally; repeated and conflicting activation preserve current state',
      async () => {
        const u = await user('delayed');
        await request(a, u);
        const at = await attempt(u);
        const event = activation(u, at, 'sub_qa_' + randomUUID());
        Object.assign(sessions.get(at.attempt_id), { status: 'complete', activation: event });
        assert.equal((await request(b, u)).status, 403);
        assert.equal((await sub(u)).provider_subscription_id, event.providerSubscriptionId);
        await db.query('UPDATE subscriptions SET cancel_at_period_end=true WHERE user_id=$1', [
          u.id,
        ]);
        const before = await sub(u);
        assert.equal((await request(a, u, 'webhooks/stripe', event)).status, 201);
        assert.deepEqual(await sub(u), before);
        const conflict = { ...event, providerSubscriptionId: 'sub_qa_conflict_' + randomUUID() };
        assert.equal((await request(b, u, 'webhooks/stripe', conflict)).status, 409);
        assert.deepEqual(await sub(u), before);
        assert.equal(creates.filter((p) => p.userId === u.id).length, 1);
        for (const type of ['subscription.updated', 'subscription.cancelled', 'payment.failed']) {
          assert.equal(
            (
              await request(a, u, 'webhooks/stripe', {
                ...conflict,
                type,
                plan: 'free',
                subscriptionStatus: 'past_due',
                cancelAtPeriodEnd: false,
              })
            ).status,
            201,
          );
          assert.deepEqual(await sub(u), before, type);
        }
        assert.equal((await request(a, u)).status, 403);
      },
    );
    await check(
      'two simultaneous different activations produce one winner and one conflict',
      async () => {
        const u = await user('activation-race');
        const at = { session_id: 'cs_legacy', attempt_id: undefined };
        const events = [
          activation(u, at, 'sub_qa_race_' + randomUUID()),
          activation(u, at, 'sub_qa_race_' + randomUUID()),
        ];
        const responses = await Promise.all([
          request(a, u, 'webhooks/stripe', events[0]),
          request(b, u, 'webhooks/stripe', events[1]),
        ]);
        assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
        const winner = events[responses.findIndex((r) => r.status === 201)].providerSubscriptionId;
        assert.equal((await sub(u)).provider_subscription_id, winner);
      },
    );
    console.log(
      'RESULT',
      JSON.stringify({ passed: results.length, database: db.options.database, mockStripe: true }),
    );
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
    server.closeAllConnections();
    server.close();
    await db.destroy();
  }
}
if (require.main === module)
  main().catch((error) => {
    console.error('FAILED', error.stack);
    process.exitCode = 1;
  });
module.exports = { worker, stop, request, cleanEnv, key, children };
