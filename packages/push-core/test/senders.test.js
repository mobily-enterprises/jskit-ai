import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { createServer } from "node:http2";
import test from "node:test";
import { createApnsSender, createHttp2Transport } from "../src/server/senders/apns.js";
import { createFcmSender } from "../src/server/senders/fcm.js";
import { isPushServiceEndpoint } from "../src/server/senders/pushServiceEndpoint.js";
import { createWebPushSender } from "../src/server/senders/webPush.js";
import { answer, testCredentials } from "./support/credentials.js";

const { vapid, apnsKey, serviceAccount } = testCredentials();
const now = () => Date.parse("2026-12-03T12:00:00Z");
// A real browser's subscription keys, from the Web Push test vectors (RFC 8291's example).
const SUBSCRIPTION = {
  token: "https://fcm.googleapis.com/fcm/send/device-1",
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg"
};
const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

test("web push encrypts for the subscription, signs with VAPID, and reads the push service's answers", async () => {
  const statuses = [201, 410, 404, 429, 500];
  const sent = [];
  const sender = createWebPushSender({
    vapid,
    now,
    fetchImpl: async (url, init) => {
      sent.push({ url, init });
      const status = statuses[sent.length - 1];
      return answer(status, {}, status === 429 ? { "retry-after": "120" } : {});
    }
  });
  const outcomes = [];
  for (let index = 0; index < statuses.length; index += 1) outcomes.push(await sender.send(SUBSCRIPTION, { kind: "message", title: "Hi", group: "chat 7" }));
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ["sent", "gone", "gone", "throttled", "failed"]);
  assert.equal(outcomes[3].retryAfterMs, 120_000);
  assert.equal(sent[0].url, SUBSCRIPTION.token);
  assert.equal(sent[0].init.headers["Content-Encoding"], "aes128gcm");
  assert.match(sent[0].init.headers.Authorization, /^vapid t=.+, k=/u);
  assert.equal(sent[0].init.headers.Topic, "chat-7");
  assert.ok(!sent[0].init.body.toString("utf8").includes("Hi"), "the body is encrypted");

  assert.equal((await sender.send({ ...SUBSCRIPTION, token: "https://evil.example/x" }, { title: "x" })).status, "gone",
    "an address that is not a push service's is never called");
  assert.equal(sent.length, statuses.length);
  assert.equal(isPushServiceEndpoint("https://web.push.apple.com/QGx"), true);
  assert.equal(isPushServiceEndpoint("https://wns2-db5p.notify.windows.com/w/?token=x"), true);
});

test("APNs signs a provider token, sends to the device's own host, and forgets a token Apple no longer knows", async () => {
  const answers = [
    { status: 200, body: "" },
    { status: 410, body: JSON.stringify({ reason: "Unregistered" }) },
    { status: 400, body: JSON.stringify({ reason: "BadDeviceToken" }) },
    { status: 429, body: JSON.stringify({ reason: "TooManyRequests" }), headers: { "retry-after": "30" } },
    { status: 403, body: JSON.stringify({ reason: "ExpiredProviderToken" }) },
    { status: 200, body: "" }
  ];
  const requests = [];
  const sender = createApnsSender({
    credentials: { key: apnsKey, keyId: "KEY123", teamId: "TEAM456", topic: "com.example.app" },
    now,
    transport: {
      async request(origin, headers, body) {
        requests.push({ origin, headers, body: JSON.parse(body) });
        return { headers: {}, ...answers[requests.length - 1] };
      },
      close() {}
    }
  });
  const device = { token: "abc123", appId: null, environment: "sandbox" };
  const message = { kind: "message", title: "Ada", body: "Lunch?", badge: 3, group: "chat-7", category: "REPLY", url: "/chats/7" };
  const outcomes = [];
  for (let index = 0; index < answers.length; index += 1) {
    outcomes.push(await sender.send(index === 5 ? { ...device, environment: "production" } : device, message));
  }
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ["sent", "gone", "gone", "throttled", "failed", "sent"]);
  assert.equal(requests[0].origin, "https://api.sandbox.push.apple.com");
  assert.equal(requests[5].origin, "https://api.push.apple.com");
  assert.equal(requests[0].headers[":path"], "/3/device/abc123");
  assert.equal(requests[0].headers["apns-topic"], "com.example.app");
  assert.deepEqual(requests[0].body, {
    aps: { alert: { title: "Ada", body: "Lunch?" }, sound: "default", badge: 3, "thread-id": "chat-7", category: "REPLY" },
    kind: "message",
    url: "/chats/7"
  });
  const [header, claims, signature] = requests[0].headers.authorization.replace("bearer ", "").split(".");
  assert.deepEqual(decode(header), { alg: "ES256", kid: "KEY123" });
  assert.deepEqual(decode(claims), { iss: "TEAM456", iat: now() / 1000 });
  assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), { key: createPublicKey(apnsKey), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
  assert.equal(requests[1].headers.authorization, requests[0].headers.authorization, "one provider token is reused");
  assert.notEqual(requests[5].headers.authorization, requests[0].headers.authorization, "an expired one is made again");
});

