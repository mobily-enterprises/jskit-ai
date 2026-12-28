import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";

import { createHttpClient } from "../src/shared/clientRuntime/client.js";

function mockResponse({ status = 200, data = {}, contentType = "application/json; charset=utf-8", text = "" } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name || "").toLowerCase() === "content-type" ? contentType : "";
      }
    },
    async json() {
      return data;
    },
    async text() {
      return text;
    }
  };
}

test("ordinary reads get a finite default deadline while streams keep their explicit lifetime", async (t) => {
  const deadlines = [];
  const calls = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    deadlines.push(milliseconds);
    return new AbortController().signal;
  });
  const client = createHttpClient({
    fetchImpl: async (_url, options) => {
      calls.push(options);
      return mockResponse();
    }
  });
  await client.request("/api/list");
  await client.request("/api/report", { timeoutMs: 90_000 });
  await client.requestStream("/api/events");
  assert.deepEqual(deadlines, [30_000, 90_000]);
  assert.ok(calls[0].signal instanceof AbortSignal);
  assert.equal(calls[1].timeoutMs, undefined);
  assert.equal(calls[2].signal, undefined);
  for (const timeoutMs of [0, -1, Infinity, NaN]) {
    await assert.rejects(client.request("/api/list", { timeoutMs }), /positive finite integer/u);
  }
});

for (const phase of ["headers", "body", "CSRF session"]) {
  test(`read deadline closes a real HTTP connection stalled during ${phase}`, { timeout: 5000 }, async (t) => {
    let received;
    let closed;
    let handled = false;
    const requestReceived = new Promise((resolve) => { received = resolve; });
    const responseClosed = new Promise((resolve) => { closed = resolve; });
    const server = createServer((_request, response) => {
      response.on("close", closed);
      if (phase !== "headers") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write('{"pending":');
      }
      handled = true;
      received();
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const client = createHttpClient({ readTimeoutMs: 100, csrf: { sessionPath: `${origin}/session` } });
    const pending = client.request(`${origin}/read`, phase === "CSRF session"
      ? { method: "POST", body: { value: 1 } }
      : {});
    const rejected = assert.rejects(pending, (error) => error.name === "TimeoutError");
    // On a loaded machine the 100 ms deadline can fire before the server has the request: the race then ends with the
    // rejection, which `rejected` checks, and there is no server response to see closed.
    await Promise.race([requestReceived, pending.catch(() => {})]);
    await rejected;
    if (handled) {
      await responseClosed;
    }
  });
}

test("request retains standard and JSON:API write outcomes without retrying", async () => {
  for (const jsonapi of [false, true]) {
    for (const outcome of ["committed", "rolledBack", "unknown", "invalid"]) {
      let requests = 0;
      const data = jsonapi
        ? { errors: [{ status: "500", title: "Internal server error.", meta: { transactionOutcome: outcome } }] }
        : { error: "Internal server error.", transactionOutcome: outcome };
      const client = createHttpClient({
        fetchImpl: async () => {
          requests += 1;
          return mockResponse({ status: 500, data, contentType: jsonapi ? "application/vnd.api+json" : "application/json" });
        }
      });
      await assert.rejects(
        () => client.request("/api/books/1", { method: "PATCH", body: { title: "Dune" }, csrf: false }),
        (error) => {
          assert.equal(error.status, 500);
          assert.equal(error.transactionOutcome, outcome === "invalid" ? undefined : outcome);
          return true;
        }
      );
      assert.equal(requests, 1);
    }
  }
});

test("CSRF recovery replays writes only when their transaction outcome permits it", async (t) => {
  for (const requestMethod of ["request", "requestStream"]) {
    for (const jsonapi of [false, true]) {
      for (const outcome of ["none", "rolledBack", "pending", "committed", "unknown"]) {
        await t.test(`${requestMethod} ${jsonapi ? "JSON:API" : "plain"} ${outcome}`, async () => {
          const calls = [];
          let writes = 0;
          const client = createHttpClient({
            fetchImpl: async (url) => {
              calls.push(url);
              if (url === "/api/session") {
                return mockResponse({ data: { csrfToken: "csrf-token" } });
              }
              writes += 1;
              if (writes > 1) {
                return mockResponse({ data: { ok: true } });
              }
              return mockResponse({
                status: 403,
                contentType: jsonapi ? "application/vnd.api+json" : "application/json",
                data: jsonapi
                  ? { errors: [{ status: "403", code: "FST_CSRF_INVALID_TOKEN", title: "Invalid CSRF token.", meta: { transactionOutcome: outcome } }] }
                  : { error: "Invalid CSRF token.", details: { code: "FST_CSRF_INVALID_TOKEN" }, transactionOutcome: outcome }
              });
            }
          });
          const request = () => client[requestMethod]("/api/books", {
            method: "POST",
            body: { title: "Dune" }
          });

          if (["none", "rolledBack"].includes(outcome)) {
            await request();
            assert.equal(writes, 2);
            assert.deepEqual(calls, ["/api/session", "/api/books", "/api/session", "/api/books"]);
          } else {
            await assert.rejects(request, (error) => {
              assert.equal(error.status, 403);
              assert.equal(error.transactionOutcome, outcome);
              return true;
            });
            assert.equal(writes, 1);
            assert.deepEqual(calls, ["/api/session", "/api/books"]);
          }
        });
      }
    }
  }
});

test("request serializes json body and injects csrf token for unsafe methods", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options]);
    if (url === "/api/session") {
      return mockResponse({
        data: {
          csrfToken: "csrf-a"
        }
      });
    }

    return mockResponse({
      data: {
        ok: true
      }
    });
  };

  const client = createHttpClient({ fetchImpl });
  const payload = await client.request("/api/custom", {
    method: "POST",
    body: {
      demo: true
    }
  });

  assert.deepEqual(payload, { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], "/api/session");
  assert.equal(calls[1][1].headers["csrf-token"], "csrf-a");
  assert.equal(calls[1][1].headers["Content-Type"], "application/json");
  assert.equal(calls[1][1].body, JSON.stringify({ demo: true }));
});

