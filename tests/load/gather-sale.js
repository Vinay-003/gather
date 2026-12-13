import http from "k6/http";
import { check, sleep } from "k6";
import { SharedArray } from "k6/data";
import exec from "k6/execution";
import { Counter, Trend } from "k6/metrics";

// This workload creates real bookings: it is deliberately restricted to loopback.
const base = __ENV.BASE_URL || "http://127.0.0.1:8787";
if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(base))
  throw new Error("Load tests may only target loopback hosts");
if (!__ENV.TOKENS_FILE || !__ENV.EVENT_ID) throw new Error("Set TOKENS_FILE and EVENT_ID for an isolated sale");
const tokens = new SharedArray("distinct sale users", () => JSON.parse(open(__ENV.TOKENS_FILE)));
const total = Number(__ENV.USERS || 300);
const vus = Number(__ENV.VUS || 20);
const maxPolls = Number(__ENV.MAX_POLLS || 30);
const pollSeconds = Number(__ENV.POLL_SECONDS || 2);
const workload = __ENV.WORKLOAD || "sale";
if (!["sale", "mixed"].includes(workload) || !Number.isInteger(total) || total < 1 ||
    !Number.isInteger(vus) || vus < 1 || !Number.isInteger(maxPolls) || maxPolls < 1 ||
    !Number.isFinite(pollSeconds) || pollSeconds < 0.1 || tokens.length < total ||
    tokens.some((token) => typeof token !== "string" || !token) || new Set(tokens).size !== tokens.length)
  throw new Error("Provide distinct user tokens and valid USERS, VUS, MAX_POLLS and POLL_SECONDS");

export const options = {
  maxRedirects: 0,
  scenarios: { users: { executor: "shared-iterations", vus: Math.min(vus, total), iterations: total, maxDuration: __ENV.MAX_DURATION || "10m" } },
  thresholds: {
    http_req_duration: ["p(95)<2000", "p(99)<5000"],
    checks: ["rate>0.99"],
    sale_unresolved: ["count==0"],
  },
};
const confirmed = new Counter("sale_confirmed");
const rejected = new Counter("sale_rejected");
const unresolved = new Counter("sale_unresolved");
const rateLimited = new Counter("sale_rate_limited");
const elapsed = new Trend("sale_completion_ms", true);

export default function () {
  const index = exec.scenario.iterationInTest;
  const headers = { Authorization: `Bearer ${tokens[index]}`, "Content-Type": "application/json" };
  const event = __ENV.EVENT_ID;
  const started = Date.now();
  if (workload === "mixed" && index % 3 === 0)
    http.get(`${base}/api/events?page=1&pageSize=12`, { headers, tags: { operation: "discovery" } });
  const key = `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`;
  const joined = http.post(`${base}/api/events/${event}/waiting-room/join`,
    JSON.stringify({ quantity: 1, idempotencyKey: key }), { headers, tags: { operation: "join" } });
  if (joined.status === 429) rateLimited.add(1);
  if (!check(joined, { "join accepted": (r) => r.status === 200 || r.status === 202 })) {
    unresolved.add(1);
    return;
  }
  for (let i = 0; i < maxPolls; i++) {
    sleep(pollSeconds);
    const status = http.get(`${base}/api/events/${event}/waiting-room/me`, { headers, tags: { operation: "status" } });
    if (status.status === 429) { rateLimited.add(1); continue; }
    if (!check(status, { "status available": (r) => r.status === 200 })) continue;
    const state = status.json("status");
    if (state === "CONFIRMED" || state === "REJECTED") {
      if (state === "CONFIRMED") confirmed.add(1); else rejected.add(1);
      elapsed.add(Date.now() - started);
      return;
    }
  }
  unresolved.add(1);
}
