import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import jwt from "jsonwebtoken";
import pg from "pg";

const url = new URL(process.env.TEST_DATABASE_URL ?? "invalid:");
assert.match(url.protocol, /^postgres(?:ql)?:$/);
assert.ok(
  ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname),
  "Use a disposable local PostgreSQL server",
);
assert.match(decodeURIComponent(url.pathname), /^\/[^/]+_http_test$/, "Use a dedicated *_http_test database");
const db = new pg.Pool({ connectionString: url.href });
const secret = randomUUID() + randomUUID();
const ports = [4110, 4111];
const children = [];
const runId = randomUUID().slice(0, 8);
const rounds = Number(process.env.AUDIT_ROUNDS ?? 5);
const entries = [];
let samples = [];
let sampleStates = [];

async function call(path, { method = "GET", token, body, key, instance = 0, base } = {}) {
  const start = performance.now();
  const response = await fetch(`${base ?? `http://127.0.0.1:${ports[instance % 2]}`}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(key !== undefined ? { "idempotency-key": key } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  const payload = text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null;
  const outcome = {
    status: response.status,
    code: payload?.error?.code,
    retryAfter: response.headers.get("retry-after"),
    id: payload?.id,
    instance,
    elapsedMs: Math.round(performance.now() - start),
  };
  samples.push(outcome);
  return { ...outcome, payload };
}

function book(event, token, { tickets = 1, key, instance, base } = {}) {
  return call(`/api/events/${event.id}/book`, {
    method: "POST",
    token,
    body: { tickets },
    key,
    instance,
    base,
  });
}

function cancel(id, token, instance) {
  return call(`/api/bookings/${id}/cancel`, { method: "POST", token, body: {}, instance });
}

async function makeUsers(total) {
  const result = await db.query(
    `INSERT INTO users(email,display_name,password_hash)
     SELECT $1 || i || '@audit.test', 'HTTP audit', 'fixture only' FROM generate_series(1,$2) AS i
     RETURNING id`,
    [`u-${runId}-`, total],
  );
  return result.rows.map(({ id }) => sign(id));
}

function sign(id) {
  return jwt.sign({}, secret, {
    algorithm: "HS256",
    issuer: "gather",
    audience: "gather-web",
    subject: id,
    expiresIn: 1800,
  });
}

async function adminLogin() {
  const email = `admin-${runId}@audit.test`;
  const password = randomUUID();
  const register = await call("/api/auth/register", {
    method: "POST",
    body: { displayName: "Audit Admin", email, password },
  });
  assert.equal(register.status, 201);
  await db.query("UPDATE users SET role='ADMIN' WHERE id=$1", [register.payload.user.id]);
  const login = await call("/api/auth/login", { method: "POST", body: { email, password } });
  assert.equal(login.status, 200);
  assert.equal(login.payload.user.role, "ADMIN");
  return login.payload.accessToken;
}

async function state(event) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT e.available_seats AS available, e.capacity, e.deleted_at IS NOT NULL AS deleted,
       coalesce(sum(b.tickets) FILTER (WHERE b.status='CONFIRMED'), 0)::int AS confirmed,
       count(b.id)::int AS bookings, count(b.id) FILTER (WHERE b.status='CANCELLED')::int AS cancelled,
       coalesce(bool_and(b.total_price_paise=b.unit_price_paise*b.tickets), true) AS exact_price,
       count(b.idempotency_key)=count(DISTINCT (b.user_id,b.idempotency_key))
         FILTER (WHERE b.idempotency_key IS NOT NULL) AS unique_keys
     FROM events e LEFT JOIN bookings b ON e.id=b.event_id WHERE e.id=$1 GROUP BY e.id`,
    [event.id],
  );
  assert.equal(row.available + row.confirmed, row.capacity);
  assert.ok(row.available >= 0 && row.available <= row.capacity);
  assert.ok(row.exact_price && row.unique_keys);
  return row;
}

async function makeEvent(seats) {
  const {
    rows: [event],
  } = await db.query(
    `INSERT INTO events(code,name,venue,category,starts_at,price_paise,capacity,available_seats)
     VALUES($1,'HTTP Audit','Local Test','CONCERT',clock_timestamp()+interval '1 day',12025,$2,$2)
     RETURNING id, code, starts_at`,
    [`AUD-${randomUUID().slice(0, 18).toUpperCase()}`, seats],
  );
  sampleStates.push({ id: event.id, before: await state(event) });
  return event;
}

const conflict = (response, code) => {
  assert.equal(response.status, 409);
  assert.equal(response.code, code);
};

async function race(size, operation) {
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const queued = Array.from({ length: size }, (_, i) => barrier.then(() => operation(i)));
  release();
  return Promise.all(queued);
}

async function retryTransient(operation) {
  let response = await operation();
  for (let attempt = 0; response.status === 503 && attempt < 2; attempt++) {
    assert.ok(Number(response.retryAfter) > 0);
    await sleep(Number(response.retryAfter) * 1000);
    response = await operation();
  }
  return response;
}

function count(list, status) {
  return list.filter((row) => row.status === status).length;
}

async function waitingBackend() {
  for (let attempt = 0; attempt < 60; attempt++) {
    const { rows } = await db.query(
      "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%FOR UPDATE%'",
    );
    if (rows[0]) return rows[0].pid;
    await sleep(20);
  }
  throw new Error("No booking backend reached the expected row lock");
}

async function run(label, fn) {
  samples = [];
  sampleStates = [];
  let failure;
  try {
    await fn();
  } catch (error) {
    failure = error.message;
    process.exitCode = 1;
  }
  for (const entry of sampleStates) entry.after = await state(entry);
  const latencies = samples.map(({ elapsedMs }) => elapsedMs).sort((a, b) => a - b);
  const percentile = (p) => latencies[Math.max(0, Math.ceil(latencies.length * p) - 1)];
  entries.push({
    label,
    result: failure ? "FAIL" : "PASS",
    failure,
    statuses: Object.fromEntries(
      [...new Set(samples.map(({ status }) => status))]
        .sort()
        .map((status) => [status, count(samples, status)]),
    ),
    latencyMs: {
      p50: percentile(0.5),
      p95: percentile(0.95),
      ...(latencies.length >= 100 ? { p99: percentile(0.99) } : {}),
      max: latencies.at(-1),
    },
    states: sampleStates,
    responses: samples,
  });
}

function edit(event, admin, { price = "120.25", start = event.starts_at } = {}) {
  return call(`/api/events/${event.id}`, {
    method: "PUT",
    token: admin,
    instance: 1,
    body: {
      code: event.code,
      name: "HTTP Audit",
      venue: "Local Test",
      category: "CONCERT",
      startsAt: start.toISOString(),
      ticketPrice: price,
    },
  });
}

async function cutoffWhileLocked(event, action) {
  const blocker = await db.connect();
  try {
    await db.query(
      "UPDATE events SET starts_at = clock_timestamp() + interval '1400 milliseconds' WHERE id=$1",
      [event.id],
    );
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [event.id]);
    const pending = action();
    let observedWait = false;
    for (let i = 0; i < 50 && !observedWait; i++) {
      const result = await db.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%FOR UPDATE%'",
      );
      observedWait = result.rowCount > 0;
      if (!observedWait) await sleep(20);
    }
    await blocker.query(
      "SELECT pg_sleep(greatest(0, extract(epoch FROM (starts_at-clock_timestamp())))+0.01) FROM events WHERE id=$1",
      [event.id],
    );
    await blocker.query("COMMIT");
    const outcome = await pending;
    assert.ok(observedWait);
    return outcome;
  } finally {
    await blocker.query("ROLLBACK").catch(() => {});
    blocker.release();
  }
}

async function start() {
  const entry = fileURLToPath(new URL("../dist/server.js", import.meta.url));
  for (const PORT of ports) {
    children.push(
      spawn(process.execPath, [entry], {
        env: {
          ...process.env,
          DATABASE_URL: url.href,
          JWT_SECRET: secret,
          NODE_ENV: "production",
          PORT: String(PORT),
          DB_POOL_MAX: "5",
          CORS_ORIGINS: "http://localhost:4173",
          LOG_LEVEL: "silent",
        },
        stdio: "ignore",
        windowsHide: true,
      }),
    );
  }
  for (const port of ports) {
    let ready = false;
    for (let retry = 0; retry < 50 && !ready; retry++) {
      ready = await fetch(`http://127.0.0.1:${port}/health/ready`)
        .then((response) => response.ok)
        .catch(() => false);
      if (!ready) await sleep(100);
    }
    assert.ok(ready, `Audit API on port ${port} did not become ready`);
  }
}