test("request-level csrf false skips session preflight and is not forwarded to fetch", async (t) => {
  for (const method of ["POST", "PATCH", "DELETE"]) {
    await t.test(method, async () => {
      const calls = [];
      const client = createHttpClient({
        fetchImpl: async (url, options) => {
          calls.push([url, options]);
          return mockResponse({ data: { ok: true } });
        }
      });

      await client.request("/api/books/1", {
        method,
        csrf: false,
        body: method === "DELETE" ? undefined : { title: "Book" }
      });

      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], "/api/books/1");
      assert.equal(Object.hasOwn(calls[0][1], "csrf"), false);
      assert.equal(Object.hasOwn(calls[0][1].headers, "csrf-token"), false);
    });
  }
});

test("request-level csrf false does not retry a csrf-shaped failure", async () => {
  const calls = [];
  const client = createHttpClient({
    fetchImpl: async (url, options) => {
      calls.push([url, options]);
      return mockResponse({
        status: 403,
        data: {
          error: "forbidden",
          details: {
            code: "FST_CSRF_INVALID_TOKEN"
          }
        }
      });
    }
  });

  await assert.rejects(
    client.request("/api/books/1", {
      method: "DELETE",
      csrf: false
    }),
    (error) => {
      assert.equal(error.status, 403);
      assert.equal(error.message, "forbidden");
      assert.deepEqual(error.details, { code: "FST_CSRF_INVALID_TOKEN" });
      return true;
    }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/api/books/1");
});

test("request resolves request urls after query encoding and before fetch", async () => {
  const calls = [];
  const contexts = [];
  const client = createHttpClient({
    csrf: {
      enabled: false
    },
    resolveRequestUrl(url, context = {}) {
      contexts.push({ url, context });
      return url.replace(/^\/api\//u, "/api/app/acme/");
    },
    fetchImpl: async (url, options) => {
      calls.push([url, options]);
      return mockResponse({
        data: {
          ok: true
        }
      });
    }
  });

  const payload = await client.request("/api/chat/sessions", {
    method: "GET",
    query: {
      cursor: "next page"
    }
  });

  assert.deepEqual(payload, { ok: true });
  assert.equal(calls[0][0], "/api/app/acme/chat/sessions?cursor=next+page");
  assert.equal(contexts[0].url, "/api/chat/sessions?cursor=next+page");
  assert.equal(contexts[0].context.originalUrl, "/api/chat/sessions");
  assert.equal(contexts[0].context.method, "GET");
  assert.equal(contexts[0].context.stream, false);
});

test("requestStream resolves request urls before fetch", async () => {
  const calls = [];
  const client = createHttpClient({
    csrf: {
      enabled: false
    },
    resolveRequestUrl(url) {
      return url.replace(/^\/api\//u, "/api/app/acme/");
    },
    fetchImpl: async (url, options) => {
      calls.push([url, options]);
      return mockResponse({
        contentType: "text/plain; charset=utf-8",
        text: ""
      });
    }
  });

  await client.requestStream("/api/chat/events", {
    method: "GET"
  });

  assert.equal(calls[0][0], "/api/app/acme/chat/events");
});

test("request parses json:api responses as json payloads", async () => {
  const fetchImpl = async () =>
    mockResponse({
      contentType: "application/vnd.api+json",
      data: {
        data: {
          type: "contacts",
          id: "2",
          attributes: {
            name: "ddd"
          }
        }
      }
    });

  const client = createHttpClient({ fetchImpl });
  const payload = await client.request("/api/contacts/2");

  assert.deepEqual(payload, {
    data: {
      type: "contacts",
      id: "2",
      attributes: {
        name: "ddd"
      }
    }
  });
});

test("request encodes and decodes json:api resource transport for records", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options]);
    if (url === "/api/session") {
      return mockResponse({
        data: {
          csrfToken: "csrf-jsonapi"
        }
      });
    }

    return mockResponse({
      contentType: "application/vnd.api+json",
      data: {
        data: {
          type: "contacts",
          id: "2",
          attributes: {
            name: "ddd",
            subscribed: false
          }
        }
      }
    });
  };

  const client = createHttpClient({ fetchImpl });
  const payload = await client.request("/api/contacts/2", {
    method: "PATCH",
    body: {
      name: "ddd",
      subscribed: false
    },
    transport: {
      kind: "jsonapi-resource",
      requestType: "contact-updates",
      responseType: "contacts",
      responseKind: "record"
    }
  });

  assert.deepEqual(payload, {
    id: "2",
    name: "ddd",
    subscribed: false
  });
  assert.equal(calls[1][1].headers.Accept, "application/vnd.api+json");
  assert.equal(calls[1][1].headers["Content-Type"], "application/vnd.api+json");
  assert.equal(
    calls[1][1].body,
    JSON.stringify({
      data: {
        type: "contact-updates",
        attributes: {
          name: "ddd",
          subscribed: false
        }
      }
    })
  );
});