test("FCM takes one access token for the service account, sends v1 messages and forgets an unregistered token", async () => {
  const calls = [];
  const sendAnswers = [
    answer(200, { name: "projects/example-app/messages/1" }),
    answer(404, { error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }),
    answer(400, { error: { status: "INVALID_ARGUMENT", details: [{ errorCode: "INVALID_ARGUMENT" }] } }),
    answer(429, { error: { status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "10" })
  ];
  const sender = createFcmSender({
    serviceAccount,
    now,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url === serviceAccount.token_uri) return answer(200, { access_token: "ya29.token", expires_in: 3599 });
      return sendAnswers.shift();
    }
  });
  const message = { kind: "message", title: "Ada", body: "Lunch?", channel: "messages", group: "chat-7", badge: 2, url: "/chats/7" };
  const outcomes = [];
  for (let index = 0; index < 4; index += 1) outcomes.push(await sender.send({ token: "fcm-token" }, message));
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ["sent", "gone", "failed", "throttled"]);
  assert.equal(calls.filter((call) => call.url === serviceAccount.token_uri).length, 1, "the access token is reused");
  const assertion = new URLSearchParams(calls[0].init.body).get("assertion").split(".");
  assert.deepEqual(decode(assertion[1]).scope, "https://www.googleapis.com/auth/firebase.messaging");
  assert.equal(calls[1].url, "https://fcm.googleapis.com/v1/projects/example-app/messages:send");
  assert.equal(calls[1].init.headers.authorization, "Bearer ya29.token");
  assert.deepEqual(JSON.parse(calls[1].init.body).message, {
    token: "fcm-token",
    notification: { title: "Ada", body: "Lunch?" },
    data: { jskit: JSON.stringify({ kind: "message", url: "/chats/7" }) },
    android: { priority: "high", notification: { channel_id: "messages", tag: "chat-7", notification_count: 2 } }
  });
});

test("APNs updates a Live Activity through its push token with the liveactivity push type and topic", async () => {
  const requests = [];
  const sender = createApnsSender({
    credentials: { key: apnsKey, keyId: "KEY123", teamId: "TEAM456", topic: "com.example.app" },
    now,
    transport: {
      async request(origin, headers, body) {
        requests.push({ origin, headers, body: JSON.parse(body) });
        return { status: requests.length === 1 ? 200 : 410, headers: {}, body: "" };
      },
      close() {}
    }
  });
  assert.equal((await sender.sendLiveActivity({ token: "80f2", environment: "sandbox" }, { event: "update", data: { eta: 3 }, staleAt: now() + 60_000 })).status, "sent");
  assert.equal((await sender.sendLiveActivity({ token: "80f2", environment: "production" }, { event: "end", data: { eta: 0 }, dismissAt: now() })).status, "gone");
  assert.equal(requests[0].origin, "https://api.sandbox.push.apple.com");
  assert.deepEqual([requests[0].headers["apns-push-type"], requests[0].headers["apns-topic"]], ["liveactivity", "com.example.app.push-type.liveactivity"]);
  assert.deepEqual(requests[0].body.aps, { timestamp: now() / 1000, event: "update", "content-state": { data: { eta: 3 } }, "stale-date": now() / 1000 + 60 });
  assert.equal(requests[1].body.aps["dismissal-date"], now() / 1000);
});

test("APNs's 503 holds back sends of both kinds for its wait, as a 429 does, never counting against the device", async () => {
  const sender = createApnsSender({
    credentials: { key: apnsKey, keyId: "KEY123", teamId: "TEAM456", topic: "com.example.app" },
    now,
    transport: {
      async request() {
        return { status: 503, headers: { "retry-after": "45" }, body: JSON.stringify({ reason: "ServiceUnavailable" }) };
      },
      close() {}
    }
  });
  const notification = await sender.send({ token: "abc123", appId: null, environment: "production" }, { kind: "message", title: "Hi" });
  const activity = await sender.sendLiveActivity({ token: "80f2", environment: "production" }, { event: "update", data: {} });
  assert.deepEqual([notification, activity], [{ status: "throttled", retryAfterMs: 45_000 }, { status: "throttled", retryAfterMs: 45_000 }]);
});

// A send that never answers, raced against a deadline well past the sender's own time limit, so a missing limit fails
// the test instead of hanging it.
async function withinDeadline(sending) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: "no answer within 2 s" }), 2000);
  });
  try {
    return await Promise.race([sending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// A fetch whose request never answers until its signal aborts it, as a stalled push service does.
function stalledFetch(answerTokenRequests = false) {
  return (url, init) => {
    if (answerTokenRequests && url === serviceAccount.token_uri) return Promise.resolve(answer(200, { access_token: "token", expires_in: 3600 }));
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal.reason));
    });
  };
}

test("a web push or FCM send that gets no answer within the time limit fails, instead of waiting forever", async () => {
  const webPush = createWebPushSender({ vapid, now, fetchImpl: stalledFetch(), timeoutMs: 50 });
  const fcm = createFcmSender({ serviceAccount, now, fetchImpl: stalledFetch(true), timeoutMs: 50 });
  assert.equal((await withinDeadline(webPush.send(SUBSCRIPTION, { kind: "message", title: "Hi" }))).status, "failed");
  assert.equal((await withinDeadline(fcm.send({ token: "fcm-token" }, { kind: "message", title: "Hi" }))).status, "failed");
});

test("an APNs stream that gets no answer within the time limit is closed and the send fails", async (t) => {
  const server = createServer();
  const sessions = new Set();
  server.on("session", (session) => sessions.add(session));
  server.on("stream", () => {}); // Never answers.
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const session of sessions) session.destroy();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const transport = createHttp2Transport({ timeoutMs: 50 });
  t.after(() => transport.close());
  const sender = createApnsSender({
    credentials: { key: apnsKey, keyId: "KEY123", teamId: "TEAM456", topic: "com.example.app" },
    now,
    transport: { request: (_origin, headers, body) => transport.request(origin, headers, body), close() {} }
  });
  assert.equal((await withinDeadline(sender.send({ token: "abc123", appId: null, environment: "production" }, { kind: "message", title: "Hi" }))).status, "failed");
  assert.equal((await withinDeadline(sender.sendLiveActivity({ token: "80f2", environment: "production" }, { event: "update", data: {} }))).status, "failed");
});
