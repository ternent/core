import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { createSolidAdapter, SolidStorageError } from "../src/adapters/solid.js";

const url = "https://pod.example/documents/todos.json";
const encode = (value) => new TextEncoder().encode(value);

function pod() {
  let resource = null;
  let version = 0;
  const calls = [];
  return {
    calls,
    remove() {
      resource = null;
    },
    fetch: async (input, init) => {
      calls.push({ url: input, ...init });
      if (init.method === "GET") {
        return resource
          ? new Response(resource.bytes, { headers: { ETag: resource.revision } })
          : new Response(null, { status: 404 });
      }
      const headers = new Headers(init.headers);
      if (
        (headers.get("If-None-Match") === "*" && resource) ||
        (headers.has("If-Match") && headers.get("If-Match") !== resource?.revision)
      )
        return new Response(null, { status: 412 });
      assert.ok(headers.has("If-Match") || headers.get("If-None-Match") === "*");
      const status = resource ? 204 : 201;
      resource = { bytes: new Uint8Array(init.body), revision: `"${++version}"` };
      return new Response(null, { status, headers: { ETag: resource.revision } });
    },
  };
}

test("create and pull preserve the original bytes and revision", async () => {
  const server = pod();
  const storage = createSolidAdapter({ fetch: server.fetch });
  const bytes = encode('{ "message": "hello 🌍", "order": [3, 1, 2] }\n');
  const written = await storage.push(url, bytes, { revision: null });
  const read = await storage.pull(url);
  assert.deepEqual(read.bytes, bytes);
  assert.equal(read.revision, written.revision);
  assert.equal(server.calls[0].headers.get("If-None-Match"), "*");
  assert.equal(server.calls[0].headers.get("Content-Type"), "application/json");
  assert.equal(server.calls[1].cache, "no-store");
});

test("two clients cannot silently overwrite one another", async () => {
  const server = pod();
  const alice = createSolidAdapter({ fetch: server.fetch });
  const bob = createSolidAdapter({ fetch: server.fetch });
  await alice.push(url, encode("initial"), { revision: null });
  const a = await alice.pull(url);
  const b = await bob.pull(url);
  await alice.push(url, encode("alice"), { revision: a.revision });
  const local = encode("bob");
  await assert.rejects(bob.push(url, local, { revision: b.revision }), (error) => {
    assert.ok(error instanceof SolidStorageError);
    assert.equal(error.status, 412);
    return true;
  });
  assert.deepEqual(local, encode("bob"));
  assert.deepEqual((await bob.pull(url)).bytes, encode("alice"));
});

test("create-only writes preserve an existing resource", async () => {
  const server = pod();
  const storage = createSolidAdapter({ fetch: server.fetch });
  await storage.push(url, encode("existing"), { revision: null });
  await assert.rejects(storage.push(url, encode("replacement"), { revision: null }), {
    status: 412,
  });
  assert.deepEqual((await storage.pull(url)).bytes, encode("existing"));
});

test("updating a deleted document does not recreate it", async () => {
  const server = pod();
  const storage = createSolidAdapter({ fetch: server.fetch });
  const { revision } = await storage.push(url, encode("old"), { revision: null });
  server.remove();
  await assert.rejects(storage.push(url, encode("new"), { revision }), { status: 412 });
  await assert.rejects(storage.pull(url), { status: 404 });
});

test("pull refuses missing or weak revisions without a separate HEAD", async () => {
  for (const etag of [null, 'W/"weak"', "*", '"one", "two"']) {
    let requests = 0;
    const storage = createSolidAdapter({
      fetch: async (_url, init) => {
        requests++;
        assert.equal(init.method, "GET");
        return new Response("bytes", { headers: etag ? { ETag: etag } : {} });
      },
    });
    await assert.rejects(storage.pull(url), /strong ETag/);
    assert.equal(requests, 1);
  }
});

test("a successful write without a strong ETag stays successful and does not issue HEAD", async () => {
  for (const etag of [null, 'W/"weak"']) {
    let requests = 0;
    const storage = createSolidAdapter({
      fetch: async (_url, init) => {
        requests++;
        assert.equal(init.method, "PUT");
        return new Response(null, { status: 204, headers: etag ? { ETag: etag } : {} });
      },
    });
    assert.deepEqual(await storage.push(url, encode("bytes"), { revision: '"old"' }), {
      revision: null,
    });
    assert.equal(requests, 1);
  }
});

test("HTTP failures retain their statuses without retrying", async () => {
  for (const status of [401, 403, 404, 409, 412, 500]) {
    for (const operation of ["pull", "push"]) {
      let requests = 0;
      const storage = createSolidAdapter({
        fetch: async () => {
          requests++;
          return new Response(null, { status });
        },
      });
      const request =
        operation === "pull"
          ? storage.pull(url)
          : storage.push(url, encode("local"), { revision: '"known"' });
      await assert.rejects(request, (error) => {
        assert.ok(error instanceof SolidStorageError);
        assert.equal(error.status, status);
        return true;
      });
      assert.equal(requests, 1);
    }
  }
});

test("network failures propagate unchanged without a retry", async () => {
  const failure = new TypeError("Network interrupted");
  let requests = 0;
  const storage = createSolidAdapter({
    fetch: async () => {
      requests++;
      throw failure;
    },
  });
  await assert.rejects(
    storage.push(url, encode("local"), { revision: '"known"' }),
    (error) => error === failure,
  );
  assert.equal(requests, 1);
});

test("invalid revisions are rejected before contacting storage", async () => {
  const storage = createSolidAdapter({ fetch: async () => assert.fail("Unexpected request") });
  for (const revision of ["", "*", 'W/"weak"', '"one", "two"', undefined]) {
    await assert.rejects(storage.push(url, encode("local"), { revision }), TypeError);
  }
});

test("invalid document URLs are rejected before contacting storage", async () => {
  const storage = createSolidAdapter({ fetch: async () => assert.fail("Unexpected request") });
  for (const target of [
    "/relative.json",
    "file:///tmp/document",
    `${url}#fragment`,
    "https://user:pass@pod.example/document",
  ]) {
    await assert.rejects(storage.pull(target), TypeError);
    await assert.rejects(storage.push(target, encode("bytes"), { revision: null }), TypeError);
  }
});

test("a pending push owns a copy of the supplied bytes", async () => {
  let resume;
  const wait = new Promise((resolve) => {
    resume = resolve;
  });
  const source = encode("original");
  const storage = createSolidAdapter({
    fetch: async (_url, init) => {
      await wait;
      assert.deepEqual(init.body, encode("original"));
      return new Response(null, { status: 201, headers: { ETag: '"new"' } });
    },
  });
  const writing = storage.push(url, source, { revision: null });
  source.fill(0);
  resume();
  await writing;
});
