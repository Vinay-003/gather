import http from "k6/http";
import { check, sleep } from "k6";
import { SharedArray } from "k6/data";
import { Counter, Trend } from "k6/metrics";

const baseUrl = __ENV.BASE_URL || "http://127.0.0.1:8787";
if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(baseUrl)) {
  throw new Error("Load tests may only target loopback hosts");
}
const workload = __ENV.WORKLOAD || "discovery";
if (!["discovery", "join", "status"].includes(workload)) {
  throw new Error("WORKLOAD must be discovery, join, or status");
}
const eventId = __ENV.EVENT_ID || "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const quantity = Number(__ENV.QUANTITY || 1);
if (!Number.isInteger(quantity) || quantity < 1 || quantity > 4) {
  throw new Error("QUANTITY must be an integer from 1 to 4");
}
const users = __ENV.TOKENS_FILE
  ? new SharedArray("gather-auth-tokens", () => JSON.parse(open(__ENV.TOKENS_FILE)))
  : [__ENV.AUTH_TOKEN || ""];
if (workload !== "discovery" && users.some((token) => !token)) {
  throw new Error("Set AUTH_TOKEN or TOKENS_FILE for authenticated workloads");
}

const accepted = new Counter("gather_accepted_responses");
const limited = new Counter("gather_rate_limited_responses");
const failed = new Counter("gather_http_failures");
const operationLatency = new Trend("gather_operation_latency", true);
const rate = Number(__ENV.RATE || 1);
const duration = __ENV.DURATION || "1m";
const preAllocatedVUs = Number(__ENV.PRE_ALLOCATED_VUS || Math.max(1, rate));
const maxVUs = Number(__ENV.MAX_VUS || Math.max(10, rate * 2));
if (!Number.isInteger(rate) || rate < 1 || !Number.isInteger(preAllocatedVUs) || !Number.isInteger(maxVUs) || preAllocatedVUs > maxVUs) {
  throw new Error("RATE and VU settings must be positive integers with PRE_ALLOCATED_VUS <= MAX_VUS");
}

export const options = {
  maxRedirects: 0,
  scenarios: {
    controlled_arrivals: {
      executor: "constant-arrival-rate",
      rate,
      timeUnit: "1s",
      duration,
      preAllocatedVUs,
      maxVUs,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.05"],
    http_req_duration: ["p(95)<2000", "p(99)<5000"],
  },
};

function call(method, path, token, body, key) {
  const params = {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    tags: { workload, operation: method.toLowerCase() },
  };
  const started = Date.now();
  const response = method === "GET"
    ? http.get(`${baseUrl}${path}`, params)
    : http.post(`${baseUrl}${path}`, JSON.stringify(body), params);
  operationLatency.add(Date.now() - started, { workload });
  if (response.status === 429) limited.add(1, { workload });
  else if (response.status >= 500 || response.status < 200 || response.status >= 300) failed.add(1, { workload });
  else accepted.add(1, { workload });
  check(response, { "response returned": (r) => r.status > 0, "no server error": (r) => r.status < 500 }, { workload });
  return response;
}

export default function () {
  const token = users[(__VU - 1) % users.length];
  if (workload === "discovery") {
    call("GET", "/api/events?page=1&pageSize=12", token, null, null);
  } else if (workload === "join") {
    const key = `00000000-0000-4000-8000-${__VU.toString(16).padStart(12, "0")}`;
    const joined = call("POST", `/api/events/${eventId}/waiting-room/join`, token, { quantity, idempotencyKey: key }, null);
    if (joined.status === 202 || joined.status === 200) {
      call("GET", `/api/events/${eventId}/waiting-room/me`, token, null, null);
    }
  } else if (workload === "status") {
    call("GET", `/api/events/${eventId}/waiting-room/me`, token, null, null);
  }
  sleep(Number(__ENV.THINK_TIME_SECONDS || 0.2));
}