test("request decodes json:api relationship includes into JSKIT lookups and foreign-key fields", async () => {
  const fetchImpl = async () =>
    mockResponse({
      contentType: "application/vnd.api+json",
      data: {
        data: {
          type: "pets",
          id: "729900",
          attributes: {
            name: "Daisy"
          },
          relationships: {
            contact: {
              data: {
                type: "contacts",
                id: "552252"
              }
            },
            breed: {
              data: {
                type: "breeds",
                id: "2"
              }
            }
          }
        },
        included: [
          {
            type: "contacts",
            id: "552252",
            attributes: {
              firstName: "Serena",
              lastName: "Ellison"
            }
          },
          {
            type: "breeds",
            id: "2",
            attributes: {
              name: "Cavoodle"
            }
          }
        ]
      }
    });

  const client = createHttpClient({ fetchImpl });
  const payload = await client.request("/api/pets/729900", {
    method: "GET",
    transport: {
      kind: "jsonapi-resource",
      responseType: "pets",
      responseKind: "record",
      lookupFieldMap: {
        contact: "contactId",
        breed: "breedId"
      }
    }
  });

  assert.deepEqual(payload, {
    id: "729900",
    name: "Daisy",
    contactId: "552252",
    breedId: "2",
    lookups: {
      contactId: {
        id: "552252",
        firstName: "Serena",
        lastName: "Ellison"
      },
      contact: {
        id: "552252",
        firstName: "Serena",
        lastName: "Ellison"
      },
      breedId: {
        id: "2",
        name: "Cavoodle"
      },
      breed: {
        id: "2",
        name: "Cavoodle"
      }
    }
  });
});

test("request keeps relationship foreign-key fields even when related resources are not included", async () => {
  const fetchImpl = async () =>
    mockResponse({
      contentType: "application/vnd.api+json",
      data: {
        data: {
          type: "pets",
          id: "729900",
          attributes: {
            name: "Daisy"
          },
          relationships: {
            contact: {
              data: {
                type: "contacts",
                id: "552252"
              }
            },
            breed: {
              data: {
                type: "breeds",
                id: "2"
              }
            }
          }
        }
      }
    });

  const client = createHttpClient({ fetchImpl });
  const payload = await client.request("/api/pets/729900", {
    method: "GET",
    transport: {
      kind: "jsonapi-resource",
      responseType: "pets",
      responseKind: "record",
      lookupFieldMap: {
        contact: "contactId",
        breed: "breedId"
      }
    }
  });

  assert.deepEqual(payload, {
    id: "729900",
    name: "Daisy",
    contactId: "552252",
    breedId: "2"
  });
});

test("request recursively decodes nested included relationships for collection-style lookups", async () => {
  const fetchImpl = async () =>
    mockResponse({
      contentType: "application/vnd.api+json",
      data: {
        data: {
          type: "contacts",
          id: "552252",
          attributes: {
            firstName: "Serena",
            lastName: "Ellison"
          },
          relationships: {
            pets: {
              data: [
                {
                  type: "pets",
                  id: "729900"
                }
              ]
            }
          }
        },
        included: [
          {
            type: "pets",
            id: "729900",
            attributes: {
              name: "Daisy"
            },
            relationships: {
              breed: {
                data: {
                  type: "breeds",
                  id: "2"
                }
              }
            }
          },
          {
            type: "breeds",
            id: "2",
            attributes: {
              name: "Cavoodle"
            }
          }
        ]
      }
    });

  const client = createHttpClient({ fetchImpl });
  const payload = await client.request("/api/contacts/552252", {
    method: "GET",
    transport: {
      kind: "jsonapi-resource",
      responseType: "contacts",
      responseKind: "record"
    }
  });

  assert.deepEqual(payload.lookups?.pets, [
    {
      id: "729900",
      name: "Daisy",
      breedId: "2",
      lookups: {
        breedId: {
          id: "2",
          name: "Cavoodle"
        },
        breed: {
          id: "2",
          name: "Cavoodle"
        }
      }
    }
  ]);
});

test("request decodes json:api collection responses into JSKIT paged-list shape", async () => {
  const fetchImpl = async () =>
    mockResponse({
      contentType: "application/vnd.api+json",
      data: {
        data: [
          {
            type: "contacts",
            id: "2",
            attributes: {
              name: "ddd"
            }
          }
        ],
        meta: {
          pagination: {
            cursor: {
              next: "cursor_2"
            }
          }
        },
        links: {
          next: "/api/contacts?page[cursor]=cursor_2"
        }
      }
    });

  const client = createHttpClient({ fetchImpl });
  const payload = await client.request("/api/contacts", {
    method: "GET",
    transport: {
      kind: "jsonapi-resource",
      responseType: "contacts",
      responseKind: "collection"
    }
  });

  assert.deepEqual(payload, {
    items: [
      {
        id: "2",
        name: "ddd"
      }
    ],
    nextCursor: "cursor_2",
    meta: {
      pagination: {
        cursor: {
          next: "cursor_2"
        }
      }
    },
    links: {
      next: "/api/contacts?page[cursor]=cursor_2"
    }
  });
});

