export type SolidSnapshot = { bytes: Uint8Array; revision: string };
export type SolidWrite = { revision: string | null };

export type SolidAdapter = {
  pull(url: string): Promise<SolidSnapshot>;
  push(url: string, bytes: Uint8Array, options: SolidWrite): Promise<SolidWrite>;
};

export class SolidStorageError extends Error {
  readonly status: number;

  constructor(operation: string, status: number) {
    super(
      status === 412
        ? "The Solid document changed. Pull before resolving and retrying."
        : `Solid ${operation} failed (HTTP ${status}).`,
    );
    this.name = "SolidStorageError";
    this.status = status;
  }
}

function isRevision(value: unknown): value is string {
  return typeof value === "string" && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);
}

function resourceUrl(value: string): string {
  const url = new URL(value);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new TypeError("Use an HTTP(S) document URL without credentials or a fragment.");
  }
  return url.href;
}

export function createSolidAdapter({
  fetch: fetchDocument,
}: {
  fetch: typeof fetch;
}): SolidAdapter {
  return {
    async pull(url) {
      const response = await fetchDocument(resourceUrl(url), {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (response.status !== 200) {
        throw new SolidStorageError("pull", response.status);
      }
      const revision = response.headers.get("ETag");
      if (!isRevision(revision)) {
        throw new Error("Solid pull requires a readable, strong ETag on the document response.");
      }
      return { bytes: new Uint8Array(await response.arrayBuffer()), revision };
    },

    async push(url, bytes, { revision }) {
      if (revision !== null && !isRevision(revision)) {
        throw new TypeError(
          "Use the strong revision returned by pull, or null to create a document.",
        );
      }
      const headers = new Headers({ "Content-Type": "application/json" });
      headers.set(revision === null ? "If-None-Match" : "If-Match", revision ?? "*");
      const response = await fetchDocument(resourceUrl(url), {
        method: "PUT",
        headers,
        body: new Uint8Array(bytes),
      });
      if (!response.ok) {
        throw new SolidStorageError("push", response.status);
      }
      const nextRevision = response.headers.get("ETag");
      // A later HEAD could describe a different writer's content.
      return { revision: isRevision(nextRevision) ? nextRevision : null };
    },
  };
}