try {
  await start();
  const buyers = await makeUsers(100);
  const admin = await adminLogin();
  await run("HTTP authentication, role enforcement, and event contract", async () => {
    const email = `person-${runId}@audit.test`;
    const password = randomUUID();
    const person = { displayName: "Independent Audit", email: `  ${email.toUpperCase()}  `, password };
    const reg = await call("/api/auth/register", { method: "POST", body: person });
    assert.equal(reg.status, 201);
    assert.equal(reg.payload.user.email, email);
    assert.equal(reg.payload.user.role, "CUSTOMER");
    assert.equal("passwordHash" in reg.payload.user, false);
    conflict(
      await call("/api/auth/register", { method: "POST", body: { ...person, email } }),
      "EMAIL_EXISTS",
    );
    for (const input of [
      { ...person, email: "invalid" },
      { ...person, password: "short" },
      { ...person, role: "ADMIN" },
      { email },
    ]) {
      assert.equal((await call("/api/auth/register", { method: "POST", body: input })).status, 400);
    }
    assert.equal((await call("/api/auth/login", { method: "POST", body: { email, password } })).status, 200);
    const wrong = await call("/api/auth/login", { method: "POST", body: { email, password: randomUUID() } });
    const unknown = await call("/api/auth/login", {
      method: "POST",
      body: { email: `missing-${email}`, password },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.code, unknown.code);
    assert.equal(wrong.payload.error.message, unknown.payload.error.message);
    const event = await makeEvent(4);
    assert.equal((await call("/api/events")).status, 401);
    assert.equal((await call("/api/admin/events", { token: reg.payload.accessToken })).status, 403);
    assert.equal(
      (
        await call("/api/auth/me", {
          token: jwt.sign({}, secret, {
            algorithm: "HS256",
            issuer: "gather",
            audience: "gather-web",
            subject: reg.payload.user.id,
            expiresIn: -1,
          }),
        })
      ).status,
      401,
    );
    assert.equal((await call("/api/events/not-a-uuid", { token: reg.payload.accessToken })).status, 400);
    assert.equal((await call(`/api/events/${randomUUID()}`, { token: reg.payload.accessToken })).status, 404);
    const search = await call(
      "/api/events/search?name=HTTP%20Audit&venue=local&category=CONCERT&minPrice=120.25&maxPrice=120.25&pageSize=2",
      { token: buyers[0] },
    );
    assert.equal(search.status, 200);
    assert.ok(search.payload.items.length <= 2);
    assert.ok(search.payload.total >= 1);
    assert.equal(
      (await call("/api/events/search?name=%25_&category=CONCERT", { token: buyers[0] })).payload.total,
      0,
    );
    assert.equal(
      (await call("/api/events/search?minPrice=200&maxPrice=1", { token: buyers[0] })).status,
      400,
    );
    for (const tickets of [0, -1, 1.5, 1_000_001, undefined])
      assert.equal((await book(event, buyers[0], { tickets: tickets ?? null })).status, 400);
    const done = await book(event, buyers[0], { tickets: 4 });
    assert.equal(done.status, 201);
    assert.equal(done.payload.totalPrice, "481.00");
    assert.equal((await cancel(done.id, buyers[1], 1)).status, 404);
    assert.equal((await call("/api/bookings/me", { token: buyers[1] })).payload.items.length, 0);
    conflict(await book(event, buyers[1]), "INSUFFICIENT_SEATS");
    assert.equal((await cancel(done.id, buyers[0], 0)).status, 200);
    assert.equal((await state(event)).available, 4);
  });
  for (const size of [20, 100]) {
    for (let round = 1; round <= rounds; round++) {
      await run(`${size === 20 ? "C01" : "C02"} round ${round}`, async () => {
        const event = await makeEvent(10);
        const results = await race(size, (i) => {
          const key = randomUUID();
          return retryTransient(() => book(event, buyers[i], { instance: i, key }));
        });
        assert.equal(count(results, 201), 10);
        assert.equal(count(results, 409), size - 10);
        assert.ok(results.filter((r) => r.status === 409).every((r) => r.code === "INSUFFICIENT_SEATS"));
        assert.equal((await state(event)).available, 0);
      });
    }
  }
  for (let round = 1; round <= rounds; round++) {
    await run(`C03 last seat round ${round}`, async () => {
      const event = await makeEvent(1);
      const results = await race(2, (i) => book(event, buyers[i], { instance: i }));
      assert.equal(count(results, 201), 1);
      conflict(
        results.find((r) => r.status !== 201),
        "INSUFFICIENT_SEATS",
      );
    });
    await run(`C06 concurrent cancellation round ${round}`, async () => {
      const event = await makeEvent(4);
      const original = await book(event, buyers[0], { tickets: 3 });
      const results = await race(2, (i) => cancel(original.id, buyers[0], i));
      assert.equal(count(results, 200), 1);
      conflict(
        results.find((r) => r.status !== 200),
        "ALREADY_CANCELLED",
      );
      assert.equal((await state(event)).available, 4);
    });
    await run(`I05/C16 cross-event collision round ${round}`, async () => {
      const events = [await makeEvent(5), await makeEvent(5)];
      const key = randomUUID();
      const results = await race(2, (i) => book(events[i], buyers[0], { instance: i, key, tickets: 2 }));
      assert.equal(count(results, 201), 1);
      const losingIndex = results.findIndex((r) => r.status !== 201);
      conflict(results[losingIndex], "IDEMPOTENCY_CONFLICT");
      const losing = await state(events[losingIndex]);
      assert.equal(losing.available, 5);
      assert.equal(losing.bookings, 0);
    });
  }
  for (const size of [10, 20, 50]) {
    await run(`I02/C05 ${size} same-key requests`, async () => {
      const event = await makeEvent(5);
      const key = randomUUID();
      const results = await race(size, (i) =>
        retryTransient(() => book(event, buyers[0], { instance: i, key, tickets: 2 })),
      );
      assert.equal(count(results, 201), 1);
      assert.equal(count(results, 200), size - 1);
      assert.equal(new Set(results.map((row) => row.id)).size, 1);
      const result = await state(event);
      assert.equal(result.bookings, 1);
      assert.equal(result.available, 3);
    });
  }
  await run("I01/I03/I04/I06/I07/I08/I09/I12/I13 replay contract", async () => {
    const first = await makeEvent(2);
    const second = await makeEvent(5);
    const key = randomUUID();
    const saved = await book(first, buyers[0], { key, tickets: 2 });
    assert.equal(saved.status, 201);
    assert.equal(saved.payload.totalPrice, "240.50");
    const replay = await book(first, buyers[0], { key, tickets: 2, instance: 1 });
    assert.equal(replay.status, 200);
    assert.equal(replay.id, saved.id);
    conflict(await book(first, buyers[0], { key }), "IDEMPOTENCY_CONFLICT");
    conflict(await book(second, buyers[0], { key, tickets: 2 }), "IDEMPOTENCY_CONFLICT");
    const other = await book(second, buyers[1], { key });
    assert.equal(other.status, 201);
    assert.notEqual(other.id, saved.id);
    for (const key of ["", "not-a-key", "a".repeat(1024)]) {
      const invalid = await book(second, buyers[0], { key });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.code, "VALIDATION_ERROR");
    }
    const withoutFirst = await book(second, buyers[0]);
    const withoutSecond = await book(second, buyers[0]);
    assert.equal(withoutFirst.status, 201);
    assert.equal(withoutSecond.status, 201);
    assert.notEqual(withoutFirst.id, withoutSecond.id);
    assert.equal((await cancel(saved.id, buyers[0], 0)).status, 200);
    const cancelledReplay = await book(first, buyers[0], { key, tickets: 2 });
    assert.equal(cancelledReplay.id, saved.id);
    assert.equal(cancelledReplay.payload.status, "CANCELLED");
    await db.query("UPDATE events SET starts_at=clock_timestamp()-interval '1 second' WHERE id=$1", [
      first.id,
    ]);
    const lateReplay = await book(first, buyers[0], { key, tickets: 2 });
    assert.equal(lateReplay.status, 200);
    assert.equal(lateReplay.id, saved.id);
    assert.equal((await state(first)).available, 2);
    assert.equal((await state(first)).bookings, 1);
    assert.equal((await state(second)).bookings, 3);
  });
  await run("I10 real upstream commit with lost response", async () => {
    const event = await makeEvent(5);
    const key = randomUUID();
    let upstream;
    let proxyError;
    const proxy = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        upstream = await call(req.url, {
          method: req.method,
          token: buyers[0],
          body: JSON.parse(Buffer.concat(chunks)),
          key: req.headers["idempotency-key"],
        });
      } catch (error) {
        proxyError = error;
      } finally {
        res.destroy();
      }
    }).listen(0, "127.0.0.1");
    try {
      await once(proxy, "listening");
      await assert.rejects(
        book(event, buyers[0], { key, tickets: 2, base: `http://127.0.0.1:${proxy.address().port}` }),
      );
      assert.ifError(proxyError);
      assert.equal(upstream.status, 201);
      const replay = await book(event, buyers[0], { key, tickets: 2, instance: 1 });
      assert.equal(replay.status, 200);
      assert.equal(replay.id, upstream.id);
      assert.equal((await state(event)).bookings, 1);
      assert.equal((await state(event)).available, 3);
    } finally {
      proxy.close();
    }
  });
  await run("C04/C07/C08/C20 mixed inventory and discovery", async () => {
    const events = [await makeEvent(7), await makeEvent(7)];
    const originals = await Promise.all(
      events.map((event, i) => book(event, buyers[0], { tickets: 2, instance: i })),
    );
    const tasks = events.flatMap((event, i) => [
      () => cancel(originals[i].id, buyers[0], i),
      () =>
        call(`/api/events/${event.id}/add-seats`, {
          method: "POST",
          token: admin,
          body: { seats: 2 },
          instance: i,
        }),
      () => edit(event, admin, { price: "150.00" }),
      () => call("/api/events/search?q=HTTP%20Audit", { token: buyers[0], instance: i }),
      ...[1, 2, 3, 4].map((tickets, j) => () => book(event, buyers[j + 1], { tickets, instance: j })),
    ]);
    const results = await race(tasks.length, (i) => tasks[i]());
    assert.ok(results.every((r) => [200, 201, 409].includes(r.status)));
    assert.equal(count(results, 200), 8);
    for (const event of events) assert.equal((await state(event)).capacity, 9);
  });
  await run("C09 price versus booking", async () => {
    const event = await makeEvent(5);
    const [booked, updated] = await race(2, (i) =>
      i ? edit(event, admin, { price: "150.00" }) : book(event, buyers[0], { tickets: 2 }),
    );
    assert.equal(updated.status, 200);
    assert.equal(booked.status, 201);
    assert.ok(["120.25", "150.00"].includes(booked.payload.unitPrice));
    assert.ok(["240.50", "300.00"].includes(booked.payload.totalPrice));
  });
  await run("C10 deletion versus booking", async () => {
    const event = await makeEvent(5);
    const [booked, deleted] = await race(2, (i) =>
      i
        ? call(`/api/events/${event.id}`, { method: "DELETE", token: admin, instance: 1 })
        : book(event, buyers[0]),
    );
    if (deleted.status === 204) {
      assert.equal(booked.status, 404);
      assert.equal((await state(event)).confirmed, 0);
    } else {
      conflict(deleted, "EVENT_HAS_BOOKINGS");
      assert.equal(booked.status, 201);
    }
  });
  await run("C11 reschedule versus booking", async () => {
    const event = await makeEvent(5);
    const newTime = new Date(event.starts_at.getTime() + 86_400_000);
    const [booked, changed] = await race(2, (i) =>
      i ? edit(event, admin, { start: newTime }) : book(event, buyers[0]),
    );
    assert.equal(booked.status, 201);
    if (changed.status === 200) assert.equal(booked.payload.event.startsAt, newTime.toISOString());
    else conflict(changed, "SCHEDULE_CHANGE_RESTRICTED");
  });
  await run("C13 booking lock wait past start", async () => {
    const event = await makeEvent(5);
    conflict(await cutoffWhileLocked(event, () => book(event, buyers[0])), "EVENT_ALREADY_STARTED");
    assert.equal((await state(event)).available, 5);
  });
  await run("C14 cancellation lock wait past start", async () => {
    const event = await makeEvent(5);
    const original = await book(event, buyers[0], { tickets: 2 });
    conflict(
      await cutoffWhileLocked(event, () => cancel(original.id, buyers[0], 1)),
      "EVENT_ALREADY_STARTED",
    );
    assert.equal((await state(event)).available, 3);
  });
  await run("C17 lock timeout and safe retry", async () => {
    const event = await makeEvent(5);
    const key = randomUUID();
    const blocker = await db.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [event.id]);
      const response = await book(event, buyers[0], { key });
      assert.equal(response.status, 503);
      assert.equal(response.code, "DB_UNAVAILABLE");
      assert.equal(response.retryAfter, "1");
      assert.equal((await state(event)).available, 5);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    assert.equal((await book(event, buyers[0], { key, instance: 1 })).status, 201);
    assert.equal((await state(event)).available, 4);
  });
  await run("C18 saturated five-connection runtime pool recovers", async () => {
    const event = await makeEvent(20);
    const blocker = await db.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [event.id]);
      const results = await race(20, (i) => book(event, buyers[i], { key: randomUUID(), instance: 0 }));
      assert.equal(count(results, 503), 20);
      assert.ok(results.every((r) => r.code === "DB_UNAVAILABLE" && r.retryAfter === "1"));
      assert.equal((await state(event)).available, 20);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    assert.equal((await book(event, buyers[0], { instance: 0 })).status, 201);
  });
  await run("C19 terminate a waiting transaction backend and retry with its key", async () => {
    const event = await makeEvent(5);
    const key = randomUUID();
    const blocker = await db.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM events WHERE id=$1 FOR UPDATE", [event.id]);
      const pending = book(event, buyers[0], { key });
      const pid = await waitingBackend();
      const termination = await db.query("SELECT pg_terminate_backend($1) AS terminated", [pid]);
      assert.equal(termination.rows[0].terminated, true);
      assert.equal((await pending).status, 503);
      assert.equal((await state(event)).available, 5);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    assert.equal((await book(event, buyers[0], { key })).status, 201);
    assert.equal((await state(event)).bookings, 1);
  });
  console.log(
    JSON.stringify(
      {
        postgres: (await db.query("SHOW server_version")).rows[0].server_version,
        node: process.version,
        apiInstances: 2,
        maxConnectionsPerInstance: 5,
        entries,
      },
      null,
      2,
    ),
  );
} finally {
  for (const child of children) {
    if (child.exitCode === null) child.kill();
  }
  await db.end();
}