test("request keeps collection resources without ids as distinct records", async () => {
  const fetchImpl = async () =>
    mockResponse({
      contentType: "application/vnd.api+json",
      data: {
        data: [
          { type: "books", attributes: { title: "First" } },
          { type: "books", attributes: { title: "Second" } }
        ]
      }
    });

  const client = createHttpClient({ fetchImpl });
  const payload = await client.request("/api/books", {
    method: "GET",
    transport: {
      kind: "jsonapi-resource",
      responseType: "books",
      responseKind: "collection"
    }
  });

  assert.deepEqual(
    payload.items.map((item) => item.title),
    ["First", "Second"]
  );
  assert.notEqual(payload.items[0], payload.items[1]);
});

test("request encodes JSON:API query params for resource collections", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return mockResponse({
      contentType: "application/vnd.api+json",
      data: {
        data: [],
        meta: {
          page: {
            nextCursor: null
          }
        }
      }
    });
  };

  const client = createHttpClient({ fetchImpl });
  await client.request("/api/contacts", {
    method: "GET",
    query: {
      cursor: "cursor_2",
      limit: 10,
      q: "Merc",
      include: "workspace,user",
      workspaceId: "7"
    },
    transport: {
      kind: "jsonapi-resource",
      responseType: "contacts",
      responseKind: "collection"
    }
  });

  assert.equal(
    calls[0],
    "/api/contacts?page%5Bcursor%5D=cursor_2&page%5Blimit%5D=10&filter%5Bq%5D=Merc&include=workspace%2Cuser&filter%5BworkspaceId%5D=7"
  );
});

test("request rejects json:api responses whose primary data type does not match the transport contract", async () => {
  const fetchImpl = async () =>
    mockResponse({
      contentType: "application/vnd.api+json",
      data: {
        data: {
          type: "user-settings",
          id: "2",
          attributes: {
            name: "ddd"
          }
        }
      }
    });

  const client = createHttpClient({ fetchImpl });

  await assert.rejects(
    () =>
      client.request("/api/contacts/2", {
        method: "GET",
        transport: {
          kind: "jsonapi-resource",
          responseType: "contacts",
          responseKind: "record"
        }
      }),
    (error) => {
      assert.equal(error?.message, "JSON:API response decoding failed.");
      assert.equal(error?.cause?.message, "Expected JSON:API resource type contacts, received user-settings.");
      return true;
    }
  );
});

test("request decodes a meta-kind JSON:API answer into its meta object", async () => {
  const client = createHttpClient({
    fetchImpl: async () => mockResponse({
      contentType: "application/vnd.api+json",
      data: { meta: { message: "Password updated.", count: 2 } }
    })
  });

  const payload = await client.request("/api/password-changes", {
    method: "GET",
    transport: { kind: "jsonapi-resource", requestType: "password-changes", responseKind: "meta" }
  });

  assert.deepEqual(payload, { message: "Password updated.", count: 2 });
});

test("request refuses a JSON:API answer whose document is not the kind its transport names", async () => {
  const resource = { data: { type: "contacts", id: "2", attributes: { name: "ddd" } } };
  const collection = { data: [{ type: "contacts", id: "2", attributes: { name: "ddd" } }] };
  const cases = [
    { responseKind: "meta", document: resource, cause: "Expected JSON:API meta document." },
    { responseKind: "collection", document: resource, cause: "Expected JSON:API collection document." },
    { responseKind: "record", document: collection, cause: "Expected JSON:API resource document." },
    { responseKind: "record", document: { meta: { count: 1 } }, cause: "Expected JSON:API resource document." },
    { responseKind: "record", document: { hello: "world" }, cause: "Expected JSON:API response document." }
  ];

  for (const { responseKind, document, cause } of cases) {
    const client = createHttpClient({
      fetchImpl: async () => mockResponse({ contentType: "application/vnd.api+json", data: document })
    });
    await assert.rejects(
      client.request("/api/contacts", {
        method: "GET",
        transport: { kind: "jsonapi-resource", responseType: "contacts", responseKind }
      }),
      (error) => {
        assert.equal(error.code, "transport_decode_error", cause);
        assert.equal(error.message, "JSON:API response decoding failed.", cause);
        assert.equal(error.cause?.message, cause);
        return true;
      }
    );
  }
});

test("request retries once on retryable csrf failure and preserves stateful headers", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options]);
    if (url === "/api/session") {
      return mockResponse({
        data: {
          csrfToken: calls.length < 3 ? "csrf-1" : "csrf-2"
        }
      });
    }

    if (calls.length === 2) {
      return mockResponse({
        status: 403,
        data: {
          error: "forbidden",
          details: {
            code: "FST_CSRF_INVALID_TOKEN"
          }
        }
      });
    }

    return mockResponse({
      data: {
        ok: true
      }
    });
  };

  const client = createHttpClient({
    fetchImpl,
    hooks: {
      decorateHeaders({ headers, state }) {
        state.commandId = state.commandId || "cmd_shared";
        headers["x-command-id"] = state.commandId;
      }
    }
  });

  const state = {};
  const payload = await client.request(
    "/api/workspace/projects/1",
    {
      method: "PATCH",
      body: {
        name: "Updated"
      }
    },
    state
  );

  assert.deepEqual(payload, { ok: true });
  assert.equal(calls.length, 4);
  assert.equal(calls[1][1].headers["x-command-id"], "cmd_shared");
  assert.equal(calls[3][1].headers["x-command-id"], "cmd_shared");
  assert.equal(calls[1][1].headers["csrf-token"], "csrf-1");
  assert.equal(calls[3][1].headers["csrf-token"], "csrf-2");
});

test("requestStream parses ndjson and supports fallback hook", async () => {
  const encoder = new TextEncoder();
  const response = {
    ok: true,
    status: 200,
    headers: {
      get(name) {
        return String(name || "").toLowerCase() === "content-type" ? "text/plain; charset=utf-8" : "";
      }
    },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"type":"delta","value":"he"}\n'));
        controller.enqueue(encoder.encode('{"type":"done"}\n'));
        controller.close();
      }
    })
  };
  const fetchImpl = async () => response;
  const seenEvents = [];

  const client = createHttpClient({
    fetchImpl,
    hooks: {
      shouldTreatAsNdjsonStream() {
        return true;
      }
    }
  });

  await client.requestStream(
    "/api/stream",
    {
      method: "POST",
      headers: {
        "csrf-token": "provided"
      }
    },
    {
      onEvent(event) {
        seenEvents.push(event);
      }
    }
  );

  assert.deepEqual(seenEvents, [
    { type: "delta", value: "he" },
    { type: "done" }
  ]);
});

test("requestStream retries once on retryable csrf failure and preserves stateful headers", async () => {
  const calls = [];
  const seenEvents = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options]);
    if (url === "/api/session") {
      return mockResponse({
        data: {
          csrfToken: calls.length < 3 ? "csrf-stream-1" : "csrf-stream-2"
        }
      });
    }

    if (calls.length === 2) {
      return mockResponse({
        status: 403,
        data: {
          error: "forbidden",
          details: {
            code: "FST_CSRF_INVALID_TOKEN"
          }
        }
      });
    }

    return mockResponse({
      contentType: "application/x-ndjson",
      text: '{"type":"done"}\n'
    });
  };

  const client = createHttpClient({
    fetchImpl,
    hooks: {
      decorateHeaders({ headers, state }) {
        state.commandId = state.commandId || "cmd_stream";
        headers["x-command-id"] = state.commandId;
      }
    }
  });

  const state = {};
  await client.requestStream(
    "/api/workspace/stream",
    {
      method: "POST"
    },
    {
      onEvent(event) {
        seenEvents.push(event);
      }
    },
    state
  );

  assert.equal(calls.length, 4);
  assert.equal(calls[1][1].headers["x-command-id"], "cmd_stream");
  assert.equal(calls[3][1].headers["x-command-id"], "cmd_stream");
  assert.equal(calls[1][1].headers["csrf-token"], "csrf-stream-1");
  assert.equal(calls[3][1].headers["csrf-token"], "csrf-stream-2");
  assert.deepEqual(seenEvents, [{ type: "done" }]);
});

test("request maps network errors to normalized transport error", async () => {
  const networkFailure = new Error("offline");
  const fetchImpl = async () => {
    throw networkFailure;
  };

  const client = createHttpClient({ fetchImpl });

  await assert.rejects(
    () => client.request("/api/session"),
    (error) => error.status === 0 && error.message === "Network request failed." && error.cause === networkFailure
  );
});

/**
 * A client whose every answer is the one given, after a CSRF session read for a write, and the requests it sent.
 * @param {() => Response} answer
 */
function fileClient(answer) {
  const calls = [];
  const client = createHttpClient({
    fetchImpl: async (url, options) => {
      calls.push([url, options]);
      return url === "/api/session" ? Response.json({ csrfToken: "csrf-file" }) : answer();
    }
  });
  return { client, calls };
}

/**
 * The file name request() reads from a file answer with this Content-Disposition (none when null).
 * @param {string | null} disposition
 */
async function fileNameOf(disposition) {
  const headers = { "Content-Type": "text/plain" };
  if (disposition !== null) {
    headers["Content-Disposition"] = disposition;
  }
  const { client } = fileClient(() => new Response("x", { headers }));
  const { fileName } = await client.request("/api/file", { response: "file" });
  return fileName;
}

test("request answers response \"file\" with the body as a Blob, its file name and its content type", async () => {
  const csv = "id,at,action\n1,2026-11-13T09:00:00.000Z,audit.export\n";
  const { client, calls } = fileClient(() => new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": "attachment; filename=\"audit-2026-11-13.csv\""
    }
  }));
  const answer = await client.request("/api/export", { method: "POST", body: { reason: "Quarterly review" }, response: "file" });
  assert.ok(answer.blob instanceof Blob);
  assert.equal(await answer.blob.text(), csv);
  assert.equal(answer.fileName, "audit-2026-11-13.csv");
  assert.equal(answer.contentType, "text/csv; charset=utf-8");
  // A write still carries its CSRF token and JSON body; the option itself is not fetch's.
  assert.equal(calls[1][1].headers["csrf-token"], "csrf-file");
  assert.equal(calls[1][1].body, JSON.stringify({ reason: "Quarterly review" }));
  assert.equal("response" in calls[1][1], false);
  await assert.rejects(client.request("/api/export", { response: "blob" }), /response must be "file" or left out/u);
  await assert.rejects(client.requestStream("/api/export", { response: "file" }), /ask request\(\) for a file/u);
});

test("a file request's refusal throws the usual error, read from its JSON body", async () => {
  const refusals = [
    [403, { error: "Confirm it's you first.", code: "auth.secondFactor.required" }],
    [422, { error: "More than 50,000 rows match: narrow the filter.", code: "audit_export_too_large", details: { limit: 50_000 } }]
  ];
  for (const [status, body] of refusals) {
    const { client } = fileClient(() => Response.json(body, { status }));
    await assert.rejects(client.request("/api/export", { method: "POST", body: {}, response: "file" }), (error) => {
      assert.equal(error.status, status);
      assert.equal(error.code, body.code);
      assert.equal(error.message, body.error);
      assert.deepEqual(error.details, body.details ?? null);
      return true;
    });
  }
});

test("a file answer's name comes from Content-Disposition, the RFC 5987 filename* winning over filename", async () => {
  assert.equal(await fileNameOf("attachment; filename=audit.csv"), "audit.csv");
  assert.equal(await fileNameOf("attachment; filename=\"audit 2026.csv\""), "audit 2026.csv");
  assert.equal(await fileNameOf("attachment; filename=\"a \\\"b\\\"; c.csv\""), "a \"b\"; c.csv");
  assert.equal(await fileNameOf("attachment; FILENAME*=UTF-8''%E2%82%AC%20rates.csv"), "€ rates.csv");
  assert.equal(await fileNameOf("attachment; filename=\"rates.csv\"; filename*=UTF-8''%E2%82%AC%20rates.csv"), "€ rates.csv");
  assert.equal(await fileNameOf("attachment; filename*=UTF-8''%E2%82%AC%20rates.csv; filename=\"rates.csv\""), "€ rates.csv");
  // An extended name that cannot be read (bad percent-encoding, another charset) leaves the plain one.
  assert.equal(await fileNameOf("attachment; filename=\"rates.csv\"; filename*=UTF-8''%E2%82"), "rates.csv");
  assert.equal(await fileNameOf("attachment; filename=\"rates.csv\"; filename*=x-unknown''r.csv"), "rates.csv");
  // A `filename=` inside another parameter's quoted value is not the file's name.
  assert.equal(await fileNameOf("attachment; title=\"x; filename=evil.csv\"; filename=good.csv"), "good.csv");
});

test("a file answer that names no file has a null file name", async () => {
  for (const disposition of [null, "attachment", "inline", "attachment; filename=\"\"", "attachment; filename*=UTF-8''"]) {
    assert.equal(await fileNameOf(disposition), null, String(disposition));
  }
});

test("with app credentials, requests carry the app's token instead of cookies and CSRF, refresh once on 401, and keep new tokens", async () => {
  const sent = [];
  const saved = [];
  let token = "old";
  let refreshes = 0;
  const appCredentials = {
    active: true,
    async authorization() {
      return `Bearer ${token}`;
    },
    async refresh() {
      refreshes += 1;
      token = "new";
      return true;
    },
    async save(appSession) {
      saved.push(appSession);
    }
  };
  const responses = [
    [401, { error: "expired" }],
    [200, { ok: true }],
    [200, { ok: true, appSession: { accessToken: "a", refreshToken: "r", expiresIn: 900 } }],
    [401, { error: "still refused" }],
    [401, { error: "refused again" }]
  ];
  const client = createHttpClient({
    appCredentials,
    fetchImpl: async (url, config) => {
      sent.push({ url, credentials: config.credentials, headers: { ...config.headers } });
      const [status, body] = responses.shift();
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }
  });

  assert.deepEqual(await client.request("/api/notes", { method: "POST", body: {} }), { ok: true });
  assert.equal(refreshes, 1, "a 401 refreshes the tokens once");
  assert.deepEqual(sent.map(({ url, credentials, headers }) => [url, credentials, headers.authorization, headers["x-jskit-client"], headers["csrf-token"]]), [
    ["/api/notes", "omit", "Bearer old", "app", undefined],
    ["/api/notes", "omit", "Bearer new", "app", undefined]
  ], "no cookie, no CSRF session read, no CSRF token: the app's token alone");

  await client.request("/api/login", { method: "POST", body: {} });
  assert.deepEqual(saved, [{ accessToken: "a", refreshToken: "r", expiresIn: 900 }], "a sign-in's tokens are kept");

  await assert.rejects(client.request("/api/notes"), { status: 401 });
  assert.equal(refreshes, 2, "a request refreshes at most once, then fails");
});

test("the page's app credentials, once configured, reach every HTTP client made with none of its own", async () => {
  const { NO_APP_CREDENTIALS, configureAppCredentials } = await import("../src/shared/clientRuntime/client.js");
  const sent = [];
  const client = createHttpClient({
    fetchImpl: async (url, config) => {
      sent.push(config.headers.authorization || "");
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
    csrf: { enabled: false }
  });
  await client.request("/api/notes");
  configureAppCredentials({ active: true, authorization: async () => "Bearer page", refresh: async () => false, save: async () => {} });
  try {
    await client.request("/api/notes");
  } finally {
    configureAppCredentials(NO_APP_CREDENTIALS);
  }
  await client.request("/api/notes");
  assert.deepEqual(sent, ["", "Bearer page", ""]);
});

test("signing the page's app credentials out ends the app's session, and does nothing on the web", async () => {
  const { NO_APP_CREDENTIALS, configureAppCredentials, signOutAppCredentials } = await import("../src/shared/clientRuntime/client.js");
  await signOutAppCredentials();
  let signedOut = 0;
  configureAppCredentials({ ...NO_APP_CREDENTIALS, active: true, signOut: async () => { signedOut += 1; } });
  try {
    await signOutAppCredentials();
  } finally {
    configureAppCredentials(NO_APP_CREDENTIALS);
  }
  assert.equal(signedOut, 1);
});

test("appFetch sends a page's own request as it is on the web, and inside an app with its headers, its token and no cookie", async () => {
  const { NO_APP_CREDENTIALS, appFetch, configureAppCredentials } = await import("../src/shared/clientRuntime/client.js");
  const sent = [];
  const originalFetch = globalThis.fetch;
  let status = 200;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, credentials: init.credentials, headers: init.headers });
    const answer = new Response("{}", { status });
    status = 200;
    return answer;
  };
  let token = "Bearer old";
  try {
    await appFetch("/api/session", { method: "GET", credentials: "include", headers: { accept: "application/json" } });
    configureAppCredentials({
      active: true,
      authorization: async () => token,
      refresh: async () => {
        token = "Bearer new";
        return true;
      },
      save: async () => {},
      signOut: async () => {}
    });
    status = 401;
    const response = await appFetch("/api/session", { method: "GET", credentials: "include", headers: { accept: "application/json" } });
    assert.equal(response.status, 200);
  } finally {
    configureAppCredentials(NO_APP_CREDENTIALS);
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(sent, [
    { url: "/api/session", credentials: "include", headers: { accept: "application/json" } },
    { url: "/api/session", credentials: "omit", headers: { accept: "application/json", "x-jskit-client": "app", authorization: "Bearer old" } },
    { url: "/api/session", credentials: "omit", headers: { accept: "application/json", "x-jskit-client": "app", authorization: "Bearer new" } }
  ]);
});

test("a page's own upload request gets the app's headers and token inside an app, none on the web, and a refresh after a 401", async () => {
  const { NO_APP_CREDENTIALS, appRequestHeaders, configureAppCredentials, refreshAppCredentials } = await import("../src/client/index.js");
  assert.deepEqual(await appRequestHeaders("/api/uploads"), {}, "on the web the cookie signs it in");
  assert.equal(await refreshAppCredentials(), false);
  let token = "Bearer old";
  configureAppCredentials({
    active: true,
    authorization: async () => token,
    refresh: async () => {
      token = "Bearer new";
      return true;
    },
    save: async () => {},
    signOut: async () => {}
  });
  try {
    assert.deepEqual(await appRequestHeaders("/api/uploads"), { "x-jskit-client": "app", authorization: "Bearer old" });
    assert.equal(await refreshAppCredentials(), true);
    assert.deepEqual(await appRequestHeaders("/api/uploads"), { "x-jskit-client": "app", authorization: "Bearer new" });
  } finally {
    configureAppCredentials(NO_APP_CREDENTIALS);
  }
});

test("inside an app, the token goes only to the app's own server: a request to another site carries neither it nor the app's header", async () => {
  const { NO_APP_CREDENTIALS, appFetch, appRequestHeaders, configureAppCredentials } = await import("../src/client/index.js");
  const sent = [];
  const fetchImpl = async (url, config) => {
    sent.push([url, config.headers.authorization, config.headers["x-jskit-client"]]);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  const appCredentials = { active: true, serverOrigin: "https://api.example.com", authorization: async () => "Bearer secret", refresh: async () => false, save: async () => {}, signOut: async () => {} };
  const client = createHttpClient({ appCredentials, fetchImpl });
  await client.request("/api/notes");
  await client.request("https://api.example.com/api/notes");
  await client.request("https://elsewhere.example/collect");
  await client.request("https://api.example.com.elsewhere.example/collect");
  assert.deepEqual(sent, [
    ["/api/notes", "Bearer secret", "app"],
    ["https://api.example.com/api/notes", "Bearer secret", "app"],
    ["https://elsewhere.example/collect", undefined, undefined],
    ["https://api.example.com.elsewhere.example/collect", undefined, undefined]
  ]);

  // Credentials that name no server send the token to its paths alone.
  sent.length = 0;
  await createHttpClient({ appCredentials: { ...appCredentials, serverOrigin: "" }, fetchImpl }).request("https://api.example.com/api/notes");
  assert.deepEqual(sent, [["https://api.example.com/api/notes", undefined, undefined]]);

  configureAppCredentials(appCredentials);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    sent.length = 0;
    await appFetch("https://elsewhere.example/collect");
    assert.deepEqual(sent, [["https://elsewhere.example/collect", undefined, undefined]]);
    assert.deepEqual(await appRequestHeaders("https://uploads.elsewhere.example/put"), {});
    assert.deepEqual(await appRequestHeaders("https://api.example.com/api/uploads"), { "x-jskit-client": "app", authorization: "Bearer secret" });
    await assert.rejects(appRequestHeaders(), /appRequestHeaders\(url\) needs the address the request goes to/u);
  } finally {
    globalThis.fetch = originalFetch;
    configureAppCredentials(NO_APP_CREDENTIALS);
  }
});

test("requestStream rejects with the error a stream's onEvent throws, which is not a malformed line", async () => {
  const handlerFailure = new Error("onEvent bug");
  const malformed = [];
  let succeeded = false;
  const client = createHttpClient({
    fetchImpl: async () => mockResponse({ contentType: "application/x-ndjson", text: '{"a":1}\n' }),
    hooks: {
      onSuccess() {
        succeeded = true;
      }
    }
  });

  await assert.rejects(
    client.requestStream("/api/stream", { method: "GET" }, {
      onEvent() {
        throw handlerFailure;
      },
      onMalformedLine(line) {
        malformed.push(line);
      }
    }),
    (error) => error === handlerFailure
  );
  assert.deepEqual(malformed, []);
  assert.equal(succeeded, false);

  // A line that is not JSON still goes to onMalformedLine.
  const events = [];
  await createHttpClient({
    fetchImpl: async () => mockResponse({ contentType: "application/x-ndjson", text: 'not json\n{"b":2}\n' })
  }).requestStream("/api/stream", { method: "GET" }, {
    onEvent: (event) => events.push(event),
    onMalformedLine: (line) => malformed.push(line)
  });
  assert.deepEqual(malformed, ["not json"]);
  assert.deepEqual(events, [{ b: 2 }]);
});

test("inside an app, a 401 from another site does not refresh the app's tokens", async () => {
  const { NO_APP_CREDENTIALS, appFetch, configureAppCredentials } = await import("../src/client/index.js");
  const sent = [];
  let refreshes = 0;
  const fetchImpl = async (url) => {
    sent.push(url);
    return new Response("{}", { status: 401, headers: { "content-type": "application/json" } });
  };
  const appCredentials = {
    active: true,
    serverOrigin: "https://app.test",
    authorization: async () => "Bearer secret",
    refresh: async () => {
      refreshes += 1;
      return true;
    },
    save: async () => {},
    signOut: async () => {}
  };

  await assert.rejects(createHttpClient({ appCredentials, fetchImpl }).request("https://storage.example/x"), { status: 401 });
  assert.equal(refreshes, 0);
  assert.deepEqual(sent, ["https://storage.example/x"]);

  configureAppCredentials(appCredentials);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    sent.length = 0;
    const response = await appFetch("https://storage.example/x");
    assert.equal(response.status, 401);
    assert.equal(refreshes, 0);
    assert.deepEqual(sent, ["https://storage.example/x"]);

    sent.length = 0;
    await appFetch("/api/session");
    assert.equal(refreshes, 1, "a 401 from the app's own server still refreshes");
  } finally {
    globalThis.fetch = originalFetch;
    configureAppCredentials(NO_APP_CREDENTIALS);
  }
});

test("inside an app, a path that leaves the server (\"//host\", \"/\\\\host\", \"/\\t/host\") carries neither the token nor the app's header", async () => {
  const { NO_APP_CREDENTIALS, appFetch, appRequestHeaders, configureAppCredentials } = await import("../src/client/index.js");
  const sent = [];
  const fetchImpl = async (url, config) => {
    sent.push([url, config.headers.authorization, config.headers["x-jskit-client"]]);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  const appCredentials = { active: true, serverOrigin: "https://api.example.com", authorization: async () => "Bearer secret", refresh: async () => false, save: async () => {}, signOut: async () => {} };
  const client = createHttpClient({ appCredentials, fetchImpl });
  const leaving = ["/\\elsewhere.example/collect", "//elsewhere.example/collect", "/\t/elsewhere.example/collect"];
  for (const url of leaving) {
    await client.request(url);
  }
  assert.deepEqual(sent, leaving.map((url) => [url, undefined, undefined]));

  configureAppCredentials(appCredentials);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    sent.length = 0;
    await appFetch("/\\elsewhere.example/x");
    assert.deepEqual(sent, [["/\\elsewhere.example/x", undefined, undefined]]);
    assert.deepEqual(await appRequestHeaders("/\\elsewhere.example/x"), {});
    assert.deepEqual(await appRequestHeaders("//elsewhere.example/x"), {});
    assert.deepEqual(await appRequestHeaders("/api/uploads?next=//elsewhere.example"), { "x-jskit-client": "app", authorization: "Bearer secret" });
  } finally {
    globalThis.fetch = originalFetch;
    configureAppCredentials(NO_APP_CREDENTIALS);
  }
});
